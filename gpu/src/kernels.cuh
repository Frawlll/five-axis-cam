// Device-side geometry queries for the Five-axis CAM GPU engine.
// Included by engine.cu, which owns the mesh in video memory and copies a
// MeshGpu descriptor into d_mesh after every load.
#pragma once

#define DEV __device__ __forceinline__
#define MAXP 24
#define LEAF 4
#define STACK 128
#define PART_TIP 1u
#define PART_FLUTE 2u
#define PART_HOLDER 4u
// A crossing smaller than this (0.0002 mm) is rounding noise, not a gouge.
#define TOUCH 2e-4f

// ---------------------------------------------------------------- vectors

DEV float3 vadd(float3 a, float3 b) { return make_float3(a.x + b.x, a.y + b.y, a.z + b.z); }
DEV float3 vsub(float3 a, float3 b) { return make_float3(a.x - b.x, a.y - b.y, a.z - b.z); }
DEV float3 vmul(float3 a, float s) { return make_float3(a.x * s, a.y * s, a.z * s); }
DEV float vdot(float3 a, float3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
DEV float3 vcross(float3 a, float3 b) {
  return make_float3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
}
DEV float vlen(float3 a) { return sqrtf(vdot(a, a)); }
DEV float3 vnorm(float3 a) {
  float l = vlen(a);
  return l > 1e-20f ? vmul(a, 1.f / l) : make_float3(0.f, 0.f, 1.f);
}
DEV float3 f4v(float4 v) { return make_float3(v.x, v.y, v.z); }
DEV float fmin3(float a, float b, float c) { return fminf(a, fminf(b, c)); }
DEV float fmax3(float a, float b, float c) { return fmaxf(a, fmaxf(b, c)); }

// Closest point on triangle ABC to p (section 5.1.5). From the book Real-Time
// Collision Detection by Christer Ericson, published by Morgan Kaufmann
// Publishers, (c) 2005 Elsevier Inc. Kept under that book's license, with
// this credit (THIRD_PARTY_LICENSES.md).
DEV float3 closestOnTriangle(float3 p, float3 a, float3 b, float3 c) {
  float3 ab = vsub(b, a), ac = vsub(c, a), ap = vsub(p, a);
  float d1 = vdot(ab, ap), d2 = vdot(ac, ap);
  if (d1 <= 0.f && d2 <= 0.f) return a;
  float3 bp = vsub(p, b);
  float d3 = vdot(ab, bp), d4 = vdot(ac, bp);
  if (d3 >= 0.f && d4 <= d3) return b;
  float vc = d1 * d4 - d3 * d2;
  if (vc <= 0.f && d1 >= 0.f && d3 <= 0.f) return vadd(a, vmul(ab, d1 / (d1 - d3)));
  float3 cp = vsub(p, c);
  float d5 = vdot(ab, cp), d6 = vdot(ac, cp);
  if (d6 >= 0.f && d5 <= d6) return c;
  float vb = d5 * d2 - d1 * d6;
  if (vb <= 0.f && d2 >= 0.f && d6 <= 0.f) return vadd(a, vmul(ac, d2 / (d2 - d6)));
  float va = d3 * d6 - d5 * d4;
  if (va <= 0.f && (d4 - d3) >= 0.f && (d5 - d6) >= 0.f) {
    return vadd(b, vmul(vsub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6))));
  }
  float denom = 1.f / (va + vb + vc);
  return vadd(a, vadd(vmul(ab, vb * denom), vmul(ac, vc * denom)));
}

DEV bool insideTriangle(float3 p, float3 a, float3 b, float3 c, float3 n) {
  float eps = -1e-5f * vlen(n);
  return vdot(n, vcross(vsub(b, a), vsub(p, a))) >= eps
    && vdot(n, vcross(vsub(c, b), vsub(p, b))) >= eps
    && vdot(n, vcross(vsub(a, c), vsub(p, c))) >= eps;
}

// Closest points c1 on p1q1 and c2 on p2q2 (section 5.1.9). From the book
// Real-Time Collision Detection by Christer Ericson, published by Morgan
// Kaufmann Publishers, (c) 2005 Elsevier Inc. Kept under that book's license,
// with this credit (THIRD_PARTY_LICENSES.md).
DEV void closestSegmentSegment(float3 p1, float3 q1, float3 p2, float3 q2, float3& c1, float3& c2) {
  float3 d1 = vsub(q1, p1), d2 = vsub(q2, p2), r = vsub(p1, p2);
  float A = vdot(d1, d1), E = vdot(d2, d2), F = vdot(d2, r);
  float s, t;
  if (A <= 1e-20f && E <= 1e-20f) {
    s = 0.f;
    t = 0.f;
  } else if (A <= 1e-20f) {
    s = 0.f;
    t = fminf(fmaxf(F / E, 0.f), 1.f);
  } else {
    float C = vdot(d1, r);
    if (E <= 1e-20f) {
      t = 0.f;
      s = fminf(fmaxf(-C / A, 0.f), 1.f);
    } else {
      float B = vdot(d1, d2), denom = A * E - B * B;
      s = denom > 1e-20f ? fminf(fmaxf((B * F - C * E) / denom, 0.f), 1.f) : 0.f;
      t = (B * s + F) / E;
      if (t < 0.f) {
        t = 0.f;
        s = fminf(fmaxf(-C / A, 0.f), 1.f);
      } else if (t > 1.f) {
        t = 1.f;
        s = fminf(fmaxf((B - C) / A, 0.f), 1.f);
      }
    }
  }
  c1 = vadd(p1, vmul(d1, s));
  c2 = vadd(p2, vmul(d2, t));
}

// Highest point of triangle (ta, tb, tc) inside the vertical disc of radius
// R about (x, y), or -inf when they do not overlap. Over a triangle clipped
// to a disc the height peaks at a vertex inside the disc, an edge crossing
// the circle, the uphill point on the circle, or the point under the centre.
// `at` receives the XY of that point when given.
DEV float discMaxZ(float x, float y, float R, float3 ta, float3 tb, float3 tc, float2* at) {
  float best = -INFINITY;
  float2 bp = make_float2(x, y);
  float3 v[3] = {ta, tb, tc};
  for (int k = 0; k < 3; k++) {
    float dx = v[k].x - x, dy = v[k].y - y;
    if (dx * dx + dy * dy <= R * R && v[k].z > best) {
      best = v[k].z;
      bp = make_float2(v[k].x, v[k].y);
    }
  }
  for (int k = 0; k < 3; k++) {
    float3 p = v[k], q = v[(k + 1) % 3];
    float ex = q.x - p.x, ey = q.y - p.y, px = p.x - x, py = p.y - y;
    float A = ex * ex + ey * ey;
    float B = 2.f * (px * ex + py * ey);
    float C = px * px + py * py - R * R;
    float disc = B * B - 4.f * A * C;
    if (disc <= 0.f || A < 1e-18f) continue;
    float sq = sqrtf(disc), inv = 1.f / (2.f * A);
    float t0 = (-B - sq) * inv, t1 = (-B + sq) * inv;
    if (t0 >= 0.f && t0 <= 1.f) {
      float z = p.z + t0 * (q.z - p.z);
      if (z > best) {
        best = z;
        bp = make_float2(p.x + t0 * ex, p.y + t0 * ey);
      }
    }
    if (t1 >= 0.f && t1 <= 1.f) {
      float z = p.z + t1 * (q.z - p.z);
      if (z > best) {
        best = z;
        bp = make_float2(p.x + t1 * ex, p.y + t1 * ey);
      }
    }
  }
  float3 n = vcross(vsub(tb, ta), vsub(tc, ta));
  if (fabsf(n.z) < 1e-14f) {
    if (at) *at = bp;
    return best;
  }
  float3 nn = vnorm(n);
  float gx = -nn.x / nn.z, gy = -nn.y / nn.z;
  float gl = sqrtf(gx * gx + gy * gy);
  float3 up = gl > 1e-9f ? make_float3(x + R * gx / gl, y + R * gy / gl, 0.f) : make_float3(x, y, 0.f);
  up.z = ta.z - (nn.x * (up.x - ta.x) + nn.y * (up.y - ta.y)) / nn.z;
  if (insideTriangle(up, ta, tb, tc, nn) && up.z > best) {
    best = up.z;
    bp = make_float2(up.x, up.y);
  }
  if (at) *at = bp;
  return best;
}

