import Flatten from "@flatten-js/core";
import { ShapeUtils, Vector2 } from "three";
import type { BuildingElement, BuildingProperties, Footprint, LngLat } from "./buildings";
import { boundsCenter, elementBounds, openRing } from "./geometry";
import { levelHeight, verticalExtent } from "./heights";
import type { ROOF_SHAPES } from "./part-tags";

export type Point2 = [number, number];

export interface RoofFootprint {
  outer: Point2[];
  holes: Point2[][];
}

export type RoofShape = (typeof ROOF_SHAPES)[number];
export type RoofOrientation = "along" | "across";

export interface RoofPlan {
  shape: RoofShape;
  /** Ridge alignment relative to the footprint's long axis. */
  orientation: RoofOrientation;
  /** Downslope compass bearing for a directional roof. */
  direction?: number;
  /** Compass text is a look direction that resolves to the hit edge's normal. */
  directionFromCompass: boolean;
  /** Height of the facade/roof join above the building datum. */
  eaves: number;
  /** Height of the roof apex above the building datum. */
  top: number;
}

export interface RoofSurface {
  /** XYZ vertices, ready for a Three.js position attribute. */
  positions: Float32Array;
  /** Present when faces share vertices for smooth normal calculation. */
  indices?: Uint32Array;
  /** Vertical fill between the flat facade extrusion and the shaped roof. */
  wallPositions?: Float32Array;
  /** Reference center used for roof placement and diagnostics. */
  center: Point2;
}

export interface ResolvedRoofPlan {
  plan: RoofPlan;
  /** The footprint whose minimum rectangle establishes the shared roof axis. */
  frameElement: BuildingElement;
  /** True when a part is clipped by the parent building's roof. */
  shared: boolean;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const COMPASS_BEARINGS: Record<string, number> = {
  N: 0,
  NNE: 22.5,
  NE: 45,
  ENE: 67.5,
  E: 90,
  ESE: 112.5,
  SE: 135,
  SSE: 157.5,
  S: 180,
  SSW: 202.5,
  SW: 225,
  WSW: 247.5,
  W: 270,
  WNW: 292.5,
  NW: 315,
  NNW: 337.5,
};

/** Whether the raw tag is one of OSM's named compass directions. */
export function isCompassRoofDirection(value: unknown): boolean {
  return typeof value === "string" && value.trim().toUpperCase() in COMPASS_BEARINGS;
}

/** Parse OSM compass text or degrees into a clockwise bearing from north. */
export function parseRoofDirection(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const normalized = String(value).trim().toUpperCase();
  if (normalized in COMPASS_BEARINGS) return COMPASS_BEARINGS[normalized];
  const degrees = Number(normalized.replace(/°$/, ""));
  if (!Number.isFinite(degrees) || degrees < 0 || degrees > 360) return undefined;
  return degrees === 360 ? 0 : degrees;
}

/**
 * Resolve the shaped-roof section of a solid. Total OSM `height` includes the
 * roof, so the facade ends at `top - roof:height`. Keeping this policy here
 * leaves the extrusion code independent of individual roof types.
 */
export function roofPlan(
  properties: BuildingProperties,
  extent: { base: number; top: number },
  parent?: BuildingProperties,
): RoofPlan | null {
  // Accept common descriptive aliases when reading existing data without ever
  // requiring them from the UI, which writes the standard OSM values.
  const rawShape = properties.roof_shape ?? parent?.roof_shape;
  const shape =
    rawShape === "pyramidal" || rawShape === "pyramid"
      ? "pyramidal"
      : rawShape === "hipped"
        ? "hipped"
        : rawShape === "mansard"
          ? "mansard"
          : rawShape === "dome" || rawShape === "sphere"
            ? "dome"
            : rawShape === "onion"
              ? "onion"
              : rawShape === "gabled"
                ? "gabled"
                : rawShape === "gambrel"
                  ? "gambrel"
                  : rawShape === "round"
                    ? "round"
                    : rawShape === "skillion"
                      ? "skillion"
                      : null;
  if (shape === null) return null;

  const requestedHeight = finiteNumber(properties.roof_height) ?? finiteNumber(parent?.roof_height);
  const availableHeight = extent.top - extent.base;
  if (requestedHeight === undefined || requestedHeight <= 0 || availableHeight <= 0) return null;

  const height = Math.min(requestedHeight, availableHeight);
  const rawOrientation = properties.roof_orientation ?? parent?.roof_orientation;
  const orientation: RoofOrientation = rawOrientation === "across" ? "across" : "along";
  const rawDirection = properties.roof_direction ?? parent?.roof_direction;
  const direction = parseRoofDirection(rawDirection);
  return {
    shape,
    orientation,
    direction,
    directionFromCompass: isCompassRoofDirection(rawDirection),
    eaves: extent.top - height,
    top: extent.top,
  };
}

/**
 * A part that states a top of its own, different from the outline's, is not a
 * sparse copy of the outline tags. Inheriting the outline's roof *frame* would
 * stretch it to the outline's top: the Eiffel Tower's 3 m ticket kiosks carry
 * no roof tags, and without this they take the tower's 0-330 m pyramid.
 */
function ownsVerticalExtent(
  element: BuildingElement,
  parent: BuildingElement,
  metersPerLevel: number,
): boolean {
  if (
    finiteNumber(element.properties.height) === undefined &&
    finiteNumber(element.properties.num_floors) === undefined
  )
    return false;
  const own = verticalExtent(element.properties, metersPerLevel);
  const outline = verticalExtent(parent.properties, metersPerLevel);
  return Math.abs(own.top - outline.top) > 0.01;
}

/** Footprint that owns the independent roof frame for an element. */
export function roofFrameElement(
  element: BuildingElement,
  parent: BuildingElement,
  metersPerLevel: number = levelHeight(parent.properties),
): BuildingElement {
  const ownShape =
    typeof element.properties.roof_shape === "string" &&
    element.properties.roof_shape.trim() !== "";
  const ownHeight = finiteNumber(element.properties.roof_height) !== undefined;
  const ownOrientation =
    typeof element.properties.roof_orientation === "string" &&
    element.properties.roof_orientation.trim() !== "";
  const effectiveShape = element.properties.roof_shape ?? parent.properties.roof_shape;
  const ownDirection =
    effectiveShape === "skillion" &&
    typeof element.properties.roof_direction === "string" &&
    element.properties.roof_direction.trim() !== "";
  const shared =
    element.id !== parent.id &&
    !ownShape &&
    !ownHeight &&
    !ownOrientation &&
    !ownDirection &&
    !ownsVerticalExtent(element, parent, metersPerLevel);
  return shared ? parent : element;
}

/**
 * A part with its own shape, height, orientation, direction — or simply its own
 * top — is an independent roof; it still reads shape and profile from the
 * outline, but measured against its own extent. Without any of them it is a
 * clipping solid under the parent building's roof, sharing the parent's height,
 * profile and axis so adjacent untagged parts meet on one continuous surface.
 */
export function resolvedRoofPlan(
  element: BuildingElement,
  parent: BuildingElement,
  metersPerLevel: number,
): ResolvedRoofPlan | null {
  const frameElement = roofFrameElement(element, parent, metersPerLevel);
  const shared = element.id !== parent.id && frameElement.id === parent.id;
  const extent = verticalExtent(
    frameElement.properties,
    metersPerLevel,
    frameElement.id === parent.id ? undefined : parent.properties,
  );
  const plan = roofPlan(
    frameElement.properties,
    extent,
    frameElement.id === parent.id ? undefined : parent.properties,
  );
  return plan ? { plan, frameElement, shared } : null;
}

/** Area-weighted centroid across all outer rings, with a vertex average fallback. */
export function roofCenter(outlines: Point2[][]): Point2 {
  let weightedX = 0;
  let weightedY = 0;
  let totalArea = 0;
  let fallbackX = 0;
  let fallbackY = 0;
  let fallbackCount = 0;

  for (const outline of outlines) {
    if (outline.length < 3) continue;
    let twiceArea = 0;
    let centroidX = 0;
    let centroidY = 0;
    for (let index = 0; index < outline.length; index++) {
      const current = outline[index];
      const next = outline[(index + 1) % outline.length];
      const cross = current[0] * next[1] - next[0] * current[1];
      twiceArea += cross;
      centroidX += (current[0] + next[0]) * cross;
      centroidY += (current[1] + next[1]) * cross;
      fallbackX += current[0];
      fallbackY += current[1];
      fallbackCount++;
    }
    if (Math.abs(twiceArea) < 1e-9) continue;
    const area = Math.abs(twiceArea) / 2;
    weightedX += (centroidX / (3 * twiceArea)) * area;
    weightedY += (centroidY / (3 * twiceArea)) * area;
    totalArea += area;
  }

  if (totalArea > 0) return [weightedX / totalArea, weightedY / totalArea];
  return fallbackCount > 0 ? [fallbackX / fallbackCount, fallbackY / fallbackCount] : [0, 0];
}

/**
 * Collapse the top outline of a building part to one center point. Each edge
 * becomes one hard-shaded triangular roof face; adding another roof type later
 * means adding another surface builder beside this one.
 */
export function pyramidalRoofSurface(
  outlines: Point2[][],
  eaves: number,
  top: number,
): RoofSurface | null {
  const usable = outlines.filter((outline) => outline.length >= 3);
  if (usable.length === 0 || top <= eaves) return null;
  const center = roofCenter(usable);
  const positions: number[] = [];

  for (const outline of usable) {
    for (let index = 0; index < outline.length; index++) {
      const start = outline[index];
      const end = outline[(index + 1) % outline.length];
      // Keep face normals pointing upward regardless of source ring winding.
      const edgeX = end[0] - start[0];
      const edgeY = end[1] - start[1];
      const apexX = center[0] - start[0];
      const apexY = center[1] - start[1];
      const normalY = edgeY * apexX - edgeX * apexY;
      const triangle =
        normalY >= 0
          ? [start[0], eaves, start[1], end[0], eaves, end[1], center[0], top, center[1]]
          : [end[0], eaves, end[1], start[0], eaves, start[1], center[0], top, center[1]];
      positions.push(...triangle);
    }
  }

  return { positions: Float32Array.from(positions), center };
}

type StraightSkeletonBuilder = (typeof import("straight-skeleton"))["SkeletonBuilder"];
type StraightSkeletonModule = typeof import("straight-skeleton") & {
  default?: typeof import("straight-skeleton");
};
type StraightSkeletonVertex = [number, number, number];

let straightSkeletonBuilder: StraightSkeletonBuilder | null = null;
let straightSkeletonInitialization: Promise<boolean> | null = null;

/** True once the skeleton engine can build hipped roofs rather than pyramids. */
export function hippedRoofGeometryReady(): boolean {
  return straightSkeletonBuilder !== null;
}

/** Initialize the browser-only CGAL/Wasm engine once before building hipped roofs. */
export function initializeHippedRoofGeometry(): Promise<boolean> {
  if (straightSkeletonBuilder) return Promise.resolve(true);
  if (straightSkeletonInitialization) return straightSkeletonInitialization;
  if (typeof window === "undefined") return Promise.resolve(false);

  straightSkeletonInitialization = import("straight-skeleton")
    .then(async (loadedModule) => {
      const skeletonModule = loadedModule as StraightSkeletonModule;
      const SkeletonBuilder =
        skeletonModule.SkeletonBuilder ?? skeletonModule.default?.SkeletonBuilder;
      if (!SkeletonBuilder) return false;
      await SkeletonBuilder.init();
      straightSkeletonBuilder = SkeletonBuilder;
      return true;
    })
    .catch(() => false);
  return straightSkeletonInitialization;
}

function samePoint(first: Point2, second: Point2): boolean {
  return first[0] === second[0] && first[1] === second[1];
}

function skeletonRing(points: Point2[], counterClockwise: boolean): Point2[] | null {
  const ring: Point2[] = [];
  for (const point of points) {
    if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) return null;
    if (!ring.length || !samePoint(ring[ring.length - 1], point)) ring.push(point);
  }
  if (ring.length > 1 && samePoint(ring[0], ring[ring.length - 1])) ring.pop();
  if (ring.length < 3 || Math.abs(signedArea(ring)) <= 1e-9) return null;
  const directed = oriented(ring, counterClockwise);
  return [...directed, directed[0]];
}

