import type { Polygon } from "geojson";
import type { BuildingElement, LngLat } from "./buildings";
import type { Analysis } from "./gateway-analysis";
import { resolveRef, type GatewayOperation } from "./gateway-edits";
import { boundary, edgeId, metricFrame } from "./gateway-geometry";
import * as schema from "./gateway-schema";
import { closeRing, signedRingArea, toFootprints } from "./geometry";
import { levelHeight, verticalExtent } from "./heights";
import { NODE_REUSE_METERS } from "./osm/nodes";
import { coordinateKey, roundToOsmGrid } from "./osm/precision";
import { drawnId } from "./osm/ref";
import { overlapFraction } from "./parts";
import { ROOF_SHAPES } from "./part-tags";
import { gridToLonLat, lonLatToGrid } from "./surface-grid";
import {
  fitTowerProposal,
  freeTowerRef,
  towerShapes,
  transferTowerRoof,
} from "./gateway-tower-fit";

export type { TowerInput } from "./gateway-tower-fit";
export const fitTower = fitTowerProposal;
export const roofShapes = ["flat", ...ROOF_SHAPES];
const dimension = { type: "number", minimum: 1, maximum: 60 };
const elevation = { type: "number", minimum: 0, maximum: 2000 };
export const positiveElevation = { ...elevation, exclusiveMinimum: 0 };
export const roofRise = {
  ...elevation,
  description: "Roof rise in metres. Required above zero for a new roofShape other than flat.",
};
export const common = {
  building: schema.building,
  revision: schema.revision,
  operations: schema.operations,
};

export const towerFitSchema = schema.objectSchema(
  {
    ...common,
    center: {
      type: "array",
      minItems: 2,
      maxItems: 2,
      items: { type: "number" },
      description: "Approximate centre of the elevated roof in WGS84 [lon,lat].",
    },
    part: schema.target,
    radius: { type: "number", minimum: 3, maximum: 25, default: 8 },
    shapes: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { enum: towerShapes },
    },
    top: { type: "integer", minimum: 1, maximum: 4, default: 4 },
  },
  ["building", "center"],
);

export const roundCornerSchema = schema.objectSchema(
  {
    ...common,
    node: { type: "string", description: "Convex corner ID from the parent metric nodes." },
    width: { ...dimension, description: "Full ellipse width across the corner, in metres." },
    depth: {
      ...dimension,
      description: "Full ellipse depth along the inward bisector, in metres.",
    },
    tower: { ...schema.target, description: "Existing locally drawn tower to reshape, if any." },
    height: positiveElevation,
    minHeight: elevation,
    roofShape: { enum: roofShapes },
    roofHeight: roofRise,
  },
  ["building", "node", "width", "depth"],
);

export interface CornerInput {
  building: string;
  revision?: string;
  operations?: GatewayOperation[];
  node: string;
  width: number;
  depth: number;
  tower?: string;
  height?: number;
  minHeight?: number;
  roofShape?: string;
  roofHeight?: number;
}

export type CornerContext = Pick<
  Analysis,
  "reference" | "model" | "revision" | "refs" | "stage" | "signal"
>;
export const subtract = ([a, b]: LngLat, [x, y]: LngLat): LngLat => [a - x, b - y];
export const dot = ([a, b]: LngLat, [x, y]: LngLat) => a * x + b * y;
const cross = ([a, b]: LngLat, [x, y]: LngLat) => a * y - b * x;
export const normalized = ([u, v]: LngLat): LngLat => {
  const length = Math.hypot(u, v);
  return [u / length, v / length];
};
const round = (number: number) => +number.toFixed(3);

/** The two walls meeting at an outline node, as unit vectors from it. `turn` is positive at a convex corner. */
export function wallCorner(building: BuildingElement, node: string) {
  const edges = boundary(building, true);
  const corner = edges.filter(({ start }) => coordinateKey(start) === node);
  if (corner.length !== 1) throw Error("Choose one exterior corner from the parent metric nodes.");
  const [{ start, end: next, vertices, index }] = corner;
  const prev = vertices[(index + vertices.length - 1) % vertices.length];
  const frame = metricFrame(building);
  const local = (point: LngLat) => lonLatToGrid(frame, ...point);
  const origin = local(start);
  const p = normalized(subtract(local(prev), origin));
  const q = normalized(subtract(local(next), origin));
  const turn = cross(q, p) * Math.sign(signedRingArea(vertices));
  return { prev, start, next, frame, local, origin, p, q, turn };
}

