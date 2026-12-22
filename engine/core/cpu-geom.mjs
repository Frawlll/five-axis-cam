// CPU twin of the CUDA geometry: the same BVH and the same queries in
// JavaScript, for machines without a supported GPU and for checking the GPU.
// This file holds the collision maths and the model; cpu-query.mjs the
// queries. Points are [x, y, z] arrays; hot loops use scalars.

export const LEAF = 4;
export const TOUCH = 2e-4;
export const PART = { TIP: 1, FLUTE: 2, HOLDER: 4 };

export function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function norm(a) {
  const length = Math.hypot(a[0], a[1], a[2]);
  return length > 1e-20 ? [a[0] / length, a[1] / length, a[2] / length] : [0, 0, 1];
}

export function madd(a, b, s) {
  return [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
}

// Closest point on triangle ABC to p (section 5.1.5). From the book Real-Time
// Collision Detection by Christer Ericson, published by Morgan Kaufmann
// Publishers, (c) 2005 Elsevier Inc. Kept under that book's license, with
// this credit (THIRD_PARTY_LICENSES.md).
export function closestOnTriangle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [ax, ay, az];
  const bpx = px - bx;
  const bpy = py - by;
  const bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [bx, by, bz];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const t = d1 / (d1 - d3);
    return [ax + abx * t, ay + aby * t, az + abz * t];
  }
  const cpx = px - cx;
  const cpy = py - cy;
  const cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [cx, cy, cz];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const t = d2 / (d2 - d6);
    return [ax + acx * t, ay + acy * t, az + acz * t];
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const t = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return [bx + (cx - bx) * t, by + (cy - by) * t, bz + (cz - bz) * t];
  }
  const denom = 1 / (va + vb + vc);
  return [ax + (abx * vb + acx * vc) * denom, ay + (aby * vb + acy * vc) * denom, az + (abz * vb + acz * vc) * denom];
}

export function insideTriangle(p, a, b, c, n) {
  const eps = -1e-5 * Math.hypot(n[0], n[1], n[2]);
  return dot(n, cross(sub(b, a), sub(p, a))) >= eps
    && dot(n, cross(sub(c, b), sub(p, b))) >= eps
    && dot(n, cross(sub(a, c), sub(p, c))) >= eps;
}

// Closest points on segments p1q1 and p2q2: [c1, c2] (section 5.1.9). From
// the book Real-Time Collision Detection by Christer Ericson, published by
// Morgan Kaufmann Publishers, (c) 2005 Elsevier Inc. Kept under that book's
// license, with this credit (THIRD_PARTY_LICENSES.md).
export function closestSegmentSegment(p1, q1, p2, q2) {
  const d1 = sub(q1, p1);
  const d2 = sub(q2, p2);
  const r = sub(p1, p2);
  const A = dot(d1, d1);
  const E = dot(d2, d2);
  const F = dot(d2, r);
  let s;
  let t;
  if (A <= 1e-20 && E <= 1e-20) {
    s = 0;
    t = 0;
  } else if (A <= 1e-20) {
    s = 0;
    t = Math.min(Math.max(F / E, 0), 1);
  } else {
    const C = dot(d1, r);
    if (E <= 1e-20) {
      t = 0;
      s = Math.min(Math.max(-C / A, 0), 1);
    } else {
      const B = dot(d1, d2);
      const denom = A * E - B * B;
      s = denom > 1e-20 ? Math.min(Math.max((B * F - C * E) / denom, 0), 1) : 0;
      t = (B * s + F) / E;
      if (t < 0) {
        t = 0;
        s = Math.min(Math.max(-C / A, 0), 1);
      } else if (t > 1) {
        t = 1;
        s = Math.min(Math.max((B - C) / A, 0), 1);
      }
    }
  }
  return [madd(p1, d1, s), madd(p2, d2, t)];
}

