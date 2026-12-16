import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { buildChangeset } = await import("../../src/lib/osm/changeset.ts");
const { buildSubmissionReview } = await import("../../src/lib/osm/submission-review.ts");
const { normalizeOsmTags } = await import("../../src/lib/osm/parse.ts");

const first = [
  [0, 0],
  [0.001, 0],
  [0.001, 0.001],
  [0, 0.001],
  [0, 0],
];
const second = [
  [0.002, 0],
  [0.003, 0],
  [0.003, 0.001],
  [0.002, 0.001],
  [0.002, 0],
];

const member = (id, nodes, coordinates) => ({
  id,
  version: 2,
  role: "outer",
  nodes,
  coordinates,
  node_versions: nodes.map(() => 1),
  tags: {},
});

function relation() {
  const members = [
    member(11, [101, 102, 103, 104, 101], first),
    member(12, [201, 202, 203, 204, 201], second),
  ];
  return {
    type: "Feature",
    id: "relation/1",
    geometry: { type: "MultiPolygon", coordinates: [[first], [second]] },
    properties: {
      ...normalizeOsmTags({ type: "multipolygon", building: "yes" }, "building"),
      id: "relation/1",
      osm_type: "relation",
      osm_id: 1,
      version: 4,
      members: members.map(({ id, role }) => ({ type: "way", ref: id, role })),
      member_ways: members,
    },
  };
}

test("relation rings are mapped by node anchors when polygon order changes", () => {
  const raw = relation();
  const editedSecond = [second[0], [0.0025, 0], ...second.slice(1)];
  const plan = buildChangeset({
    features: { type: "FeatureCollection", features: [raw] },
    tagEdits: {},
    geometryEdits: {
      "relation/1": {
        kind: "add-node",
        geometry: { type: "MultiPolygon", coordinates: [[editedSecond], [first]] },
      },
    },
    createdParts: {},
  });

  assert.equal(
    plan.issues.some((issue) => issue.check === "relation-geometry-unsupported"),
    false,
  );
  assert.deepEqual(
    plan.ways.map((way) => way.ref),
    ["way/12"],
  );
  assert.equal(plan.ways[0].nodes.length, 6);
});

test("relation/1658671-shaped geometry survives reordered inner rings", () => {
  const outer = [
    [0, 0],
    [0.004, 0],
    [0.004, 0.004],
    [0, 0.004],
    [0, 0],
  ];
  const firstInner = [
    [0.0005, 0.0005],
    [0.0015, 0.0005],
    [0.0015, 0.0015],
    [0.0005, 0.0015],
    [0.0005, 0.0005],
  ];
  const secondInner = [
    [0.0025, 0.0025],
    [0.0035, 0.0025],
    [0.0035, 0.0035],
    [0.0025, 0.0035],
    [0.0025, 0.0025],
  ];
  const members = [
    { ...member(103210686, [1, 2, 3, 4, 1], outer), role: "outer" },
    { ...member(103210681, [11, 12, 13, 14, 11], firstInner), role: "inner" },
    { ...member(103210683, [21, 22, 23, 24, 21], secondInner), role: "inner" },
  ];
  const raw = {
    type: "Feature",
    id: "relation/1658671",
    geometry: { type: "MultiPolygon", coordinates: [[outer, firstInner, secondInner]] },
    properties: {
      ...normalizeOsmTags({ type: "multipolygon", building: "office" }, "building"),
      id: "relation/1658671",
      osm_type: "relation",
      osm_id: 1658671,
      version: 5,
      members: members.map(({ id, role }) => ({ type: "way", ref: id, role })),
      member_ways: members,
    },
  };
  const editedInner = [secondInner[0], [0.003, 0.0025], ...secondInner.slice(1)];
  const plan = buildChangeset({
    features: { type: "FeatureCollection", features: [raw] },
    tagEdits: {},
    geometryEdits: {
      "relation/1658671": {
        kind: "add-node",
        geometry: { type: "MultiPolygon", coordinates: [[outer, editedInner, firstInner]] },
      },
    },
    createdParts: {},
  });

  assert.equal(
    plan.issues.some((issue) => issue.check === "relation-geometry-unsupported"),
    false,
  );
  assert.deepEqual(
    plan.ways.map((way) => way.ref),
    ["way/103210683"],
  );
});

