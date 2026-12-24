import type { FeatureCollection } from "geojson";
import type { BuildingProperties, BuildingSelection, LngLat } from "./buildings";
import type { MaterializedEditState } from "./edit-history";
import { closeRing, openRing, orientRing } from "./geometry";
import {
  applyGeometryEdits,
  geometryHasVertex,
  positionOnSegment,
  type EditableGeometry,
} from "./geometry-edits";
import { geometryTransactionIssue, planGeometryGesture } from "./geometry-transaction";
import { geometriesById, upstreamNodeKeepReason, validFootprint } from "./gateway-geometry";
import { coordinateKey } from "./osm/precision";

/**
 * How far off the straight line between its neighbours a corner may sit and
 * still be a stray node rather than a corner. A cut lands on a wall at the OSM
 * coordinate grid, so a cut end is within a centimetre or two of the line.
 */
const STRAY_NODE_METERS = 0.05;

export interface PartMerge {
  state: MaterializedEditState;
  /** The part that keeps its id and tags. */
  survivor: string;
  /** The drawn part folded into it and removed. */
  absorbed: string;
  /** Nodes of the deleted wall that no longer exist anywhere. */
  removedNodes: number;
}

type Rings = LngLat[][];

function polygonsOf(geometry: EditableGeometry): Rings[] {
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  return polygons.map((rings) => rings.map((ring) => ring.map(([lon, lat]): LngLat => [lon, lat])));
}

function geometryFrom(polygons: Rings[], polygon: boolean): EditableGeometry {
  return polygon && polygons.length === 1
    ? { type: "Polygon", coordinates: polygons[0] }
    : { type: "MultiPolygon", coordinates: polygons };
}

/** The outer ring holding the segment `a`–`b` in either direction, with its open nodes. */
function outerWithEdge(geometry: EditableGeometry, a: string, b: string) {
  const polygons = polygonsOf(geometry);
  for (const [polygonIndex, rings] of polygons.entries()) {
    for (const [ringIndex, ring] of rings.entries()) {
      const nodes = openRing(ring);
      const keys = nodes.map(coordinateKey);
      for (let index = 0; index < keys.length; index++) {
        const next = keys[(index + 1) % keys.length];
        if ((keys[index] === a && next === b) || (keys[index] === b && next === a))
          return { polygons, polygonIndex, ringIndex, nodes, keys };
      }
    }
  }
  return null;
}

function hasEdge(geometry: EditableGeometry, a: string, b: string) {
  return outerWithEdge(geometry, a, b) !== null;
}

/**
 * Join two rings across the contiguous run of nodes they share, starting from
 * the segment `a`–`b`. Returns the merged open ring, starting where the
 * survivor's ring started when that node is still on it, and the shared run.
 */
function spliceRings(
  survivor: LngLat[],
  absorbed: LngLat[],
  a: string,
  b: string,
): { ring: LngLat[]; shared: LngLat[] } | null {
  const n = survivor.length;
  const sKeys = survivor.map(coordinateKey);
  let i = sKeys.findIndex((key, index) => key === a && sKeys[(index + 1) % n] === b);
  if (i < 0) i = sKeys.findIndex((key, index) => key === b && sKeys[(index + 1) % n] === a);
  if (i < 0) return null;
  const p = sKeys[i];
  const q = sKeys[(i + 1) % n];

  // Consistently wound neighbours run a shared wall in opposite directions.
  // Reverse the absorbed ring when it was drawn the other way round.
  let other = absorbed;
  let oKeys = other.map(coordinateKey);
  const m = other.length;
  const opposite = (keys: string[]) =>
    keys.findIndex((key, index) => key === q && keys[(index + 1) % m] === p);
  let j = opposite(oKeys);
  if (j < 0) {
    other = [...other].reverse();
    oKeys = other.map(coordinateKey);
    j = opposite(oKeys);
  }
  if (j < 0) return null;

  // Shared node t sits at survivor[i + t] and other[j + 1 - t].
  const s = (t: number) => sKeys[(((i + t) % n) + n) % n];
  const o = (t: number) => oKeys[(((j + 1 - t) % m) + m) % m];
  let first = 0;
  let last = 1;
  while (last - first + 1 < Math.min(n, m) && s(last + 1) === o(last + 1)) last += 1;
  while (last - first + 1 < Math.min(n, m) && s(first - 1) === o(first - 1)) first -= 1;
  if (last - first + 1 >= Math.min(n, m)) return null;

  const at = <T>(list: T[], index: number) =>
    list[((index % list.length) + list.length) % list.length];
  const shared: LngLat[] = [];
  for (let t = first; t <= last; t++) shared.push(at(survivor, i + t));

  // The survivor from the run's far end round to its near end, then the
  // absorbed ring from the near end round to the far end, ends excluded.
  const ring: LngLat[] = [];
  for (let t = last; t <= first + n; t++) ring.push(at(survivor, i + t));
  const start = j + 1 - first;
  const end = j + 1 - last + m;
  for (let index = start + 1; index < end; index++) ring.push(at(other, index));

  const origin = ring.findIndex((point) => coordinateKey(point) === sKeys[0]);
  return { ring: origin > 0 ? [...ring.slice(origin), ...ring.slice(0, origin)] : ring, shared };
}

