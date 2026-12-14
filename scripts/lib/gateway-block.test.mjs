import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { rectangle as wgs84Rectangle } from "./test-geometry.mjs";

register("./ts-hooks.mjs", import.meta.url);
const { detectFeatures, reviewBlock } = await import("../../src/lib/gateway-block.ts");
const { createReader } = await import("../../src/lib/gateway-reader.ts");
const { testBuilding } = await import("./gateway-fixture.mjs");

const lonLat = (x, y) => [x / 111320, y / 111320];
const rectangle = (x1, y1, x2, y2) => wgs84Rectangle(...lonLat(x1, y1), ...lonLat(x2, y2));
const parent = "way/12";
const bbox = [...lonLat(0, 0), ...lonLat(32, 20)];
const outline = rectangle(0, 0, 32, 20);
const features = testBuilding(outline.coordinates[0].slice(0, -1), {
  height: "7",
  "roof:shape": "flat",
});

function cloud(height) {
  const returns = [];
  for (let x = -4.875; x < 37; x += 0.25)
    for (let y = -4.875; y < 25; y += 0.25) {
      const z = height(x, y);
      if (z !== null) returns.push([...lonLat(x, y), z]);
    }
  return {
    count: returns.length,
    lon: Float64Array.from(returns, ([lon]) => lon),
    lat: Float64Array.from(returns, ([, lat]) => lat),
    z: Float32Array.from(returns, ([, , z]) => z + 20),
    classes: Uint8Array.from(returns, ([, , z]) => (z ? 6 : 2)),
    groundZ: 20,
    source: "block-test",
  };
}

function fixture(height) {
  const sample = height && cloud(height);
  const load = async () => sample;
  const draft = { features, state: { edits: {}, geometryEdits: {}, createdParts: {} }, nextId: 1 };
  return createReader(() => draft, new AbortController().signal, load, load);
}

function surface(x, y, { east = true } = {}) {
  if (x > 0 && x < 32 && y > 0 && y < 20) {
    if (x === 22.125 && y === 10.125) return 50;
    if (
      [5, ...(east ? [27] : [])].some((center) => Math.abs(center - x) <= 1.6) &&
      Math.abs(y - 15) <= 1.6
    )
      return 15;
    return Math.max(
      10,
      17 - 2 * Math.hypot(x - 4, y - 5),
      east ? 17 - 2 * Math.hypot(x - 28, y - 5) : 0,
      14 - 2 * Math.abs(x - 16),
    );
  }
  if (
    y < 0 &&
    y > -2 &&
    [4, 16, ...(east ? [28] : [])].some((center) => Math.abs(center - x) < 1.5)
  )
    return 8;
  return 0;
}

test("detects measured towers and projections at both ends of a façade", async () => {
  const gateway = fixture(surface);
  const result = await detectFeatures(gateway.blockReader(), { bbox });
  const roofs = result.features.filter((f) => f.evidence.source === "survey_grid");
  assert.deepEqual(roofs.map((f) => f.kind).sort(), [
    "flat_topped_tower",
    "flat_topped_tower",
    "pointed_tower",
    "pointed_tower",
  ]);
  assert.equal(result.peaks.length, 2);
  assert.ok(roofs.every((roof) => roof.dimensions.widthM > 1 && roof.dimensions.depthM > 1));
  assert.ok(roofs.every((roof) => roof.building === parent && roof.status === "unmatched"));
  const projections = result.features.filter((f) => f.kind === "projection");
  assert.equal(projections.length, 3);
  assert.ok(projections.every((f) => f.lonLat[1] < 0 && f.evidence.returns >= 5));
  for (const [left, right] of [roofs.slice(0, 2), roofs.slice(2), [projections[0], projections[2]]])
    assert.ok(
      result.patterns.some(
        (p) =>
          p.kind === "opposite_ends" &&
          p.features.includes(left.id) &&
          p.features.includes(right.id),
      ),
    );
  assert.ok(result.patterns.some((p) => p.kind === "repeated_facade"));
});

