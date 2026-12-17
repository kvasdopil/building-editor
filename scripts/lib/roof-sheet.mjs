/**
 * Topology checks for a roof surface as one open sheet: the shape Mapgen closes
 * into a printable solid by copying the sheet down and walling its boundary.
 *
 * Corners closer than `weld` are merged first, so float noise is not counted.
 * What is left is reported as one of:
 *
 * - `pinch`: a corner where the faces around it touch only at that point, so
 *   its fan of triangles splits into more than one run;
 * - `t-junction`: a corner lying on the middle of another face's edge;
 * - `overused`: an edge shared by three or more faces;
 * - `flipped`: an edge whose two faces run it the same way;
 * - `open`: an edge used once that is not on the footprint;
 * - `uncovered`: a stretch of footprint wall no face edge runs along, or one
 *   that more than one runs along;
 * - `overlap`: two faces covering the same plan area.
 *
 * A face that collapses when welded, or is thinner than the weld in plan, is
 * dropped first: at that resolution it has no area.
 */

/** Weld the surface's corners and return plan-oriented triangles over them. */
function weldedSheet(surface, weld) {
  const { positions } = surface;
  const sourceCount = positions.length / 3;
  const indices = surface.indices ?? Uint32Array.from({ length: sourceCount }, (_, index) => index);
  const cell = weld * 4;
  const buckets = new Map();
  const corners = [];
  const welded = new Int32Array(sourceCount);
  const bucketKey = (x, y, z) =>
    `${Math.floor(x / cell)}/${Math.floor(y / cell)}/${Math.floor(z / cell)}`;
  for (let source = 0; source < sourceCount; source++) {
    const point = [positions[source * 3], positions[source * 3 + 1], positions[source * 3 + 2]];
    let found = -1;
    const [cx, cy, cz] = point.map((value) => Math.floor(value / cell));
    for (let dx = -1; dx <= 1 && found < 0; dx++)
      for (let dy = -1; dy <= 1 && found < 0; dy++)
        for (let dz = -1; dz <= 1 && found < 0; dz++) {
          for (const candidate of buckets.get(`${cx + dx}/${cy + dy}/${cz + dz}`) ?? []) {
            const other = corners[candidate];
            if (Math.hypot(other[0] - point[0], other[1] - point[1], other[2] - point[2]) <= weld) {
              found = candidate;
              break;
            }
          }
        }
    if (found < 0) {
      found = corners.length;
      corners.push(point);
      const key = bucketKey(...point);
      buckets.set(key, [...(buckets.get(key) ?? []), found]);
    }
    welded[source] = found;
  }

  // A face whose corners weld together, or that is thinner than the weld in
  // plan, encloses nothing at that resolution: drop it. If it was the only
  // thing bridging a corner that sits on a neighbour's edge, that corner then
  // shows up as a T-junction rather than hiding inside a zero-area face.
  const triangles = [];
  for (let offset = 0; offset < indices.length; offset += 3) {
    const triangle = [
      welded[indices[offset]],
      welded[indices[offset + 1]],
      welded[indices[offset + 2]],
    ];
    if (new Set(triangle).size < 3) continue;
    const [a, b, c] = triangle.map((index) => corners[index]);
    const area = (b[0] - a[0]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[0] - a[0]);
    const longest = Math.max(
      Math.hypot(b[0] - a[0], b[2] - a[2]),
      Math.hypot(c[0] - b[0], c[2] - b[2]),
      Math.hypot(a[0] - c[0], a[2] - c[2]),
    );
    if (Math.abs(area) / longest <= weld) continue;
    // Roofs are height fields: run every face counter-clockwise in plan.
    triangles.push(area > 0 ? triangle : [triangle[0], triangle[2], triangle[1]]);
  }
  return { corners, triangles };
}

function onSegment(point, start, end, tolerance) {
  const dx = end[0] - start[0];
  const dz = end[2] - start[2];
  const squared = dx * dx + dz * dz;
  if (squared <= tolerance * tolerance) return null;
  const along = ((point[0] - start[0]) * dx + (point[2] - start[2]) * dz) / squared;
  const length = Math.sqrt(squared);
  if (along * length <= tolerance || (1 - along) * length <= tolerance) return null;
  const distance = Math.hypot(
    point[0] - (start[0] + dx * along),
    point[2] - (start[2] + dz * along),
  );
  if (distance > tolerance) return null;
  const height = start[1] + (end[1] - start[1]) * along;
  return Math.abs(point[1] - height) <= tolerance ? along : null;
}

