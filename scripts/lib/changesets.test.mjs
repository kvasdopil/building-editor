import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { BlobPreconditionFailedError } from "@vercel/blob";

register("./ts-hooks.mjs", import.meta.url);
const { blobDocumentStore, diskDocumentStore } =
  await import("../../src/lib/changesets/document-store.ts");
const { changesetStore } = await import("../../src/lib/changesets/changeset-store.ts");
const { readChangesetInput } = await import("../../src/lib/changesets/route.ts");
const { MAX_CHANGESET_BYTES } = await import("../../src/lib/changesets/meta.ts");
const {
  contentBounds,
  contentFingerprint,
  countBuildingChanges,
  countTreeChanges,
  isChangesetContent,
  isEmptyContent,
} = await import("../../src/lib/changesets/content.ts");
const { TreeMode } = await import("../../src/lib/trees/tree-mode.ts");

const square = {
  type: "Polygon",
  coordinates: [
    [
      [18, 59],
      [18.001, 59],
      [18.001, 59.001],
      [18, 59],
    ],
  ],
};

const content = (changes = {}) => ({
  schemaVersion: 1,
  edits: {
    "way/1": { changed: { height: "12" }, original: { height: undefined }, updatedAt: 5 },
  },
  geometryEdits: {
    "way/1": { kind: "slice", geometry: square, movedNodes: [{ from: [18, 59], to: [18, 59.1] }] },
  },
  createdParts: {
    "way/-1": {
      type: "Feature",
      id: "way/-1",
      geometry: square,
      properties: { id: "way/-1", parent_id: "way/1", tags: { "building:part": "yes" } },
    },
  },
  compoundEdits: [{ label: "Slice building", entities: ["way/1", "way/-1"] }],
  trees: {
    accepted: [{ key: "a", lon: 18.01, lat: 59.02, height: 12, crown: 6, confidence: "high" }],
    edits: [{ id: "node/7", height: 14, leaf: null }],
  },
  ...changes,
});

const input = (name = "Block 3", value = content()) => ({
  name,
  summary: { buildings: 4, trees: 3, bounds: [18, 59, 18.01, 59.02] },
  content: value,
});

/** Stands in for the Blob service, conditional writes included. */
function fakeBlob() {
  const stored = new Map();
  let version = 0;
  return {
    stored,
    async get(pathname, options) {
      assert.deepEqual(options, {
        access: "private",
        useCache: false,
        headers: { "accept-encoding": "identity" },
      });
      const entry = stored.get(pathname);
      return entry
        ? {
            statusCode: 200,
            stream: new Blob([entry.text]).stream(),
            // As the service does: a longer document is compressed, and its tag weak.
            blob: { etag: entry.text.length > 1000 ? `W/${entry.etag}` : entry.etag },
          }
        : null;
    },
    async put(pathname, text, options) {
      assert.equal(options.access, "private");
      assert.equal(options.ttlDays, undefined, "saved work must not expire");
      const entry = stored.get(pathname);
      if (options.ifMatch !== undefined) {
        if (entry?.etag !== options.ifMatch) throw new BlobPreconditionFailedError();
      } else if (entry) throw new Error("This blob already exists");
      stored.set(pathname, { text, etag: `"v${++version}"` });
    },
    async del(pathname) {
      stored.delete(pathname);
    },
  };
}

const status = (expected) => (error) => error.status === expected;

/** Run the same behaviour against both stores the app can use. */
async function onEachStore(run) {
  const blob = fakeBlob();
  await run(blobDocumentStore(blob), () => blob.stored.size);
  const root = await mkdtemp(path.join(tmpdir(), "changesets-"));
  try {
    await run(diskDocumentStore(root), async () => {
      const files = await readdir(root, { recursive: true });
      return files.filter((file) => file.endsWith(".json")).length;
    });
  } finally {
    await rm(root, { recursive: true });
  }
}

test("a changeset is saved, listed, opened, saved over and deleted", () =>
  onEachStore(async (documents, documentCount) => {
    const store = changesetStore(documents, "osm/1");
    assert.deepEqual(await store.list(), []);
    const saved = await store.create(input());
    assert.equal(saved.revision, 1);
    assert.deepEqual(await store.list(), [saved]);

    const opened = await store.read(saved.id);
    assert.deepEqual(opened.meta, saved);
    assert.ok(isChangesetContent(opened.content));
    assert.equal(contentFingerprint(opened.content), contentFingerprint(content()));

    const updated = await store.update(saved.id, 1, input("Renamed"));
    assert.equal(updated.revision, 2);
    assert.equal(updated.createdAt, saved.createdAt);
    assert.deepEqual(await store.list(), [updated]);
    assert.equal(await documentCount(), 2, "the index and the latest content only");

    await store.remove(saved.id, 2);
    assert.deepEqual(await store.list(), []);
    assert.equal(await documentCount(), 1);
    await assert.rejects(store.read(saved.id), status(404));
  }));

test("a save or delete over a later save is refused and loses nothing", () =>
  onEachStore(async (documents, documentCount) => {
    const store = changesetStore(documents, "osm/1");
    const { id } = await store.create(input());
    await store.update(id, 1, input("Theirs"));
    await assert.rejects(store.update(id, 1, input("Mine")), status(409));
    await assert.rejects(store.remove(id, 1), status(409));
    assert.equal((await store.read(id)).meta.name, "Theirs");
    assert.equal(await documentCount(), 2);
  }));

