import type { BuildingElement, BuildingSelection, Footprint, LngLat } from "./buildings";
import { type Bounds, elementBounds, pointInRing } from "./geometry";
import { cloudBounds } from "./lidar";
import type { TileId } from "./osm/tiles";
import { MAPTERHORN_MAX_ZOOM, MAPTERHORN_ZOOM } from "./terrain-config";

/** Mapterhorn publishes 512 px Terrarium-encoded WebP tiles. */
const TILE_SIZE = 512;

/** A little terrain past the outermost context building keeps the mesh readable. */
const TERRAIN_PADDING_M = 20;

const METERS_PER_DEG_LAT = 111320;

interface TerrainTile {
  id: TileId;
  elevations: Float32Array;
}

/** Decoded Mapterhorn terrain for one 3D scene. */
export interface TerrainModel {
  bounds: Bounds;
  tiles: Map<string, TerrainTile>;
  /** Mapterhorn elevation at the lowest sample inside the selected footprint. */
  referenceZ: number;
  /** The zoom the tiles were read at; the 3D view's fixed z13 when absent. */
  zoom?: number;
}

function tileKey({ z, x, y }: TileId): string {
  return `${z}/${x}/${y}`;
}

function clampLatitude(lat: number): number {
  return Math.max(-85.05112878, Math.min(85.05112878, lat));
}

