import type { Feature, FeatureCollection, Point } from "geojson";
import type { GeoJSONSource, LayerSpecification, Map as MaplibreMap, PointLike } from "maplibre-gl";
import type { Footprint, LngLat } from "../buildings";
import type { Bounds } from "../geometry";
import { decodeTile } from "../lidar-format";
import { type TileId, tileBounds, tileKey, tilesInBounds } from "../osm/tiles";
import { type DetectedTree, detectTrees, type MappedTree, type TreeConfidence } from "./detect";

/**
 * The trees mode of the map, kept apart from the building editor: it owns one
 * source and one layer, reads mapped trees and woods from the OSM tiles the
 * editor already loads, finds unmapped trees in the national laser scan tile by
 * tile, and remembers which of those the user accepted. Nothing here uploads.
 */

const SOURCE = "trees";
export const TREE_LAYER = "trees";
const ACCEPTED_STORAGE_KEY = "building-explorer:accepted-trees";

/** Tiles searched per viewport, nearest the centre first: the OSM loader's own cap. */
const MAX_TILES_PER_VIEW = 12;
const MAX_CONCURRENT_TILES = 2;
/** Two crowns closer than this across a tile edge are one tree seen twice. */
const SEAM_MERGE_M = 2.5;
const CLICK_RADIUS_PX = 7;

type TreeLeaf = "broad" | "needle" | "palm";
type TreeKind = "mapped" | "proposed" | "accepted" | "woodland";

export type ConfidenceFilter = Record<TreeConfidence, boolean>;

export interface TreeFilter {
  confidence: ConfidenceFilter;
  /** Show the trees found inside mapped woods; they are never proposals. */
  woodland: boolean;
}

export const DEFAULT_TREE_FILTER: TreeFilter = {
  confidence: { high: true, medium: true, low: false },
  woodland: false,
};

/** A proposal the user accepted, kept across reloads until submission exists. */
interface AcceptedTree {
  key: string;
  lon: number;
  lat: number;
  height: number;
  crown: number;
  confidence: TreeConfidence;
}

export interface TreeModeState {
  /** Tiles still being read or searched. */
  detecting: number;
  /** Tiles in view the laser survey has no points for. */
  uncovered: number;
  mapped: number;
  proposed: Record<TreeConfidence, number>;
  woodland: number;
  accepted: number;
}

const CONFIDENCES: readonly TreeConfidence[] = ["high", "medium", "low"];

function isConfidence(value: unknown): value is TreeConfidence {
  return value === "high" || value === "medium" || value === "low";
}

function isAcceptedTree(value: unknown): value is AcceptedTree {
  if (typeof value !== "object" || value === null) return false;
  return (
    "key" in value &&
    typeof value.key === "string" &&
    "lon" in value &&
    typeof value.lon === "number" &&
    "lat" in value &&
    typeof value.lat === "number" &&
    "height" in value &&
    typeof value.height === "number" &&
    "crown" in value &&
    typeof value.crown === "number" &&
    "confidence" in value &&
    isConfidence(value.confidence)
  );
}

function readAccepted(): Map<string, AcceptedTree> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(ACCEPTED_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(stored)) return new Map();
    return new Map(stored.filter(isAcceptedTree).map((tree) => [tree.key, tree]));
  } catch {
    return new Map();
  }
}

function writeAccepted(accepted: Map<string, AcceptedTree>): void {
  try {
    window.localStorage.setItem(ACCEPTED_STORAGE_KEY, JSON.stringify([...accepted.values()]));
  } catch {
    // Private mode or a full store: the choice lasts for this session only.
  }
}

// --------------------------------------------------------------------- icons

type Rgba = readonly [number, number, number, number];

const WHITE: Rgba = [255, 255, 255, 255];
/**
 * The building editor's own colours: green for what OSM has, purple for a pending change.
 * Each edge is a darker shade of its fill: a white one vanishes on the pale basemap and the
 * mark then reads a size smaller than a proposal beside it.
 */
