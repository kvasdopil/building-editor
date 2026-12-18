import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { roofSheetProblems, heightAt } from "./roof-sheet.mjs";

// The CGAL/Wasm skeleton is built for the browser and refuses to load without
// these; the renderer supplies them natively. Set before importing the module.
globalThis.self = globalThis;
globalThis.window = globalThis;

register("./ts-hooks.mjs", import.meta.url);
const { roofSurface, initializeHippedRoofGeometry } = await import("../../src/lib/roofs.ts");

const footprint = (outer) => ({ outer, holes: [] });
const plan = (shape, orientation = "along") => ({
  shape,
  orientation,
  directionFromCompass: false,
  eaves: 4,
  top: 9,
});

const RECTANGLE = footprint([
  [0, 0],
  [20, 0],
  [20, 10],
  [0, 10],
]);
// A 20x10 wing meeting a 10x20 wing: both are 10 m wide, so one equal-pitch
// roof should ride both. The minimum rectangle spans the empty notch as well.
const L_SHAPE = footprint([
  [0, 0],
  [20, 0],
  [20, 10],
  [10, 10],
  [10, 30],
  [0, 30],
]);

const surfaceFor = (shape, shapeFootprint, orientation) => {
  const built = roofSurface(plan(shape, orientation), [shapeFootprint], [shapeFootprint]);
  assert.ok(built, `${shape} surface`);
  return built;
};
const digest = (surface) => ({
  positions: [...surface.positions].map((value) => value.toFixed(6)).join(","),
  indices: surface.indices ? [...surface.indices].join(",") : null,
  walls: surface.wallPositions
    ? [...surface.wallPositions].map((v) => v.toFixed(6)).join(",")
    : null,
});

// Captured before the engine loads: this is the bounding-rectangle sweep, the
// only roof builder the advice CLI and the first render frame ever have.
const withoutEngine = {
  rectangleGabled: surfaceFor("gabled", RECTANGLE),
  rectangleGambrel: surfaceFor("gambrel", RECTANGLE),
  lShapeGabled: surfaceFor("gabled", L_SHAPE),
  lShapeAcross: surfaceFor("gabled", L_SHAPE, "across"),
};

const engineReady = await initializeHippedRoofGeometry();

test("the skeleton engine loads", () => {
  assert.equal(engineReady, true);
});

test("a rectangular gabled roof is byte-identical with the engine loaded", () => {
  assert.deepEqual(digest(surfaceFor("gabled", RECTANGLE)), digest(withoutEngine.rectangleGabled));
});

test("a rectangular gambrel roof is byte-identical with the engine loaded", () => {
  assert.deepEqual(
    digest(surfaceFor("gambrel", RECTANGLE)),
    digest(withoutEngine.rectangleGambrel),
  );
});

test("roof:orientation=across keeps its bounding-rectangle ridge", () => {
  assert.deepEqual(
    digest(surfaceFor("gabled", L_SHAPE, "across")),
    digest(withoutEngine.lShapeAcross),
  );
});

test("a concave gabled roof leaves the bounding rectangle behind", () => {
  assert.notDeepEqual(digest(surfaceFor("gabled", L_SHAPE)), digest(withoutEngine.lShapeGabled));
});

test("a concave gabled ridge reaches the end wall of every wing", () => {
  const surface = surfaceFor("gabled", L_SHAPE);
  // Both wings are 10 m wide, so both ridges reach the full tagged height.
  assert.ok(Math.abs(heightAt(surface, [20, 5]) - 9) < 1e-6, "wing along +x");
  assert.ok(Math.abs(heightAt(surface, [5, 30]) - 9) < 1e-6, "wing along +y");
  // One bounding-rectangle ridge runs along the taller wing only. It leaves the
  // other wing's end wall at the eaves and its own end wall part way up.
  assert.ok(Math.abs(heightAt(withoutEngine.lShapeGabled, [20, 5]) - 4) < 1e-6, "was eaves");
  assert.ok(Math.abs(heightAt(withoutEngine.lShapeGabled, [5, 30]) - 6.5) < 1e-6, "was mid slope");
});

test("a concave gabled roof sits at the eaves along every unsuppressed wall", () => {
  const surface = surfaceFor("gabled", L_SHAPE);
  for (const point of [
    [10, 0.001],
    [0.001, 15],
    [19.999, 5],
  ]) {
    const height = heightAt(surface, point);
    assert.ok(height !== null, `covered at ${point.join(",")}`);
  }
  assert.ok(Math.abs(heightAt(surface, [10, 0.001]) - 4) < 0.01, "long wall is eaves");
  assert.ok(Math.abs(heightAt(surface, [0.001, 15]) - 4) < 0.01, "other long wall is eaves");
});

test("a concave gabled roof closes its gable ends with wall fill", () => {
  const surface = surfaceFor("gabled", L_SHAPE);
  assert.ok(surface.wallPositions, "gable end walls");
  const tops = [];
  for (let i = 1; i < surface.wallPositions.length; i += 3) tops.push(surface.wallPositions[i]);
  assert.ok(Math.max(...tops) > 8.99, "wall fill reaches the ridge");
});

