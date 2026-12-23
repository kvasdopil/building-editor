import { register } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

register("./ts-hooks.mjs", import.meta.url);

const { buildTreeChangeset, countTreeKinds, isUploadResult, treeTags, uploadedTrees } =
  await import("../../src/lib/trees/tree-changeset.ts");
const { applyBrush, patchAcceptedTree } = await import("../../src/lib/trees/tree-mode.ts");
const { toOsmChangeXml, changesetSize } = await import("../../src/lib/osm/changeset.ts");

const tree = (key, leaf) => ({
  key,
  lon: 18.1000000049,
  lat: 59.3035,
  height: 12,
  crown: 6,
  confidence: "high",
  leaf,
});

test("an accepted tree is a natural=tree node, with a leaf type only when one was given", () => {
  const measured = { height: "12", diameter_crown: "6" };
  assert.deepEqual(treeTags(tree("a")), { natural: "tree", ...measured });
  for (const [leaf, value] of [
    ["broad", "broadleaved"],
    ["needle", "needleleaved"],
    ["palm", "palm"],
  ]) {
    assert.deepEqual(treeTags(tree("a", leaf)), { natural: "tree", leaf_type: value, ...measured });
  }
});

test("the tree changeset creates one node per tree and nothing else", () => {
  const changeset = buildTreeChangeset([tree("a"), tree("b", "needle")]);
  assert.equal(changesetSize(changeset.plan), 2);
  assert.equal(changeset.remaining, 0);
  assert.deepEqual(
    changeset.plan.nodes.map(({ id, action }) => [id, action]),
    [
      [-1, "create"],
      [-2, "create"],
    ],
  );
  // Positions are on OSM's seven-decimal grid.
  assert.deepEqual(changeset.plan.nodes[0].coordinates, [18.1, 59.3035]);
  const xml = toOsmChangeXml(changeset.plan, 77);
  assert.match(xml, /<create>/);
  assert.doesNotMatch(xml, /<modify>|<delete>|<way|<relation/);
  assert.match(xml, /<node id="-2" changeset="77" lon="18\.1000000" lat="59\.3035000">/);
  assert.match(xml, /<tag k="leaf_type" v="needleleaved"\/>/);
  assert.equal(xml.match(/<tag k="natural" v="tree"\/>/g).length, 2);
});

test("a changeset stops at the API's element limit and says what is left", () => {
  const many = Array.from({ length: 10_003 }, (_, index) => tree(`t${index}`));
  const changeset = buildTreeChangeset(many);
  assert.equal(changeset.plan.nodes.length, 10_000);
  assert.equal(changeset.remaining, 3);
});

test("the upload's answer is matched back to the accepted trees", () => {
  const changeset = buildTreeChangeset([tree("a"), tree("b")]);
  const created = uploadedTrees(changeset, {
    changesetId: 1,
    host: "example.test",
    diff: [
      { type: "node", oldId: -2, newId: 900, newVersion: 1 },
      { type: "node", oldId: -1, newId: 901, newVersion: 1 },
      // Not ours, and one OSM gave no id for.
      { type: "way", oldId: -1, newId: 5, newVersion: 1 },
      { type: "node", oldId: -9, newId: 6, newVersion: 1 },
    ],
  });
  assert.deepEqual(created, [
    { key: "b", nodeId: 900 },
    { key: "a", nodeId: 901 },
  ]);
});

test("trees are counted by kind for the review", () => {
  assert.deepEqual(countTreeKinds([tree("a"), tree("b", "palm"), tree("c", "palm")]), {
    unspecified: 1,
    broad: 0,
    needle: 0,
    palm: 2,
  });
});

test("only a complete upload answer counts as one", () => {
  const good = {
    changesetId: 1,
    host: "example.test",
    diff: [{ type: "node", oldId: -1, newId: 9 }],
  };
  assert.equal(isUploadResult(good), true);
  assert.equal(isUploadResult({ ...good, diff: [{ type: "node", oldId: -1 }] }), true);
  assert.equal(isUploadResult({ ...good, diff: [{ type: "node", oldId: "-1" }] }), false);
  assert.equal(isUploadResult({ ...good, diff: undefined }), false);
  assert.equal(isUploadResult({ error: "nope" }), false);
  assert.equal(isUploadResult(null), false);
});

const everywhere = () => true;
const acceptedMap = (...trees) => new Map(trees.map((one) => [one.key, one]));