// ------------------------------------------------------------------ types

// meta.x = first child (inner node) or first primitive (leaf), meta.y = primitive count, 0 for inner nodes.
struct BVHNode { float4 bmin, bmax; int4 meta; };

// A tool is a list of primitives along its axis, h = 0 at the tip.
//   kind 0  sphere    centre at height pa.y, radius pa.z
//   kind 1  frustum   radius pa.z at pa.y growing to pb.x at pa.w
// pb.y / pb.z place a sphere on a ring (a torus stands in for a bull nose).
// pb.w is the part code: tip, flute, or holder.
struct ToolGpu {
  int n;
  float4 pa[MAXP];  // kind, h0, r0, h1
  float4 pb[MAXP];  // r1, ring radius, ring phase, part code
  float4 info;      // total length, max radius, cutting length, cutting max radius
};

struct MeshGpu {
  int triCount;
  float bmin[3], bmax[3];
  float4* dV;  // 3 per triangle, xyz
  float4* dN;  // 3 per triangle, vertex normals
  BVHNode* dNodes;
  int nodeCount;
  int* dPrims;
};

__device__ MeshGpu d_mesh;

DEV void loadTri(int i, float3& a, float3& b, float3& c) {
  a = f4v(d_mesh.dV[i * 3]);
  b = f4v(d_mesh.dV[i * 3 + 1]);
  c = f4v(d_mesh.dV[i * 3 + 2]);
}

// Area-weighted vertex normals at a point on the triangle.
DEV float3 smoothNormal(int i, float3 q) {
  float3 a, b, c;
  loadTri(i, a, b, c);
  float3 n = vcross(vsub(b, a), vsub(c, a));
  float a2 = vdot(n, n);
  if (a2 < 1e-30f) return vnorm(n);
  float wa = vdot(n, vcross(vsub(b, q), vsub(c, q)));
  float wb = vdot(n, vcross(vsub(c, q), vsub(a, q)));
  float wc = vdot(n, vcross(vsub(a, q), vsub(b, q)));
  float3 na = f4v(d_mesh.dN[i * 3]), nb = f4v(d_mesh.dN[i * 3 + 1]), nc = f4v(d_mesh.dN[i * 3 + 2]);
  return vnorm(vadd(vadd(vmul(na, wa), vmul(nb, wb)), vmul(nc, wc)));
}

DEV bool boxOverlap(const BVHNode& nd, float3 lo, float3 hi) {
  return nd.bmin.x <= hi.x && nd.bmax.x >= lo.x
    && nd.bmin.y <= hi.y && nd.bmax.y >= lo.y
    && nd.bmin.z <= hi.z && nd.bmax.z >= lo.z;
}

// True when the segment p0 -> p1 passes within R of the box. The box grown
// by R holds everything within R of the box, so this never rejects a node
// the segment can reach (it may keep a few it cannot, at the corners).
DEV bool segmentNearBox(const BVHNode& nd, float3 p0, float3 p1, float R) {
  float tmin = 0.f, tmax = 1.f;
  float3 d = vsub(p1, p0);
  float3 lo = make_float3(nd.bmin.x - R, nd.bmin.y - R, nd.bmin.z - R);
  float3 hi = make_float3(nd.bmax.x + R, nd.bmax.y + R, nd.bmax.z + R);
  for (int ax = 0; ax < 3; ax++) {
    float o = ax == 0 ? p0.x : (ax == 1 ? p0.y : p0.z);
    float v = ax == 0 ? d.x : (ax == 1 ? d.y : d.z);
    float l = ax == 0 ? lo.x : (ax == 1 ? lo.y : lo.z);
    float h = ax == 0 ? hi.x : (ax == 1 ? hi.y : hi.z);
    if (fabsf(v) < 1e-20f) {
      if (o < l || o > h) return false;
      continue;
    }
    float inv = 1.f / v;
    float t1 = (l - o) * inv, t2 = (h - o) * inv;
    if (t1 > t2) {
      float swap = t1;
      t1 = t2;
      t2 = swap;
    }
    tmin = fmaxf(tmin, t1);
    tmax = fminf(tmax, t2);
    if (tmin > tmax) return false;
  }
  return true;
}

// Depth-first walk. `Q` supplies visit(node), triangle(index) and, when
// kOrdered is set, childBound(node) so the child that can hold the best hit
// is searched first and the other one pruned by the running best.
template <class Q>
DEV void traverse(Q& q) {
  const BVHNode* nodes = d_mesh.dNodes;
  const int* prims = d_mesh.dPrims;
  int stack[STACK];
  int sp = 0;
  stack[sp++] = 0;
  while (sp > 0) {
    const BVHNode& nd = nodes[stack[--sp]];
    if (!q.visit(nd)) {
      if (q.done) return;
      continue;
    }
    if (nd.meta.y > 0) {
      int s = nd.meta.x;
      for (int k = 0; k < nd.meta.y; k++) {
        q.triangle(prims[s + k]);
        if (q.done) return;
      }
    } else if (sp + 2 < STACK) {
      int c0 = nd.meta.x, c1 = c0 + 1;
      if constexpr (Q::kOrdered) {
        if (q.childBound(nodes[c1]) > q.childBound(nodes[c0])) {
          stack[sp++] = c0;
          stack[sp++] = c1;
        } else {
          stack[sp++] = c1;
          stack[sp++] = c0;
        }
      } else {
        stack[sp++] = c1;
        stack[sp++] = c0;
      }
    }
  }
}

DEV void emitNormal(float3& out, int tri, float3 point, float3 contactDir) {
  float3 n = contactDir;
  if (tri >= 0) {
    float3 sn = smoothNormal(tri, point);
    if (vdot(sn, contactDir) < 0.f) sn = vmul(sn, -1.f);
    // At a crease the interpolated normal swings away from where the tool
    // really touches; the contact direction is then the truer one.
    if (vlen(vsub(sn, contactDir)) <= 0.6f) n = sn;
  }
  out = vnorm(n);
}