/** Drop `key` from a ring when it lies on the straight line between its neighbours. */
function withoutStrayNode(ring: LngLat[], key: string): LngLat[] | null {
  const index = ring.findIndex((point) => coordinateKey(point) === key);
  if (index < 0) return ring;
  if (ring.length <= 3) return null;
  const previous = ring[(index - 1 + ring.length) % ring.length];
  const next = ring[(index + 1) % ring.length];
  if (positionOnSegment(ring[index], previous, next, STRAY_NODE_METERS) === null) return null;
  return ring.filter((_, candidate) => candidate !== index);
}

/** Apply `edit` to every ring of a geometry, or null when any ring refuses it. */
function mapRings(
  geometry: EditableGeometry,
  edit: (ring: LngLat[]) => LngLat[] | null,
): EditableGeometry | null {
  const polygons: Rings[] = [];
  for (const rings of polygonsOf(geometry)) {
    const next: Rings = [];
    for (const ring of rings) {
      const edited = edit(openRing(ring));
      if (!edited) return null;
      next.push(closeRing(edited));
    }
    polygons.push(next);
  }
  return geometryFrom(polygons, geometry.type === "Polygon");
}

/** One ring's nodes, independent of where the ring starts and which way it winds. */
function ringKey(ring: LngLat[]): string {
  const keys = openRing(ring).map(coordinateKey);
  let best: string | null = null;
  for (const order of [keys, [...keys].reverse()]) {
    for (let start = 0; start < order.length; start++) {
      const key = [...order.slice(start), ...order.slice(0, start)].join(";");
      if (best === null || key < best) best = key;
    }
  }
  return best ?? "";
}

function sameGeometry(a: EditableGeometry, b: EditableGeometry): boolean {
  const keys = (geometry: EditableGeometry) =>
    JSON.stringify(polygonsOf(geometry).map((rings) => rings.map(ringKey)));
  return keys(a) === keys(b);
}

/** Which of two parts stays: the one in OSM, or the selected one when both are drawn. */
function mergeRoles(
  { createdParts }: Pick<MaterializedEditState, "createdParts">,
  selectedId: string,
  neighbour: string,
): [survivor: string, absorbed: string] {
  if (neighbour in createdParts) return [selectedId, neighbour];
  if (selectedId in createdParts) return [neighbour, selectedId];
  throw Error("Only a part drawn in this session can be merged away; both of these are in OSM.");
}

/** The outer walls of a part as `from|to` keys, every ring wound the same way. */
function outerWalls({ polygons }: BuildingSelection["selected"]): [string, string][] {
  return polygons.flatMap(({ outer }) => {
    const keys = orientRing(outer, "ccw").map(coordinateKey);
    return keys.map((key, index): [string, string] => [key, keys[(index + 1) % keys.length]]);
  });
}

/**
 * The parts of the same building the selected part can be merged with: they
 * share an outer wall and at least one of the two was drawn in this session.
 * Neighbours run a shared wall in opposite directions. A part running it in the
 * same direction lies on the same side of it, as a tower does on its base, and
 * is not a neighbour. Where two parts stand on the far side of a shared wall,
 * one lies over the other, and merging either would leave the result
 * overlapping the one left out, so neither is offered.
 */
