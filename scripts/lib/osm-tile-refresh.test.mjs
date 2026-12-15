import { register } from "node:module";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

register("./ts-hooks.mjs", import.meta.url);

// The server tile cache writes under `<cwd>/.cache/osm`, fixed when the module loads.
const originalCwd = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), "osm-tile-refresh-"));
process.chdir(scratch);
const { createTileLoader } = await import("../../src/lib/osm/client.ts");
const { OSM_TILE_SCHEMA, tileBounds } = await import("../../src/lib/osm/tiles.ts");
const { GET } = await import("../../src/app/api/osm/tile/[z]/[x]/[y]/route.ts");
process.chdir(originalCwd);

test.after(() => rm(scratch, { recursive: true, force: true }));

const TILE = { z: 16, x: 36062, y: 19281 };
/** A box well inside TILE, so a refresh asks for that tile alone. */
const inside = (() => {
  const [west, south, east, north] = tileBounds(TILE);
  const dx = (east - west) / 4;
  const dy = (north - south) / 4;
  return [west + dx, south + dy, east - dx, north - dy];
})();

function building(id, version) {
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [] },
    properties: { id, version },
  };
}

function collection(...features) {
  return { type: "FeatureCollection", features };
}

/** A fetch whose answers the test releases by hand, in any order. */
function manualFetch() {
  const calls = [];
  const fetch = (url, init) =>
    new Promise((resolve) => {
      calls.push({
        url: String(url),
        init,
        answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
      });
    });
  return { calls, fetch };
}

// `setImmediate`, not `setTimeout`, so it still settles while timers are mocked.
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Stands in for IndexedDB; shared by two loaders, it is what survives a reload. */
function memoryStorage() {
  const records = new Map();
  return {
    records,
    get: async (key) => records.get(key) ?? null,
    put: async (key, record) => records.set(key, record),
  };
}

function loaderWithFetch(fetch, storage = memoryStorage()) {
  const original = globalThis.fetch;
  globalThis.fetch = fetch;
  let latest = collection();
  const loader = createTileLoader((features) => {
    latest = features;
  }, storage);
  return {
    loader,
    ids: () =>
      latest.features.map((feature) => feature.properties.id).sort((a, b) => a.localeCompare(b)),
    restore: () => {
      loader.stop();
      globalThis.fetch = original;
    },
  };
}

test("a refresh goes past the browser's HTTP cache", async () => {
  const { calls, fetch } = manualFetch();
  const { loader, restore } = loaderWithFetch(fetch);
  try {
    loader.refresh(inside);
    await settle();
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /[?&]fresh=1\b/);
    assert.equal(calls[0].init?.cache, "no-store");
  } finally {
    restore();
  }
});

test("a read that was out when the upload landed cannot replace the refetched tile", async () => {
  const { calls, fetch } = manualFetch();
  const { loader, ids, restore } = loaderWithFetch(fetch);
  try {
    loader.load(inside);
    await settle();
    assert.equal(calls.length, 1, "the ordinary read is out");

    loader.refresh(inside);
    await settle();
    assert.equal(calls.length, 2, "the refetch is out alongside it");

    // way/2 was deleted by the upload; the refetch no longer has it.
    calls[1].answer(collection(building("way/1", 2)));
    await settle();
    calls[0].answer(collection(building("way/1", 1), building("way/2", 1)));
    await settle();

    assert.deepEqual(ids(), ["way/1"]);
  } finally {
    restore();
  }
});

test("a reload before the refetch lands refetches the tile fresh", async () => {
  const storage = memoryStorage();
  const before = manualFetch();
  const first = loaderWithFetch(before.fetch, storage);
  try {
    first.loader.load(inside);
    await settle();
    before.calls[0].answer(collection(building("way/1", 1)));
    await settle();

    first.loader.refresh(inside);
    await settle();
    assert.equal(before.calls.length, 2, "the refetch is out");
  } finally {
    // The page goes away with the refetch still unanswered.
    first.restore();
  }

  const after = manualFetch();
  const second = loaderWithFetch(after.fetch, storage);
  try {
    second.loader.load(inside);
    await settle();
    assert.equal(after.calls.length, 1);
    assert.match(after.calls[0].url, /[?&]fresh=1\b/);
    assert.equal(after.calls[0].init?.cache, "no-store");

    after.calls[0].answer(collection(building("way/1", 2)));
    await settle();
    const [stored] = storage.records.values();
    assert.equal(stored.data.features[0].properties.version, 2, "the marker is replaced");
  } finally {
    second.restore();
  }
});

/**
 * Run `body` against a loader whose retry timers the test advances by hand,
 * with one upload's refetch already out.
 */