// ------------------------------------------------------------- RAYGRID

struct RayQ {
  static constexpr bool kOrdered = false;
  float3 o;
  float best;
  int tri;
  float3 point;
  bool done;

  DEV bool visit(const BVHNode& nd) {
    if (!(nd.bmin.x <= o.x && nd.bmax.x >= o.x && nd.bmin.y <= o.y && nd.bmax.y >= o.y)) return false;
    float tmin = o.z - nd.bmax.z, tmax = o.z - nd.bmin.z;
    return tmax >= fmaxf(tmin, 0.f) && tmin < best;
  }
  DEV float childBound(const BVHNode& nd) { return 0.f; }

  // Straight down from o; the direction (0, 0, -1) is folded into the test.
  DEV void triangle(int i) {
    float3 a, b, c;
    loadTri(i, a, b, c);
    float3 e1 = vsub(b, a), e2 = vsub(c, a);
    float3 p = vcross(make_float3(0.f, 0.f, -1.f), e2);
    float det = vdot(e1, p);
    if (fabsf(det) < 1e-14f) return;
    float invDet = 1.f / det;
    float3 t = vsub(o, a);
    float u = vdot(t, p) * invDet;
    if (u < -1e-6f || u > 1.f + 1e-6f) return;
    float3 qv = vcross(t, e1);
    float v = -qv.z * invDet;
    if (v < -1e-6f || u + v > 1.f + 1e-6f) return;
    float s = vdot(e2, qv) * invDet;
    if (s < 1e-5f || s >= best) return;
    best = s;
    tri = i;
    point = make_float3(o.x, o.y, o.z - s);
  }
};

__global__ void kRayGrid(float x0, float y0, float zTop, float dx, float dy, int nx, int ny,
                         float* outZ, float3* outN, int* outTri) {
  int idx = blockIdx.x * blockDim.x + threadIdx.x;
  if (idx >= nx * ny) return;
  RayQ q;
  int ix = idx % nx, iy = idx / nx;
  q.o = make_float3(x0 + ix * dx, y0 + iy * dy, zTop);
  q.best = INFINITY;
  q.tri = -1;
  q.done = false;
  traverse(q);
  if (q.tri < 0) {
    outZ[idx] = NAN;
    outN[idx] = make_float3(0.f, 0.f, 1.f);
    outTri[idx] = -1;
    return;
  }
  outZ[idx] = q.point.z;
  float3 n = smoothNormal(q.tri, q.point);
  if (n.z < 0.f) n = vmul(n, -1.f);
  outN[idx] = n;
  outTri[idx] = q.tri;
}

// ----------------------------------------------------------- exact ball drop
// The sphere centre travels along the tool axis. For every triangle the
// resting height is the largest travel at which the sphere still touches it:
// a face, an edge or a vertex contact. The maximum over all triangles is
// where the ball comes to rest.

struct BallDropQ {
  static constexpr bool kOrdered = true;
  float3 c0, a, top;
  float R;
  float best;
  int tri;
  float3 point, hint;
  bool done;

  // Largest travel at which the sphere can still touch anything in this node.
  DEV float bound(const BVHNode& nd) {
    float hx = a.x >= 0.f ? nd.bmax.x : nd.bmin.x;
    float hy = a.y >= 0.f ? nd.bmax.y : nd.bmin.y;
    float hz = a.z >= 0.f ? nd.bmax.z : nd.bmin.z;
    return a.x * (hx - c0.x) + a.y * (hy - c0.y) + a.z * (hz - c0.z) + R;
  }
  // The centre only ever travels the capsule from c0 up to top.
  DEV bool visit(const BVHNode& nd) { return bound(nd) > best + 1e-7f && segmentNearBox(nd, c0, top, R); }
  DEV float childBound(const BVHNode& nd) { return bound(nd); }

  DEV void accept(float L, float3 q, float3 n, int i) {
    best = L;
    point = q;
    hint = n;
    tri = i;
  }
  DEV void vertex(float3 p, int i) {
    float3 m = vsub(c0, p);
    float b = vdot(m, a);
    float disc = b * b - (vdot(m, m) - R * R);
    if (disc <= 0.f) return;
    float L = -b + sqrtf(disc);
    if (L > best) accept(L, p, vnorm(vsub(vadd(c0, vmul(a, L)), p)), i);
  }
  DEV void edge(float3 p, float3 q, int i) {
    float3 e = vsub(q, p);
    float el = vlen(e);
    if (el < 1e-12f) return;
    float3 u = vmul(e, 1.f / el);
    float3 m = vsub(c0, p);
    float mu = vdot(m, u), s = vdot(a, u);
    float A = 1.f - s * s;
    if (A < 1e-9f) return;
    float B = 2.f * (vdot(m, a) - mu * s);
    float C = vdot(m, m) - mu * mu - R * R;
    float disc = B * B - 4.f * A * C;
    if (disc <= 0.f) return;
    float L = (-B + sqrtf(disc)) / (2.f * A);
    if (L <= best) return;
    float t = mu + L * s;
    if (t < -1e-6f || t > el + 1e-6f) return;
    float3 cpt = vadd(p, vmul(u, fminf(fmaxf(t, 0.f), el)));
    accept(L, cpt, vnorm(vsub(vadd(c0, vmul(a, L)), cpt)), i);
  }
  DEV void triangle(int i) {
    float3 va, vb, vc;
    loadTri(i, va, vb, vc);
    float3 n = vcross(vsub(vb, va), vsub(vc, va));
    float nl = vlen(n);
    if (nl > 1e-14f) {
      n = vmul(n, 1.f / nl);
      float na = vdot(n, a);
      if (na > 1e-7f) {
        float L = (R + vdot(n, vsub(va, c0))) / na;
        if (L > best) {
          float3 f = vsub(vadd(c0, vmul(a, L)), vmul(n, R));
          if (insideTriangle(f, va, vb, vc, n)) accept(L, f, n, i);
        }
      }
    }
    edge(va, vb, i);
    edge(vb, vc, i);
    edge(vc, va, i);
    vertex(va, i);
    vertex(vb, i);
    vertex(vc, i);
  }
};

// Rest a sphere of radius R on the surface. The sphere centre starts at
// p0 moved hCenter up the tool axis and `side` across it, and travels
// along the axis. Returns the travel, or NaN when nothing is above the
// start for the sphere to rest on.
DEV float dropBall(float3 p0, float3 a, float hCenter, float R, float3 side, float3& nOut, int& triOut) {
  BallDropQ q;
  q.c0 = vadd(vadd(p0, vmul(a, hCenter)), side);
  q.a = a;
  q.R = R;
  q.best = 1e-4f;
  q.tri = -1;
  q.done = false;
  // Everything the sphere can reach: the capsule from the centre along the
  // axis until it is clear of the model.
  float3 size = make_float3(d_mesh.bmax[0] - d_mesh.bmin[0], d_mesh.bmax[1] - d_mesh.bmin[1], d_mesh.bmax[2] - d_mesh.bmin[2]);
  q.top = vadd(q.c0, vmul(a, vlen(size) + 2.f * R + 1.f));
  traverse(q);
  triOut = q.tri;
  if (q.tri < 0) return NAN;
  emitNormal(nOut, q.tri, q.point, q.hint);
  return q.best;
}

