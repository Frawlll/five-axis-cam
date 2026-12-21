// The tool in the stock's own columns. The stock is kept as cells on a grid
// (backend.mjs); a tool at a pose covers some of those columns, over some
// heights in each. Taking every part of the tool, shank and holder alike,
// the cells can then be asked (backend.solidRange) whether material lies
// where the tool is, or where a straight move would take it. A ray from the
// tip cannot tell that of a tool held sideways under a roof of stock left
// standing, nor of a rise from a cut, which starts inside the volume the cut
// itself has just emptied.

import { toolBasis } from "./cpu-query.mjs";
import { PART } from "./cpu-geom.mjs";

// What the tool may go on touching when it leaves a cut: stock within this of
// the cutting end where the move starts. A cut empties the cells whose centres
// lie in the tool, and leaves those beside its surface whole: material thinner
// than a cell, which the next pass takes. Half a cell covers them.
export const SKIN = 0.5;

// The cutting end grown by that skin, round its surface and nowhere else.
const skinned = (shape) => ({ primitives: shape.primitives.map((p) => ({ ...p, r0: p.r0 + SKIN, r1: p.r1 + SKIN })), info: shape.info });

// Which parts of the tool are asked about: the cutting end alone, or all.
export const CUTTING = PART.TIP | PART.FLUTE;
export const EVERY = CUTTING | PART.HOLDER;

// How far the lowest point of the tool hangs below its tip point when it
// leans, its axis `k` of the way to vertical: zero for an upright tool, and
// for a ball or a flat cutter held sideways, its radius. The shank and the
// holder count too: held sideways, they hang below the tip.
export function belowTip(shape, k) {
  const up = Math.min(1, Math.max(0, k));
  const sideways = Math.sqrt(1 - up * up);
  let lowest = 0;
  for (const p of shape.primitives) {
    if (p.kind === 0) lowest = Math.min(lowest, p.h0 * up - p.ring * sideways - p.r0);
    else lowest = Math.min(lowest, p.h0 * up - p.r0 * sideways, p.h1 * up - p.r1 * sideways);
  }
  return lowest;
}

// The same above the tip: the highest point of the tool.
export function aboveTip(shape, k) {
  const up = Math.min(1, Math.max(0, k));
  const sideways = Math.sqrt(1 - up * up);
  let highest = 0;
  for (const p of shape.primitives) {
    if (p.kind === 0) highest = Math.max(highest, p.h0 * up + p.ring * sideways + p.r0);
    else highest = Math.max(highest, p.h0 * up + p.r0 * sideways, p.h1 * up + p.r1 * sideways);
  }
  return highest;
}

