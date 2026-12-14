import type { LngLat } from "./buildings";
import { type BlockGrid, type RoofObservation, surveyEvidenceAt } from "./gateway-block-grid";
import type { BlockReader } from "./gateway-reader";
import { closestPointOnSegment, pointInElement, pointsBounds, toFootprints } from "./geometry";
import { gridToLonLat, lonLatToGrid, type GridFrame } from "./surface-grid";

type Row = ReturnType<BlockReader["get_area"]>["buildings"][number];
type Geometry = Row["building"]["geometry"];
type OutlineFinding = Awaited<ReturnType<BlockReader["analyze_outline"]>>["findings"][number];

export interface WallEvidence {
  building: string;
  frame: GridFrame;
  findings: OutlineFinding[];
}

interface FeatureObservation {
  id: string;
  kind: RoofObservation["kind"] | "projection" | "rounded_staircase";
  building: string | null;
  lonLat: LngLat;
  dimensions: { widthM: number; depthM: number; topZ: number | null; reliefM: number | null };
  confidence: "medium" | "high";
  evidence:
    | { source: "survey_grid"; sectors: number; nearbyCells: number }
    | { source: "wall_samples"; edge: string; returns: number; from: LngLat; to: LngLat };
}

type Association = "matched" | "unmatched" | "outside_loaded_outline";
export type BlockFeature = FeatureObservation & {
  matchedParts: string[];
  matchedOutline: boolean;
  status: Association;
};

interface Pattern {
  kind: "opposite_ends" | "repeated_facade";
  features: [string, string];
  buildings: string[];
}

interface Counterpart {
  building: string;
  feature: string;
  lonLat: LngLat;
  confidence: "low";
  evidence: "measured_cell" | "no_sample";
}

const shapes = (row: Row) => ({
  id: row.building.id,
  ...shape(row.building.geometry),
  parts: row.parts.map(({ id, geometry }) => ({ id, ...shape(geometry) })),
});
type BuildingShape = ReturnType<typeof shapes>;
function shape(geometry: Geometry) {
  const polygons = toFootprints(geometry);
  const corners = polygons.flatMap(({ outer }) => outer);
  return { polygons, corners, bbox: pointsBounds(corners) };
}

function metricDistance(a: LngLat, b: LngLat) {
  const cosLat = Math.cos((a[1] * Math.PI) / 180);
  return Math.hypot((a[0] - b[0]) * cosLat, a[1] - b[1]) * 111320;
}

function distanceToOutline(point: LngLat, { polygons }: BuildingShape) {
  let closest = Infinity;
  for (const { outer, holes } of polygons) {
    for (const ring of [outer, ...holes]) {
      for (let i = 1; i < ring.length; i++) {
        const { closest: current } = closestPointOnSegment(point, ring[i - 1], ring[i]);
        closest = Math.min(closest, metricDistance(point, current));
      }
    }
  }
  return closest;
}

function projectionPoint(finding: OutlineFinding, frame: GridFrame, building: BuildingShape) {
  const [u, v] = lonLatToGrid(frame, ...finding.from);
  const [endU, endV] = lonLatToGrid(frame, ...finding.to);
  const length = Math.hypot(endU - u, endV - v);
  const du = (v - endV) / length;
  const dv = (endU - u) / length;
  const middle = (depth: number) =>
    gridToLonLat(frame, (u + endU) / 2 + du * depth, (v + endV) / 2 + dv * depth);
  const sign = pointInElement(middle(0.1), building) ? -1 : 1;
  return middle((sign * finding.depthM) / 2);
}

function isProjection(finding: OutlineFinding) {
  return finding.type === "missing_projection" || finding.type === "possible_rounded_staircase";
}

