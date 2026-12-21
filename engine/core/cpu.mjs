// The CPU engine: the same requests and answers as the CUDA engine in
// gpu/client.mjs, computed by a pool of threads that share one copy of the
// model and the stock map. Used when there is no supported GPU, and to
// check the GPU.

import { Worker } from "node:worker_threads";
import os from "node:os";
import { buildModel } from "./cpu-geom.mjs";
import { Stock } from "./cpu-stock.mjs";
import { Solid } from "./cpu-solid.mjs";

const MAX_ROWS_PER_CHUNK = 200000;

export function defaultThreads() {
  return Math.max(1, Math.min((os.availableParallelism() || 4) - 2, 24));
}

function sharedFrom(array) {
  const buffer = new SharedArrayBuffer(array.byteLength);
  new array.constructor(buffer).set(array);
  return buffer;
}

export class CpuEngine {
  constructor(workers) {
    this.workers = workers;
    this.threads = workers.length;
    this.pending = new Map();
    this.nextId = 1;
    this.exited = false;
    this.model = null;
    this.stock = null;
    this.solid = null;
    workers.forEach((worker, index) => {
      worker.on("message", (message) => {
        const waiter = this.pending.get(`${index}:${message.id}`);
        if (!waiter) return;
        this.pending.delete(`${index}:${message.id}`);
        if (message.error) waiter.reject(new Error(message.error));
        else waiter.resolve(message.result);
      });
      worker.on("error", (error) => {
        this.failure = error;
        for (const waiter of this.pending.values()) waiter.reject(error);
        this.pending.clear();
      });
    });
  }

  static async launch(threads = defaultThreads()) {
    const count = Math.max(1, Math.min(Math.round(threads) || 1, 64));
    const workers = [];
    for (let index = 0; index < count; index += 1) {
      workers.push(new Worker(new URL("./cpu-worker.mjs", import.meta.url)));
    }
    return new CpuEngine(workers);
  }

