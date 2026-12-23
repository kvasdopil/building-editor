import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { testBuilding, testGateway } = await import("./gateway-fixture.mjs");
// The Wasm engine behind hipped roofs looks for a browser's globals.
globalThis.self ??= globalThis;
globalThis.window ??= globalThis;

const building = "way/12";
const ground = 20;
const scale = 111320 * Math.cos((59.33 * Math.PI) / 180);
const ll = ([x, y]) => [18.09 + x / scale, 59.33 + y / 111320];
const inside = ([x, y], ring) =>
  ring.reduce((hit, [a, b], i) => {
    const [c, d] = ring[(i + 1) % ring.length];
    return b > y !== d > y && x < ((c - a) * (y - b)) / (d - b) + a ? !hit : hit;
  }, false);

function cloud(ring, height) {
  const samples = [];
  for (let x = 0.4; x < 60; x += 0.8)
    for (let y = 0.4; y < 40; y += 0.8)
      if (inside([x, y], ring)) samples.push([...ll([x, y]), ground + height(x, y)]);
  const count = samples.length;
  return {
    lon: Float64Array.from(samples, ([lon]) => lon),
    lat: Float64Array.from(samples, ([, lat]) => lat),
    z: Float32Array.from(samples, ([, , z]) => z),
    classes: new Uint8Array(count).fill(6),
    colours: new Float32Array(count * 3),
    surveys: new Uint8Array(count),
    count,
    spacing: 0.8,
    source: "Stockholm 2023",
    groundZ: ground,
  };
}

const setup = (ring, height, tags = { height: "18" }) => {
  const api = testGateway(async () => cloud(ring, height), testBuilding(ring.map(ll), tags)).bridge;
  return { api, read: () => api.get_building({ building }) };
};
const gable = (across, width, eaves, rise) =>
  eaves + rise * (1 - Math.abs(across - width / 2) / (width / 2));

// A south wing 12 m deep and a west wing 10 m deep.
const wings = [
  [0, 0],
  [40, 0],
  [40, 12],
  [10, 12],
  [10, 36],
  [0, 36],
];
const inWest = (x, y) => x / 10 < y / 12;

test("wings with different ridges get a diagonal cut and a roof each", async () => {
  const { api, read } = setup(wings, (x, y) =>
    inWest(x, y) ? gable(x, 10, 12, 3) : gable(y, 12, 17, 5),
  );
  const before = read();
  const result = await api.split_wings({ building, revision: before.revision });
  assert.deepEqual(read(), before);
  const [best] = result.candidates;
  assert.equal(best.kind, "wings");
  assert.equal(best.cuts.length, 1);
  assert.deepEqual(
    new Set(Object.values(best.roofs).map((roof) => roof["roof:shape"])),
    new Set(["gabled"]),
  );
  assert.deepEqual(
    Object.values(best.roofs)
      .map(({ height }) => Number(height))
      .sort((a, b) => a - b),
    [15, 22],
  );
  assert.ok(best.medianErrorM < 0.3, String(best.medianErrorM));
  const whole = result.candidates.find(({ kind }) => kind === "whole");
  assert.ok(whole.p90ErrorM > best.p90ErrorM + 1, "one roof misses the lower wing");
  assert.deepEqual(result.operations, best.operations);
  api.apply_edits({ building, revision: result.revision, operations: result.operations });
  const after = read();
  assert.equal(after.parts.length, 2);
  assert.equal(after.building.tags.height, "22");
  await assert.rejects(api.split_wings({ building }), /Choose a part/);
});

test("a level roof over the whole L stays one building", async () => {
  const { api } = setup(wings, () => 18);
  const { candidates, operations } = await api.split_wings({ building });
  assert.equal(candidates[0].kind, "whole");
  assert.equal(candidates.length, 2);
  assert.ok(operations.every(({ action }) => action === "set_tags"));
  assert.equal(candidates[0].roofs[building]["roof:shape"], "flat");
});

