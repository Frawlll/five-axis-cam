// Hole detection on a triangle mesh (STL/OBJ) for click-to-select boring,
// drilling, and thread milling. Works in work coordinates by subtracting
// `origin` from the placed-model triangle vertices.

const adjacencyCache = new WeakMap();

function getAdjacency(positions) {
  let cached = adjacencyCache.get(positions);
  if (cached) return cached;
  const triCount = positions.length / 9;
  const normals = new Float32Array(triCount * 3);
  const vertToTris = new Map();
  const key = (x, y, z) => `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
  for (let t = 0; t < triCount; t += 1) {
    const o = t * 9;
    const ax = positions[o], ay = positions[o + 1], az = positions[o + 2];
    const bx = positions[o + 3], by = positions[o + 4], bz = positions[o + 5];
    const cx = positions[o + 6], cy = positions[o + 7], cz = positions[o + 8];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    normals[t * 3] = nx / len;
    normals[t * 3 + 1] = ny / len;
    normals[t * 3 + 2] = nz / len;
    for (let k = 0; k < 3; k += 1) {
      const kstr = key(positions[o + k * 3], positions[o + k * 3 + 1], positions[o + k * 3 + 2]);
      let list = vertToTris.get(kstr);
      if (!list) {
        list = [];
        vertToTris.set(kstr, list);
      }
      list.push(t);
    }
  }
  cached = { triCount, normals, vertToTris, key };
  adjacencyCache.set(positions, cached);
  return cached;
}

// Algebraic least-squares 2D circle fit (Kåsa): x² + y² = A x + B y + C.
function fitCircle(pts) {
  const n = pts.length;
  if (n < 3) return null;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sz = 0, sxz = 0, syz = 0;
  for (let i = 0; i < n; i += 1) {
    const x = pts[i][0], y = pts[i][1];
    const z = x * x + y * y;
    sx += x; sy += y;
    sxx += x * x; syy += y * y; sxy += x * y;
    sz += z; sxz += x * z; syz += y * z;
  }
  // Solve 3x3 symmetric system M * [A, B, C]^T = [sxz, syz, sz]^T
  const m = [
    [sxx, sxy, sx, sxz],
    [sxy, syy, sy, syz],
    [sx, sy, n, sz],
  ];
  for (let col = 0; col < 3; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < 3; row += 1) {
      if (Math.abs(m[row][col]) > Math.abs(m[pivot][col])) pivot = row;
    }
    if (Math.abs(m[pivot][col]) < 1e-12) return null;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const div = m[col][col];
    for (let j = col; j < 4; j += 1) m[col][j] /= div;
    for (let row = 0; row < 3; row += 1) {
      if (row === col) continue;
      const f = m[row][col];
      for (let j = col; j < 4; j += 1) m[row][j] -= f * m[col][j];
    }
  }
  const cx = m[0][3] / 2;
  const cy = m[1][3] / 2;
  const r2 = m[2][3] + cx * cx + cy * cy;
  if (!(r2 > 1e-6)) return null;
  return { cx, cy, r: Math.sqrt(r2) };
}

// Detects a vertical cylindrical hole containing `faceIndex` in `positions`.
// Returns { x, y, diameter, radius, top, bottom, depth } in work coordinates,
// or null if the clicked triangle is not part of an internal hole wall.
export function detectHole(positions, faceIndex, origin = [0, 0, 0]) {
  if (!positions || faceIndex < 0 || faceIndex * 9 >= positions.length) return null;
  const { normals, vertToTris, key } = getAdjacency(positions);
  // Must click a roughly vertical wall triangle.
  if (Math.abs(normals[faceIndex * 3 + 2]) > 0.35) return null;

  // Flood-fill connected wall triangles whose horizontal normal turns smoothly.
  const visited = new Set([faceIndex]);
  const queue = [faceIndex];
  while (queue.length && visited.size < 4000) {
    const t = queue.pop();
    const o = t * 9;
    const nx = normals[t * 3], ny = normals[t * 3 + 1];
    const nlen = Math.hypot(nx, ny) || 1;
    const ux = nx / nlen, uy = ny / nlen;
    for (let k = 0; k < 3; k += 1) {
      const neighbors = vertToTris.get(key(positions[o + k * 3], positions[o + k * 3 + 1], positions[o + k * 3 + 2]));
      if (!neighbors) continue;
      for (const nb of neighbors) {
        if (visited.has(nb)) continue;
        if (Math.abs(normals[nb * 3 + 2]) > 0.35) continue;
        const bnx = normals[nb * 3], bny = normals[nb * 3 + 1];
        const blen = Math.hypot(bnx, bny) || 1;
        // Allow up to ~50° turn between adjacent wall facets.
        if ((ux * bnx + uy * bny) / blen < 0.64) continue;
        visited.add(nb);
        queue.push(nb);
      }
    }
  }
  if (visited.size < 6) return null;
  return holeFromTris(visited, positions, normals, origin);
}

// Fits a circle to the XY vertices of a connected set of wall triangles and
// checks it really is the inside of a round vertical bore (smooth fit, and
// normals pointing in toward the center rather than out like a boss).
function holeFromTris(tris, positions, normals, origin = [0, 0, 0]) {
  const pts = [];
  const seenXY = new Set();
  let zMin = Infinity, zMax = -Infinity;
  for (const t of tris) {
    const o = t * 9;
    for (let k = 0; k < 3; k += 1) {
      const x = positions[o + k * 3];
      const y = positions[o + k * 3 + 1];
      const z = positions[o + k * 3 + 2];
      if (z < zMin) zMin = z;
      if (z > zMax) zMax = z;
      const xyKey = `${Math.round(x * 1000)},${Math.round(y * 1000)}`;
      if (!seenXY.has(xyKey)) {
        seenXY.add(xyKey);
        pts.push([x, y]);
      }
    }
  }
  const fit = fitCircle(pts);
  if (!fit || fit.r < 0.25 || fit.r > 500) return null;

  // Check RMS radial error.
  let err2 = 0;
  for (const [x, y] of pts) {
    const d = Math.hypot(x - fit.cx, y - fit.cy) - fit.r;
    err2 += d * d;
  }
  const rms = Math.sqrt(err2 / pts.length);
  if (rms > Math.max(0.2, 0.06 * fit.r)) return null;

  // Verify internal hole (normals point inward toward center, not outward like a boss).
  let inward = 0;
  for (const t of tris) {
    const o = t * 9;
    const mx = (positions[o] + positions[o + 3] + positions[o + 6]) / 3;
    const my = (positions[o + 1] + positions[o + 4] + positions[o + 7]) / 3;
    const toCenterX = fit.cx - mx;
    const toCenterY = fit.cy - my;
    const dot = normals[t * 3] * toCenterX + normals[t * 3 + 1] * toCenterY;
    inward += dot >= 0 ? 1 : -1;
  }
  if (inward <= 0) return null;

  const [ox, oy, oz] = origin;
  const top = zMax - oz;
  const bottom = zMin - oz;
  return {
    x: fit.cx - ox,
    y: fit.cy - oy,
    radius: fit.r,
    diameter: fit.r * 2,
    top,
    bottom,
    depth: top - bottom,
  };
}

// Scans the entire mesh and returns every detected round vertical hole,
// deduplicated by center. The wall triangles are labeled into connected
// components in a single pass first (each triangle visited once), and the
// circle fit runs once per component: calling the flood fill from every
// wall triangle instead re-walks the same component thousands of times and
// takes tens of seconds on a detailed model.
export function findAllHoles(positions, origin = [0, 0, 0]) {
  if (!positions || positions.length < 54) return [];
  const { triCount, normals, vertToTris, key } = getAdjacency(positions);
  // Unit horizontal normals, for the smoothness test between neighbors.
  const ux = new Float32Array(triCount);
  const uy = new Float32Array(triCount);
  const wall = new Uint8Array(triCount);
  for (let t = 0; t < triCount; t += 1) {
    const len = Math.hypot(normals[t * 3], normals[t * 3 + 1]) || 1;
    ux[t] = normals[t * 3] / len;
    uy[t] = normals[t * 3 + 1] / len;
    wall[t] = Math.abs(normals[t * 3 + 2]) <= 0.35 ? 1 : 0;
  }
  const seen = new Uint8Array(triCount);
  const holes = [];
  for (let seed = 0; seed < triCount; seed += 1) {
    if (seen[seed] || !wall[seed]) continue;
    const component = [];
    const stack = [seed];
    seen[seed] = 1;
    while (stack.length) {
      const t = stack.pop();
      component.push(t);
      const o = t * 9;
      for (let k = 0; k < 3; k += 1) {
        const neighbors = vertToTris.get(key(positions[o + k * 3], positions[o + k * 3 + 1], positions[o + k * 3 + 2]));
        if (!neighbors) continue;
        for (const nb of neighbors) {
          if (seen[nb] || !wall[nb]) continue;
          // Allow up to ~50° turn between adjacent wall facets.
          if (ux[t] * ux[nb] + uy[t] * uy[nb] < 0.64) continue;
          seen[nb] = 1;
          stack.push(nb);
        }
      }
    }
    // Too few triangles to be a bore wall, or a whole curved surface: a bore
    // wall is a bounded component, never thousands of triangles.
    if (component.length < 6 || component.length > 4000) continue;
    const hole = holeFromTris(component, positions, normals, origin);
    if (!hole || hole.diameter < 0.8) continue;
    const dup = holes.some((h) => Math.hypot(h.x - hole.x, h.y - hole.y) < Math.max(0.5, hole.radius * 0.5));
    if (!dup) holes.push(hole);
  }
  return holes;
}
