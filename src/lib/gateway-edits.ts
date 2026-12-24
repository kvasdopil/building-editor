import { MAX_BUILDINGS } from "./gateway-limits";
import { addPartToBuilding } from "./add-part";
import type { FeatureCollection, Polygon } from "geojson";
import { tagsOf, type BuildingElement, type BuildingWithParts, type LngLat } from "./buildings";
import type { MaterializedEditState } from "./edit-history";
import { applyEditsToBuilding } from "./edits";
import {
  boundsOverlap,
  closestPointOnSegment,
  elementBounds,
  padBounds,
  closeRing,
  elementFeature,
  toFootprints,
} from "./geometry";
import {
  applyGeometryEdits,
  continuesAlongWall,
  geometryHasVertex,
  positionOnSegment,
  createPartFeature,
  geometryVertices,
  ringIsSimple,
  weldVerticesIntoGeometries,
  type EditableGeometry,
} from "./geometry-edits";
import {
  applyWelds,
  geometryTransactionIssue,
  planAddPartGeometry,
  planSliceGeometry,
} from "./geometry-transaction";
import { metersBetween } from "./osm/precision";
import { mergeTags } from "./osm/changeset";
import { hasWritableMembers } from "./osm/member-way";
import { NODE_REUSE_METERS } from "./osm/nodes";
import { normalizeOsmTags, parseMeters } from "./osm/parse";
import { roundToOsmGrid } from "./osm/precision";
import { drawnRef } from "./osm/ref";
import { checkTags, LEVELS_VALUE } from "./osm/validate";
import { firstPartTags, inheritedPartTags, PART_ROOF_KEYS, ROOF_SHAPES } from "./part-tags";
import {
  geometriesById,
  boundary,
  cutPath,
  exteriorPath,
  metricFrame,
  reshapeOutline,
  validFootprint,
  type OutlineChange,
} from "./gateway-geometry";
import { OsmBuildingLookup } from "./osm/building-lookup";
import { sliceBuilding } from "./slice";
import { overlapFraction, PART_OVERLAP_MIN } from "./parts";
import { combineDraftParts, resetBuildings } from "./gateway-repair";
import { mergeAdjacentParts, UnspliceableMerge } from "./merge-parts";
import { movePartBoundary } from "./part-boundary";

type MetricPoint = [number, number];
type Tags = Record<string, string>;
type PartOperation =
  | { action: "create_part"; geometry: Polygon; tags?: Tags; ref?: string }
  | { action: "replace_outline"; id: string; geometry: Polygon }
  | { action: "remove_part"; id: string }
  | { action: "set_tags"; id: string; tags: Tags };

export const DEFAULT_HEIGHT_STEP = 0.5;

export type GatewayOperation =
  | PartOperation
  | { action: "reshape_part"; id: string; geometry: Polygon }
  | { action: "merge_parts"; ids: string[]; keep: string }
  | { action: "revert_building" }
  | { action: "update_outline"; id?: string; change: OutlineChange }
  | { action: "split_building"; path: MetricPoint[]; closed?: boolean; refs?: (string | null)[] }
  | { action: "add_part"; path: MetricPoint[]; refs?: (string | null)[] }
  | { action: "move_part_boundary"; parts: [string, string]; edge: string; offset: MetricPoint }
  | { action: "round_heights"; ids?: string[]; step?: number };

export interface GatewayBatch {
  building: string;
  revision?: string;
  operations: GatewayOperation[];
}

export function gatewayLookup(features: FeatureCollection, state: MaterializedEditState) {
  return new OsmBuildingLookup(
    applyGeometryEdits(features, state.geometryEdits, state.createdParts),
  );
}

export function gatewayTarget(lookup: OsmBuildingLookup, id: string) {
  const group = lookup.select(id);
  if (!group || group.building.id !== id || group.building.properties.role === "part")
    throw Error(`Parent ${id} is not loaded. Zoom to its area on the map and try again.`);
  return group;
}

/** Revision includes upstream versions, effective tags and geometry, and pending status. */
export function gatewayRevision(group: BuildingWithParts): string {
  const sorted = [group.building, ...group.parts.slice().sort((a, b) => a.id.localeCompare(b.id))];
  const snapshot = JSON.stringify(
    sorted.map(({ id, properties, polygons }) => [
      id,
      properties.version,
      !!properties.locally_modified,
      polygons,
      Object.entries(tagsOf(properties)).sort(([a], [b]) => a.localeCompare(b)),
    ]),
  );
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < snapshot.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(snapshot.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16);
}