export function mergeableParts(
  { selected, parts }: Pick<BuildingSelection, "selected" | "parts">,
  createdParts: MaterializedEditState["createdParts"],
): string[] {
  const walls = new Set(outerWalls(selected).map(([from, to]) => `${from}|${to}`));
  /** The parts on the far side of each of the selected part's walls. */
  const across = new Map<string, string[]>();
  const sameSide = new Set<string>();
  for (const part of parts) {
    if (part.id === selected.id) continue;
    for (const [from, to] of outerWalls(part)) {
      if (walls.has(`${from}|${to}`)) sameSide.add(part.id);
      const facing = `${to}|${from}`;
      if (walls.has(facing)) across.set(facing, [...(across.get(facing) ?? []), part.id]);
    }
  }
  const facing = [...across.values()];
  const stacked = new Set(facing.filter((ids) => ids.length > 1).flat());
  return [...new Set(facing.flat())].filter(
    (id) =>
      !sameSide.has(id) && !stacked.has(id) && (id in createdParts || selected.id in createdParts),
  );
}

/** Merge the selected part with a neighbour from `mergeableParts`. */
export function mergeSelectedPart(
  features: FeatureCollection,
  before: MaterializedEditState,
  selectedId: string,
  neighbour: string,
): PartMerge {
  return mergeAdjacentParts(features, before, ...mergeRoles(before, selectedId, neighbour));
}

/**
 * Delete the wall between two building parts, folding one into the other.
 *
 * At least one of the two must be a part drawn in this session (`way/-N`): it
 * is the one removed, so nothing upstream is ever deleted. When both are
 * drawn, the selected one survives and keeps its tags. The run of nodes the two
 * share goes from the merged outline; each of those nodes also goes from every
 * other footprint that only carried it as a straight-wall weld, unless an OSM
 * node there has tags or another way uses it. The result is one history step.
 */
export function mergePartsAcrossEdge(
  features: FeatureCollection,
  before: MaterializedEditState,
  selectedId: string,
  edge: [LngLat, LngLat],
): PartMerge {
  const displayed = applyGeometryEdits(features, before.geometryEdits, before.createdParts);
  const geometries = geometriesById(displayed);
  const roles = new Map<string, unknown>();
  for (const feature of displayed.features) {
    const properties = feature.properties as BuildingProperties | null;
    if (typeof properties?.id === "string") roles.set(properties.id, properties.role);
  }
  const a = coordinateKey(edge[0]);
  const b = coordinateKey(edge[1]);
  const selectedGeometry = geometries[selectedId];
  if (!selectedGeometry || !hasEdge(selectedGeometry, a, b))
    throw Error("That wall is not on the selected footprint.");
  if (roles.get(selectedId) !== "part")
    throw Error("Select one of the two parts, not the building outline, to merge them.");

  const neighbours = Object.entries(geometries)
    .filter(([id]) => id !== selectedId && roles.get(id) === "part")
    .filter(([, geometry]) => hasEdge(geometry, a, b))
    .map(([id]) => id);
  if (neighbours.length === 0) throw Error("No other part shares this wall.");
  if (neighbours.length > 1) throw Error("More than one other part shares this wall.");
  const [neighbour] = neighbours;

  const [survivor, absorbed] = mergeRoles(before, selectedId, neighbour);
  return spliceParts(features, before, geometries, survivor, absorbed, a, b);
}

/** Two parts whose shared wall cannot be deleted by splicing their outlines. */
export class UnspliceableMerge extends Error {}

/**
 * Merge `absorbed`, a part drawn in this session, into `survivor` across the
 * first wall of the survivor's outer rings that they share. Throws
 * `UnspliceableMerge` when they share no outer wall or more than one.
 */
export function mergeAdjacentParts(
  features: FeatureCollection,
  before: MaterializedEditState,
  survivor: string,
  absorbed: string,
): PartMerge {
  if (!(absorbed in before.createdParts))
    throw Error("Only a part drawn in this session can be merged away.");
  const displayed = applyGeometryEdits(features, before.geometryEdits, before.createdParts);
  const geometries = geometriesById(displayed);
  const kept = geometries[survivor];
  const gone = geometries[absorbed];
  if (!kept || !gone) throw Error("Unknown part.");
  for (const rings of polygonsOf(kept)) {
    const keys = openRing(rings[0]).map(coordinateKey);
    for (const [index, a] of keys.entries()) {
      const b = keys[(index + 1) % keys.length];
      const wall = outerWithEdge(gone, a, b);
      if (wall?.ringIndex === 0)
        return spliceParts(features, before, geometries, survivor, absorbed, a, b);
    }
  }
  throw new UnspliceableMerge("These parts share no outer wall.");
}