// ---------------------------------------------------- exact flat vertical drop
// A vertical cylinder of radius R rests at the highest point of every
// triangle clipped to its disc: a vertex inside the disc, an edge crossing
// the circle, the uphill point on the circle, or a point under the centre.

struct FlatDropQ {
  static constexpr bool kOrdered = true;
  float x, y, R;
  float best;
  float2 at;  // where the disc rests
  bool done;

  DEV bool visit(const BVHNode& nd) {
    return nd.bmax.z > best + 1e-7f
      && nd.bmin.x <= x + R && nd.bmax.x >= x - R && nd.bmin.y <= y + R && nd.bmax.y >= y - R;
  }
  DEV float childBound(const BVHNode& nd) { return nd.bmax.z; }

  DEV void note(float z, float2 p) {
    if (z > best) {
      best = z;
      at = p;
    }
  }
  DEV void triangle(int i) {
    float3 ta, tb, tc;
    loadTri(i, ta, tb, tc);
    float2 p;
    float z = discMaxZ(x, y, R, ta, tb, tc, &p);
    note(z, p);
  }
};

// Rest a vertical flat tool of radius R at (x, y). Returns the tip height,
// or NaN when the model has nothing under the disc. The normal comes from
// the point the disc rests on, which is often at its rim rather than under
// its centre.
DEV float dropFlat(float x, float y, float R, float3& nOut, int& triOut) {
  FlatDropQ q;
  q.x = x;
  q.y = y;
  q.R = R;
  q.best = -INFINITY;
  q.at = make_float2(x, y);
  q.done = false;
  traverse(q);
  if (!isfinite(q.best)) {
    triOut = -1;
    return NAN;
  }
  RayQ r;
  r.o = make_float3(q.at.x, q.at.y, q.best + 1e-3f);
  r.best = INFINITY;
  r.tri = -1;
  r.done = false;
  traverse(r);
  triOut = r.tri;
  emitNormal(nOut, r.tri, r.point, make_float3(0.f, 0.f, 1.f));
  return q.best;
}

// ------------------------------------------------------------- penetration
// Which parts of the cutter cross the model, and how far the tool must move
// along its axis before each crossing point has left the tool.

struct PenQ {
  static constexpr bool kOrdered = false;
  float3 tip, a, u, v, lo, hi;
  const ToolGpu* tool;
  unsigned mask;
  bool earlyExit, trackContact;
  bool any, done;
  unsigned parts;
  float maxLift;
  float closest;
  int cTri;
  float3 cPoint;
  float3 cDir;  // outward model normal where the tool touches

  // The box first, then the capsule of any one primitive: a tilted tool's
  // box reaches far past what the tool itself covers.
  DEV bool visit(const BVHNode& nd) {
    if (!boxOverlap(nd, lo, hi)) return false;
    const ToolGpu& t = *tool;
    for (int k = 0; k < t.n; k++) {
      unsigned part = (unsigned)t.pb[k].w;
      if (!(part & mask)) continue;
      float rad = fmaxf(t.pa[k].z, t.pb[k].x) + t.pb[k].y;
      float3 s0 = vadd(tip, vmul(a, t.pa[k].y));
      float3 s1 = (int)t.pa[k].x == 0 ? s0 : vadd(tip, vmul(a, t.pa[k].w));
      if (segmentNearBox(nd, s0, s1, rad)) return true;
    }
    return false;
  }
  DEV float childBound(const BVHNode& nd) { return 0.f; }

  DEV void hit(unsigned part, float lift) {
    any = true;
    parts |= part;
    if (lift > maxLift) maxLift = lift;
    if (earlyExit) done = true;
  }
  DEV void contact(float pen, int i, float3 p, float3 dir) {
    if (pen > closest) {
      closest = pen;
      cTri = i;
      cPoint = p;
      cDir = dir;
    }
  }
  DEV void triangle(int i) {
    float3 ta, tb, tc;
    loadTri(i, ta, tb, tc);
    float3 cen = vmul(vadd(vadd(ta, tb), tc), 1.f / 3.f);
    float3 ra = vsub(ta, cen), rb = vsub(tb, cen), rc = vsub(tc, cen);
    float rt = sqrtf(fmax3(vdot(ra, ra), vdot(rb, rb), vdot(rc, rc)));
    const ToolGpu& t = *tool;
    for (int k = 0; k < t.n; k++) {
      unsigned part = (unsigned)t.pb[k].w;
      if (!(part & mask)) continue;
      if ((int)t.pa[k].x == 0) {
        float R = t.pa[k].z;
        float3 cs = vadd(vadd(tip, vmul(a, t.pa[k].y)),
          vmul(vadd(vmul(u, cosf(t.pb[k].z)), vmul(v, sinf(t.pb[k].z))), t.pb[k].y));
        float3 dc = vsub(cs, cen);
        float reach = R + rt;
        if (vdot(dc, dc) > reach * reach) continue;
        float3 qp = closestOnTriangle(cs, ta, tb, tc);
        float3 d = vsub(cs, qp);
        float d2 = vdot(d, d);
        float gap = R - sqrtf(d2);
        if (trackContact) contact(gap, i, qp, vnorm(vsub(cs, qp)));
        if (gap <= TOUCH) continue;
        float s = vdot(d, a);
        hit(part, -s + sqrtf(fmaxf(0.f, s * s - d2 + R * R)));
        if (done) return;
        continue;
      }
      float h0 = t.pa[k].y, r0 = t.pa[k].z, h1 = t.pa[k].w, r1 = t.pb[k].x;
      float3 dc = vsub(cen, tip);
      float hc = vdot(dc, a);
      float rc = sqrtf(fmaxf(0.f, vdot(dc, dc) - hc * hc));
      if (hc + rt < h0 || hc - rt > h1 || rc - rt > fmaxf(r0, r1)) continue;
      float slope = (r1 - r0) / (h1 - h0);
      // The crossing of a triangle with a cylinder or cone, if there is one,
      // is caught at a vertex, where an edge comes closest to the axis or
      // crosses an end plane, where the face comes closest to the axis, on
      // a grid over the face, or (vertical tool) under the whole end disc.
      bool stop = false;
      auto test = [&](float3 p) {
        if (stop) return;
        float3 d = vsub(p, tip);
        float h = vdot(d, a);
        if (h < h0 - TOUCH || h > h1 + TOUCH) return;
        float rho = sqrtf(fmaxf(0.f, vdot(d, d) - h * h));
        if (h <= h0 + TOUCH) {
          // at or just under the end face: touching, not crossing
          if (trackContact && rho <= r0) contact(fminf(h - h0, 0.f), i, p, a);
          return;
        }
        float pen = r0 + (r1 - r0) * ((h - h0) / (h1 - h0)) - rho;
        // The model normal at a side contact faces the tool: toward the
        // axis, tilted along the cone.
        float3 rh = vmul(vsub(d, vmul(a, h)), 1.f / fmaxf(rho, 1e-12f));
        if (trackContact) contact(pen, i, p, vnorm(vsub(vmul(a, slope), rh)));
        if (pen <= TOUCH) return;
        float L = h - h0;
        if (r1 > r0 + 1e-9f) {
          float side = h - (h0 + (rho - r0) / slope);
          if (side > 0.f) L = side;
        }
        hit(part, L);
        if (earlyExit) stop = true;
      };
      test(ta);
      test(tb);
      test(tc);
      float3 tv[3] = {ta, tb, tc};
      float3 ax0 = vadd(tip, vmul(a, h0)), ax1 = vadd(tip, vmul(a, h1));
      float3 c1, c2;
      for (int e = 0; e < 3 && !stop; e++) {
        float3 p = tv[e], q = tv[(e + 1) % 3];
        closestSegmentSegment(ax0, ax1, p, q, c1, c2);
        test(c2);
        float hp = vdot(vsub(p, tip), a), hq = vdot(vsub(q, tip), a);
        float ends[2] = {h0, h1};
        for (int s = 0; s < 2; s++) {
          if ((hp - ends[s]) * (hq - ends[s]) < 0.f) test(vadd(p, vmul(vsub(q, p), (ends[s] - hp) / (hq - hp))));
        }
      }
      float3 mid = vadd(tip, vmul(a, 0.5f * (h0 + h1)));
      if (!stop) test(closestOnTriangle(mid, ta, tb, tc));
      float eMax = fmax3(vlen(vsub(tb, ta)), vlen(vsub(tc, ta)), vlen(vsub(tc, tb)));
      int ns = (int)ceilf(eMax / (0.15f * fminf(r0, r1)));
      ns = ns < 1 ? 1 : (ns > 10 ? 10 : ns);
      float inv = 1.f / ns;
      for (int si = 0; si <= ns && !stop; si++) {
        for (int sj = 0; sj <= ns - si; sj++) {
          test(vadd(vadd(vmul(ta, (ns - si - sj) * inv), vmul(tb, si * inv)), vmul(tc, sj * inv)));
        }
      }
      if (!stop && h0 == 0.f && fabsf(a.x) < 1e-6f && fabsf(a.y) < 1e-6f) {
        float zmax = discMaxZ(tip.x, tip.y, r0, ta, tb, tc, nullptr);
        if (zmax > tip.z + TOUCH && zmax - tip.z <= h1) hit(part, zmax - tip.z);
      }
      if (done) return;
    }
  }
};

