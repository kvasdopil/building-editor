import { register } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

register("./ts-hooks.mjs", import.meta.url);

const { buildTreeChangeset, countTreeKinds, treeTags, uploadedTrees } =
  await import("../../src/lib/trees/tree-changeset.ts");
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
  assert.deepEqual(treeTags(tree("a")), { natural: "tree" });
  assert.deepEqual(treeTags(tree("a", "broad")), { natural: "tree", leaf_type: "broadleaved" });
  assert.deepEqual(treeTags(tree("a", "needle")), { natural: "tree", leaf_type: "needleleaved" });
  assert.deepEqual(treeTags(tree("a", "palm")), { natural: "tree", leaf_type: "palm" });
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