// The heights a frustum covers on the vertical line through (x, y), with the
// tool's tip at `tip` and its axis `a`: [low, high] written into `span`;
// false when it covers none there. The frustum runs from radius r0 at h0 to
// r1 at h1 up the axis. The line meets the infinite cone where A t^2 + B t
// + C is zero (t up from the tip), and is inside it between or beyond the
// two, by the sign of A; the end planes then clip it.
export function frustumSpanInto(span, tip, a, h0, r0, h1, r1, x, y) {
  const dx = x - tip[0];
  const dy = y - tip[1];
  const q = dx * dx + dy * dy;
  // Outside the circle round the wider end: nothing (the corners of the box).
  const wider = r0 > r1 ? r0 : r1;
  if (q > wider * wider) return false;
  const up = a[2];
  const slope = (r1 - r0) / (h1 - h0);
  // Upright, the line is parallel to the axis: within the frustum over the
  // heights where its radius reaches out to it.
  if (up > 1 - 1e-12 || up < -1 + 1e-12) {
    const out = Math.sqrt(q);
    let low = h0;
    let high = h1;
    if (slope !== 0 && out > (r0 < r1 ? r0 : r1)) {
      const reached = h0 + (out - r0) / slope;
      if (r1 > r0) low = reached;
      else high = reached;
    }
    span[0] = up > 0 ? tip[2] + low : tip[2] + high;
    span[1] = up > 0 ? tip[2] + high : tip[2] + low;
    return true;
  }
  const hc0 = a[0] * dx + a[1] * dy;
  const m = r0 + slope * (hc0 - h0);
  const A = 1 - up * up * (1 + slope * slope);
  const B = -2 * up * (hc0 + m * slope);
  const C = q - hc0 * hc0 - m * m;
  // The stretch of the line between the frustum's end planes.
  let from = -Infinity;
  let to = Infinity;
  if (Math.abs(up) > 1e-12) {
    const t0 = (h0 - hc0) / up;
    const t1 = (h1 - hc0) / up;
    from = t0 < t1 ? t0 : t1;
    to = t0 < t1 ? t1 : t0;
  } else if (hc0 < h0 || hc0 > h1) return false;
  let low;
  let high;
  if (Math.abs(A) < 1e-9) {
    if (Math.abs(B) < 1e-12) {
      if (C > 0) return false;
      low = from;
      high = to;
    } else if (B > 0) {
      low = from;
      high = Math.min(to, -C / B);
    } else {
      low = Math.max(from, -C / B);
      high = to;
    }
  } else {
    const disc = B * B - 4 * A * C;
    if (disc < 0) {
      if (A > 0) return false;
      low = from;
      high = to;
    } else {
      const root = Math.sqrt(disc);
      const t0 = (-B - root) / (2 * A);
      const t1 = (-B + root) / (2 * A);
      const first = Math.min(t0, t1);
      const second = Math.max(t0, t1);
      if (A > 0) {
        low = Math.max(from, first);
        high = Math.min(to, second);
      } else {
        // Beyond the roots, on both sides: the frustum is convex, so one
        // side survives the end planes; the hull of what does is that one.
        const below = from <= Math.min(to, first);
        const above = Math.max(from, second) <= to;
        if (below && above) {
          low = from;
          high = to;
        } else if (below) {
          low = from;
          high = Math.min(to, first);
        } else if (above) {
          low = Math.max(from, second);
          high = to;
        } else return false;
      }
    }
  }
  if (low > high) return false;
  span[0] = tip[2] + low;
  span[1] = tip[2] + high;
  return true;
}

// The heights a sphere covers on the vertical line through (x, y): into
// `span`; false where the line misses it.
export function sphereSpanInto(span, cx, cy, cz, radius, x, y) {
  const dx = x - cx;
  const dy = y - cy;
  const q = dx * dx + dy * dy;
  if (q > radius * radius) return false;
  const e = Math.sqrt(radius * radius - q);
  span[0] = cz - e;
  span[1] = cz + e;
  return true;
}

// The same as arrays (null where nothing is covered), for asking by hand.
export function frustumSpan(tip, a, h0, r0, h1, r1, x, y) {
  const span = [0, 0];
  return frustumSpanInto(span, tip, a, h0, r0, h1, r1, x, y) ? span : null;
}

export function sphereSpan(cx, cy, cz, radius, x, y) {
  const span = [0, 0];
  return sphereSpanInto(span, cx, cy, cz, radius, x, y) ? span : null;
}

// The box round the chosen parts of a tool at a pose: [xmin, ymin, zmin,
// xmax, ymax, zmax], each part's ends out to their width.
export function toolBox(shape, pose, parts = EVERY) {
  const { x, y, z, i, j, k } = pose;
  const sideways = Math.sqrt(Math.max(0, 1 - k * k));
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  const at = (cx, cy, cz, r) => {
    box[0] = Math.min(box[0], cx - r);
    box[1] = Math.min(box[1], cy - r);
    box[2] = Math.min(box[2], cz - r);
    box[3] = Math.max(box[3], cx + r);
    box[4] = Math.max(box[4], cy + r);
    box[5] = Math.max(box[5], cz + r);
  };
  // A rim of the tool at height h up the axis: round, so it reaches that far
  // sideways and only its tilt's share up and down.
  const rim = (h, r) => at(x + i * h, y + j * h, z + k * h, r);
  for (const p of shape.primitives) {
    if (!(parts & p.part)) continue;
    if (p.kind === 0) at(x + i * p.h0, y + j * p.h0, z + k * p.h0, p.r0 + p.ring);
    else {
      rim(p.h0, p.r0);
      rim(p.h1, p.r1);
    }
  }
  box[2] = Math.min(box[2], z + belowTip(shape, k));
  box[5] = Math.max(box[5], z + aboveTip(shape, k));
  return box;
}