/**
 * The polygon the skeleton engine is given: the outer ring counter-clockwise and
 * each hole clockwise, closed, so material lies left of every ring.
 *
 * A courtyard that touches another ring — sharing a corner with the outer wall
 * where it reaches a corner tower mapped as a part of its own, or with another
 * courtyard — is valid OSM, but the engine cannot take it: alone it fails, and
 * with a few such courtyards it searches for seconds and gigabytes first,
 * freezing the editor on every redraw (ADR 0017). Each courtyard corner that
 * close to another ring steps into its own courtyard along the bisector of its
 * two walls' courtyard-side normals. The gap is measured on `span`, so builds
 * of one footprint step its courtyards alike.
 */
function skeletonRings(
  outer: Point2[],
  holes: Point2[][],
  span: Point2[] = outer,
): Point2[][] | null {
  const outerRing = skeletonRing(outer, true);
  if (!outerRing) return null;
  const holeRings: Point2[][] = [];
  for (const hole of holes) {
    const ring = skeletonRing(hole, false);
    if (!ring) return null;
    holeRings.push(ring);
  }
  // Two sheet tolerances, 14 mm across a 20 m building: the sheet then does not
  // weld a moved corner back onto the one it left.
  const gap = 2 * sheetTolerance(span);
  const rings = [outerRing, ...holeRings];
  const intoCourtyard = (from: Point2, to: Point2): Point2 | null => {
    const direction = unitDirection(from, to);
    return direction && [direction[1], -direction[0]];
  };
  const separated = holeRings.map((hole) => {
    const others = rings.filter((ring) => ring !== hole);
    const open = hole.slice(0, -1);
    const moved = open.map((point, index): Point2 => {
      if (distanceToRings(point, others) > gap) return point;
      const incoming = intoCourtyard(open[(index + open.length - 1) % open.length], point);
      const outgoing = intoCourtyard(point, open[(index + 1) % open.length]);
      if (!incoming || !outgoing) return point;
      const step =
        unitDirection([0, 0], [incoming[0] + outgoing[0], incoming[1] + outgoing[1]]) ?? incoming;
      return [point[0] + step[0] * gap, point[1] + step[1] * gap];
    });
    return [...moved, moved[0]];
  });
  return [outerRing, ...separated];
}

function skeletonFace(vertices: StraightSkeletonVertex[]): StraightSkeletonVertex[] {
  const face: StraightSkeletonVertex[] = [];
  for (const vertex of vertices) {
    const previous = face[face.length - 1];
    if (!previous || previous[0] !== vertex[0] || previous[1] !== vertex[1]) face.push(vertex);
  }
  if (
    face.length > 1 &&
    face[0][0] === face[face.length - 1][0] &&
    face[0][1] === face[face.length - 1][1]
  )
    face.pop();
  return face;
}

type SkeletonProgress = (progress: number) => number;

/**
 * Corners of one roof closer than this fraction of the footprint's span are one
 * corner, and a corner this close to an edge lies on it. That is 7 mm across a
 * 20 m building: far below anything visible, well above the single precision
 * the skeleton engine reports its corners in, and above what a consumer welds
 * once the roof is scaled down: Mapgen merges corners 0.0001 mm apart, which is
 * 0.6 mm on the ground at 1:6000, and 3e-4 clears that on any footprint wider
 * than about 2 m.
 */
const SHEET_TOLERANCE_RATIO = 3e-4;
/** A needle's short edge collapses when it is at most this many tolerances. */
const SHEET_NEEDLE_EDGE_RATIO = 8;
/** Rounds of needle collapsing before the sheet is taken as it is. */
const SHEET_NEEDLE_PASSES = 4;

/** A roof corner in plan, with a third value the caller lifts it by. */
type SheetPoint = [number, number, number];

interface SheetFace {
  /** Index of the input face this piece of sheet came from. */
  source: number;
  /** Triangles over the sheet's corner ids. */
  triangles: [number, number, number][];
  /** Its rings after welding, as corner ids, each corner on them included. */
  rings: number[][];
}

interface RoofSheet {
  corners: SheetPoint[];
  faces: SheetFace[];
}

function planDistanceToSegment(point: SheetPoint, start: SheetPoint, end: SheetPoint): number {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const squared = dx * dx + dy * dy;
  const along =
    squared === 0
      ? 0
      : Math.max(
          0,
          Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / squared),
        );
  return Math.hypot(point[0] - (start[0] + dx * along), point[1] - (start[1] + dy * along));
}

/** Split a ring that passes one corner twice into the loops it pinches into. */
function loopsAtRevisits(ring: number[]): number[][] {
  const loops: number[][] = [];
  const open: number[] = [];
  const position = new Map<number, number>();
  for (const corner of ring) {
    const seen = position.get(corner);
    if (seen === undefined) {
      position.set(corner, open.length);
      open.push(corner);
      continue;
    }
    const loop = open.splice(seen + 1);
    for (const removed of loop) position.delete(removed);
    loops.push([corner, ...loop]);
  }
  loops.push(open);
  return loops.filter((loop) => loop.length >= 3);
}

/** A closed ring with points spliced into each edge, in order along it. */
function ringWithInsertions<T>(ring: T[], inserted: (start: T, end: T) => T[]): T[] {
  return ring.flatMap((start, index) => [
    start,
    ...inserted(start, ring[(index + 1) % ring.length]),
  ]);
}

/** Give a ring every corner of the sheet that lies on one of its edges. */
function ringWithCornersOnEdges(
  ring: number[],
  corners: SheetPoint[],
  live: number[],
  tolerance: number,
): number[] {
  return ringWithInsertions(ring, (start, end) => {
    const [sx, sy] = corners[start];
    const [ex, ey] = corners[end];
    const length = Math.hypot(ex - sx, ey - sy);
    if (length <= tolerance) return [];
    const onEdge: { corner: number; along: number }[] = [];
    for (const corner of live) {
      if (corner === start || corner === end) continue;
      const point = corners[corner];
      if (
        point[0] < Math.min(sx, ex) - tolerance ||
        point[0] > Math.max(sx, ex) + tolerance ||
        point[1] < Math.min(sy, ey) - tolerance ||
        point[1] > Math.max(sy, ey) + tolerance
      )
        continue;
      const along = ((point[0] - sx) * (ex - sx) + (point[1] - sy) * (ey - sy)) / length;
      if (along <= tolerance || along >= length - tolerance) continue;
      if (planDistanceToSegment(point, corners[start], corners[end]) > tolerance) continue;
      onEdge.push({ corner, along });
    }
    return onEdge.sort((first, second) => first.along - second.along).map(({ corner }) => corner);
  });
}

/**
 * Which corners of a ring shape it. A corner is dropped while it, and every
 * corner dropped between its kept neighbours, lies within tolerance of the line
 * those neighbours span; the straightest goes first, so a run of tiny zig-zag
 * skeleton steps is flattened as a whole rather than in ring order. Triangulating
 * only the kept corners means no triangle has three corners on one line.
 */
function shapingCorners(ring: number[], corners: SheetPoint[], tolerance: number): boolean[] {
  const keep = ring.map(() => true);
  const count = ring.length;
  let kept = count;
  const step = (from: number, direction: number) => {
    let index = from;
    do index = (index + direction + count) % count;
    while (!keep[index] && index !== from);
    return index;
  };
  // How far the run a corner would merge into strays from its chord.
  const deviation = (index: number): number => {
    const previous = step(index, -1);
    const next = step(index, 1);
    let worst = 0;
    for (let between = (previous + 1) % count; between !== next; between = (between + 1) % count)
      worst = Math.max(
        worst,
        planDistanceToSegment(corners[ring[between]], corners[ring[previous]], corners[ring[next]]),
      );
    return worst;
  };
  while (kept > 2) {
    let best = -1;
    let bestDeviation = tolerance;
    for (let index = 0; index < count; index++) {
      if (!keep[index]) continue;
      const candidate = deviation(index);
      if (candidate > bestDeviation) continue;
      best = index;
      bestDeviation = candidate;
    }
    if (best < 0) break;
    keep[best] = false;
    kept--;
  }
  return keep;
}

/**
 * Triangulate one face from its shaping corners, then hand every dropped corner
 * back to the triangle on whose edge it lies, fanning that triangle out from
 * its opposite corner. The face keeps every corner its neighbours share with it
 * without any triangle running three corners along one line.
 *
 * A face thinner than the tolerance has no shaping triangle and yields none.
 * A face with area that still cannot be triangulated yields null, so the roof
 * falls back rather than rendering with a hole.
 */
function triangulateSheetFace(
  rings: number[][],
  corners: SheetPoint[],
  tolerance: number,
): [number, number, number][] | null {
  const kept = rings.map((ring) => shapingCorners(ring, corners, tolerance));
  const shaped = rings.map((ring, ringIndex) => ring.filter((_, index) => kept[ringIndex][index]));
  if (shaped[0].length < 3) return [];
  const holes = shaped.slice(1).filter((hole) => hole.length >= 3);
  const ids = [...shaped[0], ...holes.flat()];
  const toVector = (corner: number) => new Vector2(corners[corner][0], corners[corner][1]);
  const triangles: [number, number, number][] = ShapeUtils.triangulateShape(
    shaped[0].map(toVector),
    holes.map((hole) => hole.map(toVector)),
  ).map(([first, second, third]) => [ids[first], ids[second], ids[third]]);
  if (triangles.length === 0) return null;
  let unplaced = false;

  rings.forEach((ring, ringIndex) => {
    if (shaped[ringIndex].length < 3) return;
    const keep = kept[ringIndex];
    const count = ring.length;
    for (let start = 0; start < count; start++) {
      if (!keep[start]) continue;
      const between: number[] = [];
      let end = (start + 1) % count;
      while (!keep[end]) {
        between.push(ring[end]);
        end = (end + 1) % count;
      }
      if (between.length === 0) continue;
      const first = ring[start];
      const last = ring[end];
      const owner = triangles.findIndex(
        (triangle) => triangle.includes(first) && triangle.includes(last),
      );
      const opposite =
        owner < 0
          ? undefined
          : triangles[owner].find((corner) => corner !== first && corner !== last);
      if (opposite === undefined) {
        unplaced = true;
        continue;
      }
      const chain = [first, ...between, last];
      const fan = chain
        .slice(0, -1)
        .map((corner, index): [number, number, number] => [corner, chain[index + 1], opposite]);
      triangles.splice(owner, 1, ...fan);
    }
  });
  return unplaced ? null : withoutSlivers(triangles, corners, tolerance);
}

/** A triangle's smallest height in plan: its area over its longest edge. */
function thickness(triangle: [number, number, number], corners: SheetPoint[]): number {
  const [a, b, c] = triangle.map((corner) => corners[corner]);
  const longest = Math.max(
    Math.hypot(b[0] - a[0], b[1] - a[1]),
    Math.hypot(c[0] - b[0], c[1] - b[1]),
    Math.hypot(a[0] - c[0], a[1] - c[1]),
  );
  if (longest === 0) return 0;
  return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / longest;
}

