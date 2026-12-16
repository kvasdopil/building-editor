import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { inflateSync } from "node:zlib";

register("./ts-hooks.mjs", import.meta.url);
const { surfaceGrids } = await import("../../src/lib/gateway-analysis.ts");
const { renderComparison } = await import("../../src/lib/gateway-view.ts");

const reference = {
  building: {
    id: "way/15",
    properties: { height: 10, roof_shape: "gabled", roof_height: 4 },
    polygons: [
      {
        outer: [
          [0, 0],
          [16, 0],
          [16, 10],
          [0, 10],
          [0, 0],
        ].map(toDegrees),
        holes: [],
      },
    ],
  },
  parts: [],
};

function toDegrees([x, y]) {
  return [x / 111320, y / 111320];
}

function makeCloud() {
  const points = [];
  for (let x = 1; x < 16; x += 0.4) {
    for (let y = 0.4; y < 10; y += 0.4) {
      points.push([x, y, 10 - 0.8 * Math.abs(y - 5), 6]);
    }
  }
  for (let i = 0; i < 30; i++) points.push([i / 2, -0.5, 0, 2]);
  points.push([2, 4, 3, 6], [14, 6, 11, 6], [2, -0.5, 3, 6]);
  points.push([2, 2, 90, 5], [2, 23, 80, 6]);
  const degrees = points.map(toDegrees);
  return {
    count: points.length,
    lon: Float64Array.from(degrees, ([x]) => x),
    lat: Float64Array.from(degrees, ([, y]) => y),
    z: Float32Array.from(points, ([, , height]) => height + 50),
    classes: Uint8Array.from(points, ([, , , cls]) => cls),
    colours: new Float32Array(points.length * 3),
    surveys: new Uint8Array(points.length),
    groundZ: 45,
    spacing: 0.4,
    source: "Stockholm 2023",
  };
}

function decode({ width, height, png }) {
  assert.match(png, /^data:image\/png;base64,/u);
  const bytes = Buffer.from(png.split(",")[1], "base64");
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(bytes.readUInt32BE(16), width);
  assert.equal(bytes.readUInt32BE(20), height);
  const image = inflateSync(bytes.subarray(41, 41 + bytes.readUInt32BE(33)));
  const stride = width * 3 + 1;
  assert.equal(image.length, stride * height);
  return { image, stride };
}

function panelData(view, panel) {
  const { image, stride } = decode(view);
  const pixels = Buffer.alloc(panel.width * panel.height * 3);
  for (let y = 0; y < panel.height; y++) {
    const offset = (y + panel.y) * stride + 1 + panel.x * 3;
    image.copy(pixels, y * panel.width * 3, offset, offset + panel.width * 3);
  }
  return pixels;
}

const cloud = makeCloud();
const context = {
  reference,
  model: reference,
  revision: "test-revision",
  refs: {},
  cloud,
  grid: surfaceGrids(cloud),
  signal: new AbortController().signal,
};
const input = { building: reference.building.id };

function containsColour(pixels, colour) {
  for (let i = 0; i < pixels.length; i += 3) {
    if (pixels[i] === colour[0] && pixels[i + 1] === colour[1] && pixels[i + 2] === colour[2])
      return true;
  }
  return false;
}

test("comparison renders a deterministic aligned PNG for plan and each cardinal sightline", async () => {
  const result = await renderComparison(context, input);
  assert.deepEqual(
    result.views.map(({ name, bearingDeg, elevationDeg }) => [name, bearingDeg, elevationDeg]),
    [
      ["top", 0, 90],
      ["north", 0, 35],
      ["east", 90, 35],
      ["south", 180, 35],
      ["west", 270, 35],
    ],
  );
  assert.equal(result.groundZ, 45);
  assert.equal(result.groundMethod, "cloud_ground_fallback");
  assert.equal(result.legend.lidar.highM, 16);
  assert.equal(result.evidence.returns, cloud.count - 32);
  assert.equal(result.evidence.displayedReturns, result.evidence.returns);
  assert.equal(new Set(result.views.map((view) => view.metresPerPixel)).size, 1);
  assert.equal(new Set(result.views.map((view) => view.png)).size, 5);
  for (const view of result.views) decode(view);
  const [top, , east] = result.views;
  const subset = await renderComparison(context, { ...input, views: ["east", "top"] });
  assert.deepEqual(subset.views, [east, top]);
});

test("roof geometry changes the model and overlay while identical evidence keeps its pixels", async () => {
  const flat = { ...reference, building: { ...reference.building, properties: { height: 10 } } };
  const request = { ...input, views: ["top", "east"] };
  const gable = await renderComparison(context, request);
  const staged = await renderComparison(
    { ...context, model: flat, refs: { trial: "way/15" } },
    request,
  );
  assert.deepEqual(staged.refs, { trial: "way/15" });
  assert.deepEqual(gable.evidence, staged.evidence);
  assert.deepEqual(gable.frame, staged.frame);
  const [model, lidar, overlay] = gable.legend.panels;
  for (const [i, view] of gable.views.entries()) {
    assert.notDeepEqual(panelData(view, model), panelData(staged.views[i], model));
    assert.deepEqual(panelData(view, lidar), panelData(staged.views[i], lidar));
    assert.notDeepEqual(panelData(view, overlay), panelData(staged.views[i], overlay));
  }
  const topOverlay = panelData(gable.views[0], overlay);
  assert.ok(containsColour(topOverlay, gable.legend.overlay.visible));
  assert.ok(containsColour(topOverlay, gable.legend.overlay.occluded));
});

test("comparison rejects invalid views and honors cancellation", async () => {
  for (const views of [[], ["north", "north"], ["front"], null]) {
    await assert.rejects(
      renderComparison(context, { ...input, views }),
      /Choose distinct comparison views/u,
    );
  }
  await assert.rejects(renderComparison({ ...context, signal: AbortSignal.abort() }, input), {
    name: "AbortError",
  });
});
