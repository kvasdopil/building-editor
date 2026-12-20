import type { Footprint } from "../buildings";
import type { Bounds } from "../geometry";
import { classOf, isSingleReturn, type RawTile } from "../lidar-format";

/**
 * Finds trees in one laser tile of a survey that labels ground and leaves roofs
 * and vegetation together as unclassified (Lantmäteriet's Laserdata Skog).
 *
 * What is left after the ground and the mapped buildings are taken away is
 * mostly canopy. It is rastered into a canopy height model, each local maximum
 * becomes a treetop, the crown around it is grown downhill from there, and the
 * points of each crown are then measured to throw out what is not a tree: a
 * roof OSM has no outline for, the edge of a facade, a wire, a mast.
 *
 * Everything works in metres on a plane local to the tile, which is a few
 * hundred metres across, so an equirectangular projection is exact enough.
 */

export type TreeConfidence = "high" | "medium" | "low";

/**
 * - `proposed`: a tree the map does not have.
 * - `osm`: a detected crown that an existing `natural=tree` node already marks.
 * - `woodland`: inside a mapped wood or forest, where single trees are not mapped.
 */
export type TreeStatus = "proposed" | "osm" | "woodland";

export interface DetectedTree {
  /** Stable across runs over the same tile, so an accepted tree is found again. */
  key: string;
  lon: number;
  lat: number;
  /** Top of the crown above the ground under it, metres. */
  height: number;
  /** Crown width, metres: the diameter of a circle with the crown's area. */
  crown: number;
  /** Laser returns inside the crown. */
  points: number;
  confidence: TreeConfidence;
  status: TreeStatus;
  /** The matched node, as `node/123`, when `status` is `osm`. */
  osmId?: string;
}

export interface MappedTree {
  id: string;
  lon: number;
  lat: number;
}

export interface DetectInput {
  tile: RawTile;
  /** The tile's own bounds, which its point coordinates are fractions of. */
  bounds: Bounds;
  buildings: Footprint[];
  woods: Footprint[];
  mappedTrees: MappedTree[];
}

const METERS_PER_DEG_LAT = 110_540;
const METERS_PER_DEG_LON = 111_320;

/** Canopy raster cell, metres. Finer than the 2.5 points/m² scan fills, so holes are closed below. */
const CELL = 0.5;
/** Terrain and hard-surface raster cell, metres. */
const COARSE = 1;
/** Mapped footprints are grown by this much: eaves, balconies and mapping error. */
const BUILDING_BUFFER_M = 1.5;
/** Below this a return is a car, a shrub or a fence, not a crown. */
const MIN_CANOPY_M = 2;
/** Above this a return is noise the survey did not flag. */
const MAX_CANOPY_M = 60;
const MIN_TREE_HEIGHT_M = 3;
const MIN_TREE_POINTS = 5;

const LAS_GROUND = 2;
const LAS_UNCLASSIFIED = 1;

interface Grid {
  width: number;
  height: number;
  cell: number;
}

function gridFor(widthM: number, heightM: number, cell: number): Grid {
  return { width: Math.ceil(widthM / cell) + 1, height: Math.ceil(heightM / cell) + 1, cell };
}

function cellOf(grid: Grid, x: number, y: number): number {
  const cx = Math.min(grid.width - 1, Math.max(0, Math.floor(x / grid.cell)));
  const cy = Math.min(grid.height - 1, Math.max(0, Math.floor(y / grid.cell)));
  return cy * grid.width + cx;
}

/** Where the horizontal line at `y` crosses the edges of `rings`, unordered. */
function crossingsAt(rings: [number, number][][], y: number): number[] {
  const crossings: number[] = [];
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[i];
      const [bx, by] = ring[j];
      if (ay > y !== by > y) crossings.push(ax + ((y - ay) / (by - ay)) * (bx - ax));
    }
  }
  return crossings;
}

/** Call `visit` with each of the up to eight cells around `index`. */
function eachNeighbour(grid: Grid, index: number, visit: (neighbour: number) => void): void {
  const x = index % grid.width;
  const y = (index - x) / grid.width;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if ((dx !== 0 || dy !== 0) && nx >= 0 && ny >= 0 && nx < grid.width && ny < grid.height)
        visit(ny * grid.width + nx);
    }
  }
}

