import { blockFeatures, type BlockFeature, type WallEvidence } from "./gateway-block-features";
import { roofObservations } from "./gateway-block-grid";
import type { GatewayBatch, planGatewayBatch } from "./gateway-edits";
import { MAX_BUILDINGS } from "./gateway-limits";
import type { BlockReader } from "./gateway-reader";
import type { Bounds } from "./geometry";

export interface BlockInput {
  bbox: Bounds;
  buildings?: string[];
  images?: boolean;
}

export interface BlockReviewInput extends BlockInput {
  batches?: GatewayBatch[];
}

function inventory(getArea: BlockReader["get_area"], bbox: Bounds) {
  const page = getArea({ bbox, limit: MAX_BUILDINGS });
  if (page.nextOffset !== null)
    throw Error(`Split the survey box into areas of at most ${MAX_BUILDINGS} buildings.`);
  return page.buildings;
}

function readScope({ get_area }: BlockReader, { bbox, buildings }: BlockInput) {
  if (
    buildings !== undefined &&
    (!Array.isArray(buildings) ||
      !buildings.length ||
      buildings.some((id) => typeof id !== "string") ||
      new Set(buildings).size !== buildings.length)
  )
    throw Error("Choose distinct building IDs.");
  const rows = inventory(get_area, bbox);
  if (!rows.length) throw Error("No loaded buildings in this box. Check the map zoom.");
  const byId = new Map(rows.map((row) => [row.building.id, row]));
  const targets =
    buildings?.map((id) => {
      const row = byId.get(id);
      if (!row) throw Error(`${id} is not loaded in this box.`);
      return row;
    }) ?? rows;
  return {
    rows,
    targets,
    check: () => {
      const now = inventory(get_area, bbox);
      if (
        rows.length !== now.length ||
        now.some(({ building, revision }) => byId.get(building.id)?.revision !== revision)
      )
        throw Error("The draft or loaded buildings changed. Repeat the review.");
    },
  };
}

const surveyUnavailable = [
  "LiDAR unavailable.",
  "LiDAR unavailable in the requested area.",
  "No usable LiDAR grid.",
  "No measured cells in this area.",
];

async function withSurvey<T>(request: Promise<T>) {
  try {
    return { data: await request };
  } catch (error) {
    if (error instanceof Error && surveyUnavailable.includes(error.message))
      return { unavailable: error.message };
    throw error;
  }
}

async function observe(
  reader: BlockReader,
  { bbox, images = false }: BlockInput,
  { rows, targets }: ReturnType<typeof readScope>,
  staged = rows,
) {
  const request = { bbox, buffer: 5, stat: "max", cell: 0.5 } as const;
  const { data: grid, unavailable } = await withSurvey(reader.get_survey(request));
  const roofs = grid ? roofObservations(grid) : [];
  const outlines = [];
  const walls: WallEvidence[] = [];
  for (const { building, parts, revision } of targets) {
    const query = { building: building.id, revision };
    const outline = reader.get_building(query);
    if (outline.revision !== revision)
      throw Error(`Area changed for ${building.id}. Repeat the review.`);
    const record = {
      ...query,
      pending: [building, ...parts].filter((p) => p.pending || p.pendingGeometry).map((p) => p.id),
      parts: parts.map((p) => p.id),
    };
    const { data, unavailable } = await withSurvey(reader.analyze_outline({ ...query, buffer: 5 }));
    walls.push({
      building: building.id,
      frame: outline.metric.frame,
      findings: data?.findings ?? [],
    });
    if (data && data.revision !== revision)
      throw Error(`Area changed for ${building.id}. Repeat the review.`);
    outlines.push(
      data
        ? {
            ...record,
            wallCount: data.edges.length,
            findings: data.findings,
            sparseWalls: data.edges.filter(
              (e) => e.insideBins * 2 < e.bins || e.outsideBins * 2 < e.bins,
            ),
          }
        : { ...record, unavailable },
    );
  }
  const maps: Partial<Record<"none" | "parts", string | null>> = {};
  if (grid && images) {
    for (const overlay of ["none", "parts"] as const) {
      maps[overlay] =
        grid.missingCells === grid.values.length ? null : reader.render_grid(grid, overlay);
    }
  }
  return {
    bbox,
    surveyBounds: grid?.bbox ?? null,
    survey: grid?.survey ?? null,
    ...(unavailable ? { unavailable } : {}),
    missingCells: grid?.missingCells ?? null,
    cellCount: grid?.values.length ?? 0,
    peaks: roofs
      .filter((f) => f.kind === "pointed_tower")
      .map(({ lonLat, z, dropM, sectors, nearby }) => ({ lonLat, z, dropM, sectors, nearby })),
    ...blockFeatures(rows, staged, walls, roofs, grid),
    outlines,
    maps,
  };
}

