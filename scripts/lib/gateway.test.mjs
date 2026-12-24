import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { rectangle } from "./test-geometry.mjs";

register("./ts-hooks.mjs", import.meta.url);
const { applyEditsToBuilding } = await import("../../src/lib/edits.ts");
const { planGatewayEdits } = await import("../../src/lib/gateway-edits.ts");
const { buildChangeset, toOsmChangeXml } = await import("../../src/lib/osm/changeset.ts");
const { osmToBuildings } = await import("../../src/lib/osm/parse.ts");
const { selectFromOsm } = await import("../../src/lib/osm/select.ts");
const { applyGeometryEdits } = await import("../../src/lib/geometry-edits.ts");
const { appendHistory, geometryRevertReason, historyStateAt } =
  await import("../../src/lib/edit-history.ts");

const { testBuilding, testGateway } = await import("./gateway-fixture.mjs");
const nodes = [
  [0, 0],
  [0.001, 0],
  [0.001, 0.001],
  [0, 0.001],
];
const features = testBuilding(nodes, { height: "9", "roof:shape": "hipped" });
const empty = { edits: {}, geometryEdits: {}, createdParts: {} };
function plan(ops, before = empty) {
  const selection = selectFromOsm(
    applyGeometryEdits(features, before.geometryEdits, before.createdParts),
    "way/12",
  );
  return planGatewayEdits(
    features,
    selection,
    before,
    Object.keys(before.createdParts).length + 1,
    ops,
  );
}
const split = [
  { action: "create_part", geometry: rectangle(0, 0, 0.0005, 0.001), tags: { height: "13" } },
  { action: "create_part", geometry: rectangle(0.0005, 0, 0.001, 0.001) },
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
test("new parts inherit staged values while revert retains the OSM baseline", () => {
  const height = (value) => ({ action: "set_tags", id: "way/12", tags: { height: value } });
  const pending = plan([height("10")]).state;
  const { state, created } = plan([height("9"), height("12"), split[1]], pending);
  assert.equal(state.createdParts[created[0]].properties.height, 12);
  assert.equal(state.edits["way/12"].original.height, "9");
  assert.equal(state.edits["way/12"].changed.height, "12");
  assert.equal(pending.edits["way/12"].changed.height, "10");
});

test("gateway edits replace only the requested inspector overrides on a drawn part", () => {
  const before = plan(split).state;
  const id = "way/-1";
  before.edits[id] = {
    original: { min_height: undefined, height: "13" },
    changed: { min_height: "7", height: "14" },
    updatedAt: 1,
  };
  const set = (tags) => plan([{ action: "set_tags", id, tags }], before).state;
  assert.throws(() => set({ height: "6" }), /min_height/);
  const after = set({ min_height: "" });
  assert.deepEqual(after.edits[id], {
    original: { height: "13" },
    changed: { height: "14" },
    updatedAt: 1,
  });
  assert.equal(before.edits[id].changed.min_height, "7");
  const replaced = set({ height: "6", min_height: "" });
  assert.equal(replaced.edits[id], undefined);
  assert.equal(replaced.createdParts[id].properties.height, 6);
});

test("local part changes keep the same identity and don't mutate earlier snapshots", () => {
  const { state } = plan(split);
  const next = plan(
    [
      { action: "set_tags", id: "way/-1", tags: { height: "15" } },
      { action: "replace_outline", id: "way/-1", geometry: rectangle(0, 0, 0.0005, 0.0008) },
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
    { action: "create_part", geometry: rectangle(1, 1, 2, 2) },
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
test("compound undo stays protected while fresh repair transactions can change split parts", () => {
  const { state } = applyBatch(features, ({ uv }) => [
    {
      action: "split_building",
      path: [
        [0.0005, 0],
        [0.0005, 0.001],
      ].map(uv),
    },
  ]);
  const ids = Object.keys(state.createdParts);
  const keep = ids[1];
  assert.match(geometryRevertReason(null, state, keep), /Undo/);
  const merged = applyBatch(features, [{ action: "merge_parts", ids, keep }], state, 3).state;
  assert.deepEqual(Object.keys(merged.createdParts), [keep]);
  assert.deepEqual(
    merged.createdParts[keep].properties.tags,
    state.createdParts[keep].properties.tags,
  );
  // Merging the slice back drops the cut's nodes from the part and from the parent outline,
  // as the editor's own merge does, so the parent is left exactly as OSM has it.
  assert.ok(state.geometryEdits["way/12"]);
  assert.equal(merged.createdParts[keep].geometry.coordinates[0].length, 5);
  assert.deepEqual(merged.geometryEdits, {});
  const history = appendHistory(
    appendHistory({ schemaVersion: 1, cursor: 0, entries: [] }, state),
    merged,
  );
  assert.deepEqual(historyStateAt(history, 1), state);
  const reshaped = applyBatch(
    features,
    [{ action: "reshape_part", id: keep, geometry: rectangle(0, 0, 0.001, 0.001) }],
    state,
    3,
  ).state;
  const removed = applyBatch(features, [{ action: "remove_part", id: ids[0] }], reshaped, 3).state;
  assert.deepEqual(Object.keys(removed.createdParts), [keep]);
  assert.throws(
    () => applyBatch(features, [{ action: "merge_parts", ids, keep: "way/12" }], state, 3),
    /distinct/,
  );
  assert.deepEqual(Object.keys(state.createdParts), ids);
});

const { gatewayLookup, gatewayRevision, gatewayTarget, planGatewayBatch } =
  await import("../../src/lib/gateway-edits.ts");
const { describeMetricOutline } = await import("../../src/lib/gateway-geometry.ts");
const { lonLatToGrid, gridToLonLat } = await import("../../src/lib/surface-grid.ts");
const { evaluateGatewayModel } = await import("../../src/lib/gateway-evaluation.ts");

function revision(id, source = features) {
  return gatewayRevision(gatewayTarget(gatewayLookup(source, empty), id));
}

test("reshapes in a row don't leave a neighbour's old corner on the new shared wall", () => {
  const steps = [
    { action: "create_part", ref: "west", geometry: rectangle(0, 0, 0.0005, 0.001) },
    { action: "create_part", ref: "south", geometry: rectangle(0.0005, 0, 0.001, 0.0004) },
    { action: "create_part", ref: "north", geometry: rectangle(0.0005, 0.0004, 0.001, 0.001) },
  ];
  const { state } = applyBatch(features, steps);
  const [west, south, north] = Object.keys(state.createdParts);
  const reshape = (id, geometry) => ({ action: "reshape_part", id, geometry });
  const next = applyBatch(
    features,
    [
      reshape(west, rectangle(0, 0, 0.0005, 0.0009)),
      reshape(south, rectangle(0.0005, 0, 0.001, 0.0006)),
      reshape(north, rectangle(0.0005, 0.0006, 0.001, 0.001)),
    ],
    state,
    4,
  ).state;
  const onWall = next.createdParts[west].geometry.coordinates[0]
    .filter(([lon]) => lon === 0.0005)
    .map(([, lat]) => lat);
  assert.ok(onWall.includes(0.0006), "the new junction is shared");
  assert.ok(!onWall.includes(0.0004), "the old junction is gone");
});

test("making a roof flat clears its ridge and slope directions unless they are set", () => {
  const { state } = plan(split);
  const id = "way/-1";
  const tagsAfter = (tags, before) =>
    plan([{ action: "set_tags", id, tags }], before).state.createdParts[id].properties.tags;
  const gabled = plan(
    [{ action: "set_tags", id, tags: { "roof:shape": "gabled", "roof:orientation": "along" } }],
    state,
  ).state;
  assert.equal(tagsAfter({ height: "12" }, gabled)["roof:orientation"], "along");
  assert.equal(tagsAfter({ "roof:shape": "flat" }, gabled)["roof:orientation"], undefined);
  assert.equal(tagsAfter({ "roof:orientation": "" }, gabled)["roof:orientation"], undefined);
  const explicit = { "roof:shape": "flat", "roof:orientation": "across" };
  assert.equal(tagsAfter(explicit, gabled)["roof:orientation"], "across");
  const sloped = { "roof:shape": "skillion", "roof:direction": "90" };
  const skillion = plan([{ action: "set_tags", id, tags: sloped }], state).state;
  assert.equal(tagsAfter({ height: "12" }, skillion)["roof:direction"], "90");
  assert.equal(tagsAfter({ "roof:shape": "flat" }, skillion)["roof:direction"], undefined);
  // A new part would otherwise take the building's ridge along with its other roof tags.
  const ridged = plan([
    { action: "set_tags", id: "way/12", tags: { "roof:orientation": "across" } },
    { ...split[0], tags: { "roof:shape": "flat" } },
    split[1],
  ]).state.createdParts;
  assert.equal(ridged["way/-1"].properties.tags["roof:orientation"], undefined);
  assert.equal(ridged["way/-2"].properties.tags["roof:orientation"], "across");
});

test("a refused part outline says whether it crosses itself or hangs too far out", () => {
  const create = (geometry) => () => plan([{ action: "create_part", geometry }]);
  // 0.4 of its width is over the building.
  assert.throws(create(rectangle(0.0008, 0, 0.0013, 0.001)), /Only (39|40)% .* at least 50%/);
  assert.doesNotThrow(create(rectangle(0.0007, 0, 0.0012, 0.001)));
  const crossing = { type: "Polygon", coordinates: [[nodes[0], nodes[2], nodes[1], nodes[3]]] };
  assert.throws(create(crossing), /crosses itself/);
});

test("explicit buildings stage as one transaction and stale guards reject the entire batch", () => {
  const other = osmToBuildings({
    elements: [
      ...nodes.map(([lon, lat], i) => ({
        type: "node",
        id: 21 + i,
        lon: lon + 0.002,
        lat,
        version: 1,
      })),
      { type: "way", id: 22, nodes: [21, 22, 23, 24, 21], version: 1, tags: { building: "yes" } },
    ],
  });
  const source = { ...features, features: [...features.features, ...other.features] };
  const batches = ["way/12", "way/22"].map((id) => ({
    building: id,
    revision: revision(id, source),
    operations: [{ action: "set_tags", id, tags: { height: "11" } }],
  }));
  const { state, results } = planGatewayBatch(source, empty, 1, batches);
  assert.deepEqual(
    results.map(({ building }) => building),
    ["way/12", "way/22"],
  );
  assert.equal(state.edits["way/12"].changed.height, "11");
  assert.equal(state.edits["way/22"].changed.height, "11");
  const history = appendHistory({ schemaVersion: 1, cursor: 0, entries: [] }, state);
  assert.deepEqual(historyStateAt(history, 0), empty);
  assert.throws(
    () => planGatewayBatch(source, empty, 1, [batches[0], { ...batches[1], revision: "stale" }]),
    /stale/,
  );
  assert.throws(() => planGatewayBatch(source, state, 1, batches), /stale/);
  const splitState = applyBatch(source, split, state).state;
  const reset = applyBatch(source, [{ action: "revert_building" }], splitState, 3).state;
  assert.deepEqual(reset, { ...empty, edits: { "way/22": state.edits["way/22"] } });
  assert.equal(Object.keys(splitState.createdParts).length, 2);
});

test("metric slicing and a wall move preserve shared junctions and the upstream node identities", () => {
  const start = gatewayTarget(gatewayLookup(features, empty), "way/12");
  const { frame } = describeMetricOutline(start.building);
  const toUv = (lon, lat) => lonLatToGrid(frame, lon, lat);
  const path = [toUv(0.0005, 0), toUv(0.0005, 0.001)];
  assert.deepEqual(gridToLonLat(frame, ...path[1]), [0.0005, 0.001]);
  const { state, results } = planGatewayBatch(features, empty, 1, [
    {
      building: "way/12",
      revision: revision("way/12"),
      operations: [{ action: "split_building", path }],
    },
  ]);
  assert.equal(results[0].created.length, 2);
  const group = gatewayTarget(gatewayLookup(features, state), "way/12");
  assert.equal(group.parts.length, 2);
  const metric = describeMetricOutline(group.building);
  const westEdge = metric.edges.find(({ start, end }) =>
    [start, end].every((ref) => ref.startsWith("0,")),
  );
  assert.ok(westEdge);
  const before = gatewayRevision(applyEditsToBuilding(group, state.edits));
  const moved = planGatewayBatch(features, state, 3, [
    {
      building: "way/12",
      revision: before,
      operations: [
        {
          action: "update_outline",
          change: { kind: "move_wall", edge: westEdge.id, offset: [-1, 0] },
        },
      ],
    },
  ]).state;
  assert.deepEqual(
    moved.geometryEdits["way/12"].movedNodes.map(({ nodeId }) => nodeId).sort((a, b) => a - b),
    [1, 4],
  );
  const added = gatewayTarget(gatewayLookup(features, moved), "way/12");
  const westUv = describeMetricOutline(added.building);
  const left = [...westUv.nodes].sort((a, b) => a.uv[0] - b.uv[0]).slice(0, 2);
  for (const { lonLat } of left)
    assert.ok(
      added.parts.some((part) =>
        part.polygons[0].outer.some((point) => point.join() === lonLat.join()),
      ),
    );
});

function adjacentBuildings() {
  return osmToBuildings({
    elements: [
      ...[...nodes, [0.002, 0], [0.002, 0.001]].map(([lon, lat], i) => ({
        type: "node",
        id: i + 1,
        lon,
        lat,
        version: 1,
      })),
      { type: "way", id: 12, nodes: [1, 2, 3, 4, 1], version: 1, tags: { building: "yes" } },
      { type: "way", id: 22, nodes: [2, 5, 6, 3, 2], version: 1, tags: { building: "yes" } },
    ],
  });
}

test("a new part junction joins the adjacent way only for a shared stretch of wall", () => {
  const source = adjacentBuildings();
  const draw = (geometry) =>
    planGatewayBatch(source, empty, 1, [
      { building: "way/12", operations: [{ action: "create_part", geometry }] },
    ]).state;
  const state = draw(rectangle(0, 0, 0.001, 0.0005));
  const other = gatewayTarget(gatewayLookup(source, state), "way/22").building;
  assert.ok(other.polygons[0].outer.some(([x, y]) => x === 0.001 && y === 0.0005));
  const tip = draw({
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [0.001, 0.0005],
        [0, 0.001],
        [0, 0],
      ],
    ],
  });
  assert.equal(tip.geometryEdits["way/22"], undefined);
  const plan = buildChangeset({
    features: source,
    tagEdits: state.edits,
    geometryEdits: state.geometryEdits,
    createdParts: state.createdParts,
  });
  const host = plan.ways.find((w) => w.ref === "way/22");
  const part = plan.ways.find((w) => w.ref === "way/-1");
  assert.ok(host.nodes.some((id) => id < 0 && part.nodes.includes(id)));
});

test("a new part junction joins an adjacent relation only when its member ways can be written", () => {
  const source = adjacentBuildings();
  const neighbour = source.features.find((feature) => feature.properties.id === "way/22");
  const { node_ids: nodeIds, ...properties } = neighbour.properties;
  const joined = (version) => {
    const relation = {
      ...neighbour,
      id: "relation/7",
      properties: {
        ...properties,
        id: "relation/7",
        osm_type: "relation",
        osm_id: 7,
        members: [{ type: "way", ref: 22, role: "outer" }],
        member_ways: [
          {
            id: 22,
            version,
            role: "outer",
            nodes: nodeIds,
            coordinates: neighbour.geometry.coordinates[0],
            node_versions: nodeIds.map(() => 1),
            tags: {},
          },
        ],
      },
    };
    const withRelation = {
      ...source,
      features: source.features.map((feature) => (feature === neighbour ? relation : feature)),
    };
    const { state } = planGatewayBatch(withRelation, empty, 1, [
      {
        building: "way/12",
        operations: [{ action: "create_part", geometry: rectangle(0, 0, 0.001, 0.0005) }],
      },
    ]);
    const plan = buildChangeset({
      features: withRelation,
      tagEdits: state.edits,
      geometryEdits: state.geometryEdits,
      createdParts: state.createdParts,
    });
    return { ring: state.geometryEdits["relation/7"]?.geometry.coordinates[0], plan };
  };
  const { ring, plan } = joined(1);
  assert.ok(ring.some(([x, y]) => x === 0.001 && y === 0.0005));
  const member = plan.ways.find((way) => way.ref === "way/22");
  const part = plan.ways.find((way) => way.ref === "way/-1");
  assert.ok(member.nodes.some((id) => id < 0 && part.nodes.includes(id)));
  assert.equal(plan.relations.length, 0);
  assert.ok(!plan.issues.some((issue) => issue.level === "error"));
  assert.equal(joined(0).ring, undefined);
});

test("a drawn wall that narrowly misses a corner of its building runs through it", () => {
  // The outline steps out at [0.0005, -0.000001], 11 cm off a straight south wall.
  const step = [0.0005, -0.000001];
  const source = testBuilding([[0, 0], step, [0.001, 0], [0.001, 0.001], [0, 0.001]]);
  const draw = (tags, south = 0) =>
    planGatewayBatch(source, empty, 1, [
      {
        building: "way/12",
        operations: [{ action: "create_part", geometry: rectangle(0, south, 0.001, 0.001), tags }],
      },
    ]).state;
  const meets = (state) =>
    state.createdParts["way/-1"].geometry.coordinates[0].some(
      (point) => point.join() === step.join(),
    );
  const outline = ({ geometryEdits }) => geometryEdits["way/12"];
  const state = draw({ height: "9" });
  assert.ok(meets(state));
  assert.equal(outline(state), undefined, "the OSM outline does not bend");
  assert.ok(!meets(draw({ height: "9", min_height: "4" })), "a raised part keeps its outline");
  assert.ok(!meets(draw({ height: "9", "building:min_level": "2" })), "raised by level too");
  assert.ok(!meets(draw({ height: "9" }, 0.000004)), "a wall set back further stays put");
});

test("two drawn parts close a gap or overlap between them without leaving a wall they already share", () => {
  const drawParts = (...outlines) =>
    planGatewayBatch(features, empty, 1, [
      {
        building: "way/12",
        operations: outlines.map((geometry) => ({ action: "create_part", geometry })),
      },
    ]).state;
  const cornersOf = (state, id) =>
    state.createdParts[id].geometry.coordinates[0].map((point) => point.join());
  // The right part stops 11 cm short of the left one's wall.
  const state = drawParts(
    rectangle(0, 0, 0.0005, 0.001),
    rectangle(0.000501, 0.0003, 0.001, 0.0006),
  );
  const left = cornersOf(state, "way/-1");
  assert.ok(left.includes("0.000501,0.0003") && left.includes("0.000501,0.0006"));

  // The same miss the other way round: the right part overlaps the left one by 11 cm.
  const overlapping = drawParts(
    rectangle(0, 0, 0.0005, 0.001),
    rectangle(0.000499, 0.0003, 0.001, 0.0006),
  );
  const trimmed = cornersOf(overlapping, "way/-1");
  assert.ok(trimmed.includes("0.000499,0.0003") && trimmed.includes("0.000499,0.0006"));

  // A smaller part 11 cm inside the left one must not pull it off the right one's wall.
  const shared = drawParts(
    rectangle(0, 0, 0.0005, 0.001),
    rectangle(0.0005, 0, 0.001, 0.001),
    rectangle(0.0002, 0.0003, 0.000499, 0.0006),
  );
  const wall = (id) =>
    [...new Set(cornersOf(shared, id))]
      .filter((point) => point.startsWith("0.0005,"))
      .sort((a, b) => a.localeCompare(b));
  assert.deepEqual(wall("way/-1"), ["0.0005,0", "0.0005,0.001"]);
  assert.deepEqual(wall("way/-2"), wall("way/-1"));
  assert.ok(!cornersOf(shared, "way/-1").some((point) => point.startsWith("0.000499,")));
});

test("inserting an offset corner shares the new coordinate between both sides of a wall", () => {
  const source = adjacentBuildings();
  const group = gatewayTarget(gatewayLookup(source, empty), "way/12");
  const { frame, edges } = describeMetricOutline(group.building);
  const edge = edges.find(({ start, end }) =>
    [start, end].every((ref) => ref.startsWith("0.001,")),
  );
  const { state } = planGatewayBatch(source, empty, 1, [
    {
      building: "way/12",
      revision: revision("way/12", source),
      operations: [
        {
          action: "update_outline",
          change: {
            kind: "insert_corner",
            edge: edge.id,
            fraction: 0.5,
            to: lonLatToGrid(frame, 0.00101, 0.0005),
          },
        },
      ],
    },
  ]);
  for (const id of ["way/12", "way/22"]) {
    const after = gatewayTarget(gatewayLookup(source, state), id);
    assert.ok(
      after.building.polygons[0].outer.some(([lon, lat]) => lon === 0.00101 && lat === 0.0005),
    );
    assert.deepEqual(state.geometryEdits[id].movedNodes, []);
  }
  const resets = ["way/12", "way/22"].map((building) => ({
    building,
    revision: gatewayRevision(gatewayTarget(gatewayLookup(source, state), building)),
    operations: [{ action: "revert_building" }],
  }));
  assert.throws(() => planGatewayBatch(source, state, 1, [resets[0]]), /shared node/);
  assert.deepEqual(planGatewayBatch(source, state, 1, resets).state, empty);
});

test("dry-run scoring distinguishes a rendered gable from a flat roof over the same LiDAR", async () => {
  const gable = osmToBuildings({
    elements: [
      ...[
        [0, 0],
        [0.001, 0],
        [0.001, 0.0004],
        [0, 0.0004],
      ].map(([lon, lat], i) => ({ type: "node", id: i + 1, lon, lat })),
      {
        type: "way",
        id: 12,
        nodes: [1, 2, 3, 4, 1],
        version: 1,
        tags: { building: "yes", height: "9", "roof:height": "4", "roof:shape": "gabled" },
      },
    ],
  });
  const group = gatewayTarget(gatewayLookup(gable, empty), "way/12");
  const samples = [];
  for (let x = 1; x < 20; x++) {
    for (let y = 1; y < 16; y++) {
      const lat = y * 0.000025;
      samples.push([x * 0.00005, lat, 25 + 4 * (1 - Math.abs(lat - 0.0002) / 0.0002)]);
    }
  }
  const cloud = {
    count: samples.length,
    lon: Float64Array.from(samples, (p) => p[0]),
    lat: Float64Array.from(samples, (p) => p[1]),
    z: Float32Array.from(samples, (p) => p[2]),
    classes: new Uint8Array(samples.length).fill(6),
    groundZ: 20,
    source: "Stockholm 2023",
  };
  const staged = planGatewayBatch(gable, empty, 1, [
    {
      building: "way/12",
      operations: [{ action: "set_tags", id: "way/12", tags: { "roof:shape": "flat" } }],
    },
  ]).state;
  const flat = applyEditsToBuilding(group, staged.edits);
  const good = await evaluateGatewayModel(group, group, cloud, { includeImage: false });
  const bad = await evaluateGatewayModel(group, flat, cloud, { includeImage: false });
  assert.ok(good.p90ErrorM < 0.001, JSON.stringify(good));
  assert.ok(bad.p90ErrorM > 3, JSON.stringify(bad));
  assert.ok(bad.unexplainedRegions.length > 0);
  assert.equal(good.footprint.coverage, 1);
  assert.equal(good.sampledReturns, samples.length);
  const { fitTags } = await import("../../src/lib/gateway-fit.ts");
  const input = {
    building: "way/12",
    height: [8, 10],
    roofHeight: [3, 5],
    shapes: ["gabled", "flat"],
    step: 1,
    top: 2,
  };
  const fit = await fitTags(flat, cloud, input, new AbortController().signal);
  assert.equal(fit.candidates.length, 2);
  assert.deepEqual(fit.candidates[0].tags, {
    height: "9",
    "roof:shape": "gabled",
    "roof:height": "4",
    "roof:orientation": "along",
  });
  assert.ok(fit.candidates[0].p90ErrorM < 0.001);
  assert.equal(fit.candidates[0].coverage, 1);
  // Too few returns for the panel's reading: no recommendation, candidates still rank.
  assert.equal(fit.advice, undefined);
  assert.equal(fit.recommended, undefined);
  // A dense survey: the panel recommendation comes back scored and ready to apply.
  const dense = [];
  for (let x = 1; x < 200; x++) {
    for (let y = 1; y < 80; y++) {
      const lat = y * 0.000005;
      dense.push([x * 0.000005, lat, 25 + 4 * (1 - Math.abs(lat - 0.0002) / 0.0002)]);
    }
  }
  for (let x = -4; x < 205; x++)
    for (const lat of [-0.00001, 0.00041]) dense.push([x * 0.000005, lat, 20, 2]);
  const survey = {
    ...cloud,
    count: dense.length,
    lon: Float64Array.from(dense, (p) => p[0]),
    lat: Float64Array.from(dense, (p) => p[1]),
    z: Float32Array.from(dense, (p) => p[2]),
    classes: Uint8Array.from(dense, (p) => p[3] ?? 6),
  };
  const wide = await fitTags(flat, survey, input, new AbortController().signal);
  assert.equal(wide.recommended.tags.height, wide.advice.height);
  assert.equal(wide.recommended.tags["roof:shape"], "gabled");
  assert.equal(wide.recommended.tags["roof:orientation"], "along");
  assert.deepEqual(wide.recommended.operations, [
    { action: "set_tags", id: "way/12", tags: wide.recommended.tags },
  ]);
  assert.ok(wide.recommended.medianErrorM < 0.5, JSON.stringify(wide.recommended));
  // It does not depend on the search ranges.
  const narrow = await fitTags(
    flat,
    survey,
    { ...input, height: [20, 21], shapes: ["flat"], top: 1 },
    new AbortController().signal,
  );
  assert.deepEqual(narrow.recommended.tags, wide.recommended.tags);
  // A single pitch falling to the south: the skillion is scored toward the measured slope.
  const pitched = dense.map(([lon, lat, z, cls]) => [
    lon,
    lat,
    cls ? z : 25 + 14 * (lat / 0.0004),
    cls,
  ]);
  const leaning = { ...survey, z: Float32Array.from(pitched, (p) => p[2]) };
  const lean = await fitTags(
    flat,
    leaning,
    { building: "way/12", shapes: ["skillion"], step: 1, top: 1 },
    new AbortController().signal,
  );
  assert.equal(lean.advice.shape, "skillion", JSON.stringify(lean.advice));
  assert.ok(Math.abs(+lean.advice.direction - 180) <= 5, lean.advice.direction);
  assert.equal(lean.recommended.tags["roof:direction"], lean.advice.direction);
  const skillion = lean.candidates.find((c) => c.tags["roof:shape"] === "skillion");
  assert.equal(skillion.tags["roof:direction"], lean.advice.direction);
  // A mapped slope is kept: the laser's bearing only fills in a missing one.
  const mapped = applyEditsToBuilding(flat, {
    "way/12": { original: {}, changed: { "roof:direction": "200" }, updatedAt: 0 },
  });
  const kept = await fitTags(
    mapped,
    leaning,
    { building: "way/12", shapes: ["skillion"], step: 1, top: 1 },
    new AbortController().signal,
  );
  // The tags leave it alone, so the roof is scored as mapped and the operations never rewrite it.
  assert.equal(kept.recommended.tags["roof:direction"], undefined);
  assert.equal(kept.candidates[0].tags["roof:direction"], undefined);
  assert.notEqual(kept.recommended.medianErrorM, lean.recommended.medianErrorM);
  // A compass name the tools could not write is kept the same way.
  const named = await fitTags(
    applyEditsToBuilding(flat, {
      "way/12": { original: {}, changed: { "roof:direction": "SSW" }, updatedAt: 0 },
    }),
    leaning,
    { building: "way/12", shapes: ["skillion"], step: 1, top: 1 },
    new AbortController().signal,
  );
  assert.equal(named.recommended.tags["roof:direction"], undefined);
  // Facing the other way, the same roof misses by far more.
  const facing = (direction) =>
    evaluateGatewayModel(
      group,
      applyEditsToBuilding(group, {
        "way/12": {
          original: {},
          changed: { ...lean.recommended.tags, "roof:direction": direction },
          updatedAt: 0,
        },
      }),
      leaning,
      { includeImage: false },
    );
  const [toward, away] = await Promise.all([facing("180"), facing("0")]);
  assert.ok(toward.medianErrorM < away.medianErrorM - 2, JSON.stringify([toward, away]));
  assert.equal(flat.building.properties.tags["roof:shape"], "flat");
  await assert.rejects(
    fitTags(flat, cloud, { ...input, step: 0 }, new AbortController().signal),
    /step/,
  );
  assert.equal(gatewayRevision(group), revision("way/12", gable));
});

function applyBatch(source, ops, before = empty, nextId = 1) {
  const group = gatewayTarget(gatewayLookup(source, before), "way/12");
  const model = applyEditsToBuilding(group, before.edits);
  const metric = describeMetricOutline(model.building);
  const uv = (point) => lonLatToGrid(metric.frame, ...point);
  return planGatewayBatch(source, before, nextId, [
    {
      building: "way/12",
      revision: gatewayRevision(model),
      operations: typeof ops === "function" ? ops({ model, metric, uv }) : ops,
    },
  ]);
}

test("reference names address created and sliced parts in the same undo without predicting IDs", () => {
  const { state, results } = applyBatch(
    features,
    ({ uv }) => [
      {
        action: "split_building",
        closed: true,
        path: [
          [0.0004, 0.0004],
          [0.0006, 0.0004],
          [0.0006, 0.0006],
          [0.0004, 0.0006],
        ].map(uv),
        refs: ["base", "tower"],
      },
      { action: "set_tags", id: "$tower", tags: { height: "26.7", min_height: "16.3" } },
      { action: "round_heights", ids: ["$tower"] },
      { action: "create_part", geometry: rectangle(0.0007, 0.0007, 0.0009, 0.0009), ref: "porch" },
      { action: "set_tags", id: "$porch", tags: { height: "4" } },
      {
        action: "replace_outline",
        id: "$porch",
        geometry: rectangle(0.0007, 0.0007, 0.0008, 0.0009),
      },
    ],
    empty,
    17,
  );
  const [{ refs }] = results;
  assert.deepEqual(refs, { base: "way/-17", tower: "way/-18", porch: "way/-19" });
  assert.equal(state.createdParts[refs.tower].properties.height, 26.5);
  assert.equal(state.createdParts[refs.tower].properties.min_height, 16.5);
  assert.equal(state.createdParts[refs.porch].properties.height, 4);
  assert.equal(state.createdParts[refs.porch].geometry.coordinates[0][1][0], 0.0008);
  const history = appendHistory({ schemaVersion: 1, cursor: 0, entries: [] }, state);
  assert.equal(history.entries.length, 1);
  assert.deepEqual(historyStateAt(history, 0), empty);
  assert.throws(
    () =>
      applyBatch(features, [
        { action: "set_tags", id: "$future", tags: { height: "11" } },
        { action: "create_part", ref: "future", geometry: rectangle(0, 0, 0.0005, 0.001) },
      ]),
    /earlier operation/,
  );
  assert.throws(
    () =>
      applyBatch(features, [
        { action: "create_part", ref: "same", geometry: rectangle(0, 0, 0.0005, 0.001) },
        { action: "create_part", ref: "same", geometry: rectangle(0.0005, 0, 0.001, 0.001) },
      ]),
    /Duplicate part reference/,
  );
});

test("Add part expands the perimeter and welds its attachment nodes to the new base", () => {
  const points = [
    [0, 0.00025],
    [-0.00025, 0.00025],
    [-0.00025, 0.00075],
    [0, 0.00075],
  ];
  const { state, results } = applyBatch(features, ({ uv }) => [
    { action: "add_part", path: points.map(uv), refs: ["base", "extension"] },
    { action: "set_tags", id: "$extension", tags: { height: "7.5" } },
  ]);
  assert.equal(state.geometryEdits["way/12"].kind, "add-part");
  const { base, extension } = results[0].refs;
  const { building, parts } = gatewayTarget(gatewayLookup(features, state), "way/12");
  assert.ok(building.polygons[0].outer.some(([lon]) => lon === -0.00025));
  assert.equal(state.edits[building.id].changed["roof:shape"], "");
  assert.equal(state.createdParts[extension].properties.height, 7.5);
  for (const id of [base, extension]) {
    const ring = parts.find((part) => part.id === id).polygons[0].outer;
    for (const point of [points[0], points[3]])
      assert.ok(ring.some((node) => node.join() === point.join()));
  }
  assert.throws(
    () =>
      applyBatch(features, ({ uv }) => [
        { action: "add_part", path: [points[0], [0.00025, 0.0005], points[3]].map(uv) },
      ]),
    /stay outside/,
  );
});

test("rounds only written dimensions for the selected parts or the whole group", () => {
  const first = applyBatch(features, [
    { action: "set_tags", id: "way/12", tags: { height: "26.7", min_height: "16.3" } },
    {
      action: "create_part",
      ref: "hall",
      geometry: rectangle(0, 0, 0.0005, 0.001),
      tags: { height: "26.7", min_height: "16.3", "roof:height": "4.65" },
    },
    { action: "create_part", geometry: rectangle(0.0005, 0, 0.001, 0.001) },
    { action: "round_heights", ids: ["$hall"] },
  ]).state;
  assert.equal(first.edits["way/12"].changed.height, "26.7");
  assert.equal(first.createdParts["way/-1"].properties.height, 26.5);
  assert.equal(first.createdParts["way/-1"].properties.min_height, 16.5);
  assert.equal(first.createdParts["way/-1"].properties.roof_height, 4.5);
  assert.equal(first.createdParts["way/-2"].properties.tags.min_height, undefined);

  const { state } = applyBatch(features, [{ action: "round_heights", step: 0.25 }], first, 3);
  assert.equal(state.edits["way/12"].changed.height, "26.75");
  assert.equal(state.edits["way/12"].changed.min_height, "16.25");
  const copy = structuredClone(state);
  assert.throws(
    () =>
      applyBatch(
        features,
        [
          {
            action: "set_tags",
            id: "way/-1",
            tags: { height: "4.74", min_height: "4.73", "roof:height": "" },
          },
          { action: "round_heights", step: 0.5 },
        ],
        state,
        3,
      ),
    /`min_height=4.5` is not below `height=4.5`/,
  );
  assert.deepEqual(state, copy);
});

test("deleting way vertices preserves node identity and protects tagged, shared and last ring corners", () => {
  const pointList = [...nodes, [0.0005, 0], [0.00075, 0], [0.00075, -0.00025], [0.0005, -0.00025]];
  const sourceFor = ({ tagged = false, neighbour = false, triangle = false } = {}) =>
    osmToBuildings({
      elements: [
        ...pointList.map(([lon, lat], index) => ({
          type: "node",
          id: index + 1,
          version: 1,
          lon,
          lat,
          tags: tagged && index === 4 ? { entrance: "yes" } : undefined,
        })),
        {
          type: "way",
          id: 12,
          version: 1,
          tags: { building: "yes" },
          nodes: triangle ? [1, 5, 4, 1] : [1, 5, 2, 3, 4, 1],
        },
        ...(neighbour
          ? [{ type: "way", id: 22, version: 1, tags: { building: "yes" }, nodes: [5, 6, 7, 8, 5] }]
          : []),
      ],
    });
  const remove = [
    { action: "update_outline", change: { kind: "delete_node", node: pointList[4].join() } },
  ];
  const decoded = sourceFor();
  const { state } = applyBatch(decoded, remove);
  const changeset = buildChangeset({
    features: decoded,
    tagEdits: state.edits,
    geometryEdits: state.geometryEdits,
    createdParts: state.createdParts,
  });
  assert.doesNotMatch(toOsmChangeXml(changeset), /<delete|<node id="5"/);
  assert.equal(state.geometryEdits["way/12"].geometry.coordinates[0].length, 5);
  assert.throws(() => applyBatch(sourceFor({ tagged: true }), remove), /has tags/);
  assert.throws(
    () => applyBatch(sourceFor({ neighbour: true }), remove),
    /another loaded footprint/,
  );
  assert.throws(() => applyBatch(sourceFor({ triangle: true }), remove), /collapse/);
});

test("slides a shared wall against slanted perimeter edges with no gap or overlap", () => {
  const outline = [
    [0, 0],
    [0.001, 0.0001],
    [0.00115, 0.0012],
    [-0.0001, 0.001],
  ];
  const source = testBuilding(outline);
  const initial = applyBatch(source, ({ uv }) => [
    {
      action: "split_building",
      path: [
        [0.0005, 0.00005],
        [0.0005, 0.001096],
      ].map(uv),
    },
  ]).state;
  const current = ({ model, metric }) => {
    const [a, b] = model.parts.map((part) => describeMetricOutline(part, metric.frame));
    const common = a.edges.filter(({ id }) => b.edges.some((candidate) => candidate.id === id));
    assert.equal(common.length, 1);
    return common[0].id;
  };
  const moved = applyBatch(
    source,
    (input) => [
      {
        action: "move_part_boundary",
        edge: current(input),
        parts: ["way/-1", "way/-2"],
        offset: [2, 0],
      },
    ],
    initial,
    3,
  ).state;
  const model = gatewayTarget(gatewayLookup(source, moved), "way/12");
  const metric = describeMetricOutline(model.building);
  const seam = current({ model, metric });
  assert.ok(!seam.includes("0.0005,"));
  const vertices = seam.split("/");
  assert.ok(vertices.every((vertex) => metric.nodes.some(({ id }) => id === vertex)));
  assert.throws(
    () =>
      applyBatch(
        source,
        (input) => [
          {
            action: "move_part_boundary",
            edge: current(input),
            parts: ["way/-1", "way/-2"],
            offset: [200, 0],
          },
        ],
        initial,
        3,
      ),
    /perimeter corner|cross|collapse|coverage/,
  );
});

test("moves a shared wall ending at a third part while retaining the third part's footprint", () => {
  const draft = applyBatch(features, [
    { action: "create_part", geometry: rectangle(0, 0, 0.0005, 0.0005) },
    { action: "create_part", geometry: rectangle(0.0005, 0, 0.001, 0.0005) },
    { action: "create_part", geometry: rectangle(0, 0.0005, 0.001, 0.001) },
  ]).state;
  const { state } = applyBatch(
    features,
    ({ model, metric }) => {
      const first = model.parts.find(({ id }) => id === "way/-1");
      const { edges } = describeMetricOutline(first, metric.frame);
      const seam = edges.find(({ start, end }) =>
        [start, end].every((id) => id.startsWith("0.0005,")),
      );
      return [
        {
          action: "move_part_boundary",
          edge: seam.id,
          parts: ["way/-1", "way/-2"],
          offset: [2, 0],
        },
      ];
    },
    draft,
    4,
  );
  const oldJunction = "0.0005,0.0005";
  const rings = Object.values(state.createdParts).map(({ geometry }) => geometry.coordinates[0]);
  const junction = rings[0].find(([lon, lat]) => lat === 0.0005 && lon > 0.0005);
  assert.ok(junction);
  assert.ok(rings.every((ring) => ring.some((point) => point.join() === junction.join())));
  assert.ok(rings.every((ring) => ring.every((point) => point.join() !== oldJunction)));
  assert.ok(rings[2].every(([, lat]) => lat === 0.0005 || lat === 0.001));
});

const { detectFeatures, reviewBlock } = await import("../../src/lib/gateway-block.ts");
const { surveyLayout, lidarHeights } = await import("../../src/lib/gateway-survey.ts");
const { evaluateArea } = await import("../../src/lib/gateway-area.ts");
const active = new AbortController().signal;
test("every registered tool has a matching bridge handler, and repair is revision guarded", async () => {
  const { bridge, tools } = testGateway(undefined, features);
  const names = bridge.listTools().map((t) => t.name);
  assert.deepEqual(
    names.sort(),
    Object.keys(bridge)
      .filter((key) => key !== "listTools")
      .sort(),
  );
  const building = "way/12";
  const read = () => bridge.get_building({ building });
  const first = read();
  const batch = { building, revision: first.revision };
  const { created: ids } = bridge.apply_edits({ ...batch, operations: split });
  assert.throws(() => bridge.revert_building(batch), /stale/);
  const next = () => ({ building, revision: read().revision });
  const keep = ids[0];
  const merge = tools.find((t) => t.name === "merge_parts");
  assert.equal(JSON.parse(await merge.execute({ ...next(), ids, keep })).local, true);
  assert.equal(read().parts.length, 1);
  bridge.replace_outline({ ...next(), id: keep, geometry: rectangle(0, 0, 0.0009, 0.001) });
  bridge.reshape_part({ ...next(), id: keep, geometry: rectangle(0, 0, 0.0008, 0.001) });
  bridge.remove_part({ ...next(), id: keep });
  assert.equal(read().parts.length, 0);
  bridge.revert_building(next());
  assert.deepEqual(read(), first);
});

const cloudFrom = (samples) => ({
  count: samples.length,
  groundZ: 20,
  source: "Stockholm 2023",
  lon: Float64Array.from(samples, (p) => p[0]),
  lat: Float64Array.from(samples, (p) => p[1]),
  z: Float32Array.from(samples, (p) => p[2]),
  classes: Uint8Array.from(samples, (p) => p[3] ?? 6),
});
test("survey grid is north-up, includes buffer, distinguishes empty cells from zero and follows reversed lines", () => {
  const unit = 1 / 111320;
  const bbox = [0, 0, 2 * unit, 2 * unit];
  const layout = surveyLayout({ bbox, cell: 1 });
  const samples = [
    [0.2, 1.8, 20],
    [0.4, 1.6, 30],
    [1.8, 0.2, 0],
    [2.5, 1.5, 22],
  ].map(([x, y, z]) => [x * unit, y * unit, z]);
  const cloud = cloudFrom(samples);
  const result = lidarHeights(layout, cloud, "median");
  assert.deepEqual(result.values, [25, null, null, 0]);
  assert.deepEqual(result.counts, [2, 0, 0, 1]);
  assert.equal(
    lidarHeights(surveyLayout({ bbox, cell: 1, buffer: 1 }), cloud, "p95").counts.reduce(
      (a, b) => a + b,
    ),
    4,
  );
  const line = [
    [2 * unit, 1.5 * unit],
    [0, 1.5 * unit],
  ];
  const strip = surveyLayout({ line, cell: 1, buffer: 0.5 });
  assert.deepEqual(lidarHeights(strip, cloud, "max").values, [null, 30]);
  assert.throws(() => surveyLayout({ bbox, cell: 0 }), /cell/);
  assert.throws(() => surveyLayout({ bbox: [-100, -50, 100, 50] }), /bbox/);
});

test("inline mesh uses the highest triangle and never requests LiDAR", async () => {
  const { bridge, tools } = testGateway(undefined, features);
  const bbox = [0, 0, 0.0001, 0.0001];
  const mesh = {
    name: "synthetic",
    vertices: [0, 12].flatMap((z) => [
      [0, 0, z],
      [0.0002, 0, z],
      [0, 0.0002, z],
    ]),
    indices: [0, 1, 2, 3, 4, 5],
    offsetM: 2,
  };
  const input = { source: "mesh", mesh, bbox, cell: 2 };
  const result = await bridge.get_survey(input);
  assert.equal(result.missingCells, 0);
  assert.ok(result.values.every((z) => z === 14));
  const map = await bridge.render_heightmap({ ...input, overlay: "parts" });
  assert.equal(map.legend.minM, 14);
  const profile = {
    source: "mesh",
    mesh,
    line: [
      [0, 0],
      [0.0001, 0.0001],
    ],
    cell: 2,
  };
  const response = JSON.parse(
    await tools.find((t) => t.name === "sample_profile").execute(profile),
  );
  assert.deepEqual(response, await bridge.sample_heights(profile));
  assert.equal(response.profile[0].distanceM, 1);
  assert.equal(response.profile[0].z, 14);
  await assert.rejects(
    bridge.get_survey({ ...input, mesh: { ...mesh, indices: [0, 1, 9] } }),
    /index/,
  );
});

test("area evaluation uses each building’s scene, reports missing buildings and never writes a proposal", async () => {
  const source = {
    ...features,
    features: [
      ...features.features,
      {
        ...features.features[0],
        geometry: rectangle(0.0011, 0, 0.002, 0.001),
        properties: { ...features.features[0].properties, id: "way/23", osm_id: 23 },
      },
    ],
  };
  const draft = { features: source, state: empty, nextId: 1 };
  const cloud = cloudFrom([
    [0.0005, 0.0005, 32],
    [0.0004, 0.0005, 32],
  ]);
  let loads = 0;
  const load = async () => {
    loads++;
    return cloud;
  };
  const input = { bbox: [0, 0, 0.002, 0.001], cell: 2, includeGrid: true };
  const baseline = await evaluateArea(input, draft, active, load);
  const operations = [
    {
      building: "way/12",
      revision: revision("way/12", source),
      operations: [
        { action: "set_tags", id: "way/12", tags: { height: "12", "roof:shape": "flat" } },
      ],
    },
  ];
  const trial = await evaluateArea({ ...input, operations }, draft, active, load);
  assert.equal(loads, 4);
  assert.equal(trial.buildings.length, 2);
  assert.ok(trial.buildings[1].unavailable);
  assert.equal(trial.buildings[0].medianErrorM, 0);
  assert.ok(baseline.buildings[0].medianErrorM > 0);
  assert.equal(trial.heatmap.sampledCells, 2);
  assert.ok(trial.heatmap.values.includes(0));
  assert.deepEqual(draft.state.edits, {});
  operations[0].revision = "stale";
  await assert.rejects(evaluateArea({ ...input, operations }, draft, active, load), /stale/);
  assert.equal(loads, 4);
});

test("fitting a split part ignores the other half, and its suggested tags reproduce the fit", async () => {
  const { fitTags } = await import("../../src/lib/gateway-fit.ts");
  const { state } = applyBatch(features, split);
  const model = applyEditsToBuilding(
    gatewayTarget(gatewayLookup(features, state), "way/12"),
    state.edits,
  );
  const part = "way/-1";
  const cloud = cloudFrom([
    [0.0002, 0.0005, 34],
    [0.0003, 0.0003, 34],
    [0.0009, 0.0005, 28],
  ]);
  const fit = await fitTags(
    model,
    cloud,
    { building: "way/12", part, shapes: ["flat"], height: [12, 15] },
    active,
  );
  const [best] = fit.candidates;
  assert.equal(best.sampledReturns, 2);
  assert.equal(best.tags.height, "14");
  const after = applyBatch(features, best.operations, state, 3).state;
  assert.equal(after.createdParts[part].properties.height, 14);
  assert.deepEqual(after.createdParts["way/-2"], state.createdParts["way/-2"]);
  assert.equal(state.createdParts[part].properties.height, 13);
});

test("residual colours saturate in opposite directions and agree at zero", async () => {
  const { residualColour } = await import("../../src/lib/survey-image.ts");
  assert.deepEqual(residualColour(0), [240, 240, 240]);
  assert.deepEqual(residualColour(-5), [60, 60, 240]);
  assert.deepEqual(residualColour(3), [240, 60, 60]);
});

test("merging three parts still unions them and keeps the former walls' nodes", () => {
  const { state } = applyBatch(features, [
    { action: "create_part", geometry: rectangle(0, 0, 0.0003, 0.001) },
    { action: "create_part", geometry: rectangle(0.0003, 0, 0.0006, 0.001) },
    { action: "create_part", geometry: rectangle(0.0006, 0, 0.001, 0.001) },
  ]);
  const ids = Object.keys(state.createdParts);
  const merged = applyBatch(
    features,
    [{ action: "merge_parts", ids, keep: ids[0] }],
    state,
    4,
  ).state;
  assert.deepEqual(Object.keys(merged.createdParts), [ids[0]]);
  // Four corners and the four ends of the two former walls, closed.
  assert.equal(merged.createdParts[ids[0]].geometry.coordinates[0].length, 9);
});

test("disconnected parts cannot be merged and a rejected merge leaves both in place", () => {
  const { state } = applyBatch(features, [
    { ...split[0], geometry: rectangle(0, 0, 0.0002, 0.001) },
    split[1],
  ]);
  const ids = Object.keys(state.createdParts);
  assert.throws(
    () => applyBatch(features, [{ action: "merge_parts", ids, keep: ids[1] }], state, 3),
    /connected/,
  );
  assert.deepEqual(Object.keys(state.createdParts), ids);
});

function surveyCloud(height) {
  const points = [];
  for (let i = -16; i < 105; i++)
    for (let j = -16; j < 66; j++) {
      const x = (i + 0.5) / 4,
        y = (j + 0.5) / 4;
      points.push([x / 111320, y / 111320, height(x, y)]);
    }
  const cloud = {
    count: points.length,
    lon: Float64Array.from(points, (p) => p[0]),
    lat: Float64Array.from(points, (p) => p[1]),
    z: Float32Array.from(points, (p) => 20 + p[2]),
    classes: Uint8Array.from(points, (p) => (p[2] ? 6 : 2)),
    groundZ: 20,
    source: "test",
  };
  return cloud;
}
function surveyed(height, source = features) {
  const cloud = surveyCloud(height);
  return testGateway(async () => cloud, source).bridge;
}
const small = testBuilding(
  nodes.map(([lon, lat]) => [lon * 0.2, lat * 0.11]),
  { height: "9" },
);
const parent = "way/12";
test("survey correction, parent ground and roof heights agree across the renderer and building tools", async () => {
  const { roofDifferences } = await import("../../src/lib/extrude.ts");
  const { fetchBuildingTerrain } = await import("../../src/lib/terrain.ts");
  const raw = surveyCloud((x, y) => (x > 0 && y > 0 && x < 22.3 && y < 12.3 ? 12 : 0));
  raw.surveys = Uint8Array.from(raw.z, (_, i) => i % 2);
  raw.z = raw.z.map((z, i) => z + (raw.surveys[i] === 0 ? 2 : -3));
  raw.groundZ = 37;
  const published = raw.z.slice();
  const building = "way/12";
  const source = testBuilding(
    nodes.map(([x, y]) => [x * 0.2, y * 0.11]),
    { height: "12", "roof:shape": "flat" },
  );
  const selection = selectFromOsm(source, building);
  const terrain = await fetchBuildingTerrain(
    selection.building,
    undefined,
    undefined,
    async (id) => ({ id, elevations: new Float32Array(512 * 512).fill(20) }),
  );
  const differences = roofDifferences(raw, selection, terrain);
  const { bridge } = testGateway(
    async () => raw,
    source,
    undefined,
    undefined,
    async () => terrain,
  );
  const query = { building, includeImage: false };
  const evaluation = await bridge.evaluate_model(query);
  assert.equal(evaluation.groundMethod, "mapterhorn");
  assert.deepEqual(evaluation.surveyBiases, [2, -3]);
  assert.equal(evaluation.groundZ, 20);
  assert.equal(evaluation.medianErrorM, 0);
  for (const survey of [0, 1]) {
    const i = raw.surveys.findIndex((s, i) => s === survey && raw.classes[i] === 6);
    assert.equal(differences[2 * i + 1], 1);
    assert.equal(differences[2 * i], 0);
  }
  const area = await bridge.evaluate_area({ bbox: [0, 0, 0.0002, 0.00011], includeImage: false });
  assert.equal(area.buildings[0].p90ErrorM, 0);
  const comparison = await bridge.compare_models({ building });
  assert.equal(comparison.recommendations[0].advice.height, "12");
  assert.deepEqual(Object.keys(comparison.recommendations[0]), ["id", "advice"]);
  assert.equal(comparison.current.p90ErrorM, 0);
  const fit = await bridge.fit_tags({ building, shapes: ["flat"], height: [9, 15] });
  assert.equal(fit.candidates[0].tags.height, "12");
  const page = await bridge.get_lidar({ building });
  assert.equal(page.groundZ, 37);
  assert.equal(page.sceneGroundZ, 20);
  assert.deepEqual(page.surveyBiases, [2, -3]);
  assert.deepEqual(raw.z, published);
});

test("moving an outer wall on a slope changes the scene clip and ground without comparing different samples", async () => {
  const { fetchBuildingTerrain } = await import("../../src/lib/terrain.ts");
  const { sceneSurveyKey, sceneCloud } = await import("../../src/lib/scene-ground.ts");
  const { roofDifferences } = await import("../../src/lib/extrude.ts");
  const selection = selectFromOsm(small, parent);
  const terrain = await fetchBuildingTerrain(
    selection.building,
    undefined,
    undefined,
    async (id) => ({ id, elevations: new Float32Array(512 * 512).fill(id.x < 4096 ? 16 : 20) }),
  );
  const raw = surveyCloud((x, y) => (x > 0 && y > 0 && x < 22 && y < 12 ? 12 : 0));
  raw.surveys = new Uint8Array(raw.count);
  const clips = [];
  const { bridge } = testGateway(
    async (building) => {
      clips.push(building);
      return raw;
    },
    small,
    undefined,
    undefined,
    async () => terrain,
  );
  const { revision, metric } = bridge.get_building({ building: parent });
  const west = metric.edges.find(({ start, end }) =>
    [start, end].every((node) => node.startsWith("0,")),
  );
  const comparison = await bridge.compare_models({
    building: parent,
    revision,
    operations: [
      { action: "update_outline", change: { kind: "move_wall", edge: west.id, offset: [-4, 0] } },
    ],
  });
  const [moved, original] = clips;
  assert.notEqual(sceneSurveyKey(moved), sceneSurveyKey(original));
  assert.equal(comparison.current.groundZ, 18);
  assert.ok(comparison.proposed.groundZ < comparison.current.groundZ);
  assert.equal(comparison.proposed.sampledReturns, comparison.current.sampledReturns);
  assert.deepEqual(comparison.improvementPercent.vsCurrent, { median: null, p90: null });
  const scene = sceneCloud(raw, moved, terrain);
  assert.equal(scene.groundZ, comparison.proposed.groundZ);
  const dots = roofDifferences(raw, { ...selection, building: moved, selected: moved }, terrain);
  const first = raw.classes.indexOf(6);
  assert.equal(dots[first * 2 + 1], 1);
  assert.ok(Math.abs(dots[first * 2] - comparison.proposed.perPart[0].medianBiasM) < 0.001);
});

test("equal sample counts on opposite sides of a coverage gap are not comparable", async () => {
  const cloud = cloudFrom([
    [0.00001, 0.00005, 30],
    [0.0001, 0.00005, 32],
    [0.00019, 0.00005, 34],
  ]);
  const { bridge } = testGateway(async () => cloud, small);
  const query = () => ({
    building: parent,
    revision: bridge.get_building({ building: parent }).revision,
  });
  bridge.apply_edits({
    ...query(),
    operations: [
      {
        action: "create_part",
        geometry: rectangle(0, 0, 0.00018, 0.00011),
        tags: { height: "14", "roof:shape": "flat" },
      },
    ],
  });
  const result = await bridge.compare_models({
    ...query(),
    operations: [
      { action: "replace_outline", id: "way/-1", geometry: rectangle(0.00002, 0, 0.0002, 0.00011) },
    ],
  });
  assert.equal(result.current.sampledReturns, 2);
  assert.equal(result.proposed.sampledReturns, 2);
  assert.ok(result.current.medianErrorM > 0);
  assert.deepEqual(result.improvementPercent.vsCurrent, { median: null, p90: null });
});

test("fit uncommitted parts by reference and compare three models without writing", async () => {
  const bridge = surveyed((x) => (x < 11 ? 12 : 14), small);
  const before = bridge.get_building({ building: parent });
  const query = {
    building: parent,
    revision: before.revision,
    operations: [
      { action: "create_part", geometry: rectangle(0, 0, 0.0001, 0.00011), ref: "west" },
      { action: "create_part", geometry: rectangle(0.0001, 0, 0.0002, 0.00011), ref: "east" },
    ],
  };
  const fit = await bridge.fit_tags({
    ...query,
    parts: ["$west", "$east"],
    shapes: ["flat"],
    height: [12, 14],
  });
  assert.deepEqual(
    fit.fits.map((f) => f.candidates[0].tags.height),
    ["12", "14"],
  );
  assert.equal(fit.operations.length, 4);
  // One staged target: the panel recommendation carries the staged geometry too.
  const west = await bridge.fit_tags({ ...query, part: "$west", shapes: ["flat"] });
  assert.equal(west.recommended.tags.height, "12");
  assert.deepEqual(west.recommended.operations.slice(0, 2), query.operations);
  assert.deepEqual(west.recommended.operations[2], {
    action: "set_tags",
    id: "$west",
    tags: west.recommended.tags,
  });
  const comparison = await bridge.compare_models({ ...query, operations: fit.operations });
  assert.equal(comparison.proposed.perPart.length, 2);
  assert.ok(comparison.proposed.perPart.every((p) => p.visibleReturns > 100));
  assert.equal(comparison.autosuggest.perPart.length, 2);
  assert.equal(comparison.current.perPart.length, 1);
  assert.equal(comparison.improvementPercent.vsCurrent.median, 100);
  assert.deepEqual(before, bridge.get_building({ building: parent }));
  await assert.rejects(bridge.fit_tags({ ...query, part: "$bad" }), /Unknown part/);
  bridge.apply_edits({ ...query, operations: fit.operations });
  await assert.rejects(bridge.compare_models(query), /Stale/);
});
test("a measured setback produces a replayable flat deck and gable, not a cut through the whole block", async () => {
  const bridge = surveyed((x, y) => (y < 2 ? 8 : 10 + 4 * (1 - Math.abs(y - 7.12) / 5.12)), small);
  const { revision } = bridge.get_building({ building: parent });
  const result = await bridge.fit_structure({ building: parent, revision });
  const proposal = result.candidates.find((c) => c.kind === "setback_gable");
  assert.ok(proposal, JSON.stringify(result.skipped));
  assert.equal(proposal.depthM, 2);
  assert.equal(proposal.deckHeightM, 8);
  assert.equal(proposal.footprint.coverage, 1);
  assert.equal(result.candidates.length, 3);
  assert.equal(result.candidates[0].kind, "setback_gable");
  bridge.apply_edits({ building: parent, revision, operations: proposal.operations });
  const { parts } = bridge.get_building({ building: parent });
  assert.deepEqual(
    parts.map((p) => p.tags["roof:shape"]).sort((a, b) => a.localeCompare(b)),
    ["flat", "gabled"],
  );
});
test("inspect chamfers, round and straight bays, and courtyard recesses on both sides of walls", async () => {
  const bridge = surveyed((x, y) => {
    if (x + y < 3 || (x > 9 && x < 13 && y > 10)) return 0;
    if (x >= 0 && x < 22.26 && y >= 0 && y < 12.25) return 12;
    if ((x - 8) ** 2 + y * y < 9 || (x > 15 && x < 19 && y > -2 && y < 0)) return 9;
    return 0;
  }, small);
  const { findings } = await bridge.analyze_outline({ building: parent });
  for (const type of [
    "possible_chamfer",
    "possible_rounded_staircase",
    "missing_projection",
    "courtyard_recess",
  ])
    assert.ok(
      findings.some((f) => f.type === type),
      JSON.stringify(findings),
    );
  const plain = surveyed(() => 10, small);
  const { candidates } = await plain.fit_structure({ building: parent });
  assert.equal(candidates.length, 2);
});
test("the 50-building limit applies to both area analysis and edits", () => {
  const { tools } = testGateway(undefined, features);
  for (const name of ["apply_edits", "evaluate_area"]) {
    const tool = tools.find((t) => t.name === name);
    assert.equal((tool.inputSchema.oneOf?.[1] ?? tool.inputSchema).properties.batches.maxItems, 50);
  }
  const batch = { building: parent, operations: split };
  assert.throws(() => planGatewayBatch(features, empty, 1, Array(51).fill(batch)), /1 to 50/);
  assert.throws(
    () =>
      planGatewayBatch(
        features,
        empty,
        1,
        Array(50).fill({ ...batch, revision: revision(parent) }),
      ),
    /one batch/,
  );
});

const blockBox = [0, 0, 0.0002, 0.00011];

function blockReader(height) {
  const cloud = surveyCloud(height);
  const load = async () => cloud;
  return testGateway(load, small, load).bridge;
}

test("block survey separates a pointed roof from a continuous ridge and a lone high return", async () => {
  const api = blockReader((x, y) => {
    if (x === 18.125 && y === 8.125) return 50;
    return Math.max(10, 17 - 2 * Math.hypot(x - 5, y - 5), 16 - 2 * Math.abs(x - 12));
  });
  const result = await api.detect_features({ bbox: blockBox });
  assert.equal(result.outlines[0].wallCount, 4);
  assert.equal(result.peaks.length, 1);
  const [lon, lat] = result.peaks[0].lonLat;
  assert.ok(Math.hypot(lon * 111320 - 5, lat * 111320 - 5) < 0.5);
  assert.ok(result.peaks[0].dropM > 2);
  assert.ok(result.missingCells > 0);
  assert.deepEqual(result.maps, {});
});

test("block review preserves named references and flags autosuggest wins without applying the split", async () => {
  const api = blockReader((x) => (x < 11 ? 12 : 14));
  const before = api.get_building({ building: parent });
  const operations = ["west", "east"].map((ref, i) => ({
    action: "create_part",
    geometry: rectangle(i * 0.0001, 0, (i + 1) * 0.0001, 0.00011),
    ref,
    tags: { height: "12", "roof:shape": "flat" },
  }));
  const batch = { building: parent, revision: before.revision, operations };
  const { reports } = await api.review_block({ bbox: blockBox, batches: [batch] });
  assert.equal(reports[0].area.coverage, 1);
  assert.deepEqual(
    reports[0].parts.map((p) => p.part),
    ["$west", "$east"],
  );
  assert.deepEqual(reports[0].parts[0].autosuggestWins, []);
  assert.ok(reports[0].parts[1].autosuggestWins.includes("median"));
  assert.deepEqual(api.get_building({ building: parent }), before);
  const draft = await api.review_block({ bbox: blockBox });
  assert.deepEqual(draft.reports[0].model, draft.reports[0].current);
  await assert.rejects(
    api.review_block({ bbox: blockBox, batches: [{ ...batch, revision: "stale" }] }),
    /stale/i,
  );
  await assert.rejects(api.review_block({ bbox: blockBox, batches: [batch, batch] }), /one batch/);
});

test("missing single-building data preserves pending IDs and the independent area score", async () => {
  const api = blockReader(() => 10);
  const bbox = blockBox;
  const page = api.get_area({ bbox });
  page.buildings[0].building.pendingGeometry = true;
  const reader = {
    ...api,
    get_area: () => page,
    analyze_outline: async () => {
      throw Error("LiDAR unavailable.");
    },
    compare_models: async () => {
      throw Error("No usable LiDAR grid.");
    },
  };
  const { outlines } = await detectFeatures(reader, { bbox });
  assert.deepEqual(outlines[0].pending, [parent]);
  assert.equal(outlines[0].unavailable, "LiDAR unavailable.");
  const { reports } = await reviewBlock(reader, { bbox });
  assert.ok(reports[0].area.samples > 0);
  assert.equal(reports[0].unavailable, "No usable LiDAR grid.");
  await assert.rejects(
    reviewBlock(
      {
        ...reader,
        compare_models: async () => {
          throw Error("Stale revision.");
        },
      },
      { bbox },
    ),
    /Stale revision/,
  );
});

test("a block scan cannot silently omit unloaded buildings, a second page or a concurrent edit", async () => {
  const api = blockReader(() => 10);
  const bbox = blockBox;
  await assert.rejects(detectFeatures(api, { bbox, buildings: ["way/999"] }), /not loaded/);
  const page = api.get_area({ bbox });
  await assert.rejects(
    detectFeatures({ ...api, get_area: () => ({ ...page, nextOffset: 50 }) }, { bbox }),
    /Split/,
  );
  let reads = 0;
  const changed = structuredClone(page);
  changed.buildings[0].revision = "new";
  await assert.rejects(
    detectFeatures({ ...api, get_area: () => (reads++ ? changed : page) }, { bbox }),
    /changed/,
  );
});

test("both harnesses expose the seven read-only tools and honour cancellation before loading", async () => {
  const unexpected = () => assert.fail("Cancelled analysis loaded survey data");
  const { bridge, tools } = testGateway(unexpected, small, unexpected);
  const building = parent;
  const before = bridge.get_building({ building });
  const requests = {
    detect_features: { bbox: blockBox },
    review_block: { bbox: blockBox },
    fit_tower: { building, center: [0.0001, 0.00005] },
    round_corner: { building, node: before.metric.nodes[0].id, width: 5, depth: 4 },
    courtyard_tower: {
      building,
      node: before.metric.nodes[0].id,
      center: [0.0001, 0.00005],
      diameter: 5,
      height: 12,
    },
    split_wings: { building },
    render_comparison: { building },
  };
  for (const [name, request] of Object.entries(requests)) {
    const tool = tools.find((entry) => entry.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(
      bridge.listTools().find((entry) => entry.name === name).inputSchema,
      tool.inputSchema,
    );
    await assert.rejects(tool.execute(request, { signal: AbortSignal.abort() }), {
      name: "AbortError",
    });
  }
  assert.deepEqual(bridge.get_building({ building }), before);
});

test("a review snapshots its proposal while waiting for the survey", async () => {
  const api = blockReader(() => 12);
  const { revision } = api.get_building({ building: parent });
  const batch = {
    building: parent,
    revision,
    operations: [{ action: "set_tags", id: parent, tags: { height: "12" } }],
  };
  const expected = await api.review_block({ bbox: blockBox, batches: [batch] });
  const pending = api.review_block({ bbox: blockBox, batches: [batch] });
  batch.operations[0].tags.height = "20";
  assert.deepEqual(await pending, expected);
  assert.equal(api.get_building({ building: parent }).revision, revision);
});

test("detection and both maps share one survey grid through WebMCP", async () => {
  const cloud = surveyCloud(() => 10);
  let reads = 0;
  const { tools } = testGateway(
    async () => cloud,
    small,
    async () => {
      reads++;
      return cloud;
    },
  );
  const result = JSON.parse(
    await tools.find((t) => t.name === "detect_features").execute({ bbox: blockBox, images: true }),
  );
  assert.deepEqual(Object.keys(result.maps), ["none", "parts"]);
  assert.equal(reads, 1);
});

test("joint review links isolated part scores to the IDs of a multi-building preview", async () => {
  const footprints = [rectangle(0, 0, 0.00009, 0.00011), rectangle(0.00011, 0, 0.0002, 0.00011)];
  const source = {
    type: "FeatureCollection",
    features: footprints.flatMap(
      (geometry, i) =>
        testBuilding(geometry.coordinates[0].slice(0, -1), { height: "9" }, i + 12).features,
    ),
  };
  const sample = surveyCloud(() => 10);
  const load = async () => sample;
  const { bridge } = testGateway(load, source, load);
  const batches = footprints.map((geometry, i) => {
    const building = "way/" + (12 + i);
    const { revision } = bridge.get_building({ building });
    return {
      building,
      revision,
      operations: [{ action: "create_part", geometry, ref: "roof", tags: { height: "10" } }],
    };
  });
  const { reports } = await bridge.review_block({ bbox: blockBox, batches });
  const { results } = bridge.apply_edits({ batches });
  assert.equal(reports.length, 2);
  assert.notEqual(reports[0].refs.roof, reports[1].refs.roof);
  reports.forEach(({ refs, parts }, i) => {
    assert.equal(parts[0].part, "$roof");
    assert.equal(parts[0].stagedId, refs.roof);
    assert.deepEqual(refs, results[i].refs);
  });
});

test("autosuggest cannot win by hiding difficult returns behind a taller tower", async () => {
  const api = blockReader((x) => (x > 12 ? 18 : 9));
  const { revision } = api.get_building({ building: parent });
  const operations = [
    {
      action: "create_part",
      ref: "base",
      geometry: rectangle(0, 0, 12 / 111320, blockBox[3]),
      tags: { height: "12", "roof:shape": "flat" },
    },
    {
      action: "create_part",
      ref: "turret",
      geometry: rectangle(9 / 111320, 2 / 111320, 20 / 111320, 10 / 111320),
      tags: { min_height: "8", height: "10", "roof:shape": "flat" },
    },
  ];
  const {
    reports: [report],
  } = await api.review_block({
    bbox: blockBox,
    batches: [{ building: parent, revision, operations }],
  });
  const base = report.parts.find((p) => p.part === "$base");
  assert.ok(base.visibleReturns > base.autosuggestVisibleReturns, JSON.stringify(report.parts));
  assert.ok(base.model.median > base.autosuggest.median);
  assert.equal(base.comparable, false);
  assert.deepEqual(base.autosuggestWins, []);
  assert.ok(report.flags.some((f) => f.kind === "visibility_changed" && f.part === "$base"));
});

test("changeset tools reach the editor and give up unsaved work only when told to", async () => {
  const calls = [];
  const record =
    (name) =>
    async (...args) => {
      calls.push([name, ...args]);
      return { id: "a", revision: 1 };
    };
  const changesets = Object.fromEntries(
    ["list", "save", "open", "close", "remove"].map((name) => [name, record(name)]),
  );
  const { bridge, tools } = testGateway(
    undefined,
    features,
    undefined,
    undefined,
    undefined,
    changesets,
  );
  await bridge.list_changesets();
  await bridge.save_changeset({ name: " Block 3 " });
  await bridge.save_changeset();
  await bridge.open_changeset({ id: "a" });
  await bridge.open_changeset({ id: "a", discard: true });
  await bridge.close_changeset({ discard: "yes" });
  await bridge.delete_changeset({ id: "a", revision: 2 });
  assert.deepEqual(calls, [
    ["list"],
    ["save", "Block 3"],
    ["save", undefined],
    ["open", "a", false],
    ["open", "a", true],
    ["close", false],
    ["remove", "a", 2],
  ]);
  await assert.rejects(bridge.save_changeset({ name: " " }), /Provide a name/);
  await assert.rejects(bridge.open_changeset({}), /changeset id/);
  await assert.rejects(bridge.delete_changeset({ id: "a" }), /revision/);
  assert.equal(calls.length, 7);

  const names = Object.keys(bridge).filter((name) => name.endsWith("_changeset"));
  assert.equal(names.length, 4);
  for (const name of [...names, "list_changesets"])
    assert.ok(
      tools.some((tool) => tool.name === name),
      name,
    );
  const save = tools.find(({ name }) => name === "save_changeset");
  assert.deepEqual(JSON.parse(await save.execute({ name: "x" })), { id: "a", revision: 1 });
});