// Highest point of a triangle inside the vertical disc of radius R about
// (x, y), or -Infinity when they do not overlap. `at`, when given, receives
// the x and y of that point.
export function discMaxZ(x, y, R, ta, tb, tc, at = null) {
  let best = -Infinity;
  let bx = x;
  let by = y;
  const v = [ta, tb, tc];
  for (let k = 0; k < 3; k += 1) {
    const dx = v[k][0] - x;
    const dy = v[k][1] - y;
    if (dx * dx + dy * dy <= R * R && v[k][2] > best) {
      best = v[k][2];
      bx = v[k][0];
      by = v[k][1];
    }
  }
  for (let k = 0; k < 3; k += 1) {
    const p = v[k];
    const q = v[(k + 1) % 3];
    const ex = q[0] - p[0];
    const ey = q[1] - p[1];
    const px = p[0] - x;
    const py = p[1] - y;
    const A = ex * ex + ey * ey;
    const B = 2 * (px * ex + py * ey);
    const C = px * px + py * py - R * R;
    const disc = B * B - 4 * A * C;
    if (disc <= 0 || A < 1e-18) continue;
    const sq = Math.sqrt(disc);
    const inv = 1 / (2 * A);
    for (const t of [(-B - sq) * inv, (-B + sq) * inv]) {
      if (t >= 0 && t <= 1) {
        const z = p[2] + t * (q[2] - p[2]);
        if (z > best) {
          best = z;
          bx = p[0] + t * ex;
          by = p[1] + t * ey;
        }
      }
    }
  }
  const n = cross(sub(tb, ta), sub(tc, ta));
  if (Math.abs(n[2]) < 1e-14) {
    if (at) {
      at.x = bx;
      at.y = by;
    }
    return best;
  }
  const nn = norm(n);
  const gx = -nn[0] / nn[2];
  const gy = -nn[1] / nn[2];
  const gl = Math.hypot(gx, gy);
  const up = [x, y, 0];
  if (gl > 1e-9) {
    up[0] = x + (R * gx) / gl;
    up[1] = y + (R * gy) / gl;
  }
  up[2] = ta[2] - (nn[0] * (up[0] - ta[0]) + nn[1] * (up[1] - ta[1])) / nn[2];
  if (insideTriangle(up, ta, tb, tc, nn) && up[2] > best) {
    best = up[2];
    bx = up[0];
    by = up[1];
  }
  if (at) {
    at.x = bx;
    at.y = by;
  }
  return best;
}

// True when the segment p0 -> p1 passes within R of the node's box (a slab
// test on the box grown by R, which never rejects a reachable node).
export function segmentNearBox(minX, minY, minZ, maxX, maxY, maxZ, p0, p1, R) {
  let tmin = 0;
  let tmax = 1;
  const lo = [minX - R, minY - R, minZ - R];
  const hi = [maxX + R, maxY + R, maxZ + R];
  for (let axis = 0; axis < 3; axis += 1) {
    const o = p0[axis];
    const v = p1[axis] - p0[axis];
    if (Math.abs(v) < 1e-20) {
      if (o < lo[axis] || o > hi[axis]) return false;
      continue;
    }
    const inv = 1 / v;
    let t1 = (lo[axis] - o) * inv;
    let t2 = (hi[axis] - o) * inv;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return false;
  }
  return true;
}

// ------------------------------------------------------------ model and BVH

// In-place nth_element on prims[lo, hi) by the centroid coordinate `axis`.
function nthElement(prims, lo, hi, nth, axis, cen) {
  let left = lo;
  let right = hi - 1;
  while (right > left) {
    const value = (index) => cen[index * 3 + axis];
    const mid = (left + right) >> 1;
    let pivot = value(prims[mid]);
    if (value(prims[left]) > value(prims[right])) [prims[left], prims[right]] = [prims[right], prims[left]];
    if (pivot > value(prims[right])) {
      [prims[mid], prims[right]] = [prims[right], prims[mid]];
      pivot = value(prims[mid]);
    }
    if (value(prims[left]) > pivot) {
      [prims[left], prims[mid]] = [prims[mid], prims[left]];
      pivot = value(prims[mid]);
    }
    let i = left;
    let j = right;
    while (i <= j) {
      while (value(prims[i]) < pivot) i += 1;
      while (value(prims[j]) > pivot) j -= 1;
      if (i <= j) {
        [prims[i], prims[j]] = [prims[j], prims[i]];
        i += 1;
        j -= 1;
      }
    }
    if (nth <= j) right = j;
    else if (nth >= i) left = i;
    else return;
  }
}

