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
test("refuse to remove or reshape one footprint of a compound edit, as Revert does", () => {
  const { state } = plan(split);
  const guard = (id) => geometryRevertReason(null, state, id);
  assert.throws(() => plan([{ action: "remove_part", id: "way/-2" }], state, guard), /Undo/);
  assert.throws(
    () =>
      plan(
        [{ action: "replace_outline", id: "way/-1", geometry: rectangle(0, 0, 0.0005, 0.0008) }],
        state,
        guard,
      ),
    /Undo/,
  );
});

const { gatewayLookup, gatewayRevision, gatewayTarget, planGatewayBatch } =
  await import("../../src/lib/gateway-edits.ts");
const { describeMetricOutline } = await import("../../src/lib/gateway-geometry.ts");
const { lonLatToGrid, gridToLonLat } = await import("../../src/lib/surface-grid.ts");
const { evaluateGatewayModel } = await import("../../src/lib/gateway-evaluation.ts");

function revision(id, source = features) {
  return gatewayRevision(gatewayTarget(gatewayLookup(source, empty), id));
}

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

test("inserting an offset corner shares the new coordinate between both sides of a wall", () => {
  const source = osmToBuildings({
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
  const good = await evaluateGatewayModel(group, group, cloud, false);
  const bad = await evaluateGatewayModel(group, flat, cloud, false);
  assert.ok(good.p90ErrorM < 0.001, JSON.stringify(good));
  assert.ok(bad.p90ErrorM > 3, JSON.stringify(bad));
  assert.ok(bad.unexplainedRegions.length > 0);
  assert.equal(good.footprint.coverage, 1);
  assert.equal(good.sampledReturns, samples.length);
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
    /min_height must be below height/,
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
  const source = osmToBuildings({
    elements: [
      ...outline.map(([lon, lat], index) => ({
        type: "node",
        id: index + 1,
        version: 1,
        lon,
        lat,
      })),
      { type: "way", id: 12, version: 1, tags: { building: "yes" }, nodes: [1, 2, 3, 4, 1] },
    ],
  });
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
