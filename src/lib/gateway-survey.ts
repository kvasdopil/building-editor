import type { LngLat } from "./buildings";
import { boundsCenter, padBounds, type Bounds } from "./geometry";
import { fetchLidarBounds, type LidarCloud } from "./lidar";
import { classOf } from "./lidar-format";
import { tilesForBounds } from "./osm/tiles";
import { sampleRoofSurfaces } from "./roof-sampling";
import { gridToLonLat, lonLatToGrid, type GridFrame } from "./surface-grid";

export const statistics = ["max", "min", "mean", "median", "p50", "p90", "p95", "p99"] as const;
type Statistic = (typeof statistics)[number];
type Mesh = {
  name: string;
  vertices: [number, number, number][];
  indices: number[];
  offsetM?: number;
  groundZ?: number;
};
export interface SurveyInput {
  bbox?: Bounds;
  line?: [LngLat, LngLat];
  cell?: number;
  buffer?: number;
  stat?: Statistic;
  source?: "lidar" | "mesh";
  mesh?: Mesh;
}
export interface Layout {
  bbox: Bounds;
  frame: GridFrame;
  cellM: number;
  bufferM: number;
  columns: number;
  rows: number;
  widthM: number;
  heightM: number;
  line?: [LngLat, LngLat];
}

function validPoint(point: LngLat) {
  return (
    Array.isArray(point) &&
    point.length === 2 &&
    point.every(Number.isFinite) &&
    Math.abs(point[0]) <= 180 &&
    Math.abs(point[1]) <= 85
  );
}

export function checkSurveyBounds(box: Bounds) {
  if (
    !Array.isArray(box) ||
    box.length !== 4 ||
    !validPoint([box[0], box[1]]) ||
    !validPoint([box[2], box[3]]) ||
    box[0] >= box[2] ||
    box[1] >= box[3] ||
    box[2] - box[0] > 0.12 ||
    box[3] - box[1] > 0.012 ||
    tilesForBounds(box).length > 25
  )
    throw Error(
      "Provide a local WGS84 bbox [west,south,east,north] covering at most 25 survey tiles.",
    );
}

export function surveyLayout({
  bbox,
  line,
  cell = 0.5,
  buffer = line ? cell / 2 : 0,
}: SurveyInput): Layout {
  if (
    !Number.isFinite(cell) ||
    cell < 0.1 ||
    cell > 20 ||
    !Number.isFinite(buffer) ||
    buffer < 0 ||
    buffer > 100
  )
    throw Error("Use a cell of 0.1–20 m and a buffer of 0–100 m.");
  if (Boolean(bbox) === Boolean(line)) throw Error("Provide exactly one bbox or line.");
  let bounds: Bounds;
  if (line) {
    if (!Array.isArray(line) || line.length !== 2 || !line.every(validPoint) || !buffer)
      throw Error("Provide two WGS84 endpoints and a positive profile half-width.");
    const [[a, b], [c, d]] = line;
    bounds = padBounds([Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)], buffer);
  } else {
    if (!bbox) throw Error("Provide a bbox.");
    checkSurveyBounds(bbox);
    bounds = padBounds(bbox, buffer);
  }
  checkSurveyBounds(bounds);
  const [lon0, lat0] = line?.[0] ?? [bounds[0], bounds[3]];
  const frame: GridFrame = {
    lon0,
    lat0,
    cosLat: Math.cos((boundsCenter(bounds)[1] * Math.PI) / 180),
    theta: 0,
    uMin: 0,
    vMin: 0,
  };
  const [dx, dy] = lonLatToGrid(frame, ...(line?.[1] ?? [bounds[2], bounds[1]]));
  if (line) frame.theta = Math.atan2(dy, dx);
  const widthM = line ? Math.hypot(dx, dy) : dx,
    heightM = line ? 2 * buffer : -dy;
  const columns = Math.ceil(widthM / cell),
    rows = line ? 1 : Math.ceil(heightM / cell);
  if (!columns || !rows || columns * rows > 500000 || Math.max(columns, rows) > 4096)
    throw Error(
      "Use a nonempty survey up to 500000 cells and 4096 cells per side. Increase cell or narrow the request.",
    );
  return {
    bbox: bounds,
    frame,
    cellM: cell,
    bufferM: buffer,
    columns,
    rows,
    widthM,
    heightM,
    line,
  };
}

/** Row zero starts at the north edge. Line samples follow the first endpoint. */
export function surveyIndex(layout: Layout, lon: number, lat: number) {
  const [u, v] = lonLatToGrid(layout.frame, lon, lat);
  const { widthM, heightM, columns, rows, cellM, line, bufferM } = layout;
  if (
    u < -1e-7 ||
    u > widthM + 1e-7 ||
    (line ? Math.abs(v) > bufferM + 1e-7 : v > 1e-7 || v < -heightM - 1e-7)
  )
    return -1;
  const bin = (distance: number, count: number) =>
    Math.max(0, Math.min(count - 1, Math.floor(distance / cellM)));
  return (line ? 0 : bin(-v, rows) * columns) + bin(u, columns);
}

const middle = (index: number, step: number, end: number) =>
  (index * step + Math.min(end, (index + 1) * step)) / 2;
