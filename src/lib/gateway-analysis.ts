import type { BuildingWithParts, Footprint } from "./buildings";
import { applyEditsToBuilding } from "./edits";
import { resolveRef, type GatewayOperation } from "./gateway-edits";
import { evaluateGatewayModel, type EvaluationOptions } from "./gateway-evaluation";
import { fitTags, type FitInput } from "./gateway-fit";
import { MAX_FIT_PARTS } from "./gateway-limits";
import type { LidarCloud } from "./lidar";
import { roofAdviceFor } from "./roof-advice";
import { initializeHippedRoofGeometry } from "./roofs";
import { buildSurfaceGrid, type SurfaceGrid } from "./surface-grid";

/** One request's surface grids: each outline is gridded once, however many tools score it. */
export function surfaceGrids(cloud: LidarCloud) {
  const grids = new Map<string, SurfaceGrid | null>();
  return (polygons: Footprint[]) => {
    const key = JSON.stringify(polygons);
    if (!grids.has(key)) grids.set(key, buildSurfaceGrid(cloud, polygons, true));
    return grids.get(key) ?? null;
  };
}

export interface Analysis {
  reference: BuildingWithParts;
  model: BuildingWithParts;
  revision: string;
  refs: Record<string, string>;
  cloud: LidarCloud;
  originalCloud: () => Promise<LidarCloud>;
  grid: ReturnType<typeof surfaceGrids>;
  signal: AbortSignal;
  stage: (operations: GatewayOperation[]) => {
    model: BuildingWithParts;
    created: string[];
    refs: Record<string, string>;
  };
}
export type FitRequest = FitInput & { parts?: string[]; operations?: GatewayOperation[] };
export async function fitProposal(
  { model, revision, refs, cloud, grid, signal, stage }: Analysis,
  input: FitRequest,
) {
  const { parts, part, operations = [], ...options } = input;
  const targets = parts ?? [part ?? input.building];
  if (
    (parts !== undefined && part !== undefined) ||
    !Array.isArray(targets) ||
    !targets.length ||
    targets.length > MAX_FIT_PARTS ||
    targets.some((t) => typeof t !== "string")
  )
    throw Error(`Provide part or 1–${MAX_FIT_PARTS} distinct parts.`);
  const named = new Map(Object.entries(refs));
  const ids = targets.map((t) => resolveRef(named, t));
  if (new Set(ids).size !== ids.length) throw Error("Provide distinct parts.");
  const known = { grid: grid(model.building.polygons), revision };
  const fits = [];
  for (const [i, id] of ids.entries()) {
    const result = await fitTags(
      model,
      cloud,
      { ...options, revision: undefined, part: id },
      signal,
      known,
    );
    const staged = <T extends { tags: Record<string, string> }>(c: T) => {
      const tags: GatewayOperation = { action: "set_tags", id: targets[i], tags: c.tags };
      return { ...c, operations: parts ? [tags] : [...operations, tags] };
    };
    const { recommended } = result;
    fits.push({
      ...result,
      part: targets[i],
      recommended: recommended && staged(recommended),
      candidates: result.candidates.map(staged),
    });
  }
  // Staging only validates the combined operations; it throws if they cannot apply.
  if (!parts) {
    if (operations.length) stage(fits[0].candidates[0].operations);
    return fits[0];
  }
  const best = [...operations, ...fits.flatMap((f) => f.candidates[0].operations)];
  stage(best);
  return { building: input.building, revision, refs, fits, operations: best };
}

type Score = Awaited<ReturnType<typeof evaluateGatewayModel>>;
type Measurement = { score: Score; scene: LidarCloud; paired: number[] };
function improvement(baseline: Measurement, proposal: Measurement) {
  if (
    baseline.scene !== proposal.scene ||
    baseline.paired.length !== proposal.paired.length ||
    baseline.paired.some((index, i) => index !== proposal.paired[i])
  )
    return { median: null, p90: null };
  const before = baseline.score;
  const after = proposal.score;
  const delta = (old: number | null, value: number | null) =>
    old && value !== null ? +((100 * (old - value)) / old).toFixed(2) : null;
  return {
    median: delta(before.medianErrorM, after.medianErrorM),
    p90: delta(before.p90ErrorM, after.p90ErrorM),
  };
}

export async function compareModels(context: Analysis) {
  const { reference, model, revision, refs, cloud, signal } = context;
  const grid = context.grid(model.building.polygons);
  if (!grid) throw Error("No usable LiDAR grid.");
  await initializeHippedRoofGeometry();
  const targets = model.parts.length ? model.parts : [model.building];
  const recommendations = targets.map(({ id, polygons, properties }) => {
    signal.throwIfAborted();
    const advice = roofAdviceFor(grid, polygons, {})?.recommended;
    return { id, advice: advice ?? null, mapped: properties.roof_direction };
  });
  const edits = Object.fromEntries(
    recommendations.flatMap(({ id, advice, mapped }) => {
      if (!advice) return [];
      const changed: Record<string, string> = { height: advice.height };
      if (advice.shape) {
        changed["roof:shape"] = advice.shape;
        changed["roof:height"] = advice.roofHeight ?? "";
        // As fit_tags scores it: a skillion keeps a mapped slope untouched, else takes the
        // measured one; any other shape goes without.
        if (advice.shape !== "skillion") changed["roof:direction"] = "";
        else if (!mapped?.trim()) changed["roof:direction"] = advice.direction ?? "";
      }
      return [[id, { original: {}, changed, updatedAt: 0 }]];
    }),
  );
  const score = async (
    target: BuildingWithParts,
    onVisible?: EvaluationOptions["onVisible"],
    scene = cloud,
  ) => {
    const paired: number[] = [];
    const result = await evaluateGatewayModel(reference, target, scene, {
      onPaired: (index) => paired.push(index),
      includeImage: false,
      includeParts: true,
      onVisible,
      grid: scene === cloud ? context.grid(reference.building.polygons) : undefined,
    });
    signal.throwIfAborted();
    return { score: result, scene, paired };
  };
  // Raising a turret can hide a difficult patch of the lower roof. Equal counts
  // alone do not prove that the two errors describe the same measured points.
  const visible = new Map<string, number[]>();
  const proposed = await score(model, (id, indices) => visible.set(id, indices));
  const visibilityChanged: string[] = [];
  const autosuggest = await score(applyEditsToBuilding(model, edits), (id, indices) => {
    const original = visible.get(id);
    if (original?.length !== indices.length || indices.some((value, i) => original[i] !== value))
      visibilityChanged.push(id);
    visible.delete(id);
  });
  const original = await context.originalCloud();
  const current = reference === model ? proposed : await score(reference, undefined, original);
  return {
    visibilityChanged,
    building: model.building.id,
    revision,
    refs,
    current: current.score,
    autosuggest: autosuggest.score,
    proposed: proposed.score,
    recommendations: recommendations.map(({ id, advice }) => ({ id, advice })),
    improvementPercent: {
      vsCurrent: improvement(current, proposed),
      vsAutosuggest: improvement(autosuggest, proposed),
    },
  };
}