// Keeps the valid triangles, welds nothing (normals come from the caller)
// and builds a median-split BVH with `LEAF` triangles per leaf.
export function buildModel(positions, normals = null) {
  const source = positions.length / 9;
  const pos = [];
  const nrm = [];
  for (let t = 0; t < source; t += 1) {
    const base = t * 9;
    let ok = true;
    for (let k = 0; k < 9; k += 1) if (!Number.isFinite(positions[base + k])) ok = false;
    const ax = positions[base];
    const ay = positions[base + 1];
    const az = positions[base + 2];
    const e1x = positions[base + 3] - ax;
    const e1y = positions[base + 4] - ay;
    const e1z = positions[base + 5] - az;
    const e2x = positions[base + 6] - ax;
    const e2y = positions[base + 7] - ay;
    const e2z = positions[base + 8] - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz);
    if (!(nl > 1e-16)) ok = false;
    if (!ok) continue;
    nx /= nl;
    ny /= nl;
    nz /= nl;
    pos.push(ax, ay, az, positions[base + 3], positions[base + 4], positions[base + 5], positions[base + 6], positions[base + 7], positions[base + 8]);
    for (let v = 0; v < 3; v += 1) {
      let vx = nx;
      let vy = ny;
      let vz = nz;
      if (normals) {
        const at = base + v * 3;
        const l2 = normals[at] ** 2 + normals[at + 1] ** 2 + normals[at + 2] ** 2;
        if (l2 > 1e-20) {
          const inv = 1 / Math.sqrt(l2);
          vx = normals[at] * inv;
          vy = normals[at + 1] * inv;
          vz = normals[at + 2] * inv;
        }
      }
      nrm.push(vx, vy, vz);
    }
  }
  const count = pos.length / 9;
  if (!count) throw new Error("The model has no valid triangles.");
  const verts = Float32Array.from(pos);
  const norms = Float32Array.from(nrm);
  const cen = new Float32Array(count * 3);
  for (let t = 0; t < count; t += 1) {
    cen[t * 3] = (verts[t * 9] + verts[t * 9 + 3] + verts[t * 9 + 6]) / 3;
    cen[t * 3 + 1] = (verts[t * 9 + 1] + verts[t * 9 + 4] + verts[t * 9 + 7]) / 3;
    cen[t * 3 + 2] = (verts[t * 9 + 2] + verts[t * 9 + 5] + verts[t * 9 + 8]) / 3;
  }
  const prims = new Int32Array(count);
  for (let t = 0; t < count; t += 1) prims[t] = t;
  const min = [];
  const max = [];
  const meta = [];
  let bmin = [Infinity, Infinity, Infinity];
  let bmax = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < verts.length; k += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (verts[k + axis] < bmin[axis]) bmin[axis] = verts[k + axis];
      if (verts[k + axis] > bmax[axis]) bmax[axis] = verts[k + axis];
    }
  }
  const size = [bmax[0] - bmin[0], bmax[1] - bmin[1], bmax[2] - bmin[2]];

  function bounds(start, end) {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let k = start; k < end; k += 1) {
      const base = prims[k] * 9;
      for (let v = 0; v < 3; v += 1) {
        for (let axis = 0; axis < 3; axis += 1) {
          const value = verts[base + v * 3 + axis];
          if (value < lo[axis]) lo[axis] = value;
          if (value > hi[axis]) hi[axis] = value;
        }
      }
    }
    return [lo, hi];
  }

  // Each entry on the stack is a node to fill: [start, end, slot].
  const stack = [[0, count, 0]];
  min.push(0, 0, 0, 0);
  max.push(0, 0, 0, 0);
  meta.push(0, 0, 0, 0);
  while (stack.length) {
    const [start, end, slot] = stack.pop();
    const [lo, hi] = bounds(start, end);
    min[slot * 4] = lo[0];
    min[slot * 4 + 1] = lo[1];
    min[slot * 4 + 2] = lo[2];
    max[slot * 4] = hi[0];
    max[slot * 4 + 1] = hi[1];
    max[slot * 4 + 2] = hi[2];
    const span = end - start;
    if (span <= LEAF) {
      meta[slot * 4] = start;
      meta[slot * 4 + 1] = span;
      continue;
    }
    // Widest centroid axis, then the median triangle.
    const clo = [Infinity, Infinity, Infinity];
    const chi = [-Infinity, -Infinity, -Infinity];
    for (let k = start; k < end; k += 1) {
      const c = prims[k] * 3;
      for (let axis = 0; axis < 3; axis += 1) {
        if (cen[c + axis] < clo[axis]) clo[axis] = cen[c + axis];
        if (cen[c + axis] > chi[axis]) chi[axis] = cen[c + axis];
      }
    }
    let axis = 0;
    if (chi[1] - clo[1] > chi[axis] - clo[axis]) axis = 1;
    if (chi[2] - clo[2] > chi[axis] - clo[axis]) axis = 2;
    const mid = (start + end) >> 1;
    nthElement(prims, start, end, mid, axis, cen);
    const child = meta.length / 4;
    meta[slot * 4] = child;
    meta[slot * 4 + 1] = 0;
    for (let k = 0; k < 2; k += 1) {
      min.push(0, 0, 0, 0);
      max.push(0, 0, 0, 0);
      meta.push(0, 0, 0, 0);
    }
    stack.push([start, mid, child], [mid, end, child + 1]);
  }
  return {
    count,
    verts,
    norms,
    prims,
    min: Float32Array.from(min),
    max: Float32Array.from(max),
    meta: Int32Array.from(meta),
    nodes: meta.length / 4,
    bmin,
    bmax,
    size,
  };
}

