import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { testBuilding, testGateway } = await import("./gateway-fixture.mjs");
const { coordinateKey } = await import("../../src/lib/osm/precision.ts");

const building = "way/12";
const scale = 111320 * Math.cos((59.33 * Math.PI) / 180);
const ll = ([x, y]) => [18.09 + x / scale, 59.33 + y / 111320];
const xy = ([lon, lat]) => [(lon - 18.09) * scale, (lat - 59.33) * 111320];
// Wings along the south and west streets, with the yard corner at 12, 12.
const wings = [
  [0, 0],
  [30, 0],
  [30, 12],
  [12, 12],
  [12, 30],
  [0, 30],
];
const mirrored = wings.map(([x, y]) => [-x, y]);
const area = (ring) =>
  Math.abs(
    ring.map(xy).reduce((sum, [x, y], i, all) => {
      const [a, b] = all[(i + 1) % all.length];
      return sum + x * b - a * y;
    }, 0) / 2,
  );
const ringOf = (item) => item.metric.nodes.map(({ lonLat }) => lonLat);
const setup = (ring = wings, tags = { height: "20" }) => {
  const api = testGateway(
    async () => assert.fail("A tower plan should not need LiDAR"),
    testBuilding(ring.map(ll), tags),
  ).bridge;
  const read = () => api.get_building({ building });
  const node = (at) =>
    read().metric.nodes.find(({ lonLat }) => {
      const [x, y] = xy(lonLat);
      return Math.hypot(x - at[0], y - at[1]) < 0.05;
    }).id;
  return { api, read, node };
};

for (const [name, ring, side] of [
  ["counter-clockwise", wings, 1],
  ["clockwise", wings.toReversed(), 1],
  ["mirrored", mirrored, -1],
])
  test(`a courtyard tower curves the yard wall and divides the building: ${name}`, async () => {
    const { api, read, node } = setup(ring);
    const before = read();
    const middle = [12.6 * side, 12.4];
    const plan = await api.courtyard_tower({
      building,
      revision: before.revision,
      node: node([12 * side, 12]),
      center: ll(middle),
      diameter: 6,
      height: 25,
    });
    assert.deepEqual(read(), before);
    const { refs } = api.apply_edits({
      building,
      revision: plan.revision,
      operations: plan.operations,
    });
    const after = read();
    assert.equal(after.parts.length, 2);
    const [base, tower] = [refs.base, refs.tower].map((ref) =>
      after.parts.find(({ id }) => id === ref),
    );
    for (const point of ringOf(tower)) {
      const [x, y] = xy(point);
      assert.ok(Math.abs(Math.hypot(x - middle[0], y - middle[1]) - 3) < 0.03);
    }
    assert.ok(area(ringOf(tower)) > 26 && area(ringOf(tower)) < 28.3);
    const total = area(ringOf(after));
    assert.ok(total > area(ringOf(before)) + 5, "the tower stands out into the yard");
    assert.ok(Math.abs(area(ringOf(base)) + area(ringOf(tower)) - total) < 0.1);
    const outline = new Set(ringOf(after).map(coordinateKey));
    assert.equal(plan.arc.length, 7);
    assert.ok(plan.arc.every((point) => outline.has(coordinateKey(point))));
    assert.equal(tower.tags.height, "25");
    assert.equal(tower.tags["roof:shape"], "flat");
    assert.equal(tower.tags.min_height, undefined);
    assert.equal(base.tags.height, "20");
  });

test("the base keeps the roof the outline had, and the tower takes its own", async () => {
  const roof = {
    height: "20",
    "roof:shape": "gabled",
    "roof:height": "4",
    "roof:orientation": "across",
  };
  const { api, read, node } = setup(wings, roof);
  const { operations, revision } = await api.courtyard_tower({
    building,
    node: node([12, 12]),
    center: ll([12, 12]),
    diameter: 5,
    height: 26,
    roofShape: "pyramidal",
    roofHeight: 3,
  });
  const { refs } = api.apply_edits({ building, revision, operations });
  const tagsOf = (ref) => read().parts.find(({ id }) => id === refs[ref]).tags;
  assert.equal(tagsOf("base")["roof:shape"], "gabled");
  assert.equal(tagsOf("base")["roof:height"], "4");
  assert.equal(tagsOf("tower")["roof:shape"], "pyramidal");
  assert.equal(tagsOf("tower")["roof:height"], "3");
  assert.equal(tagsOf("base")["roof:orientation"], "across");
  assert.equal(tagsOf("tower")["roof:orientation"], undefined);
});

test("the tower stands on the ground and the outline rises to it", async () => {
  const plan = async (tags) => {
    const { api, read, node } = setup(wings, tags);
    const { operations, revision } = await api.courtyard_tower({
      building,
      node: node([12, 12]),
      center: ll([12, 12]),
      diameter: 5,
      height: 26,
    });
    const { refs } = api.apply_edits({ building, revision, operations });
    const { building: outline, parts } = read();
    const tagsOf = (ref) => parts.find(({ id }) => id === refs[ref]).tags;
    return { outline: outline.tags, base: tagsOf("base"), tower: tagsOf("tower") };
  };
  const raised = await plan({ height: "20", min_height: "4" });
  assert.equal(raised.tower.min_height, "0");
  assert.equal(raised.outline.height, "26");
  assert.equal(raised.base.height, "20");
  // The base has no height of its own to keep when the outline gives only floors.
  const floors = await plan({ "building:levels": "5" });
  assert.equal(floors.outline.height, "26");
  assert.equal(floors.base.height, "20");
  const lifted = await plan({ "building:levels": "5", "building:min_level": "1" });
  assert.equal(lifted.base.min_height, "4");
  assert.equal(lifted.tower.min_height, "0");
  assert.equal((await plan({ height: "30" })).outline.height, "30");
  assert.equal((await plan({})).outline.height, undefined);
});

test("courtyard_tower explains corners and circles it cannot use", async () => {
  const { api, read, node } = setup();
  const good = {
    building,
    revision: read().revision,
    node: node([12, 12]),
    center: ll([12, 12]),
    diameter: 6,
    height: 25,
  };
  const refuses = (change, reason) =>
    assert.rejects(async () => api.courtyard_tower({ ...good, ...change }), reason);
  await refuses({ node: node([0, 0]) }, /round_corner/);
  await refuses({ center: ll([17, 17]) }, /cover the corner/);
  await refuses({ diameter: Number.NaN }, /diameter/);
  await refuses({ center: ll([20, 12]), diameter: 24 }, /adjacent corner/);
  await refuses({ roofShape: "pyramidal" }, /roofHeight above zero/);
  await refuses({ revision: "old" }, /[Ss]tale/);
  const { operations } = await api.courtyard_tower(good);
  api.apply_edits({ building, revision: good.revision, operations });
  await refuses({ revision: undefined }, /before dividing/);
});