/** Even-odd scanline fill of polygons, holes included, into a cell mask. */
function rasterize(
  grid: Grid,
  polygons: Footprint[],
  toLocal: (lon: number, lat: number) => [number, number],
): Uint8Array {
  const mask = new Uint8Array(grid.width * grid.height);
  for (const polygon of polygons) {
    const rings = [polygon.outer, ...polygon.holes].map((ring) =>
      ring.map(([lon, lat]) => toLocal(lon, lat)),
    );
    let low = Infinity;
    let high = -Infinity;
    for (const [, y] of rings[0]) {
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
    const first = Math.max(0, Math.floor(low / grid.cell));
    const last = Math.min(grid.height - 1, Math.ceil(high / grid.cell));
    for (let row = first; row <= last; row++) {
      const y = (row + 0.5) * grid.cell;
      const crossings = crossingsAt(rings, y).sort((a, b) => a - b);
      for (let k = 0; k + 1 < crossings.length; k += 2) {
        const from = Math.max(0, Math.ceil(crossings[k] / grid.cell - 0.5));
        const to = Math.min(grid.width - 1, Math.floor(crossings[k + 1] / grid.cell - 0.5));
        for (let column = from; column <= to; column++) mask[row * grid.width + column] = 1;
      }
    }
  }
  return mask;
}

/**
 * Steps from every cell to the nearest set cell, counted along the eight
 * neighbours and capped at `limit`. A step is one cell, so the result is a
 * distance in cells that slightly undercounts diagonals; the thresholds it is
 * compared with are a few metres and do not need better.
 */
function stepsFrom(grid: Grid, mask: Uint8Array, limit: number): Uint8Array {
  const steps = new Uint8Array(mask.length).fill(limit);
  let frontier: number[] = [];
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) {
      steps[i] = 0;
      frontier.push(i);
    }
  }
  for (let step = 1; step < limit && frontier.length > 0; step++) {
    const next: number[] = [];
    for (const index of frontier) {
      eachNeighbour(grid, index, (neighbour) => {
        if (steps[neighbour] <= step) return;
        steps[neighbour] = step;
        next.push(neighbour);
      });
    }
    frontier = next;
  }
  return steps;
}

/** Sum of `values` over the square of `radius` cells around every cell. */
function boxSum(grid: Grid, values: Float32Array, radius: number): Float32Array {
  const { width, height } = grid;
  const table = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += values[y * width + x];
      table[(y + 1) * (width + 1) + x + 1] = table[y * (width + 1) + x + 1] + row;
    }
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      out[y * width + x] =
        table[y1 * (width + 1) + x1] -
        table[y0 * (width + 1) + x1] -
        table[y1 * (width + 1) + x0] +
        table[y0 * (width + 1) + x0];
    }
  }
  return out;
}

/** A 5-tap binomial blur, close to a Gaussian of one cell. */
function blur(grid: Grid, values: Float32Array): Float32Array {
  const { width, height } = grid;
  const taps = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16];
  const pass = (source: Float32Array, stride: number, length: number, lines: number) => {
    const out = new Float32Array(source.length);
    const other = stride === 1 ? width : 1;
    for (let line = 0; line < lines; line++) {
      for (let i = 0; i < length; i++) {
        let sum = 0;
        for (let t = -2; t <= 2; t++) {
          const at = Math.min(length - 1, Math.max(0, i + t));
          sum += source[line * other + at * stride] * taps[t + 2];
        }
        out[line * other + i * stride] = sum;
      }
    }
    return out;
  };
  return pass(pass(values, 1, width, height), width, height, width);
}

interface Terrain {
  grid: Grid;
  z: Float32Array;
  /** Cells to the nearest one that holds a ground return, capped. */
  gap: Uint8Array;
}

const GROUND_GAP_LIMIT = 40;

/**
 * Ground level per coarse cell: the mean of its ground returns, with the holes
 * under buildings and crowns filled outward from their edges.
 */
function terrainOf(
  grid: Grid,
  x: Float32Array,
  y: Float32Array,
  z: Float32Array,
  ground: Uint8Array,
): Terrain {
  const sum = new Float64Array(grid.width * grid.height);
  const count = new Uint32Array(grid.width * grid.height);
  for (let i = 0; i < z.length; i++) {
    if (!ground[i]) continue;
    const cell = cellOf(grid, x[i], y[i]);
    sum[cell] += z[i];
    count[cell]++;
  }
  const level = new Float32Array(grid.width * grid.height).fill(Number.NaN);
  const measured = new Uint8Array(grid.width * grid.height);
  for (let i = 0; i < level.length; i++) {
    if (count[i] > 0) {
      level[i] = sum[i] / count[i];
      measured[i] = 1;
    }
  }
  const gap = stepsFrom(grid, measured, GROUND_GAP_LIMIT);
  // Fill ring by ring, each cell from the neighbours one ring nearer the ground.
  const order = Array.from(gap.keys())
    .filter((i) => gap[i] > 0)
    .sort((a, b) => gap[a] - gap[b]);
  for (const index of order) {
    let total = 0;
    let used = 0;
    eachNeighbour(grid, index, (neighbour) => {
      if (gap[neighbour] < gap[index] && !Number.isNaN(level[neighbour])) {
        total += level[neighbour];
        used++;
      }
    });
    if (used > 0) level[index] = total / used;
  }
  return { grid, z: level, gap };
}

