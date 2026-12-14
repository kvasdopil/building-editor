import * as THREE from "three";
import type { BuildingElement, BuildingWithParts, LngLat } from "./buildings";
import { buildScene } from "./extrude";
import { elementBounds, padBounds, pointInElement } from "./geometry";
import type { LidarCloud } from "./lidar";
import { classOf } from "./lidar-format";
import { isSurfaceReturn, lonLatToGrid } from "./surface-grid";

const MAX_COMPARISON_RETURNS = 50_000;
const MAX_SCENE_VERTICES = 120_000;
const MAX_FOOTPRINT_VERTICES = 12_000;
const EVIDENCE_MARGIN_M = 1;

export type Rgb = readonly [number, number, number];
export interface Surface {
  positions: THREE.BufferAttribute;
  indices: THREE.BufferAttribute | null;
  first: number;
  count: number;
  color: Rgb;
}

type Drawable =
  | THREE.Mesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]>
  | THREE.LineSegments<THREE.BufferGeometry, THREE.Material | THREE.Material[]>;

function isDrawable(object: THREE.Object3D): object is Drawable {
  if (!(object instanceof THREE.Mesh || object instanceof THREE.LineSegments)) return false;
  const geometry: unknown = object.geometry;
  const material: unknown = object.material;
  return (
    geometry instanceof THREE.BufferGeometry &&
    (material instanceof THREE.Material ||
      (Array.isArray(material) && material.every((m: unknown) => m instanceof THREE.Material)))
  );
}

/** Collect the exact meshes and hard edges used by the editor's flat-ground scene. */
export function comparisonGeometry(model: BuildingWithParts, origin: LngLat) {
  let corners = 0;
  for (const { polygons } of [model.building, ...model.parts]) {
    for (const { outer, holes } of polygons) {
      corners += outer.length + holes.reduce((sum, ring) => sum + ring.length, 0);
    }
  }
  if (corners > MAX_FOOTPRINT_VERTICES)
    throw Error("Building exceeds the comparison geometry limit.");
  const scene = buildScene(
    {
      ...model,
      selected: model.building,
      neighbors: [],
      outline: { type: "FeatureCollection", features: [] },
    },
    null,
    origin,
  );
  const surfaces: Surface[] = [];
  const edges: THREE.BufferAttribute[] = [];
  try {
    let vertices = 0;
    for (const target of scene.pickTargets) {
      target.traverse((object) => {
        if (!isDrawable(object)) return;
        const { geometry, material } = object;
        const positions = geometry.getAttribute("position");
        if (!(positions instanceof THREE.BufferAttribute)) return;
        if (object instanceof THREE.LineSegments) {
          edges.push(positions);
          return;
        }
        const indices = geometry.getIndex();
        vertices += indices?.count ?? positions.count;
        if (vertices > MAX_SCENE_VERTICES)
          throw Error("Building exceeds the comparison mesh limit.");
        const add = (material: THREE.Material, first: number, count: number) => {
          if (!(material instanceof THREE.MeshLambertMaterial)) return;
          const hex = material.color.getHex();
          surfaces.push({
            positions,
            indices,
            first,
            count,
            color: [hex >> 16, (hex >> 8) & 255, hex & 255],
          });
        };
        if (Array.isArray(material)) {
          for (const group of geometry.groups)
            add(material[group.materialIndex ?? 0], group.start, group.count);
        } else {
          add(material, 0, indices?.count ?? positions.count);
        }
      });
    }
    if (!surfaces.length || scene.focus.isEmpty()) throw Error("No renderable building geometry.");
    return { surfaces, edges, bounds: scene.focus };
  } finally {
    // Disposing GPU resources leaves the CPU attribute arrays available to the rasterizer.
    scene.root.traverse((object) => {
      if (!isDrawable(object)) return;
      const { geometry, material } = object;
      geometry.dispose();
      for (const item of Array.isArray(material) ? material : [material]) item.dispose();
    });
  }
}

interface Segment {
  x: number;
  y: number;
  dx: number;
  dy: number;
  lengthSquared: number;
}

function nearExterior(x: number, y: number, edges: Segment[]) {
  for (const edge of edges) {
    const fromX = x - edge.x;
    const fromY = y - edge.y;
    const t = Math.max(0, Math.min(1, (fromX * edge.dx + fromY * edge.dy) / edge.lengthSquared));
    if ((fromX - t * edge.dx) ** 2 + (fromY - t * edge.dy) ** 2 <= EVIDENCE_MARGIN_M ** 2)
      return true;
  }
  return false;
}

/** Use the reference footprint for all staged alternatives so their evidence does not move. */
export function comparisonReturns(
  reference: BuildingElement,
  cloud: LidarCloud,
  origin: LngLat,
  ground: number,
  signal: AbortSignal,
) {
  const [west, south, east, north] = padBounds(elementBounds(reference), EVIDENCE_MARGIN_M);
  const frame = {
    lon0: origin[0],
    lat0: origin[1],
    cosLat: Math.cos((origin[1] * Math.PI) / 180),
    theta: 0,
    uMin: 0,
    vMin: 0,
  };
  const exterior: Segment[] = [];
  for (const { outer } of reference.polygons) {
    for (let i = 1; i < outer.length; i++) {
      const [x, y] = lonLatToGrid(frame, ...outer[i - 1]);
      const [endX, endY] = lonLatToGrid(frame, ...outer[i]);
      const dx = endX - x;
      const dy = endY - y;
      const lengthSquared = dx * dx + dy * dy;
      if (lengthSquared > 0) exterior.push({ x, y, dx, dy, lengthSquared });
    }
  }
  const positions: THREE.Vector3[] = [];
  const bounds = new THREE.Box3();
  const point: LngLat = [0, 0];
  const vertex = new THREE.Vector3();
  let total = 0;
  let random = 0;
  for (let i = 0; i < cloud.count; i++) {
    if (i % 8192 === 0) signal.throwIfAborted();
    const lon = cloud.lon[i];
    const lat = cloud.lat[i];
    const height = cloud.z[i] - ground;
    const cls = cloud.classes[i];
    if (
      lon < west ||
      lon > east ||
      lat < south ||
      lat > north ||
      !(height > 1) ||
      classOf(cls) === 2 ||
      !isSurfaceReturn(cls)
    )
      continue;
    point[0] = lon;
    point[1] = lat;
    const [x, y] = lonLatToGrid(frame, lon, lat);
    if (!pointInElement(point, reference) && !nearExterior(x, y, exterior)) continue;
    bounds.expandByPoint(vertex.set(x, height, -y));
    total++;
    if (positions.length < MAX_COMPARISON_RETURNS) {
      positions.push(vertex.clone());
      continue;
    }
    // A fixed-seed reservoir uses bounded memory and preserves the same sample across views.
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const replace = Math.floor((random / 0x100000000) * total);
    if (replace < positions.length) positions[replace].copy(vertex);
  }
  return { positions, bounds, total, marginM: EVIDENCE_MARGIN_M };
}
