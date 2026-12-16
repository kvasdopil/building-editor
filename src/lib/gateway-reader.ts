import { sceneCloud, sceneSurveyKey } from "./scene-ground";
import { fetchBuildingTerrain, minimumTerrainElevation } from "./terrain";
import { MAX_BUILDINGS } from "./gateway-limits";
import type { FeatureCollection, Polygon, MultiPolygon } from "geojson";
import type { BuildingElement } from "./buildings";
import type { MaterializedEditState } from "./edit-history";
import { applyEditsToBuilding } from "./edits";
import { boundsOverlap, elementBounds, elementFeature, type Bounds } from "./geometry";
import { fetchLidarCloud, fetchLidarBounds } from "./lidar";
import {
  gatewayLookup,
  gatewayRevision,
  gatewayTarget,
  planGatewayBatch,
  type GatewayBatch,
} from "./gateway-edits";
import { describeMetricOutline } from "./gateway-geometry";
import { sampleSurvey, type SurveyInput } from "./gateway-survey";
import { surveyImage, type Overlay } from "./survey-image";
import { evaluateArea, type AreaEvaluation } from "./gateway-area";
import { compareModels, surfaceGrids } from "./gateway-analysis";
import { analyzeOutline } from "./gateway-walls";

export type EvaluationInput = Omit<GatewayBatch, "operations"> & {
  operations?: GatewayBatch["operations"];
  includeImage?: boolean;
};

export interface Draft {
  features: FeatureCollection;
  state: MaterializedEditState;
  nextId: number;
  selected?: string;
  parent?: string;
}

function describe(element: BuildingElement, state: MaterializedEditState) {
  const { tags, version, locally_modified } = element.properties;
  const multi = elementFeature(element).geometry;
  const geometry: Polygon | MultiPolygon =
    multi.coordinates.length === 1 ? { type: "Polygon", coordinates: multi.coordinates[0] } : multi;
  return {
    id: element.id,
    version,
    tags,
    pending: Boolean(locally_modified),
    pendingTags: state.edits[element.id]?.changed ?? {},
    pendingGeometry: Boolean(state.geometryEdits[element.id] || state.createdParts[element.id]),
    geometry,
  };
}

export type AreaInput = { bbox: Bounds; offset?: number; limit?: number };

