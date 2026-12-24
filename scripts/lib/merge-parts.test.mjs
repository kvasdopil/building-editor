import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { applyGeometryEdits, geometryHasVertex } = await import("../../src/lib/geometry-edits.ts");
const { mergeableParts, mergePartsAcrossEdge, mergeSelectedPart } =
  await import("../../src/lib/merge-parts.ts");
const { selectFromOsm } = await import("../../src/lib/osm/select.ts");
const { gatewayLookup, gatewayRevision, gatewayTarget, planGatewayBatch } =
  await import("../../src/lib/gateway-edits.ts");
const { applyEditsToBuilding } = await import("../../src/lib/edits.ts");
const { appendHistory, historyStateAt } = await import("../../src/lib/edit-history.ts");
const { buildChangeset } = await import("../../src/lib/osm/changeset.ts");
const { normalizeOsmTags } = await import("../../src/lib/osm/parse.ts");
const { sliceDraft } = await import("./slice-fixture.mjs");

const square = [
  [0, 0],
  [0.001, 0],
  [0.001, 0.001],
  [0, 0.001],
  [0, 0],
];
const squareNodes = [101, 102, 103, 104, 101];
const top = [0.0005, 0.001];
const bottom = [0.0005, 0];
const empty = () => ({ edits: {}, geometryEdits: {}, createdParts: {} });

function way(id, tags, role, coordinates = square, nodes = squareNodes) {
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [coordinates] },
    properties: {
      ...normalizeOsmTags(tags, role),
      id: `way/${id}`,
      osm_type: "way",
      osm_id: id,
      version: 1,
      node_ids: nodes,
      node_versions: nodes.map(() => 1),
    },
  };
}
const collection = (...features) => ({ type: "FeatureCollection", features });
const building = () => way(1, { building: "yes", height: "10" }, "building");

/** A building whose left and right halves are both parts in OSM. */
function twoOsmParts() {
  const left = [[0, 0], bottom, top, [0, 0.001], [0, 0]];
  const right = [bottom, [0.001, 0], [0.001, 0.001], top, bottom];
  return collection(
    building(),
    way(2, { "building:part": "yes" }, "part", left, [101, 301, 302, 104, 101]),
    way(3, { "building:part": "yes" }, "part", right, [301, 102, 103, 302, 301]),
  );
}

const slice = (features, state, target, cut = [bottom, top]) =>
  sliceDraft(features, state, target, cut);

const vertexCount = (geometry) =>
  (geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates)[0][0].length - 1;

test("deleting the cut between two drawn parts restores one part and drops the cut nodes", () => {
  const features = collection(building());
  const sliced = slice(features, empty(), "way/1");
  assert.deepEqual(Object.keys(sliced.createdParts).sort(), ["way/-1", "way/-2"]);
  const tagged = { ...sliced, edits: { "way/-2": { tags: { height: "20" } } } };

  const merge = mergePartsAcrossEdge(features, tagged, "way/-1", [bottom, top]);
  assert.equal(merge.survivor, "way/-1");
  assert.equal(merge.absorbed, "way/-2");
  assert.equal(merge.removedNodes, 2);
  assert.deepEqual(Object.keys(merge.state.createdParts), ["way/-1"]);
  assert.deepEqual(merge.state.edits, {}, "the absorbed part's tag edits go with it");
  const part = merge.state.createdParts["way/-1"].geometry;
  assert.equal(vertexCount(part), 4);
  assert.ok(!geometryHasVertex(part, top) && !geometryHasVertex(part, bottom));
  // The outline only carried the cut ends as welds; it is back to what OSM has.
  assert.deepEqual(merge.state.geometryEdits, {});
  const plan = buildChangeset({
    features,
    tagEdits: merge.state.edits,
    geometryEdits: merge.state.geometryEdits,
    createdParts: merge.state.createdParts,
  });
  assert.equal(plan.nodes.filter((node) => node.action === "create").length, 0);
  assert.equal(tagged.createdParts["way/-2"] !== undefined, true, "input state is not mutated");
});

test("a drawn part folds back into the existing part it was sliced from", () => {
  const features = collection(building(), way(2, { "building:part": "yes" }, "part"));
  const sliced = slice(features, empty(), "way/2");
  const [drawn] = Object.keys(sliced.createdParts);
  assert.ok(sliced.geometryEdits["way/2"]);

  const merge = mergePartsAcrossEdge(features, sliced, drawn, [top, bottom]);
  assert.equal(
    merge.survivor,
    "way/2",
    "the OSM part survives even when the drawn one is selected",
  );
  assert.equal(merge.absorbed, drawn);
  assert.deepEqual(merge.state.createdParts, {});
  assert.deepEqual(merge.state.geometryEdits, {}, "both footprints are exactly as in OSM again");
});

test("the gateway's merge_parts folds a slice back into its OSM part the same way", () => {
  const features = collection(building(), way(2, { "building:part": "yes" }, "part"));
  const sliced = slice(features, empty(), "way/2");
  const [drawn] = Object.keys(sliced.createdParts);
  const model = applyEditsToBuilding(
    gatewayTarget(gatewayLookup(features, sliced), "way/1"),
    sliced.edits,
  );
  const { state } = planGatewayBatch(features, sliced, 2, [
    {
      building: "way/1",
      revision: gatewayRevision(model),
      operations: [{ action: "merge_parts", ids: ["way/2", drawn], keep: "way/2" }],
    },
  ]);
  assert.deepEqual(state.createdParts, {});
  assert.deepEqual(state.geometryEdits, {}, "no stray nodes or pending outline change remain");
  assert.throws(
    () =>
      planGatewayBatch(features, sliced, 2, [
        {
          building: "way/1",
          revision: gatewayRevision(model),
          operations: [{ action: "merge_parts", ids: ["way/2", drawn], keep: drawn }],
        },
      ]),
    /Only locally drawn parts/,
    "an OSM part is never merged away",
  );
});

