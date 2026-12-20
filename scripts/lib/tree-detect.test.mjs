import { register } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

register("./ts-hooks.mjs", import.meta.url);

const { detectTrees } = await import("../../src/lib/trees/detect.ts");
const { decodeTile, encodeTile, withSingleReturn } = await import("../../src/lib/lidar-format.ts");
const { isTreeContext, osmToTile, osmToTreeContext } = await import("../../src/lib/osm/parse.ts");
const { tileBounds, tileCountForBounds, tilesForBounds } =
  await import("../../src/lib/osm/tiles.ts");
const { effectiveView, hashRef } = await import("../../src/lib/map-hash.ts");

const BOUNDS = tileBounds({ z: 16, x: 36062, y: 19281 });
const [WEST, SOUTH, , NORTH] = BOUNDS;
const M_LON = 111_320 * Math.cos((((SOUTH + NORTH) / 2) * Math.PI) / 180);
const M_LAT = 110_540;
const at = (x, y) => [WEST + x / M_LON, SOUTH + y / M_LAT];

/** A repeatable stand-in for Math.random, so the scene is the same every run. */
function random(seed) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/**
 * A scan of flat ground carrying whatever `add` puts on it. Ground returns are
 * class 2; everything else is unclassified, as in Laserdata Skog, where only the
 * single-return flag tells a roof from a crown.
 */
