import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { planGatewayEdits } = await import("../../src/lib/gateway-edits.ts");
const { osmToBuildings } = await import("../../src/lib/osm/parse.ts");
const { selectFromOsm } = await import("../../src/lib/osm/select.ts");
const { applyGeometryEdits } = await import("../../src/lib/geometry-edits.ts");
const { appendHistory, geometryRevertReason, historyStateAt } =
  await import("../../src/lib/edit-history.ts");

const nodes = [
  [0, 0],
  [0.001, 0],
  [0.001, 0.001],
  [0, 0.001],
];
const features = osmToBuildings({
  elements: [
    ...nodes.map(([lon, lat], i) => ({ type: "node", id: i + 1, version: 1, lon, lat })),
    {
      type: "way",
      id: 12,
      version: 1,
      nodes: [1, 2, 3, 4, 1],
      tags: { building: "yes", height: "9", "roof:shape": "hipped" },
    },
  ],
});
const empty = { edits: {}, geometryEdits: {}, createdParts: {} };
function plan(ops, before = empty, revertReason) {
  const selection = selectFromOsm(
    applyGeometryEdits(features, before.geometryEdits, before.createdParts),
    "way/12",
  );
  return planGatewayEdits(features, selection, before, before === empty ? 1 : 3, ops, revertReason);
}
const box = (x1, y1, x2, y2) => ({
  type: "Polygon",
  coordinates: [
    [
      [x1, y1],
      [x2, y1],
      [x2, y2],
      [x1, y2],
      [x1, y1],
    ],
  ],
});
const split = [
  { action: "create_part", geometry: box(0, 0, 0.0005, 0.001), tags: { height: "13" } },
  { action: "create_part", geometry: box(0.0005, 0, 0.001, 0.001) },
  { action: "set_tags", id: "way/12", tags: { height: "13" } },
];
test("one undo restores the entire draft, including parent roof and welded corners", () => {
  const { state, created } = plan(split);
  assert.deepEqual(created, ["way/-1", "way/-2"]);
  assert.equal(state.createdParts["way/-1"].properties.height, 13);
  assert.equal(state.createdParts["way/-2"].properties.tags["roof:shape"], "hipped");
  assert.equal(state.edits["way/12"].changed["roof:shape"], "");
  assert.equal(state.edits["way/12"].original.height, "9");
  assert.equal(state.geometryEdits["way/12"].geometry.coordinates.flat(1)[0].length, 7);
  const history = appendHistory({ schemaVersion: 1, cursor: 0, entries: [] }, state);
  assert.deepEqual(historyStateAt(history, 0), empty);
  assert.deepEqual(historyStateAt(history, 1), state);
});
test("local part changes keep the same identity and don't mutate earlier snapshots", () => {
  const { state } = plan(split);
  const next = plan(
    [
      { action: "set_tags", id: "way/-1", tags: { height: "15" } },
      { action: "replace_outline", id: "way/-1", geometry: box(0, 0, 0.0005, 0.0008) },
      { action: "remove_part", id: "way/-2" },
    ],
    state,
  ).state;
  assert.equal(next.createdParts["way/-1"].properties.height, 15);
  assert.equal(next.createdParts["way/-1"].geometry.coordinates[0][2][1], 0.0008);
  assert.equal(next.createdParts["way/-2"], undefined);
  assert.equal(state.createdParts["way/-1"].properties.height, 13);
  assert.ok(state.createdParts["way/-2"]);
});
test("reject unrelated targets, invalid geometry and out-of-scope actions atomically", () => {
  const { state } = plan(split);
  const copy = structuredClone(state);
  for (const invalid of [
    { action: "remove_part", id: "way/12" },
    { action: "submit", id: "way/12" },
    { action: "set_tags", id: "way/12", tags: { name: "x" } },
    { action: "set_tags", id: "way/13", tags: { height: "10" } },
    { action: "set_tags", id: "way/12", tags: { "building:levels": "3.7" } },
    { action: "set_tags", id: "way/-1", tags: { "building:min_level": "-1" } },
    { action: "set_tags", id: "way/-1", tags: { min_height: "13" } },
    { action: "set_tags", id: "way/-1", tags: { "roof:height": "14" } },
    { action: "create_part", geometry: box(1, 1, 2, 2) },
    {
      action: "create_part",
      geometry: { type: "Polygon", coordinates: [[nodes[0], nodes[2], nodes[1], nodes[3]]] },
    },
  ]) {
    assert.throws(() =>
      plan([{ action: "set_tags", id: "way/-2", tags: { height: "18" } }, invalid], state),
    );
    assert.deepEqual(state, copy);
  }
});
test("refuse to remove or reshape one footprint of a compound edit, as Revert does", () => {
  const { state } = plan(split);
  const guard = (id) => geometryRevertReason(null, state, id);
  assert.throws(() => plan([{ action: "remove_part", id: "way/-2" }], state, guard), /Undo/);
  assert.throws(
    () =>
      plan(
        [{ action: "replace_outline", id: "way/-1", geometry: box(0, 0, 0.0005, 0.0008) }],
        state,
        guard,
      ),
    /Undo/,
  );
});
