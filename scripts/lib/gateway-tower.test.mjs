import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { testGateway } = await import("./gateway-fixture.mjs");
const { osmToBuildings } = await import("../../src/lib/osm/parse.ts");
const { coordinateKey, roundToOsmGrid } = await import("../../src/lib/osm/precision.ts");

const building = "way/10";
const ground = 31;
const origin = [18.09, 59.33];
const lonScale = 111320 * Math.cos((origin[1] * Math.PI) / 180);
const ll = (x, y) => [origin[0] + x / lonScale, origin[1] + y / 111320];
const fromLL = ([lon, lat]) => [(lon - origin[0]) * lonScale, (lat - origin[1]) * 111320];
const footprint = [
  [0, 0],
  [32, 0],
  [32, 24],
  [0, 24],
].map(([x, y]) => roundToOsmGrid(ll(x, y)));
const bounds = [1, 2, 3, 4, 1];

function features(base = false, roof = "flat") {
  return osmToBuildings({
    elements: [
      ...footprint.map(([lon, lat], index) => ({
        type: "node",
        id: index + 1,
        version: 1,
        lon,
        lat,
      })),
      {
        type: "way",
        id: 10,
        version: 1,
        nodes: bounds,
        tags: {
          building: "yes",
          height: "14",
          "roof:shape": roof,
          "roof:height": roof === "flat" ? "0" : "3",
        },
      },
      ...(base
        ? [
            {
              type: "way",
              id: 11,
              version: 1,
              nodes: bounds,
              tags: { "building:part": "yes", height: "14" },
            },
          ]
        : []),
    ],
  });
}

function surveyedCloud(elevated = true) {
  const lon = [];
  const lat = [];
  const z = [];
  for (let x = 0.25; x < 32; x += 0.25) {
    for (let y = 0.25; y < 24; y += 0.25) {
      const [a, b] = [x - 16.25, y - 11.75];
      const r2 =
        ((a * Math.cos(0.35) + b * Math.sin(0.35)) / 3.35) ** 2 +
        ((-a * Math.sin(0.35) + b * Math.cos(0.35)) / 2.05) ** 2;
      const [e, n] = ll(x, y);
      lon.push(e);
      lat.push(n);
      z.push(ground + (elevated && r2 < 1 ? 18 + 4 * Math.sqrt(1 - r2) : 14));
    }
  }
  return {
    lon: Float64Array.from(lon),
    lat: Float64Array.from(lat),
    z: Float32Array.from(z),
    classes: new Uint8Array(z.length).fill(6),
    colours: new Float32Array(z.length * 3),
    count: z.length,
    surveys: new Uint8Array(z.length),
    spacing: 0.25,
    source: "Stockholm 2023",
    groundZ: ground,
  };
}

const read = (bridge) => bridge.get_building({ building });
const localRing = (bridge) => read(bridge).metric.nodes.map(({ lonLat }) => lonLat);
const l1 = (tower) => [...tower.geometry.coordinates[0]].map(coordinateKey);

function includesArc(points, arc) {
  const keys = points.map(coordinateKey);
  const target = arc.map(coordinateKey);
  return keys.some((_, start) =>
    target.every((key, index) => keys[(start + index) % keys.length] === key),
  );
}

test("fits a measured oval and dome, validates the same base/tower batch used to compare and apply", async () => {
  const bridge = testGateway(async () => surveyedCloud(), features()).bridge;
  const before = read(bridge);
  const fit = await bridge.fit_tower({ building, revision: before.revision, center: ll(16, 12) });
  assert.equal(fit.candidates[0]?.shape, "oval", JSON.stringify(fit.skipped));
  assert.deepEqual(
    new Set(fit.candidates.map(({ shape }) => shape)),
    new Set(["square", "circle", "oval", "diamond"]),
  );
  const [best] = fit.candidates;
  assert.ok(Math.abs(best.widthM - 6.7) < 0.6);
  assert.ok(Math.abs(best.depthM - 4.1) < 0.6);
  assert.equal(best.roof.shape, "dome");
  assert.ok(Math.abs(best.roof.height - 22) < 0.5);
  assert.equal(best.tags.min_height, "14");
  assert.ok(best.score > 0.9);
  assert.equal(best.base.source, "supporting draft roof");
  assert.ok(best.roof.lidarReturns > 50);
  assert.deepEqual(read(bridge), before);
  const proposal = { building, revision: fit.revision, operations: best.operations };
  const comparison = await bridge.compare_models(proposal);
  assert.equal(comparison.proposed.partCount, 2);
  assert.deepEqual(read(bridge), before);
  const { refs } = bridge.apply_edits(proposal);
  assert.deepEqual(refs, { base: "way/-1", tower: "way/-2" });
  assert.equal(read(bridge).parts.find(({ id }) => id === refs.base).tags.height, "14");
  assert.equal(read(bridge).parts.find(({ id }) => id === refs.tower).tags["roof:shape"], "dome");
  await assert.rejects(bridge.fit_tower({ ...proposal, center: ll(16, 12) }), /[Ss]tale/);
});