test("a U-shaped building tries each corner and both together", async () => {
  const ring = [
    [0, 0],
    [50, 0],
    [50, 34],
    [40, 34],
    [40, 12],
    [10, 12],
    [10, 34],
    [0, 34],
  ];
  const { api, read } = setup(ring, (x, y) => {
    if (inWest(x, y)) return gable(x, 10, 12, 3);
    if (inWest(50 - x, y)) return gable(50 - x, 10, 9, 3);
    return gable(y, 12, 17, 5);
  });
  const result = await api.split_wings({ building });
  assert.equal(result.candidates.length, 4, JSON.stringify(result.skipped));
  assert.equal(result.candidates[0].cuts.length, 2);
  api.apply_edits({ building, revision: result.revision, operations: result.operations });
  assert.equal(read().parts.length, 3);
});

test("wings keep a base measured in the outline's levels", async () => {
  const { api, read } = setup(
    wings,
    (x, y) => (inWest(x, y) ? gable(x, 10, 12, 3) : gable(y, 12, 17, 5)),
    { height: "18", "building:levels": "6", "building:min_level": "1" },
  );
  const { candidates, operations, revision } = await api.split_wings({ building });
  assert.equal(candidates[0].kind, "wings");
  api.apply_edits({ building, revision, operations });
  assert.equal(read().building.tags.height, "22");
  assert.deepEqual(
    read().parts.map(({ tags }) => tags.min_height),
    ["3", "3"],
  );
});

// The wings with an 8 m high annex cut off the east end of the south wing.
const withAnnex = (tags) => {
  const { api, read } = setup(
    wings,
    (x, y) => {
      if (x > 34) return 8;
      return inWest(x, y) ? gable(x, 10, 12, 3) : gable(y, 12, 17, 5);
    },
    tags,
  );
  const { frame } = read().metric;
  const uv = (point) => {
    const [lon, lat] = ll(point);
    const [e, n] = [(lon - frame.lon0) * 111320 * frame.cosLat, (lat - frame.lat0) * 111320];
    const [c, s] = [Math.cos(frame.theta), Math.sin(frame.theta)];
    return [e * c + n * s, n * c - e * s];
  };
  api.split_building({
    building,
    revision: read().revision,
    path: [uv([34, 0]), uv([34, 12])],
  });
  const area = (part) => part.metric.nodes.length;
  const parts = read().parts;
  const main = parts.reduce((a, b) => (area(a) > area(b) ? a : b));
  const annex = parts.find(({ id }) => id !== main.id);
  const edit = (id, tags) =>
    api.apply_edits({
      building,
      revision: read().revision,
      operations: [{ action: "set_tags", id, tags }],
    });
  return { api, read, main, annex, edit };
};

test("an existing part can be divided, and its neighbours stay as they are", async () => {
  const { api, read, main, annex, edit } = withAnnex();
  edit(annex.id, { height: "8", "roof:shape": "flat" });
  const result = await api.split_wings({ building, part: main.id });
  assert.equal(result.candidates[0].kind, "wings", JSON.stringify(result.skipped));
  api.apply_edits({ building, revision: result.revision, operations: result.operations });
  const after = read().parts;
  assert.equal(after.length, 3);
  assert.equal(after.find(({ id }) => id === annex.id).tags.height, "8");
});

test("a neighbour relying on the outline's roof shape keeps it", async () => {
  const { api, read, main, annex, edit } = withAnnex();
  edit(annex.id, { height: "8", "roof:shape": "" });
  edit(building, { "roof:shape": "flat" });
  const result = await api.split_wings({ building, part: main.id });
  for (const { operations } of result.candidates)
    assert.ok(operations.some(({ id, tags }) => id === annex.id && tags["roof:shape"] === "flat"));
  api.apply_edits({ building, revision: result.revision, operations: result.operations });
  assert.equal(read().parts.find(({ id }) => id === annex.id).tags["roof:shape"], "flat");
});