function planDistanceToSegment(point, start, end) {
  const dx = end[0] - start[0];
  const dz = end[1] - start[1];
  const squared = dx * dx + dz * dz;
  const along =
    squared === 0
      ? 0
      : Math.max(
          0,
          Math.min(1, ((point[0] - start[0]) * dx + (point[2] - start[1]) * dz) / squared),
        );
  return Math.hypot(point[0] - (start[0] + dx * along), point[2] - (start[1] + dz * along));
}

/** Area of two counter-clockwise plan triangles' intersection. */
function overlapArea(first, second) {
  let polygon = first.map((corner) => [corner[0], corner[2]]);
  const clip = second.map((corner) => [corner[0], corner[2]]);
  for (let index = 0; index < 3 && polygon.length; index++) {
    const start = clip[index];
    const end = clip[(index + 1) % 3];
    const side = (point) =>
      (end[0] - start[0]) * (point[1] - start[1]) - (end[1] - start[1]) * (point[0] - start[0]);
    const next = [];
    for (let corner = 0; corner < polygon.length; corner++) {
      const current = polygon[corner];
      const following = polygon[(corner + 1) % polygon.length];
      const currentSide = side(current);
      const followingSide = side(following);
      if (currentSide >= 0) next.push(current);
      if (currentSide >= 0 !== followingSide >= 0) {
        const at = currentSide / (currentSide - followingSide);
        next.push([
          current[0] + (following[0] - current[0]) * at,
          current[1] + (following[1] - current[1]) * at,
        ]);
      }
    }
    polygon = next;
  }
  let twice = 0;
  for (let index = 0; index < polygon.length; index++) {
    const current = polygon[index];
    const next = polygon[(index + 1) % polygon.length];
    twice += current[0] * next[1] - next[0] * current[1];
  }
  return Math.abs(twice) / 2;
}

/**
 * Check a roof surface against the rings of its footprint. Returns a list of
 * problems, each `{ check, at }` with `at` a plan position, empty when sealed.
 */
