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
const { pointTileFailure, servePointTile } = await import("../../src/lib/point-tile-route.ts");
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
        blob: { pathname, uploadedAt: new Date(entry.uploadedAt) },
      };
    },
    async put(pathname, body, options) {
      puts.push({ pathname, options, bytes: new Uint8Array(body) });
      stored.set(pathname, { bytes: new Uint8Array(body), uploadedAt: Date.now() });
      return { pathname };
    },
  };
  return { stored, puts, store: blobTileStore(client) };
}

/** The Blob pathname of a tile; part of the contract, since every instance must agree on it. */
function blobPath(namespace, key) {
  return `point-tiles/v1/${namespace}/${key.join("/")}.bin`;
}

/** A Blob store already holding `data` for the skog tile `key`, uploaded `days` ago. */
function seededBlob(key, data, days) {
  const blob = fakeBlob();
  blob.stored.set(blobPath("skog", key), {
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

test("a tile in Blob is served without reading upstream", async () => {
  const key = freshKey();
  const blob = seededBlob(key, bytes(1, 2, 3), 1);
  const { calls, load } = loader(bytes(9));

  const result = await cachedPointTile("skog", key, load, { store: blob.store });
  assert.deepEqual([...result.data], [1, 2, 3]);
  assert.equal(result.cached, true);
  assert.equal(calls.count, 0);
  assert.equal(blob.puts.length, 0);
});

test("a Blob miss is produced, answered, then written under a deterministic private path", async () => {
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
  assert.equal(written.pathname, blobPath("ign", key));
  assert.equal(written.options.access, "private");
  assert.equal(written.options.allowOverwrite, true);
  assert.equal(written.options.addRandomSuffix, false);
  assert.equal(written.options.ttlDays, 60, "Blob forgets a tile once it may no longer be served");
  assert.deepEqual([...written.bytes], [4, 5]);

  // Another instance: no memory, same store.
  clearPointTileMemory();
  const again = await cachedPointTile("ign", key, load, { store: blob.store });
  assert.equal(again.cached, true);
  assert.equal(calls.count, 1, "the second instance reads Blob, not upstream");
});

test("a stale tile is served when upstream fails, and nothing is written", async () => {
  const key = freshKey();
  const blob = seededBlob(key, bytes(7), 40);
  const { calls, load } = loader(new Error("upstream down"));

  const result = await cachedPointTile("skog", key, load, { store: blob.store });
  assert.equal(calls.count, 1, "a stale tile asks upstream first");
  assert.deepEqual([...result.data], [7]);
  assert.equal(result.cached, true);
  assert.equal(blob.puts.length, 0);
});

test("a tile past the stale limit is not served when upstream fails", async () => {
  const key = freshKey();
  const blob = seededBlob(key, bytes(7), 100);
  const { load } = loader(new Error("upstream down"));
  await assert.rejects(cachedPointTile("skog", key, load, { store: blob.store }), /upstream down/);
});

test("a failure is stored in no layer, so the next request tries upstream again", async () => {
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

test("an empty tile for an area with no survey is cached like any other", async () => {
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

test("a Blob outage is a miss, not a failed tile", async () => {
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

test("a stale copy in memory gives way to a fresher one in Blob", async () => {
  const key = freshKey();
  const old = seededBlob(key, bytes(1), 40);
  const { load } = loader(new Error("upstream down"));
  await cachedPointTile("skog", key, load, { store: old.store });

  // Another instance has since refreshed the tile.
  const refreshed = seededBlob(key, bytes(2), 0);
  const fresh = loader(bytes(3));
  const result = await cachedPointTile("skog", key, fresh.load, { store: refreshed.store });
  assert.deepEqual([...result.data], [2]);
  assert.equal(fresh.calls.count, 0, "Blob's copy is used rather than reading upstream again");
});

test("off Vercel without a Blob token the durable layer is the disk", async () => {
  assert.equal(durableTileStore({}).kind, "disk");
  assert.equal(durableTileStore({ BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_x_y" }).kind, "blob");
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(durableTileStore({ VERCEL: "1" }).kind, "none", "Vercel's disk is not storage");
  } finally {
    console.warn = warn;
  }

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

class SourceDown extends Error {}
const SOURCE = { namespace: "skog", header: "x-skog", unavailable: SourceDown };

/** Serve one tile through the route helper with `store`, writing at once. */
function serve(key, produce, store) {
  return servePointTile(SOURCE, key, produce, { store, defer: (task) => task() });
}

test("a route failure answers an uncached empty tile with its reason, and stores nothing", async () => {
  const blob = fakeBlob();
  const failed = await serve(
    freshKey(),
    async () => {
      throw new SourceDown("403 for skog");
    },
    blob.store,
  );
  assert.equal(failed.status, 200);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  assert.equal(failed.headers.get("vercel-cdn-cache-control"), null);
  assert.equal(failed.headers.get("x-skog"), "unavailable");
  assert.equal(failed.headers.get("x-skog-error"), "403 for skog");
  assert.equal((await failed.arrayBuffer()).byteLength, 16);
  assert.equal(blob.puts.length, 0);

  const noCredential = pointTileFailure({ "x-skog": "no-credential" });
  assert.equal(noCredential.headers.get("cache-control"), "no-store");
  assert.equal(noCredential.headers.get("x-skog"), "no-credential");
});

test("a served tile is kept longer by the CDN than by browsers", async () => {
  const key = freshKey();
  const blob = fakeBlob();
  const produced = await serve(
    key,
    async () => ({ bytes: bytes(1, 2), read: "1 files" }),
    blob.store,
  );
  assert.equal(produced.headers.get("x-skog"), "upstream");
  assert.equal(produced.headers.get("x-skog-read"), "1 files");
  assert.equal(produced.headers.get("cache-control"), "public, max-age=86400");
  assert.match(produced.headers.get("vercel-cdn-cache-control"), /^max-age=259\d{4}$/);
  assert.deepEqual([...new Uint8Array(await produced.arrayBuffer())], [1, 2]);

  const hit = await serve(key, async () => assert.fail("a fresh tile is not produced"), blob.store);
  assert.equal(hit.headers.get("x-skog"), "cache");
  assert.equal(hit.headers.get("x-skog-read"), null);

  // A stale tile served while upstream is down is kept an hour, not a month.
  const staleKey = freshKey();
  const stale = await serve(
    staleKey,
    async () => {
      throw new SourceDown("upstream down");
    },
    seededBlob(staleKey, bytes(7), 40).store,
  );
  assert.equal(stale.headers.get("x-skog"), "cache");
  assert.equal(stale.headers.get("cache-control"), "public, max-age=3600");
  assert.equal(stale.headers.get("vercel-cdn-cache-control"), "max-age=3600");
});
