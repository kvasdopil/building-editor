import type { FeatureCollection } from "geojson";
import { type BuildingProperties, type LngLat, tagsOf } from "../buildings";
import type { CompoundEdit, MaterializedEditState } from "../edit-history";
import type { BuildingEdit, EditMap } from "../edits";
import { type Bounds, pointsBounds } from "../geometry";
import {
  type CreatedPartMap,
  GEOMETRY_KINDS,
  type GeometryEditMap,
  geometryVertices,
  type NodeMove,
} from "../geometry-edits";
import { drawnId, parseOsmRef } from "../osm/ref";
import { treeChangeRows } from "../trees/tree-edit";
import { isAcceptedTree, isPendingTreeEdit, type PendingTrees } from "../trees/tree-mode";
import { isRecord } from "./meta";

/**
 * The content of a saved changeset: everything the editor holds as pending,
 * buildings and trees together. The browser writes it and the browser reads it
 * back; the server keeps it as it came.
 */
export interface ChangesetContent extends MaterializedEditState {
  schemaVersion: 1;
  /** Edits that changed several footprints together, which must be reverted together. */
  compoundEdits: CompoundEdit[];
  trees: PendingTrees;
}

/** Nothing pending. */
export const EMPTY_CONTENT: ChangesetContent = {
  schemaVersion: 1,
  edits: {},
  geometryEdits: {},
  createdParts: {},
  compoundEdits: [],
  trees: { accepted: [], edits: [] },
};

// ------------------------------------------------------------------- reading

const isRecordOf = <T>(value: unknown, isOne: (entry: unknown) => entry is T) =>
  isRecord(value) && Object.values(value).every(isOne);

const isText = (value: unknown): value is string => typeof value === "string";

/** A tag's value before an edit, which is absent when OSM had none. */
const isOptionalText = (value: unknown): value is string | undefined =>
  value === undefined || isText(value);

const isElementId = (id: string) => parseOsmRef(id) !== null || drawnId(id) !== null;

/** What is pending for each element, by its id. */
const isElementMap = (value: unknown, isOne: (entry: unknown) => boolean) =>
  isRecord(value) && Object.entries(value).every(([id, entry]) => isElementId(id) && isOne(entry));

function isPosition(value: unknown): value is LngLat {
  return Array.isArray(value) && value.length >= 2 && value.every((n) => Number.isFinite(n));
}

const isRings = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((ring) => Array.isArray(ring) && ring.length >= 4 && ring.every(isPosition));

function isEditableGeometry(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === "Polygon") return isRings(value.coordinates);
  return (
    value.type === "MultiPolygon" &&
    Array.isArray(value.coordinates) &&
    value.coordinates.length > 0 &&
    value.coordinates.every(isRings)
  );
}

function isBuildingEdit(value: unknown): value is BuildingEdit {
  return (
    isRecord(value) &&
    isRecordOf(value.changed, isText) &&
    isRecordOf(value.original, isOptionalText) &&
    typeof value.updatedAt === "number"
  );
}

const isNodeId = (value: unknown) => value === undefined || typeof value === "number";

function isNodeMove(value: unknown): value is NodeMove {
  return (
    isRecord(value) &&
    isPosition(value.from) &&
    isPosition(value.to) &&
    isNodeId(value.nodeId) &&
    isNodeId(value.targetNodeId)
  );
}

function isGeometryEdit(value: unknown): value is GeometryEditMap[string] {
  return (
    isRecord(value) &&
    GEOMETRY_KINDS.some((kind) => kind === value.kind) &&
    isEditableGeometry(value.geometry) &&
    (value.movedNodes === undefined ||
      (Array.isArray(value.movedNodes) && value.movedNodes.every(isNodeMove)))
  );
}

function isPartProperties(value: unknown): value is BuildingProperties {
  return (
    isRecord(value) &&
    isText(value.id) &&
    drawnId(value.id) !== null &&
    isRecordOf(value.tags, isText) &&
    (value.parent_id === undefined || isText(value.parent_id))
  );
}

function isCreatedPart(value: unknown): value is CreatedPartMap[string] {
  return (
    isRecord(value) &&
    value.type === "Feature" &&
    isEditableGeometry(value.geometry) &&
    isPartProperties(value.properties)
  );
}

function isCompoundEdit(value: unknown): value is CompoundEdit {
  return (
    isRecord(value) &&
    isText(value.label) &&
    Array.isArray(value.entities) &&
    value.entities.every(isText)
  );
}