function worldPixel([lon, latitude]: LngLat, zoom = MAPTERHORN_ZOOM): [number, number] {
  const lat = clampLatitude(latitude);
  const radians = (lat * Math.PI) / 180;
  const scale = TILE_SIZE * 2 ** zoom;
  return [
    ((lon + 180) / 360) * scale,
    ((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2) * scale,
  ];
}

function lngLatAtWorldPixel(x: number, y: number, zoom = MAPTERHORN_ZOOM): LngLat {
  const scale = TILE_SIZE * 2 ** zoom;
  const mercator = Math.PI - (2 * Math.PI * y) / scale;
  return [(x / scale) * 360 - 180, (180 / Math.PI) * Math.atan(Math.sinh(mercator))];
}

function tilesForBounds([west, south, east, north]: Bounds, zoom = MAPTERHORN_ZOOM): TileId[] {
  const [minX, minY] = worldPixel([west, north], zoom);
  const [maxX, maxY] = worldPixel([east, south], zoom);
  const firstX = Math.floor((minX - 0.5) / TILE_SIZE);
  const firstY = Math.floor((minY - 0.5) / TILE_SIZE);
  const lastX = Math.floor((maxX + 0.5) / TILE_SIZE);
  const lastY = Math.floor((maxY + 0.5) / TILE_SIZE);
  const tiles: TileId[] = [];
  for (let x = firstX; x <= lastX; x++) {
    for (let y = firstY; y <= lastY; y++) {
      tiles.push({ z: zoom, x, y });
    }
  }
  return tiles;
}

function paddedSelectionBounds(selection: BuildingSelection): Bounds {
  const elements = [selection.building, ...selection.neighbors.map(({ building }) => building)];
  const bounds = elements.reduce<Bounds>(
    ([west, south, east, north], element) => {
      const next = elementBounds(element);
      return [
        Math.min(west, next[0]),
        Math.min(south, next[1]),
        Math.max(east, next[2]),
        Math.max(north, next[3]),
      ];
    },
    [180, 90, -180, -90],
  );
  const middleLat = (bounds[1] + bounds[3]) / 2;
  const latPadding = TERRAIN_PADDING_M / METERS_PER_DEG_LAT;
  const lonPadding = latPadding / Math.max(Math.cos((middleLat * Math.PI) / 180), 0.01);
  return [
    bounds[0] - lonPadding,
    bounds[1] - latPadding,
    bounds[2] + lonPadding,
    bounds[3] + latPadding,
  ];
}

function insideFootprint(point: LngLat, footprint: Footprint): boolean {
  return (
    pointInRing(point, footprint.outer) && !footprint.holes.some((hole) => pointInRing(point, hole))
  );
}

function insideElement(point: LngLat, element: BuildingElement): boolean {
  return element.polygons.some((footprint) => insideFootprint(point, footprint));
}

const minimumElevationCache = new WeakMap<TerrainModel, WeakMap<BuildingElement, number>>();

function rawElevation(model: TerrainModel, pixelX: number, pixelY: number): number | null {
  const tileX = Math.floor(pixelX / TILE_SIZE);
  const tileY = Math.floor(pixelY / TILE_SIZE);
  const tile = model.tiles.get(tileKey({ z: model.zoom ?? MAPTERHORN_ZOOM, x: tileX, y: tileY }));
  if (!tile) return null;
  const localX = ((pixelX % TILE_SIZE) + TILE_SIZE) % TILE_SIZE;
  const localY = ((pixelY % TILE_SIZE) + TILE_SIZE) % TILE_SIZE;
  return tile.elevations[localY * TILE_SIZE + localX];
}

/** Bilinearly sample Mapterhorn at a lon/lat coordinate. */
export function terrainElevation(model: TerrainModel, point: LngLat): number | null {
  const [x, y] = worldPixel(point, model.zoom);
  // Raster texels represent pixel centres. Shift the continuous coordinate so
  // integer indices address those centres before bilinear interpolation.
  const sampleX = x - 0.5;
  const sampleY = y - 0.5;
  const x0 = Math.floor(sampleX);
  const y0 = Math.floor(sampleY);
  const tx = sampleX - x0;
  const ty = sampleY - y0;
  const a = rawElevation(model, x0, y0);
  const b = rawElevation(model, x0 + 1, y0);
  const c = rawElevation(model, x0, y0 + 1);
  const d = rawElevation(model, x0 + 1, y0 + 1);
  if (a === null || b === null || c === null || d === null) return a ?? b ?? c ?? d;
  return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
}

/**
 * Lowest Mapterhorn elevation inside an element. Raster sample centres are the
 * source of truth; boundary vertices are included so a footprint smaller than
 * one z13 pixel still receives a deterministic ground elevation.
 */
export function minimumTerrainElevation(model: TerrainModel, element: BuildingElement): number {
  const cached = minimumElevationCache.get(model)?.get(element);
  if (cached !== undefined) return cached;
  const [west, south, east, north] = elementBounds(element);
  const [minX, minY] = worldPixel([west, north], model.zoom);
  const [maxX, maxY] = worldPixel([east, south], model.zoom);
  let minimum = Infinity;

  for (let y = Math.floor(minY); y <= Math.ceil(maxY); y++) {
    for (let x = Math.floor(minX); x <= Math.ceil(maxX); x++) {
      const point = lngLatAtWorldPixel(x + 0.5, y + 0.5, model.zoom);
      if (!insideElement(point, element)) continue;
      const elevation = rawElevation(model, x, y);
      if (elevation !== null) minimum = Math.min(minimum, elevation);
    }
  }

  for (const footprint of element.polygons) {
    for (const point of footprint.outer) {
      const elevation = terrainElevation(model, point);
      if (elevation !== null) minimum = Math.min(minimum, elevation);
    }
  }

  const center: LngLat = [(west + east) / 2, (south + north) / 2];
  const resolved = Number.isFinite(minimum)
    ? minimum
    : (terrainElevation(model, center) ?? model.referenceZ);
  let byElement = minimumElevationCache.get(model);
  if (!byElement) {
    byElement = new WeakMap();
    minimumElevationCache.set(model, byElement);
  }
  byElement.set(element, resolved);
  return resolved;
}

export function decodeTerrarium(data: Uint8ClampedArray | Uint8Array): Float32Array {
  const elevations = new Float32Array(TILE_SIZE * TILE_SIZE);
  for (let pixel = 0; pixel < elevations.length; pixel++) {
    const at = pixel * 4;
    elevations[pixel] = data[at] * 256 + data[at + 1] + data[at + 2] / 256 - 32768;
  }
  return elevations;
}

/** A tile Mapterhorn does not publish, as opposed to one that failed to arrive. */
const ABSENT = "absent";

async function loadTile(id: TileId, signal?: AbortSignal): Promise<TerrainTile | null> {
  const tile = await probeTile(id, signal);
  return tile === ABSENT ? null : tile;
}

/** Read one tile, telling a tile that does not exist from a read that failed. */
async function probeTile(
  id: TileId,
  signal?: AbortSignal,
): Promise<TerrainTile | typeof ABSENT | null> {
  try {
    const response = await fetch(`/api/terrain/tile/${id.z}/${id.x}/${id.y}`, { signal });
    if (response.status === 404) return ABSENT;
    if (!response.ok) return null;
    const bitmap = await createImageBitmap(await response.blob());
    const canvas = document.createElement("canvas");
    canvas.width = TILE_SIZE;
    canvas.height = TILE_SIZE;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
      bitmap.close();
      return null;
    }
    context.drawImage(bitmap, 0, 0, TILE_SIZE, TILE_SIZE);
    bitmap.close();
    return {
      id,
      elevations: decodeTerrarium(context.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data),
    };
  } catch {
    return null;
  }
}

// A block usually shares a single decoded tile. Only cache successful reads.
const decoded = new WeakMap<typeof loadTile, Map<string, TerrainTile>>();

