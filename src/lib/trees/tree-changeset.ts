import { type ChangesetPlan, MAX_CHANGESET_ELEMENTS } from "../osm/changeset";
import type { TreeLeaf } from "../osm/parse";
import { roundToOsmGrid } from "../osm/precision";
import type { UploadResult } from "../osm/upload";
import type { AcceptedTree } from "./tree-mode";

/** The `leaf_type` value OSM uses for each kind of tree the map draws. */
const LEAF_TYPE: Record<TreeLeaf, string> = {
  broad: "broadleaved",
  needle: "needleleaved",
  palm: "palm",
};

/** Metres as OSM writes them: one decimal at most, and none when it is a whole number. */
const metres = (value: number) => Math.round(value * 10) / 10;

/**
 * The tags one accepted tree is written with. The kind is there only when the
 * user gave one; the height and crown width are the laser's unless the user
 * changed them, and one set to nothing is left out.
 */
export function treeTags(tree: AcceptedTree): Record<string, string> {
  const tags: Record<string, string> = { natural: "tree" };
  if (tree.leaf) tags.leaf_type = LEAF_TYPE[tree.leaf];
  // The rounded value is what is tested, so a length too small to write is left out.
  const height = metres(tree.height);
  const crown = metres(tree.crown);
  if (height > 0) tags.height = String(height);
  if (crown > 0) tags.diameter_crown = String(crown);
  return tags;
}

/** A changeset of new tree nodes, and which accepted tree each placeholder id stands for. */
export interface TreeChangeset {
  plan: ChangesetPlan;
  /** Accepted-tree key by the negative node id sent for it. */
  keys: Map<number, string>;
  /** Accepted trees left for a later changeset, past the API's size limit. */
  remaining: number;
}

/**
 * The changeset that adds the accepted trees to OSM: one new `natural=tree`
 * node each, tagged as `treeTags` says. It is the same plan
 * shape the building upload posts, with nothing but created nodes in it.
 */
export function buildTreeChangeset(trees: AcceptedTree[]): TreeChangeset {
  const sent = trees.slice(0, MAX_CHANGESET_ELEMENTS);
  const keys = new Map<number, string>();
  const plan: ChangesetPlan = {
    nodes: sent.map((tree, index) => {
      const id = -(index + 1);
      keys.set(id, tree.key);
      return {
        id,
        action: "create",
        coordinates: roundToOsmGrid([tree.lon, tree.lat]),
        tags: treeTags(tree),
      };
    }),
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
  return { plan, keys, remaining: trees.length - sent.length };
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
        (!("newId" in entry) || entry.newId === undefined || typeof entry.newId === "number"),
    )
  );
}

/** How many of the trees are of each kind, for the review. */
export function countTreeKinds(trees: AcceptedTree[]): Record<TreeLeaf | "unspecified", number> {
  const counts = { unspecified: 0, broad: 0, needle: 0, palm: 0 };
  for (const tree of trees) counts[tree.leaf ?? "unspecified"]++;
  return counts;
}
