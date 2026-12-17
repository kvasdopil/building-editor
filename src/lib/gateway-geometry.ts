import type { FeatureCollection } from "geojson";
import type { BuildingElement, LngLat } from "./buildings";
import type { MaterializedEditState } from "./edit-history";
import {
  boundsCenter,
  closestPointOnSegment,
  elementBounds,
  openRing,
  pointInRing,
  segmentsIntersect,
} from "./geometry";
import {
  applyGeometryEdits,
  edgeRunNodes,
  geometryVertices,
  moveSharedGeometryVertices,
  removeGeometryRingNode,
  ringIsSimple,
  weldVerticesIntoGeometries,
  type EditableGeometry,
} from "./geometry-edits";
import { geometryTransactionIssue, planGeometryGesture } from "./geometry-transaction";
import { buildNodeIndex, NODE_REUSE_METERS } from "./osm/nodes";
import { coordinateKey, metersBetween, roundToOsmGrid } from "./osm/precision";
import { gridToLonLat, lonLatToGrid, type GridFrame } from "./surface-grid";

type Point = [number, number];
export type OutlineChange =
  | { kind: "move_node"; node: string; to: Point }
  | { kind: "delete_node"; node: string }
  | { kind: "move_wall"; edge: string; offset: Point }
  | { kind: "insert_corner"; edge: string; fraction: number; to?: Point };

export function metricFrame(building: BuildingElement): GridFrame {
  const [lon0, lat0] = boundsCenter(elementBounds(building));
  const cosLat = Math.cos((lat0 * Math.PI) / 180);
  let cos = 0;
  let sin = 0;
  for (const { outer } of building.polygons) {
    for (let i = 1; i < outer.length; i++) {
      const east = (outer[i][0] - outer[i - 1][0]) * cosLat;
      const north = outer[i][1] - outer[i - 1][1];
      const length = Math.hypot(east, north);
      const angle = Math.atan2(north, east) * 4;
      cos += length * Math.cos(angle);
      sin += length * Math.sin(angle);
    }
  }
  return { lon0, lat0, cosLat, theta: Math.atan2(sin, cos) / 4, uMin: 0, vMin: 0 };
}

export function edgeId(start: LngLat, end: LngLat) {
  return [coordinateKey(start), coordinateKey(end)].sort().join("/");
}

export function boundary(building: BuildingElement, outerOnly = false) {
  return building.polygons.flatMap(({ outer, holes }, polygonIndex) =>
    (outerOnly ? [outer] : [outer, ...holes]).flatMap((ring, ringIndex) => {
      const vertices = openRing(ring);
      return vertices.map((start, index) => {
        const end = vertices[(index + 1) % vertices.length];
        return {
          id: edgeId(start, end),
          polygonIndex,
          ringIndex,
          start,
          end,
          vertices,
          index,
        };
      });
    }),
  );
}

export function describeMetricOutline(building: BuildingElement, frame = metricFrame(building)) {
  const edges = boundary(building);
  const nodes = new Map(edges.map(({ start }) => [coordinateKey(start), start]));
  return {
    frame,
    nodes: Array.from(nodes, ([id, lonLat]) => ({
      id,
      lonLat,
      uv: lonLatToGrid(frame, ...lonLat),
    })),
    edges: edges.map(({ id, start, end }) => ({
      id,
      start: coordinateKey(start),
      end: coordinateKey(end),
    })),
  };
}

export function checkPoint(point: Point) {
  if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite))
    throw Error("Provide two finite coordinates in metres.");
}

function toGround(frame: GridFrame, point: Point): LngLat {
  checkPoint(point);
  const [lon, lat] = gridToLonLat(frame, ...point);
  if (Math.abs(lon) > 180 || Math.abs(lat) >= 90) throw Error("Point is outside WGS84 bounds.");
  return [lon, lat];
}

export function cutPath(
  building: BuildingElement,
  parts: BuildingElement[],
  points: Point[],
  closed: boolean,
  frame = metricFrame(building),
) {
  if (!Array.isArray(points) || points.length < (closed ? 3 : 2) || points.length > 200)
    throw Error("Provide a cut with 2 to 200 vertices (at least 3 for a loop).");
  const path = points.map((point) => toGround(frame, point));
  if (closed) {
    if (coordinateKey(path[0]) === coordinateKey(path[path.length - 1])) path.pop();
    return path;
  }
  return snapPathEnds(
    path,
    [building, ...parts].flatMap((element) => boundary(element)),
  );
}

