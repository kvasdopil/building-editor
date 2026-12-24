import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { rectangle } from "./test-geometry.mjs";

register("./ts-hooks.mjs", import.meta.url);
const { buildChangeset, toOsmChangeXml } = await import("../../src/lib/osm/changeset.ts");
const { osmToBuildings } = await import("../../src/lib/osm/parse.ts");

/** A square with an extra corner, node 5, bulging out of its south wall. */
const corners = [
  [0, 0],
  [0.001, 0],
  [0.001, 0.001],
  [0, 0.001],
  [0.0005, -0.0002],
  [0.0008, -0.0004],
  [0.0002, -0.0004],
];
const building = (id, nodes) => ({ type: "way", id, version: 3, tags: { building: "yes" }, nodes });
const load = (ways, bulge = {}) =>
  osmToBuildings({
    elements: [
      ...corners.map(([lon, lat], index) => ({
        type: "node",
        id: index + 1,
        version: 2,
        lon,
        lat,
        ...(index === 4 ? bulge : {}),
      })),
      ...ways,
    ],
  });
const square = { geometry: rectangle(0, 0, 0.001, 0.001), kind: "reshape" };
const upload = (features, geometryEdits) =>
  buildChangeset({ features, tagEdits: {}, geometryEdits, createdParts: {} });
const outline = building(12, [1, 5, 2, 3, 4, 1]);

test("a corner dropped from its last way is deleted if nothing else in OSM uses it", () => {
  const plan = upload(load([outline]), { "way/12": square });
  assert.deepEqual(plan.deletions, [{ type: "node", id: 5, version: 2 }]);
  assert.deepEqual(plan.ways[0].nodes, [1, 2, 3, 4, 1]);
  assert.ok(plan.entries[0].notes.some((note) => note.startsWith("1 corner no loaded outline")));
  const xml = toOsmChangeXml(plan);
  assert.match(xml, /<delete if-unused="true">\n {4}<node id="5" version="2"\/>\n {2}<\/delete>/);
  assert.ok(xml.indexOf("<delete") > xml.indexOf("</modify>"), "the way lets go of it first");
});

test("a dropped corner stays when it has tags, no known version, or another way", () => {
  const edit = { "way/12": square };
  assert.deepEqual(upload(load([outline], { tags: { entrance: "yes" } }), edit).deletions, []);
  assert.deepEqual(upload(load([outline], { version: undefined }), edit).deletions, []);
  const neighbour = building(22, [5, 6, 7, 5]);
  assert.deepEqual(upload(load([outline, neighbour]), edit).deletions, []);
});

test("a corner every way that held it drops in one upload is deleted once", () => {
  const features = load([outline, building(22, [5, 6, 7, 5]), building(23, [1, 5, 7, 1])]);
  const away = (x) => ({ geometry: rectangle(x, -0.002, x + 0.0002, -0.001), kind: "reshape" });
  const plan = upload(features, { "way/12": square, "way/22": away(0), "way/23": away(0.0005) });
  assert.deepEqual(
    plan.deletions.filter(({ id }) => id === 5),
    [{ type: "node", id: 5, version: 2 }],
  );
  assert.ok(!plan.deletions.some(({ id }) => id <= 4), "the square keeps its corners");
});

test("an edit that keeps every corner deletes nothing", () => {
  const features = load([outline]);
  const plan = buildChangeset({
    features,
    tagEdits: { "way/12": { original: {}, changed: { height: "9" } } },
    geometryEdits: {},
    createdParts: {},
  });
  assert.equal(plan.ways.length, 1);
  assert.deepEqual(plan.deletions, []);
});

test("a corner merged into another is deleted and the one it joined stays", () => {
  const geometry = {
    type: "Polygon",
    coordinates: [[corners[0], corners[1], corners[2], corners[3], corners[0]]],
  };
  const movedNodes = [{ nodeId: 5, targetNodeId: 2, from: corners[4], to: corners[1] }];
  const plan = upload(load([outline]), { "way/12": { geometry, kind: "reshape", movedNodes } });
  assert.deepEqual(plan.deletions, [{ type: "node", id: 5, version: 2 }]);
  assert.deepEqual(plan.ways[0].nodes, [1, 2, 3, 4, 1]);
  assert.ok(!plan.nodes.some(({ id }) => id === 5), "it is not moved as well");
});