DEV void toolBasis(float3 a, float3& u, float3& v) {
  float3 h = fabsf(a.z) < 0.9f ? make_float3(0.f, 0.f, 1.f) : make_float3(1.f, 0.f, 0.f);
  u = vnorm(vcross(h, a));
  v = vcross(a, u);
}

DEV void penSetup(PenQ& q, float3 tip, float3 a, float3 u, float3 v, const ToolGpu& tool, unsigned mask,
                  bool earlyExit, bool trackContact) {
  q.tip = tip;
  q.a = a;
  q.u = u;
  q.v = v;
  q.tool = &tool;
  q.mask = mask;
  q.earlyExit = earlyExit;
  q.trackContact = trackContact;
  q.any = false;
  q.done = false;
  q.parts = 0;
  q.maxLift = 0.f;
  q.closest = -INFINITY;
  q.cTri = -1;
  q.cDir = a;
  float len = (mask & PART_HOLDER) ? tool.info.x : tool.info.z;
  float rad = (mask & PART_HOLDER) ? tool.info.y : tool.info.w;
  float3 far = vadd(tip, vmul(a, len));
  q.lo = make_float3(fminf(tip.x, far.x) - rad, fminf(tip.y, far.y) - rad, fminf(tip.z, far.z) - rad);
  q.hi = make_float3(fmaxf(tip.x, far.x) + rad, fmaxf(tip.y, far.y) + rad, fmaxf(tip.z, far.z) + rad);
}

DEV bool cuttingCrosses(float3 p0, float3 a, float3 u, float3 v, const ToolGpu& tool, float L) {
  PenQ q;
  penSetup(q, vadd(p0, vmul(a, L)), a, u, v, tool, PART_TIP | PART_FLUTE, true, false);
  traverse(q);
  return q.any;
}

// Furthest model point within reach of the cutting end along the drive line,
// measured along the tool axis.
struct FootprintTopQ {
  static constexpr bool kOrdered = false;
  float3 p0, p1, a;
  float R;
  float top;
  bool done;
  DEV bool visit(const BVHNode& nd) { return segmentNearBox(nd, p0, p1, R); }
  DEV float childBound(const BVHNode& nd) { return 0.f; }
  DEV void sample(float3 p) {
    float3 d = vsub(p1, p0);
    float dd = vdot(d, d);
    float t = dd > 1e-20f ? fminf(fmaxf(vdot(vsub(p, p0), d) / dd, 0.f), 1.f) : 0.f;
    float3 s = vadd(p0, vmul(d, t));
    float3 off = vsub(p, s);
    if (vdot(off, off) > R * R) return;
    float along = vdot(vsub(p, p0), a);
    if (along > top) top = along;
  }
  DEV void triangle(int i) {
    float3 a, b, c;
    loadTri(i, a, b, c);
    sample(a);
    sample(b);
    sample(c);
    sample(vmul(vadd(vadd(a, b), c), 1.f / 3.f));
  }
};

// Rest the lowest cutting end of the tool (what sits at height 0: spheres,
// or the end disc of a vertical tool) on the surface. Returns the travel,
// or NaN when nothing is under it.
DEV float dropTip(float3 p0, float3 a, float3 u, float3 v, const ToolGpu& tool, float3& nOut, int& triOut) {
  float best = -INFINITY;
  bool vertical = fabsf(a.x) < 1e-6f && fabsf(a.y) < 1e-6f;
  for (int k = 0; k < tool.n; k++) {
    unsigned part = (unsigned)tool.pb[k].w;
    bool atTip = (int)tool.pa[k].x == 0 ? tool.pa[k].y - tool.pa[k].z <= 1e-3f : tool.pa[k].y <= 1e-6f;
    if (part == PART_HOLDER || !atTip) continue;
    float3 nrm = make_float3(0.f, 0.f, 1.f);
    int tri = -1;
    float L = NAN;
    if ((int)tool.pa[k].x == 0) {
      float3 side = vmul(vadd(vmul(u, cosf(tool.pb[k].z)), vmul(v, sinf(tool.pb[k].z))), tool.pb[k].y);
      L = dropBall(p0, a, tool.pa[k].y, tool.pa[k].z, side, nrm, tri);
    } else if (vertical) {
      L = dropFlat(p0.x, p0.y, tool.pa[k].z, nrm, tri) - p0.z;
    }
    if (isfinite(L) && L > best) {
      best = L;
      nOut = nrm;
      triOut = tri;
    }
  }
  return best;
}