/**
 * Ear clipping can still pair a corner with an edge it nearly touches when many
 * skeleton events crowd one spot, as at the centre of a near-regular tower.
 * Such a sliver is zero area to anyone welding at print resolution. Flip its
 * long edge with the triangle across it: both then fan from the sliver's apex,
 * which removes the sliver without moving a corner.
 */
function withoutSlivers(
  triangles: [number, number, number][],
  corners: SheetPoint[],
  tolerance: number,
): [number, number, number][] {
  const result = triangles.slice();
  for (let attempts = result.length * 4; attempts > 0; attempts--) {
    let flipped = false;
    for (let index = 0; index < result.length && !flipped; index++) {
      const triangle = result[index];
      const points = triangle.map((corner) => corners[corner]);
      const lengths = [0, 1, 2].map((side) => {
        const start = points[side];
        const end = points[(side + 1) % 3];
        return Math.hypot(end[0] - start[0], end[1] - start[1]);
      });
      const side = lengths.indexOf(Math.max(...lengths));
      const start = triangle[side];
      const end = triangle[(side + 1) % 3];
      const apex = triangle[(side + 2) % 3];
      if (planDistanceToSegment(corners[apex], corners[start], corners[end]) > tolerance) continue;
      const across = result.findIndex(
        (other, otherIndex) => otherIndex !== index && other.includes(start) && other.includes(end),
      );
      if (across < 0) continue;
      const opposite = result[across].find((corner) => corner !== start && corner !== end);
      if (opposite === undefined || opposite === apex) continue;
      const first: [number, number, number] = [start, opposite, apex];
      const second: [number, number, number] = [opposite, end, apex];
      // Flip only where both new triangles come out thicker than the sliver,
      // which also keeps a flip from ever undoing itself.
      const sliver = thickness(triangle, corners);
      if (Math.min(thickness(first, corners), thickness(second, corners)) <= sliver) continue;
      result[index] = first;
      result[across] = second;
      flipped = true;
    }
    if (!flipped) break;
  }
  return result;
}

/**
 * Assemble roof faces into one sealed sheet. Faces are built one at a time, from
 * a skeleton reported in single precision or from separately clipped pieces, so
 * corners that are one point arrive a hair apart, and a corner of one face can
 * sit on the middle of its neighbour's edge. Triangulating each face alone then
 * leaves zero-area triangles and T-junctions: harmless on screen, but a crack
 * to anything that closes the roof into a solid.
 *
 * So weld corners within `tolerance` (lowest third value first, which keeps
 * eaves corners where the footprint puts them), give every face every corner
 * lying on its edges, triangulate without collinear ears, flip slivers and
 * collapse needles. Each interior edge then belongs to exactly two triangles
 * and each footprint edge to one.
 */
function roofSheet(
  faces: SheetPoint[][][],
  tolerance: number,
  outline: Point2[][],
): RoofSheet | null {
  const corners: SheetPoint[] = [];
  const cells = new Map<string, number[]>();
  const cell = (value: number) => Math.floor(value / tolerance);
  const weld = (point: SheetPoint): number => {
    const [column, row] = [cell(point[0]), cell(point[1])];
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const candidate of cells.get(`${column + dx}/${row + dy}`) ?? []) {
          const other = corners[candidate];
          if (Math.hypot(other[0] - point[0], other[1] - point[1]) <= tolerance) return candidate;
        }
    corners.push(point);
    const key = `${column}/${row}`;
    cells.set(key, [...(cells.get(key) ?? []), corners.length - 1]);
    return corners.length - 1;
  };

  const welded = faces.map((rings) => rings.map((ring) => ring.map((): number => -1)));
  const order = faces.flatMap((rings, face) =>
    rings.flatMap((ring, ringIndex) =>
      ring.map((point, index) => ({ point, face, ringIndex, index })),
    ),
  );
  order.sort((first, second) => first.point[2] - second.point[2]);
  for (const { point, face, ringIndex, index } of order)
    welded[face][ringIndex][index] = weld(point);

  // A needle — thinner than the tolerance, but with a short edge just past it,
  // as where several skeleton events crowd a near-regular tower's apex — has
  // no flip that thickens it. Collapse that short edge into its lower corner
  // and assemble the faces again, until none is left. A corner on the
  // footprint never moves, eaves and gable ends alike: others collapse into
  // it, so the roof's edge stays on the walls.
  const alias = corners.map((_, index) => index);
  const resolve = (corner: number): number => {
    let current = corner;
    while (alias[current] !== current) current = alias[current];
    return current;
  };
  const onOutline = corners.map(([x, y]) => distanceToRings([x, y], outline) <= tolerance);
  let sheetFaces: SheetFace[] = [];
  for (let pass = 0; pass < SHEET_NEEDLE_PASSES; pass++) {
    const resolved = welded.map((rings) => rings.map((ring) => ring.map(resolve)));
    const live = [...new Set(resolved.flat(2))];
    sheetFaces = [];
    let failed = false;
    resolved.forEach((rings, source) => {
      const holes = rings
        .slice(1)
        .flatMap(loopsAtRevisits)
        .map((hole) => ringWithCornersOnEdges(hole, corners, live, tolerance));
      for (const outer of loopsAtRevisits(rings[0] ?? [])) {
        for (const loop of loopsAtRevisits(
          ringWithCornersOnEdges(outer, corners, live, tolerance),
        )) {
          // A face pinched in two keeps its holes with its first loop.
          const loopRings = [
            loop,
            ...(sheetFaces.some((face) => face.source === source) ? [] : holes),
          ];
          const triangles = triangulateSheetFace(loopRings, corners, tolerance);
          if (!triangles) failed = true;
          else if (triangles.length > 0) sheetFaces.push({ source, triangles, rings: loopRings });
        }
      }
    });

    if (failed) return null;
    let collapsed = false;
    for (const face of sheetFaces) {
      for (const triangle of face.triangles) {
        if (thickness(triangle, corners) > tolerance) continue;
        const edges = [0, 1, 2].map((side) => {
          const start = triangle[side];
          const end = triangle[(side + 1) % 3];
          const length = Math.hypot(
            corners[end][0] - corners[start][0],
            corners[end][1] - corners[start][1],
          );
          return { start, end, length };
        });
        const shortest = edges.reduce((best, edge) => (edge.length < best.length ? edge : best));
        if (shortest.length > tolerance * SHEET_NEEDLE_EDGE_RATIO) continue;
        const [start, end] = [resolve(shortest.start), resolve(shortest.end)];
        if (start === end || (onOutline[start] && onOutline[end])) continue;
        const [keep, drop] =
          onOutline[start] || (!onOutline[end] && corners[start][2] <= corners[end][2])
            ? [start, end]
            : [end, start];
        alias[drop] = keep;
        collapsed = true;
      }
    }
    if (!collapsed) break;
  }
  return sheetFaces.length > 0 ? { corners, faces: sheetFaces } : null;
}

/** Footprint span times the sheet tolerance ratio, never zero. */
function sheetTolerance(points: Point2[]): number {
  return Math.max(capOffsetDistance(points) * SHEET_TOLERANCE_RATIO, 1e-12);
}

function straightSkeletonRoofSurface(
  footprints: RoofFootprint[],
  eaves: number,
  top: number,
  heightAtProgress: SkeletonProgress,
  creaseProgress?: number,
): RoofSurface | null {
  if (!straightSkeletonBuilder || footprints.length === 0 || top <= eaves) return null;

  const positions: number[] = [];
  const indices: number[] = [];
  const roofHeight = top - eaves;

  try {
    for (const footprint of footprints) {
      const rings = skeletonRings(footprint.outer, footprint.holes);
      if (!rings) return null;
      const outer = rings[0];

      const skeleton = straightSkeletonBuilder.buildFromPolygon(rings);
      if (!skeleton) return null;
      const maximumTime = Math.max(...skeleton.vertices.map((vertex) => vertex[2]));
      if (!Number.isFinite(maximumTime) || maximumTime <= 1e-9) return null;

      const faces: SheetPoint[][][] = [];
      for (const polygon of skeleton.polygons) {
        const face = skeletonFace(polygon.map((index) => skeleton.vertices[index]));
        if (face.length < 3) return null;
        faces.push([face.map(([x, y, time]): SheetPoint => [x, y, time])]);
      }
      // The sheet's third value is propagation time, lifted only once the
      // faces are sealed, so a crease can still be cut at a fixed time.
      const sheet = roofSheet(faces, sheetTolerance(outer), rings);
      if (!sheet) return null;

      const lift = ([x, y, time]: SheetPoint): [number, number, number] => {
        const progress = Math.max(0, Math.min(1, time / maximumTime));
        const heightProgress = Math.max(0, Math.min(1, heightAtProgress(progress)));
        return [x, eaves + heightProgress * roofHeight, y];
      };
      const threshold = creaseProgress === undefined ? null : maximumTime * creaseProgress;
      // Where an edge crosses the crease, computed once from the edge's corner
      // ids in a fixed order so both triangles on it get the same point.
      const creasePoints = new Map<string, SheetPoint>();
      const creasePoint = (first: number, second: number, level: number): SheetPoint => {
        const [low, high] = first < second ? [first, second] : [second, first];
        const key = `${low}:${high}`;
        const existing = creasePoints.get(key);
        if (existing) return existing;
        const start = sheet.corners[low];
        const end = sheet.corners[high];
        const along = (level - start[2]) / (end[2] - start[2]);
        const point: SheetPoint = [
          start[0] + (end[0] - start[0]) * along,
          start[1] + (end[1] - start[1]) * along,
          level,
        ];
        creasePoints.set(key, point);
        return point;
      };

      for (const face of sheet.faces) {
        // Each face, and each side of a crease, keeps vertices of its own so
        // the hips, valleys and the mansard break stay hard edges.
        const vertexMaps = [new Map<string, number>(), new Map<string, number>()];
        const vertexFor = (side: number, key: string, point: SheetPoint) => {
          const existing = vertexMaps[side].get(key);
          if (existing !== undefined) return existing;
          const index = pushVertex(positions, lift(point));
          vertexMaps[side].set(key, index);
          return index;
        };
        const addPolygon = (side: number, polygon: { key: string; point: SheetPoint }[]) => {
          if (polygon.length < 3) return;
          const polygonIndices = polygon.map(({ key, point }) => vertexFor(side, key, point));
          for (let index = 1; index < polygonIndices.length - 1; index++)
            pushUpwardTriangle(
              indices,
              positions,
              polygonIndices[0],
              polygonIndices[index],
              polygonIndices[index + 1],
            );
        };
        for (const triangle of face.triangles) {
          const corners = triangle.map((corner) => ({
            corner,
            key: `${corner}`,
            point: sheet.corners[corner],
          }));
          if (threshold === null) {
            addPolygon(0, corners);
            continue;
          }
          const epsilon = maximumTime * 1e-9;
          for (const [side, keepBelow] of [
            [0, true],
            [1, false],
          ] as const) {
            const inside = (point: SheetPoint) =>
              keepBelow ? point[2] <= threshold + epsilon : point[2] >= threshold - epsilon;
            const polygon: { key: string; point: SheetPoint }[] = [];
            corners.forEach((start, index) => {
              const end = corners[(index + 1) % corners.length];
              const startInside = inside(start.point);
              if (startInside) polygon.push(start);
              if (startInside === inside(end.point)) return;
              const [low, high] =
                start.corner < end.corner ? [start.corner, end.corner] : [end.corner, start.corner];
              polygon.push({
                key: `${low}:${high}`,
                point: creasePoint(start.corner, end.corner, threshold),
              });
            });
            addPolygon(side, polygon);
          }
        }
      }
    }
  } catch {
    return null;
  }

  if (indices.length === 0) return null;
  return {
    positions: Float32Array.from(positions),
    indices: Uint32Array.from(indices),
    center: roofCenter(footprints.map((footprint) => footprint.outer)),
  };
}