const shapes: readonly string[] = ["flat", ...ROOF_SHAPES];
const isNumber = (value: string) => /^-?\d+(\.\d+)?$/.test(value) && Number.isFinite(+value);
/** The tags a tool may write, each with the check a non-empty value must pass. */
const validTag: Record<string, (value: string) => boolean> = {
  height: (value) => isNumber(value) && +value > 0,
  "building:levels": (value) => LEVELS_VALUE.test(value) && +value > 0,
  min_height: isNumber,
  "building:min_level": (value) => LEVELS_VALUE.test(value),
  "roof:shape": (value) => shapes.includes(value),
  "roof:orientation": (value) => value === "along" || value === "across",
  "roof:direction": (value) => isNumber(value) && +value >= 0 && +value < 360,
  "roof:height": (value) => isNumber(value) && +value >= 0,
};
function checkedTags(input?: Tags): Tags {
  if (!input || typeof input !== "object" || !Object.keys(input).length)
    throw Error("Provide tags.");
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(validTag, key) || typeof value !== "string")
      throw Error("Unsupported tag or non-string value: " + key);
    if (value && !validTag[key](value)) throw Error("Invalid " + key + " value.");
  }
  return input;
}

/** A flat roof has no ridge or slope, so making a roof flat clears both unless the caller sets them. */
function withoutFlatRoofAxis(tags: Tags): Tags {
  if (tags["roof:shape"] !== "flat") return tags;
  return { "roof:orientation": "", "roof:direction": "", ...tags };
}

function checkedGeometry(parent: BuildingElement, geometry?: Polygon): Polygon {
  if (geometry?.type !== "Polygon" || geometry.coordinates.length !== 1)
    throw Error("Provide a simple GeoJSON Polygon with one ring.");
  const ring = closeRing(
    geometry.coordinates[0].map((point) => {
      if (
        point.length !== 2 ||
        !point.every(Number.isFinite) ||
        Math.abs(point[0]) > 180 ||
        Math.abs(point[1]) > 90
      )
        throw Error("Expected [longitude, latitude].");
      return roundToOsmGrid([point[0], point[1]]);
    }),
  );
  const result: Polygon = { type: "Polygon", coordinates: [ring] };
  if (!ringIsSimple(ring)) throw Error("The part outline crosses itself.");
  const candidate = { id: "candidate", properties: {}, polygons: toFootprints(result) };
  const inside = overlapFraction(candidate, parent);
  if (inside < PART_OVERLAP_MIN)
    throw Error(
      `Only ${Math.floor(inside * 100)}% of this part is over the building outline; at least ${PART_OVERLAP_MIN * 100}% is needed.`,
    );
  return result;
}

const heightText = new Intl.NumberFormat("en", {
  useGrouping: false,
  maximumSignificantDigits: 15,
});

function roundedTags(element: BuildingElement, step: number): Tags {
  const tags = tagsOf(element.properties);
  const changes: Tags = {};
  for (const key of ["height", "min_height", "roof:height"]) {
    const metres = parseMeters(tags[key]);
    if (metres === undefined) continue;
    const steps = metres / step;
    const count = Math.round(steps + Number.EPSILON * Math.abs(steps));
    if (!Number.isSafeInteger(count) || !Number.isFinite(count * step))
      throw Error(`${element.id}: the rounding step cannot represent ${key}.`);
    const value = heightText.format(count === 0 ? 0 : count * step);
    if (+value !== metres) changes[key] = value;
  }
  return changes;
}

function checkFinalTags(
  features: FeatureCollection,
  state: MaterializedEditState,
  tagged: Set<string>,
) {
  const raw = new Map(
    features.features.map((feature) => [feature.properties?.id, feature.properties]),
  );
  // Run upload's own tag checks on the keys upload will treat as changed: every tag of a
  // drawn part, and every pending override of an existing element.
  for (const id of tagged) {
    const drawn = state.createdParts[id];
    const properties = drawn?.properties ?? raw.get(id) ?? undefined;
    const changed = state.edits[id]?.changed ?? {};
    const tags = mergeTags(tagsOf(properties), changed);
    const role = drawn || properties?.role === "part" ? "part" : "building";
    const element = { id, properties: normalizeOsmTags(tags, role), polygons: [] };
    const keys = new Set(Object.keys(drawn ? tags : changed));
    const error = checkTags(element, keys).find((found) => found.level === "error");
    if (error) throw Error(error.message);
  }
}