const samePlace = (a, b) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6 && Math.abs(a.i - b.i) < 1e-6 && Math.abs(a.j - b.j) < 1e-6 && Math.abs(a.k - b.k) < 1e-6;
const apart = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);

// The same primitive swept along the tool's own axis, from `axial[0]` to
// `axial[1]` millimetres (negative toward the tip), as primitives that cover
// just where it goes. A frustum widening up the axis, the copy shifted least
// covers the rest but for their tops, a cylinder of its top radius; one
// narrowing, the other way round. A sphere makes a capsule; a ring of
// spheres, spheres along the way, each grown by half the spacing.
export function swept(p, axial) {
  const [least, most] = axial;
  if (!(most - least > 1e-9)) return [p];
  if (p.kind !== 0) {
    const pieces = [];
    if (p.r1 >= p.r0) {
      pieces.push({ ...p, h0: p.h0 + least, h1: p.h1 + least });
      if (most > least) pieces.push({ ...p, h0: p.h1 + least, r0: p.r1, h1: p.h1 + most, r1: p.r1 });
    } else {
      if (most > least) pieces.push({ ...p, h0: p.h0 + least, h1: p.h0 + most, r1: p.r0 });
      pieces.push({ ...p, h0: p.h0 + most, h1: p.h1 + most });
    }
    return pieces;
  }
  if (!(p.ring > 0)) {
    const pieces = [{ ...p, h0: p.h0 + least }];
    if (most > least) pieces.push({ ...p, kind: 1, ring: 0, phase: 0, h0: p.h0 + least, r0: p.r0, h1: p.h0 + most, r1: p.r0 });
    pieces.push({ ...p, h0: p.h0 + most });
    return pieces;
  }
  const count = Math.max(1, Math.ceil((most - least) / Math.max(0.25, 0.5 * p.r0)));
  const extra = (0.5 * (most - least)) / count;
  return Array.from({ length: count + 1 }, (_, at) => ({ ...p, h0: p.h0 + least + ((most - least) * at) / count, extra }));
}

export class Columns {
  // grid: { nx, ny, h, x0, y0, top } of the stock cells and top, the stock's
  // top, all in work coordinates; with z0 and nz too, the heights of the
  // lowest and highest cell centres, between which alone material can be.
  constructor(grid) {
    this.nx = grid.nx;
    this.ny = grid.ny;
    this.h = grid.h;
    this.x0 = grid.x0;
    this.y0 = grid.y0;
    this.top = grid.top;
    const gridded = Number.isFinite(grid.z0) && Number.isFinite(grid.nz);
    this.lowest = gridded ? grid.z0 + 0.5 * grid.h : -Infinity;
    this.highest = gridded ? grid.z0 + (grid.nz - 0.5) * grid.h + 1e-9 : grid.top + grid.h;
    const count = this.nx * this.ny;
    this.seen = new Int32Array(count);
    this.low = new Float64Array(count);
    this.high = new Float64Array(count);
    this.list = new Int32Array(count);
    this.size = 0;
    this.mark = 0;
    this.rows = new Float32Array(1 << 16);
    // The column each row is on, by its number, for leaving().
    this.cols = new Int32Array(1 << 14);
    this.span = [0, 0];
    this.count = 0;
  }

  // Where the rows of the next cover start.
  get here() {
    return this.count / 4;
  }

