import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const { cachedPointTile, clearPointTileMemory } = await import("../../src/lib/point-tile-cache.ts");
const { blobTileStore, diskTileStore, durableTileStore } =
  await import("../../src/lib/point-tile-store.ts");
const { pointTileFailure, pointTileResponse } =
  await import("../../src/lib/point-tile-response.ts");
const { emptyTile } = await import("../../src/lib/lidar-format.ts");

const DAY = 24 * 60 * 60 * 1000;

/** Stands in for the Blob service: what `get` and `put` see and keep. */
function fakeBlob() {
  const stored = new Map();
  const puts = [];
  const client = {
    async get(pathname, options) {
      assert.equal(options.access, "private");
      const entry = stored.get(pathname);
      if (!entry) return null;
      return {
        statusCode: 200,
        stream: new Blob([entry.bytes]).stream(),
        headers: new Headers(),
        blob: { pathname, uploadedAt: new Date(entry.uploadedAt) },
      };
    },
    async put(pathname, body, options) {
      puts.push({ pathname, options, bytes: new Uint8Array(body) });
      stored.set(pathname, { bytes: new Uint8Array(body), uploadedAt: Date.now() });
      return { pathname };
    },
  };
  return { client, stored, puts, store: blobTileStore(client) };
}

/** A Blob store already holding `data` for the skog tile `key`, uploaded `days` ago. */
function seededBlob(key, data, days) {
  const blob = fakeBlob();
  blob.stored.set(`point-tiles/skog/${key.join("/")}.bin`, {
    bytes: data,
    uploadedAt: Date.now() - days * DAY,
  });
  return blob;
}

function bytes(...values) {
  return new Uint8Array(values);
}

/** A loader that counts its calls and answers `result` or throws it. */
function loader(result) {
  const calls = { count: 0 };
  const load = async () => {
    calls.count++;
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, load };
}

let tileNumber = 0;
/** A key no other test has used, so the shared memory layer cannot leak between tests. */
function freshKey() {
  tileNumber++;
  return ["16", String(tileNumber), "1"];
}

void test("a tile in Blob is served without reading upstream", async () => {
  const key = freshKey();
  const blob = seededBlob(key, bytes(1, 2, 3), 1);
  const { calls, load } = loader(bytes(9));

  const result = await cachedPointTile("skog", key, load, { store: blob.store });
  assert.deepEqual([...result.data], [1, 2, 3]);
  assert.equal(result.cached, true);
  assert.equal(calls.count, 0);
  assert.equal(blob.puts.length, 0);
});

void test("a Blob miss is produced, answered, then written under a deterministic private path", async () => {
  const blob = fakeBlob();
  const key = freshKey();
  const deferred = [];
  const { calls, load } = loader(bytes(4, 5));

  const result = await cachedPointTile("ign", key, load, {
    store: blob.store,
    defer: (task) => {
      deferred.push(task);
    },
  });
  assert.deepEqual([...result.data], [4, 5]);
  assert.equal(result.cached, false);
  assert.equal(calls.count, 1);
  assert.equal(blob.puts.length, 0, "the write waits until after the response");

  await Promise.all(deferred.map((task) => task()));
  assert.equal(blob.puts.length, 1);
  const [written] = blob.puts;
  assert.equal(written.pathname, `point-tiles/ign/${key.join("/")}.bin`);
  assert.equal(written.options.access, "private");
  assert.equal(written.options.allowOverwrite, true);
  assert.equal(written.options.addRandomSuffix, false);
  assert.deepEqual([...written.bytes], [4, 5]);

  // Another instance: no memory, same store.
  clearPointTileMemory();
  const again = await cachedPointTile("ign", key, load, { store: blob.store });
  assert.equal(again.cached, true);
  assert.equal(calls.count, 1, "the second instance reads Blob, not upstream");
});