function roofOwner(lonLat: LngLat, buildings: BuildingShape[]) {
  // A roof summit in the buffer or an unmapped courtyard remains a lead. Prefer an
  // actual containing outline, then a short distance to a loaded wall.
  const inside = buildings.filter((row) => pointInElement(lonLat, row));
  if (inside.length) return inside.length === 1 ? inside[0].id : null;
  const nearby = buildings
    .map((row) => ({ id: row.id, distance: distanceToOutline(lonLat, row) }))
    .filter(({ distance }) => distance <= 2)
    .sort((a, b) => a.distance - b.distance);
  if (!nearby[0] || (nearby[1] && nearby[1].distance - nearby[0].distance < 0.75)) return null;
  return nearby[0].id;
}

function associated(feature: FeatureObservation, building: BuildingShape | undefined) {
  const { lonLat, dimensions, evidence } = feature;
  const fits = (s: ReturnType<typeof shape>, limit: number) => {
    const [west, south, east, north] = s.bbox;
    const width = metricDistance([west, south], [east, south]);
    const depth = metricDistance([west, south], [west, north]);
    return (
      width <= Math.max(3, dimensions.widthM * limit) &&
      depth <= Math.max(3, dimensions.depthM * limit)
    );
  };
  const matchedParts = (building?.parts ?? [])
    .filter((p) => pointInElement(lonLat, p) && (evidence.source === "wall_samples" || fits(p, 3)))
    .map((p) => p.id);
  const matchedOutline = Boolean(
    building &&
    pointInElement(lonLat, building) &&
    (evidence.source === "wall_samples" || (!building.parts.length && fits(building, 1.75))),
  );
  const status: Association =
    matchedParts.length || matchedOutline
      ? "matched"
      : feature.building
        ? "unmatched"
        : "outside_loaded_outline";
  return { ...feature, matchedParts, matchedOutline, status };
}

function similar(a: BlockFeature, b: BlockFeature) {
  const close = (x: number, y: number) => Math.max(x, y) <= 1.7 * Math.min(x, y);
  return (
    a.kind === b.kind &&
    close(a.dimensions.widthM, b.dimensions.widthM) &&
    close(a.dimensions.depthM, b.dimensions.depthM) &&
    (a.dimensions.topZ === null ||
      b.dimensions.topZ === null ||
      Math.abs(a.dimensions.topZ - b.dimensions.topZ) <= 3)
  );
}

function oppositeEnds(
  grid: BlockGrid | undefined,
  building: BuildingShape,
  features: BlockFeature[],
  frame: GridFrame,
) {
  const [minU, minV, maxU, maxV] = pointsBounds(
    building.corners.map((point) => lonLatToGrid(frame, ...point)),
  );
  const bounds = [
    [minU, maxU],
    [minV, maxV],
  ];
  const patterns: Pattern[] = [];
  const possibleMissingCounterparts: Counterpart[] = [];
  for (const feature of features) {
    const pos = lonLatToGrid(frame, ...feature.lonLat);
    for (const [axis, [min, max]] of bounds.entries()) {
      if (max - min < 8 || Math.min(pos[axis] - min, max - pos[axis]) > (max - min) / 5) continue;
      const mirror = gridToLonLat(
        frame,
        axis === 0 ? min + max - pos[0] : pos[0],
        axis === 1 ? min + max - pos[1] : pos[1],
      );
      const tolerance = Math.max(1.5, Math.min(3, feature.dimensions.widthM / 2));
      const match = features
        .filter((other) => other.id !== feature.id && similar(feature, other))
        .map((other) => ({ id: other.id, distance: metricDistance(mirror, other.lonLat) }))
        .filter(({ distance }) => distance <= tolerance)
        .sort((a, b) => a.distance - b.distance)[0];
      if (match) {
        if (feature.id < match.id)
          patterns.push({
            kind: "opposite_ends",
            features: [feature.id, match.id],
            buildings: [building.id],
          });
        continue;
      }
      const plausible =
        feature.evidence.source === "survey_grid"
          ? pointInElement(mirror, building)
          : !pointInElement(mirror, building) && distanceToOutline(mirror, building) <= 3;
      if (
        grid &&
        plausible &&
        !features.some((other) => metricDistance(mirror, other.lonLat) <= tolerance)
      )
        possibleMissingCounterparts.push({
          building: building.id,
          feature: feature.id,
          lonLat: mirror,
          confidence: "low",
          evidence: surveyEvidenceAt(grid, mirror) === null ? "no_sample" : "measured_cell",
        });
    }
  }
  return { patterns, possibleMissingCounterparts };
}

