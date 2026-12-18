import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { osmToBuildings } = await import("../../src/lib/osm/parse.ts");
const { selectFromOsm } = await import("../../src/lib/osm/select.ts");
const { sliceBuilding } = await import("../../src/lib/slice.ts");
const { geometryTransactionIssue, planSliceGeometry } =
  await import("../../src/lib/geometry-transaction.ts");
const { applyGeometryEdits } = await import("../../src/lib/geometry-edits.ts");
const { buildChangeset, toOsmChangeXml } = await import("../../src/lib/osm/changeset.ts");
const { buildSubmissionReview } = await import("../../src/lib/osm/submission-review.ts");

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
const PART = "relation/21288969";

// Corners of the courtyards, as OSM has them.
const SOUTH_WEST = { topLeft: [18.0647528, 59.3241004], bottomRight: [18.0649104, 59.3240112] };
const SOUTH_EAST = { topLeft: [18.0650948, 59.3241236], topRight: [18.0652933, 59.3241377] };
const SOUTH_EAST_BOTTOM_LEFT = [18.0651537, 59.3240305];
const NORTH = {
  topRight: [18.0651616, 59.3243131],
  bottomRight: [18.0651862, 59.3242163],
  bottomLeft: [18.0647542, 59.3241877],
};

/** The south wing between the domes: one straight cut between two courtyards. */
const SOUTH_CUT = [SOUTH_WEST.bottomRight, SOUTH_EAST_BOTTOM_LEFT];

/**
 * The central cross wing away from the outer U: up the west seam, along the
 * northern courtyard's south wall, and down its east wall's line onto the
 * south-eastern courtyard.
 */
function crossWingCut() {
  const down = [NORTH.bottomRight[0] - NORTH.topRight[0], NORTH.bottomRight[1] - NORTH.topRight[1]];
  const along = [
    SOUTH_EAST.topRight[0] - SOUTH_EAST.topLeft[0],
    SOUTH_EAST.topRight[1] - SOUTH_EAST.topLeft[1],
  ];
  const gap = [
    SOUTH_EAST.topLeft[0] - NORTH.bottomRight[0],
    SOUTH_EAST.topLeft[1] - NORTH.bottomRight[1],
  ];
  const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
  const fraction = cross(gap, down) / cross(down, along);
  const onCourtyard = [
    SOUTH_EAST.topLeft[0] + fraction * along[0],
    SOUTH_EAST.topLeft[1] + fraction * along[1],
  ];
  return [SOUTH_WEST.topLeft, NORTH.bottomLeft, NORTH.bottomRight, onCourtyard];
}

const empty = () => ({ edits: {}, geometryEdits: {}, createdParts: {} });

function slice(raw, state, cut) {
  const selection = selectFromOsm(
    applyGeometryEdits(raw, state.geometryEdits, state.createdParts),
    "relation/139295",
  );
  let failure = null;
  const result = sliceBuilding(selection.building, selection.parts, cut, false, (message) => {
    failure = message;
  });
  assert.ok(result, `slice must partition the building: ${failure}`);
  const nextPartId = Object.keys(state.createdParts).length + 1;
  const planned = planSliceGeometry(state, selection.building, selection.parts, result, nextPartId);
  return {
    result,
    state: {
      edits: state.edits,
      geometryEdits: planned.geometryEdits,
      createdParts: planned.createdParts,
    },
  };
}

const planFor = (raw, state) =>
  buildChangeset({
    features: raw,
    tagEdits: state.edits,
    geometryEdits: state.geometryEdits,
    createdParts: state.createdParts,
  });

test("a straight cut adds no corners where its extended line crosses other walls", () => {
  const { result } = slice(features(), empty(), SOUTH_CUT);
  const ringsOf = (geometry) =>
    geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat();
  const rings = [
    ...Object.values(result.replacements).flatMap(ringsOf),
    ...result.additions.flatMap((addition) => ringsOf(addition.geometry)),
  ];
  const stray = rings.flat().filter((point) => !knownNodes.has(`${point[0]},${point[1]}`));
  assert.deepEqual(stray, []);
});

