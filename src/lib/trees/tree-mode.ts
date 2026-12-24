import type { Feature, FeatureCollection, Point } from "geojson";
import type {
  ExpressionSpecification,
  GeoJSONSource,
  LayerSpecification,
  Map as MaplibreMap,
  PointLike,
} from "maplibre-gl";
import type { Footprint } from "../buildings";
import { type Bounds, boundsOverlap, pointsBounds, toFootprints } from "../geometry";
import { MAX_TILES_PER_VIEW } from "../osm/client";
import { leafOf, type TreeLeaf } from "../osm/parse";
import { metersBetween } from "../osm/precision";
import { type TileId, tileBounds, tileKey, tilesInBounds } from "../osm/tiles";
import type { DetectedTree, MappedTree, TreeConfidence } from "./detect";
import { TreeDetector } from "./detector";
import type { TileSearch } from "./search-tile";
import {
  applyTreeEdit,
  changedTreeTags,
  editedTreeTags,
  isEmptyTreeEdit,
  mappedTreeValues,
  pruneTreeEdit,
  type TreeChangeRow,
  treeChangeRows,
  treeTags,
  withoutTreeEditTag,
  type TreeEdit,
  type TreeValues,
} from "./tree-edit";

/**
 * The trees mode of the map, kept apart from the building editor: it owns one
 * source and one layer, reads mapped trees and woods from the OSM tiles the
 * editor already loads, finds unmapped trees in the national laser scan tile by
 * tile, and remembers which of those the user accepted. Nothing here uploads:
 * the accepted trees are handed out for a changeset, and taken back as uploaded.
 */

const SOURCE = "trees";
export const TREE_LAYER = "trees";
const SELECTED_LAYER = "trees-selected";
const CROWN_LAYER = "trees-crowns";

/** Metres per screen pixel at zoom 0 on the equator, for MapLibre's 512 px tiles. */
const METRES_PER_PIXEL_Z0 = 78271.51696;

/**
 * A crown's radius in screen pixels at zoom 0, which the crown layer doubles
 * per zoom level so the circle covers the same ground at every zoom.
 */
const crownRadiusAtZoom0 = (crown: number, lat: number) =>
  crown / 2 / (METRES_PER_PIXEL_Z0 * Math.cos((lat * Math.PI) / 180));
const ACCEPTED_STORAGE_KEY = "building-explorer:accepted-trees";
const UPLOADED_STORAGE_KEY = "building-explorer:uploaded-trees";
const EDITS_STORAGE_KEY = "building-explorer:tree-edits";
const SAVED_EDITS_STORAGE_KEY = "building-explorer:saved-tree-edits";

const MAX_CONCURRENT_TILES = 2;
/** Two crowns closer than this across a tile edge are one tree seen twice. */
const SEAM_MERGE_M = 2.5;
const CLICK_RADIUS_PX = 7;

type TreeKind = "mapped" | "edited" | "proposed" | "accepted" | "woodland";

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

/**
 * What the brush does to the trees it passes over. `approve` accepts proposals
 * and says nothing about what kind of tree each is; a leaf accepts them as that
 * kind and also gives it to the accepted trees it touches.
 */
export type TreeBrushMode = "approve" | TreeLeaf;

/** A proposal the user accepted, kept across reloads until it is uploaded. */
export interface AcceptedTree {
  key: string;
  lon: number;
  lat: number;
  /** Metres. The laser's until the user changes it; zero leaves the tag out of the upload. */
  height: number;
  /** Crown width in metres, on the same terms as `height`. */
  crown: number;
  confidence: TreeConfidence;
  /** The kind the user gave it; absent when they only approved it. */
  leaf?: TreeLeaf;
}

/**
 * A tree this browser uploaded, kept until the OSM data read back shows it. The
 * tile cache can be older than the upload, and without this the same crown
 * would be proposed, accepted and uploaded a second time.
 */
interface UploadedTree {
  id: string;
  lon: number;
  lat: number;
  leaf: TreeLeaf;
}

/** What a brush stroke or a click changed. */
export interface TreeBrushResult {
  accepted: number;
  returned: number;
  /** Accepted trees given another kind. */
  retyped: number;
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
  /** Trees in OSM with a change waiting to be uploaded. */
  edited: number;
  /** Everything waiting to be uploaded, for the changes list. */
  pending: PendingTreeChanges;
  /** The tree whose properties are open, as it is now. */
  selected: SelectedTree | null;
}

/** What trees mode has waiting for OSM, as the changes list shows it. */
export interface PendingTreeChanges {
  /** Accepted trees, by kind. */
  added: Record<TreeLeaf | "unspecified", number>;
  /** Each tree in OSM with a pending change, and the tags it changes. */
  edits: PendingTreeEdit[];
}