async function afterUploadWithMockedTimers(body) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, fetch } = manualFetch();
  const { loader, restore } = loaderWithFetch(fetch);
  try {
    loader.refresh(inside);
    await settle();
    await body({ calls, loader });
  } finally {
    restore();
    mock.timers.reset();
  }
}

/** Fail the latest request, then let `ms` pass. */
async function failLatest(calls, ms) {
  calls.at(-1).answer({ error: "down" }, 503);
  await settle();
  mock.timers.tick(ms);
  await settle();
}

test("a refetch that keeps failing stays fresh once its retries run out", () =>
  afterUploadWithMockedTimers(async ({ calls, loader }) => {
    for (const delay of [5_000, 15_000, 45_000]) await failLatest(calls, delay);
    assert.equal(calls.length, 4, "the first try and three retries");
    await failLatest(calls, 60_000);
    assert.equal(calls.length, 4, "no retry past the last delay");

    // A later viewport asks for the tile again: still past every cache.
    loader.load(inside);
    await settle();
    assert.equal(calls.length, 5);
    assert.match(calls[4].url, /[?&]fresh=1\b/);
    assert.equal(calls[4].init?.cache, "no-store");
  }));

test("a newer upload cancels the retry of an older refetch", () =>
  afterUploadWithMockedTimers(async ({ calls, loader }) => {
    await failLatest(calls, 0);
    loader.refresh(inside);
    await settle();
    assert.equal(calls.length, 2, "the second upload refetches at once");

    mock.timers.tick(5_000);
    await settle();
    assert.equal(calls.length, 2, "the first refetch's retry was dropped");
  }));

function request(fresh) {
  const url = `http://localhost/api/osm/tile/${TILE.z}/${TILE.x}/${TILE.y}?schema=${OSM_TILE_SCHEMA}${fresh ? "&fresh=1" : ""}`;
  return GET(new Request(url), {
    params: Promise.resolve({ z: String(TILE.z), x: String(TILE.x), y: String(TILE.y) }),
  });
}

function osmMap(version) {
  return {
    elements: [
      { type: "node", id: 1, lat: 59.3, lon: 18.1, version: 1 },
      { type: "node", id: 2, lat: 59.3, lon: 18.1001, version: 1 },
      { type: "node", id: 3, lat: 59.3001, lon: 18.1001, version: 1 },
      { type: "way", id: 10, nodes: [1, 2, 3, 1], version, tags: { building: "yes" } },
    ],
  };
}

/**
 * Run `body` with upstream OSM answered by whatever `respond` the test sets, and
 * the server's disk cache in the scratch folder.
 */
async function withUpstream(body) {
  const original = globalThis.fetch;
  const upstream = { respond: () => new Response(JSON.stringify(osmMap(1))) };
  globalThis.fetch = async () => upstream.respond();
  const previousCwd = process.cwd();
  process.chdir(scratch);
  try {
    await body(upstream);
  } finally {
    process.chdir(previousCwd);
    globalThis.fetch = original;
  }
}

const versionOf = async (response) => (await response.json()).features[0].properties.version;

test("the server keeps tiles out of the HTTP cache, and a refresh out of its own", () =>
  withUpstream(async (upstream) => {
    const plain = await request(false);
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get("cache-control"), "no-store");

    upstream.respond = () => new Response(JSON.stringify(osmMap(2)));
    const fresh = await request(true);
    assert.equal(fresh.headers.get("cache-control"), "no-store");
    assert.equal(fresh.headers.get("x-cache"), "miss");
    assert.equal(await versionOf(fresh), 2);

    // Upstream refuses: an ordinary read may fall back on the cache, a refresh may not.
    upstream.respond = () => new Response("down", { status: 400 });
    const failed = await request(true);
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get("retry-after"), null, "the client keeps its own schedule");
    const fallback = await request(false);
    assert.equal(fallback.status, 200);
  }));

test("a refresh does not join a refresh that was already out", () =>
  withUpstream(async (upstream) => {
    // The first refresh's upstream read is held open, then answered with what
    // OSM held before the second upload.
    let release;
    const held = new Promise((sent) => {
      upstream.respond = () =>
        new Promise((resolve) => {
          release = () => resolve(new Response(JSON.stringify(osmMap(3))));
          sent();
        });
    });
    const first = request(true);
    // The limiter spaces upstream reads, so wait for the read itself to go out.
    await held;

    upstream.respond = () => new Response(JSON.stringify(osmMap(4)));
    const second = request(true);
    await settle();
    release();

    assert.equal(await versionOf(await first), 3);
    assert.equal(await versionOf(await second), 4);
  }));
