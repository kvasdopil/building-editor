import { type ChangesetPlan, MAX_CHANGESET_ELEMENTS } from "../osm/changeset";
import type { TreeLeaf } from "../osm/parse";
import { roundToOsmGrid } from "../osm/precision";
import type { UploadResult } from "../osm/upload";
import { treeTags } from "./tree-edit";
import type { AcceptedTree, TreeNodeEdit } from "./tree-mode";

export { treeTags };

/** A changeset of trees: the new ones, and the ones in OSM that were changed. */
export interface TreeChangeset {
  plan: ChangesetPlan;
  /** Accepted-tree key by the negative node id sent for it. */
  keys: Map<number, string>;
  /** The change sent for each existing node, by node id. */
  modified: Map<number, TreeNodeEdit>;
  /** Trees left for a later changeset, past the API's size limit. */
  remaining: number;
}

/**
 * The changeset that writes the trees to OSM: one new `natural=tree` node for
 * each accepted tree, tagged as `treeTags` says, and one modified node for each
 * changed tree, sent whole at the version it was read. It is the same plan
 * shape the building upload posts, with nothing but nodes in it.
 */
export function buildTreeChangeset(
  trees: AcceptedTree[],
  edits: TreeNodeEdit[] = [],
): TreeChangeset {
  // Changes go first: there are few of them and each was made by hand.
  const changed = edits.slice(0, MAX_CHANGESET_ELEMENTS);
  const sent = trees.slice(0, MAX_CHANGESET_ELEMENTS - changed.length);
  const keys = new Map<number, string>();
  const plan: ChangesetPlan = {
    nodes: [
      ...sent.map((tree, index) => {
        const id = -(index + 1);
        keys.set(id, tree.key);
        return {
          id,
          action: "create" as const,
          coordinates: roundToOsmGrid([tree.lon, tree.lat]),
          tags: treeTags(tree),
        };
      }),
      // The position goes back as it was read: a modify replaces the node whole.
      ...changed.map(({ nodeId, version, lon, lat, tags }) => ({
        id: nodeId,
        action: "modify" as const,
        coordinates: [lon, lat] satisfies [number, number],
        version,
        tags,
      })),
    ],
    ways: [],
    relations: [],
    deletions: [],
    entries: [],
    reusedNodes: 0,
    mergedNodes: 0,
    movedNodes: 0,
    dropped: [],
    issues: [],
  };
  return {
    plan,
    keys,
    modified: new Map(changed.map((edit) => [edit.nodeId, edit])),
    remaining: trees.length - sent.length + edits.length - changed.length,
  };
}

/** The accepted trees an upload created, with the node id OSM gave each. */
export function uploadedTrees(
  { keys }: TreeChangeset,
  result: UploadResult,
): { key: string; nodeId: number }[] {
  return result.diff.flatMap(({ type, oldId, newId }) => {
    const key = type === "node" ? keys.get(oldId) : undefined;
    return key !== undefined && newId !== undefined ? [{ key, nodeId: newId }] : [];
  });
}

/** The changed trees an upload wrote, with the version OSM gave each. */
export function uploadedEdits(
  { modified }: TreeChangeset,
  result: UploadResult,
): { id: string; version: number; tags: Record<string, string>; lon: number; lat: number }[] {
  return result.diff.flatMap(({ type, oldId, newVersion }) => {
    const edit = type === "node" ? modified.get(oldId) : undefined;
    return edit && newVersion !== undefined
      ? [{ id: edit.id, version: newVersion, tags: edit.tags, lon: edit.lon, lat: edit.lat }]
      : [];
  });
}

/**
 * Whether a value is the upload route's answer to a changeset that landed,
 * down to the diff entries `uploadedTrees` reads.
 */
export function isUploadResult(value: unknown): value is UploadResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "changesetId" in value &&
    typeof value.changesetId === "number" &&
    "host" in value &&
    typeof value.host === "string" &&
    "diff" in value &&
    Array.isArray(value.diff) &&
    value.diff.every(
      (entry: unknown) =>
        typeof entry === "object" &&
        entry !== null &&
        "type" in entry &&
        typeof entry.type === "string" &&
        "oldId" in entry &&
        typeof entry.oldId === "number" &&
        (!("newId" in entry) || entry.newId === undefined || typeof entry.newId === "number") &&
        (!("newVersion" in entry) ||
          entry.newVersion === undefined ||
          typeof entry.newVersion === "number"),
    )
  );
}

/** How many of the trees are of each kind, for the review. */
export function countTreeKinds(trees: AcceptedTree[]): Record<TreeLeaf | "unspecified", number> {
  const counts = { unspecified: 0, broad: 0, needle: 0, palm: 0 };
  for (const tree of trees) counts[tree.leaf ?? "unspecified"]++;
  return counts;
}