test("a concave gambrel breaks at one height across both wings", () => {
  const surface = surfaceFor("gambrel", L_SHAPE);
  // 45 degrees over a 5 m run breaks into a 60 and a 30 degree panel, so the
  // break sits above the midpoint of the rise rather than at it.
  const heights = new Set(
    [...surface.positions].filter((_, i) => i % 3 === 1).map((v) => v.toFixed(4)),
  );
  assert.ok(heights.size >= 3, `eaves, break and ridge, got ${[...heights].join(" ")}`);
  assert.ok(Math.abs(heightAt(surface, [20, 5]) - 9) < 1e-6, "ridge still reaches the gable");
  const slope = heightAt(surface, [20, 1.25]);
  const gabled = heightAt(surfaceFor("gabled", L_SHAPE), [20, 1.25]);
  assert.ok(slope > gabled + 0.1, `steeper lower panel: ${slope} vs ${gabled}`);
});

// A courtyard reaching the corner where a corner tower, mapped as its own part,
// is cut out of the outline: the two rings share that node. Valid OSM, but the
// skeleton engine cannot take touching rings, so the roof fell back to a pyramid.
const NOTCHED_COURTYARD = {
  outer: [
    [8, 0],
    [30, 0],
    [30, 30],
    [0, 30],
    [0, 8],
    [8, 8],
  ],
  holes: [
    [
      [8, 8],
      [16, 8],
      [16, 16],
      [8, 16],
    ],
  ],
};
// Kammarrätten, relation/21288969, in metres: three courtyards, two of them
// touching the outer ring where the domed corner towers meet it. The engine
// searched for six seconds and two gigabytes on this one before giving up, and
// the editor rebuilt the roof on every edit.
const TOUCHING_COURTYARDS = {
  outer: [
    [-1.51, -28.58],
    [15.14, -28.77],
    [15.67, -17.89],
    [23.69, -17.98],
    [23.24, 2.82],
    [23.05, 16.63],
    [25.5, 16.63],
    [24.97, 28.3],
    [0.67, 27.95],
    [-24.1, 27.47],
    [-25.33, -17.55],
    [-15.48, -17.52],
    [-15.79, -28.35],
  ],
  holes: [
    [
      [-15.13, -6.56],
      [-5.6, -6.85],
      [-5.74, -11.21],
      [-7.61, -11.16],
      [-7.81, -17.75],
      [-15.48, -17.52],
      [-15.38, -14.34],
      [-14.05, -14.39],
      [-13.94, -10.8],
      [-15.26, -10.76],
    ],
    [
      [4.46, -7.0],
      [15.84, -7.18],
      [15.67, -17.89],
      [6.17, -17.75],
      [6.28, -10.99],
      [4.4, -10.95],
    ],
    [
      [-13.28, 13.89],
      [1.64, 13.52],
      [3.73, 12.18],
      [6.57, 12.19],
      [9.25, 13.32],
      [11.45, 13.26],
      [11.18, 2.4],
      [-13.56, 3.03],
    ],
  ],
};

// Two courtyards meeting corner to corner in the middle of a block.
const KISSING_COURTYARDS = {
  outer: [
    [0, 0],
    [40, 0],
    [40, 40],
    [0, 40],
  ],
  holes: [
    [
      [10, 10],
      [20, 10],
      [20, 20],
      [10, 20],
    ],
    [
      [20, 20],
      [30, 20],
      [30, 30],
      [20, 30],
    ],
  ],
};

/** The courtyard step, 6×10⁻⁴ of the bounding-box diagonal, with half again to spare. */
const stepTolerance = ({ outer }) => {
  const xs = outer.map(([x]) => x);
  const ys = outer.map(([, y]) => y);
  const diagonal = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  return 1.5 * 6e-4 * diagonal;
};

for (const { name, courtyards } of [
  { name: "a courtyard sharing a corner with the outline", courtyards: NOTCHED_COURTYARD },
  { name: "three courtyards, two touching the outline", courtyards: TOUCHING_COURTYARDS },
  { name: "two courtyards sharing a corner", courtyards: KISSING_COURTYARDS },
]) {
  for (const shape of ["hipped", "mansard"]) {
    test(`${name} gets a skeleton ${shape} roof, sealed`, () => {
      const started = performance.now();
      const surface = surfaceFor(shape, courtyards);
      const elapsed = performance.now() - started;
      // The pyramid fallback is the only builder without an index buffer.
      assert.ok(surface.indices, "built from the skeleton, not the pyramid fallback");
      assert.ok(elapsed < 2000, `built in ${Math.round(elapsed)} ms`);
      // The touching corners step into their courtyards; the sheet is checked
      // against the mapped rings, so allow that step.
      const problems = roofSheetProblems(surface, [courtyards.outer, ...courtyards.holes], {
        weld: 6e-4,
        tolerance: stepTolerance(courtyards),
      });
      assert.deepEqual(problems, []);
    });
  }
}