export function exteriorPath(building: BuildingElement, points: Point[], frame: GridFrame) {
  if (!Array.isArray(points) || points.length < 3 || points.length > 200)
    throw Error("Provide 3 to 200 vertices starting and ending on the building's exterior.");
  return snapPathEnds(
    points.map((point) => toGround(frame, point)),
    boundary(building, true),
  ).map(roundToOsmGrid);
}

function snapPathEnds(path: LngLat[], edges: ReturnType<typeof boundary>) {
  for (const index of [0, path.length - 1]) {
    const point = path[index];
    let best = point;
    let distance = 0.03;
    for (const { start, end } of edges) {
      const { closest } = closestPointOnSegment(point, start, end);
      const gap = metersBetween(point, closest);
      if (gap < distance) {
        best = closest;
        distance = gap;
      }
    }
    path[index] = best;
  }
  return path;
}

export function allGeometries(features: FeatureCollection, before: MaterializedEditState) {
  return geometriesById(applyGeometryEdits(features, before.geometryEdits, before.createdParts));
}

export function geometriesById(collection: FeatureCollection) {
  const geometries: Record<string, EditableGeometry> = {};
  for (const { geometry, properties } of collection.features) {
    const id: unknown = properties?.id;
    if (typeof id === "string" && (geometry.type === "Polygon" || geometry.type === "MultiPolygon"))
      geometries[id] = geometry;
  }
  return geometries;
}

export function reshapeOutline(
  features: FeatureCollection,
  before: MaterializedEditState,
  building: BuildingElement,
  change: OutlineChange,
  frame = metricFrame(building),
) {
  if (change.kind === "delete_node")
    return deleteOutlineNode(features, before, building, change.node);
  const edges = boundary(building);
  const geometries = allGeometries(features, before);
  const replacements = new Map<string, LngLat>();
  const from = new Map<string, LngLat>();
  const replace = (point: LngLat, target: Point) => {
    const key = coordinateKey(point);
    from.set(key, point);
    replacements.set(key, roundToOsmGrid(toGround(frame, target)));
  };
  let candidates = geometries;
  let insertion = false;
  if (change.kind === "move_node") {
    const node = edges.find(({ start }) => coordinateKey(start) === change.node)?.start;
    if (!node) throw Error("Unknown outline node. Read get_building again.");
    replace(node, change.to);
  } else {
    const edge = edges.find(({ id }) => id === change.edge);
    if (!edge) throw Error("Unknown outline edge. Read get_building again.");
    const { start, end } = edge;
    if (change.kind === "move_wall") {
      checkPoint(change.offset);
      const wall = edgeRunNodes(edge.vertices, edge.index, 3).map((index) => edge.vertices[index]);
      const wallSegments = wall.slice(1).map((point, index) => [wall[index], point]);
      if (wall.length === edge.vertices.length) wallSegments.push([wall[wall.length - 1], wall[0]]);
      for (const point of Object.values(geometries).flatMap(geometryVertices)) {
        if (
          !wallSegments.some(
            ([a, b]) =>
              metersBetween(point, closestPointOnSegment(point, a, b).closest) <= NODE_REUSE_METERS,
          )
        )
          continue;
        const [u, v] = lonLatToGrid(frame, ...point);
        replace(point, [u + change.offset[0], v + change.offset[1]]);
      }
    } else if (change.kind === "insert_corner") {
      const t = change.fraction;
      if (!(t > 0 && t < 1)) throw Error("The edge fraction must be between 0 and 1.");
      const point = roundToOsmGrid([
        start[0] + (end[0] - start[0]) * t,
        start[1] + (end[1] - start[1]) * t,
      ]);
      candidates = weldVerticesIntoGeometries({
        candidates: geometries,
        points: [point],
        tolerance: NODE_REUSE_METERS,
      });
      if (!candidates[building.id]) throw Error("That corner is too close to an existing node.");
      insertion = true;
      if (change.to) replace(point, change.to);
    } else throw Error("Unsupported outline change.");
  }
  const touched: Record<string, EditableGeometry> = {};
  for (const [id, geometry] of Object.entries(candidates)) {
    if (
      !insertion &&
      !geometryVertices(geometry).some((point) => replacements.has(coordinateKey(point)))
    )
      continue;
    touched[id] = moveSharedGeometryVertices(geometry, replacements);
    if (!validFootprint(touched[id]))
      throw Error("The outline edit would create a crossing or collapse a shared ring.");
  }
  const next = {
    ...before,
    ...planGeometryGesture({
      features,
      geometryEdits: before.geometryEdits,
      createdParts: before.createdParts,
      geometries: touched,
      kind: insertion ? "add-node" : "reshape",
      moves: insertion
        ? []
        : Array.from(from, ([key, point]) => ({ from: point, to: replacements.get(key) ?? point })),
    }),
  };
  const problem = geometryTransactionIssue(features, before, next);
  if (problem) throw Error(problem);
  return next;
}