/** Read the tiles that answer, through the decoded cache of their loader. */
async function loadTiles(
  ids: Iterable<TileId>,
  load: typeof loadTile,
  signal?: AbortSignal,
): Promise<Map<string, TerrainTile>> {
  const cache = decoded.get(load) ?? new Map<string, TerrainTile>();
  decoded.set(load, cache);
  const tiles = new Map<string, TerrainTile>();
  await Promise.all(
    [...ids].map(async (id) => {
      const key = tileKey(id);
      const tile = cache.get(key) ?? (await load(id, signal));
      if (!tile) return;
      if (cache.size >= 32 && !cache.has(key)) cache.delete([...cache.keys()][0]);
      cache.set(key, tile);
      tiles.set(key, tile);
    }),
  );
  return tiles;
}
export async function fetchBuildingTerrain(
  building: BuildingElement,
  signal?: AbortSignal,
  bounds = cloudBounds(building),
  load = loadTile,
): Promise<TerrainModel | null> {
  if (load === loadTile && typeof document === "undefined") return null;
  // Include all ground pairs used by the survey alignment, even when the mesh is smaller.
  const ids = new Map(
    [...tilesForBounds(bounds), ...tilesForBounds(cloudBounds(building))].map((id) => [
      tileKey(id),
      id,
    ]),
  );
  const tiles = await loadTiles(ids.values(), load, signal);
  if (tiles.size === 0) return null;
  const model: TerrainModel = { bounds, tiles, referenceZ: Number.NaN };
  model.referenceZ = minimumTerrainElevation(model, building);
  return Number.isFinite(model.referenceZ) ? model : null;
}

/** A view of laser tiles at the finest zoom stays under this many terrain tiles. */
const FINEST_TILE_LIMIT = 16;

const finestDecoded = new Map<string, TerrainTile>();

/**
 * Mapterhorn terrain over `bounds` at the finest zoom published there, for
 * reading a height against the ground rather than drawing it. The zoom is found
 * by asking from the finest down until a tile exists; a view too wide for the
 * finest zoom is read coarser.
 *
 * Only a tile that does not exist sends the search coarser. A read that failed
 * returns null instead, so a passing fault is asked again on the next look
 * rather than being taken for the region's resolution, and no point is measured
 * against a model with a hole where a tile should have been.
 */
export async function fetchFinestTerrain(
  bounds: Bounds,
  signal?: AbortSignal,
  load = probeTile,
): Promise<TerrainModel | null> {
  if (load === probeTile && typeof document === "undefined") return null;
  const cache = load === probeTile ? finestDecoded : new Map<string, TerrainTile>();
  for (let zoom = MAPTERHORN_MAX_ZOOM; zoom >= MAPTERHORN_ZOOM; zoom--) {
    const ids = tilesForBounds(bounds, zoom);
    if (ids.length > FINEST_TILE_LIMIT && zoom > MAPTERHORN_ZOOM) continue;
    const read = await Promise.all(
      ids.map(async (id) => cache.get(tileKey(id)) ?? (await load(id, signal))),
    );
    if (signal?.aborted || read.includes(null)) return null;
    const tiles = new Map<string, TerrainTile>();
    for (const tile of read) {
      if (tile === null || tile === ABSENT) continue;
      const key = tileKey(tile.id);
      if (cache.size >= 32 && !cache.has(key)) cache.delete([...cache.keys()][0]);
      cache.set(key, tile);
      tiles.set(key, tile);
    }
    if (tiles.size > 0) return { bounds, tiles, referenceZ: Number.NaN, zoom };
  }
  return null;
}

/**
 * How far each point of a cloud stands above the finest Mapterhorn terrain
 * under it, in metres; null when no terrain could be read. A point the terrain
 * does not reach counts as standing on it.
 *
 * The survey's heights are taken as they are: a survey whose datum sits off
 * Mapterhorn's shows that offset on every point alike.
 */
export async function heightsAboveTerrain(
  cloud: { count: number; lon: Float64Array; lat: Float64Array; z: Float32Array },
  signal?: AbortSignal,
  load?: Parameters<typeof fetchFinestTerrain>[2],
): Promise<Float32Array | null> {
  if (cloud.count === 0) return null;
  const bounds: Bounds = [180, 90, -180, -90];
  for (let i = 0; i < cloud.count; i++) {
    bounds[0] = Math.min(bounds[0], cloud.lon[i]);
    bounds[1] = Math.min(bounds[1], cloud.lat[i]);
    bounds[2] = Math.max(bounds[2], cloud.lon[i]);
    bounds[3] = Math.max(bounds[3], cloud.lat[i]);
  }
  const terrain = await fetchFinestTerrain(bounds, signal, load);
  if (!terrain) return null;
  const above = new Float32Array(cloud.count);
  for (let i = 0; i < cloud.count; i++) {
    const ground = terrainElevation(terrain, [cloud.lon[i], cloud.lat[i]]);
    above[i] = ground === null ? 0 : cloud.z[i] - ground;
  }
  return above;
}

export function fetchTerrain(selection: BuildingSelection, signal?: AbortSignal) {
  return fetchBuildingTerrain(selection.building, signal, paddedSelectionBounds(selection));
}