/** Stage the whole batch off-screen. No change reaches the map until the last check passes. */
export function planGatewayEdits(
  features: FeatureCollection,
  selection: BuildingWithParts,
  before: MaterializedEditState,
  nextId: number,
  operations: PartOperation[],
  stage?: { refs: Map<string, string>; tagged: Set<string> },
) {
  if (!Array.isArray(operations) || !operations.length) throw Error("No operations.");
  const { building, parts } = selection;
  const elements = new Map([building, ...parts].map((e) => [e.id, e]));
  const edits = { ...before.edits },
    createdParts = { ...before.createdParts },
    geometryEdits = { ...before.geometryEdits };
  const created: string[] = [];
  const tagged = stage?.tagged ?? new Set<string>();
  const outlines: Record<string, EditableGeometry> = {};
  const setTags = (element: BuildingElement, tags: Tags) => {
    const { id, properties } = element;
    tagged.add(id);
    const drawn = createdParts[id];
    if (drawn) {
      // Inspector fixes can override a drawn part separately. Replace only
      // the requested keys so an old override cannot mask a new tool edit.
      const pending = edits[id];
      if (pending) {
        const original = { ...pending.original },
          changed = { ...pending.changed };
        for (const key of Object.keys(tags)) {
          delete original[key];
          delete changed[key];
        }
        if (Object.keys(changed).length) edits[id] = { ...pending, changed, original };
        else delete edits[id];
      }
      const updated = mergeTags(tagsOf(drawn.properties), tags);
      createdParts[id] = createPartFeature(id, building.id, drawn.geometry, updated);
      return;
    }
    const previous = edits[id];
    const original = { ...previous?.original },
      changed = { ...previous?.changed };
    for (const [key, value] of Object.entries(tags)) {
      if (!(key in original)) original[key] = tagsOf(properties)[key];
      if ((original[key] ?? "") === value) {
        delete changed[key];
        delete original[key];
      } else changed[key] = value;
    }
    if (Object.keys(changed).length) edits[id] = { original, changed, updatedAt: Date.now() };
    else delete edits[id];
  };
  for (const op of operations) {
    if (op.action === "create_part") {
      const id = drawnRef("way", nextId++);
      const geometry = checkedGeometry(building, op.geometry);
      // Each operation sees earlier tag edits, while Revert keeps the original OSM values.
      const parent = {
        ...building.properties,
        tags: mergeTags(tagsOf(building.properties), edits[building.id]?.changed),
      };
      const defaults = parts.length ? inheritedPartTags(parent) : firstPartTags(parent);
      const tags = mergeTags(
        {},
        { ...defaults, ...(op.tags ? withoutFlatRoofAxis(checkedTags(op.tags)) : {}) },
      );
      createdParts[id] = createPartFeature(id, building.id, geometry, tags);
      outlines[id] = geometry;
      elements.set(id, {
        id,
        properties: createdParts[id].properties,
        polygons: toFootprints(geometry),
      });
      if (stage && op.ref !== undefined) bindRef(stage.refs, op.ref, id);
      created.push(id);
      tagged.add(id);
      continue;
    }
    const element = op.id && elements.get(resolveRef(stage?.refs, op.id));
    if (!element) throw Error("Unknown target in selected building: " + op.id);
    const id = element.id;
    if (op.action === "set_tags") {
      setTags(element, withoutFlatRoofAxis(checkedTags(op.tags)));
      if (id !== building.id && op.tags?.["roof:shape"]) setTags(building, { "roof:shape": "" });
      continue;
    }
    if (!createdParts[id] || createdParts[id].properties.parent_id !== building.id)
      throw Error("Only locally drawn parts can be reshaped or removed.");
    if (op.action === "remove_part") {
      delete createdParts[id];
      delete edits[id];
      delete geometryEdits[id];
      delete outlines[id];
      elements.delete(id);
    } else if (op.action === "replace_outline") {
      const geometry = checkedGeometry(building, op.geometry);
      createdParts[id] = { ...createdParts[id], geometry };
      outlines[id] = geometry;
    } else throw Error("Unsupported operation.");
  }
  if (created.some((id) => createdParts[id]) && !parts.length)
    setTags(building, Object.fromEntries(PART_ROOF_KEYS.map((key) => [key, ""])));
  if (Object.keys(outlines).length) {
    // Share junctions in both directions, including between two newly drawn parts.
    const existing = Object.fromEntries(
      [...elements].map(([id, e]) => [id, elementFeature(e).geometry]),
    );
    const all = { ...existing, ...outlines };
    const welded = {
      ...weldVerticesIntoGeometries({
        candidates: all,
        points: Object.values(outlines).flatMap(geometryVertices),
        tolerance: NODE_REUSE_METERS,
      }),
      ...weldVerticesIntoGeometries({
        candidates: outlines,
        points: Object.values(all).flatMap(geometryVertices),
        tolerance: NODE_REUSE_METERS,
      }),
    };
    applyWelds(geometryEdits, createdParts, welded);
  }
  const state = { edits, geometryEdits, createdParts };
  if (!stage) checkFinalTags(features, state, tagged);
  const issue = geometryTransactionIssue(features, before, state);
  if (issue) throw Error(issue);
  return { state, created: created.filter((id) => createdParts[id]), nextId };
}

