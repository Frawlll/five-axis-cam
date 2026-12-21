// The geometry back end the strategies talk to. It holds one engine (the
// CUDA engine when the PC has a supported GPU, otherwise the CPU pool) with
// the model in placed-model coordinates, while everything above works in
// work coordinates: model = work + origin.

import { GpuEngine } from "../gpu/client.mjs";
import { CpuEngine, defaultThreads } from "./cpu.mjs";

const MAX_ROWS = 2000000;
// The stock as cells: at most this many, so that the largest parts still fit
// in memory (64 MB).
const MAX_SOLID_CELLS = 64 * 1024 * 1024;

// The cells' layout over a stock box in work coordinates: how many along
// each axis, where they start, and their side, `cell` millimetres, grown for
// a part too large to hold at that size.
export function solidLayout(stock, cell = 0.5) {
  const size = [0, 1, 2].map((axis) => Math.max(0, stock.max[axis] - stock.min[axis]));
  let h = cell;
  const along = () => size.map((side) => Math.max(1, Math.ceil(side / h - 1e-9)));
  while (along().reduce((product, count) => product * count, 1) > MAX_SOLID_CELLS) h *= 1.25;
  const [nx, ny, nz] = along();
  return { nx, ny, nz, h, x0: stock.min[0], y0: stock.min[1], z0: stock.min[2] };
}

export async function createBackend({ prefer = "gpu", threads, onStatus = () => {} } = {}) {
  if (prefer !== "cpu") {
    let engine = null;
    try {
      engine = await GpuEngine.launch();
      const info = await engine.ping();
      onStatus(`GPU: ${info.name}`);
      return new Backend(engine, "gpu");
    } catch (error) {
      if (engine) await engine.close().catch(() => {});
      onStatus(`GPU engine unavailable (${error.message}); using the CPU.`);
    }
  }
  const count = Number.isFinite(Number(threads)) && Number(threads) > 0 ? Math.round(Number(threads)) : defaultThreads();
  const engine = await CpuEngine.launch(count);
  const info = await engine.ping();
  onStatus(info.name);
  return new Backend(engine, "cpu");
}

export class Backend {
  constructor(engine, kind) {
    this.engine = engine;
    this.kind = kind;
    this.origin = [0, 0, 0];
    this.mesh = null;
    this.stock = null;
    this.stockTop = null;
    this.solid = null;
  }

  // Work zero in placed-model coordinates.
  setOrigin(origin) {
    this.origin = origin.map(Number);
    this.surface = null;
    if (this.stock) {
      // The stock map is in work coordinates too, so it moves with the zero.
      this.stock = null;
      this.stockTop = null;
      this.solid = null;
    }
  }

  // positions: 9 floats per triangle in placed-model coordinates.
  async load(positions, normals) {
    this.mesh = await this.engine.loadMesh(positions, normals);
    this.surface = null;
    return this.bounds;
  }

  async unload() {
    await this.engine.unload();
    this.mesh = null;
    this.surface = null;
  }

  // Model bounds in work coordinates.
  get bounds() {
    if (!this.mesh) throw new Error("No model is loaded.");
    return {
      min: this.mesh.bmin.map((value, axis) => value - this.origin[axis]),
      max: this.mesh.bmax.map((value, axis) => value - this.origin[axis]),
    };
  }

  // Rows are 6 floats each: x, y, z, then the axis, which does not move.
  toModel(rows) {
    const [ox, oy, oz] = this.origin;
    if (ox === 0 && oy === 0 && oz === 0) return rows;
    const out = rows.slice();
    for (let k = 0; k < out.length; k += 6) {
      out[k] += ox;
      out[k + 1] += oy;
      out[k + 2] += oz;
    }
    return out;
  }