/**
 * Lift every face of an interior straight skeleton into one equal-pitch roof
 * facet. Reflex footprint corners become valleys, so L, H and T outlines stay
 * one continuous hipped roof instead of being decomposed into rectangles.
 */
export function hippedRoofSurface(
  footprints: RoofFootprint[],
  eaves: number,
  top: number,
): RoofSurface | null {
  return straightSkeletonRoofSurface(footprints, eaves, top, (progress) => progress);
}

/** Streets.gl's mansard break: 30% of the run reaches 60% of the roof rise. */
export const MANSARD_BREAK_PROGRESS = 0.3;
export const MANSARD_BREAK_HEIGHT = 0.6;

export function mansardRoofProgress(progress: number): number {
  const clamped = Math.max(0, Math.min(1, progress));
  return clamped <= MANSARD_BREAK_PROGRESS
    ? (clamped / MANSARD_BREAK_PROGRESS) * MANSARD_BREAK_HEIGHT
    : MANSARD_BREAK_HEIGHT +
        ((clamped - MANSARD_BREAK_PROGRESS) / (1 - MANSARD_BREAK_PROGRESS)) *
          (1 - MANSARD_BREAK_HEIGHT);
}

/** A hipped straight-skeleton roof with a steep lower and shallow upper pitch. */
export function mansardRoofSurface(
  footprints: RoofFootprint[],
  eaves: number,
  top: number,
): RoofSurface | null {
  return straightSkeletonRoofSurface(
    footprints,
    eaves,
    top,
    mansardRoofProgress,
    MANSARD_BREAK_PROGRESS,
  );
}

/** Number of curved bands between a dome's eaves and apex. */
export const DOME_SUBDIVISIONS = 8;

function pushVertex(positions: number[], point: [number, number, number]): number {
  positions.push(...point);
  return positions.length / 3 - 1;
}

/** Add a triangle with its normal facing upward, independent of ring winding. */
function pushUpwardTriangle(
  indices: number[],
  positions: number[],
  first: number,
  second: number,
  third: number,
): void {
  const offset = (index: number, axis: number) => positions[index * 3 + axis];
  const edgeX = offset(second, 0) - offset(first, 0);
  const edgeZ = offset(second, 2) - offset(first, 2);
  const otherX = offset(third, 0) - offset(first, 0);
  const otherZ = offset(third, 2) - offset(first, 2);
  const normalY = edgeZ * otherX - edgeX * otherZ;
  if (normalY >= 0) indices.push(first, second, third);
  else indices.push(second, first, third);
}

/**
 * Build a sphere-like dome by repeatedly lifting and shrinking copies of the
 * footprint ring. Sine controls height and cosine controls horizontal scale,
 * tracing a quarter circle from the eaves to the shared apex.
 */
export function domedRoofSurface(
  outlines: Point2[][],
  eaves: number,
  top: number,
  subdivisions: number = DOME_SUBDIVISIONS,
): RoofSurface | null {
  const usable = outlines.filter((outline) => outline.length >= 3);
  if (usable.length === 0 || top <= eaves) return null;
  const center = roofCenter(usable);
  const steps = Math.max(2, Math.floor(subdivisions));
  const positions: number[] = [];
  const indices: number[] = [];
  const roofHeight = top - eaves;

  for (const outline of usable) {
    const rings: number[][] = [];
    for (let level = 0; level < steps; level++) {
      const progress = level / steps;
      const angle = progress * (Math.PI / 2);
      const scale = Math.cos(angle);
      const height = eaves + Math.sin(angle) * roofHeight;
      rings.push(
        outline.map(([x, z]) =>
          pushVertex(positions, [
            center[0] + (x - center[0]) * scale,
            height,
            center[1] + (z - center[1]) * scale,
          ]),
        ),
      );
    }

    for (let level = 0; level < rings.length - 1; level++) {
      const lower = rings[level];
      const upper = rings[level + 1];
      for (let index = 0; index < outline.length; index++) {
        const next = (index + 1) % outline.length;
        pushUpwardTriangle(indices, positions, lower[index], lower[next], upper[next]);
        pushUpwardTriangle(indices, positions, lower[index], upper[next], upper[index]);
      }
    }

    const apex = pushVertex(positions, [center[0], top, center[1]]);
    const last = rings[rings.length - 1];
    for (let index = 0; index < outline.length; index++) {
      pushUpwardTriangle(indices, positions, last[index], last[(index + 1) % outline.length], apex);
    }
  }

  return {
    positions: Float32Array.from(positions),
    indices: Uint32Array.from(indices),
    center,
  };
}

/** More rings keep the onion's changing slope legible near its pointed apex. */
export const ONION_SUBDIVISIONS = 12;
/** Spread the pointed transition across the upper roof instead of hiding it at the apex. */
const ONION_SHOULDER_POWER = 2;

/**
 * A segmented onion profile whose slope changes continuously from 90 degrees
 * at the eaves to 45 degrees at the apex. The dome term supplies the vertical
 * eaves tangent; the radius correction narrows the upper rings and changes the
 * apex tangent from horizontal to 45 degrees without a separate conical tip.
 */
export function onionRoofSurface(
  outlines: Point2[][],
  eaves: number,
  top: number,
  subdivisions: number = ONION_SUBDIVISIONS,
): RoofSurface | null {
  const usable = outlines.filter((outline) => outline.length >= 3);
  if (usable.length === 0 || top <= eaves) return null;
  const center = roofCenter(usable);
  const steps = Math.max(3, Math.floor(subdivisions));
  const positions: number[] = [];
  const indices: number[] = [];
  const roofHeight = top - eaves;

  for (const outline of usable) {
    const rings: number[][] = [];
    for (let level = 0; level < steps; level++) {
      const progress = level / steps;
      // Cosine spacing keeps samples dense near both endpoint slopes, so the
      // first band reads as vertical and the final bands resolve the 45° apex.
      const angle = (Math.PI / 4) * (1 - Math.cos(Math.PI * progress));
      const scale = Math.cos(angle);
      rings.push(
        outline.map(([x, z], pointIndex) => {
          const radius = Math.hypot(x - center[0], z - center[1]);
          const currentRadius = radius * scale;
          const domeHeight = Math.sqrt(Math.max(0, 1 - scale * scale)) * roofHeight;
          const pointedHeight = domeHeight - currentRadius * (1 - scale) ** ONION_SHOULDER_POWER;
          const previous = rings[rings.length - 1]?.[pointIndex];
          const previousHeight = previous === undefined ? eaves : positions[previous * 3 + 1];
          // The final sampled segment lies exactly on the profile's 45-degree
          // apex tangent: its remaining rise equals its radial run.
          const requestedHeight = level === steps - 1 ? top - currentRadius : eaves + pointedHeight;
          return pushVertex(positions, [
            center[0] + (x - center[0]) * scale,
            Math.max(requestedHeight, previousHeight + (level === 0 ? 0 : 0.001)),
            center[1] + (z - center[1]) * scale,
          ]);
        }),
      );
    }

    for (let level = 0; level < rings.length - 1; level++) {
      const lower = rings[level];
      const upper = rings[level + 1];
      for (let index = 0; index < outline.length; index++) {
        const next = (index + 1) % outline.length;
        pushUpwardTriangle(indices, positions, lower[index], lower[next], upper[next]);
        pushUpwardTriangle(indices, positions, lower[index], upper[next], upper[index]);
      }
    }

    const apex = pushVertex(positions, [center[0], top, center[1]]);
    const last = rings[rings.length - 1];
    for (let index = 0; index < outline.length; index++) {
      pushUpwardTriangle(indices, positions, last[index], last[(index + 1) % outline.length], apex);
    }
  }

  return {
    positions: Float32Array.from(positions),
    indices: Uint32Array.from(indices),
    center,
  };
}

export interface RoofFrame {
  center: Point2;
  /** Ridge direction after applying roof:orientation. */
  axis: Point2;
  /** Unit direction across the two slopes, perpendicular to axis. */
  across: Point2;
  minAlong: number;
  maxAlong: number;
  minAcross: number;
  maxAcross: number;
}

function dot(point: Point2, direction: Point2): number {
  return point[0] * direction[0] + point[1] * direction[1];
}

function boundsAlong(points: Point2[], axis: Point2): Omit<RoofFrame, "center"> {
  const across: Point2 = [-axis[1], axis[0]];
  let minAlong = Infinity;
  let maxAlong = -Infinity;
  let minAcross = Infinity;
  let maxAcross = -Infinity;
  for (const point of points) {
    const along = dot(point, axis);
    const cross = dot(point, across);
    minAlong = Math.min(minAlong, along);
    maxAlong = Math.max(maxAlong, along);
    minAcross = Math.min(minAcross, cross);
    maxAcross = Math.max(maxAcross, cross);
  }
  return { axis, across, minAlong, maxAlong, minAcross, maxAcross };
}