  room(more) {
    if (this.count + more <= this.rows.length) return;
    let size = this.rows.length;
    while (size < this.count + more) size *= 2;
    const rows = new Float32Array(size);
    rows.set(this.rows.subarray(0, this.count));
    this.rows = rows;
    const cols = new Int32Array(size / 4);
    cols.set(this.cols.subarray(0, this.count / 4));
    this.cols = cols;
  }

  // Notes the columns one pose covers, with the heights there: the tool grown
  // by `pad` millimetres every way and swept `rise` millimetres straight up
  // (negative: down); or, with `axial` ([least, most]), along its own axis
  // instead, as primitives that cover just where each goes (swept). Columns
  // already noted for this mark are widened.
  add(shape, pose, pad, rise, parts, mark, lift = 0, axial = null) {
    if (pose.z + belowTip(shape, pose.k) + (axial ? Math.min(0, axial[0]) * pose.k : 0) + Math.min(0, rise) - pad > this.top + this.h) return;
    const { h, nx, ny, x0, y0 } = this;
    const { x, y, z, i, j, k } = pose;
    const tip = [x, y, z];
    const a = [i, j, k];
    const down = Math.min(0, rise);
    const up = Math.max(0, rise);
    let basis = null;
    const going = [];
    for (const own of shape.primitives) {
      if (!(parts & own.part)) continue;
      if (!axial) going.push(own);
      else for (const p of swept(own, axial)) going.push(p.extra ? { ...p, r0: p.r0 + p.extra } : p);
    }
    for (const p of going) {
      let minx;
      let miny;
      let maxx;
      let maxy;
      let sphere = null;
      let ends = null;
      if (p.kind === 0) {
        const radius = p.r0 + pad;
        let cx = x + a[0] * p.h0;
        let cy = y + a[1] * p.h0;
        let cz = z + a[2] * p.h0;
        if (p.ring) {
          if (!basis) basis = toolBasis(a);
          const turn = Math.cos(p.phase) * p.ring;
          const other = Math.sin(p.phase) * p.ring;
          cx += basis[0][0] * turn + basis[1][0] * other;
          cy += basis[0][1] * turn + basis[1][1] * other;
          cz += basis[0][2] * turn + basis[1][2] * other;
        }
        sphere = [cx, cy, cz, radius];
        minx = cx - radius;
        miny = cy - radius;
        maxx = cx + radius;
        maxy = cy + radius;
      } else {
        const h0 = p.h0 - pad;
        const h1 = p.h1 + pad;
        const r0 = p.r0 + pad;
        const r1 = p.r1 + pad;
        ends = [h0, r0, h1, r1];
        minx = Math.min(x + a[0] * h0 - r0, x + a[0] * h1 - r1);
        miny = Math.min(y + a[1] * h0 - r0, y + a[1] * h1 - r1);
        maxx = Math.max(x + a[0] * h0 + r0, x + a[0] * h1 + r1);
        maxy = Math.max(y + a[1] * h0 + r0, y + a[1] * h1 + r1);
      }
      const i0 = Math.max(0, Math.floor((minx - x0) / h));
      const i1 = Math.min(nx - 1, Math.floor((maxx - x0) / h));
      const j0 = Math.max(0, Math.floor((miny - y0) / h));
      const j1 = Math.min(ny - 1, Math.floor((maxy - y0) / h));
      if (i0 > i1 || j0 > j1) continue;
      for (let jj = j0; jj <= j1; jj += 1) {
        const cy = y0 + (jj + 0.5) * h;
        let column = jj * nx + i0;
        for (let ii = i0; ii <= i1; ii += 1, column += 1) {
          const cx = x0 + (ii + 0.5) * h;
          const hit = sphere ? sphereSpanInto(this.span, sphere[0], sphere[1], sphere[2], sphere[3], cx, cy) : frustumSpanInto(this.span, tip, a, ends[0], ends[1], ends[2], ends[3], cx, cy);
          if (!hit) continue;
          const low = this.span[0] - pad + down;
          const high = this.span[1] + pad + up + lift;
          if (this.seen[column] !== mark) {
            this.seen[column] = mark;
            this.low[column] = low;
            this.high[column] = high;
            this.list[this.size] = column;
            this.size += 1;
          } else {
            if (low < this.low[column]) this.low[column] = low;
            if (high > this.high[column]) this.high[column] = high;
          }
        }
      }
    }
  }