test("retains staged local part identity and rejects a uniform roof", async () => {
  const center = ll(16, 12);
  const bridge = testGateway(async () => surveyedCloud(), features(true, "gabled")).bridge;
  const before = read(bridge);
  const geometry = {
    type: "Polygon",
    coordinates: [
      [
        [13, 10],
        [19, 10],
        [19, 14],
        [13, 14],
        [13, 10],
      ].map(([x, y]) => ll(x, y)),
    ],
  };
  const first = {
    action: "create_part",
    ref: "chosen",
    geometry,
    tags: { height: "21", min_height: "14" },
  };
  const fit = await bridge.fit_tower({
    building,
    revision: before.revision,
    center,
    part: "$chosen",
    operations: [first],
    shapes: ["oval"],
  });
  assert.deepEqual(fit.operations[0], first);
  assert.equal(fit.operations[1].action, "reshape_part");
  assert.equal(fit.operations[1].id, "$chosen");
  assert.deepEqual(read(bridge), before);
  const { refs } = bridge.apply_edits({
    building,
    revision: fit.revision,
    operations: fit.operations,
  });
  assert.equal(refs.chosen, "way/-1");
  assert.equal(read(bridge).building.tags["roof:shape"], "");
  assert.equal(read(bridge).parts.find(({ id }) => id === "way/11").tags["roof:shape"], "gabled");
  assert.equal(read(bridge).parts.find(({ id }) => id === refs.chosen).tags.min_height, "14");
  const uniform = testGateway(async () => surveyedCloud(false), features()).bridge;
  await assert.rejects(uniform.fit_tower({ building, center }), /distinct elevated roof/);
});

test("rounds the same seven façade points on parent, lower part and existing oval tower", async () => {
  const bridge = testGateway(
    async () => assert.fail("A corner plan should not need LiDAR"),
    features(true, "gabled"),
  ).bridge;
  const node = coordinateKey(footprint[0]);
  const first = bridge.apply_edits({
    building,
    revision: read(bridge).revision,
    operations: [
      {
        action: "create_part",
        ref: "tower",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0.2, 0.2],
              [4, 0.2],
              [4, 4],
              [0.2, 4],
              [0.2, 0.2],
            ].map(([x, y]) => ll(x, y)),
          ],
        },
        tags: { height: "23", min_height: "15", "roof:shape": "dome", "roof:height": "3" },
      },
    ],
  });
  const tower = first.refs.tower;
  const before = read(bridge);
  const input = { building, revision: before.revision, node, width: 6.2, depth: 4.4, tower };
  const rounded = await bridge.round_corner(input);
  assert.equal(rounded.tower, tower);
  assert.equal(rounded.arc.length, 7);
  assert.ok(includesArc(rounded.geometry.coordinates[0].slice(0, -1), rounded.arc));
  const moved = rounded.operations.find(({ change }) => change?.kind === "move_node");
  assert.equal(moved.change.node, node);
  assert.equal(
    rounded.operations.filter(({ change }) => change?.kind === "insert_corner").length,
    6,
  );
  assert.deepEqual(read(bridge), before);
  const [a, , , middle, , , b] = rounded.arc.map(fromLL);
  assert.ok(Math.abs(a[0]) < 0.015 && Math.abs(b[1]) < 0.015);
  assert.ok(middle[0] > 0.8 && Math.abs(middle[0] - middle[1]) < 0.015);
  bridge.apply_edits({ building, revision: rounded.revision, operations: rounded.operations });
  const after = read(bridge);
  assert.ok(includesArc(localRing(bridge), rounded.arc));
  const base = after.parts.find(({ id }) => id === "way/11");
  assert.ok(
    includesArc(
      base.metric.nodes.map(({ lonLat }) => lonLat),
      rounded.arc,
    ),
  );
  const revised = after.parts.find(({ id }) => id === tower);
  assert.ok(
    rounded.arc.every((p) =>
      revised.metric.nodes.some(({ lonLat }) => coordinateKey(lonLat) === coordinateKey(p)),
    ),
  );
  assert.deepEqual(revised.tags, before.parts.find(({ id }) => id === tower).tags);
  assert.equal(after.building.tags["roof:shape"], "gabled");
  assert.ok(!localRing(bridge).some((p) => coordinateKey(p) === node));
  await assert.rejects(
    async () => bridge.round_corner({ ...input, revision: after.revision }),
    /corner/,
  );
});