function scene(add) {
  const points = { lon: [], lat: [], z: [], colour: [], classification: [] };
  const put = (x, y, z, classification) => {
    const [lon, lat] = at(x, y);
    points.lon.push(lon);
    points.lat.push(lat);
    points.z.push(z);
    points.colour.push(0);
    points.classification.push(classification);
  };
  for (let x = 40.5; x < 160; x++)
    for (let y = 40.5; y < 160; y++) put(x, y, 10, withSingleReturn(2));
  const rand = random(7);
  add({
    /** A bare crown: returns scattered through a ball, several per pulse. */
    tree(x, y, height, radius = 3) {
      for (let i = 0; i < 160; i++) {
        const angle = rand() * 2 * Math.PI;
        const reach = radius * Math.sqrt(rand());
        const lift =
          height - radius + (rand() * 2 - 1) * Math.sqrt(radius * radius - reach * reach);
        put(x + reach * Math.cos(angle), y + reach * Math.sin(angle), 10 + lift, 1);
      }
    },
    /** A flat roof: one return per pulse, all at one height. */
    roof(x0, y0, size, height) {
      for (let x = x0; x < x0 + size; x += 0.6) {
        for (let y = y0; y < y0 + size; y += 0.6) put(x, y, 10 + height, withSingleReturn(1));
      }
    },
  });
  const bytes = encodeTile(points, BOUNDS, 1);
  return decodeTile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

const square = (x, y, size) => ({
  outer: [at(x, y), at(x + size, y), at(x + size, y + size), at(x, y + size), at(x, y)],
  holes: [],
});

const metres = (tree, x, y) =>
  Math.hypot((tree.lon - WEST) * M_LON - x, (tree.lat - SOUTH) * M_LAT - y);

test("a lone crown is proposed where it stands, at its own height", () => {
  const tile = scene(({ tree }) => tree(100, 100, 12));
  const trees = detectTrees({ tile, bounds: BOUNDS, buildings: [], woods: [], mappedTrees: [] });
  assert.equal(trees.length, 1);
  const [found] = trees;
  assert.equal(found.status, "proposed");
  assert.equal(found.confidence, "high");
  assert.ok(metres(found, 100, 100) < 1, `stands ${metres(found, 100, 100)} m off`);
  assert.ok(Math.abs(found.height - 12) < 1, `reads ${found.height} m`);
});

test("a roof is not a tree, mapped or not", () => {
  const tile = scene(({ roof, tree }) => {
    roof(60, 60, 14, 9); // has an outline in OSM
    roof(120, 60, 14, 9); // has none
    tree(100, 130, 10);
  });
  const trees = detectTrees({
    tile,
    bounds: BOUNDS,
    buildings: [square(60, 60, 14)],
    woods: [],
    mappedTrees: [],
  });
  assert.equal(trees.length, 1);
  assert.ok(metres(trees[0], 100, 130) < 1);
});

test("a crown the map already marks, or that stands in a mapped wood, is not proposed", () => {
  const tile = scene(({ tree }) => {
    tree(70, 100, 11);
    tree(100, 100, 11);
    tree(135, 100, 11);
  });
  const [lon, lat] = at(71, 101);
  const trees = detectTrees({
    tile,
    bounds: BOUNDS,
    buildings: [],
    woods: [square(125, 90, 20)],
    mappedTrees: [{ id: "node/1", lon, lat }],
  });
  const statusAt = (x) => trees.find((tree) => metres(tree, x, 100) < 1.5)?.status;
  assert.equal(trees.length, 3);
  assert.equal(statusAt(70), "osm");
  assert.equal(trees.find((tree) => tree.status === "osm")?.osmId, "node/1");
  assert.equal(statusAt(100), "proposed");
  assert.equal(statusAt(135), "woodland");
});

test("the same tile yields the same keys, so an accepted tree is found again", () => {
  const run = () =>
    detectTrees({
      tile: scene(({ tree }) => tree(100, 100, 12)),
      bounds: BOUNDS,
      buildings: [],
      woods: [],
      mappedTrees: [],
    }).map((tree) => tree.key);
  assert.deepEqual(run(), run());
});

test("mapped trees and woods are read from the OSM response, leaf kind included", () => {
  const node = (id, lon, lat, tags) => ({ type: "node", id, version: 1, lon, lat, tags });
  const context = osmToTreeContext({
    elements: [
      node(1, 18.1, 59.3, { natural: "tree" }),
      node(2, 18.1, 59.3, { natural: "tree", leaf_type: "needleleaved" }),
      node(3, 18.1, 59.3, { natural: "tree", genus: "Pinus" }),
      node(4, 2.1, 41.4, { natural: "tree", leaf_type: "palm" }),
      node(5, 18.1, 59.3, { natural: "tree", leaf_type: "broadleaved", genus: "Pinus" }),
      node(6, 18.1, 59.3, { highway: "street_lamp" }),
      node(10, 18.0, 59.0),
      node(11, 18.1, 59.0),
      node(12, 18.1, 59.1),
      { type: "way", id: 20, version: 1, nodes: [10, 11, 12, 10], tags: { natural: "wood" } },
      { type: "way", id: 21, version: 1, nodes: [10, 11, 12], tags: { landuse: "forest" } },
    ],
  });
  const leaves = Object.fromEntries(
    context
      .filter((f) => f.properties.role === "tree")
      .map((f) => [f.properties.id, f.properties.leaf]),
  );
  assert.deepEqual(leaves, {
    "node/1": "broad",
    "node/2": "needle",
    "node/3": "needle",
    "node/4": "palm",
    "node/5": "broad",
  });
  // The unclosed way is not an area, so only one wood comes out.
  assert.deepEqual(
    context.filter((f) => f.properties.role === "wood").map((f) => f.properties.id),
    ["way/20"],
  );
});

test("a cached tile carries its buildings and its tree context together", () => {
  const node = (id, lon, lat, tags) => ({ type: "node", id, version: 1, lon, lat, tags });
  const tile = osmToTile({
    elements: [
      node(1, 18.1, 59.3, { natural: "tree" }),
      node(10, 18.0, 59.0),
      node(11, 18.001, 59.0),
      node(12, 18.001, 59.001),
      {
        type: "way",
        id: 20,
        version: 1,
        nodes: [10, 11, 12, 10],
        tags: { building: "yes" },
      },
    ],
  });
  assert.deepEqual(
    tile.features.map((feature) => [feature.properties.id, isTreeContext(feature)]),
    [
      ["way/20", false],
      ["node/1", true],
    ],
  );
});

test("a view is sized in tiles without listing them", () => {
  const block = [18.09, 59.3, 18.11, 59.31];
  assert.equal(tileCountForBounds(block), tilesForBounds(block).length);
  // A continent is millions of z16 tiles: counted, never built.
  assert.ok(tileCountForBounds([-10, 35, 30, 70]) > 1_000_000);
});

test("a LiDAR link opens without a building, but Normal and Diff need one", () => {
  assert.equal(effectiveView("#lidar").mode, "lidar");
  // Height is the plain LiDAR view now; its old word still opens it.
  assert.equal(effectiveView("#height").mode, "lidar");
  assert.equal(effectiveView("#diff").mode, "lidar");
  assert.equal(effectiveView("#way/1&diff").mode, "diff");
  // Height above the terrain needs no building either.
  assert.equal(effectiveView("#ground").mode, "ground");
  // A link from when LiDAR could draw lines still opens, the segment ignored.
  assert.equal(effectiveView("#way/1&surface&lines=1").mode, "surface");
  assert.equal(hashRef("#way/1&surface&lines=1"), "way/1");
  // A link from before LOD1 was removed still opens.
  assert.equal(effectiveView("#way/1&lod1=0").mode, "map");
});

test("terrain is sampled at the zoom its tiles were read at", async () => {
  const { terrainElevation } = await import("../../src/lib/terrain.ts");
  const zoom = 16;
  const tile = tileBounds({ z: zoom, x: 36062, y: 19281 });
  // Elevation climbs one metre per pixel eastwards across the 512 px tile.
  const elevations = Float32Array.from({ length: 512 * 512 }, (_, i) => i % 512);
  const model = {
    bounds: tile,
    tiles: new Map([[`${zoom}/36062/19281`, { id: { z: zoom, x: 36062, y: 19281 }, elevations }]]),
    referenceZ: Number.NaN,
    zoom,
  };
  const lat = (tile[1] + tile[3]) / 2;
  const quarter = terrainElevation(model, [tile[0] + (tile[2] - tile[0]) * 0.25, lat]);
  const half = terrainElevation(model, [tile[0] + (tile[2] - tile[0]) * 0.5, lat]);
  assert.ok(Math.abs(quarter - 127.5) < 0.01, `quarter ${quarter}`);
  assert.ok(Math.abs(half - 255.5) < 0.01, `half ${half}`);
  // Read as z13 the same tile key is not found, so nothing is sampled.
  assert.equal(terrainElevation({ ...model, zoom: undefined }, [tile[0], lat]), null);
});