const KIND_COLOURS: Record<TreeKind, { fill: Rgba; stroke: Rgba }> = {
  mapped: { fill: [47, 158, 68, 255], stroke: [24, 100, 40, 255] },
  proposed: { fill: WHITE, stroke: [51, 65, 85, 255] },
  accepted: { fill: [123, 44, 191, 255], stroke: [76, 29, 149, 255] },
  woodland: { fill: [203, 213, 225, 255], stroke: [100, 116, 139, 255] },
};

const ICON_PIXELS = 26;
const ICON_PIXEL_RATIO = 2;
const ICON_STROKE = 3;

/**
 * How far inside the shape a pixel sits, in pixels; negative outside. A conifer
 * is a triangle pointing up, any other tree one pointing down, a palm a diamond.
 */
function depthInside(leaf: TreeLeaf, x: number, y: number, size: number): number {
  const half = size / 2;
  if (leaf === "palm") return (half - Math.abs(x - half) - Math.abs(y - half)) / Math.SQRT2;
  // Height from the flat side: 0 on it, 1 at the opposite point.
  const along = (leaf === "needle" ? size - 1 - y : y) / (size - 1);
  const halfWidth = half * (1 - along);
  // Distance to the nearer slanted side; its slope is `half` across per `size` up.
  const slanted = ((halfWidth - Math.abs(x - half)) * size) / Math.hypot(size, half);
  return Math.min(slanted, along * (size - 1));
}

function treeImage(leaf: TreeLeaf, kind: TreeKind) {
  const size = ICON_PIXELS;
  const { fill, stroke } = KIND_COLOURS[kind];
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const depth = depthInside(leaf, x + 0.5, y + 0.5, size);
      if (depth < 0) continue;
      data.set(depth < ICON_STROKE ? stroke : fill, (y * size + x) * 4);
    }
  }
  return { width: size, height: size, data };
}

const LEAVES: readonly TreeLeaf[] = ["broad", "needle", "palm"];
const KINDS: readonly TreeKind[] = ["mapped", "proposed", "accepted", "woodland"];
const iconName = (leaf: TreeLeaf, kind: TreeKind) => `tree-${leaf}-${kind}`;

function treeLayer(minzoom: number): LayerSpecification {
  return {
    id: TREE_LAYER,
    type: "symbol",
    source: SOURCE,
    minzoom,
    layout: {
      "icon-image": ["get", "icon"],
      "icon-size": ["interpolate", ["linear"], ["zoom"], minzoom, 0.55, 19, 1.1],
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      // Pending changes on top, then what OSM has, then what is only suggested.
      "symbol-sort-key": ["get", "order"],
    },
    paint: { "icon-opacity": ["get", "opacity"] },
  };
}

// ---------------------------------------------------------------- geometry

const METERS_PER_DEG = 111_320;

function metresBetween(a: { lon: number; lat: number }, b: { lon: number; lat: number }): number {
  const cos = Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot((a.lon - b.lon) * cos, a.lat - b.lat) * METERS_PER_DEG;
}

/** Buckets of about 5 m of latitude, for finding trees within the seam distance. */
const seamCell = (value: number) => Math.round(value * 20_000);

/** Whether a tree bucketed by `seamCell` stands within the seam distance of `tree`. */
function isNear<T extends { lon: number; lat: number }>(
  buckets: Map<string, T[]>,
  tree: { lon: number; lat: number },
): boolean {
  const cx = seamCell(tree.lon);
  const cy = seamCell(tree.lat);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const near = buckets.get(`${cx + dx},${cy + dy}`) ?? [];
      if (near.some((other) => metresBetween(tree, other) < SEAM_MERGE_M)) return true;
    }
  }
  return false;
}

function isRing(value: unknown): value is LngLat[] {
  return (
    Array.isArray(value) &&
    value.every(
      (point) =>
        Array.isArray(point) && typeof point[0] === "number" && typeof point[1] === "number",
    )
  );
}