export async function detectFeatures(reader: BlockReader, input: BlockInput) {
  const scope = readScope(reader, input);
  const detected = await observe(reader, input, scope);
  scope.check();
  return detected;
}

type Comparison = Awaited<ReturnType<BlockReader["compare_models"]>>;
type Score = { medianErrorM: number | null; p90ErrorM: number | null };
type Metric = "median" | "p90";
const metrics = ["median", "p90"] as const;

function errors(score: Score) {
  return { median: score.medianErrorM, p90: score.p90ErrorM };
}

function compare(proposed: Score, auto: Score, comparable: boolean) {
  const model = errors(proposed);
  const autosuggest = errors(auto);
  return {
    model,
    autosuggest,
    comparable,
    autosuggestWins: metrics.filter((key) => {
      const a = autosuggest[key];
      const b = model[key];
      return comparable && a !== null && b !== null && a < b;
    }),
  };
}

type BatchResult = ReturnType<typeof planGatewayBatch>["results"][number];

function partReport(
  { proposed, autosuggest, recommendations, refs, created, visibilityChanged }: Comparison,
  batch?: BatchResult,
) {
  const advice = new Map(recommendations.map((row) => [row.id, row.advice]));
  const auto = new Map(autosuggest.perPart?.map((p) => [p.id, p]));
  const names = new Map(Object.entries(refs).map(([name, id]) => [id, "$" + name]));
  return proposed.perPart?.map((p) => {
    const suggested = auto.get(p.id);
    if (!suggested) throw Error(`Missing comparison for ${p.id}.`);
    // Independent scoring allocates IDs from the same starting point for every building.
    const stagedId = batch?.created[created.indexOf(p.id)] ?? p.id;
    return {
      part: names.get(p.id) ?? stagedId,
      stagedId,
      visibleReturns: p.visibleReturns,
      autosuggestVisibleReturns: suggested.visibleReturns,
      medianBiasM: p.medianBiasM,
      advice: advice.get(p.id),
      ...compare(p, suggested, p.visibleReturns > 0 && !visibilityChanged.includes(p.id)),
    };
  });
}

type ReviewFlag =
  | {
      kind: "missing_evidence";
      scope: "area" | "comparison" | "outline" | "survey" | "part";
      reason: string;
      part?: string;
    }
  | { kind: "visibility_changed"; part: string }
  | { kind: "high_error"; metrics: Metric[]; part?: string }
  | { kind: "autosuggest_wins"; metrics: Metric[]; part?: string }
  | { kind: "unmatched_feature" | "possible_missing_counterpart"; feature: string };

const highErrorM = { median: 1, p90: 3 };

function errorFlags(
  model: ReturnType<typeof errors>,
  autosuggestWins: Metric[],
  part?: string,
): ReviewFlag[] {
  const flags: ReviewFlag[] = [];
  const exceeded = metrics.filter((key) => (model[key] ?? 0) >= highErrorM[key]);
  if (exceeded.length) flags.push({ kind: "high_error", metrics: exceeded, part });
  if (autosuggestWins.length)
    flags.push({ kind: "autosuggest_wins", metrics: autosuggestWins, part });
  return flags;
}

function featureFlags(features: BlockFeature[], counterparts: { feature: string }[]): ReviewFlag[] {
  return [
    ...features
      .filter((f) => f.status === "unmatched")
      .map(({ id: feature }): ReviewFlag => ({ kind: "unmatched_feature", feature })),
    ...counterparts.map(({ feature }): ReviewFlag => ({
      kind: "possible_missing_counterpart",
      feature,
    })),
  ];
}