test("the approve brush accepts proposals and leaves accepted trees as they are", () => {
  const accepted = acceptedMap(tree("old", "needle"));
  const result = applyBrush(accepted, [tree("new")], everywhere, "approve");
  assert.deepEqual(result, { accepted: 1, returned: 0, retyped: 0 });
  assert.equal(accepted.get("old").leaf, "needle");
  assert.equal(accepted.get("new").leaf, undefined);
});

test("a kind brush accepts proposals as that kind and retypes accepted trees", () => {
  const accepted = acceptedMap(tree("plain"), tree("cone", "needle"), tree("palm", "palm"));
  const result = applyBrush(accepted, [tree("new")], everywhere, "palm");
  // The one that was already a palm is not counted as changed.
  assert.deepEqual(result, { accepted: 1, returned: 0, retyped: 2 });
  assert.deepEqual(
    [...accepted.values()].map(({ leaf }) => leaf),
    ["palm", "palm", "palm", "palm"],
  );
});

test("the brush touches only what is under it, and erasing returns accepted trees", () => {
  const far = { ...tree("far"), lon: 19 };
  const accepted = acceptedMap(tree("near"), far);
  const near = ({ lon }) => lon < 18.5;
  assert.deepEqual(applyBrush(accepted, [], near, "needle"), {
    accepted: 0,
    returned: 0,
    retyped: 1,
  });
  assert.equal(accepted.get("far").leaf, undefined);
  assert.deepEqual(applyBrush(accepted, [tree("ignored")], near, "erase"), {
    accepted: 0,
    returned: 1,
    retyped: 0,
  });
  assert.deepEqual([...accepted.keys()], ["far"]);
});

test("height and crown width are written to one decimal, and left out when emptied", () => {
  assert.deepEqual(treeTags({ ...tree("a"), height: 21.14, crown: 10.66 }), {
    natural: "tree",
    height: "21.1",
    diameter_crown: "10.7",
  });
  assert.deepEqual(treeTags({ ...tree("a"), height: 8.04, crown: 0 }), {
    natural: "tree",
    height: "8",
  });
  assert.deepEqual(treeTags({ ...tree("a"), height: 0, crown: 0 }), { natural: "tree" });
  assert.deepEqual(treeTags({ ...tree("a"), height: 0.04, crown: 0.04 }), { natural: "tree" });
});

test("a tree's properties change its kind and lengths, and nothing else", () => {
  const edited = tree("a", "broad");
  patchAcceptedTree(edited, { height: 9.5 });
  assert.deepEqual([edited.leaf, edited.height, edited.crown], ["broad", 9.5, 6]);
  patchAcceptedTree(edited, { leaf: "palm", crown: -3 });
  assert.deepEqual([edited.leaf, edited.height, edited.crown], ["palm", 9.5, 0]);
  patchAcceptedTree(edited, { leaf: null });
  assert.equal(edited.leaf, undefined);
  // A slip of the keyboard stops at the limit instead of reaching OSM.
  patchAcceptedTree(edited, { height: 215, crown: 215 });
  assert.deepEqual([edited.height, edited.crown], [60, 40]);
});

const {
  mappedTreeValues,
  applyTreeEdit,
  editedTreeTags,
  changedTreeTags,
  pruneTreeEdit,
  describeTagChange,
  treeChangeRows,
  withoutTreeEditTag,
} = await import("../../src/lib/trees/tree-edit.ts");
const { mergeTreeEdit } = await import("../../src/lib/trees/tree-mode.ts");
const { uploadedEdits } = await import("../../src/lib/trees/tree-changeset.ts");

test("a tree in OSM reads as a kind and two lengths", () => {
  assert.deepEqual(
    mappedTreeValues({ natural: "tree", leaf_type: "needleleaved", height: "40 ft" }),
    { leaf: "needle", height: 40 * 0.3048, crown: 0 },
  );
  // A kind the panel does not offer reads as none.
  assert.equal(mappedTreeValues({ natural: "tree", leaf_type: "mixed" }).leaf, undefined);
  assert.deepEqual(
    applyTreeEdit({ leaf: "broad", height: 5, crown: 3 }, { leaf: null, crown: 4 }),
    {
      leaf: undefined,
      height: 5,
      crown: 4,
    },
  );
});

test("a change to a tree in OSM keeps every tag it does not name", () => {
  const tags = { natural: "tree", species: "Tilia cordata", leaf_type: "mixed", height: "12" };
  const next = editedTreeTags(tags, { height: 14.04, crown: 6 });
  assert.deepEqual(next, {
    natural: "tree",
    species: "Tilia cordata",
    leaf_type: "mixed",
    height: "14",
    diameter_crown: "6",
  });
  assert.deepEqual(changedTreeTags(tags, next), { height: "14", diameter_crown: "6" });
  // Taking a kind or a length away removes its tag.
  const stripped = editedTreeTags(tags, { leaf: null, height: 0 });
  assert.deepEqual(stripped, { natural: "tree", species: "Tilia cordata" });
  assert.deepEqual(changedTreeTags(tags, stripped), { leaf_type: "", height: "" });
  // Putting a value back as OSM has it changes nothing.
  assert.deepEqual(changedTreeTags(tags, editedTreeTags(tags, { height: 12 })), {});
});