export function validFootprint(geometry: EditableGeometry): boolean {
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  for (const polygon of polygons) {
    const rings = polygon.map((ring) => ring.map(([lon, lat]): LngLat => [lon, lat]));
    if (rings.some((ring) => !ringIsSimple(ring))) return false;
    for (let i = 1; i < rings.length; i++) {
      const hole = rings[i];
      if (!pointInRing(hole[0], rings[0])) return false;
      for (const other of rings.slice(0, i)) {
        if (other !== rings[0] && (pointInRing(hole[0], other) || pointInRing(other[0], hole)))
          return false;
        for (let a = 1; a < hole.length; a++) {
          for (let b = 1; b < other.length; b++) {
            if (segmentsIntersect(hole[a - 1], hole[a], other[b - 1], other[b])) return false;
          }
        }
      }
    }
  }
  return true;
}

/**
 * Why the OSM node now at `node` must stay in the data, or null when nothing
 * outside `owners` refers to it (or no upstream node is there at all, as for a
 * vertex drawn in this session). Tags, another loaded way, and a pending move
 * or merge each keep it.
 */
export function upstreamNodeKeepReason(
  features: FeatureCollection,
  before: MaterializedEditState,
  node: string,
  owners: string[],
): string | null {
  const movedNodes = Object.values(before.geometryEdits).flatMap((edit) => edit.movedNodes ?? []);
  const upstream = buildNodeIndex(features);
  for (const existing of upstream.byId.values()) {
    const moves = movedNodes.filter(
      (move) =>
        move.nodeId === existing.id ||
        (move.nodeId === undefined &&
          coordinateKey(move.from) === coordinateKey(existing.coordinates)),
    );
    const occupiesNode = moves.length
      ? moves.some((move) => coordinateKey(move.to) === node)
      : node === coordinateKey(existing.coordinates);
    const mergeTarget = movedNodes.some(
      (move) => move.targetNodeId === existing.id && coordinateKey(move.to) === node,
    );
    if (!occupiesNode && !mergeTarget) continue;
    if (Object.keys(existing.tags).length) return "This OSM node has tags and must be kept.";
    if (existing.ownerIds.some((id) => !owners.includes(id)))
      return "Another OSM way also uses this node.";
    if (moves.length || mergeTarget) return "This OSM node has a pending move or merge.";
  }
  return null;
}

/** Remove one way reference. The upload planner never deletes the upstream node itself. */
export function deleteOutlineNode(
  features: FeatureCollection,
  before: MaterializedEditState,
  target: BuildingElement,
  node: string,
) {
  const edges = boundary(target).filter(({ start }) => coordinateKey(start) === node);
  if (!edges.length) throw Error("Unknown outline node. Read get_building again.");
  if (edges.length > 1) throw Error("This node is shared by rings of the same outline.");
  const [{ start, polygonIndex, ringIndex, index }] = edges;
  const geometries = allGeometries(features, before);
  for (const [id, geometry] of Object.entries(geometries)) {
    if (id === target.id) continue;
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    for (const rings of polygons)
      for (const ring of rings) {
        for (let i = 1; i < ring.length; i++) {
          const [ax, ay] = ring[i - 1];
          const [bx, by] = ring[i];
          const { closest } = closestPointOnSegment(start, [ax, ay], [bx, by]);
          if (metersBetween(start, closest) <= NODE_REUSE_METERS)
            throw Error("This node is on another loaded footprint's boundary.");
        }
      }
  }

  const kept = upstreamNodeKeepReason(features, before, node, [target.id]);
  if (kept) throw Error(kept);

  const geometry = removeGeometryRingNode(
    geometries[target.id],
    polygonIndex,
    ringIndex,
    index,
    start,
  );
  if (!geometry || !validFootprint(geometry))
    throw Error("Deleting this node would collapse or cross a ring.");
  const next = {
    ...before,
    ...planGeometryGesture({
      features,
      geometryEdits: before.geometryEdits,
      createdParts: before.createdParts,
      geometries: { [target.id]: geometry },
    }),
  };
  const problem = geometryTransactionIssue(features, before, next);
  if (problem) throw Error(problem);
  return next;
}