function repeatedFacades(features: BlockFeature[], alreadyPaired: Pattern[]) {
  const patterns: Pattern[] = [];
  for (const [i, first] of features.entries()) {
    if (!first.building || first.evidence.source !== "wall_samples") continue;
    const { from, to } = first.evidence;
    for (const second of features.slice(i + 1)) {
      if (!second.building || second.evidence.source !== "wall_samples" || !similar(first, second))
        continue;
      const { from: otherFrom, to: otherTo } = second.evidence;
      const sameEdge =
        first.building === second.building && first.evidence.edge === second.evidence.edge;
      const nearbyFacade =
        first.building !== second.building &&
        metricDistance(first.lonLat, second.lonLat) <= 40 &&
        [from, to].some((end) =>
          [otherFrom, otherTo].some((other) => metricDistance(end, other) <= 3),
        );
      if (
        (sameEdge || nearbyFacade) &&
        !alreadyPaired.some((p) => p.features.includes(first.id) && p.features.includes(second.id))
      )
        patterns.push({
          kind: "repeated_facade",
          features: [first.id, second.id],
          buildings: [...new Set([first.building, second.building])],
        });
    }
  }
  return patterns;
}

export function blockFeatures(
  original: Row[],
  model: Row[],
  walls: WallEvidence[],
  roofs: RoofObservation[],
  grid: BlockGrid | undefined,
) {
  const buildings = original.map(shapes);
  const before = new Map(buildings.map((row) => [row.id, row]));
  const staged = new Map(model.map(shapes).map((row) => [row.id, row]));
  const withMatches = (f: FeatureObservation) =>
    associated(f, f.building ? staged.get(f.building) : undefined);
  const features = roofs.map((roof, i) =>
    withMatches({
      id: `roof-${i + 1}`,
      kind: roof.kind,
      building: roofOwner(roof.lonLat, buildings),
      lonLat: roof.lonLat,
      dimensions: { widthM: roof.widthM, depthM: roof.depthM, topZ: roof.z, reliefM: roof.dropM },
      confidence: roof.sectors >= 7 && roof.dropM >= 2.5 ? "high" : "medium",
      evidence: { source: "survey_grid", sectors: roof.sectors, nearbyCells: roof.nearby },
    }),
  );
  let index = 0;
  const patterns: Pattern[] = [];
  const possibleMissingCounterparts: Counterpart[] = [];
  for (const { building: id, frame, findings } of walls) {
    const building = before.get(id);
    if (!building) continue;
    for (const finding of findings) {
      if (!isProjection(finding)) continue;
      const lonLat = projectionPoint(finding, frame, building);
      features.push(
        withMatches({
          id: `projection-${++index}`,
          kind: finding.type === "missing_projection" ? "projection" : "rounded_staircase",
          building: id,
          lonLat,
          dimensions: {
            widthM: finding.widthM,
            depthM: finding.depthM,
            topZ: grid ? surveyEvidenceAt(grid, lonLat) : null,
            reliefM: null,
          },
          confidence: finding.returns >= 12 && finding.depthM >= 1 ? "high" : "medium",
          evidence: {
            source: "wall_samples",
            edge: finding.edge,
            from: finding.from,
            to: finding.to,
            returns: finding.returns,
          },
        }),
      );
    }
    const reflected = oppositeEnds(
      grid,
      building,
      features.filter((f) => f.building === id),
      frame,
    );
    patterns.push(...reflected.patterns);
    possibleMissingCounterparts.push(...reflected.possibleMissingCounterparts);
  }
  patterns.push(...repeatedFacades(features, patterns));
  return { features, patterns, possibleMissingCounterparts };
}