test("a pending change is merged field by field and held to the limits", () => {
  const edit = mergeTreeEdit({ id: "node/7", height: 9 }, { leaf: "palm", crown: 215 });
  assert.deepEqual(edit, { id: "node/7", height: 9, leaf: "palm", crown: 40 });
});

test("a changed tree is sent as its node at the version read, beside the new ones", () => {
  const change = {
    id: "node/7",
    nodeId: 7,
    version: 3,
    lon: 18.1234567,
    lat: 59.3,
    tags: { natural: "tree", species: "Tilia cordata", height: "14" },
    changes: { height: "14" },
    before: { natural: "tree", species: "Tilia cordata", height: "12" },
  };
  const changeset = buildTreeChangeset([tree("a")], [change]);
  assert.deepEqual(
    changeset.plan.nodes.map(({ id, action, version }) => [id, action, version]),
    [
      [-1, "create", undefined],
      [7, "modify", 3],
    ],
  );
  const xml = toOsmChangeXml(changeset.plan, 99);
  assert.match(xml, /<modify>\s*<node id="7" version="3" changeset="99" lon="18.1234567"/);
  assert.match(xml, /<tag k="species" v="Tilia cordata"\/>/);
  const result = {
    changesetId: 99,
    host: "example.org",
    diff: [
      { type: "node", oldId: -1, newId: 500, newVersion: 1 },
      { type: "node", oldId: 7, newId: 7, newVersion: 4 },
    ],
  };
  assert.deepEqual(uploadedTrees(changeset, result), [{ key: "a", nodeId: 500 }]);
  assert.deepEqual(uploadedEdits(changeset, result), [
    { id: "node/7", version: 4, tags: change.tags, lon: change.lon, lat: change.lat },
  ]);
});

test("a field put back as OSM has it leaves the pending change", () => {
  const tags = { natural: "tree", leaf_type: "mixed", height: "12 m" };
  // Height went to 14 and back to 12: only the crown is still a change.
  assert.deepEqual(pruneTreeEdit(tags, { id: "node/7", height: 12, crown: 8 }), {
    id: "node/7",
    crown: 8,
  });
  // Going back to "not set" on a kind the panel does not offer leaves that tag alone.
  assert.deepEqual(pruneTreeEdit(tags, { leaf: null }), {});
  assert.deepEqual(pruneTreeEdit({ leaf_type: "palm" }, { leaf: null }), { leaf: null });
  assert.deepEqual(pruneTreeEdit({ natural: "tree" }, { leaf: null, height: 0 }), {});
  assert.deepEqual(pruneTreeEdit({ leaf_type: "palm" }, { leaf: "palm" }), {});
});

test("a change is shown with what it replaces", () => {
  assert.equal(describeTagChange("height", "12", "14"), "height: 12 → 14");
  assert.equal(describeTagChange("height", "12", ""), "height: 12 → removed");
  assert.equal(describeTagChange("diameter_crown", undefined, "8"), "diameter_crown: 8");
});

test("a pending change is listed as rows, with what each replaces when the tree is loaded", () => {
  const tags = { natural: "tree", leaf_type: "palm", height: "12" };
  assert.deepEqual(treeChangeRows(tags, { leaf: null, height: 14, crown: 8 }), [
    { property: "leaf_type", original: "palm", pending: "" },
    { property: "height", original: "12", pending: "14" },
    { property: "diameter_crown", original: undefined, pending: "8" },
  ]);
  // A tree that is not loaded: only what will be written is known.
  assert.deepEqual(treeChangeRows(undefined, { leaf: null, height: 14 }), [
    { property: "leaf_type", pending: "" },
    { property: "height", pending: "14" },
  ]);
});

test("one tag can be taken out of a pending change", () => {
  const edit = { id: "node/7", leaf: "palm", height: 14 };
  assert.deepEqual(withoutTreeEditTag(edit, "height"), { id: "node/7", leaf: "palm" });
  assert.deepEqual(withoutTreeEditTag(edit, "leaf_type"), { id: "node/7", height: 14 });
  assert.deepEqual(withoutTreeEditTag(edit, "species"), edit);
});