test("a sliced relation member transfers retired anchors to the new sibling part", () => {
  const outline = [
    [0, 0],
    [0.001, 0],
    [0.002, 0],
    [0.002, 0.001],
    [0.001, 0.001],
    [0, 0.001],
    [0, 0],
  ];
  const kept = [outline[0], outline[1], outline[2], outline[3], outline[4], outline[0]];
  const sibling = [outline[0], outline[4], outline[5], outline[0]];
  const relationMember = {
    ...member(21, [101, 102, 103, 104, 105, 106, 101], outline),
    role: "outer",
  };
  const relationPart = {
    type: "Feature",
    id: "relation/2",
    geometry: { type: "MultiPolygon", coordinates: [[outline]] },
    properties: {
      ...normalizeOsmTags({ type: "multipolygon", "building:part": "yes" }, "part"),
      id: "relation/2",
      osm_type: "relation",
      osm_id: 2,
      version: 1,
      members: [{ type: "way", ref: 21, role: "outer" }],
      member_ways: [relationMember],
    },
  };
  const parent = {
    type: "Feature",
    id: "way/1",
    geometry: { type: "Polygon", coordinates: [outline] },
    properties: {
      ...normalizeOsmTags({ building: "yes", height: "10" }, "building"),
      id: "way/1",
      osm_type: "way",
      osm_id: 1,
      version: 1,
      node_ids: [201, 202, 203, 204, 205, 206, 201],
      node_versions: [1, 1, 1, 1, 1, 1, 1],
    },
  };
  const plan = buildChangeset({
    features: { type: "FeatureCollection", features: [relationPart, parent] },
    tagEdits: {},
    geometryEdits: {
      "relation/2": {
        kind: "slice",
        geometry: { type: "Polygon", coordinates: [kept] },
      },
    },
    createdParts: {
      "way/-1": {
        type: "Feature",
        id: "way/-1",
        geometry: { type: "Polygon", coordinates: [sibling] },
        properties: {
          ...normalizeOsmTags({ "building:part": "yes", height: "10" }, "part"),
          id: "way/-1",
          parent_id: "way/1",
          osm_type: "way",
          osm_id: -1,
        },
      },
    },
  });

  assert.equal(
    plan.issues.some((issue) => issue.check === "relation-geometry-unsupported"),
    false,
  );
  assert.ok(plan.ways.find((way) => way.ref === "way/21").nodes.includes(105));
  assert.ok(plan.ways.find((way) => way.ref === "way/-1").nodes.includes(106));
});

function wallInput(raw, ring, parent = "relation/1") {
  const ref = "way/-1";
  return {
    features: { type: "FeatureCollection", features: [raw] },
    tagEdits: {},
    geometryEdits: {},
    createdParts: {
      [ref]: {
        type: "Feature",
        id: ref,
        geometry: { type: "Polygon", coordinates: [ring] },
        properties: {
          ...normalizeOsmTags({ "building:part": "yes", height: "9" }, "part"),
          id: ref,
          parent_id: parent,
          osm_type: "way",
          osm_id: -1,
        },
      },
    },
  };
}
function withDrawnWall(raw, ring, parent) {
  return buildChangeset(wallInput(raw, ring, parent));
}

test("submit reviews shared corners through the relation that owns the member way", () => {
  const raw = relation();
  Object.assign(
    raw.properties,
    normalizeOsmTags({ ...raw.properties.tags, height: "9" }, "building"),
  );
  const input = wallInput(raw, [first[0], [0.0005, 0], ...first.slice(1)]);
  const displayed = { type: "FeatureCollection", features: [raw, input.createdParts["way/-1"]] };
  const { plan, validation, xml } = buildSubmissionReview({ input, displayed });
  assert.equal(validation.submittable, true, JSON.stringify(validation.issues));
  assert.deepEqual(
    plan.entries.map((entry) => entry.ref),
    ["relation/1", "way/-1"],
  );
  assert.equal(plan.entries[0].target, "way/11");
  assert.match(xml, /<way id="11"[^>]*version="2"/);
  assert.doesNotMatch(xml, /<relation /);
  const missing = buildSubmissionReview({
    input,
    displayed: { ...displayed, features: [displayed.features[1]] },
  });
  assert.ok(missing.validation.issues.some((issue) => issue.check === "element-not-found"));
});
const contact = [
  [0.0007, 0],
  [0.0003, 0],
  [0.0003, -0.0002],
  [0.0007, -0.0002],
  [0.0007, 0],
];
test("join adjacent wall nodes in member order without rewriting the relation or losing tags", () => {
  const raw = relation();
  const wall = member(11, [102, 101], first.slice(0, 2).reverse());
  wall.tags = { source: "survey" };
  raw.properties.member_ways.splice(0, 1, wall, member(13, [102, 103, 104, 101], first.slice(1)));
  raw.properties.members.push({ type: "way", role: "outer", ref: 13 });
  const plan = withDrawnWall(raw, contact, "way/123");
  const host = plan.ways.find((w) => w.ref === "way/11");
  const sibling = plan.ways.find((w) => w.ref === "way/-1");
  assert.deepEqual(host.nodes, [102, ...sibling.nodes.slice(0, 2), 101]);
  assert.equal(host.area, false);
  assert.equal(host.version, 2);
  assert.deepEqual(host.tags, wall.tags);
  assert.equal(plan.relations.length, 0);
  assert.equal(
    plan.issues.some((i) => i.check === "node-not-joined-to-host"),
    false,
  );
  const touching = withDrawnWall(raw, [contact[0], ...contact.slice(2)], "way/123");
  assert.ok(!touching.ways.some((w) => w.ref === "way/11"));
});
test("unversioned or ambiguous members retain a shared wall warning", () => {
  for (const ambiguous of [true, false]) {
    const raw = relation();
    if (ambiguous) raw.properties.member_ways.push(member(13, [101, 102], first.slice(0, 2)));
    else raw.properties.member_ways[0].version = 0;
    const plan = withDrawnWall(raw, contact);
    assert.ok(plan.issues.some((i) => i.check === "node-not-joined-to-host"));
    assert.ok(!plan.ways.some((w) => w.ref === "way/11"));
  }
});
