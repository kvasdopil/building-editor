import type { BuildingElement, BuildingWithParts } from "./buildings";
import type { Analysis } from "./gateway-analysis";
import type { GatewayOperation } from "./gateway-edits";
import { evaluateGatewayModel } from "./gateway-evaluation";
import { fitTags } from "./gateway-fit";
import { boundary, metricFrame } from "./gateway-geometry";
import { balcony, wallSamples } from "./gateway-walls";
import { pointInElement } from "./geometry";
import { PART_ROOF_KEYS } from "./part-tags";
import { lonLatToGrid } from "./surface-grid";

type Wall = ReturnType<typeof wallSamples>[number];
function setback(
  context: Analysis,
  target: BuildingElement,
  wall: Wall,
  depth: number,
  deck: number,
) {
  const { model, stage } = context;
  const frame = metricFrame(model.building);
  const path = boundary(target).flatMap(({ start, end }) => {
    const a = wall.depthOf(start) - depth,
      b = wall.depthOf(end) - depth;
    const crosses = (a < 0 && b >= 0) || (b < 0 && a >= 0);
    if (!crosses) return [];
    const t = a / (a - b);
    return [
      lonLatToGrid(frame, start[0] + t * (end[0] - start[0]), start[1] + t * (end[1] - start[1])),
    ];
  });
  if (path.length !== 2) throw Error("Ambiguous setback across multiple walls.");
  const cut: GatewayOperation = { action: "split_building", path };
  const { model: trial, created } = stage([cut]);
  const surfaces = trial.parts.filter((p) => p.id === target.id || created.includes(p.id));
  if (surfaces.length !== 2 || trial.parts.length !== Math.max(1, model.parts.length) + 1)
    throw Error("Setback must divide only the selected surface.");
  const midpoint = wall.point(wall.length / 2, depth / 2);
  const terrace = surfaces.find((p) => pointInElement(midpoint, p));
  const roof = surfaces.find((p) => p !== terrace);
  if (!terrace || !roof) throw Error("Cannot identify the deck.");
  cut.refs = created.map((id) => (id === terrace.id ? "deck" : "gable"));
  const operations: GatewayOperation[] = [
    cut,
    {
      action: "set_tags",
      id: created.includes(terrace.id) ? "$deck" : terrace.id,
      tags: {
        ...Object.fromEntries(PART_ROOF_KEYS.map((key) => [key, ""])),
        height: String(deck),
        "roof:shape": "flat",
      },
    },
  ];
  return {
    operations,
    id: created.includes(roof.id) ? "$gable" : roof.id,
    roof: roof.id,
    model: stage(operations).model,
  };
}

/** Whole-model error of a staged proposal, measured over the building's current outline. */
export async function scoreOperations(
  { model, stage, cloud, grid, signal }: Analysis,
  operations: GatewayOperation[],
) {
  const {
    medianErrorM,
    p90ErrorM,
    sampledReturns,
    unmatchedReturns,
    footprint,
    unexplainedRegions,
  } = await evaluateGatewayModel(model, stage(operations).model, cloud, {
    includeImage: false,
    grid: grid(model.building.polygons),
  });
  signal.throwIfAborted();
  return {
    operations,
    medianErrorM,
    p90ErrorM,
    sampledReturns,
    unmatchedReturns,
    footprint,
    unexplainedRegions,
  };
}

export async function fitStructure(context: Analysis, part?: string, edge?: string) {
  const { model, cloud, grid, signal, revision } = context;
  const building = model.building.id;
  const target = model.parts.length ? model.parts.find((p) => p.id === part) : model.building;
  if (!target || (part !== undefined && target.id !== part))
    throw Error("Choose a part for a divided building.");
  const walls = wallSamples(context, target, 0, [], edge);
  async function candidate(
    subject: BuildingWithParts,
    shape: string,
    roof: string,
    id: string,
    prefix: GatewayOperation[],
  ) {
    const fit = await fitTags(
      subject,
      cloud,
      { building, part: roof, shapes: [shape], top: 1 },
      signal,
      { grid: grid(subject.building.polygons) },
    );
    const tags = fit.candidates[0].tags;
    const operations: GatewayOperation[] = [...prefix, { action: "set_tags", id, tags }];
    if (prefix.length && !model.parts.length)
      operations.push({ action: "set_tags", id: building, tags: { height: tags.height } });
    return { tags, ...(await scoreOperations(context, operations)) };
  }
  const candidates = [];
  for (const shape of ["gabled", "gambrel"]) {
    candidates.push({ kind: shape, ...(await candidate(model, shape, target.id, target.id, [])) });
  }
  const skipped = [];
  for (const wall of walls) {
    const evidence = balcony(wall);
    if (!evidence) continue;
    try {
      const split = setback(context, target, wall, evidence.depthM, evidence.deckHeightM);
      candidates.push({
        kind: "setback_gable",
        ...evidence,
        ...(await candidate(split.model, "gabled", split.roof, split.id, split.operations)),
      });
    } catch (error) {
      signal.throwIfAborted();
      skipped.push({ ...evidence, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const error = (c: Awaited<ReturnType<typeof candidate>>) =>
    (c.medianErrorM ?? Infinity) + (c.p90ErrorM ?? Infinity);
  candidates.sort((a, b) => a.unmatchedReturns - b.unmatchedReturns || error(a) - error(b));
  return { building, part: target.id, revision, candidates, skipped };
}