function ellipseAtCorner(building: BuildingElement, input: CornerInput) {
  const { prev, start, next, frame, origin, p, q, turn } = wallCorner(building, input.node);
  if (turn <= 0.09) throw Error("Choose a convex corner with a distinct change in wall direction.");
  const across = normalized(subtract(q, p));
  const inward = normalized([p[0] + q[0], p[1] + q[1]]);
  const slope = dot(q, inward) / dot(q, across);
  const [a, b] = [input.width / 2, input.depth / 2];
  const centerOffset = Math.hypot(b, a * slope);
  const tangentAngle = Math.atan((a / b) * slope);
  const point = (angle: number): LngLat => {
    const u = a * Math.sin(angle);
    const v = centerOffset - b * Math.cos(angle);
    return roundToOsmGrid(
      gridToLonLat(
        frame,
        origin[0] + across[0] * u + inward[0] * v,
        origin[1] + across[1] * u + inward[1] * v,
      ),
    );
  };
  const arc = Array.from({ length: 7 }, (_, i) => point(((i - 3) * tangentAngle) / 3));
  const segments = Math.ceil(24 * (1 - tangentAngle / Math.PI));
  const back = Array.from({ length: segments - 1 }, (_, i) =>
    point(tangentAngle + ((i + 1) * (2 * Math.PI - 2 * tangentAngle)) / segments),
  );
  const geometry: Polygon = { type: "Polygon", coordinates: [closeRing([...arc, ...back])] };
  return { prev, start, next, arc, geometry };
}

/** Replace a corner with seven arc points, the first on the previous wall and the last on the next. */
export function cornerChanges(
  frame: ReturnType<typeof metricFrame>,
  {
    prev,
    start,
    next,
    arc,
  }: Pick<ReturnType<typeof ellipseAtCorner>, "prev" | "start" | "next" | "arc">,
): GatewayOperation[] {
  const local = (point: LngLat) => lonLatToGrid(frame, ...point);
  const insert = (from: LngLat, end: LngLat, point: LngLat): GatewayOperation => {
    const startUv = local(from);
    const line = subtract(local(end), startUv);
    const length = Math.hypot(...line);
    const along = dot(subtract(local(point), startUv), line) / length;
    if (!(along > NODE_REUSE_METERS && along < length - NODE_REUSE_METERS))
      throw Error("The requested curve reaches an adjacent corner. Reduce its size.");
    return {
      action: "update_outline",
      change: {
        kind: "insert_corner",
        edge: edgeId(from, end),
        fraction: along / length,
        to: local(point),
      },
    };
  };
  const [first, a, b, middle, c, d, last] = arc;
  return [
    insert(prev, start, first),
    insert(start, next, last),
    {
      action: "update_outline",
      change: { kind: "move_node", node: coordinateKey(start), to: local(middle) },
    },
    insert(first, middle, a),
    insert(a, middle, b),
    insert(middle, last, d),
    insert(middle, d, c),
  ];
}

function validateCornerParts(before: Analysis["model"], after: Analysis["model"], tower?: string) {
  for (const part of before.parts) {
    if (part.id === tower) continue;
    const staged = after.parts.find(({ id }) => id === part.id);
    const contained = staged ? overlapFraction(staged, after.building) : 0;
    if (contained < overlapFraction(part, before.building) - 0.001)
      throw Error(`${part.id}: a part junction interrupts the rounding. Use a smaller curve.`);
  }
}

export function cornerTowerTags(
  model: Analysis["model"],
  tower: BuildingElement | undefined,
  input: Pick<CornerInput, "height" | "minHeight" | "roofShape" | "roofHeight">,
) {
  const { height, minHeight, roofShape, roofHeight } = input;
  const tags: Record<string, string> = {};
  const prior =
    tower &&
    verticalExtent(
      tower.properties,
      levelHeight(model.building.properties),
      model.building.properties,
    );
  const top = height ?? prior?.top;
  const bottom = minHeight ?? prior?.base;
  const effectiveShape =
    roofShape ??
    (tower
      ? (tower.properties.roof_shape ?? model.building.properties.roof_shape ?? "flat")
      : "flat");
  const rise =
    roofHeight ?? (effectiveShape === "flat" || !tower ? 0 : (tower.properties.roof_height ?? 0));
  if (top === undefined || bottom === undefined)
    throw Error("Provide height and minHeight to create a tower.");
  if (
    !Number.isFinite(top) ||
    !Number.isFinite(bottom) ||
    top > 2000 ||
    bottom < 0 ||
    top <= bottom
  )
    throw Error("Provide heights from ground with minHeight below height, up to 2000 m.");
  if (roofShape !== undefined && !roofShapes.includes(roofShape))
    throw Error("Unknown roof shape.");
  if (
    !Number.isFinite(rise) ||
    rise < 0 ||
    rise > top - bottom ||
    (effectiveShape === "flat" && rise > 0)
  )
    throw Error("Use a roofHeight from zero to the tower's total rise.");
  if (roofShape !== undefined && roofShape !== "flat" && rise === 0)
    throw Error(`Provide a roofHeight above zero for a ${roofShape} roof.`);
  if (height !== undefined) tags.height = String(height);
  if (minHeight !== undefined) tags.min_height = String(minHeight);
  if (roofShape !== undefined || !tower) tags["roof:shape"] = roofShape ?? "flat";
  if (roofHeight !== undefined || roofShape === "flat" || !tower)
    tags["roof:height"] = String(rise);
  return tags;
}

