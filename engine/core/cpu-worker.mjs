// One CPU geometry thread. The model, the stock map and the stock cells
// arrive as shared buffers, so every thread works on the same copy of the
// data.

import { parentPort } from "node:worker_threads";
import { rayGrid, drop, clear, compileTool } from "./cpu-query.mjs";
import { Stock } from "./cpu-stock.mjs";
import { Solid } from "./cpu-solid.mjs";

let model = null;
let stock = null;
let solid = null;

function fromShared(buffer, Type) {
  return buffer ? new Type(buffer) : null;
}

parentPort.on("message", (message) => {
  try {
    if (message.type === "model") {
      const b = message.buffers;
      model = {
        count: message.count,
        nodes: message.nodes,
        verts: fromShared(b.verts, Float32Array),
        norms: fromShared(b.norms, Float32Array),
        prims: fromShared(b.prims, Int32Array),
        min: fromShared(b.min, Float32Array),
        max: fromShared(b.max, Float32Array),
        meta: fromShared(b.meta, Int32Array),
        bmin: message.bmin,
        bmax: message.bmax,
        size: message.size,
      };
      parentPort.postMessage({ id: message.id, result: null });
      return;
    }
    if (message.type === "unload") {
      model = null;
      parentPort.postMessage({ id: message.id, result: null });
      return;
    }
    if (message.type === "stock") {
      stock = Stock.fromBuffer(message.buffer, message.layout);
      parentPort.postMessage({ id: message.id, result: null });
      return;
    }
    if (message.type === "carve") {
      const poses = new Float32Array(message.buffer, message.byteOffset, message.length);
      stock.carve(compileTool(message.tool), poses);
      parentPort.postMessage({ id: message.id, result: null });
      return;
    }
    if (message.type === "solid") {
      solid = message.buffer ? Solid.fromBuffer(message.buffer, message.layout) : null;
      if (solid) solid.tops = new Int32Array(message.tops);
      parentPort.postMessage({ id: message.id, result: null });
      return;
    }
    if (message.type === "solidCarve") {
      const poses = new Float32Array(message.buffer, message.byteOffset, message.length);
      solid.carve(compileTool(message.tool), poses);
      parentPort.postMessage({ id: message.id, result: null });
      return;
    }
    const rows = new Float32Array(message.buffer, message.byteOffset, message.length);
    let result;
    if (message.op === "drop") result = drop(model, compileTool(message.tool), rows);
    else if (message.op === "clear") result = clear(model, compileTool(message.tool), rows);
    else if (message.op === "rayGrid") result = rayGrid(model, message);
    else if (message.op === "solidRay") result = { depth: solid.ray(rows) };
    else if (message.op === "solidRange") result = { height: solid.range(rows) };
    else if (message.op === "solidHigh") result = { height: solid.high(rows) };
    else throw new Error(`Unknown CPU query "${message.op}".`);
    parentPort.postMessage({ id: message.id, result }, Object.values(result).map((array) => array.buffer));
  } catch (error) {
    parentPort.postMessage({ id: message.id, error: error.message });
  }
});