/** Polygons of a feature as footprints; anything else yields none. */
function footprintsOf(feature: Feature): Footprint[] {
  const { geometry } = feature;
  const polygons =
    geometry.type === "Polygon"
      ? [geometry.coordinates]
      : geometry.type === "MultiPolygon"
        ? geometry.coordinates
        : [];
  const footprints: Footprint[] = [];
  for (const rings of polygons) {
    const [outer, ...holes] = rings;
    if (isRing(outer) && outer.length >= 4) footprints.push({ outer, holes: holes.filter(isRing) });
  }
  return footprints;
}

function overlaps(footprint: Footprint, [west, south, east, north]: Bounds): boolean {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lon, lat] of footprint.outer) {
    minLon = Math.min(minLon, lon);
    maxLon = Math.max(maxLon, lon);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  }
  return minLon <= east && maxLon >= west && minLat <= north && maxLat >= south;
}

interface MappedTreeFeature extends MappedTree {
  leaf: TreeLeaf;
}

function mappedTreeOf(feature: Feature): MappedTreeFeature | null {
  const id: unknown = feature.properties?.id;
  const leaf: unknown = feature.properties?.leaf;
  if (feature.geometry.type !== "Point" || typeof id !== "string") return null;
  const [lon, lat] = feature.geometry.coordinates;
  return { id, lon, lat, leaf: leaf === "needle" || leaf === "palm" ? leaf : "broad" };
}

interface TileResult {
  trees: DetectedTree[];
  /** False when the survey has no points here, so nothing could be searched. */
  covered: boolean;
}

export class TreeMode {
  private enabled = false;
  private filter: TreeFilter = DEFAULT_TREE_FILTER;
  private buildings: Footprint[] = [];
  private woods: Footprint[] = [];
  private mapped: MappedTreeFeature[] = [];
  private readonly results = new Map<string, TileResult>();
  private readonly running = new Set<string>();
  private readonly waiting: TileId[] = [];
  private readonly accepted = readAccepted();
  /** Proposals as last drawn, for a click to find the one it landed on. */
  private drawn = new Map<string, DetectedTree>();
  private stopped = false;

  private readonly map: MaplibreMap;
  private readonly minzoom: number;
  /** Whether the OSM tile has arrived: its buildings and trees shape the search. */
  private readonly hasOsmTile: (tile: TileId) => boolean;
  private readonly onChange: (state: TreeModeState) => void;

  constructor(
    map: MaplibreMap,
    minzoom: number,
    hasOsmTile: (tile: TileId) => boolean,
    onChange: (state: TreeModeState) => void,
  ) {
    this.map = map;
    this.minzoom = minzoom;
    this.hasOsmTile = hasOsmTile;
    this.onChange = onChange;
  }

