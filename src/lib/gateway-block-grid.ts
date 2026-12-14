import type { LngLat } from "./buildings";
import type { BlockReader } from "./gateway-reader";
import { reading, surveyIndex } from "./gateway-survey";
import { gridToLonLat } from "./surface-grid";

export type BlockGrid = Awaited<ReturnType<BlockReader["get_survey"]>>;

export interface RoofObservation {
  kind: "pointed_tower" | "flat_topped_tower";
  lonLat: LngLat;
  z: number;
  dropM: number;
  widthM: number;
  depthM: number;
  sectors: number;
  nearby: number;
}

const verticalRelief = 1.5;
const round = (n: number) => +n.toFixed(2);
const sector = (x: number, y: number) => (Math.round((Math.atan2(y, x) * 4) / Math.PI) + 8) % 8;

function raster(grid: BlockGrid) {
  const { columns, rows, cellM, frame, widthM, heightM, values } = grid;
  const middle = (n: number, extent: number) => (n * cellM + Math.min((n + 1) * cellM, extent)) / 2;
  return {
    at: (x: number, y: number) =>
      x < 0 || y < 0 || x >= columns || y >= rows ? -1 : y * columns + x,
    point: (x: number, y: number) => gridToLonLat(frame, middle(x, widthM), -middle(y, heightM)),
    // The survey's short last row and column can be narrower than one cell.
    dimensions: (left: number, top: number, right: number, bottom: number) => ({
      widthM: round(Math.min(widthM, (right + 1) * cellM) - left * cellM),
      depthM: round(Math.min(heightM, (bottom + 1) * cellM) - top * cellM),
    }),
    zAt: (x: number, y: number) => values[y * columns + x],
  };
}

/** A pointed roof falls away on several sides. A ridge stays high along its axis. */
function pointedRoofs(grid: BlockGrid): RoofObservation[] {
  const { columns, values, cellM, groundZ } = grid;
  const { at, point, dimensions } = raster(grid);
  const radius = Math.ceil(3 / cellM);
  const offsets = [];
  for (let y = -radius; y <= radius; y++) {
    for (let x = -radius; x <= radius; x++) {
      const distance = Math.hypot(x, y) * cellM;
      if (distance > 0 && distance <= 3) offsets.push({ x, y, distance, sector: sector(x, y) });
    }
  }
  offsets.sort((a, b) => a.distance - b.distance);
  const peaks: RoofObservation[] = [];
  cells: for (const [index, z] of values.entries()) {
    if (z === null || (groundZ !== null && z < groundZ + 3)) continue;
    const col = index % columns;
    const row = Math.floor(index / columns);
    const rim = Array.from({ length: 8 }, () => -Infinity);
    const shoulder = [];
    let nearby = 0;
    for (const { x, y, distance, sector } of offsets) {
      const i = col + x;
      const j = row + y;
      const k = at(i, j);
      if (k < 0) continue;
      const value = values[k];
      if (value === null) continue;
      if (distance <= 2 && (value > z || (value === z && k < index))) continue cells;
      if (distance <= 1.5 && value >= z - 4) nearby++;
      if (distance >= 2) rim[sector] = Math.max(rim[sector], value);
      if (distance <= 2.5 && value > z - 4) shoulder.push({ i, j, value });
    }
    const observed = rim.filter(Number.isFinite).sort((a, b) => b - a);
    const drop = z - observed[1];
    if (nearby < 2 || observed.length < 6 || drop < verticalRelief) continue;
    const band = shoulder.filter(({ value }) => value >= z - Math.min(drop, 4));
    const cols = [col, ...band.map(({ i }) => i)];
    const rows = [row, ...band.map(({ j }) => j)];
    peaks.push({
      kind: "pointed_tower",
      lonLat: point(col, row),
      z,
      dropM: round(drop),
      sectors: observed.length,
      nearby,
      ...dimensions(Math.min(...cols), Math.min(...rows), Math.max(...cols), Math.max(...rows)),
    });
  }
  return peaks.sort((a, b) => b.dropM - a.dropM);
}