function bindRef(refs: Map<string, string>, name: string, id: string) {
  if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name))
    throw Error(
      "Use a reference name beginning with a letter, with up to 64 letters, digits, underscores or hyphens.",
    );
  if (refs.has(name)) throw Error(`Duplicate part reference $${name}.`);
  refs.set(name, id);
}

export function resolveRef(refs: Map<string, string> | undefined, id: string) {
  if (typeof id !== "string") throw Error("Use a building ID or a named part reference.");
  if (!id.startsWith("$")) return id;
  const resolved = refs?.get(id.slice(1));
  if (!resolved)
    throw Error(`Unknown part reference ${id}. Refer to an earlier operation in this batch.`);
  return resolved;
}

function bindOutputs(
  refs: Map<string, string>,
  names: (string | null)[] | undefined,
  ids: string[],
) {
  if (names === undefined) return;
  if (!Array.isArray(names) || names.length > ids.length)
    throw Error(
      `The operation created ${ids.length} part(s), fewer than the provided reference slots.`,
    );
  names.forEach((name, index) => {
    if (name !== null) bindRef(refs, name, ids[index]);
  });
}

function isPartOperation(op: GatewayOperation): op is PartOperation {
  return ["create_part", "replace_outline", "remove_part", "set_tags"].includes(op.action);
}

/** Drawn parts whose outline this batch changed. */
function reshapedParts(before: MaterializedEditState, state: MaterializedEditState) {
  return new Set(
    Object.keys(state.createdParts).filter(
      (id) => state.createdParts[id].geometry !== before.createdParts[id]?.geometry,
    ),
  );
}

/** Corners on one of the walls, with an incident edge that follows that wall. */
function cornersAlongWalls(
  corners: ReturnType<typeof boundary>,
  walls: ReturnType<typeof boundary>,
  tolerance: number,
) {
  return corners
    .filter(({ start, end, vertices, index }) => {
      const prior = vertices[(index + vertices.length - 1) % vertices.length];
      return walls.some(
        ({ start: a, end: b }) =>
          positionOnSegment(start, a, b, tolerance) !== null &&
          continuesAlongWall(start, [prior, end], a, b, tolerance),
      );
    })
    .map((corner) => corner.start);
}

/** How far a drawn part's wall may miss a corner of its own building and still be meant to meet it. */
const NEAR_MISS_METERS = 0.15;

function isRaised(part: BuildingElement) {
  const tags = tagsOf(part.properties);
  return [tags.min_height, tags["building:min_level"]].some(
    (value) => (parseMeters(value) ?? 0) > 0,
  );
}

/**
 * Whether the wall nearest to a point already follows one of the other outlines there.
 * An edge that only crosses the wall does not count: a part that overlaps it slightly has one.
 */