function convexHull(points: Point2[]): Point2[] {
  const sorted = [
    ...new Map(points.map((point) => [`${point[0]}/${point[1]}`, point])).values(),
  ].sort((first, second) => first[0] - second[0] || first[1] - second[1]);
  if (sorted.length <= 2) return sorted;
  const turn = (first: Point2, second: Point2, third: Point2) =>
    (second[0] - first[0]) * (third[1] - first[1]) - (second[1] - first[1]) * (third[0] - first[0]);
  const half = (ordered: Point2[]) => {
    const result: Point2[] = [];
    for (const point of ordered) {
      while (
        result.length >= 2 &&
        turn(result[result.length - 2], result[result.length - 1], point) <= 0
      )
        result.pop();
      result.push(point);
    }
    return result;
  };
  const lower = half(sorted);
  const upper = half(sorted.slice().reverse());
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

/**
 * Minimum-area oriented bounding rectangle. A minimum rectangle has a side
 * parallel to a convex-hull edge. The longer side is the default ridge axis;
 * `across` rotates the ridge onto the rectangle's shorter side.
 */
export function minimumRoofFrame(
  outlines: Point2[][],
  orientation: RoofOrientation = "along",
): RoofFrame | null {
  const usable = outlines.filter((outline) => outline.length >= 3);
  const points = usable.flat();
  const hull = convexHull(points);
  if (hull.length < 3) return null;

  let best: { area: number; axis: Point2; alongSpan: number; acrossSpan: number } | null = null;
  for (let index = 0; index < hull.length; index++) {
    const start = hull[index];
    const end = hull[(index + 1) % hull.length];
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const length = Math.hypot(dx, dy);
    if (length <= 1e-9) continue;
    const axis: Point2 = [dx / length, dy / length];
    const candidate = boundsAlong(hull, axis);
    const alongSpan = candidate.maxAlong - candidate.minAlong;
    const acrossSpan = candidate.maxAcross - candidate.minAcross;
    const candidateArea = alongSpan * acrossSpan;
    if (best && candidateArea >= best.area - 1e-9) continue;
    best = { area: candidateArea, axis, alongSpan, acrossSpan };
  }
  if (!best) return null;

  const longAxis: Point2 =
    best.alongSpan >= best.acrossSpan ? best.axis : [-best.axis[1], best.axis[0]];
  const ridgeAxis: Point2 = orientation === "across" ? [-longAxis[1], longAxis[0]] : longAxis;
  const frame = boundsAlong(points, ridgeAxis);
  const alongMiddle = (frame.minAlong + frame.maxAlong) / 2;
  const acrossMiddle = (frame.minAcross + frame.maxAcross) / 2;
  return {
    ...frame,
    center: [
      frame.axis[0] * alongMiddle + frame.across[0] * acrossMiddle,
      frame.axis[1] * alongMiddle + frame.across[1] * acrossMiddle,
    ],
  };
}

/** Unit vector in the local east/south plane for a compass bearing. */
function roofDirectionVector(bearing: number): Point2 {
  const radians = (bearing * Math.PI) / 180;
  return [Math.sin(radians), -Math.cos(radians)];
}

/** A frame whose across axis points exactly downhill for roof:direction. */
function directionalRoofFrame(outlines: Point2[][], bearing: number): RoofFrame | null {
  const points = outlines.filter((outline) => outline.length >= 3).flat();
  if (points.length < 3) return null;
  const downhill = roofDirectionVector(bearing);
  const frame = boundsAlong(points, [downhill[1], -downhill[0]]);
  const alongMiddle = (frame.minAlong + frame.maxAlong) / 2;
  const acrossMiddle = (frame.minAcross + frame.maxAcross) / 2;
  return {
    ...frame,
    center: [
      frame.axis[0] * alongMiddle + frame.across[0] * acrossMiddle,
      frame.axis[1] * alongMiddle + frame.across[1] * acrossMiddle,
    ],
  };
}

function cross2(first: Point2, second: Point2): number {
  return first[0] * second[1] - first[1] * second[0];
}

/**
 * Cast from the centroid in a compass look direction and return the normal of
 * the first outer edge hit, oriented into the same half-plane as that look.
 */
export function edgeNormalRoofDirection(
  outlines: Point2[][],
  center: Point2,
  lookBearing: number,
): number {
  const look = roofDirectionVector(lookBearing);
  let best: { distance: number; alignment: number; normal: Point2 } | null = null;
  for (const outline of outlines) {
    for (let index = 0; index < outline.length; index++) {
      const start = outline[index];
      const end = outline[(index + 1) % outline.length];
      const edge: Point2 = [end[0] - start[0], end[1] - start[1]];
      const denominator = cross2(look, edge);
      if (Math.abs(denominator) <= 1e-12) continue;
      const offset: Point2 = [start[0] - center[0], start[1] - center[1]];
      const distance = cross2(offset, edge) / denominator;
      const alongEdge = cross2(offset, look) / denominator;
      if (distance <= 1e-9 || alongEdge < -1e-9 || alongEdge > 1 + 1e-9) continue;

      const length = Math.hypot(edge[0], edge[1]);
      if (length <= 1e-12) continue;
      let normal: Point2 = [-edge[1] / length, edge[0] / length];
      let alignment = dot(normal, look);
      if (alignment < 0) {
        normal = [-normal[0], -normal[1]];
        alignment = -alignment;
      }
      if (
        best &&
        (distance > best.distance + 1e-9 ||
          (Math.abs(distance - best.distance) <= 1e-9 && alignment <= best.alignment))
      )
        continue;
      best = { distance, alignment, normal };
    }
  }
  if (!best) return lookBearing;
  const bearing = (Math.atan2(best.normal[0], -best.normal[1]) * 180) / Math.PI;
  return (bearing + 360) % 360;
}

function openOutline(outline: Point2[]): Point2[] {
  const last = outline[outline.length - 1];
  return outline.length > 1 && outline[0][0] === last[0] && outline[0][1] === last[1]
    ? outline.slice(0, -1)
    : outline;
}

/** Project an OSM footprint to the same local east/south plane as roof geometry. */
export function elementRoofOutlines(element: BuildingElement): Point2[][] {
  const geographic = element.polygons.map((footprint) => openOutline(footprint.outer as Point2[]));
  const points = geographic.flat();
  if (points.length === 0) return [];
  const minLon = Math.min(...points.map((point) => point[0]));
  const maxLon = Math.max(...points.map((point) => point[0]));
  const minLat = Math.min(...points.map((point) => point[1]));
  const maxLat = Math.max(...points.map((point) => point[1]));
  const origin: Point2 = [(minLon + maxLon) / 2, (minLat + maxLat) / 2];
  const cosLat = Math.max(Math.cos((origin[1] * Math.PI) / 180), 0.01);
  return geographic.map((outline) =>
    outline.map(([lon, lat]): Point2 => [(lon - origin[0]) * cosLat, origin[1] - lat]),
  );
}

/** Resolve an arbitrary centroid look ray to the aligned normal of the edge it hits. */
export function roofDirectionFromLook(element: BuildingElement, lookBearing: number): number {
  const outlines = elementRoofOutlines(element);
  const normalizedLook = ((lookBearing % 360) + 360) % 360;
  if (outlines.length === 0) return normalizedLook;
  return edgeNormalRoofDirection(outlines, roofCenter(outlines), normalizedLook);
}

function signedArea(points: Point2[]): number {
  return points.reduce((sum, point, index) => {
    const next = points[(index + 1) % points.length];
    return sum + point[0] * next[1] - next[0] * point[1];
  }, 0);
}

function oriented(points: Point2[], counterClockwise: boolean): Point2[] {
  const isCounterClockwise = signedArea(points) > 0;
  return isCounterClockwise === counterClockwise ? points : points.slice().reverse();
}

function flattenFootprints(footprints: RoofFootprint[]): Flatten.Polygon {
  const polygon = new Flatten.Polygon();
  for (const footprint of footprints) {
    if (footprint.outer.length < 3) continue;
    polygon.addFace(oriented(footprint.outer, true).map(([x, y]) => Flatten.point(x, y)));
    for (const hole of footprint.holes) {
      if (hole.length >= 3)
        polygon.addFace(oriented(hole, false).map(([x, y]) => Flatten.point(x, y)));
    }
  }
  return polygon;
}

/**
 * Lowest rendered roof height over a supporting overlap. A tower's flat base
 * must reach the low side of the roof, not float at its ridge. Clip the actual
 * roof triangles: sampling just footprint corners misses valleys and profile
 * breaks, while rebuilding a roof on the overlap would move its ridge/centre.
 */
export function minimumRoofHeight(
  element: BuildingElement,
  parent: BuildingElement,
  overlap: Footprint[],
  metersPerLevel: number,
): number {
  const extent = verticalExtent(element.properties, metersPerLevel, parent.properties);
  const resolved = resolvedRoofPlan(element, parent, metersPerLevel);
  if (!resolved) return extent.top;
  const origin = boundsCenter(elementBounds(parent));
  const cosLat = Math.cos((origin[1] * Math.PI) / 180);
  const project = ([lon, lat]: LngLat): Point2 => [
    (lon - origin[0]) * 111320 * cosLat,
    (origin[1] - lat) * 111320,
  ];
  const footprints = (polygons: Footprint[]): RoofFootprint[] =>
    polygons.map(({ outer, holes }) => ({
      outer: openRing(outer).map(project),
      holes: holes.map((hole) => openRing(hole).map(project)),
    }));

  try {
    const surface = roofSurface(
      resolved.plan,
      footprints(element.polygons),
      footprints(resolved.frameElement.polygons),
    );
    // The renderer keeps the facade when roof construction fails.
    if (!surface) return resolved.plan.eaves;
    const region = flattenFootprints(footprints(overlap));
    const { positions, indices } = surface;
    const count = indices?.length ?? positions.length / 3;
    let minimum = Infinity;
    for (let i = 0; i < count; i += 3) {
      const a = (indices ? indices[i] : i) * 3;
      const b = (indices ? indices[i + 1] : i + 1) * 3;
      const c = (indices ? indices[i + 2] : i + 2) * 3;
      const start: Point2 = [positions[a], positions[a + 2]];
      const ab: Point2 = [positions[b] - start[0], positions[b + 2] - start[1]];
      const ac: Point2 = [positions[c] - start[0], positions[c + 2] - start[1]];
      const determinant = cross2(ab, ac);
      if (Math.abs(determinant) < 1e-9) continue;
      const triangle = new Flatten.Polygon(
        oriented([start, [positions[b], positions[b + 2]], [positions[c], positions[c + 2]]], true),
      );
      const clipped = Flatten.BooleanOperations.intersect(region, triangle);
      for (const vertex of clipped.vertices) {
        const offset: Point2 = [vertex.x - start[0], vertex.y - start[1]];
        const height =
          positions[a + 1] +
          (cross2(offset, ac) / determinant) * (positions[b + 1] - positions[a + 1]) +
          (cross2(ab, offset) / determinant) * (positions[c + 1] - positions[a + 1]);
        minimum = Math.min(minimum, height);
      }
    }
    return Number.isFinite(minimum)
      ? Math.max(resolved.plan.eaves, Math.min(extent.top, minimum))
      : extent.top;
  } catch {
    // A failed intersection must not invent a lower support height.
    return extent.top;
  }
}

function pointAt(frame: RoofFrame, along: number, across: number): Point2 {
  return [
    frame.axis[0] * along + frame.across[0] * across,
    frame.axis[1] * along + frame.across[1] * across,
  ];
}

function bandPolygon(frame: RoofFrame, low: number, high: number): Flatten.Polygon {
  const span = Math.max(frame.maxAlong - frame.minAlong, frame.maxAcross - frame.minAcross, 1);
  const start = frame.minAlong - span;
  const end = frame.maxAlong + span;
  return new Flatten.Polygon([
    pointAt(frame, start, low),
    pointAt(frame, end, low),
    pointAt(frame, end, high),
    pointAt(frame, start, high),
  ]);
}

type RoofProfile = (progress: number, frame: RoofFrame, eaves: number, top: number) => number;

function profileHeight(
  point: Point2,
  frame: RoofFrame,
  eaves: number,
  top: number,
  profile: RoofProfile,
): number {
  const width = frame.maxAcross - frame.minAcross;
  if (width <= 1e-9) return eaves;
  const progress = Math.max(0, Math.min(1, (dot(point, frame.across) - frame.minAcross) / width));
  return eaves + profile(progress, frame, eaves, top) * (top - eaves);
}

function addTriangulatedIsland(
  island: Flatten.Polygon,
  bandIndex: number,
  smooth: boolean,
  frame: RoofFrame,
  eaves: number,
  top: number,
  profile: RoofProfile,
  positions: number[],
  indices: number[],
  vertices: Map<string, number>,
): void {
  const faces = ([...island.faces] as Flatten.Face[])
    .map((face) => ({ face, area: face.area() }))
    .sort((first, second) => second.area - first.area);
  const contour = faces[0]?.face.vertices.map((point): Point2 => [point.x, point.y]);
  if (!contour || contour.length < 3) return;
  const holes = faces
    .slice(1)
    .map(({ face }) => face.vertices.map((point): Point2 => [point.x, point.y]))
    .filter((hole) => hole.length >= 3);
  const triangles = ShapeUtils.triangulateShape(
    contour.map(([x, y]) => new Vector2(x, y)),
    holes.map((hole) => hole.map(([x, y]) => new Vector2(x, y))),
  );
  const points = [...contour, ...holes.flat()];
  const indexFor = (point: Point2): number => {
    const height = profileHeight(point, frame, eaves, top, profile);
    // Round bands share separator vertices for smooth normals. Gable halves
    // deliberately do not share the ridge, preserving its hard crease.
    const key = `${smooth ? "" : `${bandIndex}/`}${point[0].toFixed(7)}/${point[1].toFixed(7)}/${height.toFixed(7)}`;
    const existing = vertices.get(key);
    if (existing !== undefined) return existing;
    const index = pushVertex(positions, [point[0], height, point[1]]);
    vertices.set(key, index);
    return index;
  };
  for (const triangle of triangles) {
    pushUpwardTriangle(
      indices,
      positions,
      indexFor(points[triangle[0]]),
      indexFor(points[triangle[1]]),
      indexFor(points[triangle[2]]),
    );
  }
}

function splitRingAt(ring: Point2[], separators: number[], across: Point2): Point2[] {
  return ringWithInsertions(ring, (start, end) => {
    const startAcross = dot(start, across);
    const delta = dot(end, across) - startAcross;
    if (Math.abs(delta) <= 1e-9) return [];
    return separators
      .map((separator) => (separator - startAcross) / delta)
      .filter((at) => at > 1e-8 && at < 1 - 1e-8)
      .sort((first, second) => first - second)
      .map((at): Point2 => [
        start[0] + (end[0] - start[0]) * at,
        start[1] + (end[1] - start[1]) * at,
      ]);
  });
}

function roofWallPositions(
  footprints: RoofFootprint[],
  separators: number[],
  frame: RoofFrame,
  eaves: number,
  top: number,
  profile: RoofProfile,
): Float32Array | undefined {
  const positions: number[] = [];
  for (const footprint of footprints) {
    for (const ring of [footprint.outer, ...footprint.holes]) {
      const sampled = splitRingAt(ring, separators, frame.across);
      for (let index = 0; index < sampled.length; index++) {
        const start = sampled[index];
        const end = sampled[(index + 1) % sampled.length];
        const startTop = profileHeight(start, frame, eaves, top, profile);
        const endTop = profileHeight(end, frame, eaves, top, profile);
        if (startTop <= eaves + 1e-6 && endTop <= eaves + 1e-6) continue;
        positions.push(
          start[0],
          eaves,
          start[1],
          end[0],
          eaves,
          end[1],
          end[0],
          endTop,
          end[1],
          start[0],
          eaves,
          start[1],
          end[0],
          endTop,
          end[1],
          start[0],
          startTop,
          start[1],
        );
      }
    }
  }
  return positions.length > 0 ? Float32Array.from(positions) : undefined;
}

function axialRoofSurface(
  footprints: RoofFootprint[],
  frameFootprints: RoofFootprint[],
  eaves: number,
  top: number,
  subdivisions: number,
  profile: RoofProfile,
  smooth: boolean,
  profileSeparators?: (frame: RoofFrame, eaves: number, top: number) => number[],
  orientation: RoofOrientation = "along",
  direction?: number,
): RoofSurface | null {
  if (footprints.length === 0 || top <= eaves) return null;
  const frameOutlines = frameFootprints.map((footprint) => footprint.outer);
  const frame =
    direction === undefined
      ? minimumRoofFrame(frameOutlines, orientation)
      : directionalRoofFrame(frameOutlines, direction);
  if (!frame || frame.maxAcross - frame.minAcross <= 1e-9) return null;
  const polygon = flattenFootprints(footprints);
  if (polygon.isEmpty() || !polygon.isValid()) return null;

  const steps = Math.max(2, Math.floor(subdivisions));
  const separatorProgress = profileSeparators
    ? profileSeparators(frame, eaves, top)
    : Array.from({ length: steps + 1 }, (_, index) => index / steps);
  const separators = separatorProgress.map(
    (progress) =>
      frame.minAcross + (frame.maxAcross - frame.minAcross) * Math.max(0, Math.min(1, progress)),
  );
  const positions: number[] = [];
  const indices: number[] = [];
  const vertices = new Map<string, number>();
  try {
    for (let index = 0; index < steps; index++) {
      const band = bandPolygon(frame, separators[index], separators[index + 1]);
      const clipped = Flatten.BooleanOperations.intersect(polygon, band);
      for (const island of clipped.splitToIslands()) {
        addTriangulatedIsland(
          island,
          index,
          smooth,
          frame,
          eaves,
          top,
          profile,
          positions,
          indices,
          vertices,
        );
      }
    }
  } catch {
    return null;
  }
  if (indices.length === 0) return null;
  return {
    positions: Float32Array.from(positions),
    indices: Uint32Array.from(indices),
    wallPositions: roofWallPositions(
      footprints,
      separators.slice(1, -1),
      frame,
      eaves,
      top,
      profile,
    ),
    center: frame.center,
  };
}

/** A skeleton face whose apex sits at half its own base length caps a wing. */
const GABLE_CAP_RATIO_TOLERANCE = 0.12;
/** Below this a propagation time reads as sitting on the eaves. */
const SKELETON_EAVES_TIME = 1e-6;

interface SkeletonFacet {
  /** Face outline in order, each vertex carrying its propagation time. */
  corners: StraightSkeletonVertex[];
  /** Index into the counter-clockwise outer ring of the edge that swept it. */
  edge: number | null;
  apexTime: number;
}

interface SkeletonFacets {
  facets: SkeletonFacet[];
  /** The open counter-clockwise outer ring the edge indices refer to. */
  outer: Point2[];
  maximumTime: number;
}

function pointKey(x: number, y: number): string {
  return `${x.toFixed(6)}/${y.toFixed(6)}`;
}

/** Endpoint-order independent key, since a face reports its edge either way. */
function undirectedEdgeKey(first: Point2, second: Point2): string {
  const start = pointKey(first[0], first[1]);
  const end = pointKey(second[0], second[1]);
  return start <= end ? `${start}|${end}` : `${end}|${start}`;
}

/**
 * Build a skeleton and attribute every face to the outer edge that swept it.
 * A face carries exactly two eaves-level vertices and those are its generating
 * edge's endpoints, which is what lets a gable suppress individual walls.
 */
function skeletonFacets(
  outer: Point2[],
  holes: Point2[][],
  span: Point2[] = outer,
): SkeletonFacets | null {
  if (!straightSkeletonBuilder) return null;
  const rings = skeletonRings(outer, holes, span);
  if (!rings) return null;
  const outerRing = rings[0];

  let skeleton: ReturnType<StraightSkeletonBuilder["buildFromPolygon"]>;
  try {
    skeleton = straightSkeletonBuilder.buildFromPolygon(rings);
  } catch {
    return null;
  }
  if (!skeleton) return null;
  const maximumTime = Math.max(...skeleton.vertices.map((vertex) => vertex[2]));
  if (!Number.isFinite(maximumTime) || maximumTime <= 1e-9) return null;

  const open = outerRing.slice(0, -1);
  const edgeIndex = new Map<string, number>();
  for (let index = 0; index < open.length; index++)
    edgeIndex.set(undirectedEdgeKey(open[index], open[(index + 1) % open.length]), index);

  const facets: SkeletonFacet[] = [];
  for (const polygon of skeleton.polygons) {
    const corners = skeletonFace(polygon.map((index) => skeleton.vertices[index]));
    if (corners.length < 3) return null;
    const base = corners.filter((vertex) => vertex[2] <= SKELETON_EAVES_TIME);
    facets.push({
      corners,
      edge:
        base.length === 2
          ? (edgeIndex.get(undirectedEdgeKey([base[0][0], base[0][1]], [base[1][0], base[1][1]])) ??
            null)
          : null,
      apexTime: Math.max(...corners.map((vertex) => vertex[2])),
    });
  }
  return { facets, outer: open, maximumTime };
}

/**
 * Outer edges that cap a wing of their own width: the face collapses to a point
 * at half the edge's length, exactly where a hip end would sit. Measuring the
 * apex against the edge itself rather than the whole roof keeps narrow wings and
 * shallow bay windows apart, which a single global threshold cannot do.
 */
function gableCapEdges(built: SkeletonFacets): Set<number> {
  const caps = new Set<number>();
  for (const facet of built.facets) {
    if (facet.edge === null || facet.corners.length !== 3) continue;
    const start = built.outer[facet.edge];
    const end = built.outer[(facet.edge + 1) % built.outer.length];
    const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
    if (length <= 1e-9) continue;
    if (Math.abs(facet.apexTime / length - 0.5) <= GABLE_CAP_RATIO_TOLERANCE) caps.add(facet.edge);
  }
  // Suppressing every wall leaves nothing to slope from; that is a pyramid.
  return caps.size > 0 && caps.size < built.outer.length ? caps : new Set();
}

/** True once a corner turns inward, where one bounding-rectangle ridge is wrong. */
function hasReflexCorner(outer: Point2[]): boolean {
  for (let index = 0; index < outer.length; index++) {
    const previous = outer[(index - 1 + outer.length) % outer.length];
    const point = outer[index];
    const next = outer[(index + 1) % outer.length];
    const incoming: Point2 = [point[0] - previous[0], point[1] - previous[1]];
    const outgoing: Point2 = [next[0] - point[0], next[1] - point[1]];
    if (cross2(incoming, outgoing) < -1e-9) return true;
  }
  return false;
}

/** A span that clears every skeleton apex the footprint can hold. */
function capOffsetDistance(points: Point2[]): number {
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  return Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
}

/**
 * A capped wall slides its corners out along its neighbours' own lines, which
 * must lead away from the outline. Below this cosine between a neighbour and
 * the cap's outward normal the neighbour runs nearly along the cap, so the wall
 * is a kink in a long side rather than the end of a wing, and it keeps its hip.
 */
const GABLE_NEIGHBOUR_MINIMUM_COSINE = 0.5;

function unitDirection(from: Point2, to: Point2): Point2 | null {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  return length <= 1e-12 ? null : [dx / length, dy / length];
}

/** Where `start + t * direction` crosses the line through `other` along `otherDirection`. */
function lineCrossing(
  start: Point2,
  direction: Point2,
  other: Point2,
  otherDirection: Point2,
): number | null {
  const denominator = cross2(direction, otherDirection);
  if (Math.abs(denominator) <= 1e-12) return null;
  return cross2([other[0] - start[0], other[1] - start[1]], otherDirection) / denominator;
}

function segmentsCross(first: Point2, second: Point2, third: Point2, fourth: Point2): boolean {
  const side = (from: Point2, to: Point2, point: Point2) =>
    cross2([to[0] - from[0], to[1] - from[1]], [point[0] - from[0], point[1] - from[1]]);
  const a = side(third, fourth, first);
  const b = side(third, fourth, second);
  const c = side(first, second, third);
  const d = side(first, second, fourth);
  return ((a > 0 && b < 0) || (a < 0 && b > 0)) && ((c > 0 && d < 0) || (c < 0 && d > 0));
}

/** True when no two non-adjacent edges of a closed ring cross. */
function isSimpleRing(ring: Point2[]): boolean {
  for (let first = 0; first < ring.length; first++) {
    for (let second = first + 2; second < ring.length; second++) {
      if (first === 0 && second === ring.length - 1) continue;
      if (
        segmentsCross(
          ring[first],
          ring[(first + 1) % ring.length],
          ring[second],
          ring[(second + 1) % ring.length],
        )
      )
        return false;
    }
  }
  return true;
}

/**
 * Push each capped edge outward by `distance`, sliding its two corners along
 * the neighbouring walls' own lines so the wing grows longer and its hip apex
 * lands outside the original outline. Clipping the lifted skeleton back to the
 * outline then cuts the ridge vertically at that wall, which is what a gable
 * is. Every other wall keeps its line, so its face keeps its plane: propagation
 * time inside the outline is unchanged and the pitch `roof:height` implies
 * holds. Translating the corners along the cap's normal instead would turn any
 * neighbour that is not square to the cap, and could pull it inside the
 * outline, leaving part of the footprint with no roof face at all.
 *
 * A cap whose neighbour does not lead away from the outline is not a wing end
 * and keeps its hip. Returns null when no cap is left or the pushed ring would
 * cross itself, so the caller falls back to the bounding-rectangle sweep.
 */
function ringWithCapsPushedOut(
  outer: Point2[],
  caps: Set<number>,
  distance: number,
): Point2[] | null {
  const count = outer.length;
  const wall = (index: number) => unitDirection(outer[index], outer[(index + 1) % count]);
  // A counter-clockwise ring keeps its interior to the left of every edge.
  const outward = (index: number): Point2 | null => {
    const direction = wall(index);
    return direction && [direction[1], -direction[0]];
  };
  // Dropping one cap turns its wall into a neighbour of the next, so repeat
  // until every cap left has neighbours that lead outward.
  let kept = new Set(caps);
  for (let changed = true; changed;) {
    const current = kept;
    kept = new Set(
      [...current].filter((cap) => {
        const normal = outward(cap);
        if (!normal) return false;
        const previous = (cap - 1 + count) % count;
        const next = (cap + 1) % count;
        // Each neighbour, continued past the corner it shares with the cap.
        const before = current.has(previous) ? normal : wall(previous);
        const after = current.has(next)
          ? normal
          : unitDirection(outer[(cap + 2) % count], outer[next]);
        return (
          before !== null &&
          after !== null &&
          dot(before, normal) >= GABLE_NEIGHBOUR_MINIMUM_COSINE &&
          dot(after, normal) >= GABLE_NEIGHBOUR_MINIMUM_COSINE
        );
      }),
    );
    changed = kept.size !== current.size;
  }
  if (kept.size === 0) return null;

  const pushed = outer.map((point, index): Point2 => {
    const previous = (index - 1 + count) % count;
    const beforeCapped = kept.has(previous);
    const afterCapped = kept.has(index);
    if (!beforeCapped && !afterCapped) return point;
    if (beforeCapped && afterCapped) {
      // Two capped walls meet: the corner is where both offset lines cross.
      const first = outward(previous);
      const second = outward(index);
      if (!first || !second) return point;
      const offset: Point2 = [point[0] + first[0] * distance, point[1] + first[1] * distance];
      const along: Point2 = [-first[1], first[0]];
      const crossing = lineCrossing(
        offset,
        along,
        [point[0] + second[0] * distance, point[1] + second[1] * distance],
        [-second[1], second[0]],
      );
      return crossing === null
        ? offset
        : [offset[0] + along[0] * crossing, offset[1] + along[1] * crossing];
    }
    const cap = afterCapped ? index : previous;
    const normal = outward(cap);
    const slide = afterCapped ? wall(previous) : unitDirection(outer[(index + 1) % count], point);
    if (!normal || !slide) return point;
    const reach = distance / dot(slide, normal);
    return [point[0] + slide[0] * reach, point[1] + slide[1] * reach];
  });

  // Neighbours that close in on each other meet beyond the cap before the
  // offset: the wing then ends in that one point, as an unsuppressed hip would.
  const collapsed = new Set<number>();
  for (const cap of kept) {
    const start = cap;
    const end = (cap + 1) % count;
    if (kept.has((cap - 1 + count) % count) || kept.has(end)) continue;
    const startSlide = unitDirection(outer[start], pushed[start]);
    const endSlide = unitDirection(outer[end], pushed[end]);
    if (!startSlide || !endSlide) continue;
    const startReach = Math.hypot(
      pushed[start][0] - outer[start][0],
      pushed[start][1] - outer[start][1],
    );
    const endReach = Math.hypot(pushed[end][0] - outer[end][0], pushed[end][1] - outer[end][1]);
    const at = lineCrossing(outer[start], startSlide, outer[end], endSlide);
    const endAt = lineCrossing(outer[end], endSlide, outer[start], startSlide);
    if (at === null || endAt === null) continue;
    if (at <= 0 || at >= startReach || endAt <= 0 || endAt >= endReach) continue;
    pushed[start] = [outer[start][0] + startSlide[0] * at, outer[start][1] + startSlide[1] * at];
    collapsed.add(end);
  }
  const ring = pushed.filter((_, index) => !collapsed.has(index));
  return isSimpleRing(ring) ? ring : null;
}

interface TimeField {
  at(point: Point2): number;
  gradient: Point2;
}

/**
 * Propagation time over a face is the distance to that face's own generating
 * edge, so it stays affine and can be read at the points a clip introduces.
 */
function facetTimeField(corners: StraightSkeletonVertex[]): TimeField | null {
  // The engine reports single-precision corners, so a plane through three
  // nearly collinear ones tilts visibly: one measured 4 cm off at a footprint
  // corner its neighbour put on the eaves, opening a crack between the two.
  // The widest triangle of corners pins the plane down best.
  let best: { origin: number; first: number; second: number; determinant: number } | null = null;
  for (let origin = 0; origin < corners.length; origin++) {
    for (let first = origin + 1; first < corners.length; first++) {
      for (let second = first + 1; second < corners.length; second++) {
        const ux = corners[first][0] - corners[origin][0];
        const uy = corners[first][1] - corners[origin][1];
        const vx = corners[second][0] - corners[origin][0];
        const vy = corners[second][1] - corners[origin][1];
        const determinant = ux * vy - uy * vx;
        if (!best || Math.abs(determinant) > Math.abs(best.determinant))
          best = { origin, first, second, determinant };
      }
    }
  }
  if (!best || Math.abs(best.determinant) <= 1e-12) return null;
  const origin = corners[best.origin];
  const ux = corners[best.first][0] - origin[0];
  const uy = corners[best.first][1] - origin[1];
  const vx = corners[best.second][0] - origin[0];
  const vy = corners[best.second][1] - origin[1];
  const du = corners[best.first][2] - origin[2];
  const dv = corners[best.second][2] - origin[2];
  const gradient: Point2 = [
    (du * vy - dv * uy) / best.determinant,
    (dv * ux - du * vx) / best.determinant,
  ];
  return {
    at: (point) =>
      origin[2] + gradient[0] * (point[0] - origin[0]) + gradient[1] * (point[1] - origin[1]),
    gradient,
  };
}

/** A half-plane wide enough to cut any face, bounded by one time isoline. */
function isolineHalfPlane(
  field: TimeField,
  level: number,
  reference: Point2,
  reach: number,
  above: boolean,
): Flatten.Polygon | null {
  const [gx, gy] = field.gradient;
  const squared = gx * gx + gy * gy;
  if (squared <= 1e-18) return null;
  const magnitude = Math.sqrt(squared);
  const shift = (level - field.at(reference)) / squared;
  const base: Point2 = [reference[0] + gx * shift, reference[1] + gy * shift];
  const sign = above ? 1 : -1;
  const corner = (alongScale: number, normalScale: number): Point2 => [
    base[0] + ((-gy / magnitude) * alongScale - (sign * gx * normalScale) / magnitude) * reach,
    base[1] + ((gx / magnitude) * alongScale - (sign * gy * normalScale) / magnitude) * reach,
  ];
  return new Flatten.Polygon(
    oriented([corner(-1, 0), corner(1, 0), corner(1, -1), corner(-1, -1)], true),
  );
}

/** Split a face wherever the profile creases, so the break stays a hard edge. */
function piecesCutAtCreases(
  island: Flatten.Polygon,
  field: TimeField,
  levels: number[],
  reference: Point2,
  reach: number,
): Flatten.Polygon[] {
  let pieces = [island];
  for (const level of levels) {
    const next: Flatten.Polygon[] = [];
    for (const piece of pieces) {
      let cut = false;
      for (const above of [false, true]) {
        const half = isolineHalfPlane(field, level, reference, reach, above);
        if (!half) continue;
        const part = Flatten.BooleanOperations.intersect(piece, half);
        if (part.isEmpty()) continue;
        for (const sub of part.splitToIslands()) next.push(sub);
        cut = true;
      }
      if (!cut) next.push(piece);
    }
    pieces = next;
  }
  return pieces;
}

/** Distance from a point to the nearest footprint wall. */
function distanceToRings(point: Point2, rings: Point2[][]): number {
  let best = Infinity;
  for (const ring of rings) {
    for (let index = 0; index < ring.length; index++) {
      const start = ring[index];
      const end = ring[(index + 1) % ring.length];
      const dx = end[0] - start[0];
      const dy = end[1] - start[1];
      const squared = dx * dx + dy * dy;
      const along =
        squared <= 1e-18
          ? 0
          : Math.max(
              0,
              Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / squared),
            );
      best = Math.min(
        best,
        Math.hypot(point[0] - (start[0] + dx * along), point[1] - (start[1] + dy * along)),
      );
    }
  }
  return best;
}