  ask(index, message, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = this.nextId;
      this.nextId += 1;
      this.pending.set(`${index}:${id}`, { resolve, reject });
      this.workers[index].postMessage({ ...message, id }, transfer);
    });
  }

  broadcast(make, transfer = () => []) {
    return Promise.all(this.workers.map((worker, index) => this.ask(index, make(index), transfer(index))));
  }

  async ping() {
    return {
      version: 1,
      smMajor: 0,
      smMinor: 0,
      mpCount: this.threads,
      vramTotal: os.totalmem(),
      vramFree: os.freemem(),
      name: `CPU (${this.threads} threads)`,
    };
  }

  async loadMesh(positions, normals = null) {
    const built = buildModel(positions, normals);
    const buffers = {
      verts: sharedFrom(built.verts),
      norms: sharedFrom(built.norms),
      prims: sharedFrom(built.prims),
      min: sharedFrom(built.min),
      max: sharedFrom(built.max),
      meta: sharedFrom(built.meta),
    };
    await this.broadcast(() => ({
      type: "model",
      buffers,
      count: built.count,
      nodes: built.nodes,
      bmin: built.bmin,
      bmax: built.bmax,
      size: built.size,
    }));
    this.model = built;
    return { triangles: built.count, nodes: built.nodes, bmin: built.bmin.slice(), bmax: built.bmax.slice() };
  }

  async unload() {
    await this.broadcast(() => ({ type: "unload" }));
    this.model = null;
  }

  // Splits rows (6 floats each) between the threads and collects the
  // answers with the range each one covered.
  async scatter(op, tool, rows, extra = {}) {
    if (!this.model) throw new Error(`${op}: no model loaded`);
    const count = rows.length / 6;
    const buffer = new SharedArrayBuffer(Math.max(rows.byteLength, 4));
    new Float32Array(buffer).set(rows);
    const perThread = Math.ceil(count / this.threads);
    const chunks = [];
    const jobs = [];
    for (let index = 0; index < this.threads; index += 1) {
      let start = index * perThread;
      const end = Math.min(count, start + perThread);
      while (start < end) {
        const stop = Math.min(end, start + MAX_ROWS_PER_CHUNK);
        chunks.push([start, stop]);
        jobs.push(this.ask(index, {
          type: "rows",
          op,
          tool,
          buffer,
          byteOffset: start * 24,
          length: (stop - start) * 6,
          ...extra,
        }));
        start = stop;
      }
    }
    return { results: await Promise.all(jobs), chunks, count };
  }

  async rayGrid({ x0, y0, zTop, dx, dy, nx, ny }) {
    if (!this.model) throw new Error("rayGrid: no model loaded");
    const total = nx * ny;
    const perThread = Math.ceil(total / this.threads);
    const chunks = [];
    const jobs = [];
    for (let index = 0; index < this.threads; index += 1) {
      const start = Math.min(total, index * perThread);
      const end = Math.min(total, start + perThread);
      if (start >= end) continue;
      chunks.push([start, end]);
      jobs.push(this.ask(index, { type: "rows", op: "rayGrid", x0, y0, zTop, dx, dy, nx, ny, start, end }));
    }
    return joinPoints(await Promise.all(jobs), chunks, total);
  }

  async drop(tool, drives) {
    const { results, chunks, count } = await this.scatter("drop", tool, drives);
    return joinPoints(results, chunks, count);
  }

  async clear(tool, poses) {
    const { results, chunks, count } = await this.scatter("clear", tool, poses);
    const lift = new Float32Array(count);
    const parts = new Uint32Array(count);
    const ok = new Uint8Array(count);
    results.forEach((result, index) => {
      const [start] = chunks[index];
      lift.set(result.lift, start);
      parts.set(result.parts, start);
      ok.set(result.ok, start);
    });
    return { lift, parts, ok };
  }

  // Clear as given: clear with nothing to lift by. The CPU asks it as it asks
  // clear; only the answer is trimmed.
  async free(tool, poses) {
    const { lift, ok } = await this.clear(tool, poses);
    return Uint8Array.from(ok, (value, k) => (value && lift[k] <= 1e-3 ? 1 : 0));
  }

  async stockInit({ nx, ny, x0, y0, dx, dy, topZ, cx, cy, radius, shape }) {
    if (!(nx > 0 && ny > 0)) throw new Error("The stock grid needs a positive size.");
    const buffer = new SharedArrayBuffer(nx * ny * 4);
    const layout = { nx, ny, x0, y0, dx, dy };
    this.stock = new Stock(nx, ny, x0, y0, dx, dy, topZ, shape === "cylinder" ? "cylinder" : "box", cx, cy, radius, buffer);
    await this.broadcast(() => ({ type: "stock", buffer, layout }));
  }

  async stockCarve(tool, poses) {
    if (!this.stock) throw new Error("stockCarve: no stock initialised");
    const count = poses.length / 6;
    if (!count) return;
    const buffer = new SharedArrayBuffer(poses.byteLength);
    new Float32Array(buffer).set(poses);
    const perThread = Math.ceil(count / this.threads);
    const jobs = [];
    for (let index = 0; index < this.threads; index += 1) {
      const start = Math.min(count, index * perThread);
      const end = Math.min(count, start + perThread);
      if (start >= end) continue;
      jobs.push(this.ask(index, {
        type: "carve",
        tool,
        buffer,
        byteOffset: start * 24,
        length: (end - start) * 6,
      }));
    }
    await Promise.all(jobs);
  }

  // The stock as cells, shared by every thread; with no cells, let them go.
  async solidSet({ nx = 0, ny = 0, nz = 0, x0 = 0, y0 = 0, z0 = 0, h = 1, cells = null } = {}) {
    this.solid = null;
    if (!cells) {
      await this.broadcast(() => ({ type: "solid", buffer: null }));
      return;
    }
    if (!(nx > 0 && ny > 0 && nz > 0 && h > 0) || cells.length !== nx * ny * nz) throw new Error("The stock cells need a positive size.");
    const buffer = new SharedArrayBuffer(cells.length);
    new Uint8Array(buffer).set(cells);
    const layout = { nx, ny, nz, x0, y0, z0, h };
    this.solid = Solid.fromBuffer(buffer, layout);
    // Each column's top, kept as the carving goes, shared like the cells.
    const tops = new SharedArrayBuffer(nx * ny * 4);
    new Int32Array(tops).set(Solid.topsOf(cells, nx, ny, nz));
    await this.broadcast(() => ({ type: "solid", buffer, layout, tops }));
  }

  async solidGet() {
    if (!this.solid) throw new Error("solidGet: no stock cells");
    const { nx, ny, nz, x0, y0, z0, h, cells } = this.solid;
    return { nx, ny, nz, x0, y0, z0, h, cells: Uint8Array.from(cells) };
  }

  // Splits the poses between the threads over the shared cells.
  async solidCarve(tool, poses) {
    if (!this.solid) throw new Error("solidCarve: no stock cells");
    const count = poses.length / 6;
    if (!count) return;
    const buffer = new SharedArrayBuffer(poses.byteLength);
    new Float32Array(buffer).set(poses);
    const perThread = Math.ceil(count / this.threads);
    const jobs = [];
    for (let index = 0; index < this.threads; index += 1) {
      const start = Math.min(count, index * perThread);
      const end = Math.min(count, start + perThread);
      if (start >= end) continue;
      jobs.push(this.ask(index, { type: "solidCarve", tool, buffer, byteOffset: start * 24, length: (end - start) * 6 }));
    }
    await Promise.all(jobs);
  }

  async solidRay(rows) {
    if (!this.solid) throw new Error("solidRay: no stock cells");
    const count = rows.length / 6;
    const depth = new Float32Array(count);
    if (!count) return depth;
    const buffer = new SharedArrayBuffer(Math.max(rows.byteLength, 4));
    new Float32Array(buffer).set(rows);
    const perThread = Math.ceil(count / this.threads);
    const jobs = [];
    for (let index = 0; index < this.threads; index += 1) {
      const start = Math.min(count, index * perThread);
      const end = Math.min(count, start + perThread);
      if (start >= end) continue;
      jobs.push(this.ask(index, { type: "rows", op: "solidRay", buffer, byteOffset: start * 24, length: (end - start) * 6 }).then((result) => depth.set(result.depth, start)));
    }
    await Promise.all(jobs);
    return depth;
  }

  // rows: 4 floats each, split between the threads like the rays.
  async solidColumns(op, rows) {
    if (!this.solid) throw new Error(op + ": no stock cells");
    const count = rows.length / 4;
    const height = new Float32Array(count);
    if (!count) return height;
    const buffer = new SharedArrayBuffer(Math.max(rows.byteLength, 4));
    new Float32Array(buffer).set(rows);
    const perThread = Math.ceil(count / this.threads);
    const jobs = [];
    for (let index = 0; index < this.threads; index += 1) {
      const start = Math.min(count, index * perThread);
      const end = Math.min(count, start + perThread);
      if (start >= end) continue;
      jobs.push(this.ask(index, { type: "rows", op, buffer, byteOffset: start * 16, length: (end - start) * 4 }).then((result) => height.set(result.height, start)));
    }
    await Promise.all(jobs);
    return height;
  }

  async solidRange(rows) {
    return this.solidColumns("solidRange", rows);
  }

  async solidHigh(rows) {
    return this.solidColumns("solidHigh", rows);
  }

  async stockGet() {
    if (!this.stock) throw new Error("stockGet: no stock initialised");
    return Float32Array.from(this.stock.top);
  }

  async stockSet(top) {
    if (!this.stock) throw new Error("stockSet: no stock initialised");
    if (top.length !== this.stock.top.length) throw new Error("The stock map has a different size.");
    this.stock.top.set(top);
  }

  async close() {
    this.exited = true;
    await Promise.all(this.workers.map((worker) => worker.terminate()));
  }
}

// Joins per-chunk answers holding z (1 per row), n (3 per row) and tri.
function joinPoints(results, chunks, count) {
  const z = new Float32Array(count);
  const n = new Float32Array(count * 3);
  const tri = new Int32Array(count);
  results.forEach((result, index) => {
    const [start] = chunks[index];
    z.set(result.z, start);
    n.set(result.n, start * 3);
    tri.set(result.tri, start);
  });
  return { z, n, tri };
}
