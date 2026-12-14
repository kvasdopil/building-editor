import type { BuildingElement, LngLat } from "./buildings";
import type { Analysis } from "./gateway-analysis";
import { boundary, metricFrame } from "./gateway-geometry";
import { reading } from "./gateway-survey";
import { boundsOverlap, elementBounds, padBounds, pointInElement } from "./geometry";
import { classOf } from "./lidar-format";
import { gridToLonLat, isSurfaceReturn, lonLatToGrid } from "./surface-grid";

interface Sample {
  along: number;
  depth: number;
  height: number;
}
/** Positive depth always points into the solid, even on reversed rings and holes. */
export function wallSamples(
  { model, cloud, grid, signal }: Analysis,
  target: BuildingElement,
  buffer: number,
  neighbors: BuildingElement[] = [],
  edge?: string,
) {
  const frame = metricFrame(target);
  const ground = grid(model.building.polygons)?.ground ?? cloud.groundZ;
  const walls = boundary(target).filter((w) => edge === undefined || w.id === edge);
  if (edge !== undefined && !walls.length) throw Error("Choose a metric edge of the target.");
  const [west, south, east, north] = padBounds(elementBounds(target), buffer);
  const points: { u: number; v: number; inside: boolean; height: number }[] = [];
  for (let i = 0; i < cloud.count; i++) {
    if (cloud.lon[i] < west || cloud.lon[i] > east || cloud.lat[i] < south || cloud.lat[i] > north)
      continue;
    if (!isSurfaceReturn(cloud.classes[i])) continue;
    const ll: LngLat = [cloud.lon[i], cloud.lat[i]];
    const inside = pointInElement(ll, target);
    if (!inside && (!buffer || neighbors.some((n) => pointInElement(ll, n)))) continue;
    const [u, v] = lonLatToGrid(frame, ...ll);
    points.push({
      u,
      v,
      inside,
      height: classOf(cloud.classes[i]) === 2 ? 0 : cloud.z[i] - ground,
    });
  }
  return walls.map(({ id, start, end, ringIndex }) => {
    signal.throwIfAborted();
    const [x, y] = lonLatToGrid(frame, ...start),
      [x2, y2] = lonLatToGrid(frame, ...end);
    const length = Math.hypot(x2 - x, y2 - y);
    const dx = (x2 - x) / length,
      dy = (y2 - y) / length;
    const at = (a: number, d: number) =>
      gridToLonLat(frame, x + a * dx - d * dy, y + a * dy + d * dx);
    const sign = pointInElement(at(length / 2, 0.02), target) ? 1 : -1;
    const depthAt = (u: number, v: number) => sign * ((v - y) * dx - (u - x) * dy);
    const samples: Sample[] = [];
    for (const p of points) {
      const along = (p.u - x) * dx + (p.v - y) * dy;
      if (along < 0 || along >= length) continue;
      const depth = depthAt(p.u, p.v);
      if (depth < -buffer || depth > Math.max(7, buffer) || (p.inside ? depth < 0 : depth >= 0))
        continue;
      samples.push({ along, depth, height: p.height });
    }
    return {
      id,
      length,
      samples,
      ringIndex,
      depthOf: (point: LngLat) => depthAt(...lonLatToGrid(frame, ...point)),
      point: (a: number, d: number) => at(a, d * sign),
    };
  });
}

type Wall = ReturnType<typeof wallSamples>[number];
const medianHeight = (samples: Sample[]) =>
  samples.length
    ? reading(
        samples.map((p) => p.height),
        "median",
      )
    : null;