/** Height fraction from eaves to ridge for a normalized propagation time. */
interface SkeletonProfile {
  at(timeProgress: number): number;
  /** Normalized times where the profile creases and the mesh must split. */
  creases: number[];
}

/** A gabled roof rises straight from every eave to the ridge. */
function gabledSkeletonProfile(): SkeletonProfile {
  return { at: (progress) => progress, creases: [] };
}

/**
 * A gambrel breaks each slope once. The run here is the footprint's inradius
 * rather than a rectangle's half width, so the break sits a fixed distance above
 * the eaves and wraps every wing at one height instead of per bounding box.
 */
function gambrelSkeletonProfile(run: number, rise: number): SkeletonProfile {
  const pitch = Math.atan2(rise, run);
  const offset = Math.max(
    0,
    Math.min(GAMBREL_PITCH_OFFSET, pitch - 1e-6, Math.PI / 2 - pitch - 1e-6),
  );
  const tangent = Math.tan(offset);
  const breakProgress = run <= 1e-9 ? 0.5 : (run - rise * tangent) / 2 / run;
  const breakHeight = rise <= 1e-9 ? 0.5 : (rise + run * tangent) / 2 / rise;
  if (!(breakProgress > 1e-6 && breakProgress < 1 - 1e-6)) return gabledSkeletonProfile();
  return {
    at: (progress) =>
      progress <= breakProgress
        ? (progress / breakProgress) * breakHeight
        : breakHeight + ((progress - breakProgress) / (1 - breakProgress)) * (1 - breakHeight),
    creases: [breakProgress],
  };
}