  async chunks(rows, run) {
    const total = rows.length / 6;
    if (total <= MAX_ROWS) return run(rows);
    const parts = [];
    for (let start = 0; start < total; start += MAX_ROWS) {
      parts.push(run(rows.subarray(start * 6, Math.min(total, start + MAX_ROWS) * 6)));
    }
    const joined = await Promise.all(parts);
    const count = new Int32Array(total);
    joined.forEach((part, index) => count.set(part.tri, index * MAX_ROWS));
    return {
      z: Float32Array.from(joined.map((part) => part.z).flat()),
      n: Float32Array.from(joined.map((part) => part.n).flat()),
      tri: count,
    };
  }

  // Top surface height and normal on an XY grid in work coordinates.
  // z is NaN where the model has no surface under the cell.
  async heightField({ x0, y0, zTop, dx, dy, nx, ny }) {
    const [ox, oy, oz] = this.origin;
    return this.engine.rayGrid({ x0: x0 + ox, y0: y0 + oy, zTop: zTop + oz, dx, dy, nx, ny }).then((result) => {
      if (oz !== 0) for (let k = 0; k < result.z.length; k += 1) result.z[k] -= oz;
      return result;
    });
  }

  // drives: 6 floats per drive in work coordinates (x, y, z of the low
  // reference point, then the tool axis). Resolves the travel up the axis to
  // where the tool rests (NaN with nothing to rest on), the surface normal
  // and the contact triangle.
  async drop(tool, drives) {
    return this.chunks(drives, (rows) => this.engine.drop(tool, this.toModel(rows)));
  }

  // poses: 6 floats per pose (tip x, y, z, then the tool axis) in work
  // coordinates. Resolves the lift along the axis that frees the tool
  // (Infinity when it never clears), the parts that crossed and whether it
  // is clear after the lift.
  async clear(tool, poses) {
    const total = poses.length / 6;
    if (total <= MAX_ROWS) {
      const result = await this.engine.clear(tool, this.toModel(poses));
      return { lift: result.lift, parts: result.parts, ok: result.ok };
    }
    const lift = new Float32Array(total);
    const parts = new Uint32Array(total);
    const ok = new Uint8Array(total);
    const runs = [];
    for (let start = 0; start < total; start += MAX_ROWS) {
      runs.push(this.engine.clear(tool, this.toModel(poses.subarray(start * 6, Math.min(total, start + MAX_ROWS) * 6))).then((result) => {
        lift.set(result.lift, start);
        parts.set(result.parts, start);
        ok.set(result.ok, start);
      }));
    }
    await Promise.all(runs);
    return { lift, parts, ok };
  }

  // Whether the tool, as given at each pose, is clear of the model: 1 where
  // it is. Only that is asked, so the engine stops at the first contact.
  async free(tool, poses) {
    const total = poses.length / 6;
    if (total <= MAX_ROWS) return this.engine.free(tool, this.toModel(poses));
    const ok = new Uint8Array(total);
    const runs = [];
    for (let start = 0; start < total; start += MAX_ROWS) {
      runs.push(this.engine.free(tool, this.toModel(poses.subarray(start * 6, Math.min(total, start + MAX_ROWS) * 6))).then((part) => {
        ok.set(part, start);
      }));
    }
    await Promise.all(runs);
    return ok;
  }

  // Stock as a height map in work coordinates. `stock` is the setup's stock
  // box (min, max, shape, center); round stock needs its diameter.
  async stockInit(stock, { cell = 0.5, topZ } = {}) {
    const nx = Math.max(2, Math.ceil((stock.max[0] - stock.min[0]) / cell) + 1);
    const ny = Math.max(2, Math.ceil((stock.max[1] - stock.min[1]) / cell) + 1);
    const layout = {
      nx,
      ny,
      x0: stock.min[0],
      y0: stock.min[1],
      dx: (stock.max[0] - stock.min[0]) / (nx - 1),
      dy: (stock.max[1] - stock.min[1]) / (ny - 1),
      topZ: Number.isFinite(topZ) ? topZ : stock.max[2],
      shape: stock.shape === "cylinder" ? "cylinder" : "box",
      cx: stock.center[0],
      cy: stock.center[1],
      radius: stock.diameter ? stock.diameter / 2 : 0,
    };
    const [ox, oy, oz] = this.origin;
    await this.engine.stockInit({ nx, ny, x0: layout.x0 + ox, y0: layout.y0 + oy, dx: layout.dx, dy: layout.dy, topZ: layout.topZ + oz, cx: layout.cx + ox, cy: layout.cy + oy, radius: layout.radius, shape: layout.shape });
    this.stock = layout;
    const top = await this.engine.stockGet();
    if (oz !== 0) for (let k = 0; k < top.length; k += 1) if (Number.isFinite(top[k])) top[k] -= oz;
    this.stockTop = top;
    return layout;
  }

