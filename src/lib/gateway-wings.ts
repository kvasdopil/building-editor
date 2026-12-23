import type { BuildingElement, BuildingWithParts, LngLat } from "./buildings";
import type { Analysis } from "./gateway-analysis";
import type { GatewayOperation } from "./gateway-edits";
import { fitTags } from "./gateway-fit";
import { boundary, metricFrame } from "./gateway-geometry";
import * as schema from "./gateway-schema";
import { scoreOperations } from "./gateway-structure";
import { dot, normalized, subtract, wallCorner } from "./gateway-tower";
import { raiseOutline, transferTowerRoof } from "./gateway-tower-fit";
import { pointInElement, segmentsIntersect } from "./geometry";
import { coordinateKey } from "./osm/precision";
import { overlapFraction } from "./parts";
import { lonLatToGrid } from "./surface-grid";

export const wingsSchema = schema.objectSchema(
  { building: schema.building, revision: schema.revision, part: schema.target },
  ["building"],
);

export interface WingsInput {
  building: string;
  revision?: string;
  part?: string;
}

/** Wings of unequal width put the street corner off the bisector of the yard corner. */
const MAX_SKEW = Math.cos((28 * Math.PI) / 180);
const MIN_TURN = 0.09;
const STRAIGHT = Math.cos((10 * Math.PI) / 180);
/** How far a street wall must run past the yard corner for there to be a wing behind it. */
const MIN_WING_M = 2;
const MAX_CUTS = 4;
/** What each extra part must save in median plus p90 error before it is worth drawing. */
const PART_COST_M = 0.1;
/** Wings sharing one roof meet at the corner, so a slightly worse shared fit is kept. */
const SHARED_ALLOWANCE_M = 0.05;
const SHAPES = ["flat", "gabled", "hipped"];

interface Cut {
  inner: LngLat;
  outer: LngLat;
}

/** Length of the straight wall leaving a corner, through any nodes part-way along it. */
function wallRun(vertices: LngLat[], index: number, step: 1 | -1, local: (p: LngLat) => LngLat) {
  const at = (offset: number) =>
    local(vertices[(index + step * offset + vertices.length * 2) % vertices.length]);
  const origin = at(0);
  const wall = normalized(subtract(at(1), origin));
  let last = 1;
  while (
    last < vertices.length - 1 &&
    dot(wall, normalized(subtract(at(last + 1), at(last)))) > STRAIGHT
  )
    last++;
  return dot(wall, subtract(at(last), origin));
}

/** Diagonals from a yard corner to the street corner it faces, one for each street corner. */
function cornerCuts(target: BuildingElement): Cut[] {
  const corners = boundary(target, true).flatMap(({ start, vertices, index }) => {
    try {
      return [{ ...wallCorner(target, coordinateKey(start)), vertices, index }];
    } catch {
      return []; // A ring meeting itself here has no single corner to cut from.
    }
  });
  const outer = corners.filter(({ turn }) => turn > MIN_TURN);
  const inner = corners.filter(({ turn }) => turn < -MIN_TURN);
  const into = (p: LngLat, q: LngLat) => normalized([p[0] + q[0], p[1] + q[1]]);
  const cuts = outer.flatMap((street) => {
    const run = (step: 1 | -1) => wallRun(street.vertices, street.index, step, street.local);
    const [before, after] = [run(-1), run(1)];
    const facing = inner
      .map((yard) => {
        const back = subtract(yard.origin, street.origin);
        const direction = normalized(back);
        const fit = Math.min(
          dot(direction, into(yard.p, yard.q)),
          dot(direction, into(street.p, street.q)),
        );
        // Without a wing beyond it on both sides, the diagonal only cuts off a wing's end.
        const spare = Math.min(before - dot(back, street.p), after - dot(back, street.q));
        return { yard, length: Math.hypot(...back), fit, spare };
      })
      .filter(
        ({ yard, fit, spare }) =>
          fit >= MAX_SKEW &&
          spare >= MIN_WING_M &&
          insideFootprint(target, yard.start, street.start),
      )
      // Around a tower several nodes face the same street corner; take the squarest.
      .sort((a, b) => b.fit - a.fit)[0];
    return facing ? [{ inner: facing.yard.start, outer: street.start, length: facing.length }] : [];
  });
  return cuts.sort((a, b) => a.length - b.length).map(({ inner, outer }) => ({ inner, outer }));
}

/** Whether a diagonal runs through the footprint, touching its walls only at the two corners. */
function insideFootprint(target: BuildingElement, inner: LngLat, outer: LngLat) {
  const ends = new Set([inner, outer].map(coordinateKey));
  const middle: LngLat = [(inner[0] + outer[0]) / 2, (inner[1] + outer[1]) / 2];
  return (
    pointInElement(middle, target) &&
    boundary(target).every(
      ({ start, end }) =>
        ends.has(coordinateKey(start)) ||
        ends.has(coordinateKey(end)) ||
        !segmentsIntersect(inner, outer, start, end),
    )
  );
}