export function loadTri(model, index, out, offset) {
  const base = index * 9;
  for (let k = 0; k < 9; k += 1) out[offset + k] = model.verts[base + k];
}

// Area-weighted vertex normals at a point on a triangle.
export function smoothNormal(model, index, point) {
  const p = model.verts;
  const base = index * 9;
  const ax = p[base];
  const ay = p[base + 1];
  const az = p[base + 2];
  const bx = p[base + 3];
  const by = p[base + 4];
  const bz = p[base + 5];
  const cx = p[base + 6];
  const cy = p[base + 7];
  const cz = p[base + 8];
  const e1x = bx - ax;
  const e1y = by - ay;
  const e1z = bz - az;
  const e2x = cx - ax;
  const e2y = cy - ay;
  const e2z = cz - az;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const a2 = nx * nx + ny * ny + nz * nz;
  const n = norm([nx, ny, nz]);
  if (a2 < 1e-30) return n;
  const [qx, qy, qz] = point;
  const wa = nx * ((by - qy) * (cz - qz) - (bz - qz) * (cy - qy)) + ny * ((bz - qz) * (cx - qx) - (bx - qx) * (cz - qz)) + nz * ((bx - qx) * (cy - qy) - (by - qy) * (cx - qx));
  const wb = nx * ((cy - qy) * (az - qz) - (cz - qz) * (ay - qy)) + ny * ((cz - qz) * (ax - qx) - (cx - qx) * (az - qz)) + nz * ((cx - qx) * (ay - qy) - (cy - qy) * (ax - qx));
  const wc = nx * ((ay - qy) * (bz - qz) - (az - qz) * (by - qy)) + ny * ((az - qz) * (bx - qx) - (ax - qx) * (bz - qz)) + nz * ((ax - qx) * (by - qy) - (ay - qy) * (bx - qx));
  const nr = model.norms;
  return norm([
    nr[base] * wa + nr[base + 3] * wb + nr[base + 6] * wc,
    nr[base + 1] * wa + nr[base + 4] * wb + nr[base + 7] * wc,
    nr[base + 2] * wa + nr[base + 5] * wb + nr[base + 8] * wc,
  ]);
}

export function emitNormal(model, tri, point, contactDir) {
  let n = contactDir;
  if (tri >= 0) {
    const sn = smoothNormal(model, tri, point);
    if (dot(sn, contactDir) < 0) n = [-sn[0], -sn[1], -sn[2]];
    else n = sn;
    const gap = Math.hypot(n[0] - contactDir[0], n[1] - contactDir[1], n[2] - contactDir[2]);
    if (gap > 0.6) n = contactDir;
  }
  return norm(n);
}

// Depth-first walk over the model calling q.visit(node) and q.triangle(i)
// until q.done is set. q.childBound(node) orders the children when present.
export function traverse(model, q) {
  const stack = new Int32Array(256);
  let sp = 0;
  stack[sp] = 0;
  sp += 1;
  const ordered = typeof q.childBound === "function";
  while (sp > 0) {
    sp -= 1;
    const slot = stack[sp] * 4;
    if (!q.visit(slot)) {
      if (q.done) return;
      continue;
    }
    const span = model.meta[slot + 1];
    if (span > 0) {
      const first = model.meta[slot];
      for (let k = 0; k < span; k += 1) {
        q.triangle(model.prims[first + k]);
        if (q.done) return;
      }
    } else if (sp + 2 < stack.length) {
      const c0 = model.meta[slot];
      const c1 = c0 + 1;
      if (ordered && q.childBound(c1 * 4) > q.childBound(c0 * 4)) {
        stack[sp] = c0;
        stack[sp + 1] = c1;
      } else {
        stack[sp] = c1;
        stack[sp + 1] = c0;
      }
      sp += 2;
    }
  }
}