  // Cut poses swept along their length, so the map follows the tool between
  // points. Subdivides moves longer than half a stock cell. `starts`: for
  // each pose, 1 where a cut begins: the cells are not swept to it from the
  // pose before (Toolpath.cutStarts).
  async stockCarve(tool, poses, starts = null) {
    if (!this.stock) throw new Error("The stock map is not initialised.");
    const limit = Math.min(this.stock.dx, this.stock.dy) * 0.5;
    const total = poses.length / 6;
    const rows = [];
    let px = 0;
    let py = 0;
    let pz = 0;
    let pi = 0;
    let pj = 0;
    let pk = 1;
    for (let k = 0; k < total; k += 1) {
      const x = poses[k * 6];
      const y = poses[k * 6 + 1];
      const z = poses[k * 6 + 2];
      const i = poses[k * 6 + 3];
      const j = poses[k * 6 + 4];
      const l = poses[k * 6 + 5];
      if (k > 0 && Math.hypot(x - px, y - py, z - pz) <= limit * 8) {
        const steps = Math.ceil(Math.hypot(x - px, y - py, z - pz) / limit);
        for (let s = 1; s < steps; s += 1) {
          const t = s / steps;
          const ax = pi + (i - pi) * t;
          const ay = pj + (j - pj) * t;
          const az = pk + (l - pk) * t;
          const length = Math.hypot(ax, ay, az) || 1;
          rows.push(px + (x - px) * t, py + (y - py) * t, pz + (z - pz) * t, ax / length, ay / length, az / length);
        }
      }
      rows.push(x, y, z, i, j, l);
      px = x;
      py = y;
      pz = z;
      pi = i;
      pj = j;
      pk = l;
    }
    const all = this.toModel(Float32Array.from(rows));
    for (let start = 0; start < all.length; start += MAX_ROWS * 6) {
      await this.engine.stockCarve(tool, all.subarray(start, start + MAX_ROWS * 6));
    }
    await this.solidCarve(tool, poses, starts);
    const top = await this.engine.stockGet();
    const oz = this.origin[2];
    if (oz !== 0) for (let k = 0; k < top.length; k += 1) if (Number.isFinite(top[k])) top[k] -= oz;
    this.stockTop = top;
    return top;
  }

  // The stock again as cells in a box in work coordinates (the "solid"),
  // filled or empty: where the height map above only records the top, cells
  // can be emptied from any side.
  async solidInit(stock, { cell = 0.5 } = {}) {
    const { nx, ny, nz, h, x0, y0, z0 } = solidLayout(stock, cell);
    const cells = new Uint8Array(nx * ny * nz);
    const round = stock.shape === "cylinder";
    const radius = stock.diameter ? stock.diameter / 2 : 0;
    // Material where a cell's centre lies within the stock. A size that is not
    // a whole number of cells leaves part of a cell over at a face: that much
    // is not stock, and must not be cut around as if it were.
    for (let k = 0; k < nz; k += 1) {
      const z = z0 + (k + 0.5) * h;
      if (z < stock.min[2] || z > stock.max[2]) continue;
      for (let j = 0; j < ny; j += 1) {
        const y = y0 + (j + 0.5) * h;
        for (let i = 0; i < nx; i += 1) {
          const x = x0 + (i + 0.5) * h;
          if (round ? (x - stock.center[0]) ** 2 + (y - stock.center[1]) ** 2 <= radius * radius : x >= stock.min[0] && x <= stock.max[0] && y >= stock.min[1] && y <= stock.max[1]) cells[(k * ny + j) * nx + i] = 1;
        }
      }
    }
    const [ox, oy, oz] = this.origin;
    await this.engine.solidSet({ nx, ny, nz, x0: x0 + ox, y0: y0 + oy, z0: z0 + oz, h, cells });
    this.solid = { nx, ny, nz, h, x0, y0, z0 };
  }

