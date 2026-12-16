import { alignmentInfo } from "./scene-ground";
import { residualColour } from "./survey-image";
import area from "@turf/area";
import difference from "@turf/difference";
import intersect from "@turf/intersect";
import union from "@turf/union";
import { featureCollection } from "@turf/helpers";
import type { BuildingWithParts } from "./buildings";
import { renderedRoofSampler } from "./extrude";
import { elementFeature, pointInElement } from "./geometry";
import { levelHeight, verticalExtent } from "./heights";
import type { LidarCloud } from "./lidar";
import { initializeHippedRoofGeometry } from "./roofs";
import { buildSurfaceGrid, gridToLonLat, type SurfaceGrid } from "./surface-grid";

const rounded = (metres: number) => +metres.toFixed(3);
const ABS_RESIDUAL_THRESHOLD_M = 1;

function footprintFit({ building, parts }: BuildingWithParts, reference: BuildingWithParts) {
  const parent = elementFeature(building);
  const wholeArea = area(parent);
  const partsFeatures = parts.map(elementFeature);
  const envelope =
    partsFeatures.length > 1
      ? union(featureCollection(partsFeatures))
      : (partsFeatures[0] ?? parent);
  if (!envelope || !wholeArea) throw Error("The building model has no valid footprint.");
  const gaps = difference(featureCollection([parent, envelope]));
  const outside = difference(featureCollection([envelope, parent]));
  const gapArea = gaps ? area(gaps) : 0;
  const outsideArea = outside ? area(outside) : 0;

  const ref = elementFeature(reference.building);
  const oldFootprint = featureCollection([ref, parent]);
  const outlineIntersection = intersect(oldFootprint);
  const commonArea = outlineIntersection ? area(outlineIntersection) : 0;
  const outlineUnion = area(ref) + wholeArea - commonArea;
  const levels = levelHeight(building.properties);
  const extents = parts.map((part) => verticalExtent(part.properties, levels, building.properties));
  const overlaps = [];
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const shared = intersect(featureCollection([partsFeatures[i], partsFeatures[j]]));
      const sharedArea = shared ? area(shared) : 0;
      if (sharedArea <= 0.01) continue;
      const lower = extents[i].base <= extents[j].base ? extents[i] : extents[j];
      const upper = lower === extents[i] ? extents[j] : extents[i];
      overlaps.push({
        parts: [parts[i].id, parts[j].id],
        areaM2: rounded(sharedArea),
        relation:
          upper.base <= 0
            ? "grounded_overlap"
            : upper.base > lower.top + 0.25
              ? "separated_in_height"
              : "stacked_or_intersecting",
      });
    }
  }
  return {
    outlineIntersectionOverUnion: outlineUnion ? rounded(commonArea / outlineUnion) : null,
    coverage: rounded(Math.max(0, 1 - gapArea / wholeArea)),
    intersectionOverUnion: rounded(Math.max(0, wholeArea - gapArea) / (wholeArea + outsideArea)),
    gapAreaM2: rounded(gapArea),
    outsideAreaM2: rounded(outsideArea),
    gaps: gaps?.geometry ?? null,
    outside: outside?.geometry ?? null,
    overlaps,
  };
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function errorStats(absolute: number[]) {
  if (!absolute.length) return { medianErrorM: null, p90ErrorM: null };
  const medianErrorM = rounded(median(absolute));
  return { medianErrorM, p90ErrorM: rounded(absolute[Math.ceil(absolute.length * 0.9) - 1]) };
}

function largestRegions(
  cells: Map<number, number>,
  columns: number,
  rows: number,
  cellM: number,
  location: (column: number, row: number) => [number, number],
) {
  const unvisited = new Set(
    Array.from(cells)
      .filter(([, error]) => Math.abs(error) >= ABS_RESIDUAL_THRESHOLD_M)
      .map(([id]) => id),
  );
  const regions = [];
  for (const seed of unvisited) {
    unvisited.delete(seed);
    const queue = [seed];
    const residuals = [];
    let left = columns,
      bottom = rows,
      right = 0,
      top = 0;
    for (const id of queue) {
      const row = Math.floor(id / columns),
        column = id % columns;
      const error = cells.get(id) ?? 0;
      residuals.push(error);
      left = Math.min(left, column);
      right = Math.max(right, column);
      bottom = Math.min(bottom, row);
      top = Math.max(top, row);
      const neighbors = [
        row > 0 ? id - columns : -1,
        row + 1 < rows ? id + columns : -1,
        column > 0 ? id - 1 : -1,
        column + 1 < columns ? id + 1 : -1,
      ];
      for (const next of neighbors) {
        if (unvisited.has(next) && Math.sign(cells.get(next) ?? 0) === Math.sign(error)) {
          unvisited.delete(next);
          queue.push(next);
        }
      }
    }
    regions.push({
      sampledAreaM2: rounded(queue.length * cellM * cellM),
      medianResidualM: rounded(median(residuals)),
      corners: [
        location(left, top + 1),
        location(right + 1, top + 1),
        location(right + 1, bottom),
        location(left, bottom),
      ],
    });
  }
  return regions.sort((a, b) => b.sampledAreaM2 - a.sampledAreaM2).slice(0, 10);
}

