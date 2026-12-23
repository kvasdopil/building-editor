import { parseMeters, type TreeLeaf } from "../osm/parse";

/** The `leaf_type` value OSM uses for each kind of tree the map draws. */
export const LEAF_TYPE: Record<TreeLeaf, string> = {
  broad: "broadleaved",
  needle: "needleleaved",
  palm: "palm",
};

/** What the properties panel shows and changes on a tree. */
export interface TreeValues {
  /** The kind, when it is one of the three the panel offers. */
  leaf?: TreeLeaf;
  /** Metres; zero when there is none. */
  height: number;
  crown: number;
}

/** A change to a tree's values. A field that is absent is left as it is. */
export interface TreeEdit {
  /** The kind, or null to leave it unsaid. */
  leaf?: TreeLeaf | null;
  /** Metres; zero leaves the tag out. */
  height?: number;
  crown?: number;
}

/** Metres as OSM writes them: one decimal at most, and none when it is a whole number. */
export const metres = (value: number) => Math.round(value * 10) / 10;

/**
 * What a tree in OSM says in the panel's terms. A `leaf_type` the panel does
 * not offer (`mixed`, `leafless`) reads as no kind, and is left alone unless
 * the user picks one.
 */
export function mappedTreeValues(tags: Record<string, string>): TreeValues {
  const leaf = (["broad", "needle", "palm"] as const).find(
    (kind) => LEAF_TYPE[kind] === tags.leaf_type,
  );
  return {
    leaf,
    height: parseMeters(tags.height) ?? 0,
    crown: parseMeters(tags.diameter_crown) ?? 0,
  };
}

/** A tree's values with a pending change on top. */
export function applyTreeEdit(values: TreeValues, edit: TreeEdit | undefined): TreeValues {
  return {
    leaf: edit?.leaf === undefined ? values.leaf : (edit.leaf ?? undefined),
    height: edit?.height ?? values.height,
    crown: edit?.crown ?? values.crown,
  };
}

/**
 * The whole tag set of a tree in OSM once a change is applied. Every tag the
 * change does not name is kept as it was read: a node is replaced whole when
 * it is modified, so what is not sent back is lost.
 */
export function editedTreeTags(
  tags: Record<string, string>,
  edit: TreeEdit,
): Record<string, string> {
  const next = { ...tags };
  const length = (key: "height" | "diameter_crown", value: number | undefined) => {
    if (value === undefined) return;
    const rounded = metres(value);
    if (rounded > 0) next[key] = String(rounded);
    else delete next[key];
  };
  if (edit.leaf === null) delete next.leaf_type;
  else if (edit.leaf !== undefined) next.leaf_type = LEAF_TYPE[edit.leaf];
  length("height", edit.height);
  length("diameter_crown", edit.crown);
  return next;
}

/**
 * A change without the fields that say what the tree already says. A field the
 * user put back must not stay in the change: it would be written again over
 * whatever somebody else sets that tag to before the upload.
 */
export function pruneTreeEdit<T extends TreeEdit>(tags: Record<string, string>, edit: T): T {
  const next = { ...edit };
  const now = mappedTreeValues(tags);
  // "No kind" over a tree that shows none changes nothing: a `leaf_type` the
  // panel does not offer reads as none, and is not to be removed by going
  // back to "not set" after trying a kind.
  if (next.leaf !== undefined && (next.leaf ?? undefined) === now.leaf) delete next.leaf;
  if (next.height !== undefined && metres(next.height) === metres(now.height)) delete next.height;
  if (next.crown !== undefined && metres(next.crown) === metres(now.crown)) delete next.crown;
  return next;
}

/** Whether a change still names anything to change. */
export const isEmptyTreeEdit = ({ leaf, height, crown }: TreeEdit) =>
  leaf === undefined && height === undefined && crown === undefined;

/**
 * One changed tag as a review shows it, with what it replaces: `height: 12 → 14`,
 * `height: 12 → removed`, or `height: 14` for a tag that was not there.
 */
export function describeTagChange(key: string, before: string | undefined, after: string): string {
  const next = after === "" ? "removed" : after;
  return before === undefined ? `${key}: ${next}` : `${key}: ${before} → ${next}`;
}

/** The tags that differ between two tag sets: the new value, or "" for one removed. */
export function changedTreeTags(
  before: Record<string, string>,
  after: Record<string, string>,
): Record<string, string> {
  const changes: Record<string, string> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] !== after[key]) changes[key] = after[key] ?? "";
  }
  return changes;
}

/**
 * The tags a new tree is created with. The kind is there only when the user
 * gave one; the height and crown width are the laser's unless the user changed
 * them, and one set to nothing is left out.
 */
export function treeTags(tree: TreeValues): Record<string, string> {
  const tags: Record<string, string> = { natural: "tree" };
  if (tree.leaf) tags.leaf_type = LEAF_TYPE[tree.leaf];
  // The rounded value is what is tested, so a length too small to write is left out.
  const height = metres(tree.height);
  const crown = metres(tree.crown);
  if (height > 0) tags.height = String(height);
  if (crown > 0) tags.diameter_crown = String(crown);
  return tags;
}

/** One changed tag of a tree in OSM, as the changes list shows it. */
export interface TreeChangeRow {
  property: string;
  /** What the tree says now; absent when it has no such tag, or is not loaded. */
  original?: string;
  /** What will be written; "" for a tag taken away. */
  pending: string;
}

/**
 * A pending change as rows of the changes list. Without the tree's tags (its
 * node is not loaded) the rows say what will be written and nothing of what
 * it replaces.
 */
export function treeChangeRows(
  tags: Record<string, string> | undefined,
  edit: TreeEdit,
): TreeChangeRow[] {
  if (tags) {
    return Object.entries(changedTreeTags(tags, editedTreeTags(tags, edit))).map(
      ([property, pending]) => ({ property, original: tags[property], pending }),
    );
  }
  const written = editedTreeTags({}, edit);
  const named: [string, unknown][] = [
    ["leaf_type", edit.leaf],
    ["height", edit.height],
    ["diameter_crown", edit.crown],
  ];
  return named
    .filter(([, value]) => value !== undefined)
    .map(([property]) => ({ property, pending: written[property] ?? "" }));
}

/** A change without what it says about one tag. */
export function withoutTreeEditTag<T extends TreeEdit>(edit: T, tag: string): T {
  const next = { ...edit };
  if (tag === "leaf_type") delete next.leaf;
  else if (tag === "height") delete next.height;
  else if (tag === "diameter_crown") delete next.crown;
  return next;
}