export interface PendingTreeEdit {
  /** The OSM element id, `node/123`. */
  id: string;
  rows: TreeChangeRow[];
  /** Where the tree stands; absent while its node is not loaded. */
  at?: { lon: number; lat: number };
}

/** The tree whose properties are open: an accepted proposal, or a tree in OSM. */
export interface SelectedTree extends TreeValues {
  /** The accepted tree's key, or the OSM element id (`node/123`). */
  key: string;
  source: "accepted" | "osm";
  /** How sure the detector was; accepted trees only. */
  confidence?: TreeConfidence;
  /** A tree in OSM with a change waiting to be uploaded. */
  edited: boolean;
  /**
   * An accepted tree: the tags it will be created with. A tree in OSM: the
   * tags the pending change alters, with "" for one it removes.
   */
  tags: Record<string, string>;
  /** A tree in OSM: its tags as read, to show what a change replaces. */
  before?: Record<string, string>;
}

/** A change to one tree in OSM, ready to upload. */
export interface TreeNodeEdit {
  id: string;
  nodeId: number;
  /** The version read, so the API can refuse the change if the node has moved on. */
  version: number;
  lon: number;
  lat: number;
  /** The node's whole tag set after the change. */
  tags: Record<string, string>;
  /** Only what differs, with "" for a tag removed. */
  changes: Record<string, string>;
  /** The node's tags as read, for the review to show what each change replaces. */
  before: Record<string, string>;
}

/** What the properties panel can change on a tree. */
export type AcceptedTreePatch = TreeEdit;

/** What a review of the accepted trees found, before any are uploaded. */
export interface TreeUploadCandidates {
  /** Accepted trees standing in OSM data that is loaded, with no mapped tree beside them. */
  ready: AcceptedTree[];
  /** Accepted trees whose area is not loaded, so nothing says whether they are mapped. */
  unchecked: number;
  /** Accepted trees dropped because OSM now has a tree beside them. */
  alreadyMapped: number;
  /** Changes to trees in OSM whose node is loaded, so its version is known. */
  edits: TreeNodeEdit[];
  /** Changes left out because their tree is not in the loaded data. */
  uncheckedEdits: number;
}

/**
 * What the brush does to the trees `under` it. `erase` takes accepted trees
 * back. `approve` accepts the proposals; a leaf accepts them as that kind and
 * gives it to the accepted trees as well. Changes `accepted` in place.
 */
export function applyBrush(
  accepted: Map<string, AcceptedTree>,
  proposals: Iterable<AcceptedTree>,
  under: (tree: { lon: number; lat: number }) => boolean,
  action: TreeBrushMode | "erase",
): TreeBrushResult {
  const result: TreeBrushResult = { accepted: 0, returned: 0, retyped: 0 };
  if (action === "erase") {
    for (const tree of [...accepted.values()].filter(under)) {
      accepted.delete(tree.key);
      result.returned++;
    }
    return result;
  }
  const leaf = action === "approve" ? undefined : action;
  if (leaf) {
    for (const tree of accepted.values()) {
      if (tree.leaf === leaf || !under(tree)) continue;
      tree.leaf = leaf;
      result.retyped++;
    }
  }
  for (const { key, lon, lat, height, crown, confidence } of [...proposals].filter(under)) {
    accepted.set(key, { key, lon, lat, height, crown, confidence, leaf });
    result.accepted++;
  }
  return result;
}

/**
 * The most a tree's height and crown width can be set to, metres. They are
 * there to stop a slip of the keyboard (215 for 21.5) from reaching OSM, so
 * they sit above any tree this scan covers rather than at a likely one.
 */
export const MAX_TREE_HEIGHT_M = 60;
export const MAX_TREE_CROWN_M = 40;

const clampLength = (value: number, max: number) => Math.min(max, Math.max(0, value));

/**
 * Apply a change from the properties panel to an accepted tree, in place. A
 * length is held between nothing and its limit.
 */
export function patchAcceptedTree(tree: AcceptedTree, patch: AcceptedTreePatch): void {
  if (patch.leaf !== undefined) tree.leaf = patch.leaf ?? undefined;
  if (patch.height !== undefined) tree.height = clampLength(patch.height, MAX_TREE_HEIGHT_M);
  if (patch.crown !== undefined) tree.crown = clampLength(patch.crown, MAX_TREE_CROWN_M);
}

/** A pending change with another laid over it, each length held to its limit. */
export function mergeTreeEdit<T extends TreeEdit>(edit: T, patch: TreeEdit): T {
  const next = { ...edit };
  if (patch.leaf !== undefined) next.leaf = patch.leaf;
  if (patch.height !== undefined) next.height = clampLength(patch.height, MAX_TREE_HEIGHT_M);
  if (patch.crown !== undefined) next.crown = clampLength(patch.crown, MAX_TREE_CROWN_M);
  return next;
}

