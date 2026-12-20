import { register } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

register("./ts-hooks.mjs", import.meta.url);

const { tileBounds } = await import("../../src/lib/osm/tiles.ts");
const { fetchFinestTerrain, heightsAboveTerrain, terrainElevation } =
  await import("../../src/lib/terrain.ts");

/** A block in Hammarby, about 170 m by 150 m. */
const BLOCK = [18.099, 59.3028, 18.102, 59.3042];

const flat = (elevation) => (id) => ({
  id,
  elevations: new Float32Array(512 * 512).fill(elevation),
});

/** A loader that has tiles only at `finest` and coarser, and records what was asked. */
function published(finest, asked = []) {
  return async (id) => {
    asked.push(id.z);
    return id.z > finest ? "absent" : flat(id.z)(id);
  };
}

test("terrain is sampled at the zoom its tiles were read at", async () => {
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

test("the finest terrain is the first zoom, from the finest down, that has a tile", async () => {
  const asked = [];
  const terrain = await fetchFinestTerrain(BLOCK, undefined, published(16, asked));
  assert.equal(terrain.zoom, 16);
  assert.deepEqual([...new Set(asked)], [17, 16]);
  assert.equal((await fetchFinestTerrain(BLOCK, undefined, published(13))).zoom, 13);
  assert.equal(await fetchFinestTerrain(BLOCK, undefined, published(12)), null);
});

test("a view too wide for the finest zoom is read coarser without asking for it", async () => {
  const asked = [];
  // About 1.7 km by 1.1 km: dozens of z17 tiles, a handful at z15.
  const wide = [18.085, 59.298, 18.115, 59.308];
  const terrain = await fetchFinestTerrain(wide, undefined, published(17, asked));
  assert.ok(terrain.zoom < 17, `zoom ${terrain.zoom}`);
  assert.ok(terrain.tiles.size <= 16);
  assert.ok(!asked.includes(17));
});

test("a failed terrain read is not taken for a missing zoom", async () => {
  const asked = [];
  const failing = async (id) => {
    asked.push(id.z);
    return id.z === 17 ? "absent" : null;
  };
  assert.equal(await fetchFinestTerrain(BLOCK, undefined, failing), null);
  // It stopped at the zoom that failed rather than settling for a coarser one.
  assert.equal(Math.min(...asked), 16);
});

test("heights above terrain subtract the ground under each point", async () => {
  const cloud = {
    count: 3,
    lon: Float64Array.of(18.0995, 18.1, 18.1015),
    lat: Float64Array.of(59.303, 59.3035, 59.304),
    z: Float32Array.of(16, 21.5, 46),
  };
  // `published` gives every z16 tile an elevation of 16 m.
  const above = await heightsAboveTerrain(cloud, undefined, published(16));
  assert.deepEqual([...above], [0, 5.5, 30]);
  assert.equal(await heightsAboveTerrain(cloud, undefined, async () => null), null);
  assert.equal(await heightsAboveTerrain({ ...cloud, count: 0 }, undefined, published(16)), null);
});