function spliceParts(
  features: FeatureCollection,
  before: MaterializedEditState,
  geometries: Record<string, EditableGeometry>,
  survivor: string,
  absorbed: string,
  a: string,
  b: string,
): PartMerge {
  const kept = outerWithEdge(geometries[survivor], a, b);
  const gone = outerWithEdge(geometries[absorbed], a, b);
  if (!kept || !gone || kept.ringIndex !== 0 || gone.ringIndex !== 0)
    throw new UnspliceableMerge("Only an outer wall can be deleted to merge two parts.");
  const spliced = spliceRings(kept.nodes, gone.nodes, a, b);
  if (!spliced)
    throw new UnspliceableMerge("These parts do not share this wall in a way that can be merged.");

  const sharedKeys = spliced.shared.map(coordinateKey);
  const ends = new Set([sharedKeys[0], sharedKeys[sharedKeys.length - 1]]);
  let ring = spliced.ring;
  const others: Record<string, EditableGeometry> = Object.fromEntries(
    Object.entries(geometries).filter(([id]) => id !== survivor && id !== absorbed),
  );
  const changed: Record<string, EditableGeometry> = {};
  // Interior nodes of the run always leave the merged outline; an end leaves it only when it is
  // a stray node. The checks below decide whether a node also leaves the other footprints.
  let removedNodes = sharedKeys.length - ends.size;
  for (const [index, key] of sharedKeys.entries()) {
    if (upstreamNodeKeepReason(features, before, key, [survivor, absorbed])) continue;
    let nextRing: LngLat[] | null = ring;
    if (ends.has(key)) nextRing = withoutStrayNode(ring, key);
    if (!nextRing) continue;
    const edits: Record<string, EditableGeometry> = {};
    let blocked = false;
    const users = Object.entries({ ...others, ...changed }).filter(([, geometry]) =>
      geometryHasVertex(geometry, spliced.shared[index]),
    );
    for (const [id, geometry] of users) {
      const edited = mapRings(geometry, (candidate) => withoutStrayNode(candidate, key));
      if (!edited) {
        blocked = true;
        break;
      }
      if (!sameGeometry(edited, geometry)) edits[id] = edited;
    }
    if (blocked) continue;
    if (ends.has(key) && nextRing !== ring) removedNodes += 1;
    ring = nextRing;
    Object.assign(changed, edits);
  }

  const outer = closeRing(ring);
  const survivorPolygons = kept.polygons;
  const absorbedPolygons = gone.polygons;
  const mergedPolygons: Rings[] = survivorPolygons.map((rings, index) =>
    index === kept.polygonIndex
      ? [outer, ...rings.slice(1), ...absorbedPolygons[gone.polygonIndex].slice(1)]
      : rings,
  );
  mergedPolygons.push(...absorbedPolygons.filter((_, index) => index !== gone.polygonIndex));
  const merged = geometryFrom(mergedPolygons, geometries[survivor].type === "Polygon");
  if (new Set(ring.map(coordinateKey)).size !== ring.length || !validFootprint(merged))
    throw new UnspliceableMerge(
      "These parts share more than one wall; merging them would leave a crossing.",
    );

  const createdParts = { ...before.createdParts };
  delete createdParts[absorbed];
  const edits = { ...before.edits };
  delete edits[absorbed];
  const planned = planGeometryGesture({
    features,
    geometryEdits: before.geometryEdits,
    createdParts,
    geometries: { ...changed, [survivor]: merged },
  });

  // Merging a slice back leaves the upstream footprints exactly as OSM has
  // them; an override describing no change would only clutter the changes list.
  const raw = geometriesById(features);
  const geometryEdits = { ...planned.geometryEdits };
  for (const id of Object.keys({ ...changed, [survivor]: merged })) {
    const override = geometryEdits[id];
    if (
      override &&
      !override.movedNodes?.length &&
      raw[id] &&
      sameGeometry(raw[id], override.geometry)
    )
      delete geometryEdits[id];
  }

  const state: MaterializedEditState = {
    edits,
    geometryEdits,
    createdParts: planned.createdParts,
  };
  const problem = geometryTransactionIssue(features, before, state);
  if (problem) throw Error(problem);
  return { state, survivor, absorbed, removedNodes };
}