test("saves at the same moment all land, and only one over the same revision", () =>
  onEachStore(async (documents, documentCount) => {
    const store = changesetStore(documents, "osm/1");
    const [first] = await Promise.all(["a", "b", "c"].map((name) => store.create(input(name))));
    assert.equal((await store.list()).length, 3);
    const results = await Promise.allSettled([
      store.update(first.id, 1, input("x")),
      store.update(first.id, 1, input("y")),
    ]);
    assert.deepEqual(results.map((result) => result.status).toSorted(), ["fulfilled", "rejected"]);
    assert.equal(await documentCount(), 4, "the refused save leaves no content behind");
  }));

test("one account cannot see or open another's changesets", () =>
  onEachStore(async (documents) => {
    const { id } = await changesetStore(documents, "osm/1").create(input());
    const other = changesetStore(documents, "osm/2");
    assert.deepEqual(await other.list(), []);
    await assert.rejects(other.read(id), status(404));
    await assert.rejects(other.remove(id, 1), status(404));
  }));

test("changesets are still saved and deleted once the list is long", () =>
  onEachStore(async (documents) => {
    const store = changesetStore(documents, "osm/1");
    for (let n = 1; n <= 12; n++) await store.create(input(`Block ${n} between two long streets`));
    const listed = await store.list();
    assert.equal(listed.length, 12);
    await store.remove(listed[0].id, listed[0].revision);
    assert.equal((await store.list()).length, 11);
  }));

test("an unreadable list fails instead of being saved over as empty", async () => {
  const documents = blobDocumentStore(fakeBlob());
  await documents.write("osm/1/index.json", '{"changesets":[{"id":1}]}', null);
  await assert.rejects(changesetStore(documents, "osm/1").create(input()), /not readable/);
});

test("the route takes a named changeset and refuses the rest", async () => {
  const read = (body) =>
    readChangesetInput(
      new Request("http://localhost/", {
        method: "POST",
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  assert.equal((await read({ ...input(" Block 3 "), revision: 2 })).name, "Block 3");
  for (const bad of ["{", [], input(" "), { ...input(), summary: {} }, { ...input(), content: 1 }])
    await assert.rejects(read(bad), status(400));
  await assert.rejects(read("x".repeat(MAX_CHANGESET_BYTES + 1)), status(413));
});

test("only content every reader can rely on is opened", () => {
  assert.ok(isChangesetContent(content()));
  for (const bad of [
    { schemaVersion: 2 },
    { edits: { "new/part-1": content().edits["way/1"] } },
    { edits: { "way/1": { changed: { height: 12 }, original: {}, updatedAt: 1 } } },
    { geometryEdits: { "way/1": { kind: "slice", geometry: { type: "Polygon" } } } },
    { createdParts: { "way/-1": { type: "Feature", geometry: square, properties: {} } } },
    { trees: { accepted: [{ key: "a" }], edits: [] } },
    { trees: undefined },
  ])
    assert.ok(!isChangesetContent(content(bad)), JSON.stringify(bad));
});

test("the counts and the bounds cover buildings and trees", () => {
  // The height, the footprint, and the drawn part with its one tag.
  assert.equal(countBuildingChanges(content()), 4);
  assert.equal(countTreeChanges(content().trees), 3);
  assert.ok(!isEmptyContent(content()));

  const none = { type: "FeatureCollection", features: [] };
  assert.deepEqual(
    contentBounds(content(), none, () => [18.5, 59.5], null),
    [18, 59, 18.5, 59.5],
  );
  // A tree that is not loaded: where the changeset was before still counts.
  assert.deepEqual(
    contentBounds(content(), none, () => null, [17, 58, 17.1, 58.1]),
    [17, 58, 18.01, 59.02],
  );
});

test("the fingerprint follows what would be uploaded and nothing else", () => {
  const same = content();
  same.edits["way/1"].updatedAt = 99;
  same.compoundEdits = [];
  assert.equal(contentFingerprint(same), contentFingerprint(content()));
  const taller = content();
  taller.trees.accepted[0].height = 13;
  assert.notEqual(contentFingerprint(taller), contentFingerprint(content()));
});

test("trees mode hands out its pending changes and takes others in their place", () => {
  const values = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    },
  };
  try {
    const map = { getZoom: () => 0, getSource: () => undefined };
    let state;
    const mode = new TreeMode(
      map,
      15.5,
      () => false,
      (next) => {
        state = next;
      },
    );
    const { trees } = content();
    mode.replacePending({ ...trees, edits: [...trees.edits, { id: "node/8", height: 900 }] });
    assert.equal(state.accepted, 1);
    assert.equal(state.edited, 2);
    const pending = mode.pendingTrees();
    assert.deepEqual(pending.accepted, trees.accepted);
    assert.equal(pending.edits[1].height, 60, "held to the limit a typed height has");
    pending.accepted[0].height = 1;
    assert.equal(mode.pendingTrees().accepted[0].height, 12, "a copy, not the tree itself");

    mode.replacePending({ accepted: [], edits: [] });
    assert.deepEqual(mode.pendingTrees(), { accepted: [], edits: [] });
    assert.ok([...values.values()].every((value) => value === "[]"));
  } finally {
    delete globalThis.window;
  }
});
