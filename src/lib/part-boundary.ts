import area from "@turf/area";
import difference from "@turf/difference";
import intersect from "@turf/intersect";
import union from "@turf/union";
import { feature, featureCollection } from "@turf/helpers";
import type { FeatureCollection } from "geojson";
import type { BuildingElement, LngLat } from "./buildings";
import type { MaterializedEditState } from "./edit-history";
import { allGeometries, boundary, checkPoint, validFootprint } from "./gateway-geometry";
import { closestPointOnSegment, toFootprints } from "./geometry";
import {
  edgeRunNodes,
  geometryVertices,
  moveSharedGeometryVertices,
  weldVerticesIntoGeometries,
  type EditableGeometry,
} from "./geometry-edits";
import { geometryTransactionIssue, planGeometryGesture } from "./geometry-transaction";
import { NODE_REUSE_METERS } from "./osm/nodes";
import { coordinateKey, metersBetween, roundToOsmGrid } from "./osm/precision";
import { gridToLonLat, lonLatToGrid, type GridFrame } from "./surface-grid";

type Point = [number, number];
type Edge = ReturnType<typeof boundary>[number];

const vector = (start: Point, end: Point): Point => [end[0] - start[0], end[1] - start[1]];
const cross = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1];
const translate = (a: Point, b: Point, amount = 1): Point => [
  a[0] + b[0] * amount,
  a[1] + b[1] * amount,
];
const nearSegment = (point: LngLat, a: LngLat, b: LngLat) =>
  metersBetween(point, closestPointOnSegment(point, a, b).closest) <= NODE_REUSE_METERS;

function segments(a: EditableGeometry): [LngLat, LngLat][] {
  return toFootprints(a).flatMap(({ outer, holes }) =>
    [outer, ...holes].flatMap((ring) => ring.slice(1).map((end, i) => [ring[i], end])),
  );
}

function run(edge: Edge) {
  return edgeRunNodes(edge.vertices, edge.index, 3).map((index) => edge.vertices[index]);
}

function sharedRun(
  first: BuildingElement,
  second: BuildingElement,
  selected: Edge,
  geometries: Record<string, EditableGeometry>,
) {
  const guide = run(selected);
  const onGuide = (point: LngLat) =>
    guide.slice(1).some((end, index) => nearSegment(point, guide[index], end));
  const weld = weldVerticesIntoGeometries({
    candidates: geometries,
    points: [...guide, ...geometryVertices(geometries[second.id]).filter(onGuide)],
    tolerance: NODE_REUSE_METERS,
  });
  const a = boundary({ ...first, polygons: toFootprints(weld[first.id] ?? geometries[first.id]) });
  const b = boundary({
    ...second,
    polygons: toFootprints(weld[second.id] ?? geometries[second.id]),
  });
  const matched = new Set(b.map(({ id }) => id));
  const middle: LngLat = [
    (selected.start[0] + selected.end[0]) / 2,
    (selected.start[1] + selected.end[1]) / 2,
  ];
  const segment = a.find(
    ({ start, end, id }) => matched.has(id) && nearSegment(middle, start, end),
  );
  if (!segment) throw Error("Choose an edge shared by the two parts.");
  const byStart = new Map(
    a
      .filter(
        ({ id, polygonIndex, ringIndex }) =>
          matched.has(id) &&
          polygonIndex === segment.polygonIndex &&
          ringIndex === segment.ringIndex,
      )
      .map(({ start, end }) => [coordinateKey(start), coordinateKey(end)]),
  );
  const points = run(segment);
  const isShared = (i: number) =>
    byStart.get(coordinateKey(points[i])) === coordinateKey(points[i + 1]);
  let start = points.findIndex((point) => coordinateKey(point) === coordinateKey(segment.start));
  let end = start + 1;
  while (start > 0 && isShared(start - 1)) start--;
  while (end < points.length - 1 && isShared(end)) end++;
  const seam = points.slice(start, end + 1);
  // Only install welds for moving points. Nearby but unrelated segments may
  // have been useful in identifying the seam and need no geometry edit.
  return seam;
}

/** Find where the shifted seam meets the unchanged perimeter of the two parts. */
function shiftedEnd(
  endpoint: LngLat,
  shift: Point,
  direction: Point,
  perimeter: [LngLat, LngLat][],
  frame: GridFrame,
) {
  const incident = perimeter.filter(([a, b]) => nearSegment(endpoint, a, b));
  const target = translate(lonLatToGrid(frame, ...endpoint), shift);
  if (!incident.length) return target;
  const intersections: Point[] = [];
  for (const [a, b] of incident) {
    const start = lonLatToGrid(frame, ...a);
    const line = vector(start, lonLatToGrid(frame, ...b));
    const denominator = cross(line, direction);
    if (Math.abs(denominator) < 1e-8) continue;
    const at = cross(vector(start, target), direction) / denominator;
    if (at >= 0 && at <= 1) intersections.push(translate(start, line, at));
  }
  if (intersections.length !== 1)
    throw Error("The shared wall would slide past or change a fixed perimeter corner.");
  return intersections[0];
}

function pair(a: EditableGeometry, b: EditableGeometry) {
  return featureCollection([feature(a), feature(b)]);
}

function changedArea(a: EditableGeometry, b: EditableGeometry) {
  const removed = difference(pair(a, b));
  const added = difference(pair(b, a));
  return (removed ? area(removed) : 0) + (added ? area(added) : 0);
}