/** The rings of one clipped, crease-free piece of a skeleton face, lifted. */
function skeletonPieceRings(
  piece: Flatten.Polygon,
  heightAt: (point: Point2) => number,
): SheetPoint[][] {
  const faces = ([...piece.faces] as Flatten.Face[])
    .map((face) => ({ face, area: face.area() }))
    .sort((first, second) => second.area - first.area);
  return faces
    .map(({ face }) =>
      face.vertices.map((point): SheetPoint => [point.x, point.y, heightAt([point.x, point.y])]),
    )
    .filter((ring) => ring.length >= 3);
}

/**
 * Emit a sealed sheet of gabled pieces and close the outline walls it sits on.
 * A piece keeps vertices of its own so ridges and gambrel breaks keep hard
 * creases rather than averaging into a smooth shell.
 */
function addSkeletonSheet(
  sheet: RoofSheet,
  rings: Point2[][],
  eaves: number,
  tolerance: number,
  positions: number[],
  indices: number[],
  walls: number[],
): void {
  for (const face of sheet.faces) {
    const vertices = new Map<number, number>();
    const indexFor = (corner: number): number => {
      const existing = vertices.get(corner);
      if (existing !== undefined) return existing;
      const [x, y, height] = sheet.corners[corner];
      const index = pushVertex(positions, [x, height, y]);
      vertices.set(corner, index);
      return index;
    };
    for (const [first, second, third] of face.triangles)
      pushUpwardTriangle(indices, positions, indexFor(first), indexFor(second), indexFor(third));

    // A piece edge running along a suppressed wall is a gable end: fill it in
    // from the flat eaves to the slope, the way the band sweep fills its ends.
    // It is found with the sheet's own tolerance because welding may have
    // moved a clipped corner that far off the wall; an edge that near a wall
    // and above the eaves can only be on a gable, since every other wall's
    // slope starts at the eaves.
    for (const ring of face.rings) {
      for (let index = 0; index < ring.length; index++) {
        const [startX, startY, startTop] = sheet.corners[ring[index]];
        const [endX, endY, endTop] = sheet.corners[ring[(index + 1) % ring.length]];
        const middle: Point2 = [(startX + endX) / 2, (startY + endY) / 2];
        if (distanceToRings(middle, rings) > tolerance) continue;
        if (startTop <= eaves + 1e-6 && endTop <= eaves + 1e-6) continue;
        walls.push(
          startX,
          eaves,
          startY,
          endX,
          eaves,
          endY,
          endX,
          endTop,
          endY,
          startX,
          eaves,
          startY,
          endX,
          endTop,
          endY,
          startX,
          startTop,
          startY,
        );
      }
    }
  }
}

