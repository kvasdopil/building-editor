import { alignmentInfo } from "./scene-ground";
import type { Polygon } from "geojson";
import type { BuildingElement, Footprint, LngLat } from "./buildings";
import type { Analysis } from "./gateway-analysis";
import { resolveRef, type GatewayOperation } from "./gateway-edits";
import { metricFrame } from "./gateway-geometry";
import { closeRing, openRing, pointInElement, toFootprints } from "./geometry";
import { levelHeight, verticalExtent } from "./heights";
import { drawnId } from "./osm/ref";
import { roundToOsmGrid } from "./osm/precision";
import { overlapFraction } from "./parts";
import { sampleRoofSurfaces } from "./roof-sampling";
import {
  initializeHippedRoofGeometry,
  minimumRoofHeight,
  resolvedRoofPlan,
  roofSurface,
  type RoofPlan,
} from "./roofs";
import { gridToLonLat, lonLatToGrid, type SurfaceGrid } from "./surface-grid";

export const towerShapes = ["square", "circle", "oval", "diamond"] as const;
type TowerShape = (typeof towerShapes)[number];
export interface TowerInput {
  building: string;
  revision?: string;
  operations?: GatewayOperation[];
  center: LngLat;
  part?: string;
  radius?: number;
  shapes?: TowerShape[];
  top?: number;
}

const CELL = 0.5;
const MIN_SAMPLE = 6;
const RADIANS = Math.PI / 180;
const quantile = (ordered: number[], share: number) =>
  ordered[Math.round((ordered.length - 1) * share)];
const rounded = (n: number) => +n.toFixed(2);
const sortNumbers = (nums: number[]) => nums.sort((a, b) => a - b);
interface ReturnCell {
  col: number;
  row: number;
  u: number;
  v: number;
  distance: number;
  z: number;
  returns: number;
}

/** Each sampled place gets one vote, regardless of pass overlap or local point density. */
function sampleCells(grid: SurfaceGrid, [centerU, centerV]: LngLat, radius: number) {
  const cells = new Map<
    string,
    { col: number; row: number; u: number; v: number; heights: number[] }
  >();
  const { points, ground } = grid;
  for (let i = 0; i < points.count; i++) {
    const [u, v, z] = [points.us[i] - centerU, points.vs[i] - centerV, points.zs[i] - ground];
    if (points.classes[i] === 2 || z < 1 || Math.hypot(u, v) > radius) continue;
    const col = Math.round(u / CELL);
    const row = Math.round(v / CELL);
    const key = `${col},${row}`;
    const cell = cells.get(key) ?? { col, row, u: 0, v: 0, heights: [] };
    cell.u += u;
    cell.v += v;
    cell.heights.push(z);
    cells.set(key, cell);
  }
  return [...cells.values()].map(({ col, row, u, v, heights }): ReturnCell => {
    const returns = heights.length;
    return {
      col,
      row,
      u: u / returns,
      v: v / returns,
      distance: Math.hypot(u, v) / returns,
      z: quantile(sortNumbers(heights), 0.75),
      returns,
    };
  });
}

function nearbyTower(cells: ReturnCell[], radius: number, spacing: number) {
  const seedRadius = Math.min(2, radius / 2);
  const seed = cells.filter(({ distance }) => distance <= seedRadius);
  const outer = cells.filter(({ distance }) => distance >= radius * 0.67);
  if (seed.length < MIN_SAMPLE || outer.length < MIN_SAMPLE)
    throw Error("Insufficient rooftop returns near the centre or surrounding the search area.");
  const high = quantile(sortNumbers(seed.map(({ z }) => z)), 0.65);
  const low = quantile(sortNumbers(outer.map(({ z }) => z)), 0.6);
  if (high - low < 1.25)
    throw Error("No distinct elevated roof above the nearby returns. Check the centre or radius.");
  const threshold = low + Math.max(0.7, (high - low) * 0.24);
  const upper = cells.filter(({ z }) => z >= threshold);
  const first = upper.reduce((nearest, cell) =>
    cell.distance < nearest.distance ? cell : nearest,
  );
  const remaining = new Set(upper);
  const elevated = [first];
  remaining.delete(first);
  const connection = Math.max(1.05, Math.min(1.8, spacing * 1.7));
  for (const cell of elevated) {
    for (const other of remaining) {
      if (Math.hypot(cell.u - other.u, cell.v - other.v) > connection) continue;
      elevated.push(other);
      remaining.delete(other);
    }
  }
  const lower = cells.filter(({ z }) => z < threshold);
  if (first.distance > seedRadius || elevated.length < MIN_SAMPLE || lower.length < MIN_SAMPLE)
    throw Error("Insufficient connected elevated returns to measure a tower.");
  return { low, high, threshold, elevated, lower };
}

