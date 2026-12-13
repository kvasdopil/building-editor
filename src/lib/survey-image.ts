import type { BuildingElement } from "./buildings";
import type { Layout } from "./gateway-survey";
import { boundsOverlap, elementBounds } from "./geometry";
import { lonLatToGrid } from "./surface-grid";

const RESIDUAL_LIMIT_M = 3;

/** Positive means the survey is higher than the model. Both heatmaps share the same scale. */
export function residualColour(metres: number): [number, number, number] {
  const shade = Math.round(240 - 180 * Math.min(1, Math.abs(metres) / RESIDUAL_LIMIT_M));
  return metres < 0 ? [shade, shade, 240] : [240, shade, shade];
}

export type Overlay = "none" | "outlines" | "parts";
export function surveyImage(
  layout: Layout,
  values: (number | null)[],
  elements: BuildingElement[],
  overlay: Overlay,
  residual = false,
) {
  if (!["none", "outlines", "parts"].includes(overlay))
    throw Error("Choose none, outlines or parts.");
  const { columns, rows, cellM, frame, bbox } = layout;
  let min = Infinity,
    max = -Infinity;
  for (const z of values)
    if (z !== null) {
      min = Math.min(z, min);
      max = Math.max(z, max);
    }
  if (residual) {
    min = -RESIDUAL_LIMIT_M;
    max = RESIDUAL_LIMIT_M;
  }
  if (!Number.isFinite(min)) throw Error("No measured cells in this area.");
  const scale = Math.min(8, Math.max(1, Math.floor(1280 / Math.max(rows, columns))));
  const width = columns * scale,
    height = rows * scale;
  const gridM = (100 * cellM) / scale;
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000].find((n) => n >= gridM) ?? 2000;
  const legend = {
    minM: min,
    maxM: max,
    gridM: step,
    scale,
    missing: "dark",
    unit: residual ? "survey minus model (m)" : "elevation (m)",
  };
  if (typeof document === "undefined") return { png: null, legend };
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(300, width);
  canvas.height = height + 42;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("Canvas unavailable.");
  const colour = (t: number) => {
    if (!residual) return "hsl(" + (1 - t) * 235 + " 80% " + (40 + t * 20) + "%)";
    return "rgb(" + residualColour(min + t * (max - min)).join(",") + ")";
  };
  ctx.fillStyle = "#151927";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const palette = Array.from({ length: 257 }, (_, i) => colour(i / 256));
  for (const [i, z] of values.entries()) {
    if (z === null) continue;
    ctx.fillStyle =
      palette[Math.round(256 * Math.max(0, Math.min(1, (z - min) / (max - min || 1))))];
    ctx.fillRect((i % columns) * scale, Math.floor(i / columns) * scale, scale, scale);
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  ctx.strokeStyle = "rgba(255,255,255,0.2)";
  ctx.beginPath();
  for (
    let px = (step / cellM) * scale;
    px < Math.max(width, height);
    px += (step / cellM) * scale
  ) {
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
    ctx.moveTo(0, px);
    ctx.lineTo(width, px);
  }
  ctx.stroke();
  if (overlay !== "none")
    for (const element of elements) {
      const part = element.properties.role === "part";
      if ((part && overlay !== "parts") || !boundsOverlap(bbox, elementBounds(element))) continue;
      ctx.beginPath();
      for (const polygon of element.polygons)
        for (const ring of [polygon.outer, ...polygon.holes]) {
          ring.forEach(([lon, lat], i) => {
            const [u, v] = lonLatToGrid(frame, lon, lat);
            const x = (u * scale) / cellM,
              y = (-v * scale) / cellM;
            if (!i) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.closePath();
        }
      ctx.lineWidth = part ? 2 : 3;
      ctx.strokeStyle = "#151927";
      ctx.stroke();
      ctx.lineWidth = part ? 0.8 : 1.5;
      ctx.strokeStyle = part ? "#ffd98b" : "white";
      ctx.stroke();
    }
  ctx.restore();
  const bar = canvas.width - 16;
  for (let i = 0; i < bar; i++) {
    ctx.fillStyle = colour(i / bar);
    ctx.fillRect(8 + i, height + 6, 1, 8);
  }
  ctx.fillStyle = "white";
  ctx.font = "12px sans-serif";
  ctx.fillText(min.toFixed(1), 8, height + 31);
  ctx.textAlign = "right";
  ctx.fillText(max.toFixed(1), canvas.width - 8, height + 31);
  ctx.textAlign = "center";
  ctx.fillText(
    legend.unit + " · " + step + " m grid",
    canvas.width / 2,
    height + 31,
    canvas.width - 105,
  );
  return { png: canvas.toDataURL("image/png"), legend };
}
