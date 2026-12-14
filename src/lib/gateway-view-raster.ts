import { Vector3, type Box3, type BufferAttribute } from "three";
import type { Rgb, Surface } from "./gateway-view-geometry";
import { comparisonPng } from "./gateway-view-png";

const PANEL = 360;
const PADDING = 22;
const HEADER = 23;
const GUTTER = 5;
const MAX_PIXELS_TESTED = 16_000_000;

const background: Rgb = [21, 27, 38];
const edgeColour: Rgb = [40, 47, 60];
const labelColour: Rgb = [201, 216, 233];
const nearColour: Rgb = [115, 245, 234];
const behindColour: Rgb = [183, 125, 214];
const lowColour: Rgb = [77, 146, 205];
const highColour: Rgb = [250, 220, 111];

// Keeping the labels in the pixels makes exported images self-identifying.
const letters = {
  A: [14, 17, 17, 31, 17, 17, 17],
  D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31],
  I: [31, 4, 4, 4, 4, 4, 31],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 17, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  R: [30, 17, 17, 30, 20, 18, 17],
  V: [17, 17, 17, 17, 17, 10, 4],
  Y: [17, 17, 10, 4, 4, 4, 4],
} as const;

const labels = ["MODEL", "LIDAR", "OVERLAY"] as const;

export const panelLayout = labels.map((label, index) => ({
  name: label.toLowerCase(),
  x: index * (PANEL + GUTTER),
  y: HEADER,
  width: PANEL,
  height: PANEL,
}));

export const colours = {
  points: { low: lowColour, high: highColour },
  overlay: { visible: nearColour, occluded: behindColour },
};

export interface Camera {
  bearingDeg: number;
  elevationDeg: number;
}

function basis({ bearingDeg, elevationDeg }: Camera) {
  if (elevationDeg === 90) {
    return { right: new Vector3(1, 0, 0), up: new Vector3(0, 0, -1), eye: new Vector3(0, 1, 0) };
  }
  const bearing = (bearingDeg * Math.PI) / 180;
  const elevation = (elevationDeg * Math.PI) / 180;
  const right = new Vector3(-Math.cos(bearing), 0, -Math.sin(bearing));
  const eye = new Vector3(
    Math.sin(bearing) * Math.cos(elevation),
    Math.sin(elevation),
    -Math.cos(bearing) * Math.cos(elevation),
  );
  return { right, up: eye.clone().cross(right), eye };
}

/** A common isotropic scale across every panel and direction, including when a subset is requested. */
export function metresPerPixel(bounds: Box3, cameras: readonly Camera[]) {
  const size = bounds.getSize(new Vector3());
  let span = 1;
  for (const camera of cameras) {
    const { right, up } = basis(camera);
    const extent = ({ x, y, z }: Vector3) =>
      Math.abs(x) * size.x + Math.abs(y) * size.y + Math.abs(z) * size.z;
    span = Math.max(span, extent(right), extent(up));
  }
  return span / (PANEL - 2 * PADDING);
}

function projection(camera: Camera, centre: Vector3, metresPerPixel: number) {
  const { right, up, eye } = basis(camera);
  return (point: Vector3) => {
    const local = point.clone().sub(centre);
    return new Vector3(
      PANEL / 2 + local.dot(right) / metresPerPixel,
      PANEL / 2 - local.dot(up) / metresPerPixel,
      local.dot(eye),
    );
  };
}

type Project = ReturnType<typeof projection>;

function vertex(positions: BufferAttribute, i: number) {
  return new Vector3(positions.getX(i), positions.getY(i), positions.getZ(i));
}

function fillView() {
  const pixels = new Uint8Array(PANEL * PANEL * 3);
  for (let i = 0; i < pixels.length; i += 3) pixels.set(background, i);
  return pixels;
}