  /** Add the source, the icons and the layer. Call once the style has loaded. */
  install(): void {
    const { map } = this;
    for (const leaf of LEAVES) {
      for (const kind of KINDS) {
        map.addImage(iconName(leaf, kind), treeImage(leaf, kind), { pixelRatio: ICON_PIXEL_RATIO });
      }
    }
    map.addSource(SOURCE, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer(treeLayer(this.minzoom));
  }

  /**
   * Turn the trees mode on or off. Off, the layer still shows the trees OSM
   * has, as a backdrop to the buildings; proposals, accepted trees and the
   * search belong to the mode.
   */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) this.viewChanged();
    this.publish();
  }

  setFilter(filter: TreeFilter): void {
    this.filter = filter;
    this.publish();
  }

  /** The loader's latest buildings and tree context. */
  setContext(buildings: FeatureCollection, treeContext: FeatureCollection): void {
    this.buildings = buildings.features.flatMap(footprintsOf);
    this.woods = [];
    this.mapped = [];
    for (const feature of treeContext.features) {
      if (feature.properties?.role === "wood") this.woods.push(...footprintsOf(feature));
      else {
        const tree = mappedTreeOf(feature);
        if (tree) this.mapped.push(tree);
      }
    }
    if (this.enabled) this.viewChanged();
    this.publish();
  }

  /** Queue the tiles now in view. Call when the map settles. */
  viewChanged(): void {
    if (!this.enabled || this.stopped || this.map.getZoom() < this.minzoom) return;
    const bounds = this.map.getBounds();
    const view: Bounds = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()];
    this.waiting.length = 0;
    for (const tile of tilesInBounds(view, MAX_TILES_PER_VIEW)) {
      const key = tileKey(tile);
      if (this.results.has(key) || this.running.has(key) || !this.hasOsmTile(tile)) continue;
      this.waiting.push(tile);
    }
    this.pump();
  }

  /** Accept the proposal under the pointer, or take an accepted one back. */
  click(point: { x: number; y: number }): "accepted" | "returned" | null {
    if (!this.enabled) return null;
    const box: [PointLike, PointLike] = [
      [point.x - CLICK_RADIUS_PX, point.y - CLICK_RADIUS_PX],
      [point.x + CLICK_RADIUS_PX, point.y + CLICK_RADIUS_PX],
    ];
    for (const hit of this.map.queryRenderedFeatures(box, { layers: [TREE_LAYER] })) {
      const key: unknown = hit.properties.key;
      if (typeof key !== "string") continue;
      if (this.accepted.delete(key)) {
        writeAccepted(this.accepted);
        this.publish();
        return "returned";
      }
      const tree = this.drawn.get(key);
      if (!tree || tree.status !== "proposed") continue;
      this.accept(tree);
      writeAccepted(this.accepted);
      this.publish();
      return "accepted";
    }
    return null;
  }

  /**
   * Accept every shown proposal within `radius` pixels of `point`, or with
   * `erase` take back every accepted tree there. Returns how many changed.
   */
  brush(point: { x: number; y: number }, radius: number, erase: boolean): number {
    if (!this.enabled) return 0;
    const under = <T extends { lon: number; lat: number }>(trees: Iterable<T>): T[] =>
      [...trees].filter((tree) => {
        const at = this.map.project([tree.lon, tree.lat]);
        return Math.hypot(at.x - point.x, at.y - point.y) <= radius;
      });
    const hit = erase ? under(this.accepted.values()) : under(this.drawn.values());
    if (hit.length === 0) return 0;
    for (const tree of hit) {
      if (erase) this.accepted.delete(tree.key);
      else this.accept(tree);
    }
    writeAccepted(this.accepted);
    this.publish();
    return hit.length;
  }

  private accept({ key, lon, lat, height, crown, confidence }: AcceptedTree): void {
    this.accepted.set(key, { key, lon, lat, height, crown, confidence });
  }

  clearAccepted(): void {
    this.accepted.clear();
    writeAccepted(this.accepted);
    this.publish();
  }

  stop(): void {
    this.stopped = true;
    this.waiting.length = 0;
  }

  private pump(): void {
    while (!this.stopped && this.running.size < MAX_CONCURRENT_TILES && this.waiting.length > 0) {
      const tile = this.waiting.shift();
      if (!tile) break;
      const key = tileKey(tile);
      this.running.add(key);
      void this.search(tile)
        .then((result) => {
          // A failed read is left unrecorded, so the next settle asks again.
          if (result) this.results.set(key, result);
        })
        .finally(() => {
          this.running.delete(key);
          this.publish();
          this.pump();
        });
    }
    this.publish();
  }

  private async search(tile: TileId): Promise<TileResult | null> {
    let buffer: ArrayBuffer;
    try {
      const response = await fetch(`/api/skog/tile/${tile.z}/${tile.x}/${tile.y}`);
      if (!response.ok) return null;
      buffer = await response.arrayBuffer();
    } catch {
      return null;
    }
    const raw = decodeTile(buffer);
    if (!raw || raw.count === 0) return { trees: [], covered: false };
    const bounds = tileBounds(tile);
    const [west, south, east, north] = bounds;
    const trees = detectTrees({
      tile: raw,
      bounds,
      buildings: this.buildings.filter((footprint) => overlaps(footprint, bounds)),
      woods: this.woods.filter((footprint) => overlaps(footprint, bounds)),
      mappedTrees: this.mapped.filter(
        (tree) =>
          tree.lon >= west - 1e-4 &&
          tree.lon <= east + 1e-4 &&
          tree.lat >= south - 1e-4 &&
          tree.lat <= north + 1e-4,
      ),
    });
    return { trees, covered: true };
  }

  /** Keys of the tiles the current view would search. */
  private tilesInView(): string[] {
    if (this.map.getZoom() < this.minzoom) return [];
    const bounds = this.map.getBounds();
    const view: Bounds = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()];
    return tilesInBounds(view, MAX_TILES_PER_VIEW).map(tileKey);
  }

  /** Detected trees of every searched tile, with crowns split by a tile edge merged. */
  private detected(): DetectedTree[] {
    const grid = new Map<string, DetectedTree[]>();
    const kept: DetectedTree[] = [];
    const all = [...this.results.values()].flatMap((result) => result.trees);
    all.sort((a, b) => b.points - a.points);
    for (const tree of all) {
      if (isNear(grid, tree)) continue;
      kept.push(tree);
      const key = `${seamCell(tree.lon)},${seamCell(tree.lat)}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(tree);
      else grid.set(key, [tree]);
    }
    return kept;
  }

  /** Redraw the layer and report the counts. */
  private publish(): void {
    if (this.stopped) return;
    const features: Feature<Point>[] = [];
    const point = (
      lon: number,
      lat: number,
      leaf: TreeLeaf,
      kind: TreeKind,
      properties: Record<string, string | number>,
    ) =>
      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [lon, lat] },
        properties: {
          icon: iconName(leaf, kind),
          kind,
          opacity: 1,
          order: kind === "accepted" ? 3 : kind === "mapped" ? 2 : 1,
          ...properties,
        },
      });

    const state: TreeModeState = {
      detecting: this.running.size + this.waiting.length,
      uncovered: this.tilesInView().filter((key) => this.results.get(key)?.covered === false)
        .length,
      mapped: this.mapped.length,
      proposed: { high: 0, medium: 0, low: 0 },
      woodland: 0,
      accepted: this.accepted.size,
    };

    for (const tree of this.mapped) point(tree.lon, tree.lat, tree.leaf, "mapped", { id: tree.id });

    // A crown on a tile edge can come back under another key once the
    // neighbouring tile is searched, so an accepted tree also hides whatever
    // is proposed on top of it.
    const taken = new Map<string, AcceptedTree[]>();
    for (const tree of this.accepted.values()) {
      const key = `${seamCell(tree.lon)},${seamCell(tree.lat)}`;
      taken.set(key, [...(taken.get(key) ?? []), tree]);
    }
    const drawn = new Map<string, DetectedTree>();
    for (const tree of this.enabled ? this.detected() : []) {
      if (tree.status === "osm" || this.accepted.has(tree.key)) continue;
      if (tree.status === "proposed" && isNear(taken, tree)) continue;
      if (tree.status === "woodland") {
        state.woodland++;
        if (this.filter.woodland) {
          point(tree.lon, tree.lat, "broad", "woodland", { key: tree.key, opacity: 0.7 });
        }
        continue;
      }
      state.proposed[tree.confidence]++;
      if (!this.filter.confidence[tree.confidence]) continue;
      drawn.set(tree.key, tree);
      point(tree.lon, tree.lat, "broad", "proposed", {
        key: tree.key,
        opacity: tree.confidence === "high" ? 1 : tree.confidence === "medium" ? 0.8 : 0.55,
      });
    }
    // Accepted trees are drawn from what was stored, so they stay on the map
    // whether or not their tile has been searched again this session.
    for (const tree of this.enabled ? this.accepted.values() : []) {
      point(tree.lon, tree.lat, "broad", "accepted", { key: tree.key });
    }
    this.drawn = drawn;

    const source = this.map.getSource<GeoJSONSource>(SOURCE);
    void source?.setData({ type: "FeatureCollection", features });
    this.onChange(state);
  }
}

export const TREE_CONFIDENCES = CONFIDENCES;