  get solidCells() {
    return this.solid ? this.solid.nx * this.solid.ny * this.solid.nz : 0;
  }

  // The cut poses emptied out of the cells, swept between the points: a move
  // longer than the cutting end's radius is cut in steps that far apart;
  // from no point that starts a cut (`starts`), for the tool went another way.
  // A cell goes when its centre lies in the tool: at the surface of a cut
  // the stock is known no finer than half a cell.
  async solidCarve(tool, poses, starts = null) {
    if (!this.solid || !poses.length) return;
    const reach = Math.max(tool.info[3], 0.5 * this.solid.h);
    const rows = [];
    let previous = null;
    for (let k = 0; k < poses.length; k += 6) {
      if (starts && starts[k / 6]) previous = null;
      const distance = previous ? Math.hypot(poses[k] - previous[0], poses[k + 1] - previous[1], poses[k + 2] - previous[2]) : 0;
      const steps = distance > reach ? Math.ceil(distance / reach) : 1;
      // The points between, then the point itself.
      for (let s = previous ? 1 : steps; s <= steps; s += 1) {
        const t = s / steps;
        rows.push(previous ? previous[0] + (poses[k] - previous[0]) * t : poses[k], previous ? previous[1] + (poses[k + 1] - previous[1]) * t : poses[k + 1], previous ? previous[2] + (poses[k + 2] - previous[2]) * t : poses[k + 2], poses[k + 3], poses[k + 4], poses[k + 5]);
      }
      previous = [poses[k], poses[k + 1], poses[k + 2]];
    }
    const all = this.toModel(Float32Array.from(rows));
    for (let start = 0; start < all.length; start += 2000 * 6) {
      await this.engine.solidCarve(tool, all.subarray(start, start + 2000 * 6));
    }
  }

  // rows: 6 floats each, a point then a unit direction, in work coordinates.
  // Resolves, per row, how far material runs from the point along the
  // direction before the first empty cell.
  async solidRay(rows) {
    if (!this.solid) throw new Error("The stock cells are not initialised.");
    return this.engine.solidRay(this.toModel(rows));
  }

  // rows: 4 floats each, in work coordinates, in as many calls as the engine
  // takes at a time; the zero is added to the heights, or to the second pair
  // as well when they are x and y.
  async solidColumns(ask, rows, pairs = false) {
    if (!this.solid) throw new Error("The stock cells are not initialised.");
    const [ox, oy, oz] = this.origin;
    const moved = rows.slice();
    for (let k = 0; k < moved.length; k += 4) {
      moved[k] += ox;
      moved[k + 1] += oy;
      moved[k + 2] += pairs ? ox : oz;
      moved[k + 3] += pairs ? oy : oz;
    }
    const out = new Float32Array(rows.length / 4);
    const step = MAX_ROWS * 4;
    for (let start = 0; start < moved.length; start += step) {
      out.set(await ask(moved.subarray(start, Math.min(moved.length, start + step))), start / 4);
    }
    return out;
  }

  // rows: 4 floats each, (x, y, zFrom, zTo). Per row, the height of the
  // highest material cell of that column between the two, NaN with none.
  async solidRange(rows) {
    return this.solidColumns((part) => this.engine.solidRange(part), rows);
  }

  // rows: 4 floats each, (xmin, ymin, xmax, ymax). Per row, the height of the
  // highest material cell over the columns of that rectangle, NaN with none.
  async solidHigh(rows) {
    return this.solidColumns((part) => this.engine.solidHigh(part), rows, true);
  }

