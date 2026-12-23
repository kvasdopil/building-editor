import type { Polygon } from "geojson";
import type { LngLat } from "./buildings";
import type { Analysis } from "./gateway-analysis";
import type { GatewayOperation } from "./gateway-edits";
import { metricFrame } from "./gateway-geometry";
import * as schema from "./gateway-schema";
import {
  checkRequest,
  common,
  cornerChanges,
  type CornerContext,
  type CornerInput,
  cornerTowerTags,
  dot,
  normalized,
  positiveElevation,
  roofRise,
  roofShapes,
  subtract,
  wallCorner,
} from "./gateway-tower";
import { freeTowerRef, raiseOutline } from "./gateway-tower-fit";
import { closeRing, toFootprints } from "./geometry";
import { verticalExtent } from "./heights";
import { roundToOsmGrid } from "./osm/precision";
import { overlapFraction } from "./parts";
import { gridToLonLat, lonLatToGrid } from "./surface-grid";

export const courtyardTowerSchema = schema.objectSchema(
  {
    ...common,
    node: {
      type: "string",
      description: "Inward-pointing corner ID from the parent metric nodes, where two wings meet.",
    },
    center: {
      type: "array",
      minItems: 2,
      maxItems: 2,
      items: { type: "number" },
      description: "Measured tower centre in WGS84 [lon,lat]. The circle must cover the corner.",
    },
    diameter: { type: "number", minimum: 2, maximum: 30, description: "Tower width in metres." },
    height: positiveElevation,
    roofShape: { enum: roofShapes },
    roofHeight: roofRise,
  },
  ["building", "node", "center", "diameter", "height"],
);

export type CourtyardTowerInput = Pick<
  CornerInput,
  "building" | "revision" | "operations" | "node" | "roofShape" | "roofHeight"
> & { center: LngLat; diameter: number; height: number };

/** Steps along the yard side; `cornerChanges` takes one more point than this. */
const YARD_STEPS = 6;
const TURN = 2 * Math.PI;

function circleAtCorner(building: Analysis["model"]["building"], input: CourtyardTowerInput) {
  const { prev, start, next, frame, local, origin, p, q, turn } = wallCorner(building, input.node);
  if (turn >= -0.09)
    throw Error("Choose an inward corner between two wings. Use round_corner on a convex one.");
  const middle = subtract(local(input.center), origin);
  const radius = input.diameter / 2;
  if (Math.hypot(...middle) >= radius)
    throw Error("The circle must cover the corner. Check the centre and diameter.");
  // The corner is inside the circle, so each wall leaves it exactly once.
  const angleOnWall = (wall: LngLat) => {
    const along = dot(middle, wall);
    const reach = along + Math.sqrt(along ** 2 + radius ** 2 - dot(middle, middle));
    return Math.atan2(wall[1] * reach - middle[1], wall[0] * reach - middle[0]);
  };
  const from = angleOnWall(p);
  const forward = (angle: number) => (((angle - from) % TURN) + TURN) % TURN;
  const end = forward(angleOnWall(q));
  // The yard lies between the walls; its bisector picks which way round the arc goes.
  const yard = forward(angleOnWall(normalized([p[0] + q[0], p[1] + q[1]])));
  const sweep = yard < end ? end : end - TURN;
  const point = (angle: number) =>
    roundToOsmGrid(
      gridToLonLat(
        frame,
        origin[0] + middle[0] + radius * Math.cos(angle),
        origin[1] + middle[1] + radius * Math.sin(angle),
      ),
    );
  const arc = Array.from({ length: YARD_STEPS + 1 }, (_, i) =>
    point(from + (sweep * i) / YARD_STEPS),
  );
  const rest = Math.sign(sweep) * TURN - sweep;
  const steps = Math.max(3, Math.round((Math.abs(rest) / Math.abs(sweep)) * YARD_STEPS));
  const inside = Array.from({ length: steps - 1 }, (_, i) =>
    point(from + sweep + (rest * (i + 1)) / steps),
  );
  const geometry: Polygon = { type: "Polygon", coordinates: [closeRing([...arc, ...inside])] };
  return { prev, start, next, arc, inside, geometry };
}

/** A dry-run batch for a round stair tower standing in the inner corner of an L-shaped building. */
export function courtyardTower(context: CornerContext, input: CourtyardTowerInput) {
  const { model, reference, revision, stage, signal } = context;
  const { building, node, center, diameter, height, operations: prefix = [] } = input;
  checkRequest(context, input);
  if (
    typeof node !== "string" ||
    !Array.isArray(center) ||
    center.length !== 2 ||
    !center.every(Number.isFinite) ||
    !Number.isFinite(diameter) ||
    diameter < 2 ||
    diameter > 30 ||
    !Number.isFinite(height)
  )
    throw Error("Provide a corner node, WGS84 centre, diameter 2–30 m and height.");
  if (model.parts.length)
    throw Error("Add the courtyard tower before dividing the building into parts.");
  const { roofShape, roofHeight } = input;
  const { min_height: ground, ...own } = cornerTowerTags(model, undefined, {
    height,
    minHeight: 0,
    roofShape,
    roofHeight,
  });
  // The tower stands on the ground, which needs saying only where the outline is raised off it.
  const raised = verticalExtent(model.building.properties).base > 0;
  const tags = raised ? { ...own, min_height: ground } : own;
  signal.throwIfAborted();
  const corner = circleAtCorner(model.building, input);
  const frame = metricFrame(reference.building);
  const { arc, inside, geometry } = corner;
  const tower = { id: "candidate", properties: {}, polygons: toFootprints(geometry) };
  const [baseRef, towerRef] = [freeTowerRef(prefix, "base"), freeTowerRef(prefix, "tower")];
  const split = (refs: string[]): GatewayOperation[] => [
    ...prefix,
    ...cornerChanges(frame, corner),
    {
      action: "split_building",
      path: [arc[arc.length - 1], ...inside, arc[0]].map((point) => lonLatToGrid(frame, ...point)),
      refs,
    },
  ];
  // A slice returns its pieces in no particular order, so find the one that is the tower.
  const { model: draft, refs } = stage(split([baseRef, towerRef]));
  if (draft.parts.length !== 2)
    throw Error("The circle must cut one round piece out of the building. Reduce the diameter.");
  const named = draft.parts.find(({ id }) => id === refs[towerRef]);
  const ordered = named && overlapFraction(named, tower) > 0.9;
  const operations: GatewayOperation[] = [
    ...split(ordered ? [baseRef, towerRef] : [towerRef, baseRef]),
    {
      action: "set_tags",
      id: `$${towerRef}`,
      // The slice hands both pieces the building's ridge and slope, which are the base's alone.
      tags: { "roof:orientation": "", "roof:direction": "", ...tags },
    },
    ...raiseOutline(
      { ...draft, parts: draft.parts.filter((part) => overlapFraction(part, tower) <= 0.9) },
      height,
      [],
      () => `$${baseRef}`,
    ),
  ];
  stage(operations);
  signal.throwIfAborted();
  return { building, revision, node, center, diameterM: diameter, arc, geometry, tags, operations };
}