// Rest a general tool on the surface. The cutting end is rested first; when
// the tool above it still crosses the model, the boundary between crossing
// and clear is bisected between that rest and a travel that is clear for
// sure (a flute above the highest point within reach of the cutting end).
DEV float dropSearch(float3 p0, float3 a, float3 u, float3 v, const ToolGpu& tool, float3& nOut, int& triOut) {
  float H = fmaxf(tool.info.z, 1e-3f);
  float R = tool.info.w;
  float3 tipN = make_float3(0.f, 0.f, 1.f);
  int tipT = -1;
  float low = dropTip(p0, a, u, v, tool, tipN, tipT);
  if (isfinite(low) && !cuttingCrosses(p0, a, u, v, tool, low)) {
    nOut = tipN;
    triOut = tipT;
    return low;
  }
  FootprintTopQ f;
  float3 size = make_float3(d_mesh.bmax[0] - d_mesh.bmin[0], d_mesh.bmax[1] - d_mesh.bmin[1], d_mesh.bmax[2] - d_mesh.bmin[2]);
  f.p0 = p0;
  f.p1 = vadd(p0, vmul(a, vlen(size) + 2.f * R + 1.f));
  f.a = a;
  f.R = R;
  f.top = -INFINITY;
  f.done = false;
  traverse(f);
  if (!isfinite(f.top)) {
    triOut = -1;
    return NAN;
  }
  float high = f.top + H;
  if (!isfinite(low)) {
    // No exact rest for this tip (a tilted end mill): step down half a
    // flute at a time until the tool crosses the surface.
    float step = 0.5f * H;
    low = -1.f;
    for (;;) {
      float next = high - step;
      if (next < 0.f) break;
      if (cuttingCrosses(p0, a, u, v, tool, next)) {
        low = next;
        break;
      }
      high = next;
    }
    if (low < 0.f) {
      triOut = -1;
      return NAN;
    }
  }
  for (int it = 0; it < 40 && high - low > 1e-4f; it++) {
    float mid = 0.5f * (low + high);
    if (cuttingCrosses(p0, a, u, v, tool, mid)) low = mid;
    else high = mid;
  }
  PenQ c;
  penSetup(c, vadd(p0, vmul(a, high)), a, u, v, tool, PART_TIP | PART_FLUTE, false, true);
  traverse(c);
  if (c.cTri >= 0) {
    triOut = c.cTri;
    emitNormal(nOut, c.cTri, c.cPoint, c.cDir);
  } else {
    // Raised a hair above the rest of the cutting end: nothing is touched
    // any more, so keep the normal from where that end rests.
    nOut = tipN;
    triOut = tipT;
  }
  return high;
}

// mode 0: one sphere (ball, any tilt). mode 1: flat end mill (exact when
// vertical). Anything else drops by search.
__global__ void kDrop(const float* drives, int n, ToolGpu tool, int mode, float* outL, float3* outN, int* outTri) {
  int idx = blockIdx.x * blockDim.x + threadIdx.x;
  if (idx >= n) return;
  float3 p0 = make_float3(drives[idx * 6], drives[idx * 6 + 1], drives[idx * 6 + 2]);
  float3 a = vnorm(make_float3(drives[idx * 6 + 3], drives[idx * 6 + 4], drives[idx * 6 + 5]));
  float3 nrm = make_float3(0.f, 0.f, 1.f);
  int tri = -1;
  float L;
  bool vertical = fabsf(a.x) < 1e-6f && fabsf(a.y) < 1e-6f;
  if (vertical && a.z < 0.f) a = make_float3(0.f, 0.f, 1.f);
  if (mode == 0) {
    L = dropBall(p0, a, tool.pa[0].y, tool.pa[0].z, make_float3(0.f, 0.f, 0.f), nrm, tri);
  } else if (mode == 1 && vertical) {
    L = dropFlat(p0.x, p0.y, tool.info.w, nrm, tri) - p0.z;
  } else {
    float3 u, v;
    toolBasis(a, u, v);
    L = dropSearch(p0, a, u, v, tool, nrm, tri);
  }
  outL[idx] = L;
  outN[idx] = nrm;
  outTri[idx] = tri;
}

// Whether the tool at each pose is clear of the model, and if not, how far
// back along its axis it has to come to be (clear after at most 16 steps,
// else never). stopAtFirst: only whether it is clear as given, the search
// ending at the first contact found, which is what makes that quick.
__global__ void kClear(const float* poses, int n, ToolGpu tool, float minStep, float* lift, unsigned* parts, unsigned char* ok,
                       bool stopAtFirst = false) {
  int idx = blockIdx.x * blockDim.x + threadIdx.x;
  if (idx >= n) return;
  float3 p0 = make_float3(poses[idx * 6], poses[idx * 6 + 1], poses[idx * 6 + 2]);
  float3 a = vnorm(make_float3(poses[idx * 6 + 3], poses[idx * 6 + 4], poses[idx * 6 + 5]));
  float3 u, v;
  toolBasis(a, u, v);
  float L = 0.f;
  unsigned hp = 0;
  bool clear = false;
  for (int it = 0; it < (stopAtFirst ? 1 : 16); it++) {
    PenQ q;
    penSetup(q, vadd(p0, vmul(a, L)), a, u, v, tool, PART_TIP | PART_FLUTE | PART_HOLDER, stopAtFirst, false);
    traverse(q);
    if (!q.any) {
      clear = true;
      break;
    }
    hp |= q.parts;
    L += fmaxf(q.maxLift, minStep);
  }
  lift[idx] = clear ? L : INFINITY;
  parts[idx] = hp;
  ok[idx] = clear ? 1 : 0;
}

// ------------------------------------------------------------------ stock

DEV int floatKey(float f) {
  int b = __float_as_int(f);
  return b >= 0 ? b : b ^ 0x7fffffff;
}

DEV void atomicMinFloat(float* address, float value) {
  int* ai = (int*)address;
  int key = floatKey(value);
  int old = *ai;
  while (floatKey(__int_as_float(old)) > key) {
    int assumed = old;
    old = atomicCAS(ai, assumed, __float_as_int(value));
    if (old == assumed) break;
  }
}