export const TREE_CONFIDENCES: readonly TreeConfidence[] = ["high", "medium", "low"];
const LEAVES: readonly TreeLeaf[] = ["broad", "needle", "palm"];

function isLeaf(value: unknown): value is TreeLeaf {
  return LEAVES.some((leaf) => leaf === value);
}

function isConfidence(value: unknown): value is TreeConfidence {
  return TREE_CONFIDENCES.some((confidence) => confidence === value);
}

export function isAcceptedTree(value: unknown): value is AcceptedTree {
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
    isConfidence(value.confidence) &&
    (!("leaf" in value) || value.leaf === undefined || isLeaf(value.leaf))
  );
}

function isUploadedTree(value: unknown): value is UploadedTree {
  if (typeof value !== "object" || value === null) return false;
  return (
    "id" in value &&
    typeof value.id === "string" &&
    "lon" in value &&
    typeof value.lon === "number" &&
    "lat" in value &&
    typeof value.lat === "number" &&
    "leaf" in value &&
    isLeaf(value.leaf)
  );
}

function readStored<T>(storageKey: string, isOne: (value: unknown) => value is T): T[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(stored) ? stored.filter(isOne) : [];
  } catch {
    return [];
  }
}

function writeStored(storageKey: string, trees: Iterable<unknown>): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify([...trees]));
  } catch {
    // Private mode or a full store: the choice lasts for this session only.
  }
}

/**
 * Stored trees by key. A length stored before the limits existed is held to
 * them too, so nothing over a limit can be uploaded.
 */
function acceptedByKey(trees: AcceptedTree[]): Map<string, AcceptedTree> {
  for (const tree of trees) patchAcceptedTree(tree, { height: tree.height, crown: tree.crown });
  return new Map(trees.map((tree) => [tree.key, tree]));
}

function readAccepted(): Map<string, AcceptedTree> {
  const trees = readStored(ACCEPTED_STORAGE_KEY, isAcceptedTree);
  return acceptedByKey(trees);
}

function writeAccepted(accepted: Map<string, AcceptedTree>): void {
  writeStored(ACCEPTED_STORAGE_KEY, accepted.values());
}

/** A pending change to a tree in OSM, kept until it is uploaded or discarded. */
export interface StoredTreeEdit extends TreeEdit {
  /** The OSM element id, `node/123`. */
  id: string;
}

const isLength = (value: unknown) => value === undefined || typeof value === "number";

/** Everything pending in Trees mode, to keep somewhere else. */
export interface PendingTrees {
  accepted: AcceptedTree[];
  edits: StoredTreeEdit[];
}

export function isPendingTreeEdit(value: unknown): value is StoredTreeEdit {
  if (typeof value !== "object" || value === null) return false;
  return (
    "id" in value &&
    typeof value.id === "string" &&
    (!("leaf" in value) || value.leaf === undefined || value.leaf === null || isLeaf(value.leaf)) &&
    isLength("height" in value ? value.height : undefined) &&
    isLength("crown" in value ? value.crown : undefined)
  );
}

function isTags(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.values(value).every((tag) => typeof tag === "string")
  );
}

/**
 * What a tree in OSM became in an upload from here: the tags sent and the
 * version OSM answered with. Kept until the loaded data has that version, so a
 * stale tile neither shows the old tags nor offers the old version to edit.
 */
interface SavedEdit {
  id: string;
  version: number;
  tags: Record<string, string>;
  /** Where the node was when it was written, which a later change sends back. */
  lon: number;
  lat: number;
}