function wallIsShared(
  point: LngLat,
  walls: ReturnType<typeof boundary>,
  others: ReturnType<typeof boundary>,
) {
  const [wall] = walls
    .map(({ start, end }) => ({ start, end, ...closestPointOnSegment(point, start, end) }))
    .sort((a, b) => metersBetween(point, a.closest) - metersBetween(point, b.closest));
  const alongWall = [wall.start, wall.end].map((end): LngLat => {
    const share = Math.min(1, NEAR_MISS_METERS / metersBetween(wall.closest, end));
    return [
      wall.closest[0] + (end[0] - wall.closest[0]) * share,
      wall.closest[1] + (end[1] - wall.closest[1]) * share,
    ];
  });
  return others.some(({ start, end }) => {
    const meets = (at: LngLat) =>
      metersBetween(at, closestPointOnSegment(at, start, end).closest) <= NODE_REUSE_METERS;
    return (
      meets(wall.closest) &&
      alongWall.some((at) => metersBetween(at, wall.closest) > NODE_REUSE_METERS && meets(at))
    );
  });
}

/**
 * Run a drawn part's wall through the corners of its building that it narrowly misses.
 *
 * Coordinates read off a height map miss a real corner by centimetres. Past the
 * node-reuse distance nothing joins them, and the gap between two outlines reaches OSM.
 * Only a drawn wall bends, only where the two outlines run along each other, and never
 * where it already runs along another outline, since that would open a gap on its other side.
 * A raised part keeps its own outline: it hangs over the walls instead of sharing them.
 */
function closeNearMisses(
  features: FeatureCollection,
  before: MaterializedEditState,
  state: MaterializedEditState,
  buildings: string[],
) {
  const changed = reshapedParts(before, state);
  if (!changed.size) return state;
  const lookup = gatewayLookup(features, state);
  const createdParts = { ...state.createdParts };
  for (const id of buildings) {
    const { building, parts } = applyEditsToBuilding(gatewayTarget(lookup, id), state.edits);
    // The outline comes first: of two corners this close together, OSM's is the one to meet.
    const group = [building, ...parts.filter((part) => !isRaised(part))].map((element) => ({
      id: element.id,
      edges: boundary(element),
    }));
    for (const host of group) {
      const drawn = createdParts[host.id];
      if (!drawn) continue;
      const others = group.filter((other) => other !== host);
      const otherEdges = others.flatMap((other) => other.edges);
      const points = others
        .filter((other) => changed.has(host.id) || changed.has(other.id))
        .flatMap((other) => cornersAlongWalls(other.edges, host.edges, NEAR_MISS_METERS))
        .filter((point) => !wallIsShared(point, host.edges, otherEdges));
      const geometry = weldVerticesIntoGeometries({
        candidates: { [host.id]: drawn.geometry },
        points,
        tolerance: NEAR_MISS_METERS,
      })[host.id];
      if (geometry && validFootprint(geometry)) createdParts[host.id] = { ...drawn, geometry };
    }
  }
  return { ...state, createdParts };
}

/** Join a new part junction to a neighbouring outline only along a common wall. */
function shareJunctions(
  features: FeatureCollection,
  before: MaterializedEditState,
  state: MaterializedEditState,
) {
  const changed = reshapedParts(before, state);
  if (!changed.size) return state;
  const applied = applyGeometryEdits(features, state.geometryEdits, state.createdParts);
  const lookup = new OsmBuildingLookup(applied);
  const geometries = geometriesById(applied);
  const sources = lookup.parts
    .filter((p) => changed.has(p.id))
    .map((p) => {
      const previous = before.createdParts[p.id]?.geometry;
      return {
        id: p.id,
        box: padBounds(elementBounds(p), NODE_REUSE_METERS),
        corners: boundary(p).filter(
          ({ start }) => !previous || !geometryHasVertex(previous, start),
        ),
      };
    });
  const next = {
    ...state,
    geometryEdits: { ...state.geometryEdits },
    createdParts: { ...state.createdParts },
  };
  for (const host of [...lookup.buildings, ...lookup.parts]) {
    // An outline edit on a relation whose rings cannot be written would block the upload.
    if (host.properties.osm_type !== "way" && !hasWritableMembers(host.properties)) continue;
    const box = elementBounds(host);
    const nearby = sources.filter((s) => s.id !== host.id && boundsOverlap(s.box, box));
    if (!nearby.length) continue;
    const walls = boundary(host);
    const points = nearby.flatMap(({ corners }) =>
      cornersAlongWalls(corners, walls, NODE_REUSE_METERS),
    );
    if (points.length)
      applyWelds(
        next.geometryEdits,
        next.createdParts,
        weldVerticesIntoGeometries({
          candidates: { [host.id]: geometries[host.id] },
          points,
          tolerance: NODE_REUSE_METERS,
        }),
      );
  }
  return next;
}

