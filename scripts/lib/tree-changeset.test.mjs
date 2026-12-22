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
