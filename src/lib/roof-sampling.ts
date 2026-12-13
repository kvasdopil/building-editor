interface SurfaceTriangles {
  positions: Float32Array;
  indices?: Uint16Array | Uint32Array;
}
interface SamplePoints {
  count: number;
  us: Float32Array;
  vs: Float32Array;
}

const BUCKET_M = 2;

/** Sample the highest rendered triangle above each surveyed position in a rotated east/north frame. */
export function sampleRoofSurfaces(
  surfaces: Iterable<SurfaceTriangles>,
  points: SamplePoints,
  theta: number,
): Float64Array {
  const modelled = new Float64Array(points.count).fill(Number.NaN);
  if (points.count === 0) return modelled;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);

  // Points bucketed coarsely, so each triangle only visits what could lie
  // under it rather than the whole element.
  let uMin = Infinity;
  let vMin = Infinity;
  let uMax = -Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < points.count; i++) {
    if (points.us[i] < uMin) uMin = points.us[i];
    if (points.us[i] > uMax) uMax = points.us[i];
    if (points.vs[i] < vMin) vMin = points.vs[i];
    if (points.vs[i] > vMax) vMax = points.vs[i];
  }
  const columns = Math.max(1, Math.ceil((uMax - uMin + 1) / BUCKET_M));
  const rows = Math.max(1, Math.ceil((vMax - vMin + 1) / BUCKET_M));
  const buckets: number[][] = Array.from({ length: columns * rows }, () => []);
  const columnOf = (u: number) => Math.min(columns - 1, Math.max(0, ((u - uMin) / BUCKET_M) | 0));
  const rowOf = (v: number) => Math.min(rows - 1, Math.max(0, ((v - vMin) / BUCKET_M) | 0));
  for (let i = 0; i < points.count; i++) {
    buckets[rowOf(points.vs[i]) * columns + columnOf(points.us[i])].push(i);
  }

  for (const { positions, indices } of surfaces) {
    const triangles = indices ? indices.length / 3 : positions.length / 9;
    for (let t = 0; t < triangles; t++) {
      const at = (corner: number) => (indices ? indices[t * 3 + corner] * 3 : t * 9 + corner * 3);
      const corners = [at(0), at(1), at(2)].map((base): [number, number, number] => {
        const east = positions[base];
        const north = -positions[base + 2];
        return [east * cos + north * sin, -east * sin + north * cos, positions[base + 1]];
      });
      const area =
        (corners[1][0] - corners[0][0]) * (corners[2][1] - corners[0][1]) -
        (corners[2][0] - corners[0][0]) * (corners[1][1] - corners[0][1]);
      if (Math.abs(area) < 1e-9) continue;

      const us = corners.map((corner) => corner[0]);
      const vs = corners.map((corner) => corner[1]);
      const minColumn = columnOf(Math.min(...us));
      const maxColumn = columnOf(Math.max(...us));
      const minRow = rowOf(Math.min(...vs));
      const maxRow = rowOf(Math.max(...vs));
      for (let row = minRow; row <= maxRow; row++) {
        for (let column = minColumn; column <= maxColumn; column++) {
          for (const index of buckets[row * columns + column]) {
            const u = points.us[index];
            const v = points.vs[index];
            const w0 =
              ((corners[1][0] - u) * (corners[2][1] - v) -
                (corners[2][0] - u) * (corners[1][1] - v)) /
              area;
            const w1 =
              ((corners[2][0] - u) * (corners[0][1] - v) -
                (corners[0][0] - u) * (corners[2][1] - v)) /
              area;
            const w2 = 1 - w0 - w1;
            if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
            const height = w0 * corners[0][2] + w1 * corners[1][2] + w2 * corners[2][2];
            // A roof folds back over itself at a valley or a dome's far side, so
            // the surface the laser saw is the highest one above the point.
            if (!(modelled[index] >= height)) modelled[index] = height;
          }
        }
      }
    }
  }
  return modelled;
}
