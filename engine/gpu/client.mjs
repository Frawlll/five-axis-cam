// Client for the CUDA engine (bin/cam-gpu-engine.exe).
//
// The engine is a child process that keeps the model in video memory. Each
// request is one binary frame on its stdin and one frame back on stdout:
//   u32 length | u8 op | payload          u32 length | u8 status | u8 op | data
// Requests are answered in order, so they are queued rather than overlapped.

import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const ENGINE_PATH = resolve(here, "..", "..", "bin", "cam-gpu-engine.exe");
export const MAX_PRIMITIVES = 24;

export const OP = {
  PING: 1, LOAD: 2, UNLOAD: 3, RAYGRID: 4, DROP: 5, CLEAR: 6,
  STOCK_INIT: 7, STOCK_CARVE: 8, STOCK_GET: 9, STOCK_SET: 10, SHUTDOWN: 11,
  SOLID_SET: 12, SOLID_GET: 13, SOLID_CARVE: 14, SOLID_RAY: 15, SOLID_RANGE: 16, SOLID_HIGH: 17,
  FREE: 18,
};

export const PART = { TIP: 1, FLUTE: 2, HOLDER: 4 };

// A tool for the GPU: `primitives` are {kind, h0, r0, h1, r1, ring, phase, part}
// (kind 0 sphere at height h0 with radius r0, kind 1 frustum from r0 at h0 to
// r1 at h1) and `info` is [totalLength, maxRadius, cutLength, cutRadius].
export function encodeTool(tool) {
  const n = tool.primitives.length;
  if (n < 1 || n > MAX_PRIMITIVES) throw new Error(`A tool needs 1 to ${MAX_PRIMITIVES} primitives, not ${n}.`);
  const bytes = new Float32Array(1 + n * 8 + 4);
  new Int32Array(bytes.buffer, 0, 1)[0] = n;
  tool.primitives.forEach((p, k) => {
    bytes.set([p.kind, p.h0, p.r0, p.h1], 1 + k * 4);
    bytes.set([p.r1, p.ring || 0, p.phase || 0, p.part], 1 + (n + k) * 4);
  });
  bytes.set(tool.info, 1 + n * 8);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export class GpuEngine {
  constructor(child) {
    this.child = child;
    this.pending = null;
    this.queue = Promise.resolve();
    this.exited = false;
    this.stderr = "";
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString();
      if (this.stderr.length > 20000) this.stderr = this.stderr.slice(-10000);
    });
    child.stdout.on("data", (chunk) => this.receive(chunk));
    child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      if (this.pending) {
        const waiter = this.pending;
        this.pending = null;
        waiter.reject(new Error(`The GPU engine stopped unexpectedly (code ${code}). ${this.lastError()}`));
      }
    });
    child.on("error", (error) => {
      this.spawnError = error;
    });
  }

  static launch(path = ENGINE_PATH) {
    return new Promise((resolveLaunch, reject) => {
      const child = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const engine = new GpuEngine(child);
      const onError = (error) => reject(new Error(`Could not start the GPU engine: ${error.message}`));
      child.once("error", onError);
      child.once("spawn", () => {
        child.off("error", onError);
        resolveLaunch(engine);
      });
    });
  }

  lastError() {
    const lines = this.stderr.trim().split(/\r?\n/);
    return lines[lines.length - 1] || "";
  }

  receive(chunk) {
    this.buffer = this.buffer ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      if (!this.pending || !this.buffer || this.buffer.length < 6) return;
      const length = this.buffer.readUInt32LE(0);
      if (this.buffer.length < 4 + length) return;
      const status = this.buffer[4];
      const op = this.buffer[5];
      const data = this.buffer.subarray(6, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const waiter = this.pending;
      this.pending = null;
      if (status !== 0) waiter.reject(new Error(data.toString("utf8").replace(/\0+$/, "")));
      else waiter.resolve({ op, data });
    }
  }

  request(op, payload = Buffer.alloc(0)) {
    const run = () => new Promise((resolveRequest, reject) => {
      if (this.exited || this.spawnError) {
        reject(new Error("The GPU engine is not running."));
        return;
      }
      this.pending = { resolve: resolveRequest, reject };
      const head = Buffer.alloc(5);
      head.writeUInt32LE(1 + payload.length, 0);
      head[4] = op;
      this.child.stdin.write(head);
      this.child.stdin.write(payload);
    });
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async ping() {
    const { data } = await this.request(OP.PING);
    return {
      version: data.readUInt32LE(0),
      smMajor: data.readUInt32LE(4),
      smMinor: data.readUInt32LE(8),
      mpCount: data.readUInt32LE(12),
      vramTotal: Number(data.readBigUInt64LE(16)),
      vramFree: Number(data.readBigUInt64LE(24)),
      name: data.toString("utf8", 32, 96).replace(/\0+$/, ""),
    };
  }

  // positions: 9 floats per triangle; normals: optional 9 floats per triangle.
  async loadMesh(positions, normals = null) {
    const count = positions.length / 9;
    if (!Number.isInteger(count) || count < 1) throw new Error("The model has no triangles.");
    const head = Buffer.alloc(4);
    head.writeUInt32LE(count, 0);
    const parts = [head, Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength)];
    if (normals) parts.push(Buffer.from(normals.buffer, normals.byteOffset, normals.byteLength));
    const { data } = await this.request(OP.LOAD, Buffer.concat(parts));
    return {
      triangles: data.readInt32LE(0),
      nodes: data.readInt32LE(4),
      bmin: [data.readFloatLE(8), data.readFloatLE(12), data.readFloatLE(16)],
      bmax: [data.readFloatLE(20), data.readFloatLE(24), data.readFloatLE(28)],
    };
  }

  async unload() {
    await this.request(OP.UNLOAD);
  }

  // Top surface height and normal on an XY grid. z is NaN with no surface.
  async rayGrid({ x0, y0, zTop, dx, dy, nx, ny }) {
    const head = Buffer.alloc(28);
    [x0, y0, zTop, dx, dy].forEach((v, k) => head.writeFloatLE(v, k * 4));
    head.writeUInt32LE(nx, 20);
    head.writeUInt32LE(ny, 24);
    const { data } = await this.request(OP.RAYGRID, head);
    return unpackPoints(data, nx * ny);
  }

  // drives: 6 floats per drive (x, y, z of the low reference point, then the
  // tool axis). Resolves the travel up the axis to where the tool rests (NaN
  // with nothing to rest on), the surface normal and the contact triangle.
  async drop(tool, drives) {
    const { data } = await this.request(OP.DROP, withTool(tool, drives));
    return unpackPoints(data, drives.length / 6);
  }

  // poses: 6 floats per pose (tip x, y, z, then the tool axis). Resolves the
  // lift along the axis that frees the tool (Infinity when it never clears),
  // which parts crossed the model, and whether the tool is clear after it.
  async clear(tool, poses) {
    const { data } = await this.request(OP.CLEAR, withTool(tool, poses));
    const count = poses.length / 6;
    const bytes = count * 9;
    const flat = Buffer.alloc(bytes);
    data.copy(flat, 0, 0, bytes);
    return {
      lift: new Float32Array(flat.buffer, flat.byteOffset, count),
      parts: new Uint32Array(flat.buffer, flat.byteOffset + count * 4, count),
      ok: new Uint8Array(flat.buffer, flat.byteOffset + count * 8, count),
    };
  }

  // poses as for clear. Whether the tool as given is clear of the model at
  // each: the search stops at the first contact, which is what makes it
  // quick where all that is wanted is yes or no.
  async free(tool, poses) {
    const { data } = await this.request(OP.FREE, withTool(tool, poses));
    const count = poses.length / 6;
    return new Uint8Array(data.buffer, data.byteOffset + count * 8, count).slice();
  }

  async stockInit({ nx, ny, x0, y0, dx, dy, topZ, cx, cy, radius, shape }) {
    const head = Buffer.alloc(44);
    head.writeUInt32LE(nx, 0);
    head.writeUInt32LE(ny, 4);
    [x0, y0, dx, dy, topZ, cx, cy, radius].forEach((v, k) => head.writeFloatLE(v, 8 + k * 4));
    head.writeUInt32LE(shape === "cylinder" ? 1 : 0, 40);
    await this.request(OP.STOCK_INIT, head);
  }

  async stockCarve(tool, poses) {
    await this.request(OP.STOCK_CARVE, withTool(tool, poses));
  }

  async stockGet() {
    const { data } = await this.request(OP.STOCK_GET);
    return new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }

  async stockSet(top) {
    await this.request(OP.STOCK_SET, Buffer.from(top.buffer, top.byteOffset, top.byteLength));
  }

  // The head of the cells: u32 nx, ny, nz, then f64 x0, y0, z0, h (44 bytes).
  static solidHead(nx, ny, nz, x0, y0, z0, h) {
    const head = Buffer.alloc(44);
    head.writeUInt32LE(nx, 0);
    head.writeUInt32LE(ny, 4);
    head.writeUInt32LE(nz, 8);
    [x0, y0, z0, h].forEach((v, k) => head.writeDoubleLE(v, 12 + k * 8));
    return head;
  }

  // The stock as cells, filled (1) or empty (0); with no cells, let them go.
  async solidSet({ nx = 0, ny = 0, nz = 0, x0 = 0, y0 = 0, z0 = 0, h = 1, cells = null } = {}) {
    const head = GpuEngine.solidHead(nx, ny, nz, x0, y0, z0, h);
    await this.request(OP.SOLID_SET, cells ? Buffer.concat([head, Buffer.from(cells.buffer, cells.byteOffset, cells.byteLength)]) : head);
  }

  async solidGet() {
    const { data } = await this.request(OP.SOLID_GET);
    const count = data.readUInt32LE(0) * data.readUInt32LE(4) * data.readUInt32LE(8);
    const cells = new Uint8Array(count);
    Buffer.from(cells.buffer, cells.byteOffset, cells.byteLength).set(data.subarray(44, 44 + count));
    return {
      nx: data.readUInt32LE(0),
      ny: data.readUInt32LE(4),
      nz: data.readUInt32LE(8),
      x0: data.readDoubleLE(12),
      y0: data.readDoubleLE(20),
      z0: data.readDoubleLE(28),
      h: data.readDoubleLE(36),
      cells,
    };
  }

  async solidCarve(tool, poses) {
    await this.request(OP.SOLID_CARVE, withTool(tool, poses));
  }

  // rows: 6 floats each (x, y, z, then a unit direction). Resolves, per row,
  // how far material runs from the point along the direction.
  async solidRay(rows) {
    const count = rows.length / 6;
    const head = Buffer.alloc(4);
    head.writeUInt32LE(count, 0);
    const { data } = await this.request(OP.SOLID_RAY, Buffer.concat([head, Buffer.from(rows.buffer, rows.byteOffset, rows.byteLength)]));
    return new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }

  // rows: 4 floats each. SOLID_RANGE: (x, y, zFrom, zTo), the height of the
  // highest material cell of that column between the two, NaN with none.
  // SOLID_HIGH: (xmin, ymin, xmax, ymax), the highest material cell over the
  // columns of that rectangle, NaN with none.
  async solidColumns(op, rows) {
    const count = rows.length / 4;
    const head = Buffer.alloc(4);
    head.writeUInt32LE(count, 0);
    const { data } = await this.request(op, Buffer.concat([head, Buffer.from(rows.buffer, rows.byteOffset, rows.byteLength)]));
    return new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }

  async solidRange(rows) {
    return this.solidColumns(OP.SOLID_RANGE, rows);
  }

  async solidHigh(rows) {
    return this.solidColumns(OP.SOLID_HIGH, rows);
  }

  async close() {
    if (this.exited) return;
    const exit = new Promise((done) => this.child.once("exit", done));
    try {
      await this.request(OP.SHUTDOWN);
    } catch {
      // already gone
    }
    await Promise.race([exit, new Promise((done) => setTimeout(done, 2000))]);
    if (!this.exited) this.child.kill();
  }
}

function withTool(tool, rows) {
  const count = rows.length / 6;
  const head = Buffer.alloc(4);
  head.writeUInt32LE(count, 0);
  return Buffer.concat([encodeTool(tool), head, Buffer.from(rows.buffer, rows.byteOffset, rows.byteLength)]);
}

// The engine answers with three blocks: z, then one normal per item, then
// one triangle index per item.
function unpackPoints(data, count) {
  const bytes = count * 20;
  const flat = Buffer.alloc(bytes);
  data.copy(flat, 0, 0, bytes);
  const at = flat.byteOffset;
  return {
    z: new Float32Array(flat.buffer, at, count),
    n: new Float32Array(flat.buffer, at + count * 4, count * 3),
    tri: new Int32Array(flat.buffer, at + count * 16, count),
  };
}