function isSavedEdit(value: unknown): value is SavedEdit {
  if (typeof value !== "object" || value === null) return false;
  return (
    "id" in value &&
    typeof value.id === "string" &&
    "version" in value &&
    typeof value.version === "number" &&
    "tags" in value &&
    isTags(value.tags) &&
    "lon" in value &&
    typeof value.lon === "number" &&
    "lat" in value &&
    typeof value.lat === "number"
  );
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
  // A tree in OSM with a change waiting: what OSM has, edged as a pending change.
  edited: { fill: [47, 158, 68, 255], stroke: [123, 44, 191, 255] },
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

const KINDS: readonly TreeKind[] = ["mapped", "edited", "proposed", "accepted", "woodland"];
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

/** The kinds drawn for a tree OSM has. */
const IN_OSM = ["mapped", "edited"];
/** A crown is purple for an accepted tree, green for one in OSM, grey for a proposal. */
const CROWN_COLOUR: ExpressionSpecification = [
  "match",
  ["get", "kind"],
  "accepted",
  "#7b2cbf",
  IN_OSM,
  "#2f9e44",
  "#334155",
];

// ---------------------------------------------------------------- geometry

interface Placed {
  lon: number;
  lat: number;
}

/** Buckets of about 5 m of latitude, for finding trees within the seam distance. */
const seamCell = (value: number) => Math.round(value * 20_000);

function addToBuckets<T extends Placed>(buckets: Map<string, T[]>, tree: T): void {
  const key = `${seamCell(tree.lon)},${seamCell(tree.lat)}`;
  const bucket = buckets.get(key);
  if (bucket) bucket.push(tree);
  else buckets.set(key, [tree]);
}

/** Whether a tree bucketed by `seamCell` stands within the seam distance of `tree`. */
function isNear(buckets: Map<string, Placed[]>, tree: Placed): boolean {
  const cx = seamCell(tree.lon);
  const cy = seamCell(tree.lat);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const near = buckets.get(`${cx + dx},${cy + dy}`) ?? [];
      if (
        near.some(
          (other) => metersBetween([tree.lon, tree.lat], [other.lon, other.lat]) < SEAM_MERGE_M,
        )
      )
        return true;
    }
  }
  return false;
}

/** Polygons of a feature as footprints; anything else yields none. */
function footprintsOf({ geometry }: Feature): Footprint[] {
  return geometry.type === "Polygon" || geometry.type === "MultiPolygon"
    ? toFootprints(geometry)
    : [];
}

const overlaps = (footprint: Footprint, bounds: Bounds) =>
  boundsOverlap(pointsBounds(footprint.outer), bounds);

interface MappedTreeFeature extends MappedTree {
  leaf: TreeLeaf;
  /** The node's version and whole tag set, which changing it needs. */
  version: number;
  tags: Record<string, string>;
}

function mappedTreeOf(feature: Feature): MappedTreeFeature | null {
  const id: unknown = feature.properties?.id;
  const leaf: unknown = feature.properties?.leaf;
  const version: unknown = feature.properties?.version;
  const tags: unknown = feature.properties?.tags;
  if (feature.geometry.type !== "Point" || typeof id !== "string") return null;
  const [lon, lat] = feature.geometry.coordinates;
  return {
    id,
    lon,
    lat,
    leaf: leaf === "needle" || leaf === "palm" ? leaf : "broad",
    version: typeof version === "number" ? version : 0,
    tags: isTags(tags) ? tags : {},
  };
}

export class TreeMode {
  private enabled = false;
  private filter: TreeFilter = DEFAULT_TREE_FILTER;
  private buildings: Footprint[] = [];
  private woods: Footprint[] = [];
  private mapped: MappedTreeFeature[] = [];
  private readonly results = new Map<string, TileSearch>();
  private readonly running = new Set<string>();
  private readonly waiting: TileId[] = [];
  private accepted = readAccepted();
  private uploaded = readStored(UPLOADED_STORAGE_KEY, isUploadedTree);
  /** Proposals as last drawn, for a click to find the one it landed on. */
  private drawn = new Map<string, DetectedTree>();
  /** The seam-merged trees of every searched tile, until another tile arrives. */
  private merged: DetectedTree[] | null = null;
  private stopped = false;
  /** The tree whose properties are open: an accepted tree's key or an OSM id. */
  private selectedKey: string | null = null;
  /** The loaded trees of OSM by id, for a click or a change to find one. */
  private mappedById = new Map<string, MappedTreeFeature>();
  /** Changes to trees in OSM, by id, waiting to be uploaded. */
  private edits = new Map(
    readStored(EDITS_STORAGE_KEY, isPendingTreeEdit).map((edit) => [edit.id, edit]),
  );
  /** What trees in OSM became in uploads from here, until the loaded data shows it. */
  private saved = new Map(
    readStored(SAVED_EDITS_STORAGE_KEY, isSavedEdit).map((edit) => [edit.id, edit]),
  );

