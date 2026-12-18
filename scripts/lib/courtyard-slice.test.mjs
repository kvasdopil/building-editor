import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { osmToBuildings } = await import("../../src/lib/osm/parse.ts");
const { selectFromOsm } = await import("../../src/lib/osm/select.ts");
const { sliceBuilding } = await import("../../src/lib/slice.ts");

// Gamla riksdagshuset: a mansard part, relation/21288969, with three
// courtyards. The two southern ones touch its outer ring where the domed
// corner towers (their own parts) meet it; the northern one is free.
const fixture = JSON.parse(
  await readFile(new URL("./fixtures/courtyard-slice-relation-139295.json", import.meta.url)),
);
const features = () => osmToBuildings(fixture);
const knownNodes = new Set(
  fixture.elements
    .filter((element) => element.type === "node")
    .map((node) => `${node.lon},${node.lat}`),
);

/** The south wing between the domes: one straight cut between two courtyards. */
const SOUTH_CUT = [
  [18.0649104, 59.3240112],
  [18.0651537, 59.3240305],
];

test("a straight cut adds no corners where its extended line crosses other walls", () => {
  const selection = selectFromOsm(features(), "relation/139295");
  const result = sliceBuilding(selection.building, selection.parts, SOUTH_CUT, false);
  assert.ok(result, "slice must partition the building");
  const ringsOf = (geometry) =>
    geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat();
  const rings = [
    ...Object.values(result.replacements).flatMap(ringsOf),
    ...result.additions.flatMap((addition) => ringsOf(addition.geometry)),
  ];
  const stray = rings.flat().filter((point) => !knownNodes.has(`${point[0]},${point[1]}`));
  assert.deepEqual(stray, []);
});