  // Writes the columns noted as rows (x, y, low, high), less those over no
  // cell centre at all: above the stock, or below it.
  flush() {
    const { nx, h, x0, y0, list, low, high } = this;
    for (let at = 0; at < this.size; at += 1) {
      const column = list[at];
      if (low[column] > this.highest || high[column] < this.lowest) continue;
      this.room(4);
      const r = this.count;
      this.rows[r] = x0 + ((column % nx) + 0.5) * h;
      this.rows[r + 1] = y0 + (Math.floor(column / nx) + 0.5) * h;
      this.rows[r + 2] = low[column];
      this.rows[r + 3] = high[column];
      this.cols[r / 4] = column;
      this.count = r + 4;
    }
    this.size = 0;
  }

  // The columns under the tool at one pose, as rows from where it says.
  // lift: the tool taken as raised that much, for a slide that may go
  // through no more stock than lies under it. axial: the tool swept along
  // its own axis from `axial[0]` to `axial[1]` instead of standing still.
  cover(shape, pose, { pad = 0, rise = 0, lift = 0, parts = EVERY, axial = null } = {}) {
    const start = this.here;
    const mark = ++this.mark;
    this.add(shape, pose, pad, rise, parts, mark, lift, axial);
    this.flush();
    return start;
  }

  // The columns the tool passes over along a path of poses, each to the next
  // a straight move with the axis turning from one to the other. Poses that
  // differ only in height, the same tool straight above or below, are one
  // vertical move, swept whole; the others are asked one by one, each grown
  // by half its distance from its neighbours so that what lies between the
  // poses counts as well.
  path(shape, poses, { pad = 0, lift = 0, parts = EVERY } = {}) {
    const start = this.here;
    if (!poses.length) return start;
    let k = 0;
    while (k < poses.length) {
      // Each piece is asked on its own: the tool's reach in a column changes
      // from pose to pose on any move but a straight vertical one, so a union
      // over the poses would ask about more than the tool ever covers.
      const mark = ++this.mark;
      const first = poses[k];
      let end = k;
      while (end + 1 < poses.length && samePlace(poses[end + 1], first)) end += 1;
      const reach = Math.max(k > 0 ? 0.5 * apart(poses[k - 1], first) : 0, end + 1 < poses.length ? 0.5 * apart(poses[end], poses[end + 1]) : 0);
      this.add(shape, first, pad + reach, end > k ? poses[end].z - first.z : 0, parts, mark, lift);
      this.flush();
      k = end + 1;
    }
    return start;
  }

  // A move that leaves a cut (link.mjs): the tool where the move starts,
  // its cutting end grown by the skin and its shank and holder as they are,
  // then the tool along the move: as poses sampled on it; straight up or
  // down, as the one pose swept (`rise`); or along its own axis, swept that
  // way (`axial`). Rows from where it says, for the cells and then
  // leavingClear.
  leaving(shape, a, poses, { pad = 0, rise = 0, axial = null } = {}) {
    const from = this.here;
    this.cover(skinned(shape), a, { parts: CUTTING });
    this.cover(shape, a, { parts: PART.HOLDER });
    const built = { from, split: this.here - from, columns: [], lows: [], highs: [] };
    for (let r = from; r < this.here; r += 1) {
      built.columns.push(this.cols[r]);
      built.lows.push(this.rows[r * 4 + 2]);
      built.highs.push(this.rows[r * 4 + 3]);
    }
    if (poses) this.path(shape, poses, { pad });
    else this.cover(shape, a, { rise, pad, axial });
    for (let r = from + built.split; r < this.here; r += 1) built.columns.push(this.cols[r]);
    return built;
  }

