import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);
const {
  appendHistory,
  compoundEditsOf,
  describeEdit,
  geometryRevertReason,
  historyStateAt,
  moveHistoryCursor,
} = await import("../../src/lib/edit-history.ts");

const empty = { edits: {}, geometryEdits: {}, createdParts: {} };

test("history labels identify geometry intent and reverts", () => {
  const cut = {
    ...empty,
    geometryEdits: {
      "way/1": {
        kind: "hole",
        geometry: { type: "Polygon", coordinates: [] },
      },
    },
  };
  assert.equal(describeEdit(empty, cut), "Cut hole");
  assert.equal(describeEdit(cut, empty), "Revert geometry");
});

test("history labels identify tag edits", () => {
  const tagged = {
    ...empty,
    edits: {
      "way/1": { changed: { height: "12" }, original: {}, updatedAt: 1 },
    },
  };
  assert.equal(describeEdit(empty, tagged), "Edit tags");
  assert.equal(describeEdit(tagged, empty), "Revert tags");
});

test("undo and redo restore a compound tag and geometry state", () => {
  const compound = {
    edits: {
      "way/-1": {
        changed: { "building:part": "yes" },
        original: {},
        updatedAt: 1,
      },
    },
    geometryEdits: {
      "way/1": {
        kind: "add-part",
        geometry: { type: "Polygon", coordinates: [] },
      },
    },
    createdParts: {
      "way/-1": {
        type: "Feature",
        id: "way/-1",
        properties: {},
        geometry: { type: "Polygon", coordinates: [] },
      },
    },
  };
  const document = appendHistory(
    { schemaVersion: 1, entries: [], cursor: 0 },
    compound,
    "entry-1",
    1,
  );

  assert.deepEqual(historyStateAt(document, document.cursor), compound);
  const undone = moveHistoryCursor(document, 0);
  assert.deepEqual(historyStateAt(undone, undone.cursor), empty);
  const redone = moveHistoryCursor(undone, 1);
  assert.deepEqual(historyStateAt(redone, redone.cursor), compound);
});

test("editing after undo truncates the redo branch", () => {
  const first = {
    ...empty,
    edits: {
      "way/1": { changed: { height: "12" }, original: {}, updatedAt: 1 },
    },
  };
  const second = {
    ...empty,
    edits: {
      "way/1": { changed: { height: "14" }, original: {}, updatedAt: 2 },
    },
  };
  const replacement = {
    ...empty,
    edits: {
      "way/1": { changed: { height: "10" }, original: {}, updatedAt: 3 },
    },
  };
  let document = appendHistory({ schemaVersion: 1, entries: [], cursor: 0 }, first, "entry-1", 1);
  document = appendHistory(document, second, "entry-2", 2);
  document = moveHistoryCursor(document, 1);
  document = appendHistory(document, replacement, "entry-3", 3);

  assert.equal(document.entries.length, 2);
  assert.equal(document.entries[1].id, "entry-3");
  assert.deepEqual(historyStateAt(document, document.cursor), replacement);
});

test("a history that starts from an opened changeset undoes back to it", () => {
  const geometry = { type: "Polygon", coordinates: [] };
  const state = {
    ...empty,
    geometryEdits: { "way/1": { kind: "glue", geometry }, "way/2": { kind: "glue", geometry } },
  };
  const compoundEdits = [{ label: "Edit geometry", entities: ["way/1", "way/2"] }];
  const opened = { schemaVersion: 1, base: { state, compoundEdits }, entries: [], cursor: 0 };
  assert.deepEqual(historyStateAt(opened, 0), state);
  assert.match(geometryRevertReason(opened, state, "way/1"), /only Revert all/);

  const edited = appendHistory(opened, empty);
  assert.deepEqual(historyStateAt(moveHistoryCursor(edited, 0), 0), state);
  // Still known after an edit, so saving again keeps it.
  assert.deepEqual(compoundEditsOf(edited).slice(0, 1), compoundEdits);
});

test("a footprint is held by the first edit that changed it with others, and freed by its undo", () => {
  const changed = (...ids) => ({
    ...empty,
    geometryEdits: Object.fromEntries(
      ids.map((id) => [id, { kind: "glue", geometry: { type: "Polygon", coordinates: [] } }]),
    ),
  });
  const start = { schemaVersion: 1, entries: [], cursor: 0 };
  const alone = appendHistory(start, changed("way/1"), "one", 1, "Alone");
  const pair = appendHistory(alone, changed("way/1", "way/2", "way/3"), "two", 2, "Pair");
  const all = appendHistory(pair, changed("way/1", "way/4", "way/5"), "three", 3, "Swap");
  const now = historyStateAt(all, all.cursor);
  assert.equal(geometryRevertReason(all, now, "way/1"), null);
  assert.match(geometryRevertReason(all, now, "way/4"), /“Swap”, which changed 4 footprints/);

  const undone = moveHistoryCursor(all, 2);
  const before = historyStateAt(undone, 2);
  assert.match(geometryRevertReason(undone, before, "way/2"), /“Pair”, which changed 2 footprints/);
  const first = moveHistoryCursor(all, 1);
  assert.equal(geometryRevertReason(first, before, "way/2"), null);
});