function divide(context: Analysis, target: BuildingElement, cuts: Cut[]) {
  const { model, stage } = context;
  const frame = metricFrame(model.building);
  const undivided = !model.parts.length;
  const paths = cuts.map(({ inner, outer }) =>
    [inner, outer].map((point) => lonLatToGrid(frame, ...point)),
  );
  const slices = (refs: string[][]) =>
    paths.map((path, index): GatewayOperation => ({
      action: "split_building",
      path,
      refs: refs[index],
    }));
  const plain = slices([]);
  const draft = stage(plain);
  // A slice also makes parts of any area the parts leave uncovered. Those lie outside the target.
  const wingIds = new Set(
    draft.model.parts
      .filter((part) => draft.created.includes(part.id) && overlapFraction(part, target) > 0.5)
      .map(({ id }) => id),
  );
  // The first cut of a building without parts makes two; any later cut adds one.
  if (wingIds.size !== cuts.length + (undivided ? 1 : 0))
    throw Error(
      "The diagonals cross each other or another part, such as a roof box. Cut it by hand.",
    );
  let [wingCount, gapCount] = [0, 0];
  const names = new Map(
    draft.created.map((id) => [id, wingIds.has(id) ? `wing-${++wingCount}` : `gap-${++gapCount}`]),
  );
  const named = (ids: string[]) => ids.map((id) => names.get(id) ?? id);
  let known = 0;
  const refs = plain.map((_, index) => {
    const { created } = stage(plain.slice(0, index + 1));
    const added = created.slice(known);
    known = created.length;
    return named(added);
  });
  const operations: GatewayOperation[] = [
    ...slices(refs),
    ...named(draft.created.filter((id) => !wingIds.has(id))).map((name): GatewayOperation => ({
      action: "remove_part",
      id: `$${name}`,
    })),
  ];
  const wings = [...wingIds].map((id) => ({ id, ref: `$${names.get(id)}` }));
  if (!undivided) wings.push({ id: target.id, ref: target.id });
  return { model: stage(operations).model, operations, wings };
}

type Tags = Record<string, string>;
const total = (score: { medianErrorM: number | null; p90ErrorM: number | null }) =>
  (score.medianErrorM ?? Infinity) + (score.p90ErrorM ?? Infinity);

/** Compare one roof over an L- or U-shaped footprint with a roof for each wing. */
export async function splitWings(context: Analysis, { part }: WingsInput) {
  const { model, cloud, grid, signal, revision } = context;
  const building = model.building.id;
  const target = model.parts.length ? model.parts.find(({ id }) => id === part) : model.building;
  if (!target || (part !== undefined && target.id !== part))
    throw Error("Choose a part for a divided building.");
  const found = cornerCuts(target);
  if (!found.length)
    throw Error("No yard corner faces a street corner. Use fit_tags for a plain footprint.");
  const cuts = found.slice(0, MAX_CUTS);
  // A roof on one part clears the outline's shape, which the other parts may be relying on.
  const shapes = model.parts.length ? transferTowerRoof(context, target.id) : [];
  const roofOf = async (subject: BuildingWithParts, id: string): Promise<Tags> => {
    const fit = await fitTags(
      subject,
      cloud,
      { building, part: id, shapes: SHAPES, top: 1 },
      signal,
      { grid: grid(subject.building.polygons) },
    );
    return fit.candidates[0].tags;
  };
  // The other parts keep the height they read from the outline when a wing raises it.
  const others = { ...model, parts: model.parts.filter(({ id }) => id !== target.id) };
  const kept = (roofs: Tags[]) => {
    const height = Math.max(...roofs.map((roof) => Number(roof.height)));
    return model.parts.length ? [...shapes, ...raiseOutline(others, height)] : [];
  };
  const tagged = (id: string, tags: Tags): GatewayOperation => ({ action: "set_tags", id, tags });
  const whole = await roofOf(model, target.id);
  const candidates = [
    {
      kind: "whole",
      cuts: [] as Cut[],
      roofs: { [target.id]: whole },
      ...(await scoreOperations(context, [tagged(target.id, whole), ...kept([whole])])),
    },
  ];
  const skipped: { cuts: Cut[]; reason: string }[] = found
    .slice(MAX_CUTS)
    .map((cut) => ({ cuts: [cut], reason: `Only the ${MAX_CUTS} shortest diagonals are tried.` }));
  const proposals = cuts.map((cut) => [cut]);
  if (cuts.length > 1) proposals.push(cuts);
  for (const proposal of proposals) {
    try {
      const { model: divided, operations, wings } = divide(context, target, proposal);
      const own: Tags[] = [];
      for (const { id } of wings) own.push(await roofOf(divided, id));
      const score = async (roofs: Tags[]) => {
        const tags = wings.map(({ ref }, index) => tagged(ref, roofs[index]));
        if (!model.parts.length) {
          const height = String(Math.max(...roofs.map((roof) => Number(roof.height))));
          tags.push(tagged(building, { height }));
        }
        return {
          kind: "wings",
          cuts: proposal,
          roofs: Object.fromEntries(wings.map(({ ref }, index) => [ref, roofs[index]])),
          ...(await scoreOperations(context, [...operations, ...tags, ...kept(roofs)])),
        };
      };
      const separate = await score(own);
      const close = (a: number | null, b: number | null) =>
        (a ?? Infinity) <= (b ?? Infinity) + SHARED_ALLOWANCE_M;
      const shared = [];
      for (const roof of new Map(own.map((tags) => [JSON.stringify(tags), tags])).values())
        shared.push(await score(wings.map(() => roof)));
      const [joined] = shared
        .filter(
          (roof) =>
            close(roof.medianErrorM, separate.medianErrorM) &&
            close(roof.p90ErrorM, separate.p90ErrorM),
        )
        .sort((a, b) => total(a) - total(b));
      candidates.push(joined ?? separate);
    } catch (error) {
      signal.throwIfAborted();
      skipped.push({
        cuts: proposal,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const cost = (candidate: (typeof candidates)[number]) =>
    total(candidate) + PART_COST_M * candidate.cuts.length;
  candidates.sort((a, b) => a.unmatchedReturns - b.unmatchedReturns || cost(a) - cost(b));
  return {
    building,
    part: target.id,
    revision,
    candidates,
    skipped,
    operations: candidates[0].operations,
  };
}