const neighbors = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

/** Find compact, nearly level roof surfaces with independent evidence of a drop around them. */
function flatRoofs(grid: BlockGrid): RoofObservation[] {
  const { columns, values, cellM, groundZ } = grid;
  const { at, point, dimensions, zAt } = raster(grid);
  const groups = new Int32Array(values.length);
  const roofs: RoofObservation[] = [];
  for (const [seed, z] of values.entries()) {
    if (z === null || groups[seed] || (groundZ !== null && z < groundZ + 3)) continue;
    const group = seed + 1;
    const cells = [seed];
    groups[seed] = group;
    let left = seed % columns,
      right = left;
    let top = Math.floor(seed / columns),
      bottom = top;
    for (const i of cells) {
      const x = i % columns;
      const y = Math.floor(i / columns);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      for (const [dx, dy] of neighbors) {
        const k = at(x + dx, y + dy);
        if (k < 0 || groups[k]) continue;
        const height = values[k];
        if (height === null || Math.abs(height - z) > 0.35) continue;
        groups[k] = group;
        cells.push(k);
      }
    }
    const size = dimensions(left, top, right, bottom);
    const short = Math.min(size.widthM, size.depthM);
    const long = Math.max(size.widthM, size.depthM);
    const area = cells.length * cellM ** 2;
    if (short < 1.5 || long > 14 || long / short > 2.75 || area < 3 || area < short * long * 0.6)
      continue;

    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    // Use the nearest measured cells on each outside ray. A missing return
    // stays unknown, and a high extension (such as a ridge) counts against the drop.
    const pad = Math.ceil(1 / cellM);
    const rim = Array.from({ length: 8 }, (): number[] => []);
    for (const [dx, dy] of [...neighbors, [-1, -1], [-1, 1], [1, -1], [1, 1]]) {
      const samples = rim[sector(dx, dy)];
      for (let d = 1; d <= pad; d++) {
        const x1 = dx < 0 ? left - d : dx > 0 ? right + d : left;
        const x2 = dx === 0 ? right : x1;
        const y1 = dy < 0 ? top - d : dy > 0 ? bottom + d : top;
        const y2 = dy === 0 ? bottom : y1;
        for (let col = x1; col <= x2; col++) {
          for (let row = y1; row <= y2; row++) {
            if (at(col, row) < 0) continue;
            const value = zAt(col, row);
            if (value !== null) samples.push(value);
          }
        }
        if (samples.length) break;
      }
    }
    const h = reading(
      cells.map((i) => values[i] ?? z),
      "median",
    );
    const observed = rim.filter((heights) => heights.length).map((hs) => reading(hs, "p90"));
    const lower = observed.filter((value) => h - value >= verticalRelief);
    if (observed.length < 6 || lower.length < 6 || observed.length - lower.length > 1) continue;
    roofs.push({
      kind: "flat_topped_tower",
      lonLat: point(x, y),
      z: h,
      dropM: round(h - Math.max(...lower)),
      sectors: lower.length,
      nearby: cells.length,
      ...size,
    });
  }
  return roofs;
}

export function roofObservations(grid: BlockGrid) {
  const flats = flatRoofs(grid);
  const peaks = pointedRoofs(grid).filter(
    (roof) =>
      !flats.some(
        (flat) =>
          Math.abs(roof.z - flat.z) <= 0.7 &&
          surveyDistance(grid, roof.lonLat, flat.lonLat) <=
            Math.hypot(flat.widthM, flat.depthM) / 2,
      ),
  );
  return [...peaks, ...flats];
}

function surveyDistance({ frame }: BlockGrid, a: LngLat, b: LngLat) {
  return Math.hypot((a[0] - b[0]) * frame.cosLat, a[1] - b[1]) * 111320;
}

export function surveyEvidenceAt(grid: BlockGrid, lonLat: LngLat) {
  const i = surveyIndex(grid, ...lonLat);
  return i < 0 ? null : grid.values[i];
}
