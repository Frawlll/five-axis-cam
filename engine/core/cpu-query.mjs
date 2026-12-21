// Geometry queries in JavaScript, matching the CUDA kernels one for one so
// the two engines can be compared. All coordinates are model coordinates.

import {
  PART, TOUCH, closestOnTriangle, closestSegmentSegment, cross, discMaxZ, dot, emitNormal, madd, norm,
  segmentNearBox, smoothNormal, sub, traverse,
} from "./cpu-geom.mjs";

// A tool as flat arrays: pa = kind, h0, r0, h1 and pb = r1, ring, phase, part.
export function compileTool(tool) {
  const n = tool.primitives.length;
  const pa = new Float64Array(n * 4);
  const pb = new Float64Array(n * 4);
  tool.primitives.forEach((p, k) => {
    pa.set([p.kind, p.h0, p.r0, p.h1], k * 4);
    pb.set([p.r1, p.ring || 0, p.phase || 0, p.part], k * 4);
  });
  return { n, pa, pb, info: Float64Array.from(tool.info) };
}

export function toolBasis(a) {
  const h = Math.abs(a[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = norm(cross(h, a));
  return [u, cross(a, u)];
}

export function dropMode(tool) {
  const pureBall = tool.n === 1 && tool.pa[0] === 0 && tool.pb[1] === 0;
  if (pureBall) return 0;
  let flatOnly = true;
  for (let k = 0; k < tool.n; k += 1) {
    if (tool.pb[k * 4 + 3] & PART.HOLDER) continue;
    if (tool.pa[k * 4] !== 1 || tool.pa[k * 4 + 2] !== tool.pb[k * 4] || tool.pa[k * 4 + 1] !== 0) flatOnly = false;
  }
  return flatOnly ? 1 : 2;
}

// Which parts of the cutter cross the model from a given pose, and how far
// the tool must move along its axis before each crossing point is out.
class Pen {
  constructor(model, tool, mask, earlyExit, trackContact) {
    this.model = model;
    this.tool = tool;
    this.mask = mask;
    this.earlyExit = earlyExit;
    this.trackContact = trackContact;
    this.done = false;
  }

  setup(tip, a, u, v) {
    const info = this.tool.info;
    const holder = this.mask & PART.HOLDER;
    const len = holder ? info[0] : info[2];
    const rad = holder ? info[1] : info[3];
    const far = madd(tip, a, len);
    this.tip = tip;
    this.a = a;
    this.u = u;
    this.v = v;
    this.lo = [Math.min(tip[0], far[0]) - rad, Math.min(tip[1], far[1]) - rad, Math.min(tip[2], far[2]) - rad];
    this.hi = [Math.max(tip[0], far[0]) + rad, Math.max(tip[1], far[1]) + rad, Math.max(tip[2], far[2]) + rad];
    this.any = false;
    this.done = false;
    this.parts = 0;
    this.maxLift = 0;
    this.closest = -Infinity;
    this.cTri = -1;
    this.cPoint = null;
    this.cDir = a;
  }

  // The box first, then the capsule of any one primitive.
  visit(slot) {
    const { min, max } = this.model;
    const lo = this.lo;
    const hi = this.hi;
    if (!(min[slot] <= hi[0] && max[slot] >= lo[0] && min[slot + 1] <= hi[1] && max[slot + 1] >= lo[1] && min[slot + 2] <= hi[2] && max[slot + 2] >= lo[2])) return false;
    const t = this.tool;
    for (let k = 0; k < t.n; k += 1) {
      if (!(t.pb[k * 4 + 3] & this.mask)) continue;
      const rad = Math.max(t.pa[k * 4 + 2], t.pb[k * 4]) + t.pb[k * 4 + 1];
      const s0 = madd(this.tip, this.a, t.pa[k * 4 + 1]);
      const s1 = t.pa[k * 4] === 0 ? s0 : madd(this.tip, this.a, t.pa[k * 4 + 3]);
      if (segmentNearBox(min[slot], min[slot + 1], min[slot + 2], max[slot], max[slot + 1], max[slot + 2], s0, s1, rad)) return true;
    }
    return false;
  }

  hit(part, lift) {
    this.any = true;
    this.parts |= part;
    if (lift > this.maxLift) this.maxLift = lift;
    if (this.earlyExit) this.done = true;
  }

  contact(pen, index, point, direction) {
    if (pen > this.closest) {
      this.closest = pen;
      this.cTri = index;
      this.cPoint = point;
      this.cDir = direction;
    }
  }

  triangle(index) {
    const p = this.model.verts;
    const base = index * 9;
    const ta = [p[base], p[base + 1], p[base + 2]];
    const tb = [p[base + 3], p[base + 4], p[base + 5]];
    const tc = [p[base + 6], p[base + 7], p[base + 8]];
    const cen = [(ta[0] + tb[0] + tc[0]) / 3, (ta[1] + tb[1] + tc[1]) / 3, (ta[2] + tb[2] + tc[2]) / 3];
    const ra = sub(ta, cen);
    const rb = sub(tb, cen);
    const rc = sub(tc, cen);
    const rt = Math.sqrt(Math.max(dot(ra, ra), dot(rb, rb), dot(rc, rc)));
    const t = this.tool;
    const tip = this.tip;
    const a = this.a;
    const u = this.u;
    const v = this.v;
    for (let k = 0; k < t.n; k += 1) {
      const part = t.pb[k * 4 + 3];
      if (!(part & this.mask)) continue;
      if (t.pa[k * 4] === 0) {
        const R = t.pa[k * 4 + 2];
        const phase = t.pb[k * 4 + 2];
        const ring = t.pb[k * 4 + 1];
        const cs = [
          tip[0] + a[0] * t.pa[k * 4 + 1] + (u[0] * Math.cos(phase) + v[0] * Math.sin(phase)) * ring,
          tip[1] + a[1] * t.pa[k * 4 + 1] + (u[1] * Math.cos(phase) + v[1] * Math.sin(phase)) * ring,
          tip[2] + a[2] * t.pa[k * 4 + 1] + (u[2] * Math.cos(phase) + v[2] * Math.sin(phase)) * ring,
        ];
        const dc = sub(cs, cen);
        const reach = R + rt;
        if (dot(dc, dc) > reach * reach) continue;
        const qp = closestOnTriangle(cs[0], cs[1], cs[2], ta[0], ta[1], ta[2], tb[0], tb[1], tb[2], tc[0], tc[1], tc[2]);
        const d = sub(cs, qp);
        const d2 = dot(d, d);
        const gap = R - Math.sqrt(d2);
        if (this.trackContact) this.contact(gap, index, qp, norm(sub(cs, qp)));
        if (gap <= TOUCH) continue;
        const s = dot(d, a);
        this.hit(part, -s + Math.sqrt(Math.max(0, s * s - d2 + R * R)));
        if (this.done) return;
        continue;
      }
      const h0 = t.pa[k * 4 + 1];
      const r0 = t.pa[k * 4 + 2];
      const h1 = t.pa[k * 4 + 3];
      const r1 = t.pb[k * 4];
      const dc = sub(cen, tip);
      const hc = dot(dc, a);
      const rc2 = Math.sqrt(Math.max(0, dot(dc, dc) - hc * hc));
      if (hc + rt < h0 || hc - rt > h1 || rc2 - rt > Math.max(r0, r1)) continue;
      const slope = (r1 - r0) / (h1 - h0);
      let stop = false;
      const test = (point) => {
        if (stop) return;
        const dx = point[0] - tip[0];
        const dy = point[1] - tip[1];
        const dz = point[2] - tip[2];
        const h = dx * a[0] + dy * a[1] + dz * a[2];
        if (h < h0 - TOUCH || h > h1 + TOUCH) return;
        const rho = Math.sqrt(Math.max(0, dx * dx + dy * dy + dz * dz - h * h));
        if (h <= h0 + TOUCH) {
          if (this.trackContact && rho <= r0) this.contact(Math.min(h - h0, 0), index, point, a);
          return;
        }
        const pen = r0 + (r1 - r0) * ((h - h0) / (h1 - h0)) - rho;
        // The model normal at a side contact faces the tool: toward the
        // axis, tilted along the cone.
        const inv = 1 / Math.max(rho, 1e-12);
        const rh = [(dx - a[0] * h) * inv, (dy - a[1] * h) * inv, (dz - a[2] * h) * inv];
        if (this.trackContact) this.contact(pen, index, point, norm([a[0] * slope - rh[0], a[1] * slope - rh[1], a[2] * slope - rh[2]]));
        if (pen <= TOUCH) return;
        let lift = h - h0;
        if (r1 > r0 + 1e-9) {
          const side = h - (h0 + (rho - r0) / slope);
          if (side > 0) lift = side;
        }
        this.hit(part, lift);
        if (this.earlyExit) stop = true;
      };
      test(ta);
      test(tb);
      test(tc);
      const tv = [ta, tb, tc];
      const ax0 = madd(tip, a, h0);
      const ax1 = madd(tip, a, h1);
      for (let e = 0; e < 3 && !stop; e += 1) {
        const pp = tv[e];
        const qq = tv[(e + 1) % 3];
        const [c1, c2] = closestSegmentSegment(ax0, ax1, pp, qq);
        void c1;
        test(c2);
        const hp = dot(sub(pp, tip), a);
        const hq = dot(sub(qq, tip), a);
        for (const end of [h0, h1]) {
          if ((hp - end) * (hq - end) < 0) test(madd(pp, sub(qq, pp), (end - hp) / (hq - hp)));
        }
      }
      const mid = madd(tip, a, 0.5 * (h0 + h1));
      if (!stop) test(closestOnTriangle(mid[0], mid[1], mid[2], ta[0], ta[1], ta[2], tb[0], tb[1], tb[2], tc[0], tc[1], tc[2]));
      const eMax = Math.max(Math.hypot(tb[0] - ta[0], tb[1] - ta[1], tb[2] - ta[2]), Math.hypot(tc[0] - ta[0], tc[1] - ta[1], tc[2] - ta[2]), Math.hypot(tc[0] - tb[0], tc[1] - tb[1], tc[2] - tb[2]));
      let ns = Math.ceil(eMax / (0.15 * Math.min(r0, r1)));
      ns = ns < 1 ? 1 : ns > 10 ? 10 : ns;
      const inv = 1 / ns;
      for (let si = 0; si <= ns && !stop; si += 1) {
        for (let sj = 0; sj <= ns - si; sj += 1) {
          const wa = (ns - si - sj) * inv;
          const wb = si * inv;
          const wc = sj * inv;
          test([ta[0] * wa + tb[0] * wb + tc[0] * wc, ta[1] * wa + tb[1] * wb + tc[1] * wc, ta[2] * wa + tb[2] * wb + tc[2] * wc]);
        }
      }
      if (!stop && h0 === 0 && Math.abs(a[0]) < 1e-6 && Math.abs(a[1]) < 1e-6) {
        const zmax = discMaxZ(tip[0], tip[1], r0, ta, tb, tc);
        if (zmax > tip[2] + TOUCH && zmax - tip[2] <= h1) this.hit(part, zmax - tip[2]);
      }
      if (this.done) return;
    }
  }
}

function runPen(model, tool, tip, a, u, v, mask, earlyExit, trackContact) {
  const q = new Pen(model, tool, mask, earlyExit, trackContact);
  q.setup(tip, a, u, v);
  traverse(model, q);
  return q;
}

function cuttingCrosses(model, tool, p0, a, u, v, lift) {
  return runPen(model, tool, madd(p0, a, lift), a, u, v, PART.TIP | PART.FLUTE, true, false).any;
}

// --------------------------------------------------------------- ray, drops

// Straight down from (x, y, z): the first surface hit.
function rayDown(model, x, y, z) {
  const q = {
    best: Infinity,
    tri: -1,
    point: null,
    done: false,
    visit(slot) {
      const { min, max } = model;
      if (!(min[slot] <= x && max[slot] >= x && min[slot + 1] <= y && max[slot + 1] >= y)) return false;
      const tmin = z - max[slot + 2];
      const tmax = z - min[slot + 2];
      return tmax >= Math.max(tmin, 0) && tmin < this.best;
    },
    triangle(index) {
      const p = model.verts;
      const base = index * 9;
      const ax = p[base];
      const ay = p[base + 1];
      const az = p[base + 2];
      const e1x = p[base + 3] - ax;
      const e1y = p[base + 4] - ay;
      const e1z = p[base + 5] - az;
      const e2x = p[base + 6] - ax;
      const e2y = p[base + 7] - ay;
      const e2z = p[base + 8] - az;
      // direction (0, 0, -1) folded into the determinant
      const px = e2y;
      const py = -e2x;
      const det = e1x * px + e1y * py;
      if (Math.abs(det) < 1e-14) return;
      const invDet = 1 / det;
      const tx = x - ax;
      const ty = y - ay;
      const tz = z - az;
      const uu = (tx * px + ty * py) * invDet;
      if (uu < -1e-6 || uu > 1 + 1e-6) return;
      const qx = ty * e1z - tz * e1y;
      const qy = tz * e1x - tx * e1z;
      const qz = tx * e1y - ty * e1x;
      const vv = -qz * invDet;
      if (vv < -1e-6 || uu + vv > 1 + 1e-6) return;
      const s = (e2x * qx + e2y * qy + e2z * qz) * invDet;
      if (s < 1e-5 || s >= this.best) return;
      this.best = s;
      this.tri = index;
      this.point = [x, y, z - s];
    },
  };
  traverse(model, q);
  return q;
}

// The sphere centre travels along the tool axis from c0; the resting travel
// is the largest L at which the sphere still touches the model.
function dropBall(model, c0, a, R) {
  const reach = Math.hypot(model.size[0], model.size[1], model.size[2]) + 2 * R + 1;
  const top = madd(c0, a, reach);
  const q = {
    best: 1e-4,
    tri: -1,
    point: null,
    hint: null,
    done: false,
    bound(slot) {
      const { min, max } = model;
      const hx = a[0] >= 0 ? max[slot] : min[slot];
      const hy = a[1] >= 0 ? max[slot + 1] : min[slot + 1];
      const hz = a[2] >= 0 ? max[slot + 2] : min[slot + 2];
      return a[0] * (hx - c0[0]) + a[1] * (hy - c0[1]) + a[2] * (hz - c0[2]) + R;
    },
    visit(slot) {
      const { min, max } = model;
      return this.bound(slot) > this.best + 1e-7 && segmentNearBox(min[slot], min[slot + 1], min[slot + 2], max[slot], max[slot + 1], max[slot + 2], c0, top, R);
    },
    childBound(slot) {
      return this.bound(slot);
    },
    accept(lift, point, normal, index) {
      this.best = lift;
      this.point = point;
      this.hint = normal;
      this.tri = index;
    },
    vertex(point, index) {
      const m = sub(c0, point);
      const b = dot(m, a);
      const disc = b * b - (dot(m, m) - R * R);
      if (disc <= 0) return;
      const lift = -b + Math.sqrt(disc);
      if (lift > this.best) this.accept(lift, point, norm(sub(madd(c0, a, lift), point)), index);
    },
    edge(point, other, index) {
      const e = sub(other, point);
      const el = Math.hypot(e[0], e[1], e[2]);
      if (el < 1e-12) return;
      const uu = [e[0] / el, e[1] / el, e[2] / el];
      const m = sub(c0, point);
      const mu = dot(m, uu);
      const s = dot(a, uu);
      const A = 1 - s * s;
      if (A < 1e-9) return;
      const B = 2 * (dot(m, a) - mu * s);
      const C = dot(m, m) - mu * mu - R * R;
      const disc = B * B - 4 * A * C;
      if (disc <= 0) return;
      const lift = (-B + Math.sqrt(disc)) / (2 * A);
      if (lift <= this.best) return;
      const t = mu + lift * s;
      if (t < -1e-6 || t > el + 1e-6) return;
      const clamped = Math.min(Math.max(t, 0), el);
      const cpt = madd(point, uu, clamped);
      this.accept(lift, cpt, norm(sub(madd(c0, a, lift), cpt)), index);
    },
    triangle(index) {
      const p = model.verts;
      const base = index * 9;
      const va = [p[base], p[base + 1], p[base + 2]];
      const vb = [p[base + 3], p[base + 4], p[base + 5]];
      const vc = [p[base + 6], p[base + 7], p[base + 8]];
      const n = cross(sub(vb, va), sub(vc, va));
      const nl = Math.hypot(n[0], n[1], n[2]);
      if (nl > 1e-14) {
        const nn = [n[0] / nl, n[1] / nl, n[2] / nl];
        const na = dot(nn, a);
        if (na > 1e-7) {
          const lift = (R + dot(nn, sub(va, c0))) / na;
          if (lift > this.best) {
            const f = sub(madd(c0, a, lift), [nn[0] * R, nn[1] * R, nn[2] * R]);
            const eps = -1e-5 * nl;
            const inside = dot(nn, cross(sub(vb, va), sub(f, va))) >= eps
              && dot(nn, cross(sub(vc, vb), sub(f, vb))) >= eps
              && dot(nn, cross(sub(va, vc), sub(f, vc))) >= eps;
            if (inside) this.accept(lift, f, nn, index);
          }
        }
      }
      this.edge(va, vb, index);
      this.edge(vb, vc, index);
      this.edge(vc, va, index);
      this.vertex(va, index);
      this.vertex(vb, index);
      this.vertex(vc, index);
    },
  };
  traverse(model, q);
  return q;
}

// A vertical cylinder of radius R rests on the highest point of the model
// under its disc. Returns that height and where the disc rests.
function dropFlat(model, x, y, R) {
  const at = { x, y };
  const q = {
    best: -Infinity,
    done: false,
    visit(slot) {
      const { min, max } = model;
      return max[slot + 2] > this.best + 1e-7
        && min[slot] <= x + R && max[slot] >= x - R && min[slot + 1] <= y + R && max[slot + 1] >= y - R;
    },
    triangle(index) {
      const p = model.verts;
      const base = index * 9;
      const here = { x, y };
      const z = discMaxZ(x, y, R, [p[base], p[base + 1], p[base + 2]], [p[base + 3], p[base + 4], p[base + 5]], [p[base + 6], p[base + 7], p[base + 8]], here);
      if (z > this.best) {
        this.best = z;
        at.x = here.x;
        at.y = here.y;
      }
    },
  };
  traverse(model, q);
  return Number.isFinite(q.best) ? { rest: q.best, at } : null;
}

// Rest the lowest cutting end of the tool (what sits at height 0: spheres,
// or the end disc of a vertical tool) on the surface. Returns the travel
// with its normal and triangle, or null when nothing is under it.
function dropTip(model, tool, p0, a, u, v) {
  let best = -Infinity;
  let found = null;
  const vertical = Math.abs(a[0]) < 1e-6 && Math.abs(a[1]) < 1e-6;
  for (let k = 0; k < tool.n; k += 1) {
    const part = tool.pb[k * 4 + 3];
    const atTip = tool.pa[k * 4] === 0 ? tool.pa[k * 4 + 1] - tool.pa[k * 4 + 2] <= 1e-3 : tool.pa[k * 4 + 1] <= 1e-6;
    if (part === PART.HOLDER || !atTip) continue;
    let result = null;
    if (tool.pa[k * 4] === 0) {
      const phase = tool.pb[k * 4 + 2];
      const ring = tool.pb[k * 4 + 1];
      const side = [(u[0] * Math.cos(phase) + v[0] * Math.sin(phase)) * ring, (u[1] * Math.cos(phase) + v[1] * Math.sin(phase)) * ring, (u[2] * Math.cos(phase) + v[2] * Math.sin(phase)) * ring];
      const c0 = [madd(p0, a, tool.pa[k * 4 + 1])[0] + side[0], madd(p0, a, tool.pa[k * 4 + 1])[1] + side[1], madd(p0, a, tool.pa[k * 4 + 1])[2] + side[2]];
      const q = dropBall(model, c0, a, tool.pa[k * 4 + 2]);
      if (q.tri >= 0) result = { lift: q.best, normal: emitNormal(model, q.tri, q.point, q.hint), tri: q.tri };
    } else if (vertical) {
      const flat = dropFlat(model, p0[0], p0[1], tool.pa[k * 4 + 2]);
      if (flat) {
        const ray = rayDown(model, flat.at.x, flat.at.y, flat.rest + 1e-3);
        result = { lift: flat.rest - p0[2], normal: emitNormal(model, ray.tri, ray.point, [0, 0, 1]), tri: ray.tri };
      }
    }
    if (result && result.lift > best) {
      best = result.lift;
      found = result;
    }
  }
  return found;
}

// A general tool: the cutting end is rested first; when the tool above it
// still crosses the model, the boundary between crossing and clear is
// bisected up to a travel that is clear for sure.
function dropSearch(model, tool, p0, a, u, v) {
  const H = Math.max(tool.info[2], 1e-3);
  const R = tool.info[3];
  const tip = dropTip(model, tool, p0, a, u, v);
  if (tip && !cuttingCrosses(model, tool, p0, a, u, v, tip.lift)) return { lift: tip.lift, tri: tip.tri, point: null, normal: tip.normal };
  const reach = Math.hypot(model.size[0], model.size[1], model.size[2]) + 2 * R + 1;
  const p1 = madd(p0, a, reach);
  const d = sub(p1, p0);
  const dd = dot(d, d);
  let top = -Infinity;
  const f = {
    done: false,
    visit(slot) {
      const { min, max } = model;
      return segmentNearBox(min[slot], min[slot + 1], min[slot + 2], max[slot], max[slot + 1], max[slot + 2], p0, p1, R);
    },
    sample(point) {
      const t = dd > 1e-20 ? Math.min(Math.max(dot(sub(point, p0), d) / dd, 0), 1) : 0;
      const s = madd(p0, d, t);
      const off = sub(point, s);
      if (dot(off, off) > R * R) return;
      const along = dot(sub(point, p0), a);
      if (along > top) top = along;
    },
    triangle(index) {
      const p = model.verts;
      const base = index * 9;
      const ta = [p[base], p[base + 1], p[base + 2]];
      const tb = [p[base + 3], p[base + 4], p[base + 5]];
      const tc = [p[base + 6], p[base + 7], p[base + 8]];
      this.sample(ta);
      this.sample(tb);
      this.sample(tc);
      this.sample([(ta[0] + tb[0] + tc[0]) / 3, (ta[1] + tb[1] + tc[1]) / 3, (ta[2] + tb[2] + tc[2]) / 3]);
    },
  };
  traverse(model, f);
  if (!Number.isFinite(top)) return null;
  let high = top + H;
  let low = tip ? tip.lift : -1;
  if (!tip) {
    // No exact rest for this tip (a tilted end mill): step down half a
    // flute at a time until the tool crosses the surface.
    const step = 0.5 * H;
    for (;;) {
      const next = high - step;
      if (next < 0) break;
      if (cuttingCrosses(model, tool, p0, a, u, v, next)) {
        low = next;
        break;
      }
      high = next;
    }
    if (low < 0) return null;
  }
  for (let it = 0; it < 40 && high - low > 1e-4; it += 1) {
    const mid = 0.5 * (low + high);
    if (cuttingCrosses(model, tool, p0, a, u, v, mid)) low = mid;
    else high = mid;
  }
  const c = runPen(model, tool, madd(p0, a, high), a, u, v, PART.TIP | PART.FLUTE, false, true);
  if (c.cTri >= 0) return { lift: high, tri: c.cTri, point: c.cPoint, normal: emitNormal(model, c.cTri, c.cPoint, c.cDir) };
  // Raised a hair above the rest of the cutting end: nothing is touched
  // any more, so keep the normal from where that end rests.
  return { lift: high, tri: tip ? tip.tri : -1, point: null, normal: tip ? tip.normal : null };
}

// drives: 6 floats per drive (x, y, z of the low reference point, then the
// tool axis). Resolves the travel up the axis to where the tool rests (NaN
// with nothing to rest on), the surface normal and the contact triangle.
export function drop(model, tool, drives) {
  const count = drives.length / 6;
  const z = new Float32Array(count);
  const n = new Float32Array(count * 3);
  const tri = new Int32Array(count);
  const mode = dropMode(tool);
  for (let index = 0; index < count; index += 1) {
    const p0 = [drives[index * 6], drives[index * 6 + 1], drives[index * 6 + 2]];
    let a = norm([drives[index * 6 + 3], drives[index * 6 + 4], drives[index * 6 + 5]]);
    const vertical = Math.abs(a[0]) < 1e-6 && Math.abs(a[1]) < 1e-6;
    if (vertical && a[2] < 0) a = [0, 0, 1];
    let result = null;
    let normal = null;
    if (mode === 0) {
      const q = dropBall(model, madd(p0, a, tool.pa[1]), a, tool.pa[2]);
      if (q.tri >= 0) {
        result = q.best;
        normal = emitNormal(model, q.tri, q.point, q.hint);
        tri[index] = q.tri;
      }
    } else if (mode === 1 && vertical) {
      const found = dropFlat(model, p0[0], p0[1], tool.info[3]);
      if (found) {
        // The normal comes from where the disc rests, often at its rim.
        const ray = rayDown(model, found.at.x, found.at.y, found.rest + 1e-3);
        result = found.rest - p0[2];
        normal = emitNormal(model, ray.tri, ray.point, [0, 0, 1]);
        tri[index] = ray.tri;
      }
    } else {
      const [u, v] = toolBasis(a);
      const found = dropSearch(model, tool, p0, a, u, v);
      if (found) {
        result = found.lift;
        normal = found.normal || emitNormal(model, found.tri, found.point, a);
        tri[index] = found.tri;
      }
    }
    z[index] = result === null ? NaN : result;
    if (normal) n.set(normal, index * 3);
    else n[index * 3 + 2] = 1;
  }
  return { z, n, tri };
}

// poses: 6 floats per pose (tip x, y, z, then the tool axis). Resolves the
// lift along the axis that frees the tool (Infinity when it never clears).
export function clear(model, tool, poses) {
  const count = poses.length / 6;
  const lift = new Float32Array(count);
  const parts = new Uint32Array(count);
  const ok = new Uint8Array(count);
  for (let index = 0; index < count; index += 1) {
    const p0 = [poses[index * 6], poses[index * 6 + 1], poses[index * 6 + 2]];
    const a = norm([poses[index * 6 + 3], poses[index * 6 + 4], poses[index * 6 + 5]]);
    const [u, v] = toolBasis(a);
    let travel = 0;
    let hitParts = 0;
    let free = false;
    for (let it = 0; it < 16; it += 1) {
      const q = runPen(model, tool, madd(p0, a, travel), a, u, v, PART.TIP | PART.FLUTE | PART.HOLDER, false, false);
      if (!q.any) {
        free = true;
        break;
      }
      hitParts |= q.parts;
      travel += Math.max(q.maxLift, 0.002);
    }
    lift[index] = free ? travel : Infinity;
    parts[index] = hitParts;
    ok[index] = free ? 1 : 0;
  }
  return { lift, parts, ok };
}

// Top surface height and normal on an XY grid. z is NaN with no surface.
// Only the cells with index in [start, end) are computed.
export function rayGrid(model, { x0, y0, zTop, dx, dy, nx, ny, start = 0, end = nx * ny }) {
  const total = end - start;
  const z = new Float32Array(total);
  const n = new Float32Array(total * 3);
  const tri = new Int32Array(total);
  for (let out = 0; out < total; out += 1) {
    const index = start + out;
    const ix = index % nx;
    const iy = Math.floor(index / nx);
    const q = rayDown(model, x0 + ix * dx, y0 + iy * dy, zTop);
    if (q.tri < 0) {
      z[out] = NaN;
      n[out * 3 + 2] = 1;
      tri[out] = -1;
      continue;
    }
    z[out] = q.point[2];
    let normal = smoothNormal(model, q.tri, q.point);
    if (normal[2] < 0) normal = [-normal[0], -normal[1], -normal[2]];
    n.set(normal, out * 3);
    tri[out] = q.tri;
  }
  return { z, n, tri };
}
