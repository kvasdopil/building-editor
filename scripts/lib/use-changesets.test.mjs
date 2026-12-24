import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./ts-hooks.mjs", import.meta.url);
const { useChangesets } = await import("../../src/lib/changesets/use-changesets.ts");
const { EMPTY_CONTENT, countTreeChanges } = await import("../../src/lib/changesets/content.ts");

const withTrees = (...keys) => ({
  ...EMPTY_CONTENT,
  trees: {
    accepted: keys.map((key) => ({
      key,
      lon: 18,
      lat: 59,
      height: 9,
      crown: 4,
      confidence: "high",
    })),
    edits: [],
  },
});

/** The hook over a small server in memory; rendered once, so only its refs carry state. */
function setup(t) {
  const server = new Map();
  const editor = { content: EMPTY_CONTENT };
  let ids = 0;
  const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
  t.mock.method(globalThis, "fetch", async (url, { method = "GET", body } = {}) => {
    const [, id, revision] = /^\/api\/changesets(?:\/([^?]+))?(?:\?revision=(\d+))?$/.exec(url);
    if (!id && method === "GET")
      return answer({ changesets: [...server.values()].map(({ meta }) => meta) });
    const held = server.get(id);
    if (id && !held) return answer({ error: "gone" }, 404);
    if (method === "GET") return answer({ changeset: held.meta, content: held.content });
    const sent = body ? JSON.parse(body) : { revision: Number(revision) };
    if (held && sent.revision !== held.meta.revision) return answer({ error: "later" }, 409);
    if (method === "DELETE") {
      server.delete(id);
      return answer({ deleted: true });
    }
    const meta = {
      ...sent.summary,
      id: id ?? `c${++ids}`,
      name: sent.name,
      revision: (held?.meta.revision ?? 0) + 1,
      createdAt: 1,
      updatedAt: 2,
    };
    server.set(meta.id, { meta, content: sent.content });
    return answer({ changeset: meta });
  });
  let api;
  function Page() {
    api = useChangesets({
      account: 1,
      listing: false,
      capture: () => ({
        content: editor.content,
        summary: { buildings: 0, trees: countTreeChanges(editor.content.trees), bounds: null },
      }),
      apply: (content) => {
        editor.content = content;
      },
    });
    return null;
  }
  renderToStaticMarkup(createElement(Page));
  return { api, editor, server };
}

test("an agent saves, clears and opens without losing unsaved changes", async (t) => {
  const { api, editor } = setup(t);
  const { tools } = api;
  await assert.rejects(tools.save("Empty"), /Nothing is pending/);
  editor.content = withTrees("a");
  await assert.rejects(tools.save(), /Give a name/);
  await assert.rejects(tools.close(false), /not saved/);

  const { id } = await tools.save("Park");
  assert.equal((await tools.list()).pending.unsaved, false);
  // Straight after, before any render: over the one just saved, at its revision.
  editor.content = withTrees("a", "b");
  assert.equal((await tools.list()).pending.unsaved, true);
  await assert.rejects(tools.open(id, false), /not saved/);
  assert.equal(editor.content.trees.accepted.length, 2);
  assert.equal((await tools.save()).revision, 2);

  await tools.close(false);
  assert.deepEqual(editor.content, EMPTY_CONTENT);
  assert.equal((await tools.list()).open, null);
  await tools.open(id, false);
  assert.equal(editor.content.trees.accepted.length, 2);
  assert.equal((await tools.list()).open.id, id);
});

test("changes whose changeset was deleted elsewhere count as unsaved", async (t) => {
  const { api, editor, server } = setup(t);
  editor.content = withTrees("a");
  await api.tools.save("Park");
  server.clear();
  await assert.rejects(api.tools.close(false), /not saved/);
  await api.tools.close(true);
  assert.deepEqual(editor.content, EMPTY_CONTENT);
});

test("an upload leaves the open changeset with what was not sent, then deletes it", async (t) => {
  const { api, editor, server } = setup(t);
  editor.content = withTrees("a", "b");
  const { id } = await api.tools.save("Park");
  editor.content = withTrees("b");
  assert.match(await api.afterUpload(), /only what was not uploaded/);
  assert.equal(server.get(id).content.trees.accepted.length, 1);
  editor.content = EMPTY_CONTENT;
  assert.match(await api.afterUpload(), /no longer saved/);
  assert.equal(server.size, 0);
  assert.equal(await api.afterUpload(), null, "nothing is open any more");
});

test("two requests at once are refused rather than mixed", async (t) => {
  const { api, editor, server } = setup(t);
  editor.content = withTrees("a");
  const first = api.tools.save("One");
  await assert.rejects(api.tools.save("Two"), /still running/);
  await first;
  assert.equal(server.size, 1);
});

test("an upload waits for a running save, then updates what it saved", async (t) => {
  const { api, editor, server } = setup(t);
  editor.content = withTrees("a");
  const { id } = await api.tools.save("Park");

  // The save takes both trees; one is uploaded before it is through.
  editor.content = withTrees("a", "b");
  const saving = api.tools.save();
  editor.content = withTrees("b");
  const updating = api.afterUpload();
  assert.equal((await saving).revision, 2);
  assert.match(await updating, /only what was not uploaded/);
  assert.equal(server.get(id).meta.revision, 3);
  assert.deepEqual(
    server.get(id).content.trees.accepted.map(({ key }) => key),
    ["b"],
  );
});

test("an upload also updates a changeset that was still being saved for the first time", async (t) => {
  const { api, editor, server } = setup(t);
  editor.content = withTrees("a");
  const saving = api.tools.save("Park");
  editor.content = EMPTY_CONTENT;
  const updating = api.afterUpload();
  await saving;
  assert.match(await updating, /no longer saved/);
  assert.equal(server.size, 0);
});

test("an upload goes ahead when the save it waited for fails", async (t) => {
  const { api, editor, server } = setup(t);
  editor.content = withTrees("a", "b");
  const { id } = await api.tools.save("Park");
  const failing = api.tools.remove(id, 9);
  editor.content = withTrees("b");
  const updating = api.afterUpload();
  await assert.rejects(failing, /later/);
  assert.match(await updating, /only what was not uploaded/);
  assert.equal(server.get(id).content.trees.accepted.length, 1);
});