export function roofSheetProblems(surface, rings, { weld, tolerance = weld }) {
  const { corners, triangles } = weldedSheet(surface, weld);
  const problems = [];
  const report = (check, point, detail) =>
    problems.push({ check, at: [point[0], point[2]], ...(detail ? { detail } : {}) });

  const edges = new Map();
  triangles.forEach((triangle, face) => {
    for (let side = 0; side < 3; side++) {
      const from = triangle[side];
      const to = triangle[(side + 1) % 3];
      const key = from < to ? `${from}:${to}` : `${to}:${from}`;
      const use = edges.get(key) ?? {
        from: Math.min(from, to),
        to: Math.max(from, to),
        faces: [],
        balance: 0,
      };
      use.faces.push(face);
      use.balance += from < to ? 1 : -1;
      edges.set(key, use);
    }
  });

  const midpoint = (use) =>
    corners[use.from].map((value, axis) => (value + corners[use.to][axis]) / 2);
  const boundary = [];
  for (const use of edges.values()) {
    if (use.faces.length > 2) report("overused", midpoint(use), `${use.faces.length} faces`);
    else if (use.faces.length === 2 && use.balance !== 0) report("flipped", midpoint(use));
    else if (use.faces.length === 1) boundary.push(use);
  }

  // A boundary edge must run along a footprint wall; otherwise it is a crack,
  // usually because a corner of the face across it sits mid-edge (T-junction).
  const tJunctions = new Set();
  for (const use of boundary) {
    const start = corners[use.from];
    const end = corners[use.to];
    const onWall = rings.some((ring) =>
      ring.some((wallStart, index) => {
        const wallEnd = ring[(index + 1) % ring.length];
        return (
          planDistanceToSegment(start, wallStart, wallEnd) <= tolerance &&
          planDistanceToSegment(end, wallStart, wallEnd) <= tolerance
        );
      }),
    );
    if (onWall) continue;
    let explained = false;
    corners.forEach((corner, index) => {
      if (index === use.from || index === use.to) return;
      if (onSegment(corner, start, end, tolerance) === null) return;
      explained = true;
      if (!tJunctions.has(index)) {
        tJunctions.add(index);
        report("t-junction", corner);
      }
    });
    if (!explained) report("open", midpoint(use));
  }

  // Every footprint wall is run exactly once by the sheet's boundary.
  for (const ring of rings) {
    for (let index = 0; index < ring.length; index++) {
      const wallStart = ring[index];
      const wallEnd = ring[(index + 1) % ring.length];
      const dx = wallEnd[0] - wallStart[0];
      const dz = wallEnd[1] - wallStart[1];
      const length = Math.hypot(dx, dz);
      if (length <= tolerance) continue;
      const spans = [];
      for (const use of boundary) {
        const ends = [corners[use.from], corners[use.to]];
        if (ends.some((end) => planDistanceToSegment(end, wallStart, wallEnd) > tolerance))
          continue;
        const [a, b] = ends
          .map((end) => ((end[0] - wallStart[0]) * dx + (end[2] - wallStart[1]) * dz) / length ** 2)
          .sort((first, second) => first - second);
        spans.push([a, b]);
      }
      spans.sort((first, second) => first[0] - second[0]);
      let reached = 0;
      const share = tolerance / length;
      for (const [a, b] of spans) {
        const at = [wallStart[0] + dx * a, 0, wallStart[1] + dz * a];
        if (a > reached + share) report("uncovered", at, "gap");
        else if (a < reached - share) report("uncovered", at, "covered twice");
        reached = Math.max(reached, b);
      }
      if (reached < 1 - share)
        report("uncovered", [wallStart[0] + dx * reached, 0, wallStart[1] + dz * reached], "gap");
    }
  }

  // Each corner's faces must form a single fan: walk face-to-face across
  // shared edges and count the runs.
  const facesAt = corners.map(() => []);
  triangles.forEach((triangle, face) => triangle.forEach((corner) => facesAt[corner].push(face)));
  facesAt.forEach((faces, corner) => {
    if (faces.length < 2) return;
    const seen = new Set();
    let runs = 0;
    for (const face of faces) {
      if (seen.has(face)) continue;
      runs++;
      const stack = [face];
      seen.add(face);
      while (stack.length) {
        const current = stack.pop();
        for (const other of triangles[current]) {
          if (other === corner) continue;
          const key = corner < other ? `${corner}:${other}` : `${other}:${corner}`;
          for (const neighbour of edges.get(key)?.faces ?? []) {
            if (seen.has(neighbour)) continue;
            seen.add(neighbour);
            stack.push(neighbour);
          }
        }
      }
    }
    if (runs > 1) report("pinch", corners[corner], `${runs} fans`);
  });

  // Faces covering the same plan area.
  const boxes = triangles.map((triangle) => {
    const xs = triangle.map((index) => corners[index][0]);
    const zs = triangle.map((index) => corners[index][2]);
    return [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  });
  for (let first = 0; first < triangles.length; first++) {
    for (let second = first + 1; second < triangles.length; second++) {
      const [a, b] = [boxes[first], boxes[second]];
      if (a[1] <= b[0] || b[1] <= a[0] || a[3] <= b[2] || b[3] <= a[2]) continue;
      const area = overlapArea(
        triangles[first].map((index) => corners[index]),
        triangles[second].map((index) => corners[index]),
      );
      if (area > tolerance * tolerance * 100) {
        const centre = triangles[first]
          .map((index) => corners[index])
          .reduce((sum, corner) => sum.map((value, axis) => value + corner[axis] / 3), [0, 0, 0]);
        report("overlap", centre, `${area.toExponential(2)}`);
      }
    }
  }
  return problems;
}

/** Highest roof height at a plan position, read off the built triangles. */
export function heightAt(surface, [x, y]) {
  const { positions, indices } = surface;
  const count = indices ? indices.length : positions.length / 3;
  let best = null;
  for (let i = 0; i < count; i += 3) {
    const at = (offset) => (indices ? indices[i + offset] : i + offset) * 3;
    const [a, b, c] = [at(0), at(1), at(2)];
    const corner = (index) => [positions[index], positions[index + 2]];
    const [ax, ay] = corner(a);
    const [bx, by] = corner(b);
    const [cx, cy] = corner(c);
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-12) continue;
    const u = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / area;
    const v = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area;
    if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
    const height =
      positions[a + 1] +
      u * (positions[b + 1] - positions[a + 1]) +
      v * (positions[c + 1] - positions[a + 1]);
    best = Math.max(best ?? height, height);
  }
  return best;
}