  private readonly map: MaplibreMap;
  private readonly minzoom: number;
  private readonly detector = new TreeDetector();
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
    // A tree's crown, drawn to scale under its mark: faint for a proposal,
    // purple once accepted, green for a tree in OSM that has one tagged.
    map.addLayer({
      id: CROWN_LAYER,
      type: "circle",
      source: SOURCE,
      minzoom: this.minzoom,
      filter: [">", ["coalesce", ["get", "crown0"], 0], 0],
      paint: {
        "circle-radius": [
          "interpolate",
          ["exponential", 2],
          ["zoom"],
          0,
          ["get", "crown0"],
          24,
          ["*", ["get", "crown0"], 2 ** 24],
        ],
        "circle-color": CROWN_COLOUR,
        "circle-opacity": ["match", ["get", "kind"], "accepted", 0.16, IN_OSM, 0.12, 0.06],
        "circle-stroke-color": CROWN_COLOUR,
        "circle-stroke-opacity": ["match", ["get", "kind"], "accepted", 0.7, IN_OSM, 0.6, 0.3],
        "circle-stroke-width": 1,
        "circle-pitch-alignment": "map",
      },
    });
    // A ring under the selected tree's mark.
    map.addLayer({
      id: SELECTED_LAYER,
      type: "circle",
      source: SOURCE,
      minzoom: this.minzoom,
      filter: ["==", ["get", "selected"], 1],
      paint: {
        "circle-radius": 13,
        "circle-color": "rgba(123, 44, 191, 0.18)",
        "circle-stroke-color": "#7b2cbf",
        "circle-stroke-width": 2,
      },
    });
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
    else this.publish();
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
    this.mappedById = new Map(this.mapped.map((tree) => [tree.id, tree]));
    this.applySavedEdits();
    this.dropSettledEdits();
    this.forgetUploadedNowMapped();
    if (this.enabled) this.viewChanged();
    else this.publish();
  }

  /** Queue the tiles now in view. Call when the map settles. */
  viewChanged(): void {
    if (!this.enabled || this.stopped) return;
    this.waiting.length = 0;
    for (const tile of this.tilesInView()) {
      const key = tileKey(tile);
      if (this.results.has(key) || this.running.has(key) || !this.hasOsmTile(tile)) continue;
      this.waiting.push(tile);
    }
    this.pump();
    this.publish();
  }

  /**
   * Accept the proposal under the pointer, or open the accepted tree or the
   * tree in OSM there for its properties. A click on none of them closes
   * whichever tree was open.
   */
  click(point: { x: number; y: number }): "accepted" | null {
    if (!this.enabled) return null;
    const box: [PointLike, PointLike] = [
      [point.x - CLICK_RADIUS_PX, point.y - CLICK_RADIUS_PX],
      [point.x + CLICK_RADIUS_PX, point.y + CLICK_RADIUS_PX],
    ];
    for (const hit of this.map.queryRenderedFeatures(box, { layers: [TREE_LAYER] })) {
      const key: unknown = hit.properties.key;
      if (typeof key !== "string") {
        // A tree in OSM, when its node is loaded: one only remembered from an
        // upload has no version to change it by yet.
        const id: unknown = hit.properties.id;
        if (typeof id !== "string" || !this.mappedById.has(id)) continue;
        this.selectedKey = id;
        this.publish();
        return null;
      }
      if (this.accepted.has(key)) {
        this.selectedKey = key;
        this.publish();
        return null;
      }
      const tree = this.drawn.get(key);
      if (!tree || tree.status !== "proposed") continue;
      this.accept(tree);
      writeAccepted(this.accepted);
      this.publish();
      return "accepted";
    }
    this.deselect();
    return null;
  }

  /** Close the open tree's properties. */
  deselect(): void {
    if (this.selectedKey === null) return;
    this.selectedKey = null;
    this.publish();
  }

  /**
   * Change the tree with this key from its properties: an accepted tree in
   * place, a tree in OSM as a pending change. `save: false` is for a drag that
   * calls this on every step; `saveAccepted` stores the result at its end.
   */
  updateTree(key: string, patch: AcceptedTreePatch, save = true): void {
    const tree = this.accepted.get(key);
    const mapped = this.mappedById.get(key);
    if (tree) patchAcceptedTree(tree, patch);
    else if (mapped) {
      // A field put back as OSM has it leaves the change, and a change with
      // no field left is no change.
      const edit = pruneTreeEdit(
        mapped.tags,
        mergeTreeEdit({ ...this.edits.get(key), id: key }, patch),
      );
      if (isEmptyTreeEdit(edit)) this.edits.delete(key);
      else this.edits.set(key, edit);
    } else return;
    if (save) this.saveAccepted();
    this.publish();
  }

  /**
   * Drop every pending change to a tree in OSM, among them one whose tree is
   * no longer loaded, or no longer exists, and so cannot be selected.
   */
  discardAllEdits(): void {
    if (this.edits.size === 0) return;
    this.edits.clear();
    this.saveAccepted();
    this.publish();
  }

  /** Drop what a pending change says about one tag (`height`), and the change with its last. */
  discardEditTag(id: string, tag: string): void {
    const edit = this.edits.get(id);
    if (!edit) return;
    const next = withoutTreeEditTag(edit, tag);
    if (isEmptyTreeEdit(next)) this.edits.delete(id);
    else this.edits.set(id, next);
    this.saveAccepted();
    this.publish();
  }

  /**
   * Open the properties of an accepted tree or a loaded tree in OSM, as a
   * click on it would. Returns where it stands, or null when there is no such tree.
   */
  select(key: string): { lon: number; lat: number } | null {
    const tree = this.accepted.get(key) ?? this.mappedById.get(key);
    if (!tree) return null;
    this.selectedKey = key;
    this.publish();
    return { lon: tree.lon, lat: tree.lat };
  }

  /** Drop the pending change to a tree in OSM. */
  discardEdit(id: string): void {
    if (!this.edits.delete(id)) return;
    this.saveAccepted();
    this.publish();
  }

  /** Copies of the accepted trees and pending changes, to save them elsewhere. */
  pendingTrees(): PendingTrees {
    return {
      accepted: [...this.accepted.values()].map((tree) => ({ ...tree })),
      edits: [...this.edits.values()].map((edit) => ({ ...edit })),
    };
  }

  /** Put other accepted trees and pending changes in place of the present ones. */
  replacePending({ accepted, edits }: PendingTrees): void {
    this.accepted = acceptedByKey(accepted.map((tree) => ({ ...tree })));
    // Merged with itself, which holds each length to its limit.
    this.edits = new Map(edits.map((edit) => [edit.id, mergeTreeEdit(edit, edit)]));
    this.selectedKey = null;
    this.dropSettledEdits();
    this.saveAccepted();
    this.publish();
  }

  /** Where a tree in OSM stands, or null while its node is not loaded. */
  positionOf(id: string): [number, number] | null {
    const tree = this.mappedById.get(id);
    return tree ? [tree.lon, tree.lat] : null;
  }

  /** Take one accepted tree back to the proposals. */
  returnAccepted(key: string): void {
    if (!this.accepted.delete(key)) return;
    writeAccepted(this.accepted);
    this.publish();
  }

  /**
   * Run the brush over every tree within `radius` pixels of any of `points`.
   * `erase` takes accepted trees back. `approve` accepts the shown proposals;
   * a leaf accepts them as that kind and gives it to accepted trees as well.
   * The map is redrawn once; `saveAccepted` stores the result when the stroke
   * ends, since a stroke calls this on every pointer move.
   */
  brush(
    points: { x: number; y: number }[],
    radius: number,
    action: TreeBrushMode | "erase",
  ): TreeBrushResult {
    if (!this.enabled) return { accepted: 0, returned: 0, retyped: 0 };
    const result = applyBrush(
      this.accepted,
      this.drawn.values(),
      (tree) => {
        const at = this.map.project([tree.lon, tree.lat]);
        return points.some((point) => Math.hypot(at.x - point.x, at.y - point.y) <= radius);
      },
      action,
    );
    if (result.accepted + result.returned + result.retyped > 0) this.publish();
    return result;
  }

  /** Store the accepted trees and the pending changes. Call when a stroke or a drag ends. */
  saveAccepted(): void {
    writeAccepted(this.accepted);
    writeStored(EDITS_STORAGE_KEY, this.edits.values());
  }

  private accept({ key, lon, lat, height, crown, confidence }: AcceptedTree): void {
    this.accepted.set(key, { key, lon, lat, height, crown, confidence });
  }

  /**
   * Sort the accepted trees for an upload. Accepted trees outlive the session
   * and the view they were accepted in, so only those standing in OSM data
   * loaded right now are offered: for the rest nothing here says whether
   * somebody has mapped them since. One with a mapped tree beside it is no
   * longer a new tree, and stops being accepted.
   */
  uploadCandidates(): TreeUploadCandidates {
    const mapped = new Map<string, Placed[]>();
    for (const tree of [...this.mapped, ...this.uploaded]) addToBuckets(mapped, tree);
    const candidates: TreeUploadCandidates = {
      ready: [],
      unchecked: 0,
      alreadyMapped: 0,
      edits: [],
      uncheckedEdits: 0,
    };
    // A change is sent with the version its node was read at, so it needs the
    // node loaded; the API refuses it if somebody has changed the tree since.
    for (const edit of this.edits.values()) {
      const tree = this.mappedById.get(edit.id);
      const nodeId = Number(edit.id.split("/")[1]);
      // A node is replaced whole, so one whose version or tags did not arrive
      // intact is never sent: it would be stripped of what is missing here.
      const intact = tree && tree.version > 0 && tree.tags.natural === "tree";
      if (!tree || !intact || !Number.isInteger(nodeId)) {
        candidates.uncheckedEdits++;
        continue;
      }
      const tags = editedTreeTags(tree.tags, edit);
      const changes = changedTreeTags(tree.tags, tags);
      if (Object.keys(changes).length === 0) continue;
      const { id, version, lon, lat } = tree;
      candidates.edits.push({ id, nodeId, version, lon, lat, tags, changes, before: tree.tags });
    }
    // Deleting the entry being visited is safe in a Map.
    for (const tree of this.accepted.values()) {
      const tile = tilesInBounds([tree.lon, tree.lat, tree.lon, tree.lat], 1).at(0);
      if (!tile || !this.hasOsmTile(tile)) candidates.unchecked++;
      else if (isNear(mapped, tree)) {
        this.accepted.delete(tree.key);
        candidates.alreadyMapped++;
      } else candidates.ready.push(tree);
    }
    if (candidates.alreadyMapped > 0) {
      writeAccepted(this.accepted);
      this.publish();
    }
    return candidates;
  }

  /**
   * The trees with these keys are in OSM now, under the node ids given. They
   * stop being accepted and are drawn as mapped from here on, whether or not
   * the OSM tiles read back have caught up.
   */
  markUploaded(trees: { key: string; nodeId: number }[], edited: SavedEdit[] = []): void {
    // A changed tree is drawn as it was sent from here on, and its change is
    // no longer pending.
    for (const saved of edited) {
      this.edits.delete(saved.id);
      this.saved.set(saved.id, saved);
    }
    this.applySavedEdits();
    writeStored(EDITS_STORAGE_KEY, this.edits.values());
    writeStored(SAVED_EDITS_STORAGE_KEY, this.saved.values());
    for (const { key, nodeId } of trees) {
      const tree = this.accepted.get(key);
      if (!tree) continue;
      this.accepted.delete(key);
      this.uploaded.push({
        id: `node/${nodeId}`,
        lon: tree.lon,
        lat: tree.lat,
        leaf: tree.leaf ?? "broad",
      });
    }
    writeAccepted(this.accepted);
    writeStored(UPLOADED_STORAGE_KEY, this.uploaded);
    this.publish();
  }

  /**
   * Give each loaded tree what an upload from here made of it, where the
   * loaded data is still older, and forget an upload the data has caught up
   * with.
   */
  private applySavedEdits(): void {
    if (this.saved.size === 0) return;
    let forgotten = false;
    // Deleting the entry being visited is safe in a Map.
    for (const saved of this.saved.values()) {
      const tree = this.mappedById.get(saved.id);
      if (!tree) continue;
      if (tree.version < saved.version) {
        tree.version = saved.version;
        tree.tags = saved.tags;
        tree.lon = saved.lon;
        tree.lat = saved.lat;
        tree.leaf = leafOf(saved.tags);
      } else if (tree.tags !== saved.tags) {
        this.saved.delete(saved.id);
        forgotten = true;
      }
    }
    if (forgotten) writeStored(SAVED_EDITS_STORAGE_KEY, this.saved.values());
  }

  /** Stop remembering an uploaded tree once the loaded OSM data has it. */
  /**
   * Forget each pending change whose tree, as now read, already says all of
   * it: somebody else made the same change, and there is nothing left to send
   * or to list.
   */
  private dropSettledEdits(): void {
    let dropped = false;
    // Deleting the entry being visited is safe in a Map.
    for (const [id, edit] of this.edits) {
      const tree = this.mappedById.get(id);
      if (!tree || !isEmptyTreeEdit(pruneTreeEdit(tree.tags, edit))) continue;
      this.edits.delete(id);
      dropped = true;
    }
    if (dropped) writeStored(EDITS_STORAGE_KEY, this.edits.values());
  }

  private forgetUploadedNowMapped(): void {
    if (this.uploaded.length === 0) return;
    const mapped = new Map<string, Placed[]>();
    for (const tree of this.mapped) addToBuckets(mapped, tree);
    const ids = new Set(this.mapped.map((tree) => tree.id));
    const kept = this.uploaded.filter((tree) => !ids.has(tree.id) && !isNear(mapped, tree));
    if (kept.length === this.uploaded.length) return;
    this.uploaded = kept;
    writeStored(UPLOADED_STORAGE_KEY, kept);
  }

  clearAccepted(): void {
    this.accepted.clear();
    writeAccepted(this.accepted);
    this.publish();
  }

  stop(): void {
    this.stopped = true;
    this.waiting.length = 0;
    this.detector.stop();
  }

  /** The open tree as the properties panel shows it, or null when it is gone. */
  private selectedTree(key: string): SelectedTree | null {
    const accepted = this.accepted.get(key);
    if (accepted) {
      const { leaf, height, crown, confidence } = accepted;
      return {
        key,
        source: "accepted",
        leaf,
        height,
        crown,
        confidence,
        edited: false,
        tags: treeTags(accepted),
      };
    }
    const mapped = this.mappedById.get(key);
    if (!mapped) return null;
    const edit = this.edits.get(key);
    return {
      key,
      source: "osm",
      ...applyTreeEdit(mappedTreeValues(mapped.tags), edit),
      edited: edit !== undefined,
      tags: edit ? changedTreeTags(mapped.tags, editedTreeTags(mapped.tags, edit)) : {},
      before: mapped.tags,
    };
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
          if (!result) return;
          this.results.set(key, result);
          this.merged = null;
        })
        .finally(() => {
          this.running.delete(key);
          this.publish();
          this.pump();
        });
    }
  }

  /** Search one tile in the detector's worker, with what the map says about it. */
  private search(tile: TileId): Promise<TileSearch | null> {
    const bounds = tileBounds(tile);
    const [west, south, east, north] = bounds;
    return this.detector.search({
      url: `/api/skog/tile/${tile.z}/${tile.x}/${tile.y}`,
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
  }

  /** The tiles the current view would search: none below the live zoom. */
  private tilesInView(): TileId[] {
    if (this.map.getZoom() < this.minzoom) return [];
    const bounds = this.map.getBounds();
    return tilesInBounds(
      [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
      MAX_TILES_PER_VIEW,
    );
  }

  /** Detected trees of every searched tile, with crowns split by a tile edge merged. */
  private detected(): DetectedTree[] {
    if (this.merged) return this.merged;
    const grid = new Map<string, DetectedTree[]>();
    const kept: DetectedTree[] = [];
    const all = [...this.results.values()].flatMap((result) => result.trees);
    all.sort((a, b) => b.points - a.points);
    for (const tree of all) {
      if (isNear(grid, tree)) continue;
      kept.push(tree);
      addToBuckets(grid, tree);
    }
    this.merged = kept;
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
          order: kind === "accepted" || kind === "edited" ? 3 : kind === "mapped" ? 2 : 1,
          ...properties,
        },
      });

    const state: TreeModeState = {
      detecting: this.running.size + this.waiting.length,
      uncovered: this.tilesInView().filter(
        (tile) => this.results.get(tileKey(tile))?.covered === false,
      ).length,
      mapped: this.mapped.length + this.uploaded.length,
      proposed: { high: 0, medium: 0, low: 0 },
      woodland: 0,
      accepted: this.accepted.size,
      edited: this.edits.size,
      pending: {
        added: { unspecified: 0, broad: 0, needle: 0, palm: 0 },
        edits: [...this.edits.values()].map((edit) => {
          const tree = this.mappedById.get(edit.id);
          return {
            id: edit.id,
            rows: treeChangeRows(tree?.tags, edit),
            at: tree && { lon: tree.lon, lat: tree.lat },
          };
        }),
      },
      selected: null,
    };
    for (const tree of this.accepted.values()) state.pending.added[tree.leaf ?? "unspecified"]++;
    // A tree that was returned, cleared or uploaded, or whose node is no
    // longer loaded, is no longer open.
    state.selected = this.enabled && this.selectedKey ? this.selectedTree(this.selectedKey) : null;
    if (!state.selected) this.selectedKey = null;

    for (const tree of this.mapped) {
      const edit = this.edits.get(tree.id);
      const { crown } = applyTreeEdit(mappedTreeValues(tree.tags), edit);
      // A pending kind shows at once; one taken away falls back to the plain mark.
      const leaf = edit?.leaf === undefined ? tree.leaf : (edit.leaf ?? "broad");
      point(tree.lon, tree.lat, leaf, edit ? "edited" : "mapped", {
        id: tree.id,
        selected: tree.id === this.selectedKey ? 1 : 0,
        crown0: this.enabled ? crownRadiusAtZoom0(crown, tree.lat) : 0,
      });
    }
    for (const tree of this.uploaded) {
      point(tree.lon, tree.lat, tree.leaf, "mapped", { id: tree.id });
    }

    // A crown on a tile edge can come back under another key once the
    // neighbouring tile is searched, so an accepted tree also hides whatever
    // is proposed on top of it.
    const taken = new Map<string, Placed[]>();
    for (const tree of [...this.accepted.values(), ...this.uploaded]) addToBuckets(taken, tree);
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
        crown0: crownRadiusAtZoom0(tree.crown, tree.lat),
      });
    }
    // Accepted trees are drawn from what was stored, so they stay on the map
    // whether or not their tile has been searched again this session.
    for (const tree of this.enabled ? this.accepted.values() : []) {
      point(tree.lon, tree.lat, tree.leaf ?? "broad", "accepted", {
        key: tree.key,
        selected: tree.key === this.selectedKey ? 1 : 0,
        crown0: crownRadiusAtZoom0(tree.crown, tree.lat),
      });
    }
    this.drawn = drawn;

    const source = this.map.getSource<GeoJSONSource>(SOURCE);
    void source?.setData({ type: "FeatureCollection", features });
    this.onChange(state);
  }
}