function heatmapImage(cells: Map<number, number>, columns: number, rows: number): string | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = columns;
  canvas.height = rows;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const image = context.createImageData(columns, rows);
  for (const [index, error] of cells) {
    const row = Math.floor(index / columns);
    const offset = ((rows - row - 1) * columns + (index % columns)) * 4;
    image.data.set([...residualColour(error), 255], offset);
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png");
}

export class MissingSurveyGrid extends Error {}

export interface EvaluationOptions {
  includeImage?: boolean;
  onResidual?: (lon: number, lat: number, metres: number) => void;
  includeParts?: boolean;
  /** Shared reference-grid point index, in ascending order, for each scored return. */
  onPaired?: (index: number) => void;
  onVisible?: (id: string, indices: number[]) => void;
  /** The surface grid over `reference`'s outline, when the caller already built it. */
  grid?: SurfaceGrid | null;
}

export async function evaluateGatewayModel(
  reference: BuildingWithParts,
  model: BuildingWithParts,
  cloud: LidarCloud,
  {
    includeImage = true,
    onResidual,
    includeParts = false,
    onVisible,
    onPaired,
    grid = buildSurfaceGrid(cloud, reference.building.polygons, true),
  }: EvaluationOptions = {},
) {
  if (!grid) throw new MissingSurveyGrid("No usable LiDAR grid.");
  const skeletonReady = await initializeHippedRoofGeometry();
  const sample = renderedRoofSampler(model, grid);
  const predicted = sample();
  const { points, ground, frame, cell, columns, rows } = grid;
  const residuals: number[] = [];
  const buckets = new Map<number, number[]>();
  let usable = 0;
  const heightFloor = ground + 1;
  for (let i = 0; i < points.count; i++) {
    if (points.classes[i] === 2 || points.zs[i] <= heightFloor) continue;
    usable++;
    if (!Number.isFinite(predicted[i])) continue;
    onPaired?.(i);
    const error = points.zs[i] - ground - predicted[i];
    if (onResidual) onResidual(...gridToLonLat(frame, points.us[i], points.vs[i]), error);
    residuals.push(Math.abs(error));
    const column = Math.floor((points.us[i] - frame.uMin) / cell);
    const row = Math.floor((points.vs[i] - frame.vMin) / cell);
    if (column < 0 || column >= columns || row < 0 || row >= rows) continue;
    const index = row * columns + column;
    const bucket = buckets.get(index) ?? [];
    bucket.push(error);
    buckets.set(index, bucket);
  }
  const cells = new Map(Array.from(buckets, ([index, errors]) => [index, median(errors)]));
  const location = (column: number, row: number) =>
    gridToLonLat(frame, frame.uMin + column * cell, frame.vMin + row * cell);

  const levels = levelHeight(model.building.properties);
  const lowerHeights = new Map(
    model.parts.map((part) => [
      part.id,
      verticalExtent(part.properties, levels, model.building.properties).base,
    ]),
  );
  const unsupportedElevatedParts = [];
  for (const part of model.parts) {
    const { base } = verticalExtent(part.properties, levels, model.building.properties);
    if (base <= 0) continue;
    // Look only at positions where this part has evidence. Remove it from the
    // support model but retain the rendering decision about the original base.
    const support = sample((id) => id !== part.id && (lowerHeights.get(id) ?? 0) < base);
    let sampled = 0;
    let touching = 0;
    for (let i = 0; i < points.count; i++) {
      if (points.classes[i] === 2 || points.zs[i] <= heightFloor) continue;
      if (!pointInElement(gridToLonLat(frame, points.us[i], points.vs[i]), part)) continue;
      sampled++;
      if (support[i] >= base - 0.25) touching++;
    }
    if (touching < sampled || sampled === 0)
      unsupportedElevatedParts.push({
        id: part.id,
        baseM: base,
        sampled,
        touching,
        evidence: sampled
          ? touching
            ? "partial_contact_at_samples"
            : "no_contact_at_samples"
          : "no_samples",
      });
  }
  const perPart = includeParts
    ? (model.parts.length ? model.parts : [model.building]).map(({ id }) => {
        const own = sample((key) => key === id);
        const signed: number[] = [];
        const indices: number[] = [];
        for (let i = 0; i < points.count; i++) {
          if (
            points.classes[i] === 2 ||
            points.zs[i] <= heightFloor ||
            !Number.isFinite(own[i]) ||
            own[i] < predicted[i] - 0.01
          )
            continue;
          if (onVisible) indices.push(i);
          signed.push(points.zs[i] - ground - own[i]);
        }
        onVisible?.(id, indices);
        return {
          id,
          visibleReturns: signed.length,
          medianBiasM: signed.length ? rounded(median(signed)) : null,
          ...errorStats(signed.map(Math.abs)),
        };
      })
    : undefined;
  return {
    ...(perPart ? { perPart } : {}),
    survey: cloud.source,
    skeletonReady,
    groundZ: ground,
    ...alignmentInfo(cloud),
    ...errorStats(residuals),
    sampledReturns: residuals.length,
    unmatchedReturns: usable - residuals.length,
    partCount: model.parts.length,
    footprint: footprintFit(model, reference),
    unsupportedElevatedParts,
    unexplainedRegions: largestRegions(cells, columns, rows, cell, location),
    heatmap: {
      cellM: cell,
      columns,
      rows,
      corners: [location(0, rows), location(columns, rows), location(columns, 0), location(0, 0)],
      png: includeImage ? heatmapImage(cells, columns, rows) : null,
    },
  };
}