/** Read-only operations shared by the low-level tools and the block passes. */
export function createReader(
  read: () => Draft,
  lifetime: AbortSignal,
  loadCloud = fetchLidarCloud,
  loadBounds = fetchLidarBounds,
  loadTerrain = fetchBuildingTerrain,
) {
  const current = (draft: Draft, id: string) =>
    applyEditsToBuilding(
      gatewayTarget(gatewayLookup(draft.features, draft.state), id),
      draft.state.edits,
    );

  const getBuilding = ({ building: id }: { building?: string } = {}) => {
    const draft = read();
    const parent = id ?? draft.parent;
    if (!parent) throw Error("Provide a building ID or select a live building first.");
    const model = current(draft, parent);
    const { building, parts } = model;
    const metric = describeMetricOutline(building);
    return {
      selected: id ? building.id : (draft.selected ?? building.id),
      building: describe(building, draft.state),
      parts: parts.map((part) => ({
        ...describe(part, draft.state),
        metric: describeMetricOutline(part, metric.frame),
      })),
      revision: gatewayRevision(model),
      metric,
    };
  };
  const getArea = ({ bbox, offset = 0, limit = 20 }: AreaInput, draft = read()) => {
    if (
      !Array.isArray(bbox) ||
      bbox.length !== 4 ||
      !bbox.every(Number.isFinite) ||
      bbox[0] < -180 ||
      bbox[2] > 180 ||
      bbox[1] < -90 ||
      bbox[3] > 90 ||
      bbox[0] >= bbox[2] ||
      bbox[1] >= bbox[3] ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_BUILDINGS
    )
      throw Error(
        `Provide a WGS84 bbox [west, south, east, north] and optional offset and limit (1–${MAX_BUILDINGS}).`,
      );
    const lookup = gatewayLookup(draft.features, draft.state);
    const matches = lookup.buildings
      .filter((element) => boundsOverlap(bbox, elementBounds(element)))
      .sort((a, b) => a.id.localeCompare(b.id));
    return {
      bbox,
      scope: "loaded_map_tiles",
      total: matches.length,
      nextOffset: offset + limit < matches.length ? offset + limit : null,
      buildings: matches.slice(offset, offset + limit).map((element) => {
        const model = applyEditsToBuilding(lookup.groupForBuilding(element), draft.state.edits);
        return {
          building: describe(model.building, draft.state),
          parts: model.parts.map((part) => describe(part, draft.state)),
          revision: gatewayRevision(model),
        };
      }),
    };
  };
  const requestSignal = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([lifetime, signal]) : lifetime;
  const proposalFor = (
    { building, revision, operations }: EvaluationInput,
    signal?: AbortSignal,
  ) => {
    const draft = read();
    const reference = current(draft, building);
    const original = gatewayRevision(reference);
    if (revision !== undefined && revision !== original)
      throw Error("Stale revision. Read get_building again.");
    const stage = (ops: GatewayBatch["operations"], guard: string | undefined) => {
      const { state, results } = planGatewayBatch(draft.features, draft.state, draft.nextId, [
        { building, revision: guard, operations: ops },
      ]);
      return { model: current({ ...draft, state }, building), ...results[0] };
    };
    const proposal: Pick<ReturnType<typeof stage>, "model" | "refs" | "created"> = operations
      ? stage(operations, revision)
      : { model: reference, refs: {}, created: [] };
    const abort = requestSignal(signal);
    abort.throwIfAborted();
    return {
      reference,
      ...proposal,
      stage: (ops: GatewayBatch["operations"]) => stage(ops, original),
      revision: original,
      signal: abort,
      draft,
    };
  };
  const loadSources = async (parent: BuildingElement, signal: AbortSignal) => {
    signal.throwIfAborted();
    const [raw, terrain] = await Promise.all([
      loadCloud(parent, signal),
      loadTerrain(parent, signal),
    ]);
    signal.throwIfAborted();
    return { cloud: raw && sceneCloud(raw, parent, terrain), terrain };
  };
  const loadScene = async (parent: BuildingElement, signal: AbortSignal) =>
    (await loadSources(parent, signal)).cloud;
  const analysis = async (input: EvaluationInput, signal?: AbortSignal) => {
    const context = proposalFor(input, signal);
    const parent = context.model.building;
    const { cloud, terrain } = await loadSources(parent, context.signal);
    if (!cloud) throw Error("LiDAR unavailable.");
    const originalCloud = async () => {
      const previous = context.reference.building;
      // A split may add collinear wall nodes without changing the survey or its datum.
      if (sceneSurveyKey(parent) === sceneSurveyKey(previous)) {
        const groundZ = terrain ? minimumTerrainElevation(terrain, previous) : cloud.groundZ;
        return groundZ === cloud.groundZ ? cloud : { ...cloud, groundZ };
      }
      const original = await loadScene(previous, context.signal);
      if (!original) throw Error("LiDAR unavailable for original footprint.");
      return original;
    };
    return { ...context, cloud, originalCloud, grid: surfaceGrids(cloud) };
  };
  const compare = async (input: EvaluationInput, signal?: AbortSignal) =>
    compareModels(await analysis(input, signal));
  const outline = async (
    input: Pick<GatewayBatch, "building" | "revision"> & { buffer?: number },
    signal?: AbortSignal,
  ) => {
    const context = await analysis(input, signal);
    const { features, state } = context.draft;
    return analyzeOutline(context, gatewayLookup(features, state).buildings, input.buffer);
  };
  const survey = (input: SurveyInput, signal?: AbortSignal) =>
    sampleSurvey(input, requestSignal(signal), loadBounds);
  const grid = (input: SurveyInput, signal?: AbortSignal) => {
    if (!input.bbox || input.line) throw Error("Provide a survey bbox.");
    return survey(input, signal);
  };
  const profile = (input: SurveyInput, signal?: AbortSignal) => {
    if (!input.line || input.bbox) throw Error("Provide a profile line.");
    return survey(input, signal);
  };
  const renderGrid = (
    { values, counts: _counts, ...layout }: Awaited<ReturnType<typeof grid>>,
    overlay: Overlay,
    draft: Draft,
  ) => {
    const lookup = gatewayLookup(draft.features, draft.state);
    return {
      ...layout,
      ...surveyImage(layout, values, [...lookup.buildings, ...lookup.parts], overlay),
    };
  };
  const render = async (input: SurveyInput & { overlay?: Overlay }, signal?: AbortSignal) => {
    const draft = read();
    return renderGrid(await grid(input, signal), input.overlay ?? "parts", draft);
  };
  const area = (input: AreaEvaluation, signal?: AbortSignal) =>
    evaluateArea(input, read(), requestSignal(signal), loadScene);

  const blockReader = (signal?: AbortSignal) => ({
    get_area: (input: AreaInput) => getArea(input),
    get_building: getBuilding,
    get_survey: (input: SurveyInput) => grid(input, signal),
    render_grid: (samples: Parameters<typeof renderGrid>[0], overlay: Overlay) =>
      renderGrid(samples, overlay, read()).png,
    analyze_outline: (input: Parameters<typeof outline>[0]) => outline(input, signal),
    compare_models: async (input: EvaluationInput) => {
      const context = await analysis(input, signal);
      return { ...(await compareModels(context)), created: context.created };
    },
    // Feature matching and area scores must use exactly the same staged IDs and geometry.
    evaluate_area: (
      input: AreaEvaluation,
      onPreview?: (
        page: ReturnType<typeof getArea>,
        results: ReturnType<typeof planGatewayBatch>["results"],
      ) => void,
    ) => {
      const draft = read();
      return evaluateArea(input, draft, requestSignal(signal), loadScene, ({ state, results }) => {
        onPreview?.(
          getArea({ bbox: input.bbox, limit: MAX_BUILDINGS }, { ...draft, state }),
          results,
        );
      });
    },
  });
  return {
    current,
    getBuilding,
    getArea,
    proposalFor,
    analysis,
    compare,
    outline,
    survey,
    grid,
    profile,
    render,
    area,
    blockReader,
  };
}
export type BlockReader = ReturnType<ReturnType<typeof createReader>["blockReader"]>;