/** Crown radius searched for a higher neighbour, by how tall the candidate is. */
function topWindowCells(height: number): number {
  const metres = height < 6 ? 1.5 : height < 10 ? 2 : height < 15 ? 2.5 : height < 22 ? 3 : 3.5;
  return Math.round(metres / CELL);
}

function percentile(sorted: Float32Array, share: number): number {
  if (sorted.length === 0) return 0;
  const at = (sorted.length - 1) * share;
  const low = Math.floor(at);
  const high = Math.min(sorted.length - 1, low + 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

interface Crown {
  x: number;
  y: number;
  height: number;
  points: number;
  crown: number;
  spread: number;
  single: number;
  elongation: number;
  /** Shorter axis of the crown's footprint, metres. */
  minor: number;
  cell: number;
}

/** Why a crown-shaped cluster is not a tree, or null when it is one. */
function rejection(crown: Crown, buildingSteps: number, groundGap: number): string | null {
  const { height, points, spread, elongation } = crown;
  if (groundGap * COARSE > 6) return "no ground nearby";
  if (crown.single > 0.4) return "hard surface";
  if (buildingSteps * CELL < 2.5 && (points < 25 || elongation > 2.5)) return "facade edge";
  if (height > 35 || (height > 15 && crown.crown < 0.15 * height)) return "mast or crane";
  if (height > 4 && spread < Math.max(0.8, 0.12 * height) && (points < 40 || height > 12))
    return "suspended object";
  if (elongation > 5 && crown.minor < 1) return "linear object";
  if (points < 8 && height > 8) return "thin pole";
  return null;
}

function inPolygon(x: number, y: number, rings: [number, number][][]): boolean {
  return crossingsAt(rings, y).filter((crossing) => crossing > x).length % 2 === 1;
}

/** Every tree in the tile, with what the map already says about each. */
export function detectTrees({
  tile,
  bounds,
  buildings,
  woods,
  mappedTrees,
}: DetectInput): DetectedTree[] {
  const [west, south, east, north] = bounds;
  const metersPerLon = METERS_PER_DEG_LON * Math.cos((((south + north) / 2) * Math.PI) / 180);
  const widthM = (east - west) * metersPerLon;
  const heightM = (north - south) * METERS_PER_DEG_LAT;
  const toLocal = (lon: number, lat: number): [number, number] => [
    (lon - west) * metersPerLon,
    (lat - south) * METERS_PER_DEG_LAT,
  ];

  const total = tile.count;
  const x = new Float32Array(total);
  const y = new Float32Array(total);
  const z = new Float32Array(total);
  const ground = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    x[i] = (tile.x[i] / 0xffff) * widthM;
    y[i] = (tile.y[i] / 0xffff) * heightM;
    z[i] = tile.zBase + tile.z[i] / 100;
    ground[i] = classOf(tile.classes[i]) === LAS_GROUND ? 1 : 0;
  }

  const coarse = gridFor(widthM, heightM, COARSE);
  const fine = gridFor(widthM, heightM, CELL);
  const terrain = terrainOf(coarse, x, y, z, ground);
  const footprint = rasterize(fine, buildings, toLocal);
  const buildingSteps = stepsFrom(fine, footprint, 12);
  const bufferCells = Math.round(BUILDING_BUFFER_M / CELL);

  // Height above ground for every return that could be canopy.
  const above = new Float32Array(total);
  const candidate = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (classOf(tile.classes[i]) !== LAS_UNCLASSIFIED) continue;
    const level = terrain.z[cellOf(coarse, x[i], y[i])];
    if (Number.isNaN(level)) continue;
    above[i] = z[i] - level;
    if (above[i] < MIN_CANOPY_M || above[i] > MAX_CANOPY_M) continue;
    if (buildingSteps[cellOf(fine, x[i], y[i])] <= bufferCells) continue;
    candidate[i] = 1;
  }

  // Where single returns dominate there is a hard surface the map does not
  // have: a roof reflects once, a crown several times, bare or in leaf.
  const all = new Float32Array(coarse.width * coarse.height);
  const single = new Float32Array(coarse.width * coarse.height);
  for (let i = 0; i < total; i++) {
    if (!candidate[i]) continue;
    const cell = cellOf(coarse, x[i], y[i]);
    all[cell]++;
    if (isSingleReturn(tile.classes[i])) single[cell]++;
  }
  const allAround = boxSum(coarse, all, 2);
  const singleAround = boxSum(coarse, single, 2);
  const hard = new Uint8Array(coarse.width * coarse.height);
  for (let i = 0; i < hard.length; i++) {
    if (singleAround[i] >= 6 && singleAround[i] > 0.5 * allAround[i]) hard[i] = 1;
  }
  const hardSteps = stepsFrom(coarse, hard, 3);
  for (let i = 0; i < total; i++) {
    if (candidate[i] && hardSteps[cellOf(coarse, x[i], y[i])] <= 1) candidate[i] = 0;
  }

  // Canopy height model: the highest canopy return per cell.
  const size = fine.width * fine.height;
  const canopy = new Float32Array(size);
  for (let i = 0; i < total; i++) {
    if (!candidate[i]) continue;
    const cell = cellOf(fine, x[i], y[i]);
    if (above[i] > canopy[cell]) canopy[cell] = above[i];
  }
  // Close the pin-holes the scan leaves inside a crown without growing its edge:
  // an empty cell is filled only when most of its neighbours are canopy.
  const filled = canopy.slice();
  for (let cy = 1; cy < fine.height - 1; cy++) {
    for (let cx = 1; cx < fine.width - 1; cx++) {
      const index = cy * fine.width + cx;
      if (canopy[index] > 0) continue;
      let occupied = 0;
      let highest = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const value = canopy[index + dy * fine.width + dx];
          if (value > 0) occupied++;
          if (value > highest) highest = value;
        }
      }
      if (occupied >= 3) filled[index] = highest;
    }
  }
  const smooth = blur(fine, filled);
  const inCanopy = (index: number) => filled[index] > 0 && smooth[index] > 1.5;

  // Treetops: cells no neighbour within the window stands above. Equal heights
  // are settled by position, so a flat top yields one tree, not several.
  const label = new Int32Array(size);
  const tops: number[] = [];
  for (let cy = 0; cy < fine.height; cy++) {
    for (let cx = 0; cx < fine.width; cx++) {
      const index = cy * fine.width + cx;
      if (!inCanopy(index) || filled[index] < 2.5) continue;
      const radius = topWindowCells(filled[index]);
      let isTop = true;
      for (let dy = -radius; dy <= radius && isTop; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= fine.height) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= fine.width || dx * dx + dy * dy > radius * radius) continue;
          const neighbour = ny * fine.width + nx;
          if (
            smooth[neighbour] > smooth[index] ||
            (smooth[neighbour] === smooth[index] && neighbour < index)
          ) {
            isTop = false;
            break;
          }
        }
      }
      if (isTop) {
        tops.push(index);
        label[index] = tops.length;
      }
    }
  }

  // Grow each crown downhill from its top: cells are visited from the highest
  // down, and each joins the crown of its highest already-claimed neighbour.
  const cells: number[] = [];
  for (let index = 0; index < size; index++) if (inCanopy(index)) cells.push(index);
  cells.sort((a, b) => smooth[b] - smooth[a]);
  for (const index of cells) {
    if (label[index]) continue;
    const cx = index % fine.width;
    const cy = (index - cx) / fine.width;
    let best = 0;
    let bestHeight = -1;
    eachNeighbour(fine, index, (neighbour) => {
      if (label[neighbour] && smooth[neighbour] > bestHeight) {
        best = label[neighbour];
        bestHeight = smooth[neighbour];
      }
    });
    if (!best) continue;
    // A crown reaches no further from its top than its height allows, and not
    // down into the skirt of low growth around it.
    const top = tops[best - 1];
    const topHeight = filled[top];
    const tx = top % fine.width;
    const ty = (top - tx) / fine.width;
    const reach = Math.min(9, Math.max(2, 0.45 * topHeight + 1));
    if (Math.hypot(cx - tx, cy - ty) * CELL > reach || smooth[index] < 0.3 * topHeight) continue;
    label[index] = best;
  }

  // Measure each crown from the returns inside it.
  const members: number[][] = tops.map(() => []);
  const area = new Uint32Array(tops.length);
  for (let index = 0; index < size; index++) if (label[index]) area[label[index] - 1]++;
  for (let i = 0; i < total; i++) {
    if (!candidate[i]) continue;
    const owner = label[cellOf(fine, x[i], y[i])];
    if (owner) members[owner - 1].push(i);
  }

  const crowns: Crown[] = [];
  for (let t = 0; t < tops.length; t++) {
    const points = members[t];
    if (points.length < MIN_TREE_POINTS) continue;
    const heights = Float32Array.from(points, (i) => above[i]).sort();
    const height = points.length >= 20 ? percentile(heights, 0.99) : heights[heights.length - 1];
    if (height < MIN_TREE_HEIGHT_M) continue;
    // The trunk is taken to stand under the crown's centre, weighted to its
    // upper part: the single highest return is often out on a branch.
    let weight = 0;
    let cx = 0;
    let cy = 0;
    let singles = 0;
    for (const i of points) {
      const w = above[i] * above[i];
      weight += w;
      cx += x[i] * w;
      cy += y[i] * w;
      if (isSingleReturn(tile.classes[i])) singles++;
    }
    cx /= weight;
    cy /= weight;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (const i of points) {
      sxx += (x[i] - cx) ** 2;
      syy += (y[i] - cy) ** 2;
      sxy += (x[i] - cx) * (y[i] - cy);
    }
    const n = points.length - 1;
    const mean = (sxx + syy) / (2 * n);
    const root = Math.sqrt(((sxx - syy) / (2 * n)) ** 2 + (sxy / n) ** 2);
    const major = mean + root;
    const minor = Math.max(mean - root, 0);
    crowns.push({
      x: cx,
      y: cy,
      height,
      points: points.length,
      crown: 2 * Math.sqrt((area[t] * CELL * CELL) / Math.PI),
      spread: percentile(heights, 0.9) - percentile(heights, 0.1),
      single: singles / points.length,
      elongation: Math.sqrt(major / Math.max(minor, 1e-3)),
      minor: 2 * Math.sqrt(minor),
      cell: cellOf(fine, cx, cy),
    });
  }

  const kept = crowns.filter(
    (crown) =>
      crown.x >= 0 &&
      crown.y >= 0 &&
      crown.x <= widthM &&
      crown.y <= heightM &&
      rejection(crown, buildingSteps[crown.cell], terrain.gap[cellOf(coarse, crown.x, crown.y)]) ===
        null,
  );

  // Pair each mapped tree with the nearest crown that could be it, nearest first.
  const mapped = mappedTrees.map((tree) => ({ id: tree.id, at: toLocal(tree.lon, tree.lat) }));
  const pairs: { distance: number; crown: number; tree: number }[] = [];
  kept.forEach((crown, c) => {
    mapped.forEach((tree, m) => {
      const distance = Math.hypot(crown.x - tree.at[0], crown.y - tree.at[1]);
      if (distance <= Math.max(3, crown.crown / 2)) pairs.push({ distance, crown: c, tree: m });
    });
  });
  pairs.sort((a, b) => a.distance - b.distance);
  const matchOf = new Map<number, string>();
  const taken = new Set<number>();
  for (const pair of pairs) {
    if (matchOf.has(pair.crown) || taken.has(pair.tree)) continue;
    matchOf.set(pair.crown, mapped[pair.tree].id);
    taken.add(pair.tree);
  }

  const woodRings = woods.map((wood) =>
    [wood.outer, ...wood.holes].map((ring) => ring.map(([lon, lat]) => toLocal(lon, lat))),
  );

  return kept.map((crown, c): DetectedTree => {
    let neighbours = 0;
    const radius = Math.max(4, crown.crown);
    for (const other of kept) {
      if (other !== crown && Math.hypot(other.x - crown.x, other.y - crown.y) <= radius)
        neighbours++;
    }
    const score =
      Number(crown.points >= 15) +
      Number(crown.points >= 40) +
      Number(crown.spread >= 2) +
      Number(neighbours <= 2) +
      Number(buildingSteps[crown.cell] * CELL > 4) +
      Number(crown.height >= 5);
    const lon = west + crown.x / metersPerLon;
    const lat = south + crown.y / METERS_PER_DEG_LAT;
    const osmId = matchOf.get(c);
    const inWood = woodRings.some((rings) => inPolygon(crown.x, crown.y, rings));
    return {
      key: `${lon.toFixed(6)},${lat.toFixed(6)}`,
      lon,
      lat,
      height: Math.round(crown.height * 10) / 10,
      crown: Math.round(crown.crown * 10) / 10,
      points: crown.points,
      confidence: score >= 5 ? "high" : score >= 3 ? "medium" : "low",
      status: osmId ? "osm" : inWood ? "woodland" : "proposed",
      ...(osmId ? { osmId } : {}),
    };
  });
}