  // Reads the cells' answers to leaving() (one height per row from where it
  // said): whether stock lies in the tool along the move other than what the
  // tool already reaches where the move starts, give or take a cell. True
  // where the tool touches nothing at all along it, "skin" where what it
  // meets is no more than that, false where it meets more.
  leavingClear(heights, built, h) {
    const touching = new Map();
    // By the columns' numbers.
    for (let r = 0; r < built.split; r += 1) {
      const band = touching.get(built.columns[r]);
      if (!band) touching.set(built.columns[r], [built.lows[r], built.highs[r]]);
      else {
        band[0] = Math.min(band[0], built.lows[r]);
        band[1] = Math.max(band[1], built.highs[r]);
      }
    }
    let met = false;
    for (let r = built.split; r < heights.length; r += 1) {
      const top = heights[r];
      if (!(top > -Infinity)) continue;
      met = true;
      const band = touching.get(built.columns[r]);
      if (!band || top < band[0] - h || top > band[1] + h) return false;
    }
    return met ? "skin" : true;
  }

  // The rows since the last take, (x, y, low, high) each: to ask the cells
  // about, before any more are built.
  take() {
    const rows = this.rows.subarray(0, this.count);
    this.count = 0;
    return rows;
  }
}

// Many paths and poses asked of the cells in as few calls as may be: each is
// added (where it says to read its answer), and when the rows would be too
// many the cells are asked. end() answers them all, in order added.
export class Asking {
  constructor(backend, columns, limit = 1500000) {
    this.backend = backend;
    this.columns = columns;
    this.limit = limit;
    this.jobs = [];
    this.batches = [];
    this.first = 0;
  }

  // A path of poses; returns where its answer will be.
  path(shape, poses, options) {
    const job = { batch: this.batches.length, from: this.columns.here };
    this.columns.path(shape, poses, options);
    job.to = this.columns.here;
    this.jobs.push(job);
    if (this.columns.here >= this.limit) this.spill();
    return this.jobs.length - 1;
  }

  // One pose.
  pose(shape, pose, options) {
    const job = { batch: this.batches.length, from: this.columns.here };
    this.columns.cover(shape, pose, options);
    job.to = this.columns.here;
    this.jobs.push(job);
    if (this.columns.here >= this.limit) this.spill();
    return this.jobs.length - 1;
  }

  // The tool swept along its own axis from `axial[0]` to `axial[1]`.
  sweep(shape, pose, axial, options = {}) {
    return this.pose(shape, pose, { ...options, axial });
  }

  // Rows the caller builds itself between begin() and endRaw(), answered
  // like the rest and readable row by row afterwards (rowHeights).
  begin() {
    this.open = this.columns.here;
  }

  endRaw() {
    const job = { batch: this.batches.length, from: this.open, to: this.columns.here };
    this.jobs.push(job);
    if (this.columns.here >= this.limit) this.spill();
    return this.jobs.length - 1;
  }

  // After end(): what the cells answered for each row of a job added with endRaw().
  rowHeights(job) {
    const { batch, from, to } = this.jobs[job];
    return this.answers[batch].subarray(from, to);
  }

  // Asks the cells about the rows built so far, which then start again.
  spill() {
    const rows = this.columns.take().slice();
    this.batches.push(rows.length ? this.backend.solidRange(rows) : Promise.resolve(new Float32Array(0)));
  }

  // The highest material met by each path and pose, -Infinity with none, in
  // the order they were added.
  async end() {
    if (this.columns.here || !this.batches.length) this.spill();
    const batches = this.answers = await Promise.all(this.batches);
    return this.jobs.map((job) => {
      let best = -Infinity;
      const heights = batches[job.batch];
      for (let r = job.from; r < job.to; r += 1) if (heights[r] > best) best = heights[r];
      return best;
    });
  }
}