// Lowest point of one frustum on the vertical line through (cx, cy), or +inf.
DEV float frustumLowest(float3 tip, float3 a, float h0, float r0, float h1, float r1, float cx, float cy) {
  float dx = cx - tip.x, dy = cy - tip.y;
  float q = dx * dx + dy * dy;
  float k = (r1 - r0) / (h1 - h0);
  float hc0 = a.x * dx + a.y * dy;  // axial height at z = tip.z
  float m = r0 + k * (hc0 - h0);    // radius at z = tip.z along the line
  float A = 1.f - a.z * a.z * (1.f + k * k);
  float B = -2.f * a.z * (hc0 + m * k);
  float C = q - hc0 * hc0 - m * m;
  float best = INFINITY;
  if (fabsf(A) < 1e-9f) {
    if (fabsf(B) > 1e-12f) {
      float t = -C / B;
      float h = hc0 + a.z * t;
      if (h >= h0 - 1e-6f && h <= h1 + 1e-6f && r0 + k * (h - h0) >= 0.f) best = tip.z + t;
    }
  } else {
    float disc = B * B - 4.f * A * C;
    if (disc >= 0.f) {
      float sq = sqrtf(disc);
      float t0 = (-B - sq) / (2.f * A), t1 = (-B + sq) / (2.f * A);
      float ha = hc0 + a.z * t0, hb = hc0 + a.z * t1;
      if (ha >= h0 - 1e-6f && ha <= h1 + 1e-6f && r0 + k * (ha - h0) >= 0.f) best = fminf(best, tip.z + t0);
      if (hb >= h0 - 1e-6f && hb <= h1 + 1e-6f && r0 + k * (hb - h0) >= 0.f) best = fminf(best, tip.z + t1);
    }
  }
  if (fabsf(a.z) > 1e-9f) {
    float zc = tip.z + (h0 - hc0) / a.z;
    float t = zc - tip.z;
    if (q + t * t - h0 * h0 <= r0 * r0) best = fminf(best, zc);
    zc = tip.z + (h1 - hc0) / a.z;
    t = zc - tip.z;
    if (q + t * t - h1 * h1 <= r1 * r1) best = fminf(best, zc);
  }
  return best;
}

// shape 0: everything inside. shape 1: a cylinder about (cx, cy).
__global__ void kStockInit(float* top, int nx, int ny, float x0, float y0, float dx, float dy,
                           float zTop, int shape, float cx, float cy, float radius) {
  int idx = blockIdx.x * blockDim.x + threadIdx.x;
  if (idx >= nx * ny) return;
  float x = x0 + (idx % nx) * dx, y = y0 + (idx / nx) * dy;
  bool inside = shape == 0 || ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= radius * radius);
  top[idx] = inside ? zTop : INFINITY;
}

// The cutting end over each column of the height map: the lowest point of it
// on the column's vertical line, where there is one, lowers the stock there.
// One thread for each row of columns along x in the tool's box, the row's
// columns one after another; `wide` is the most rows that box can have.
__global__ void kCarve(const float* poses, int n, ToolGpu tool, float* top, int nx, int ny,
                       float x0, float y0, float dx, float dy, int wide) {
  long long idx = (long long)blockIdx.x * blockDim.x + threadIdx.x;
  int p = (int)(idx / wide);
  int r = (int)(idx - (long long)p * wide);
  if (p >= n) return;
  float3 tip = make_float3(poses[p * 6], poses[p * 6 + 1], poses[p * 6 + 2]);
  float3 a = vnorm(make_float3(poses[p * 6 + 3], poses[p * 6 + 4], poses[p * 6 + 5]));
  if (a.z < 0.f) a = vmul(a, -1.f);
  float3 u, v;
  toolBasis(a, u, v);
  float3 far = vadd(tip, vmul(a, tool.info.x));
  float rad = tool.info.y;
  int i0 = max(0, (int)floorf((fminf(tip.x, far.x) - rad - x0) / dx));
  int i1 = min(nx - 1, (int)floorf((fmaxf(tip.x, far.x) + rad - x0) / dx));
  int j0 = max(0, (int)floorf((fminf(tip.y, far.y) - rad - y0) / dy));
  int j1 = min(ny - 1, (int)floorf((fmaxf(tip.y, far.y) + rad - y0) / dy));
  if (r > i1 - i0) return;
  int i = i0 + r;
  float cx = x0 + i * dx;
  for (int j = j0; j <= j1; j++) {
    float cy = y0 + j * dy;
    float best = INFINITY;
    for (int k = 0; k < tool.n; k++) {
      if ((int)tool.pb[k].w == PART_HOLDER) continue;  // holders cut nothing
      if ((int)tool.pa[k].x == 0) {
        float R = tool.pa[k].z;
        float3 cs = vadd(vadd(tip, vmul(a, tool.pa[k].y)),
          vmul(vadd(vmul(u, cosf(tool.pb[k].z)), vmul(v, sinf(tool.pb[k].z))), tool.pb[k].y));
        float d2 = (cx - cs.x) * (cx - cs.x) + (cy - cs.y) * (cy - cs.y);
        if (d2 <= R * R) best = fminf(best, cs.z - sqrtf(R * R - d2));
      } else {
        best = fminf(best, frustumLowest(tip, a, tool.pa[k].y, tool.pa[k].z, tool.pa[k].w, tool.pb[k].x, cx, cy));
      }
    }
    if (best < INFINITY) atomicMinFloat(&top[j * nx + i], best);
  }
}

// ------------------------------------------------------------- solid stock
// The stock again, as cells in a box: 1 where material stands, 0 where it has
// been cut away. The height map above records only the top of the stock and
// only goes down; cells can be emptied from any side, which is what a tool
// leaning on a face under an overhang needs to know.

// Empties the cells inside the cutting end at each pose. Every cell of a box
// round the cutting end is asked once, at its centre, laid on the grid's own
// lines. `span` is the side of that box in cells, large enough for the
// cutting end however it is tilted. One thread for each line of the box's
// cells along the grid axis the box is narrowest on (the most lines), the
// line's cells one after another.
__global__ void kSolidCarve(const float* poses, int n, ToolGpu tool, unsigned char* vox,
                            int nx, int ny, int nz, double x0, double y0, double z0, double h, int span, float R, float L,
                            int* tops) {
  long long box = (long long)span * span;
  long long idx = (long long)blockIdx.x * blockDim.x + threadIdx.x;
  if (idx >= (long long)n * box) return;
  int p = (int)(idx / box);
  int r = (int)(idx - (long long)p * box);
  const float* row = poses + (size_t)p * 6;
  float3 tip = make_float3(row[0], row[1], row[2]);
  float3 a = vnorm(make_float3(row[3], row[4], row[5]));
  const double origin[3] = {x0, y0, z0};
  const double place[3] = {tip.x, tip.y, tip.z};
  const float axis[3] = {a.x, a.y, a.z};
  const int size[3] = {nx, ny, nz};
  int at[3];
  int count[3];
  for (int e = 0; e < 3; e++) {
    double centre = place[e] + 0.5 * L * axis[e];
    double half = 0.5 * L * fabs(axis[e]) + R * sqrtf(fmaxf(0.f, 1.f - axis[e] * axis[e])) + h;
    double high = floor((centre + half - origin[e]) / h);
    int first = (int)floor((centre - half - origin[e]) / h);
    // Outside the cutting end's box, or outside the stock.
    at[e] = max(0, first);
    count[e] = min(min((int)high, size[e] - 1), first + span - 1) - at[e] + 1;
  }
  if (count[0] <= 0 || count[1] <= 0 || count[2] <= 0) return;
  int line = 0;
  if (count[1] < count[line]) line = 1;
  if (count[2] < count[line]) line = 2;
  const int side1 = line == 0 ? 1 : 0;
  const int side2 = line == 2 ? 1 : 2;
  if (r >= count[side1] * count[side2]) return;
  at[side1] += r / count[side2];
  at[side2] += r % count[side2];
  float3 u, v;
  toolBasis(a, u, v);
  for (int i = 0; i < count[line]; i += 1, at[line] += 1) {
    size_t cell = ((size_t)at[2] * ny + at[1]) * nx + at[0];
    if (vox[cell] == 0) continue;
    // The cell's centre in the tool's own frame, from the tip.
    float3 q = make_float3((float)(origin[0] + (at[0] + 0.5) * h - place[0]),
                           (float)(origin[1] + (at[1] + 0.5) * h - place[1]),
                           (float)(origin[2] + (at[2] + 0.5) * h - place[2]));
    float ht = vdot(q, a);
    if (ht < 0.f || ht > L) continue;
    float3 sideways = vsub(q, vmul(a, ht));
    float r2 = vdot(sideways, sideways);
    if (r2 > R * R) continue;
    for (int m = 0; m < tool.n; m++) {
      if ((int)tool.pb[m].w == PART_HOLDER) continue;  // the shank and the holder cut nothing
      bool inside = false;
      if ((int)tool.pa[m].x == 0) {
        // A sphere of the cutting end: at its height up the axis, and out to its ring's radius round it (a bull nose).
        float3 cs = vadd(vmul(a, tool.pa[m].y),
          vmul(vadd(vmul(u, cosf(tool.pb[m].z)), vmul(v, sinf(tool.pb[m].z))), tool.pb[m].y));
        float3 d = vsub(q, cs);
        inside = vdot(d, d) <= tool.pa[m].z * tool.pa[m].z;
      } else {
        float h0 = tool.pa[m].y, r0 = tool.pa[m].z, h1 = tool.pa[m].w, r1 = tool.pb[m].x;
        if (ht >= h0 && ht <= h1) {
          float rr = h1 > h0 ? r0 + (r1 - r0) * (ht - h0) / (h1 - h0) : fmaxf(r0, r1);
          inside = r2 <= rr * rr;
        }
      }
      if (inside) {
        vox[cell] = 0;
        // When the cell was its column's top, the top is one lower: a bound,
        // as the next material cell may be lower still, which the queries see.
        atomicCAS(&tops[(size_t)at[1] * nx + at[0]], at[2], at[2] - 1);
        break;
      }
    }
  }
}