  // The cells as they stand, to keep with the operation.
  async solidGet() {
    if (!this.solid) return null;
    const saved = await this.engine.solidGet();
    return saved.cells;
  }

  async solidSet(cells) {
    if (!this.solid) throw new Error("The stock cells are not initialised.");
    if (cells.length !== this.solidCells) throw new Error("The stock cells have a different size.");
    const [ox, oy, oz] = this.origin;
    await this.engine.solidSet({ nx: this.solid.nx, ny: this.solid.ny, nz: this.solid.nz, x0: this.solid.x0 + ox, y0: this.solid.y0 + oy, z0: this.solid.z0 + oz, h: this.solid.h, cells });
  }

  // The cells filled as a height map has it (`top` in work coordinates):
  // in each column material up to its top, and none above. What the map
  // cannot say, a face under an overhang, stands as solid.
  async solidFromTop(top) {
    const s = this.stock;
    const o = this.solid;
    if (!s || !o) throw new Error("The stock cells are not initialised.");
    const cells = new Uint8Array(o.nx * o.ny * o.nz);
    for (let k = 0; k < o.nz; k += 1) {
      const z = o.z0 + (k + 0.5) * o.h;
      for (let j = 0; j < o.ny; j += 1) {
        const y = o.y0 + (j + 0.5) * o.h;
        const row = (k * o.ny + j) * o.nx;
        for (let i = 0; i < o.nx; i += 1) {
          const x = o.x0 + (i + 0.5) * o.h;
          const height = top[Math.round((y - s.y0) / s.dy) * s.nx + Math.round((x - s.x0) / s.dx)];
          if (Number.isFinite(height) && z < height) cells[row + i] = 1;
        }
      }
    }
    await this.solidSet(cells);
  }

  // Top of the part over the stock area, on the stock's own lattice: NaN
  // where the column holds no part. With the stock map it tells what is
  // stock left to come off and what is the part itself.
  async surfaceMap() {
    const s = this.stock;
    if (!s) return null;
    const key = `${this.origin.join(",")}|${s.nx}|${s.ny}`;
    if (this.surface && this.surfaceKey === key) return this.surface;
    const grid = await this.heightField({ x0: s.x0, y0: s.y0, zTop: s.topZ, dx: s.dx, dy: s.dy, nx: s.nx, ny: s.ny });
    this.surface = grid.z;
    this.surfaceKey = key;
    return grid.z;
  }

  // The part's top surface at a work coordinate point, NaN where there is none.
  modelHeightAt(x, y) {
    const s = this.stock;
    if (!s || !this.surface) return NaN;
    const i = Math.round((x - s.x0) / s.dx);
    const j = Math.round((y - s.y0) / s.dy);
    if (i < 0 || j < 0 || i >= s.nx || j >= s.ny) return NaN;
    return this.surface[j * s.nx + i];
  }

  // Height of the remaining stock at a work coordinate point, Infinity
  // outside the stock.
  stockHeightAt(x, y) {
    const s = this.stock;
    if (!s || !this.stockTop) throw new Error("The stock map is not initialised.");
    const i = Math.round((x - s.x0) / s.dx);
    const j = Math.round((y - s.y0) / s.dy);
    if (i < 0 || j < 0 || i >= s.nx || j >= s.ny) return Infinity;
    return this.stockTop[j * s.nx + i];
  }

  // Material left above the model at (x, y) whose surface is at `surface`.
  stockRemaining(x, y, surface) {
    const top = this.stockHeightAt(x, y);
    if (!Number.isFinite(top) || !Number.isFinite(surface)) return 0;
    return top - surface;
  }

  async stockSet(top) {
    const copy = Float32Array.from(top);
    const oz = this.origin[2];
    if (oz !== 0) for (let k = 0; k < copy.length; k += 1) if (Number.isFinite(copy[k])) copy[k] += oz;
    await this.engine.stockSet(copy);
    this.stockTop = Float32Array.from(top);
  }

  async stockGet() {
    return this.stockTop ? Float32Array.from(this.stockTop) : null;
  }

  async close() {
    await this.engine.close();
  }
}