export async function reviewBlock(
  reader: BlockReader,
  { batches = [], ...input }: BlockReviewInput,
) {
  const { bbox, images = false } = input;
  const scope = readScope(reader, input);
  if (!Array.isArray(batches)) throw Error("Provide an array of revisioned building batches.");
  const byId = new Map(batches.map((batch) => [batch.building, batch]));
  if (byId.size !== batches.length) throw Error("Use one batch per building.");
  for (const { building, revision } of batches) {
    const row = scope.targets.find((t) => t.building.id === building);
    if (!row || row.revision !== revision)
      throw Error(`Out-of-scope or stale batch for ${building}. Reread the draft.`);
  }
  let staged = scope.rows;
  const planned = new Map<string, BatchResult>();
  const { data: area, unavailable: areaUnavailable } = await withSurvey(
    reader.evaluate_area(
      { bbox, batches, includeImage: images },
      batches.length
        ? (page, results) => {
            if (page.nextOffset !== null)
              throw Error("Split the survey box to include the staged buildings.");
            staged = page.buildings;
            for (const result of results) planned.set(result.building, result);
          }
        : undefined,
    ),
  );
  const scores = new Map(area?.buildings.map((s) => [s.building, s]));
  const detected = await observe(reader, { bbox }, scope, staged);
  const outlineById = new Map(detected.outlines.map((o) => [o.building, o]));
  const reports = [];
  for (const {
    building: { id },
    revision,
  } of scope.targets) {
    const score = scores.get(id);
    if (area && score?.revision !== revision)
      throw Error(`Area changed for ${id}. Repeat the review.`);
    const areaReason = score && "unavailable" in score ? score.unavailable : areaUnavailable;
    const features = detected.features.filter((f) => f.building === id);
    const patterns = detected.patterns.filter((p) => p.buildings.includes(id));
    const possibleMissingCounterparts = detected.possibleMissingCounterparts.filter(
      (p) => p.building === id,
    );
    const flags = featureFlags(features, possibleMissingCounterparts);
    if (areaReason) flags.push({ kind: "missing_evidence", scope: "area", reason: areaReason });
    if (detected.unavailable || !detected.cellCount || detected.missingCells === detected.cellCount)
      flags.push({
        kind: "missing_evidence",
        scope: "survey",
        reason: detected.unavailable ?? "No measured cells.",
      });
    const outline = outlineById.get(id);
    if (outline && "unavailable" in outline && outline.unavailable)
      flags.push({ kind: "missing_evidence", scope: "outline", reason: outline.unavailable });
    const { data: comparison, unavailable } = await withSurvey(
      reader.compare_models(byId.get(id) ?? { building: id, revision }),
    );
    if (comparison && comparison.revision !== revision)
      throw Error(`Area changed for ${id}. Repeat the review.`);
    if (unavailable)
      flags.push({ kind: "missing_evidence", scope: "comparison", reason: unavailable });
    const parts = comparison && partReport(comparison, planned.get(id));
    const summary =
      comparison &&
      compare(
        comparison.proposed,
        comparison.autosuggest,
        comparison.proposed.sampledReturns > 0 &&
          comparison.proposed.sampledReturns === comparison.autosuggest.sampledReturns,
      );
    const areaReport =
      score && "footprint" in score
        ? {
            ...errors(score),
            groundZ: score.groundZ,
            groundMethod: score.groundMethod,
            coverage: score.footprint.coverage,
            gapAreaM2: score.footprint.gapAreaM2,
            outsideAreaM2: score.footprint.outsideAreaM2,
            overlaps: score.footprint.overlaps,
            unsupported: score.unsupportedElevatedParts,
            unmatched: score.unmatchedReturns,
            samples: score.sampledReturns,
            regions: score.unexplainedRegions,
          }
        : undefined;
    if (areaReport && !areaReport.samples)
      flags.push({ kind: "missing_evidence", scope: "area", reason: "No paired returns." });
    const model = areaReport ?? summary?.model;
    if (model) flags.push(...errorFlags(model, summary?.autosuggestWins ?? []));
    for (const {
      part,
      visibleReturns,
      autosuggestVisibleReturns,
      comparable,
      model,
      autosuggestWins,
    } of parts ?? []) {
      if (!comparable && (visibleReturns || autosuggestVisibleReturns))
        flags.push({ kind: "visibility_changed", part });
      if (!visibleReturns)
        flags.push({
          kind: "missing_evidence",
          scope: "part",
          part,
          reason: "No visible returns.",
        });
      flags.push(...errorFlags(model, autosuggestWins, part));
    }
    reports.push({
      building: id,
      revision,
      refs: planned.get(id)?.refs ?? {},
      features,
      patterns,
      possibleMissingCounterparts,
      flags,
      ...(comparison
        ? { current: errors(comparison.current), ...summary, parts }
        : { unavailable: unavailable ?? areaReason }),
      area: areaReport,
    });
  }
  scope.check();
  // A peak between buildings or in a yard may have no defensible owner.
  const unassignedFeatures = detected.features.filter((feature) => feature.building === null);
  return { reports, unassignedFeatures, residual: area?.heatmap.png ?? null };
}