/** Find the sibling whose wall runs through the selected edge's midpoint. */
export function partAcrossEdge(part: BuildingElement, others: BuildingElement[], edge: string) {
  const selected = boundary(part).find(({ id }) => id === edge);
  if (!selected) return undefined;
  const { start, end } = selected;
  const middle: LngLat = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2];
  const direction = vector(start, end);
  return others.find(
    (other) =>
      other.id !== part.id &&
      boundary(other).some((candidate) => {
        if (!nearSegment(middle, candidate.start, candidate.end)) return false;
        const line = vector(candidate.start, candidate.end);
        return (
          Math.abs(cross(line, direction)) <= 0.05 * Math.hypot(...direction) * Math.hypot(...line)
        );
      }),
  );
}

/** Freeze the shared run and its perimeter once at pointer-down. */
export function preparePartBoundary(
  features: FeatureCollection,
  before: MaterializedEditState,
  [first, second]: [BuildingElement, BuildingElement],
  edge: string,
  frame: GridFrame,
) {
  const selected = boundary(first).find(({ id }) => id === edge);
  if (!selected) throw Error("Unknown part edge. Read get_building again.");
  const original = allGeometries(features, before);
  const seam = sharedRun(first, second, selected, original);
  const [start, end] = [seam[0], seam[seam.length - 1]];
  const direction = vector(lonLatToGrid(frame, ...start), lonLatToGrid(frame, ...end));
  const length = Math.hypot(...direction);
  const normal: Point = [-direction[1] / length, direction[0] / length];
  const oldPair = pair(original[first.id], original[second.id]);
  const footprint = union(oldPair);
  if (!footprint) throw Error("Could not read the shared wall's coverage.");
  const perimeter = segments(footprint.geometry);
  const welded = weldVerticesIntoGeometries({
    candidates: original,
    points: seam,
    tolerance: NODE_REUSE_METERS,
  });
  const keys = new Set(seam.map(coordinateKey));
  const affected = Object.fromEntries(
    Object.entries({ ...original, ...welded }).filter(([, geometry]) =>
      geometryVertices(geometry).some((point) => keys.has(coordinateKey(point))),
    ),
  );
  const project = (offset: Point) => {
    checkPoint(offset);
    const shift = translate([0, 0], normal, dot(normal, offset));
    if (Math.hypot(...shift) < 1e-8) return seam;
    return seam.map((from, i) => {
      const uv =
        i === 0 || i === seam.length - 1
          ? shiftedEnd(from, shift, direction, perimeter, frame)
          : translate(lonLatToGrid(frame, ...from), shift);
      return roundToOsmGrid(gridToLonLat(frame, ...uv));
    });
  };
  return { seam, affected, project, original, oldPair, footprint };
}

/** Move a stitched interior wall as one edit, keeping the neighbouring coverage. */
export function movePartBoundary(
  features: FeatureCollection,
  before: MaterializedEditState,
  [first, second]: [BuildingElement, BuildingElement],
  edge: string,
  offset: Point,
  frame: GridFrame,
) {
  checkPoint(offset);
  const { seam, affected, project, original, oldPair, footprint } = preparePartBoundary(
    features,
    before,
    [first, second],
    edge,
    frame,
  );
  const coordinates = project(offset);
  const moves = seam
    .map((from, index) => ({ from, to: coordinates[index] }))
    .filter(({ from, to }) => coordinateKey(from) !== coordinateKey(to));
  if (!moves.length) return before;

  const positions = new Map(moves.map(({ from, to }) => [coordinateKey(from), to]));
  const geometries: Record<string, EditableGeometry> = {};
  for (const [id, geometry] of Object.entries(affected)) {
    if (!geometryVertices(geometry).some((point) => positions.has(coordinateKey(point)))) continue;
    const shifted = moveSharedGeometryVertices(geometry, positions);
    if (!validFootprint(shifted))
      throw Error("Moving the shared wall would cross or collapse a ring.");
    geometries[id] = shifted;
  }
  if (!geometries[first.id] || !geometries[second.id])
    throw Error("The shared wall could not be stitched on both parts.");

  const next = {
    ...before,
    ...planGeometryGesture({
      features,
      geometryEdits: before.geometryEdits,
      createdParts: before.createdParts,
      geometries,
      moves,
    }),
  };
  const problem = geometryTransactionIssue(features, before, next);
  if (problem) throw Error(problem);

  const actual = allGeometries(features, next);
  const nextPair = pair(actual[first.id], actual[second.id]);
  const merged = union(nextPair);
  // Rounding an attachment on a slanted perimeter may displace it by one
  // coordinate-grid step. Compare both sides of that sliver, not net area.
  const roundingArea = (geometry: EditableGeometry) =>
    0.006 * segments(geometry).reduce((sum, [a, b]) => sum + metersBetween(a, b), 0);
  if (
    !merged ||
    changedArea(merged.geometry, footprint.geometry) > roundingArea(footprint.geometry)
  )
    throw Error("The move would leave a gap or change the combined footprint.");
  const oldOverlap = intersect(oldPair);
  const overlap = intersect(nextPair);
  const newOverlap =
    overlap && (oldOverlap ? difference(pair(overlap.geometry, oldOverlap.geometry)) : overlap);
  if (newOverlap && area(newOverlap) > 0.005) throw Error("The move would overlap the parts.");
  for (const [id, geometry] of Object.entries(actual)) {
    if (id === first.id || id === second.id || original[id] === geometry) continue;
    if (changedArea(original[id], geometry) > roundingArea(original[id]))
      throw Error("The move would change a third footprint at a shared junction.");
  }
  return next;
}
