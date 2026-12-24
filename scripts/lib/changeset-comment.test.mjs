import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

register("./ts-hooks.mjs", import.meta.url);

// The route reads its session from Next's request scope and reports to
// analytics; neither exists here, so both are replaced with the least they need.
const stubs = {
  "next/headers": `export const cookies = async () => ({
    get: () => ({ value: JSON.stringify({ accessToken: "test" }) }),
  });`,
  "@vercel/analytics/server": "export const track = async () => undefined;",
};
registerHooks({
  resolve: (specifier, context, next) =>
    Object.hasOwn(stubs, specifier)
      ? {
          url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
          shortCircuit: true,
        }
      : next(specifier, context),
});

const { suggestComment } = await import("../../src/lib/osm/changeset-comment.ts");
const { changesetTagIssues, changesetTagLength } =
  await import("../../src/lib/osm/changeset-tags.ts");
const { POST } = await import("../../src/app/api/osm/changeset/route.ts");

/** One modified building per address, plus `created` new parts. */
function suggest(addresses, { created = 58, keys = ["height", "roof:direction"] } = {}) {
  const features = addresses.map(([street, number], index) => ({
    type: "Feature",
    properties: {
      id: `way/${index + 1}`,
      role: "building",
      tags: { building: "yes", "addr:street": street, "addr:housenumber": number },
    },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [index, 0],
          [index + 0.1, 0],
          [index + 0.1, 0.1],
          [index, 0],
        ],
      ],
    },
  }));
  const entries = [
    ...features.map(({ properties }) => ({
      action: "modify",
      ref: properties.id,
      tagChanges: keys.map((key) => ({ key })),
    })),
    ...Array.from({ length: created }, (_, index) => ({
      action: "create",
      ref: `new/${index}`,
      tagChanges: [],
    })),
  ];
  return suggestComment({ entries }, { type: "FeatureCollection", features });
}

const numbers = (street, count) =>
  Array.from({ length: count }, (_, index) => [street, String(index + 1)]);

test("a default that fits lists every address", () => {
  assert.equal(
    suggest([...numbers("Karlaplan", 3), ["Banérgatan", "10"]]),
    "Banérgatan 10\nKarlaplan 1, 2, 3\nAdd 58 building parts\nUpdate height, roof:direction on 4 buildings",
  );
});

test("addresses also come from boundary nodes, those of member ways included", () => {
  const address = (number) => ({ "addr:street": "Karlaplan", "addr:housenumber": number });
  const ring = [
    [0, 0],
    [0.1, 0],
    [0.1, 0.1],
    [0, 0],
  ];
  const feature = {
    type: "Feature",
    properties: {
      id: "relation/1",
      role: "building",
      node_tags: { 1: address("10") },
      member_ways: [{ node_tags: { 2: address("9") } }, {}],
    },
    geometry: { type: "Polygon", coordinates: [ring] },
  };
  const entries = [{ action: "modify", ref: "relation/1", tagChanges: [] }];
  assert.equal(
    suggestComment({ entries }, { type: "FeatureCollection", features: [feature] }),
    "Karlaplan 9, 10\nUpdate 1 building",
  );
});

test("house numbers are cut before streets, and the summary stays", () => {
  const streets = ["Banérgatan", "Karlaplan", "Karlavägen", "Valhallavägen", "Wittstocksgatan"];
  const comment = suggest([...streets.flatMap((s) => numbers(s, 40)), ["Tysta gatan", "7"]]);
  assert.ok(changesetTagLength(comment) <= 255, comment);
  // Nothing more would have fitted: one more number on each cut street is over.
  assert.ok(changesetTagLength(comment) > 255 - streets.length * 4, comment);
  const lines = comment.split("\n");
  for (const street of streets) {
    const line = lines.find((candidate) => candidate.startsWith(street));
    assert.match(line, /^\D+ 1, 2, (\d+, )*…$/);
  }
  assert.ok(lines.includes("Tysta gatan 7"));
  assert.deepEqual(lines.slice(-2), [
    "Add 58 building parts",
    "Update height, roof:direction on 201 buildings",
  ]);
});

test("very many streets end in a count of the ones left out", () => {
  const comment = suggest(
    Array.from({ length: 200 }, (_, index) => [`Street ${String(index).padStart(3, "0")}`, "1"]),
  );
  assert.ok(changesetTagLength(comment) <= 255, comment);
  const lines = comment.split("\n");
  const shown = lines.filter((line) => /^Street \d{3} …$/.test(line)).length;
  assert.ok(shown > 5);
  assert.equal(lines[shown], `… and ${200 - shown} more streets`);
  assert.equal(lines.at(-1), "Update height, roof:direction on 200 buildings");
});

test("no street name or tag key is long enough to break the limit", () => {
  assert.equal(
    suggest([["x".repeat(255), "1"]], { created: 0 }),
    "1 street\nUpdate height, roof:direction on 1 building",
  );
  assert.equal(
    suggest([["Karlaplan", "1"]], { created: 0, keys: ["k".repeat(255)] }),
    "Karlaplan 1\nUpdate 1 building",
  );
});

const checks = (comment, source) => changesetTagIssues({ comment, source }).map((i) => i.check);

test("a comment is counted the way OSM counts it", () => {
  assert.deepEqual(checks("x".repeat(255)), []);
  assert.deepEqual(checks("x".repeat(256)), ["changeset-comment-too-long"]);
  // Characters, not bytes or UTF-16 units.
  assert.deepEqual(checks("å".repeat(255)), []);
  assert.deepEqual(checks("🏠".repeat(255)), []);
  // A line break is one character, and the ends are trimmed before sending.
  assert.deepEqual(checks(`${"x".repeat(127)}\r\n${"x".repeat(127)}`), []);
  assert.deepEqual(checks(`${"x".repeat(127)}\n${"x".repeat(128)}`), [
    "changeset-comment-too-long",
  ]);
  assert.deepEqual(checks(`  ${"x".repeat(255)}\n`), []);
  assert.deepEqual(checks(" ok "), ["changeset-comment-missing"]);
  assert.deepEqual(checks("Add parts", "s".repeat(256)), ["changeset-source-too-long"]);
  assert.match(changesetTagIssues({ comment: "x".repeat(300) })[0].message, /300.*255.*by 45/);
});

test("the server refuses an unusable comment or source without asking OSM", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response("stopped by the test", { status: 400 });
  });
  const post = async (comment, source) => {
    const plan = { nodes: [{}], ways: [], relations: [], deletions: [], entries: [] };
    const response = await POST(
      new Request("http://localhost/api/osm/changeset", {
        method: "POST",
        body: JSON.stringify({ plan, comment, source }),
      }),
    );
    return { status: response.status, error: (await response.json()).error };
  };
  for (const [comment, source, message] of [
    ["x".repeat(256), "", /comment is 256 characters/],
    ["ok", "", /needs a comment/],
    ["Add parts", "s".repeat(256), /source is 256 characters/],
  ]) {
    const { status, error } = await post(comment, source);
    assert.equal(status, 400);
    assert.match(error, message);
  }
  assert.equal(requests, 0);
  // A comment at the limit gets through to the (stubbed) first request.
  assert.equal((await post("x".repeat(255), "")).error, "stopped by the test");
  assert.equal(requests, 1);
});