export function checkRequest(
  { model, revision }: CornerContext,
  input: Pick<CornerInput, "building" | "revision">,
) {
  if (input.building !== model.building.id) throw Error("Choose the loaded parent building.");
  if (input.revision !== undefined && input.revision !== revision)
    throw Error("Stale revision. Read get_building again.");
}

/** A complete, dry-run batch, with identical arc coordinates on every sharing ring. */
export function roundCorner(context: CornerContext, input: CornerInput) {
  const { model, reference, revision, refs, stage, signal } = context;
  const { building, node, width, depth, tower, operations: prefix = [] } = input;
  checkRequest(context, input);
  if (
    typeof node !== "string" ||
    [width, depth].some((value) => !Number.isFinite(value) || value < 1 || value > 60)
  )
    throw Error("Provide a corner node and full ellipse dimensions in the range 1–60 m.");
  const target =
    tower === undefined
      ? undefined
      : model.parts.find(({ id }) => id === resolveRef(new Map(Object.entries(refs)), tower));
  if (tower !== undefined && (!target || drawnId(target.id) === null))
    throw Error("Use an existing locally drawn tower of this building.");
  const withTower =
    tower !== undefined ||
    [input.height, input.minHeight, input.roofShape, input.roofHeight].some(
      (value) => value !== undefined,
    );
  const tags = withTower ? cornerTowerTags(model, target, input) : {};
  signal.throwIfAborted();
  const corner = ellipseAtCorner(model.building, input);
  const outline = [...prefix, ...cornerChanges(metricFrame(reference.building), corner)];
  const outlinePlan = stage(outline);
  const rounded = outlinePlan.model;
  const proposed = { id: "candidate", properties: {}, polygons: toFootprints(corner.geometry) };
  if (withTower && overlapFraction(proposed, rounded.building) < 0.999)
    throw Error("The ellipse must fit inside the rounded outline. Reduce width or depth.");
  const operations = [...outline];
  const towerRef = freeTowerRef(prefix, "tower");
  if (withTower && tower === undefined) {
    if (!model.parts.length) {
      const [base] = rounded.building.polygons;
      if (rounded.building.polygons.length !== 1 || base.holes.length)
        throw Error("Create a base part first when the outline has holes or multiple polygons.");
      operations.push({
        action: "create_part",
        ref: freeTowerRef(prefix, "base"),
        geometry: { type: "Polygon", coordinates: [base.outer] },
      });
    }
    operations.push({ action: "create_part", ref: towerRef, geometry: corner.geometry, tags });
    if (model.parts.length && model.building.properties.roof_shape) {
      operations.push(...transferTowerRoof(context));
      operations.push({ action: "set_tags", id: building, tags: { "roof:shape": "" } });
    }
  } else if (tower !== undefined) {
    operations.push({ action: "reshape_part", id: tower, geometry: corner.geometry });
    if (Object.keys(tags).length) operations.push({ action: "set_tags", id: tower, tags });
    if (tags["roof:shape"]) operations.push(...transferTowerRoof(context, target?.id));
  }
  const staged = withTower ? stage(operations) : outlinePlan;
  signal.throwIfAborted();
  validateCornerParts(model, staged.model, target?.id);
  return {
    building,
    revision,
    node,
    widthM: round(width),
    depthM: round(depth),
    arc: corner.arc,
    tower: withTower ? (target?.id ?? staged.refs[towerRef]) : undefined,
    geometry: withTower ? corner.geometry : undefined,
    operations,
  };
}
