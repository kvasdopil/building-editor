import type { BuildingElement } from "./buildings";
import { cloudBounds, lidarMedian, type LidarCloud } from "./lidar";
import { classOf } from "./lidar-format";
import { minimumTerrainElevation, terrainElevation, type TerrainModel } from "./terrain";

/** The survey depends on the parent clip even when an edit keeps its OSM ID. */
export function sceneSurveyKey(parent: BuildingElement) {
  return parent.id + ":" + cloudBounds(parent).join();
}

/**
 * Survey-to-terrain offsets from ground returns. Mapterhorn remains the datum:
 * LiDAR is translated to it, never used to move the terrain or buildings.
 */
const lidarBiasCache = new WeakMap<LidarCloud, WeakMap<TerrainModel, number[]>>();

function lidarTerrainBiases(cloud: LidarCloud, terrain: TerrainModel): number[] {
  const cached = lidarBiasCache.get(cloud)?.get(terrain);
  if (cached) return cached;
  let highestSurvey = 0;
  for (const survey of cloud.surveys) highestSurvey = Math.max(highestSurvey, survey);
  const surveyCount = highestSurvey + 1;
  const residuals = Array.from({ length: surveyCount }, () => [] as number[]);
  // A few thousand evenly distributed ground pairs are enough for a robust
  // median and keep sorting cost bounded on a dense million-point city tile.
  const step = Math.max(1, Math.floor(cloud.count / 20_000));
  for (let i = 0; i < cloud.count; i += step) {
    if (classOf(cloud.classes[i]) !== 2) continue;
    const ground = terrainElevation(terrain, [cloud.lon[i], cloud.lat[i]]);
    if (ground === null) continue;
    residuals[cloud.surveys[i]].push(cloud.z[i] - ground);
  }
  const combined = residuals.flat();
  const fallback = combined.length > 0 ? lidarMedian(combined) : 0;
  const biases = residuals.map((values) => (values.length >= 3 ? lidarMedian(values) : fallback));
  let byTerrain = lidarBiasCache.get(cloud);
  if (!byTerrain) {
    byTerrain = new WeakMap();
    lidarBiasCache.set(cloud, byTerrain);
  }
  byTerrain.set(terrain, biases);
  return biases;
}

export function surveyElevation(cloud: LidarCloud, index: number, biases: readonly number[]) {
  return cloud.z[index] - (biases[cloud.surveys[index]] ?? 0);
}

export function sceneDatum(
  cloud: LidarCloud,
  parent: BuildingElement,
  terrain: TerrainModel | null,
) {
  return {
    sceneGroundZ: terrain ? minimumTerrainElevation(terrain, parent) : cloud.groundZ,
    groundMethod: terrain ? "mapterhorn" : "cloud_ground_fallback",
    surveyBiases: terrain ? lidarTerrainBiases(cloud, terrain) : [],
  };
}

// The bias vector is unique to this raw cloud and terrain pair. Edits and part
// selections reuse it even when a changed parent needs a new minimum.
const correctedElevations = new WeakMap<number[], Float32Array>();

/** A building analysis reads the same elevations as the renderer. Keep cached survey data raw. */
export function sceneCloud(
  cloud: LidarCloud,
  parent: BuildingElement,
  terrain: TerrainModel | null,
) {
  const { sceneGroundZ, surveyBiases, groundMethod } = sceneDatum(cloud, parent, terrain);
  let z = terrain ? correctedElevations.get(surveyBiases) : cloud.z;
  if (!z) {
    z = new Float32Array(cloud.count);
    for (let i = 0; i < cloud.count; i++) z[i] = surveyElevation(cloud, i, surveyBiases);
    correctedElevations.set(surveyBiases, z);
  }
  return { ...cloud, z, groundZ: sceneGroundZ, groundMethod, surveyBiases };
}

export type SceneCloud = LidarCloud &
  Partial<Pick<ReturnType<typeof sceneDatum>, "groundMethod" | "surveyBiases">>;

export function alignmentInfo(cloud: SceneCloud) {
  return {
    groundMethod: cloud.groundMethod ?? "cloud_ground_fallback",
    surveyBiases: cloud.surveyBiases ?? [],
  };
}
