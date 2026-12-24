// Roughing and facing: stock comes off one layer at a time with raster
// passes. The stock map says where there is still material above the
// layer; resting the tool (grown by the stock to leave) says where the
// model is in the way, so those places are left for a smaller tool.
//
// Roughing then turns the part to the positions that reach the most of what
// the layers from above left, and cuts layers square to the tool from each
// (indexing.mjs); facing does not.

import { AxisController, normalizeAxisOptions } from "../toolaxis.mjs";
import { grownTool, toolShape } from "../tool.mjs";
import { indexRoughing } from "./indexing.mjs";
import { passDirection, oneWayForward, heldAxis } from "./direction.mjs";

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

function nonNegative(value, name) {
  if (value === undefined || value === "") return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be zero or a positive number.`);
  return number;
}

export const ROUGHING_DEFAULTS = {
  strategy: "roughing",
  stepdown: 1,
  stepover: 3,
  pointSpacing: 1,
  angle: 0,
  direction: "zigzag",
  stockLeave: 0.3,
  axialLeave: 0.15,
  rampLength: 6,
  rampFeed: 50,
  fromStockTop: true,
  indexing: "auto",
  indexLimit: 6,
  indexLeast: "",
};

// The stock map widened by the tool radius: the highest stock anywhere
// under the tool when its centre is at a point.
export function widenedStock(backend, radius) {
  const s = backend.stock;
  const { nx, ny } = s;
  const reach = Math.ceil(radius / Math.min(s.dx, s.dy));
  const source = backend.stockTop;
  const temp = new Float32Array(nx * ny);
  const out = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      let best = -Infinity;
      for (let k = Math.max(0, i - reach); k <= Math.min(nx - 1, i + reach); k += 1) best = Math.max(best, source[j * nx + k]);
      temp[j * nx + i] = best;
    }
  }
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      let best = -Infinity;
      for (let k = Math.max(0, j - reach); k <= Math.min(ny - 1, j + reach); k += 1) best = Math.max(best, temp[k * nx + i]);
      out[j * nx + i] = best;
    }
  }
  return (x, y) => {
    const i = Math.round((x - s.x0) / s.dx);
    const j = Math.round((y - s.y0) / s.dy);
    if (i < 0 || j < 0 || i >= nx || j >= ny) return -Infinity;
    return out[j * nx + i];
  };
}

export async function roughing({ backend, tool, setup, params, machine = null, onProgress = () => {} }) {
  if (!backend.stock) throw new Error("Roughing needs the stock map, which could not be built.");
  const facing = params.strategy === "facing";
  const stepdown = positive(params.stepdown, "Stepdown");
  const stepover = positive(params.stepover, "Stepover");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const stockLeave = nonNegative(params.stockLeave, "Stock to leave");
  const axialLeave = nonNegative(params.axialLeave, "Axial stock to leave");
  const rampLength = nonNegative(params.rampLength, "Ramp length");
  const rampFeed = Math.min(100, positive(params.rampFeed === undefined ? 50 : params.rampFeed, "Ramp feed")) / 100;
  const angle = Number(params.angle) || 0;
  const bounds = backend.bounds;
  const stock = setup.stock;
  const reach = Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]) + 2;
  const vertical = !params.axis || !params.axis.mode || params.axis.mode === "vertical";
  // Where the grown tool cannot go, the model is. Grown over its whole
  // length, the holder as well: what it leaves beside the model is then
  // outside the holder too, and the holder does not catch on it later.
  const grown = toolShape(grownTool({ ...tool, shankDiameter: tool.shankDiameter + 2 * stockLeave, holderDiameter: tool.holderDiameter + 2 * stockLeave }, stockLeave));
  const material = widenedStock(backend, tool.radius);
  const modelTop = bounds.max[2];
  const top = facing || params.fromStockTop !== false ? Math.max(stock.max[2], modelTop) : modelTop;
  // The last layer's floor is the model's lowest point, and the floor of a
  // layer already stands the axial stock to leave above it.
  const bottom = facing ? modelTop + axialLeave : bounds.min[2];
  if (top < bottom - 1e-6) throw new Error(facing ? "The stock top is already at or below the model top; there is nothing to face." : "The stock is lower than the model.");
  const levels = [];
  for (let z = top; z > bottom + 1e-6; z -= stepdown) levels.push(z);
  levels.push(bottom);
  // A last sliver of a layer is folded into the one before it.
  if (levels.length > 1 && levels[levels.length - 2] - bottom < 0.35 * stepdown) levels.splice(levels.length - 2, 1);

  const rad = (angle * Math.PI) / 180;
  const along = [Math.cos(rad), Math.sin(rad)];
  const across = [-Math.sin(rad), Math.cos(rad)];
  const corners = [[stock.min[0], stock.min[1]], [stock.min[0], stock.max[1]], [stock.max[0], stock.min[1]], [stock.max[0], stock.max[1]]];
  const us = corners.map(([x, y]) => x * along[0] + y * along[1]);
  const vs = corners.map(([x, y]) => x * across[0] + y * across[1]);
  const u0 = Math.min(...us);
  const u1 = Math.max(...us);
  const v0 = Math.min(...vs);
  const v1 = Math.max(...vs);
  const rows = Math.max(1, Math.floor((v1 - v0) / stepover) + 1);
  const rowStep = rows > 1 ? (v1 - v0) / (rows - 1) : 0;
  const count = Math.max(2, Math.floor((u1 - u0) / spacing) + 1);
  const colStep = (u1 - u0) / (count - 1);

  // A pass that starts in material gets a ramp in front of it: the tool
  // comes down from one layer above over the first stretch of the pass,
  // from the far end of the ramp in. Its points are held to the same test
  // as the pass (keptRamps): where the grown tool would touch the model,
  // the ramp is cut short, and the way in from there is left to the linking.
  const rampOf = (points, floor, level) => {
    const first = points[0];
    if (!(rampLength > 0) || stepdown <= 0 || backend.stockRemaining(first.x, first.y, level) <= 0.02) return [];
    const sign = first.feed[0] * along[0] + first.feed[1] * along[1] > 0 ? 1 : -1;
    const steps = Math.max(1, Math.min(Math.round(rampLength / spacing), points.length - 1));
    const entry = [];
    for (let k = steps; k >= 1; k -= 1) {
      const behind = (k - 1) * colStep;
      entry.push({
        x: first.x - sign * along[0] * behind,
        y: first.y - sign * along[1] * behind,
        surface: floor,
        minZ: floor + (stepdown * (k - 1)) / steps,
        n: [0, 0, 1],
        feed: [sign * along[0], sign * along[1], 0],
        feedScale: rampFeed,
      });
    }
    return entry;
  };
  // Whether the whole tool, holder included and grown by the stock to
  // leave, stands clear of the model where a pass would put it: resting
  // the cutter alone would let the holder catch on a taller feature, and
  // the tool would then be lifted off its layer. Asked all at once.
  const mayStand = async (points, height) => {
    if (!vertical || !points.length) return points.map(() => true);
    const poses = new Float32Array(points.length * 6);
    points.forEach((point, k) => poses.set([point.x, point.y, typeof height === "function" ? height(point) : height, 0, 0, 1], k * 6));
    return backend.free(grown, poses);
  };
  // Of each ramp, the stretch from its first point where the tool may
  // stand at its height on in.
  const keptRamps = async (entries) => {
    const flat = entries.flat();
    const may = await mayStand(flat, (point) => point.minZ);
    let at = 0;
    return entries.map((entry) => {
      let first = 0;
      while (first < entry.length && may[at + first] !== 1) first += 1;
      at += entry.length;
      return entry.slice(first);
    });
  };

  // The rows of a layer are cut in order, so the stock not yet cut lies
  // towards +across of each one: a one-way layer runs whichever way keeps
  // it on the side the direction asked for.
  const oneWay = oneWayForward(passDirection(params), [along[0], along[1], 0], heldAxis(params.axis, [0, 0, 1]), [across[0], across[1], 0], params.spindleDirection);
  const passes = [];
  let leftBehind = 0;
  for (let index = 0; index < levels.length; index += 1) {
    const level = levels[index];
    const floor = level + axialLeave;
    onProgress(index / levels.length, `Layer ${index + 1} of ${levels.length}`);
    const candidates = [];
    for (let row = 0; row < rows; row += 1) {
      const v = v0 + row * rowStep;
      const forward = oneWay === null ? row % 2 === 0 : oneWay;
      for (let step = 0; step < count; step += 1) {
        const col = forward ? step : count - 1 - step;
        const x = u0 + col * colStep;
        // Material above the layer somewhere under the tool.
        if (material(x * along[0] + v * across[0], x * along[1] + v * across[1]) <= level + 1e-3) continue;
        candidates.push({ row, forward, x: x * along[0] + v * across[0], y: x * along[1] + v * across[1] });
      }
    }
    // Where the grown tool cannot stand at the floor, the model is in the
    // way (1: it may).
    const stands = await mayStand(candidates, floor);
    const allowed = candidates.map((c, k) => stands[k] === 1);
    leftBehind += allowed.filter((ok) => !ok).length;
    const runs = [];
    let run = [];
    let runRow = -1;
    let runForward = true;
    const flush = () => {
      if (run.length > 1) runs.push(run);
      run = [];
    };
    candidates.forEach((c, k) => {
      if (c.row !== runRow || c.forward !== runForward) {
        flush();
        runRow = c.row;
        runForward = c.forward;
      }
      if (!allowed[k]) {
        flush();
        return;
      }
      const sign = c.forward ? 1 : -1;
      run.push({ x: c.x, y: c.y, surface: floor, minZ: floor, n: [0, 0, 1], feed: [sign * along[0], sign * along[1], 0] });
    });
    flush();
    const entries = await keptRamps(runs.map((own) => rampOf(own, floor, level)));
    runs.forEach((own, at) => passes.push([...entries[at], ...own]));
  }
  if (!passes.length && (facing || params.indexing === "none")) throw new Error(facing ? "No toolpath: nothing to face with these settings." : "No toolpath: the stock has nothing left for this tool to remove.");
  // What the layers from above leave, cut from the positions that reach it.
  let indexed = { passes: [], info: {}, warnings: [] };
  if (!facing && params.indexing !== "none") {
    indexed = await indexRoughing({ backend, tool, machine, setup, params, passes, controller: vertical || !machine ? null : new AxisController(machine, normalizeAxisOptions(params.axis, machine)), onProgress });
  }
  if (!passes.length && !indexed.passes.length) throw new Error("No toolpath: the stock has nothing left for this tool to remove, from above or from any position the table can be turned to.");
  return { passes: [...passes, ...indexed.passes], info: { Layers: levels.length, "Points the layers left": leftBehind, ...indexed.info }, warnings: indexed.warnings };
}