test("a cut end another part uses as a corner stays", () => {
  // A third part sits under the right half's top edge and has its corner at the cut's top end.
  const features = collection(
    building(),
    way(
      3,
      { "building:part": "yes" },
      "part",
      [top, [0.001, 0.001], [0.001, 0.002], [0.0005, 0.002], top],
      [201, 103, 202, 203, 201],
    ),
  );
  const sliced = slice(features, empty(), "way/1");
  const merge = mergePartsAcrossEdge(features, sliced, "way/-1", [bottom, top]);
  assert.equal(merge.removedNodes, 1);
  const part = merge.state.createdParts["way/-1"].geometry;
  assert.ok(geometryHasVertex(part, top), "the shared corner keeps the parts joined");
  assert.ok(!geometryHasVertex(part, bottom));
});

test("two parts that both exist in OSM are not merged", () => {
  const features = twoOsmParts();
  assert.throws(
    () => mergePartsAcrossEdge(features, empty(), "way/2", [bottom, top]),
    /both of these are in OSM/,
  );
});

test("a wall no other part shares is refused", () => {
  const features = collection(building());
  const sliced = slice(features, empty(), "way/1");
  const [left] = Object.entries(sliced.createdParts).find(([, part]) =>
    geometryHasVertex(part.geometry, [0, 0]),
  );
  assert.throws(
    () => mergePartsAcrossEdge(features, sliced, left, [[0, 0], bottom]),
    /No other part shares this wall/,
  );
  assert.throws(
    () => mergePartsAcrossEdge(features, sliced, "way/1", [[0, 0], bottom]),
    /not the building outline/,
  );
});

test("a bent cut goes as one wall, its inner corner included, and undo brings it back", () => {
  const features = collection(building());
  const bend = [0.0004, 0.0005];
  const sliced = slice(features, empty(), "way/1", [bottom, bend, top]);
  const merge = mergePartsAcrossEdge(features, sliced, "way/-1", [bend, top]);
  assert.equal(merge.removedNodes, 3);
  const part = merge.state.createdParts["way/-1"].geometry;
  assert.equal(vertexCount(part), 4);
  assert.ok(!geometryHasVertex(part, bend));

  const opened = appendHistory({ schemaVersion: 1, entries: [], cursor: 0 }, sliced, "a", 1);
  const merged = appendHistory(opened, merge.state, "b", 2, "Merge parts");
  assert.equal(merged.entries[1].label, "Merge parts");
  assert.deepEqual(historyStateAt(merged, 1), sliced);
});

const neighboursOf = (features, state, id) =>
  mergeableParts(
    selectFromOsm(applyGeometryEdits(features, state.geometryEdits, state.createdParts), id),
    state.createdParts,
  );

test("the merge button offers a drawn neighbour and merges as the wall gesture does", () => {
  const features = collection(building());
  const sliced = slice(features, empty(), "way/1");
  assert.deepEqual(neighboursOf(features, sliced, "way/-1"), ["way/-2"]);
  assert.deepEqual(
    mergeSelectedPart(features, sliced, "way/-1", "way/-2"),
    mergePartsAcrossEdge(features, sliced, "way/-1", [bottom, top]),
  );
});

test("the merge button works from either side of a slice and keeps the OSM part", () => {
  const features = collection(building(), way(2, { "building:part": "yes" }, "part"));
  const sliced = slice(features, empty(), "way/2");
  const [drawn] = Object.keys(sliced.createdParts);
  for (const [selected, neighbour] of [
    [drawn, "way/2"],
    ["way/2", drawn],
  ]) {
    assert.deepEqual(neighboursOf(features, sliced, selected), [neighbour]);
    assert.equal(mergeSelectedPart(features, sliced, selected, neighbour).survivor, "way/2");
  }
});

test("the merge button offers neither two OSM parts nor a tower over the selected part", () => {
  const features = twoOsmParts();
  assert.deepEqual(neighboursOf(features, empty(), "way/2"), []);

  // The tower stands on way/2 and has its wall towards way/3 in common with it.
  const tower = [bottom, top, [0.0002, 0.0005], bottom];
  const selection = selectFromOsm(features, "way/2");
  const drawn = { id: "way/-1", properties: {}, polygons: [{ outer: tower, holes: [] }] };
  const parts = [...selection.parts, drawn];
  assert.deepEqual(mergeableParts({ ...selection, parts }, { "way/-1": {} }), []);
});

test("the merge button offers neither a base nor the tower on it across their common wall", () => {
  const selection = selectFromOsm(twoOsmParts(), "way/2");
  const drawn = (id, outer) => ({ id, properties: {}, polygons: [{ outer, holes: [] }] });
  // Both stand across way/2's wall towards way/3, which way/3 also has.
  const tower = drawn("way/-1", [bottom, [0.0008, 0.0005], top, bottom]);
  const parts = [...selection.parts, tower];
  assert.deepEqual(mergeableParts({ ...selection, parts }, { "way/-1": {} }), []);
  // Without the base the same part is an ordinary neighbour.
  assert.deepEqual(
    mergeableParts({ ...selection, parts: [selection.selected, tower] }, { "way/-1": {} }),
    ["way/-1"],
  );
});