interface FootprintFit {
  shape: TowerShape;
  u: number;
  v: number;
  a: number;
  b: number;
  angle: number;
}

function includes(fit: FootprintFit, point: ReturnCell, cos: number, sin: number) {
  const u = point.u - fit.u;
  const v = point.v - fit.v;
  const x = (u * cos + v * sin) / fit.a;
  const y = (-u * sin + v * cos) / fit.b;
  return fit.shape === "circle" || fit.shape === "oval"
    ? x * x + y * y <= 1
    : Math.max(Math.abs(x), Math.abs(y)) <= 1;
}

function shapeEvidence(fit: FootprintFit, { elevated, lower }: ReturnType<typeof nearbyTower>) {
  const [cos, sin] = [Math.cos(fit.angle), Math.sin(fit.angle)];
  const matched = elevated.filter((cell) => includes(fit, cell, cos, sin)).length;
  const coveredLower = lower.filter((cell) => includes(fit, cell, cos, sin)).length;
  return { score: matched / (elevated.length + coveredLower), matched, coveredLower };
}

function mean(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function fitShape(shape: TowerShape, evidence: ReturnType<typeof nearbyTower>, radius: number) {
  const { elevated } = evidence;
  const ellipse = shape === "oval";
  const axes =
    shape === "circle"
      ? [0]
      : ellipse
        ? Array.from({ length: 12 }, (_, i) => i * 15 * RADIANS)
        : [-12, 0, 12].map((angle) => (angle + (shape === "diamond" ? 45 : 0)) * RADIANS);
  const axesCenter = (shape === "diamond" ? 45 : 0) * RADIANS;
  const legal = (fit: FootprintFit) =>
    fit.a >= 0.65 &&
    fit.b >= 0.65 &&
    Math.max(fit.a, fit.b) < radius &&
    Math.hypot(fit.u, fit.v) < Math.min(2.5, radius / 2) &&
    (ellipse || Math.abs(fit.angle - axesCenter) < 22.5 * RADIANS);
  const normalize = (fit: FootprintFit): FootprintFit => ({ ...fit, b: ellipse ? fit.b : fit.a });
  const rank = (fit: FootprintFit) => {
    // Resolve equal evidence in favor of a centre closer to the supplied hint.
    return legal(fit)
      ? shapeEvidence(fit, evidence).score - Math.hypot(fit.u, fit.v) * 0.001
      : -Infinity;
  };
  const seeds = axes
    .map((angle) => {
      const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
      const along = sortNumbers(elevated.map(({ u, v }) => u * cos + v * sin));
      const across = sortNumbers(elevated.map(({ u, v }) => -u * sin + v * cos));
      const [left, right] = [quantile(along, 0.03), quantile(along, 0.97)];
      const [bottom, top] = [quantile(across, 0.03), quantile(across, 0.97)];
      const cx = (left + right) / 2;
      const cy = (bottom + top) / 2;
      const a = Math.max(0.65, (right - left) / 2 + CELL / 2);
      const b = Math.max(0.65, (top - bottom) / 2 + CELL / 2);
      const u = cx * cos - cy * sin;
      const v = cx * sin + cy * cos;
      const fit = normalize({ shape, u, v, a: ellipse ? a : (a + b) / 2, b, angle });
      return { fit, rank: rank(fit) };
    })
    .sort((a, b) => b.rank - a.rank);
  let { fit, rank: best } = seeds[0];
  const fields: ("u" | "v" | "a" | "b" | "angle")[] = ["u", "v", "a"];
  if (ellipse) fields.push("b");
  if (shape !== "circle") fields.push("angle");
  for (const step of [0.6, 0.3, 0.15]) {
    for (let pass = 0; pass < 3; pass++) {
      for (const field of fields) {
        const offset = field === "angle" ? step * 15 * RADIANS : step;
        for (const sign of [-1, 1]) {
          const candidate = normalize({ ...fit, [field]: fit[field] + offset * sign });
          const score = rank(candidate);
          if (score > best) {
            fit = candidate;
            best = score;
          }
        }
      }
    }
  }
  if (ellipse && fit.b > fit.a)
    fit = { ...fit, a: fit.b, b: fit.a, angle: fit.angle + Math.PI / 2 };
  if (!Number.isFinite(best) || (ellipse && fit.a / fit.b < 1.12)) return null;
  return { ...fit, ...shapeEvidence(fit, evidence) };
}

function footprint(grid: SurfaceGrid, center: LngLat, fit: FootprintFit): Polygon {
  const { shape, u, v, a, b, angle } = fit;
  const axes: LngLat[] =
    shape === "square" || shape === "diamond"
      ? [
          [-a, -b],
          [a, -b],
          [a, b],
          [-a, b],
        ]
      : Array.from({ length: 24 }, (_, i) => [
          a * Math.cos((i * Math.PI) / 12),
          b * Math.sin((i * Math.PI) / 12),
        ]);
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const ring = axes.map(([x, y]) =>
    roundToOsmGrid(
      gridToLonLat(grid.frame, center[0] + u + c * x - s * y, center[1] + v + s * x + c * y),
    ),
  );
  return { type: "Polygon", coordinates: [closeRing(ring)] };
}

function roofFit(
  grid: SurfaceGrid,
  center: LngLat,
  polygons: Footprint[],
  elevated: ReturnCell[],
  minHeight: number,
) {
  const project = ([lon, lat]: LngLat): LngLat => {
    const [u, v] = lonLatToGrid(grid.frame, lon, lat);
    return [u - center[0], center[1] - v];
  };
  const cells = elevated.filter(({ u, v }) =>
    pointInElement(gridToLonLat(grid.frame, u + center[0], v + center[1]), { polygons }),
  );
  if (cells.length < MIN_SAMPLE) throw Error("Insufficient roof returns within this footprint.");
  const heights = sortNumbers(cells.map(({ z }) => z));
  const median = rounded(quantile(heights, 0.5));
  if (median <= minHeight) throw Error("Roof returns do not rise above the estimated tower base.");
  const error = (predict: (index: number) => number) => {
    const residuals = sortNumbers(cells.map(({ z }, i) => Math.abs(z - predict(i))));
    return { medianErrorM: quantile(residuals, 0.5), p90ErrorM: quantile(residuals, 0.9) };
  };
  let best: {
    shape: string;
    height: number;
    rise: number;
    orientation?: RoofPlan["orientation"];
  } & ReturnType<typeof error> = {
    shape: "flat",
    height: median,
    rise: 0,
    ...error(() => median),
  };
  const points = {
    count: cells.length,
    us: Float32Array.from(cells, ({ u }) => u),
    vs: Float32Array.from(cells, ({ v }) => v),
  };
  const outlines = polygons.map(({ outer, holes }) => ({
    outer: openRing(outer).map(project),
    holes: holes.map((ring) => openRing(ring).map(project)),
  }));
  const plan: RoofPlan = {
    shape: "pyramidal",
    orientation: "along",
    directionFromCompass: false,
    eaves: 0,
    top: 1,
  };
  const profiles: Pick<RoofPlan, "shape" | "orientation">[] = [
    { shape: "pyramidal", orientation: "along" },
    { shape: "dome", orientation: "along" },
    { shape: "gabled", orientation: "along" },
    { shape: "gabled", orientation: "across" },
  ];
  for (const profile of profiles) {
    const surface = roofSurface({ ...plan, ...profile }, outlines);
    if (!surface) continue;
    const fractions = sampleRoofSurfaces([surface], points, 0);
    if (fractions.some((fraction) => !Number.isFinite(fraction))) continue;
    const fMean = mean([...fractions]);
    const hMean = mean(heights);
    const variance = mean([...fractions].map((fraction) => (fraction - fMean) ** 2));
    const covariance = mean(cells.map(({ z }, i) => (z - hMean) * (fractions[i] - fMean)));
    const rise = rounded(covariance / variance);
    if (!Number.isFinite(rise) || rise < 0.5 || rise > Math.max(...heights) - minHeight + 1)
      continue;
    const eaves = rounded(Math.max(minHeight, hMean - rise * fMean));
    const errors = error((i) => eaves + fractions[i] * rise);
    const score = (result: typeof errors) => result.medianErrorM + result.p90ErrorM / 2;
    if (score(errors) + (best.shape === "flat" ? 0.15 : 0.01) >= score(best)) continue;
    best = {
      shape: profile.shape,
      height: rounded(eaves + rise),
      rise,
      orientation: profile.shape === "gabled" ? profile.orientation : undefined,
      ...errors,
    };
  }
  return {
    ...best,
    medianErrorM: rounded(best.medianErrorM),
    p90ErrorM: rounded(best.p90ErrorM),
    elevatedCells: cells.length,
    lidarReturns: cells.reduce((sum, { returns }) => sum + returns, 0),
  };
}

function towerBase(
  model: Analysis["model"],
  candidate: BuildingElement,
  portion: ReturnType<typeof nearbyTower>,
  target?: BuildingElement,
) {
  const parent = model.building;
  const perLevel = levelHeight(parent.properties);
  const { base } = verticalExtent(target?.properties ?? {}, perLevel, parent.properties);
  if (
    target &&
    (target.properties.min_height !== undefined || target.properties.min_floor !== undefined)
  )
    return {
      height: rounded(base),
      source: "existing base tag",
      measuredSurroundM: rounded(portion.low),
    };
  const support = (model.parts.length ? model.parts : [parent])
    .filter((part) => part.id !== target?.id && overlapFraction(candidate, part) >= 0.5)
    .map((part) => minimumRoofHeight(part, parent, candidate.polygons, perLevel))
    .filter((height) => height < portion.threshold && height >= portion.low - 2);
  const height = support.length ? Math.max(...support) : portion.low;
  return {
    height: rounded(height),
    source: support.length ? "supporting draft roof" : "surrounding LiDAR surface",
    measuredSurroundM: rounded(portion.low),
  };
}

export function freeTowerRef(operations: GatewayOperation[], name: string) {
  const used = new Set(
    operations.flatMap((operation) =>
      "ref" in operation && operation.ref
        ? [operation.ref]
        : "refs" in operation
          ? (operation.refs ?? [])
          : [],
    ),
  );
  let ref = name;
  for (let suffix = 2; used.has(ref); suffix++) ref = `${name}-${suffix}`;
  return ref;
}

// A part roof clears the parent shape. Keep inherited roofs on the parts that use them,
// addressing new parts by name so a preceding building batch cannot redirect the edit.
export function transferTowerRoof(
  { model, reference, refs }: Pick<Analysis, "model" | "reference" | "refs">,
  towerId?: string,
) {
  const shape = model.building.properties.roof_shape;
  const operations: GatewayOperation[] = [];
  if (!shape) return operations;
  const names = new Map(Object.entries(refs).map(([name, id]) => [id, "$" + name]));
  for (const part of model.parts) {
    if (part.id === towerId || part.properties.roof_shape) continue;
    // A clipped piece of a continuous gable would acquire its own ridge if retagged.
    if (
      resolvedRoofPlan(part, model.building, levelHeight(model.building.properties))?.shared &&
      (overlapFraction(model.building, part) < 0.999 ||
        overlapFraction(part, model.building) < 0.999)
    )
      throw Error("Resolve the shared roof frame before giving one part its own roof.");
    const id =
      names.get(part.id) ?? reference.parts.find((original) => original.id === part.id)?.id;
    if (!id) throw Error("Give each staged part inheriting the parent roof a named reference.");
    operations.push({ action: "set_tags", id, tags: { "roof:shape": shape } });
  }
  return operations;
}

/**
 * Set the outline's height without moving its parts. A part can read its height from the outline,
 * and the outline's height also sets how tall one of its levels is, so write down in metres what
 * would shift. `tagged` parts are given a height elsewhere in the batch.
 */
export function outlineHeight(
  { building, parts }: Analysis["model"],
  height: number,
  tagged: string[] = [],
  name: (id: string) => string = (id) => id,
): GatewayOperation[] {
  const outline = building.properties;
  const perLevel = levelHeight(outline);
  const pinned = parts.flatMap(({ id, properties }): GatewayOperation[] => {
    const { top, base } = verticalExtent(properties, perLevel, outline);
    const tags: Record<string, string> = {};
    if (properties.height === undefined && !tagged.includes(id)) tags.height = String(rounded(top));
    const level =
      properties.min_floor ?? (outline.min_height === undefined ? outline.min_floor : undefined);
    if (properties.min_height === undefined && level !== undefined)
      tags.min_height = String(rounded(base));
    return Object.keys(tags).length ? [{ action: "set_tags", id: name(id), tags }] : [];
  });
  return [
    ...pinned,
    { action: "set_tags", id: building.id, tags: { height: String(rounded(height)) } },
  ];
}

/** Raise a mapped outline height that a new part exceeds. */
export function raiseOutline(...input: Parameters<typeof outlineHeight>): GatewayOperation[] {
  const [{ building }, height] = input;
  const { height: metres, num_floors: floors } = building.properties;
  if (metres === undefined && floors === undefined) return [];
  return height > verticalExtent(building.properties).top ? outlineHeight(...input) : [];
}

function operationsForTower(
  context: Analysis,
  input: TowerInput,
  geometry: Polygon,
  tags: Record<string, string>,
  target: BuildingElement | undefined,
) {
  const prefix = input.operations ?? [];
  const operations: GatewayOperation[] = [...prefix];
  const { model, reference } = context;
  const frame = metricFrame(reference.building);
  const towerRef = freeTowerRef(prefix, "tower");
  const id = input.part ?? `$${towerRef}`;
  if (!target) {
    const path = openRing(toFootprints(geometry)[0].outer).map((point) =>
      lonLatToGrid(frame, ...point),
    );
    operations.push({
      action: "split_building",
      path,
      closed: true,
      refs: model.parts.length ? [towerRef] : [freeTowerRef(prefix, "base"), towerRef],
    });
  } else if (drawnId(target.id) !== null) {
    operations.push({ action: "reshape_part", id, geometry });
  }
  operations.push({ action: "set_tags", id, tags });
  operations.push(...transferTowerRoof(context, target?.id));
  return operations;
}

/** Read the elevated LiDAR cluster and offer bounded, independently staged model candidates. */
export async function fitTowerProposal(context: Analysis, input: TowerInput) {
  const { building, part, center, radius = 8, shapes = [...towerShapes], top = 4 } = input;
  const { model, revision, refs, stage, signal } = context;
  if (building !== model.building.id) throw Error("Choose the loaded parent building.");
  if (input.revision !== undefined && input.revision !== revision)
    throw Error("Stale revision. Read get_building again.");
  if (
    !Array.isArray(center) ||
    center.length !== 2 ||
    !center.every(Number.isFinite) ||
    Math.abs(center[0]) > 180 ||
    Math.abs(center[1]) >= 90 ||
    !Number.isFinite(radius) ||
    radius < 3 ||
    radius > 25 ||
    !Number.isInteger(top) ||
    top < 1 ||
    top > 4
  )
    throw Error("Provide a WGS84 centre, radius 3–25 m and top 1–4.");
  if (
    !Array.isArray(shapes) ||
    !shapes.length ||
    shapes.some((shape) => !towerShapes.includes(shape)) ||
    new Set(shapes).size !== shapes.length
  )
    throw Error("Choose distinct shapes from square, circle, oval and diamond.");
  const partId = part === undefined ? undefined : resolveRef(new Map(Object.entries(refs)), part);
  const target = model.parts.find(({ id }) => id === partId);
  if (part !== undefined && !target) throw Error("Choose an existing part of this building.");
  if (!pointInElement(center, model.building))
    throw Error("Choose a measured centre inside the building.");
  const grid = context.grid(model.building.polygons);
  if (!grid) throw Error("No usable LiDAR grid.");
  const uv = lonLatToGrid(grid.frame, ...center);
  const cells = sampleCells(grid, uv, radius);
  const evidence = nearbyTower(cells, radius, context.cloud.spacing);
  await initializeHippedRoofGeometry();
  signal.throwIfAborted();
  const fits = shapes
    .flatMap((shape) => fitShape(shape, evidence, radius) ?? [])
    .filter((fit) => fit.score >= 0.45)
    .sort((a, b) => b.score - a.score);
  const candidates = [];
  const skipped = [];
  for (const fit of fits) {
    signal.throwIfAborted();
    try {
      const geometry = footprint(grid, uv, fit);
      const candidate = { id: "candidate", properties: {}, polygons: toFootprints(geometry) };
      if (overlapFraction(candidate, model.building) < 0.999)
        throw Error(
          "The fitted tower crosses the parent boundary. Check the centre, or use round_corner or courtyard_tower.",
        );
      if (target && overlapFraction(candidate, target) < 0.25)
        throw Error("The fitted tower is away from the requested part.");
      const geometryApplied = !target || drawnId(target.id) !== null;
      const scoringPolygons = geometryApplied ? candidate.polygons : target.polygons;
      const base = towerBase(model, candidate, evidence, target);
      const roof = roofFit(grid, uv, scoringPolygons, evidence.elevated, base.height);
      const tags = {
        height: String(roof.height),
        min_height: String(base.height),
        "roof:shape": roof.shape,
        "roof:height": String(roof.rise),
        "roof:orientation": roof.orientation ?? "",
        "roof:direction": "",
      };
      const operations = operationsForTower(context, input, geometry, tags, target);
      stage(operations);
      candidates.push({
        shape: fit.shape,
        score: rounded(fit.score),
        geometry,
        geometryApplied,
        center: gridToLonLat(grid.frame, uv[0] + fit.u, uv[1] + fit.v),
        widthM: rounded(2 * fit.a),
        depthM: rounded(2 * fit.b),
        angleDeg: rounded(((grid.frame.theta + fit.angle) / RADIANS + 360) % 180),
        matchedCells: fit.matched,
        coveredLowerCells: fit.coveredLower,
        roof,
        base,
        tags,
        operations,
      });
    } catch (error) {
      signal.throwIfAborted();
      skipped.push({
        shape: fit.shape,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    if (candidates.length === top) break;
  }
  return {
    building,
    revision,
    part,
    source: context.cloud.source,
    groundZ: grid.ground,
    ...alignmentInfo(context.cloud),
    radiusM: radius,
    evidence: {
      searchCells: cells.length,
      elevatedCells: evidence.elevated.length,
      lowerCells: evidence.lower.length,
      surroundingHeightM: rounded(evidence.low),
      centreHeightM: rounded(evidence.high),
      thresholdM: rounded(evidence.threshold),
    },
    candidates,
    skipped,
    operations: candidates[0]?.operations ?? [],
  };
}
