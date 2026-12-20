import { register } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

register("./ts-hooks.mjs", import.meta.url);

const { TreeDetector } = await import("../../src/lib/trees/detector.ts");

/** A worker that records what it is sent and answers only when told to. */
function stubWorker() {
  const listeners = { message: [], error: [], messageerror: [] };
  return {
    sent: [],
    terminated: false,
    postMessage(message) {
      this.sent.push(message);
    },
    addEventListener(type, listener) {
      listeners[type].push(listener);
    },
    terminate() {
      this.terminated = true;
    },
    emit(type, data) {
      for (const listener of listeners[type]) listener({ data });
    },
  };
}

const REQUEST = { url: "/tile", bounds: [0, 0, 1, 1], buildings: [], woods: [], mappedTrees: [] };
const FOUND = { trees: [{ key: "a" }], covered: true };
const never = () => assert.fail("the main thread search was not expected");

test("a reply settles the search it answers, whatever the order", async () => {
  const worker = stubWorker();
  const detector = new TreeDetector(() => worker, never);
  const first = detector.search({ ...REQUEST, url: "/one" });
  const second = detector.search({ ...REQUEST, url: "/two" });
  assert.deepEqual(
    worker.sent.map(({ request }) => request.url),
    ["/one", "/two"],
  );
  worker.emit("message", { id: worker.sent[1].id, result: null });
  worker.emit("message", { id: worker.sent[0].id, result: FOUND });
  assert.equal(await second, null);
  assert.deepEqual(await first, FOUND);
});

for (const failure of ["error", "messageerror"]) {
  test(`after a worker ${failure} its searches and later ones run on the main thread`, async () => {
    const workers = [];
    const inline = [];
    const detector = new TreeDetector(
      () => {
        workers.push(stubWorker());
        return workers.at(-1);
      },
      async (request) => {
        inline.push(request.url);
        return FOUND;
      },
    );
    const held = detector.search({ ...REQUEST, url: "/held" });
    workers[0].emit(failure);
    assert.deepEqual(await held, FOUND);
    assert.equal(workers[0].terminated, true);
    assert.deepEqual(await detector.search({ ...REQUEST, url: "/later" }), FOUND);
    assert.deepEqual(inline, ["/held", "/later"]);
    assert.equal(workers.length, 1, "a failed worker is not started again");
  });
}

test("without a worker every search runs on the main thread", async () => {
  let asked = 0;
  const detector = new TreeDetector(
    () => {
      asked++;
      return null;
    },
    async () => FOUND,
  );
  assert.deepEqual(await detector.search(REQUEST), FOUND);
  assert.deepEqual(await detector.search(REQUEST), FOUND);
  assert.equal(asked, 1);
});

test("stopping ends the worker and resolves what was out to null", async () => {
  const worker = stubWorker();
  const detector = new TreeDetector(() => worker, never);
  const out = detector.search(REQUEST);
  detector.stop();
  assert.equal(await out, null);
  assert.equal(worker.terminated, true);
  assert.equal(await detector.search(REQUEST), null);
});

const { searchTile } = await import("../../src/lib/trees/search-tile.ts");
const { emptyTile, encodeTile } = await import("../../src/lib/lidar-format.ts");

/** Run `body` with `fetch` answering every request the given way. */
async function withFetch(answer, body) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => answer();
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
  }
}

test("a tile that cannot be read is null, to be asked for again", async () => {
  assert.equal(
    await withFetch(
      () => new Response("", { status: 502 }),
      () => searchTile(REQUEST),
    ),
    null,
  );
  assert.equal(
    await withFetch(
      () => {
        throw new Error("offline");
      },
      () => searchTile(REQUEST),
    ),
    null,
  );
});

test("a tile without points is searched and uncovered", async () => {
  const result = await withFetch(
    () => new Response(emptyTile()),
    () => searchTile(REQUEST),
  );
  assert.deepEqual(result, { trees: [], covered: false });
});

test("a tile the detector throws on counts as searched, with no trees", async () => {
  const warn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args);
  try {
    const bytes = encodeTile(
      { lon: [0.5], lat: [0.5], z: [10], colour: [0], classification: [1] },
      [0, 0, 1, 1],
      1,
    );
    const result = await withFetch(
      () => new Response(bytes),
      () => searchTile({ ...REQUEST, bounds: null }),
    );
    assert.deepEqual(result, { trees: [], covered: true });
    assert.equal(warned.length, 1);
  } finally {
    console.warn = warn;
  }
});