const round = (n: number) => +n.toFixed(3);
export function reading(values: number[], stat: Statistic) {
  if (stat === "mean") return round(values.reduce((sum, z) => sum + z, 0) / values.length);
  values.sort((a, b) => a - b);
  const p =
    stat === "max" ? 1 : stat === "min" ? 0 : stat === "median" ? 0.5 : Number(stat.slice(1)) / 100;
  const i = p * (values.length - 1),
    lo = Math.floor(i);
  return round(values[lo] + (values[Math.ceil(i)] - values[lo]) * (i - lo));
}

function meshHeights(layout: Layout, mesh?: Mesh) {
  if (
    !mesh ||
    !mesh.name ||
    typeof mesh.name !== "string" ||
    !Array.isArray(mesh.vertices) ||
    !Array.isArray(mesh.indices) ||
    !mesh.indices.length ||
    mesh.indices.length % 3 ||
    mesh.indices.length > 1500000 ||
    mesh.vertices.length > 500000 ||
    !Number.isFinite(mesh.offsetM ?? 0) ||
    (mesh.groundZ !== undefined && !Number.isFinite(mesh.groundZ))
  )
    throw Error("Provide a named, aligned mesh with vertices and triangle indices.");
  const { frame, columns, rows, widthM, heightM, cellM, line } = layout;
  const positions = new Float32Array(mesh.vertices.length * 3);
  for (const [i, vertex] of mesh.vertices.entries()) {
    if (
      !Array.isArray(vertex) ||
      vertex.length !== 3 ||
      !validPoint([vertex[0], vertex[1]]) ||
      !Number.isFinite(vertex[2])
    )
      throw Error("Expected [lon,lat,z_m] mesh vertices.");
    const [u, v] = lonLatToGrid(frame, vertex[0], vertex[1]);
    positions.set([u, vertex[2] + (mesh.offsetM ?? 0), -v], 3 * i);
  }
  for (const index of mesh.indices)
    if (!Number.isSafeInteger(index) || index < 0 || index >= mesh.vertices.length)
      throw Error("Invalid mesh vertex index.");
  const count = columns * rows;
  const us = Float32Array.from({ length: count }, (_, i) => middle(i % columns, cellM, widthM));
  const vs = Float32Array.from({ length: count }, (_, i) =>
    line ? 0 : -middle(Math.floor(i / columns), cellM, heightM),
  );
  const hits = sampleRoofSurfaces(
    [{ positions, indices: Uint32Array.from(mesh.indices) }],
    { count, us, vs },
    0,
  );
  const values = Array.from(hits, (z) => (Number.isFinite(z) ? round(z) : null));
  return {
    source: "mesh",
    survey: mesh.name,
    offsetM: mesh.offsetM ?? 0,
    groundZ: mesh.groundZ ?? null,
    stat: "top_surface",
    values,
    counts: values.map((z) => Number(z !== null)),
  };
}

export function lidarHeights(layout: Layout, cloud: LidarCloud, stat: Statistic) {
  const buckets = new Map<number, number[]>();
  const ground: number[] = [];
  for (let i = 0; i < cloud.count; i++) {
    const index = surveyIndex(layout, cloud.lon[i], cloud.lat[i]);
    if (index < 0) continue;
    if (classOf(cloud.classes[i]) === 2) ground.push(cloud.z[i]);
    const bucket = buckets.get(index) ?? [];
    bucket.push(cloud.z[i]);
    buckets.set(index, bucket);
  }
  const counts = Array.from({ length: layout.rows * layout.columns }, () => 0);
  const values = Array.from({ length: counts.length }, (): number | null => null);
  for (const [index, bucket] of buckets) {
    counts[index] = bucket.length;
    values[index] = reading(bucket, stat);
  }
  return {
    source: "lidar",
    survey: cloud.source,
    groundZ: ground.length ? reading(ground, "median") : null,
    groundReturns: ground.length,
    stat,
    values,
    counts,
  };
}

export async function sampleSurvey(
  input: SurveyInput,
  signal: AbortSignal,
  load = fetchLidarBounds,
) {
  const layout = surveyLayout(input);
  const { source = "lidar", stat = "p95" } = input;
  if (!statistics.includes(stat) || !["lidar", "mesh"].includes(source))
    throw Error("Unknown survey source or statistic.");
  signal.throwIfAborted();
  const cloud = source === "lidar" ? await load(layout.bbox, signal) : null;
  signal.throwIfAborted();
  if (!cloud && source === "lidar") throw Error("LiDAR unavailable in the requested area.");
  const samples = cloud ? lidarHeights(layout, cloud, stat) : meshHeights(layout, input.mesh);
  const missingCells = samples.counts.filter((n) => !n).length;
  const profile = layout.line
    ? samples.values.map((z, i) => {
        const distance = middle(i, layout.cellM, layout.widthM);
        return {
          distanceM: round(distance),
          lonLat: gridToLonLat(layout.frame, distance, 0),
          z,
          count: samples.counts[i],
        };
      })
    : undefined;
  return {
    ...layout,
    ...samples,
    missingCells,
    profile,
    order: layout.line ? "along_line" : "north_to_south_west_to_east",
  };
}