function anomalies(wall: Wall, buffer: number) {
  const { length, samples, id, point } = wall;
  const n = Math.max(1, Math.round(length)),
    width = length / n;
  const columns = Array.from({ length: n }, (): Sample[] => []);
  for (const p of samples) columns[Math.min(n - 1, Math.floor(p.along / width))].push(p);
  const bins = columns.map((column) => {
    const inward = column.filter((p) => p.depth > 0.15 && p.depth <= 1.2);
    const outward = column.filter((p) => p.depth < -0.15 && p.depth >= -1.2);
    const inside = medianHeight(inward);
    const outside = medianHeight(outward);
    const kind =
      inside !== null && inside < 2
        ? "recess"
        : inside !== null && inside > 3 && outside !== null && outside > 3
          ? "projection"
          : null;
    const direction = kind === "projection" ? -1 : 1;
    const profile = column
      .filter((p) => direction * p.depth > 0 && direction * p.depth <= buffer)
      .sort((a, b) => direction * (a.depth - b.depth));
    let depth = 0;
    for (const p of profile) {
      if (Math.abs(p.depth) > depth + 1.25) break;
      if (kind === "projection" ? p.height > 3 : p.height < 2) depth = Math.abs(p.depth);
    }
    return { kind, depth, inside, outside, count: inward.length + outward.length };
  });
  const findings = [];
  for (let i = 0; i < n;) {
    const start = i,
      { kind } = bins[i++];
    if (!kind) continue;
    while (i < n && bins[i].kind === kind) i++;
    const run = bins.slice(start, i);
    const returns = run.reduce((a, b) => a + b.count, 0);
    const depths = run.map((b) => b.depth);
    const peak = Math.max(...depths);
    if (run.length < 2 || returns < 5 || peak < 0.7) continue;
    const corner = start === 0 || i === n;
    const curved =
      run.length >= 4 && peak > depths[0] + 0.55 && peak > depths[depths.length - 1] + 0.55;
    const type =
      kind === "recess"
        ? corner && !wall.ringIndex
          ? "possible_chamfer"
          : "courtyard_recess"
        : curved
          ? "possible_rounded_staircase"
          : "missing_projection";
    findings.push({
      type,
      edge: id,
      from: point(width * start, 0),
      to: point(width * i, 0),
      depthM: +peak.toFixed(2),
      widthM: +(run.length * width).toFixed(2),
      returns,
    });
  }
  return {
    edge: id,
    insideBins: bins.filter((b) => b.inside !== null).length,
    outsideBins: bins.filter((b) => b.outside !== null).length,
    bins: n,
    findings,
  };
}

export function analyzeOutline(context: Analysis, buildings: BuildingElement[], buffer = 5) {
  if (!Number.isFinite(buffer) || buffer < 1 || buffer > 10)
    throw Error("Choose a buffer of 1–10 metres.");
  const {
    model: { building },
    revision,
  } = context;
  const box = padBounds(elementBounds(building), buffer);
  const neighbors = buildings.filter(
    (b) => b.id !== building.id && boundsOverlap(elementBounds(b), box),
  );
  const walls = wallSamples(context, building, buffer, neighbors).map((w) => anomalies(w, buffer));
  return {
    building: building.id,
    revision,
    buffer,
    edges: walls.map(({ edge, bins, insideBins, outsideBins }) => ({
      edge,
      bins,
      insideBins,
      outsideBins,
    })),
    findings: walls.flatMap((w) => w.findings),
  };
}

/** Require a horizontal shelf and a step at the same depth in multiple facade sections. */
export function balcony(wall: Wall) {
  if (wall.length < 4) return null;
  const sections = Array.from({ length: 3 }, () => Array.from({ length: 14 }, (): number[] => []));
  for (const { along, depth, height } of wall.samples) {
    if (height <= 2 || depth < 0 || depth >= 7) continue;
    sections[Math.min(2, Math.floor((3 * along) / wall.length))][Math.floor(depth * 2)].push(
      height,
    );
  }
  const profiles = sections.map((bins) =>
    bins.map((bin) => (bin.length ? reading(bin, "median") : null)),
  );
  for (let k = 2; k <= 9; k++) {
    const decks = [];
    for (const row of profiles) {
      const shelf = row.slice(0, k).filter((n) => n !== null);
      const [a, b, c] = row.slice(k, k + 3);
      if (
        shelf.length < Math.max(2, k - 1) ||
        Math.max(...shelf) - Math.min(...shelf) > 0.42 ||
        a === null ||
        b === null ||
        c === null
      )
        continue;
      const deck = reading(shelf, "median");
      if (a - deck >= 0.85 && b >= a - 0.2 && c > a + 0.2) decks.push(deck);
    }
    if (decks.length >= 2 && Math.max(...decks) - Math.min(...decks) < 0.6)
      return {
        edge: wall.id,
        depthM: k / 2,
        deckHeightM: Math.round(reading(decks, "median") * 2) / 2,
        sections: decks.length,
      };
  }
  return null;
}
