// Stock as a height map over an XY grid (model coordinates): the top of the
// remaining material in each cell, +Infinity outside the stock. The grid can
// live in shared memory so several threads carve into it at once.

import { PART, norm } from "./cpu-geom.mjs";
import { toolBasis } from "./cpu-query.mjs";

const keyScratch = new DataView(new ArrayBuffer(4));

// The float's own bits, and an int that orders floats (so a minimum can be
// taken with atomics).
function floatBits(value) {
  keyScratch.setFloat32(0, value);
  return keyScratch.getInt32(0);
}

function orderKey(bits) {
  return bits >= 0 ? bits : bits ^ 0x7fffffff;
}

// Lowest point of one frustum on the vertical line through (cx, cy), or +inf.
export function frustumLowest(tip, a, h0, r0, h1, r1, cx, cy) {
  const dx = cx - tip[0];
  const dy = cy - tip[1];
  const q = dx * dx + dy * dy;
  const k = (r1 - r0) / (h1 - h0);
  const hc0 = a[0] * dx + a[1] * dy;
  const m = r0 + k * (hc0 - h0);
  const A = 1 - a[2] * a[2] * (1 + k * k);
  const B = -2 * a[2] * (hc0 + m * k);
  const C = q - hc0 * hc0 - m * m;
  let best = Infinity;
  if (Math.abs(A) < 1e-9) {
    if (Math.abs(B) > 1e-12) {
      const t = -C / B;
      const h = hc0 + a[2] * t;
      if (h >= h0 - 1e-6 && h <= h1 + 1e-6 && r0 + k * (h - h0) >= 0) best = tip[2] + t;
    }
  } else {
    const disc = B * B - 4 * A * C;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      const t0 = (-B - sq) / (2 * A);
      const t1 = (-B + sq) / (2 * A);
      const ha = hc0 + a[2] * t0;
      const hb = hc0 + a[2] * t1;
      if (ha >= h0 - 1e-6 && ha <= h1 + 1e-6 && r0 + k * (ha - h0) >= 0) best = Math.min(best, tip[2] + t0);
      if (hb >= h0 - 1e-6 && hb <= h1 + 1e-6 && r0 + k * (hb - h0) >= 0) best = Math.min(best, tip[2] + t1);
    }
  }
  if (Math.abs(a[2]) > 1e-9) {
    const z0 = tip[2] + (h0 - hc0) / a[2];
    const t0 = z0 - tip[2];
    if (q + t0 * t0 - h0 * h0 <= r0 * r0) best = Math.min(best, z0);
    const z1 = tip[2] + (h1 - hc0) / a[2];
    const t1 = z1 - tip[2];
    if (q + t1 * t1 - h1 * h1 <= r1 * r1) best = Math.min(best, z1);
  }
  return best;
}

