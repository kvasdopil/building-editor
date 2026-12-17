import { alignmentInfo } from "./scene-ground";
import type { BuildingWithParts } from "./buildings";
import { applyEditsToBuilding } from "./edits";
import { renderedRoofSampler } from "./extrude";
import { gatewayRevision, type GatewayBatch } from "./gateway-edits";
import { pointInElement } from "./geometry";
import { levelHeight, verticalExtent } from "./heights";
import type { LidarCloud } from "./lidar";
import { ROOF_SHAPES } from "./part-tags";
import { roofAdviceFor } from "./roof-advice";
import { initializeHippedRoofGeometry } from "./roofs";
import { buildSurfaceGrid, gridToLonLat, type SurfaceGrid } from "./surface-grid";

type Interval = [number, number];
export interface FitInput {
  building: string;
  revision?: string;
  part?: string;
  height?: Interval;
  roofHeight?: Interval;
  shapes?: string[];
  step?: number;
  top?: number;
}

function increments(range: Interval, step: number) {
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    !range.every(Number.isFinite) ||
    range[0] < 0 ||
    range[1] < range[0] ||
    range[1] > 2000
  )
    throw Error("Provide increasing [min,max] ranges in metres from 0 to 2000.");
  const length = Math.floor((range[1] - range[0]) / step + 1e-8) + 1;
  if (length > 2000) throw Error("Narrow the fit range or increase step.");
  return Array.from({ length }, (_, i) => +(range[0] + step * i).toFixed(6));
}

function errors(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return {
    medianErrorM: +((values[mid] + values[values.length - 1 - mid]) / 2).toFixed(4),
    p90ErrorM: +values[Math.ceil(values.length * 0.9) - 1].toFixed(4),
  };
}