test("marks a mirrored location with sparse returns as a low-confidence inspection lead", async () => {
  const gateway = fixture((x, y) =>
    Math.hypot(x - 28, y - 5) < 1 ? null : surface(x, y, { east: false }),
  );
  const result = await detectFeatures(gateway.blockReader(), { bbox });
  const peak = result.features.find((f) => f.kind === "pointed_tower");
  assert.ok(peak);
  const location = result.possibleMissingCounterparts.find(
    (lead) => lead.feature === peak.id && Math.abs(lead.lonLat[0] * 111320 - 28) < 1,
  );
  assert.ok(location);
  assert.equal(location.confidence, "low");
  assert.equal(location.evidence, "no_sample");
});

test("review matches a preview tower with its staged part and preserves a renderable saved draft", async () => {
  const gateway = fixture(surface);
  const reader = gateway.blockReader();
  const before = reader.get_building({ building: parent });
  const batch = {
    building: parent,
    revision: before.revision,
    operations: [
      {
        action: "create_part",
        ref: "base",
        geometry: outline,
        tags: { height: "7", "roof:shape": "flat" },
      },
      {
        action: "create_part",
        ref: "tower",
        geometry: rectangle(3, 13, 7, 17),
        tags: { min_height: "7", height: "15", "roof:shape": "flat" },
      },
    ],
  };
  const draft = await reviewBlock(reader, { bbox });
  const preview = await reviewBlock(reader, { bbox, batches: [batch] });
  const [report] = preview.reports;
  const feature = report.features.find(
    (f) => f.kind === "flat_topped_tower" && f.lonLat[0] * 111320 < 10,
  );
  assert.ok(feature);
  assert.equal(feature.status, "matched");
  assert.deepEqual(feature.matchedParts, [report.refs.tower]);
  assert.ok(report.parts.some((p) => p.part === "$tower"));
  assert.ok(report.flags.some((f) => f.kind === "unmatched_feature" && f.feature !== feature.id));
  assert.ok(report.flags.some((f) => f.kind === "high_error"));
  assert.ok(report.flags.some((f) => f.kind === "autosuggest_wins"));
  assert.ok(draft.reports[0].features.every((f) => f.status === "unmatched"));
  assert.deepEqual(reader.get_building({ building: parent }), before);
});

test("missing evidence is visible and stale or out-of-scope requests abort", async () => {
  const gateway = fixture(null);
  const reader = gateway.blockReader();
  const detected = await detectFeatures(reader, { bbox });
  assert.equal(detected.cellCount, 0);
  assert.equal(detected.outlines[0].unavailable, "LiDAR unavailable.");
  const { reports } = await reviewBlock(reader, { bbox });
  assert.deepEqual(
    reports[0].flags
      .filter((f) => f.kind === "missing_evidence")
      .map((f) => f.scope)
      .sort(),
    ["area", "comparison", "outline", "survey"],
  );
  await assert.rejects(
    reviewBlock(reader, {
      bbox,
      batches: [{ building: parent, revision: "stale", operations: [] }],
    }),
    /stale/,
  );
  await assert.rejects(detectFeatures(reader, { bbox, buildings: ["way/99"] }), /not loaded/);
  const page = reader.get_area({ bbox });
  let calls = 0;
  await assert.rejects(
    detectFeatures(
      {
        ...reader,
        get_area() {
          if (++calls === 1) return page;
          return { ...page, buildings: [{ ...page.buildings[0], revision: "changed" }] };
        },
      },
      { bbox },
    ),
    /changed/,
  );
});

test("block review keeps courtyard peaks beyond the nearest outline as unassigned leads", async () => {
  const gateway = fixture((x, y) => Math.max(7, 17 - 2 * Math.hypot(x + 2.75, y - 10)));
  const { unassignedFeatures } = await reviewBlock(gateway.blockReader(), { bbox });
  assert.equal(unassignedFeatures.length, 1);
  assert.equal(unassignedFeatures[0].kind, "pointed_tower");
  assert.equal(unassignedFeatures[0].building, null);
});