test("cutting the south wing off rewrites the relation's members", () => {
  const raw = features();
  const { state } = slice(raw, empty(), SOUTH_CUT);
  assert.equal(geometryTransactionIssue(raw, empty(), state), null);
  const plan = planFor(raw, state);
  assert.deepEqual(plan.issues, []);
  const relation = plan.relations.find((candidate) => candidate.ref === PART);
  assert.ok(relation, "the relation is kept: the northern courtyard is still a hole");
  assert.deepEqual(relation.members, [
    { type: "way", ref: 1552909480, role: "outer" },
    { type: "way", ref: 1552909481, role: "inner" },
  ]);
  // The southern courtyards became part of the outer ring and the new wing.
  assert.deepEqual(
    plan.deletions.map(({ type, id }) => `${type}/${id}`),
    ["way/1552909482", "way/1552909483"],
  );
  // Only the cut part changes: the parent and the domes keep their ways.
  assert.deepEqual(plan.ways.map((way) => way.ref).sort(), ["way/-1", "way/1552909480"]);
  assert.match(toOsmChangeXml(plan), /<delete if-unused="true">\n {4}<way id="1552909482"/);
});

test("cutting every courtyard free turns the relation into a plain way part", () => {
  const raw = features();
  const south = slice(raw, empty(), SOUTH_CUT).state;
  const { state } = slice(raw, south, crossWingCut());
  assert.equal(geometryTransactionIssue(raw, south, state), null);
  const plan = planFor(raw, state);
  assert.deepEqual(plan.issues, []);
  assert.equal(
    plan.relations.some((relation) => relation.ref === PART),
    false,
  );
  assert.deepEqual(
    plan.deletions.map(({ type, id }) => `${type}/${id}`),
    ["relation/21288969", "way/1552909481", "way/1552909482", "way/1552909483"],
  );
  const outer = plan.ways.find((way) => way.id === 1552909480);
  assert.equal(outer.action, "modify");
  assert.deepEqual(outer.tags, { "building:part": "yes", "roof:shape": "mansard" });
  assert.equal(plan.ways.filter((way) => way.action === "create").length, 2);
  const entry = plan.entries.find((candidate) => candidate.ref === PART);
  assert.equal(entry.target, "way/1552909480");

  const xml = toOsmChangeXml(plan);
  assert.ok(xml.indexOf("<delete>") > xml.indexOf("</modify>"), "deletes follow every write");
  assert.match(xml, /<delete>\n {4}<relation id="21288969" version="1"\/>\n {2}<\/delete>/);

  const review = buildSubmissionReview({
    input: { features: raw, tagEdits: {}, ...state },
    displayed: applyGeometryEdits(raw, state.geometryEdits, state.createdParts),
  });
  assert.deepEqual(review.validation.issues, []);
  assert.equal(review.validation.submittable, true);
});

test("a tagged member way keeps the relation edit blocked", () => {
  const tagged = structuredClone(fixture);
  tagged.elements.find((element) => element.id === 1552909482).tags = { note: "courtyard" };
  const raw = osmToBuildings(tagged);
  const { state } = slice(raw, empty(), SOUTH_CUT);
  assert.match(geometryTransactionIssue(raw, empty(), state), /Edit not applied.*multipolygon/);
});

test("a member way another relation also lists keeps the relation edit blocked", () => {
  const shared = structuredClone(fixture);
  // A second building whose outline is the south-western courtyard's way.
  shared.elements.push({
    type: "relation",
    id: 1,
    version: 1,
    members: [{ type: "way", ref: 1552909483, role: "outer" }],
    tags: { type: "multipolygon", building: "yes" },
  });
  const raw = osmToBuildings(shared);
  const { state } = slice(raw, empty(), SOUTH_CUT);
  assert.match(geometryTransactionIssue(raw, empty(), state), /Edit not applied.*multipolygon/);
});