function isPendingTrees(value: unknown): value is PendingTrees {
  return (
    isRecord(value) &&
    Array.isArray(value.accepted) &&
    value.accepted.every(isAcceptedTree) &&
    Array.isArray(value.edits) &&
    value.edits.every(isPendingTreeEdit)
  );
}

/**
 * Whether a value from the server is content this version can open. All or
 * nothing: opening the part of it that reads would lose the rest at the next save.
 */
export function isChangesetContent(value: unknown): value is ChangesetContent {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    isElementMap(value.edits, isBuildingEdit) &&
    isElementMap(value.geometryEdits, isGeometryEdit) &&
    isElementMap(value.createdParts, isCreatedPart) &&
    Array.isArray(value.compoundEdits) &&
    value.compoundEdits.every(isCompoundEdit) &&
    isPendingTrees(value.trees)
  );
}

// --------------------------------------------------------------- summarizing

/** Pending building changes: each changed tag, changed footprint, and drawn part with its tags. */
export function countBuildingChanges({
  edits,
  geometryEdits,
  createdParts,
}: MaterializedEditState): number {
  const parts = Object.values(createdParts).reduce(
    (count, feature) => count + 1 + Object.keys(tagsOf(feature.properties)).length,
    0,
  );
  // An override of a drawn part's own tag is the same change, not a second one.
  const tags = Object.entries(edits).reduce((count, [entity, edit]) => {
    const createdTags = tagsOf(createdParts[entity]?.properties);
    return count + Object.keys(edit.changed).filter((key) => !(key in createdTags)).length;
  }, 0);
  return tags + Object.keys(geometryEdits).length + parts;
}

/** Pending tree changes: each accepted tree, and each changed value of a tree in OSM. */
export function countTreeChanges({ accepted, edits }: PendingTrees): number {
  return edits.reduce(
    (count, edit) => count + treeChangeRows(undefined, edit).length,
    accepted.length,
  );
}

export const isEmptyContent = (content: ChangesetContent) =>
  countBuildingChanges(content) + countTreeChanges(content.trees) === 0;

/**
 * Where the changes are. A changed tag or tree says which element it is on and
 * not where that is, so those are looked up in what is loaded; when one is not
 * loaded, `previous` (where the changeset was last known to be) still counts.
 */
export function contentBounds(
  content: ChangesetContent,
  features: FeatureCollection,
  treePosition: (id: string) => LngLat | null,
  previous: Bounds | null,
): Bounds | null {
  const drawn = { ...content.createdParts, ...content.geometryEdits };
  const points: LngLat[] = [
    ...Object.values(drawn).flatMap(({ geometry }) => geometryVertices(geometry)),
    ...content.trees.accepted.map(({ lon, lat }): LngLat => [lon, lat]),
  ];
  const wanted = new Set(Object.keys(content.edits).filter((id) => !(id in drawn)));
  for (const feature of features.features) {
    const id: unknown = feature.properties?.id;
    const { geometry } = feature;
    if (typeof id !== "string" || !wanted.has(id)) continue;
    if (geometry.type !== "Polygon" && geometry.type !== "MultiPolygon") continue;
    points.push(...geometryVertices(geometry));
    wanted.delete(id);
  }
  let missing = wanted.size;
  for (const { id } of content.trees.edits) {
    const at = treePosition(id);
    if (at) points.push(at);
    else missing++;
  }
  if (missing > 0 && previous) {
    const [west, south, east, north] = previous;
    points.push([west, south], [east, north]);
  }
  return points.length > 0 ? pointsBounds(points) : null;
}

/** The value with its keys in order, so two equal contents are written the same. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, ordered(value[key])]),
  );
}

/**
 * A short text that is the same for the same pending changes, to tell whether
 * they have moved on since they were saved. It leaves out when an edit was made
 * and in which order, which change nothing that would be uploaded.
 */
export function contentFingerprint({
  edits,
  geometryEdits,
  createdParts,
  trees,
}: Omit<ChangesetContent, "schemaVersion" | "compoundEdits">): string {
  const tags: Record<string, EditMap[string]["changed"]> = {};
  for (const [id, { changed }] of Object.entries(edits)) tags[id] = changed;
  const text = JSON.stringify(
    ordered({
      tags,
      geometryEdits,
      createdParts,
      accepted: Object.fromEntries(trees.accepted.map((tree) => [tree.key, tree])),
      treeEdits: Object.fromEntries(trees.edits.map((edit) => [edit.id, edit])),
    }),
  );
  // Two FNV-1a hashes from different seeds: enough to notice a change, and
  // synchronous, which the browser's own digests are not.
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x5bd1e995);
  }
  return `${text.length}-${(a >>> 0).toString(16)}-${(b >>> 0).toString(16)}`;
}