for (const { name, outline, own, height } of [
  { name: "reading its height", outline: { height: "18" }, own: {}, height: "18" },
  {
    name: "measured in its levels",
    outline: { height: "18", "building:levels": "6" },
    own: { "building:levels": "3" },
    height: "9",
  },
])
  test(`a wing above the outline raises it, and a part ${name} stays as high`, async () => {
    const { api, read, main, annex, edit } = withAnnex(outline);
    edit(annex.id, { height: "", ...own });
    const result = await api.split_wings({ building, part: main.id });
    api.apply_edits({ building, revision: result.revision, operations: result.operations });
    assert.equal(read().building.tags.height, "22");
    assert.equal(read().parts.find(({ id }) => id === annex.id).tags.height, height);
  });

test("area that no part covers does not stop a cut and stays uncovered", async () => {
  const { api, read, main, annex } = withAnnex();
  api.remove_part({ building, revision: read().revision, id: annex.id });
  const result = await api.split_wings({ building, part: main.id });
  assert.deepEqual(result.skipped, []);
  assert.equal(result.candidates[0].kind, "wings");
  api.apply_edits({ building, revision: result.revision, operations: result.operations });
  assert.equal(read().parts.length, 2);
});

test("a squarer yard corner with no wing behind it does not hide a usable one", async () => {
  // From the street corner at 0, 0 the yard corner at 28, 28 is squarer than the one at 10, 13,
  // but the west wall ends 1 m beyond it.
  const ring = [
    [0, 0],
    [50, 0],
    [50, 28],
    [28, 28],
    [28, 40],
    [20, 40],
    [20, 13],
    [10, 13],
    [10, 29],
    [0, 29],
  ];
  const { api } = setup(ring, (x, y) => (inWest(x, y) ? gable(x, 10, 12, 3) : 18));
  const { candidates, skipped } = await api.split_wings({ building });
  const cuts = [...candidates, ...skipped].flatMap((item) => item.cuts);
  const at = ([lon, lat]) => [(lon - 18.09) * scale, (lat - 59.33) * 111320].map(Math.round);
  assert.ok(
    cuts.some(({ inner }) => String(at(inner)) === "10,13"),
    JSON.stringify(cuts.map(({ inner }) => at(inner))),
  );
});

test("the base left by a courtyard tower can be split into its wings", async () => {
  const roof = (x, y) => (inWest(x, y) ? gable(x, 10, 12, 3) : gable(y, 12, 17, 5));
  const { api, read } = setup(wings, (x, y) =>
    Math.hypot(x - 10, y - 12) < 2.5 ? 24 : roof(x, y),
  );
  const near = ([lon, lat]) => Math.hypot(lon - ll([10, 12])[0], lat - ll([10, 12])[1]) < 1e-6;
  const tower = await api.courtyard_tower({
    building,
    node: read().metric.nodes.find(({ lonLat }) => near(lonLat)).id,
    center: ll([10, 12]),
    diameter: 5,
    height: 24,
  });
  const { refs } = api.apply_edits({
    building,
    revision: tower.revision,
    operations: tower.operations,
  });
  const result = await api.split_wings({ building, part: refs.base });
  assert.equal(result.candidates[0].kind, "wings", JSON.stringify(result.skipped));
  api.apply_edits({ building, revision: result.revision, operations: result.operations });
  assert.equal(read().parts.length, 3);
  assert.equal(read().parts.find(({ id }) => id === refs.tower).tags.height, "24");
});

test("plain footprints and stale drafts are refused", async () => {
  const box = [
    [0, 0],
    [30, 0],
    [30, 12],
    [0, 12],
  ];
  const { api } = setup(box, () => 18);
  await assert.rejects(api.split_wings({ building }), /No yard corner/);
  await assert.rejects(api.split_wings({ building, revision: "old" }), /[Ss]tale/);
});