/**
 * Two parts sharing one wall merge as the editor's own merge does: the wall's nodes go
 * where they are straight-line points, and an outline left as OSM has it loses its
 * override. Null when they share no single outer wall; the caller then unions them.
 */
function spliceMerge(
  features: FeatureCollection,
  state: MaterializedEditState,
  building: BuildingElement,
  keep: BuildingElement,
  members: BuildingElement[],
) {
  const absorbed = members.find((item) => item !== keep);
  const drawn = absorbed && state.createdParts[absorbed.id];
  if (!absorbed || !drawn || drawn.properties.parent_id !== building.id)
    throw Error("Only locally drawn parts can be reshaped or removed.");
  try {
    return mergeAdjacentParts(features, state, keep.id, absorbed.id).state;
  } catch (error) {
    if (error instanceof UnspliceableMerge) return null;
    throw error;
  }
}

/** Check all guards against the same snapshot, then stage in order without touching editor state. */
export function planGatewayBatch(
  features: FeatureCollection,
  before: MaterializedEditState,
  nextId: number,
  batches: GatewayBatch[],
) {
  if (!Array.isArray(batches) || !batches.length || batches.length > MAX_BUILDINGS)
    throw Error(`Provide 1 to ${MAX_BUILDINGS} building batches.`);
  const initial = gatewayLookup(features, before);
  const resets = new Set<string>();
  const seen = new Set<string>();
  for (const { building, revision, operations } of batches) {
    if (typeof building !== "string" || seen.has(building))
      throw Error("Use one batch per building ID.");
    seen.add(building);
    if (!Array.isArray(operations) || operations.length === 0 || operations.length > 200)
      throw Error("Provide 1 to 200 operations per building.");
    if (operations.some((op) => op.action === "revert_building")) {
      if (operations.length !== 1)
        throw Error("Reset must be the only operation on this building.");
      resets.add(building);
    }
    const group = gatewayTarget(initial, building);
    if (
      revision !== undefined ||
      batches.length > 1 ||
      operations.some((op) => !isPartOperation(op))
    ) {
      if (revision !== gatewayRevision(applyEditsToBuilding(group, before.edits)))
        throw Error(`${building}: stale or missing revision. Read get_building or get_area again.`);
    }
  }

  let state = resets.size ? resetBuildings(features, before, resets) : before;
  const tagged = new Set<string>();
  const results: { building: string; created: string[]; refs: Record<string, string> }[] = [];
  for (const batch of batches) {
    const created: string[] = [];
    const refs = new Map<string, string>();
    const frame = metricFrame(gatewayTarget(initial, batch.building).building);
    let queued: PartOperation[] = [];
    const target = () => gatewayTarget(gatewayLookup(features, state), batch.building);
    const flush = () => {
      if (!queued.length) return;
      const plan = planGatewayEdits(features, target(), state, nextId, queued, {
        refs,
        tagged,
      });
      ({ state, nextId } = plan);
      created.push(...plan.created);
      queued = [];
    };
    for (const op of batch.operations) {
      if (op.action === "revert_building") continue;
      if (isPartOperation(op)) {
        queued.push(op);
        continue;
      }
      // Reshapes in a row land together. Applied one by one, each would pick up the
      // corners its neighbours are about to lose.
      if (op.action === "reshape_part") {
        queued.push({ action: "replace_outline", id: op.id, geometry: op.geometry });
        continue;
      }
      flush();
      const raw = target();
      const { building, parts } = applyEditsToBuilding(raw, state.edits);
      const element = (id: string) => {
        const resolved = resolveRef(refs, id);
        const found = [building, ...parts].find((item) => item.id === resolved);
        if (!found) throw Error("Unknown target in selected building: " + id);
        return found;
      };
      if (op.action === "merge_parts") {
        if (!Array.isArray(op.ids) || op.ids.length < 2)
          throw Error("Provide at least two part IDs.");
        const keep = element(op.keep);
        const members = op.ids.map(element);
        if (
          !members.includes(keep) ||
          new Set(members).size !== members.length ||
          members.includes(building)
        )
          throw Error("Use distinct part IDs including the part to keep.");
        const spliced =
          members.length === 2 ? spliceMerge(features, state, building, keep, members) : null;
        if (spliced) {
          state = spliced;
          continue;
        }
        for (const item of members) {
          if (item !== keep) queued.push({ action: "remove_part", id: item.id });
        }
        const geometry = combineDraftParts(members);
        const local = state.createdParts[keep.id];
        if (local) {
          if (local.properties.parent_id !== building.id) throw Error("Unrelated draft part.");
          state = {
            ...state,
            createdParts: { ...state.createdParts, [keep.id]: { ...local, geometry } },
          };
        } else {
          state = {
            ...state,
            geometryEdits: {
              ...state.geometryEdits,
              [keep.id]: { ...state.geometryEdits[keep.id], geometry, kind: "slice" },
            },
          };
        }
        flush();
      } else if (op.action === "update_outline") {
        state = reshapeOutline(
          features,
          state,
          op.id === undefined ? building : element(op.id),
          op.change,
          frame,
        );
      } else if (op.action === "move_part_boundary") {
        if (!Array.isArray(op.parts) || op.parts.length !== 2)
          throw Error("Provide two different part IDs.");
        const first = element(op.parts[0]);
        const second = element(op.parts[1]);
        if (first.id === second.id || first.id === building.id || second.id === building.id)
          throw Error("Provide two different part IDs.");
        state = movePartBoundary(features, state, [first, second], op.edge, op.offset, frame);
      } else if (op.action === "round_heights") {
        const step = op.step ?? DEFAULT_HEIGHT_STEP;
        if (!Number.isFinite(step) || step <= 0)
          throw Error("The height step must be positive and finite.");
        if (op.ids !== undefined && (!Array.isArray(op.ids) || !op.ids.length))
          throw Error("Provide at least one target ID or omit ids to round the whole building.");
        for (const item of op.ids?.map(element) ?? [building, ...parts]) {
          const tags = roundedTags(item, step);
          if (Object.keys(tags).length) queued.push({ action: "set_tags", id: item.id, tags });
        }
        flush();
      } else if (op.action === "split_building" || op.action === "add_part") {
        let plan;
        if (op.action === "split_building") {
          let reason = "The cut could not be applied.";
          if (op.closed !== undefined && typeof op.closed !== "boolean")
            throw Error("closed must be a boolean.");
          const closed = op.closed ?? false;
          const path = cutPath(building, parts, op.path, closed, frame);
          const result = sliceBuilding(building, parts, path, closed, (message) => {
            reason = message;
          });
          if (!result) throw Error(reason);
          plan = planSliceGeometry(state, building, parts, result, nextId);
        } else {
          const path = exteriorPath(building, op.path, frame);
          const result = addPartToBuilding(building, parts.length, path);
          if (!result)
            throw Error(
              "The new part must stay outside and share a boundary segment with the building outline.",
            );
          plan = planAddPartGeometry(
            state,
            building,
            parts,
            result,
            [path[0], path[path.length - 1]],
            nextId,
          );
        }
        const ids: string[] = [];
        for (; nextId < plan.nextPartId; nextId++) ids.push(drawnRef("way", nextId));
        bindOutputs(refs, op.refs, ids);
        created.push(...ids);
        if (!parts.length) {
          const clear = Object.fromEntries(PART_ROOF_KEYS.map((key) => [key, ""]));
          queued.push({ action: "set_tags", id: building.id, tags: clear });
          flush();
        }
        state = { ...state, geometryEdits: plan.geometryEdits, createdParts: plan.createdParts };
      } else throw Error("Unsupported operation.");
    }
    flush();
    results.push({
      building: batch.building,
      created: created.filter((id) => state.createdParts[id]),
      refs: Object.fromEntries([...refs].filter(([, id]) => state.createdParts[id])),
    });
  }
  const edited = batches.map(({ building }) => building);
  state = closeNearMisses(features, before, state, edited);
  state = shareJunctions(features, before, state);
  checkFinalTags(features, state, tagged);
  const problem = geometryTransactionIssue(features, before, state);
  if (problem) throw Error(problem);
  return { state, results, nextId };
}