/**
 * Build a gabled or gambrel roof on the footprint's own straight skeleton.
 * Capped walls are pushed out so their hips fall outside the outline, the lifted
 * skeleton is clipped back to it, and every face is split at the profile's
 * creases. A concave L, T or H outline therefore gets a ridge that follows each
 * wing at one equal pitch, instead of a single bounding-rectangle ridge that
 * runs across the wings and is then clipped.
 *
 * Returns null whenever the outline is one the bounding-rectangle sweep already
 * handles, or the engine is missing, so that path stays the default.
 */
function skeletonGabledSurface(
  footprints: RoofFootprint[],
  frameFootprints: RoofFootprint[],
  eaves: number,
  top: number,
  orientation: RoofOrientation,
  profileFor: (run: number, rise: number) => SkeletonProfile,
): RoofSurface | null {
  // `across` names a rectangle's short axis, which a branched spine has not got.
  if (!straightSkeletonBuilder || orientation !== "along") return null;
  if (footprints.length === 0 || frameFootprints.length === 0 || top <= eaves) return null;

  // The frame carries the roof, exactly as the bounding rectangle does, so a
  // part sharing its outline's roof still lands on that outline's ridge.
  const rings = footprints.flatMap((footprint) => [footprint.outer, ...footprint.holes]);
  const outline = flattenFootprints(footprints);
  if (outline.isEmpty() || !outline.isValid()) return null;

  const positions: number[] = [];
  const indices: number[] = [];
  const walls: number[] = [];
  let sawConcave = false;

  try {
    for (const frame of frameFootprints) {
      const built = skeletonFacets(frame.outer, frame.holes);
      if (!built) return null;
      if (!hasReflexCorner(built.outer) && frame.holes.length === 0) return null;
      sawConcave = true;

      const caps = gableCapEdges(built);
      if (caps.size === 0) return null;

      const reach = capOffsetDistance(built.outer);
      const pushedRing = ringWithCapsPushedOut(built.outer, caps, reach);
      if (!pushedRing) return null;
      const pushed = skeletonFacets(pushedRing, frame.holes, frame.outer);
      if (!pushed) return null;

      // The unsuppressed skeleton states the outline's true ridge time, and the
      // suppressed walls only move away, so this keeps the pitch the tag asks.
      const run = built.maximumTime;
      const profile = profileFor(run, top - eaves);
      const tolerance = sheetTolerance(built.outer);

      const pieces: SheetPoint[][][] = [];
      for (const facet of pushed.facets) {
        const field = facetTimeField(facet.corners);
        if (!field) continue;
        const face = new Flatten.Polygon(
          oriented(
            facet.corners.map(([x, y]): Point2 => [x, y]),
            true,
          ),
        );
        if (face.isEmpty()) continue;
        const clipped = Flatten.BooleanOperations.intersect(outline, face);
        if (clipped.isEmpty()) continue;
        const reference: Point2 = [facet.corners[0][0], facet.corners[0][1]];
        const heightAt = (point: Point2): number =>
          eaves + profile.at(Math.max(0, Math.min(1, field.at(point) / run))) * (top - eaves);
        for (const island of clipped.splitToIslands())
          for (const cut of piecesCutAtCreases(
            island,
            field,
            profile.creases.map((crease) => crease * run),
            reference,
            reach * 4,
          ))
            pieces.push(skeletonPieceRings(cut, heightAt));
      }
      // Pieces are clipped one at a time, so seal them into one sheet before
      // lifting: neighbours then share every corner, at one height.
      const sheet = roofSheet(pieces, tolerance, rings);
      if (!sheet) return null;
      addSkeletonSheet(sheet, rings, eaves, tolerance, positions, indices, walls);
    }
  } catch {
    return null;
  }

  if (!sawConcave || indices.length === 0) return null;
  return {
    positions: Float32Array.from(positions),
    indices: Uint32Array.from(indices),
    wallPositions: walls.length > 0 ? Float32Array.from(walls) : undefined,
    center: roofCenter(footprints.map((footprint) => footprint.outer)),
  };
}

/** Two planar slopes meeting at the oriented ridge of the minimum rectangle. */
export function gabledRoofSurface(
  footprints: RoofFootprint[],
  frameFootprints: RoofFootprint[],
  eaves: number,
  top: number,
  orientation: RoofOrientation = "along",
): RoofSurface | null {
  return (
    skeletonGabledSurface(
      footprints,
      frameFootprints,
      eaves,
      top,
      orientation,
      gabledSkeletonProfile,
    ) ??
    axialRoofSurface(
      footprints,
      frameFootprints,
      eaves,
      top,
      2,
      (progress) => 1 - Math.abs(progress * 2 - 1),
      false,
      undefined,
      orientation,
    )
  );
}

const GAMBREL_PITCH_OFFSET = Math.PI / 12;

/**
 * Split a gabled half into two equal-length panels rotated equally around its
 * original pitch. A 45° gable therefore becomes 60° below the break and 30°
 * above it while retaining the original eaves, ridge and `roof:height`.
 */
function gambrelBreak(
  frame: RoofFrame,
  eaves: number,
  top: number,
): {
  progress: number;
  height: number;
} {
  const halfRun = (frame.maxAcross - frame.minAcross) / 2;
  const rise = top - eaves;
  const pitch = Math.atan2(rise, halfRun);
  // Extremely shallow or steep tagged roofs cannot be rotated by the full
  // 15° without one panel becoming horizontal or folding back on itself.
  const offset = Math.max(
    0,
    Math.min(GAMBREL_PITCH_OFFSET, pitch - 1e-6, Math.PI / 2 - pitch - 1e-6),
  );
  const offsetTangent = Math.tan(offset);
  const lowerRun = (halfRun - rise * offsetTangent) / 2;
  const lowerRise = (rise + halfRun * offsetTangent) / 2;
  return {
    progress: lowerRun / (halfRun * 2),
    height: lowerRise / rise,
  };
}

/** Four planar bands whose break bisects the sloped path on each roof side. */
export function gambrelRoofSurface(
  footprints: RoofFootprint[],
  frameFootprints: RoofFootprint[],
  eaves: number,
  top: number,
  orientation: RoofOrientation = "along",
): RoofSurface | null {
  const skeleton = skeletonGabledSurface(
    footprints,
    frameFootprints,
    eaves,
    top,
    orientation,
    gambrelSkeletonProfile,
  );
  if (skeleton) return skeleton;
  return axialRoofSurface(
    footprints,
    frameFootprints,
    eaves,
    top,
    4,
    (progress, frame, roofEaves, roofTop) => {
      const roofBreak = gambrelBreak(frame, roofEaves, roofTop);
      const distanceFromEdge = Math.min(progress, 1 - progress);
      return distanceFromEdge <= roofBreak.progress
        ? (distanceFromEdge / roofBreak.progress) * roofBreak.height
        : roofBreak.height +
            ((distanceFromEdge - roofBreak.progress) / (0.5 - roofBreak.progress)) *
              (1 - roofBreak.height);
    },
    false,
    (frame, roofEaves, roofTop) => {
      const roofBreak = gambrelBreak(frame, roofEaves, roofTop);
      return [0, roofBreak.progress, 0.5, 1 - roofBreak.progress, 1];
    },
    orientation,
  );
}

/** Number of strips used to approximate the circular cross-section of a round roof. */
export const ROUND_SUBDIVISIONS = 12;

/** A barrel roof: the gabled footprint cut against a segmented semicircular arch. */
export function roundRoofSurface(
  footprints: RoofFootprint[],
  frameFootprints: RoofFootprint[],
  eaves: number,
  top: number,
  subdivisions: number = ROUND_SUBDIVISIONS,
  orientation: RoofOrientation = "along",
): RoofSurface | null {
  return axialRoofSurface(
    footprints,
    frameFootprints,
    eaves,
    top,
    subdivisions,
    (progress) => Math.sqrt(Math.max(0, 1 - (progress * 2 - 1) ** 2)),
    true,
    undefined,
    orientation,
  );
}

/** A single plane falling from the high edge toward roof:direction. */
export function skillionRoofSurface(
  footprints: RoofFootprint[],
  frameFootprints: RoofFootprint[],
  eaves: number,
  top: number,
  direction?: number,
  directionFromCompass: boolean = false,
): RoofSurface | null {
  const frameOutlines = frameFootprints.map((footprint) => footprint.outer);
  const resolvedDirection =
    direction !== undefined && directionFromCompass
      ? edgeNormalRoofDirection(frameOutlines, roofCenter(frameOutlines), direction)
      : direction;
  return axialRoofSurface(
    footprints,
    frameFootprints,
    eaves,
    top,
    2,
    (progress) => 1 - progress,
    false,
    undefined,
    "along",
    resolvedDirection,
  );
}

/** Dispatch roof geometry without coupling the scene builder to roof types. */
export function roofSurface(
  plan: RoofPlan,
  footprints: RoofFootprint[],
  frameFootprints: RoofFootprint[] = footprints,
  groundOffset: number = 0,
): RoofSurface | null {
  const eaves = plan.eaves + groundOffset;
  const top = plan.top + groundOffset;
  const outlines = footprints.map((footprint) => footprint.outer);
  if (plan.shape === "hipped")
    return hippedRoofSurface(footprints, eaves, top) ?? pyramidalRoofSurface(outlines, eaves, top);
  if (plan.shape === "mansard")
    return mansardRoofSurface(footprints, eaves, top) ?? pyramidalRoofSurface(outlines, eaves, top);
  if (plan.shape === "dome") return domedRoofSurface(outlines, eaves, top);
  if (plan.shape === "onion") return onionRoofSurface(outlines, eaves, top);
  if (plan.shape === "gabled")
    return gabledRoofSurface(footprints, frameFootprints, eaves, top, plan.orientation);
  if (plan.shape === "gambrel")
    return gambrelRoofSurface(footprints, frameFootprints, eaves, top, plan.orientation);
  if (plan.shape === "round")
    return roundRoofSurface(
      footprints,
      frameFootprints,
      eaves,
      top,
      ROUND_SUBDIVISIONS,
      plan.orientation,
    );
  if (plan.shape === "skillion")
    return skillionRoofSurface(
      footprints,
      frameFootprints,
      eaves,
      top,
      plan.direction,
      plan.directionFromCompass,
    );
  return pyramidalRoofSurface(outlines, eaves, top);
}
