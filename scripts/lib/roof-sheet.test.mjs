import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import { heightAt, roofSheetProblems } from "./roof-sheet.mjs";

// The CGAL/Wasm skeleton is built for the browser and refuses to load without
// these; the renderer supplies them natively. Set before importing the module.
globalThis.self = globalThis;
globalThis.window = globalThis;

register("./ts-hooks.mjs", import.meta.url);
const { roofSurface, initializeHippedRoofGeometry, parseRoofDirection } =
  await import("../../src/lib/roofs.ts");
const engineReady = await initializeHippedRoofGeometry();

// Stockholm buildings whose roofs Mapgen printed flat because their surface
// did not close into a solid. Full, unclipped footprints from the OSM API.
const { ways } = JSON.parse(
  readFileSync(new URL("./fixtures/roof-sheet-ways.json", import.meta.url), "utf8"),
);

/** Metres east and south of the footprint's mean, the roof builder's plan frame. */
function footprintOf(way, scale) {
  const nodes = way.nodes.slice(0, -1);
  const lon = nodes.reduce((sum, [x]) => sum + x, 0) / nodes.length;
  const lat = nodes.reduce((sum, [, y]) => sum + y, 0) / nodes.length;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  return nodes.map(([x, y]) => [(x - lon) * 111320 * cosLat * scale, (lat - y) * 111320 * scale]);
}

function roofOf(way, scale, shape = way.tags["roof:shape"]) {
  const { tags } = way;
  // The gambrels state roof:levels only; a level of roof is about 3 m.
  const roofHeight = Number(tags["roof:height"] ?? 3 * Number(tags["roof:levels"] ?? 1));
  const outer = footprintOf(way, scale);
  const footprint = { outer, holes: [] };
  const surface = roofSurface(
    {
      shape,
      orientation: tags["roof:orientation"] === "across" ? "across" : "along",
      direction: parseRoofDirection(tags["roof:direction"]),
      directionFromCompass: false,
      eaves: 0,
      top: roofHeight * scale,
    },
    [footprint],
    [footprint],
  );
  assert.ok(surface, `${way.id} builds a roof`);
  return { surface, outer };
}

const describeProblems = (problems, scale) =>
  problems
    .map(
      ({ check, at, detail }) =>
        `${check} at ${at.map((value) => (value / scale).toFixed(2)).join(", ")} m${detail ? ` (${detail})` : ""}`,
    )
    .join("; ");

test("the skeleton engine loads", () => {
  assert.equal(engineReady, true);
});

// Mapgen builds these roofs in millimetres at 1:6000 and welds corners within
// 0.0001 mm. In metres the same weld is 0.6 mm on the ground.
const FRAMES = [
  { name: "Mapgen's 1:6000 millimetres", scale: 1000 / 6000, weld: 1e-4 },
  { name: "metres", scale: 1, weld: 6e-4 },
];

for (const way of ways) {
  // A hipped outline also carries the mansard's break through the same sheet.
  const shapes =
    way.tags["roof:shape"] === "hipped" ? ["hipped", "mansard"] : [way.tags["roof:shape"]];
  for (const shape of shapes) {
    for (const { name, scale, weld } of FRAMES) {
      test(`${way.id} (${shape}) is one sealed sheet in ${name}`, () => {
        const { surface, outer } = roofOf(way, scale, shape);
        const problems = roofSheetProblems(surface, [outer], { weld });
        assert.equal(problems.length, 0, describeProblems(problems, scale));
      });
    }
  }
}

const SKELETON_SHAPES = ["hipped", "mansard", "gabled", "gambrel"];
const planFor = (shape) => ({
  shape,
  orientation: "along",
  directionFromCompass: false,
  eaves: 10,
  top: 15,
});

// Outlines that exercise the sheet's hole path and a gable wing whose sides
// close in on each other past its end wall.
const SYNTHETIC = {
  "a courtyard block": {
    outer: [
      [0, 0],
      [40, 0],
      [40, 30],
      [0, 30],
    ],
    holes: [
      [
        [12, 10],
        [12, 20],
        [28, 20],
        [28, 10],
      ],
    ],
  },
  "an L with a tapering wing": {
    // The wing's sides meet 20 m past its end wall, inside the push distance,
    // so the pushed wing ends in that one point.
    outer: [
      [0, 0],
      [30, 0],
      [30, 10],
      [13, 11],
      [9, 30],
      [4, 30],
      [0, 11],
    ],
    holes: [],
  },
};

for (const [name, footprint] of Object.entries(SYNTHETIC)) {
  for (const shape of SKELETON_SHAPES) {
    test(`${name} (${shape}) is one sealed sheet`, () => {
      const surface = roofSurface(planFor(shape), [footprint], [footprint]);
      assert.ok(surface?.indices, `${shape} builds on the skeleton`);
      const problems = roofSheetProblems(surface, [footprint.outer, ...footprint.holes], {
        weld: 6e-4,
      });
      assert.equal(problems.length, 0, describeProblems(problems, 1));
    });
  }
}

test("a gable lifts hip ends only: it never dips below the hipped roof or leaves a gap", () => {
  // An L whose wing ends are not square to its sides. Pushing a capped end out
  // along its own normal used to turn those sides, tilting their slopes and
  // pulling them inside the outline.
  const footprint = {
    outer: [
      [0, 0],
      [22, 3],
      [20, 12],
      [11, 10],
      [8, 30],
      [-2, 29],
    ],
    holes: [],
  };
  const plan = (shape) => ({
    shape,
    orientation: "along",
    directionFromCompass: false,
    eaves: 10,
    top: 15,
  });
  const gabled = roofSurface(plan("gabled"), [footprint], [footprint]);
  const hipped = roofSurface(plan("hipped"), [footprint], [footprint]);
  for (const point of [
    [5, 5],
    [18, 5],
    [20, 8],
    [10, 15],
    [3, 25],
    [6, 28],
  ]) {
    const hip = heightAt(hipped, point);
    const gable = heightAt(gabled, point);
    assert.notEqual(gable, null, `the gable covers ${point.join(", ")}`);
    assert.ok(gable >= hip - 1e-6, `gable ${gable} under hip ${hip} at ${point.join(", ")}`);
  }
});