/** Score the visible surface over the chosen footprint. Other roofs can cover a lower target. */
export async function fitTags(
  model: BuildingWithParts,
  cloud: LidarCloud,
  input: FitInput,
  signal: AbortSignal,
  /** `grid` over the model's outline and `revision` of `model`, when the caller has them. */
  known: { grid?: SurfaceGrid | null; revision?: string } = {},
) {
  const { building, part = building, step = 0.5, top = 3 } = input;
  const revision = known.revision ?? gatewayRevision(model);
  const target = [model.building, ...model.parts].find((e) => e.id === part);
  if (!target || building !== model.building.id) throw Error("Choose a part of this building.");
  if (input.revision !== undefined && input.revision !== revision)
    throw Error("Stale revision. Read get_building again.");
  if (
    !Number.isFinite(step) ||
    step < 0.01 ||
    step > 100 ||
    !Number.isInteger(top) ||
    top < 1 ||
    top > 20
  )
    throw Error("Use step 0.01–100 m and top 1–20.");
  signal.throwIfAborted();
  const grid =
    known.grid === undefined ? buildSurfaceGrid(cloud, model.building.polygons, true) : known.grid;
  if (!grid) throw Error("No usable LiDAR grid.");
  const { frame, points, ground } = grid;
  const indices: number[] = [];
  for (let i = 0; i < points.count; i++) {
    if (points.classes[i] === 2 || points.zs[i] <= ground + 1) continue;
    if (pointInElement(gridToLonLat(frame, points.us[i], points.vs[i]), target)) indices.push(i);
  }
  if (!indices.length) throw Error("No roof returns over the requested target.");
  // Sample only the target footprint, with the full model still present for occlusion.
  const targetGrid = {
    ...grid,
    points: {
      count: indices.length,
      us: Float32Array.from(indices, (i) => points.us[i]),
      vs: Float32Array.from(indices, (i) => points.vs[i]),
      zs: Float32Array.from(indices, (i) => points.zs[i]),
      classes: Uint8Array.from(indices, (i) => points.classes[i]),
    },
  };
  const skeletonReady = await initializeHippedRoofGeometry();
  const advice = roofAdviceFor(grid, target.polygons, {})?.recommended;
  const { base, top: existing } = verticalExtent(
    target.properties,
    levelHeight(model.building.properties),
    model.building.properties,
  );
  const centre = Number(advice?.height) || existing;
  const shapes = input.shapes ?? [...new Set([advice?.shape || "gabled", "flat", "hipped"])];
  const allowed: readonly string[] = ["flat", ...ROOF_SHAPES];
  if (
    !Array.isArray(shapes) ||
    !shapes.length ||
    shapes.some((s) => !allowed.includes(s)) ||
    new Set(shapes).size !== shapes.length
  )
    throw Error("Use distinct supported roof shapes.");
  const heights = increments(input.height ?? [Math.max(0, centre - 2), centre + 2], step);
  const rises = increments(
    input.roofHeight ?? [
      0,
      Math.min(heights.at(-1) ?? 0, Math.max(6, Number(advice?.roofHeight || 0) + 2)),
    ],
    step,
  );
  const combinations = shapes.flatMap((shape) => {
    const candidates = shape === "flat" ? [0] : rises.filter((rise) => rise > 0);
    const orientations = ["gabled", "gambrel", "round"].includes(shape)
      ? ["along", "across"]
      : [undefined];
    return orientations.flatMap((orientation) =>
      candidates.map((rise) => ({ shape, orientation, rise })),
    );
  });
  if (combinations.length * heights.length > 2000)
    throw Error("Limit the search to 2000 candidates by narrowing ranges or increasing step.");
  const edit = (changed: Record<string, string>) => ({ original: {}, changed, updatedAt: 0 });
  let tested = 0;
  let lastYield = Date.now();
  const score = (shape: string, rise: number, orientation: string | undefined, height: number) => {
    const tags: Record<string, string> = {
      height: String(height),
      "roof:shape": shape,
      "roof:height": String(rise),
    };
    if (orientation || target.properties.roof_orientation)
      tags["roof:orientation"] = orientation ?? "";
    // A skillion falls one way: a mapped slope (numeric or a compass name) stays as it is
    // and is scored as drawn; only a missing one takes the bearing the laser measured.
    // Any other shape has no use for a direction.
    const mapped = target.properties.roof_direction?.trim();
    if (shape !== "skillion") {
      if (mapped) tags["roof:direction"] = "";
    } else if (!mapped && advice?.direction) tags["roof:direction"] = advice.direction;
    const trial = applyEditsToBuilding(model, {
      ...(part === building ? {} : { [building]: edit({ "roof:shape": "" }) }),
      [part]: edit(tags),
    });
    const sample = renderedRoofSampler(trial, targetGrid);
    const predicted = sample();
    const own = model.parts.length ? sample((id) => id === part) : predicted;
    const residuals = [];
    let visible = 0;
    for (let i = 0; i < targetGrid.points.count; i++) {
      if (!Number.isFinite(predicted[i])) continue;
      if (own[i] >= predicted[i] - 0.01) visible++;
      residuals.push(Math.abs(targetGrid.points.zs[i] - ground - predicted[i]));
    }
    if (!visible) return null;
    const operations: GatewayBatch["operations"] = [{ action: "set_tags", id: part, tags }];
    return {
      tags,
      operations,
      ...errors(residuals),
      sampledReturns: residuals.length,
      visibleReturns: visible,
      coverage: residuals.length / indices.length,
      unmatchedReturns: indices.length - residuals.length,
    };
  };
  type Scored = NonNullable<ReturnType<typeof score>>;
  const better = (a: Scored, b: Scored) =>
    b.coverage - a.coverage || a.medianErrorM - b.medianErrorM || a.p90ErrorM - b.p90ErrorM;
  const valid = (height: number, rise: number) =>
    height > base && height > 0 && rise <= height - Math.max(0, base);
  const candidates: Scored[] = [];
  for (const { shape, rise, orientation } of combinations)
    for (const height of heights) {
      if (!valid(height, rise)) continue;
      if (Date.now() - lastYield > 40) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        lastYield = Date.now();
      }
      signal.throwIfAborted();
      tested++;
      const scored = score(shape, rise, orientation, height);
      if (scored) candidates.push(scored);
    }
  candidates.sort(better);
  if (!candidates.length) throw Error("No valid visible roof in the search range.");
  // The side panel's own recommendation, scored like a candidate so it can be applied as is.
  // It reads the ridge, where the search above minimises the typical miss and runs lower.
  let recommended: Scored | undefined;
  const adviceHeight = Number(advice?.height);
  if (advice && adviceHeight > 0) {
    const shape = advice.shape && allowed.includes(advice.shape) ? advice.shape : "flat";
    const rise = shape === "flat" ? 0 : Number(advice.roofHeight) || 0;
    const orientations =
      rise > 0 && ["gabled", "gambrel", "round"].includes(shape)
        ? ["along", "across"]
        : [undefined];
    if (valid(adviceHeight, rise))
      recommended = orientations
        .map((orientation) => score(rise > 0 ? shape : "flat", rise, orientation, adviceHeight))
        .filter((scored) => scored !== null)
        .sort(better)[0];
  }
  return {
    building,
    part,
    revision,
    groundZ: ground,
    ...alignmentInfo(cloud),
    survey: cloud.source,
    skeletonReady,
    advice,
    recommended,
    tested,
    candidates: candidates.slice(0, top),
  };
}