// The top of every column: its highest material cell, or -1 with none. One
// thread for each column, from the top down.
__global__ void kSolidTops(const unsigned char* vox, int nx, int ny, int nz, int* tops) {
  int col = blockIdx.x * blockDim.x + threadIdx.x;
  if (col >= nx * ny) return;
  int i = col % nx;
  int j = col / nx;
  int top = nz - 1;
  while (top >= 0 && !vox[((size_t)top * ny + j) * nx + i]) top--;
  tops[col] = top;
}

// The cell of a height on the grid.
__device__ __forceinline__ int cellOf(double value, double origin, double h) {
  return (int)floor(__ddiv_rn(__dadd_rn(value, -origin), h));
}

// Per row (x, y, zFrom, zTo): the height of the highest material cell of
// that column whose centre lies between the two, NAN with none. The column's
// recorded top says where to start; it is a bound from above, so the search
// goes down from there to the material, and what is found is noted.
__global__ void kSolidRange(const float* rows, int n, const unsigned char* vox, int* tops, int nx, int ny, int nz,
                            double x0, double y0, double z0, double h, float* out) {
  int idx = blockIdx.x * blockDim.x + threadIdx.x;
  if (idx >= n) return;
  const float* row = rows + idx * 4;
  out[idx] = NAN;
  int i = cellOf(row[0], x0, h);
  int j = cellOf(row[1], y0, h);
  if (i < 0 || j < 0 || i >= nx || j >= ny) return;
  // Cells whose centres lie between the two heights.
  int from = (int)ceil(__ddiv_rn(__dadd_rn((double)row[2], -z0), h) - 0.5);
  int to = (int)floor(__ddiv_rn(__dadd_rn((double)row[3], -z0), h) - 0.5);
  if (from < 0) from = 0;
  if (to >= nz) to = nz - 1;
  if (from > to) return;
  size_t column = (size_t)j * nx + i;
  int top = tops[column];
  if (top < from) return;
  // From the column's top, what is found is the top and is noted; from lower
  // down (the range ends below the top) it may not be.
  const bool whole = top <= to;
  int found = -1;
  for (int k = whole ? top : to; k >= from && found < 0; k--) if (vox[((size_t)k * ny + j) * nx + i]) found = k;
  if (found < 0) {
    if (whole) atomicMin(&tops[column], from - 1);
    return;
  }
  if (whole) atomicMin(&tops[column], found);
  out[idx] = (float)(z0 + ((double)found + 0.5) * h);
}

// Per row (xmin, ymin, xmax, ymax): the height of the highest material cell
// over the columns of that rectangle, NAN with none. Each column's recorded
// top is taken as it stands, a bound from above at worst.
__global__ void kSolidHigh(const float* rows, int n, const int* tops, int nx, int ny, double x0, double y0, double z0, double h, float* out) {
  int idx = blockIdx.x * blockDim.x + threadIdx.x;
  if (idx >= n) return;
  const float* row = rows + idx * 4;
  int i0 = max(0, cellOf(row[0], x0, h));
  int i1 = min(nx - 1, cellOf(row[2], x0, h));
  int j0 = max(0, cellOf(row[1], y0, h));
  int j1 = min(ny - 1, cellOf(row[3], y0, h));
  int best = -1;
  for (int j = j0; j <= j1; j++) {
    for (int i = i0; i <= i1; i++) best = max(best, tops[(size_t)j * nx + i]);
  }
  out[idx] = best < 0 ? NAN : (float)(z0 + ((double)best + 0.5) * h);
}

// How far material runs from a point along a direction before the first
// empty cell or the edge of the stock: what stands in front of a tool tip
// that comes in that way. One cell is let go, as the skin of cells round any
// cut is never quite empty. The arithmetic is in doubles, unfused, to give
// the same cells as the processor engine.
__global__ void kSolidRay(const float* rows, int n, const unsigned char* vox, int nx, int ny, int nz,
                          double x0, double y0, double z0, double h, float* out) {
  int idx = blockIdx.x * blockDim.x + threadIdx.x;
  if (idx >= n) return;
  const float* row = rows + idx * 6;
  double step = h * 0.25;
  int limit = 8 * (nx + ny + nz);
  double run = 0.0;
  for (int s = 0; s < limit; s++) {
    double t = s * step;
    int i = (int)floor(__ddiv_rn(__dadd_rn(__dadd_rn(row[0], __dmul_rn(row[3], t)), -x0), h));
    int j = (int)floor(__ddiv_rn(__dadd_rn(__dadd_rn(row[1], __dmul_rn(row[4], t)), -y0), h));
    int k = (int)floor(__ddiv_rn(__dadd_rn(__dadd_rn(row[2], __dmul_rn(row[5], t)), -z0), h));
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) break;
    if (!vox[((size_t)k * ny + j) * nx + i]) break;
    run = t + step;
  }
  out[idx] = (float)fmax(0.0, run - h);
}
