import { MAX_BUILDINGS } from "./gateway-limits";
import type { FeatureCollection } from "geojson";
import type { MaterializedEditState } from "./edit-history";
import { applyEditsToBuilding } from "./edits";
import {
  gatewayLookup,
  gatewayRevision,
  gatewayTarget,
  planGatewayBatch,
  type GatewayBatch,
} from "./gateway-edits";
import { evaluateGatewayModel, MissingSurveyGrid } from "./gateway-evaluation";
import { checkSurveyBounds, reading, surveyIndex, surveyLayout } from "./gateway-survey";
import { boundsOverlap, elementBounds, padBounds, type Bounds } from "./geometry";
import type { BuildingElement } from "./buildings";
import type { SceneCloud } from "./scene-ground";
import { surveyImage, type Overlay } from "./survey-image";

export interface AreaEvaluation {
  bbox: Bounds;
  operations?: GatewayBatch[];
  batches?: GatewayBatch[];
  cell?: number;
  buffer?: number;
  overlay?: Overlay;
  includeImage?: boolean;
  includeGrid?: boolean;
}

export async function evaluateArea(
  {
    bbox,
    operations,
    batches,
    cell,
    buffer,
    overlay = "parts",
    includeImage = true,
    includeGrid = false,
  }: AreaEvaluation,
  draft: { features: FeatureCollection; state: MaterializedEditState; nextId: number },
  signal: AbortSignal,
  load: (parent: BuildingElement, signal: AbortSignal) => Promise<SceneCloud | null>,
  onPreview?: (plan: ReturnType<typeof planGatewayBatch>) => void,
) {
  signal.throwIfAborted();
  const layout = surveyLayout({ bbox, cell, buffer });
  const { features, state, nextId } = draft;
  const original = gatewayLookup(features, state);
  const matches = original.buildings
    .filter((e) => boundsOverlap(elementBounds(e), bbox))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!matches.length || matches.length > MAX_BUILDINGS)
    throw Error(`Select an area with 1–${MAX_BUILDINGS} loaded buildings.`);
  if (operations && batches) throw Error("Provide operations or batches once.");
  const edits = operations ?? batches ?? [];
  if (
    !Array.isArray(edits) ||
    edits.some(
      (batch) =>
        !matches.some((e) => e.id === batch.building) || typeof batch.revision !== "string",
    )
  )
    throw Error("Use revisioned building batches within the requested area.");
  const plan = edits.length ? planGatewayBatch(features, state, nextId, edits) : undefined;
  if (plan) onPreview?.(plan);
  const staged = plan?.state ?? state;
  const proposed = gatewayLookup(features, staged);
  const bounds: Bounds = [...layout.bbox];
  for (const item of matches) {
    const [w, s, e, n] = elementBounds(item);
    bounds[0] = Math.min(bounds[0], w);
    bounds[1] = Math.min(bounds[1], s);
    bounds[2] = Math.max(bounds[2], e);
    bounds[3] = Math.max(bounds[3], n);
  }
  const padded = padBounds(bounds, 10);
  checkSurveyBounds(padded);
  let hasSurvey = false;
  const buildings = [];
  const samples = new Map<number, number[]>();
  const collect = (lon: number, lat: number, z: number) => {
    const index = surveyIndex(layout, lon, lat);
    if (index < 0) return;
    const bucket = samples.get(index) ?? [];
    bucket.push(z);
    samples.set(index, bucket);
  };
  for (const item of matches) {
    const reference = applyEditsToBuilding(original.groupForBuilding(item), state.edits);
    const model = applyEditsToBuilding(gatewayTarget(proposed, item.id), staged.edits);
    const cloud = await load(model.building, signal);
    signal.throwIfAborted();
    if (!cloud) {
      buildings.push({
        building: item.id,
        revision: gatewayRevision(reference),
        unavailable: "LiDAR unavailable.",
        medianErrorM: null,
        p90ErrorM: null,
        sampledReturns: 0,
      });
      continue;
    }
    hasSurvey = true;
    const score = await evaluateGatewayModel(reference, model, cloud, {
      includeImage: false,
      onResidual: includeImage || includeGrid ? collect : undefined,
    }).catch((error: unknown) => {
      if (!(error instanceof MissingSurveyGrid)) throw error;
      return {
        unavailable: error.message,
        medianErrorM: null,
        p90ErrorM: null,
        sampledReturns: 0,
      };
    });
    signal.throwIfAborted();
    buildings.push({ building: item.id, revision: gatewayRevision(reference), ...score });
  }
  if (!hasSurvey) throw Error("LiDAR unavailable in the requested area.");
  const values = Array.from(
    { length: includeGrid || includeImage ? layout.columns * layout.rows : 0 },
    (): number | null => null,
  );
  for (const [index, bucket] of samples) values[index] = reading(bucket, "median");
  const image = includeImage
    ? surveyImage(layout, values, [...proposed.buildings, ...proposed.parts], overlay, true)
    : { png: null };
  return {
    scope: "loaded_map_tiles",
    buildings,
    heatmap: {
      ...layout,
      ...image,
      sampledCells: includeGrid || includeImage ? samples.size : undefined,
      values: includeGrid ? values : undefined,
    },
  };
}