test("round_corner can add a tower over a roof-owning base or round the outline only", async () => {
  const bridge = testGateway(
    async () => assert.fail("A corner plan should not need LiDAR"),
    features(false, "gabled"),
  ).bridge;
  const before = read(bridge);
  const input = {
    building,
    revision: before.revision,
    node: coordinateKey(footprint[0]),
    width: 6.2,
    depth: 4.4,
  };
  const parentOnly = await bridge.round_corner(input);
  assert.equal(parentOnly.operations.length, 7);
  assert.equal(parentOnly.tower, undefined);
  const proposal = await bridge.round_corner({
    ...input,
    height: 23,
    minHeight: 14,
    roofShape: "dome",
    roofHeight: 3,
  });
  const { refs } = bridge.apply_edits({
    building,
    revision: proposal.revision,
    operations: proposal.operations,
  });
  const parts = read(bridge).parts;
  const base = parts.find(({ id }) => id === refs.base);
  assert.equal(base.tags["roof:shape"], "gabled");
  assert.equal(base.tags["roof:height"], "3");
  assert.equal(parts.find(({ id }) => id === refs.tower).tags["roof:shape"], "dome");
  assert.ok(
    includesArc(
      base.metric.nodes.map(({ lonLat }) => lonLat),
      proposal.arc,
    ),
  );
  assert.ok(l1(proposal).length > proposal.arc.length);
  const other = testGateway(async () => null, features()).bridge;
  await assert.rejects(
    async () =>
      other.round_corner({ ...input, revision: read(other).revision, width: 60, depth: 60 }),
    /reaches an adjacent/,
  );
});

test("a new corner tower over an existing part transfers the inherited gable to that part", async () => {
  const bridge = testGateway(async () => null, features(true, "gabled")).bridge;
  const revision = read(bridge).revision;
  const input = {
    building,
    revision,
    node: coordinateKey(footprint[0]),
    width: 6.2,
    depth: 4.4,
    height: 23,
    minHeight: 14,
  };
  await assert.rejects(bridge.round_corner({ ...input, roofHeight: 3 }), /roofHeight/);
  await assert.rejects(bridge.round_corner({ ...input, roofShape: "dome" }), /above zero/);
  const { operations } = await bridge.round_corner({ ...input, roofShape: "dome", roofHeight: 3 });
  const { refs } = bridge.apply_edits({ building, revision, operations });
  const result = read(bridge);
  assert.equal(result.building.tags["roof:shape"], "");
  assert.equal(result.parts.find((p) => p.id === "way/11").tags["roof:shape"], "gabled");
  assert.equal(result.parts.find((p) => p.id === refs.tower).tags["roof:shape"], "dome");
});

test("untagged drawn towers cannot take a flat rise, and clipped shared roofs keep their frame", async () => {
  const corner = { building, node: coordinateKey(footprint[0]), width: 6.2, depth: 4.4 };
  const geometry = {
    type: "Polygon",
    coordinates: [
      [
        [10, 2],
        [28, 2],
        [28, 22],
        [10, 22],
        [10, 2],
      ].map(([x, y]) => ll(x, y)),
    ],
  };
  const operations = [{ action: "create_part", geometry, ref: "piece", tags: { height: "14" } }];
  const flat = testGateway(async () => null, features(true, "")).bridge;
  const gable = testGateway(async () => null, features(true, "gabled")).bridge;
  const query = (api) => ({ ...corner, operations, revision: read(api).revision });
  await assert.rejects(
    flat.round_corner({ ...query(flat), tower: "$piece", roofHeight: 2 }),
    /roofHeight/,
  );
  await assert.rejects(
    gable.round_corner({ ...query(gable), height: 22, minHeight: 14 }),
    /shared roof frame/,
  );
});