function area(a: Vector3, b: Vector3, x: number, y: number) {
  return (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
}

function shade(a: Vector3, b: Vector3, c: Vector3, color: Rgb) {
  const normal = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
  const light = 0.62 + 0.38 * Math.abs(normal.x * 0.4 + normal.y * 0.88 - normal.z * 0.25);
  return color.map((n) => Math.round(n * light));
}

function modelView(surfaces: Surface[], edges: BufferAttribute[], project: Project, scale: number) {
  const pixels = fillView();
  const depth = new Float32Array(PANEL * PANEL).fill(-Infinity);
  let budget = MAX_PIXELS_TESTED;
  for (const { positions, indices, first, count, color } of surfaces) {
    const read = (i: number) => vertex(positions, indices ? indices.getX(i) : i);
    for (let i = first; i + 2 < first + count; i += 3) {
      const corners = [read(i), read(i + 1), read(i + 2)] as const;
      const [a, b, c] = corners.map(project);
      const signedArea = area(a, b, c.x, c.y);
      if (Math.abs(signedArea) < 1e-8) continue;
      const left = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x)));
      const right = Math.min(PANEL - 1, Math.ceil(Math.max(a.x, b.x, c.x)));
      const top = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y)));
      const bottom = Math.min(PANEL - 1, Math.ceil(Math.max(a.y, b.y, c.y)));
      budget -= (right - left + 1) * (bottom - top + 1);
      if (budget < 0) throw Error("Building exceeds the comparison raster limit.");
      const rgb = shade(...corners, color);
      for (let y = top; y <= bottom; y++) {
        for (let x = left; x <= right; x++) {
          const u = area(b, c, x + 0.5, y + 0.5) / signedArea;
          const v = area(c, a, x + 0.5, y + 0.5) / signedArea;
          const w = 1 - u - v;
          if (u < -1e-7 || v < -1e-7 || w < -1e-7) continue;
          const z = a.z * u + b.z * v + c.z * w;
          const pixel = y * PANEL + x;
          if (z <= depth[pixel]) continue;
          depth[pixel] = z;
          pixels.set(rgb, pixel * 3);
        }
      }
    }
  }
  for (const positions of edges) {
    for (let i = 0; i + 1 < positions.count; i += 2) {
      const a = project(vertex(positions, i));
      const b = project(vertex(positions, i + 1));
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y))));
      budget -= steps;
      if (budget < 0) throw Error("Building exceeds the comparison raster limit.");
      for (let j = 0; j <= steps; j++) {
        const t = j / steps;
        const x = Math.floor(a.x + (b.x - a.x) * t);
        const y = Math.floor(a.y + (b.y - a.y) * t);
        if (x < 0 || y < 0 || x >= PANEL || y >= PANEL) continue;
        const pixel = y * PANEL + x;
        if (a.z + (b.z - a.z) * t >= depth[pixel] - 1.4 * scale) pixels.set(edgeColour, pixel * 3);
      }
    }
  }
  return { pixels, depth };
}

function surveyViews(
  points: Vector3[],
  project: Project,
  scale: number,
  spacing: number,
  heights: { lowM: number; highM: number },
  model: ReturnType<typeof modelView>,
) {
  const lidar = fillView();
  const overlay = model.pixels.map((value, i) =>
    Math.round(value * 0.58 + background[i % 3] * 0.42),
  );
  const depth = new Float32Array(PANEL * PANEL).fill(-Infinity);
  const radius = Math.max(1, Math.min(3, Math.round(spacing / scale / 3)));
  const range = heights.highM - heights.lowM || 1;
  for (const point of points) {
    const { x, y, z } = project(point);
    const px = Math.floor(x);
    const py = Math.floor(y);
    if (px < 0 || py < 0 || px >= PANEL || py >= PANEL) continue;
    const fraction = Math.max(0, Math.min(1, (point.y - heights.lowM) / range));
    const colour = lowColour.map((low, i) => Math.round(low + fraction * (highColour[i] - low)));
    const occluded = z < model.depth[py * PANEL + px] - Math.max(scale * 1.4, 0.12);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const column = px + dx;
        const row = py + dy;
        if (column < 0 || row < 0 || column >= PANEL || row >= PANEL) continue;
        const at = row * PANEL + column;
        if (z <= depth[at]) continue;
        depth[at] = z;
        lidar.set(colour, at * 3);
        overlay.set(occluded ? behindColour : nearColour, at * 3);
      }
    }
  }
  return [lidar, overlay] as const;
}

function triptych(panels: Uint8Array[]) {
  const width = PANEL * labels.length + GUTTER * (labels.length - 1);
  const height = PANEL + HEADER;
  const rgb = new Uint8Array(width * height * 3);
  panels.forEach((panel, i) => {
    const { x, y } = panelLayout[i];
    for (let row = 0; row < PANEL; row++) {
      rgb.set(panel.subarray(row * PANEL * 3, (row + 1) * PANEL * 3), ((row + y) * width + x) * 3);
    }
    const label = labels[i];
    const first = x + Math.floor((PANEL - label.length * 12) / 2);
    for (let c = 0; c < label.length; c++) {
      const glyph = Object.entries(letters).find(([key]) => key === label[c])?.[1];
      if (!glyph) continue;
      for (let row = 0; row < 14; row++) {
        for (let col = 0; col < 10; col++) {
          if (glyph[row >> 1] & (1 << (4 - (col >> 1)))) {
            rgb.set(labelColour, ((row + 5) * width + first + c * 12 + col) * 3);
          }
        }
      }
    }
  });
  return { width, height, png: comparisonPng(rgb, width, height) };
}

interface RenderOptions {
  surfaces: Surface[];
  edges: BufferAttribute[];
  points: Vector3[];
  centre: Vector3;
  scale: number;
  spacing: number;
  heights: { lowM: number; highM: number };
}

export function rasterComparison(
  camera: Camera,
  { surfaces, edges, points, centre, scale, spacing, heights }: RenderOptions,
) {
  const project = projection(camera, centre, scale);
  const model = modelView(surfaces, edges, project, scale);
  const [lidar, overlay] = surveyViews(points, project, scale, spacing, heights, model);
  return triptych([model.pixels, lidar, overlay]);
}