void test("a stale tile is served when upstream fails, and nothing is written", async () => {
  const key = freshKey();
  const blob = seededBlob(key, bytes(7), 40);
  const { calls, load } = loader(new Error("upstream down"));

  const result = await cachedPointTile("skog", key, load, { store: blob.store });
  assert.equal(calls.count, 1, "a stale tile asks upstream first");
  assert.deepEqual([...result.data], [7]);
  assert.equal(result.cached, true);
  assert.equal(blob.puts.length, 0);
});

void test("a tile past the stale limit is not served when upstream fails", async () => {
  const key = freshKey();
  const blob = seededBlob(key, bytes(7), 100);
  const { load } = loader(new Error("upstream down"));
  await assert.rejects(cachedPointTile("skog", key, load, { store: blob.store }), /upstream down/);
});

void test("a failure is stored in no layer, so the next request tries upstream again", async () => {
  const blob = fakeBlob();
  const key = freshKey();
  const failing = loader(new Error("403 for skog"));

  await assert.rejects(
    cachedPointTile("skog", key, failing.load, { store: blob.store }),
    /403 for skog/,
  );
  assert.equal(blob.puts.length, 0, "nothing reaches Blob");

  const working = loader(bytes(1));
  const result = await cachedPointTile("skog", key, working.load, { store: blob.store });
  assert.equal(working.calls.count, 1, "nothing was remembered in memory either");
  assert.equal(result.cached, false);
});

void test("an empty tile for an area with no survey is cached like any other", async () => {
  const blob = fakeBlob();
  const key = freshKey();
  const { calls, load } = loader(emptyTile());

  await cachedPointTile("ign", key, load, { store: blob.store });
  assert.equal(blob.puts.length, 1);
  assert.equal(blob.puts[0].bytes.byteLength, 16);

  clearPointTileMemory();
  const again = await cachedPointTile("ign", key, load, { store: blob.store });
  assert.equal(again.cached, true);
  assert.equal(calls.count, 1);
});

void test("a Blob outage is a miss, not a failed tile", async () => {
  const store = blobTileStore({
    async get() {
      throw new Error("store suspended");
    },
    async put() {
      throw new Error("store suspended");
    },
  });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { calls, load } = loader(bytes(3));
    const result = await cachedPointTile("skog", freshKey(), load, { store });
    assert.deepEqual([...result.data], [3]);
    assert.equal(calls.count, 1);
  } finally {
    console.warn = warn;
  }
});

void test("without a Blob token the durable layer is the disk", async () => {
  assert.equal(durableTileStore({}).kind, "disk");
  assert.equal(durableTileStore({ BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_x_y" }).kind, "blob");

  const root = await mkdtemp(path.join(tmpdir(), "point-tiles-"));
  try {
    const store = diskTileStore(root);
    const key = freshKey();
    const { calls, load } = loader(bytes(8, 8));
    await cachedPointTile("skog", key, load, { store });

    clearPointTileMemory();
    const again = await cachedPointTile("skog", key, load, { store });
    assert.deepEqual([...again.data], [8, 8]);
    assert.equal(again.cached, true);
    assert.equal(calls.count, 1, "the second read comes from disk");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("a failure answer is no-store; a tile is kept longer by the CDN than by browsers", async () => {
  const failure = pointTileFailure(emptyTile(), { "x-skog": "unavailable" });
  assert.equal(failure.headers.get("cache-control"), "no-store");
  assert.equal(failure.headers.get("vercel-cdn-cache-control"), null);
  assert.equal(failure.headers.get("x-skog"), "unavailable");
  assert.equal((await failure.arrayBuffer()).byteLength, 16);

  const fresh = pointTileResponse(bytes(1, 2), Date.now(), {});
  assert.equal(fresh.headers.get("cache-control"), "public, max-age=86400");
  assert.match(fresh.headers.get("vercel-cdn-cache-control"), /^max-age=259\d{4}$/);
  assert.deepEqual([...new Uint8Array(await fresh.arrayBuffer())], [1, 2]);

  const stale = pointTileResponse(bytes(1), Date.now() - 40 * DAY, {});
  assert.equal(stale.headers.get("cache-control"), "public, max-age=3600");
  assert.equal(stale.headers.get("vercel-cdn-cache-control"), "max-age=3600");
});