export class Stock {
  constructor(nx, ny, x0, y0, dx, dy, topZ, shape, cx, cy, radius, buffer = null) {
    this.nx = nx;
    this.ny = ny;
    this.x0 = x0;
    this.y0 = y0;
    this.dx = dx;
    this.dy = dy;
    const shared = buffer instanceof SharedArrayBuffer;
    this.top = shared ? new Float32Array(buffer) : new Float32Array(nx * ny);
    this.keys = shared ? new Int32Array(buffer) : null;
    for (let index = 0; index < nx * ny; index += 1) {
      const x = x0 + (index % nx) * dx;
      const y = y0 + Math.floor(index / nx) * dy;
      const inside = shape === "box" || (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius;
      this.top[index] = inside ? topZ : Infinity;
    }
  }

  static fromBuffer(buffer, layout) {
    const stock = Object.create(Stock.prototype);
    Object.assign(stock, layout);
    stock.top = new Float32Array(buffer);
    stock.keys = new Int32Array(buffer);
    return stock;
  }

  // Lowers cells to the underside of the cutting end along each pose.
  // Holders never cut, so they are skipped.
  carve(tool, poses) {
    const { nx, ny, x0, y0, dx, dy, top } = this;
    const count = poses.length / 6;
    for (let index = 0; index < count; index += 1) {
      const tip = [poses[index * 6], poses[index * 6 + 1], poses[index * 6 + 2]];
      let a = norm([poses[index * 6 + 3], poses[index * 6 + 4], poses[index * 6 + 5]]);
      if (a[2] < 0) a = [-a[0], -a[1], -a[2]];
      const [u, v] = toolBasis(a);
      const far = [tip[0] + a[0] * tool.info[0], tip[1] + a[1] * tool.info[0], tip[2] + a[2] * tool.info[0]];
      const rad = tool.info[1];
      const i0 = Math.max(0, Math.floor((Math.min(tip[0], far[0]) - rad - x0) / dx));
      const i1 = Math.min(nx - 1, Math.floor((Math.max(tip[0], far[0]) + rad - x0) / dx));
      const j0 = Math.max(0, Math.floor((Math.min(tip[1], far[1]) - rad - y0) / dy));
      const j1 = Math.min(ny - 1, Math.floor((Math.max(tip[1], far[1]) + rad - y0) / dy));
      for (let j = j0; j <= j1; j += 1) {
        const cy = y0 + j * dy;
        for (let i = i0; i <= i1; i += 1) {
          const cx = x0 + i * dx;
          let best = Infinity;
          for (let k = 0; k < tool.n; k += 1) {
            if (tool.pb[k * 4 + 3] === PART.HOLDER) continue;
            if (tool.pa[k * 4] === 0) {
              const R = tool.pa[k * 4 + 2];
              const phase = tool.pb[k * 4 + 2];
              const ring = tool.pb[k * 4 + 1];
              const csx = tip[0] + a[0] * tool.pa[k * 4 + 1] + (u[0] * Math.cos(phase) + v[0] * Math.sin(phase)) * ring;
              const csy = tip[1] + a[1] * tool.pa[k * 4 + 1] + (u[1] * Math.cos(phase) + v[1] * Math.sin(phase)) * ring;
              const csz = tip[2] + a[2] * tool.pa[k * 4 + 1] + (u[2] * Math.cos(phase) + v[2] * Math.sin(phase)) * ring;
              const d2 = (cx - csx) ** 2 + (cy - csy) ** 2;
              if (d2 <= R * R) best = Math.min(best, csz - Math.sqrt(R * R - d2));
            } else {
              best = Math.min(best, frustumLowest(tip, a, tool.pa[k * 4 + 1], tool.pa[k * 4 + 2], tool.pa[k * 4 + 3], tool.pb[k * 4], cx, cy));
            }
          }
          if (best < Infinity) this.lower(j * nx + i, best);
        }
      }
    }
  }

  // Atomic min, safe with other threads carving into the same shared map.
  // Cells hold float bits; comparisons use the ordering key of those bits.
  lower(index, value) {
    if (!this.keys) {
      if (value < this.top[index]) this.top[index] = value;
      return;
    }
    const bits = floatBits(value);
    const key = orderKey(bits);
    const view = this.keys;
    let old = Atomics.load(view, index);
    while (orderKey(old) > key) {
      const assumed = old;
      old = Atomics.compareExchange(view, index, assumed, bits);
      if (old === assumed) break;
    }
  }

  // Height of the remaining stock at a point; Infinity outside the map.
  heightAt(x, y) {
    const i = Math.round((x - this.x0) / this.dx);
    const j = Math.round((y - this.y0) / this.dy);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.ny) return Infinity;
    return this.top[j * this.nx + i];
  }

  // Material left above the model at a drive point: the stock top there
  // less the surface height. Negative or NaN surface means nothing to cut.
  remaining(x, y, surface) {
    const stockTop = this.heightAt(x, y);
    if (!Number.isFinite(stockTop) || !Number.isFinite(surface)) return 0;
    return stockTop - surface;
  }
}
