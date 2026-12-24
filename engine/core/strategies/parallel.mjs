// Parallel finishing: straight passes across the model at a fixed
// stepover, at any angle in the XY plane, with the tool either vertical
// (3-axis) or steered along the surface (5-axis).

import { surfaceField, sampleField } from "../field.mjs";
import { passDirection, oneWayForward, heldAxis } from "./direction.mjs";

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

function optional(value, name) {
  if (value === undefined || value === "") return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be zero or a positive number.`);
  return number;
}

export const PARALLEL_DEFAULTS = {
  strategy: "parallel",
  stepover: 0.3,
  pointSpacing: 0.5,
  angle: 0,
  direction: "zigzag",
  extension: "",
  skipSteeperThan: 0,
  restMaterial: 0,
};

// One pass per run of surface along each row. Rows run `angle` degrees
// from +X and are `stepover` apart; points on a row are `spacing` apart.
export async function parallel({ backend, tool, setup, params, onProgress = () => {} }) {
  const stepover = positive(params.stepover, "Stepover");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const angle = Number(params.angle) || 0;
  const direction = passDirection(params);
  const skipSteeperThan = optional(params.skipSteeperThan, "Skip surfaces steeper than");
  const skipShallowerThan = optional(params.skipShallowerThan, "Skip surfaces shallower than");
  const restMaterial = optional(params.restMaterial, "Machine only where stock remains");
  const normalSmoothing = params.normalSmoothing === undefined || params.normalSmoothing === "" ? Math.max(0.2, tool.radius) : optional(params.normalSmoothing, "Normal smoothing");
  const extension = params.extension === undefined || params.extension === null || params.extension === "" ? tool.radius : optional(params.extension, "Pass extension");
  const bounds = backend.bounds;
  const zTop = Math.max(bounds.max[2], setup.stock.max[2]) + 1;

  // The surface as a lattice, its normals averaged over the tool radius.
  onProgress(0, "Measuring the surface");
  const field = await surfaceField(backend, { spacing: Math.min(0.5, Math.max(0.1, Math.min(spacing, stepover) / 2)), zTop, smoothing: normalSmoothing, bounds });

  const rad = (angle * Math.PI) / 180;
  const along = [Math.cos(rad), Math.sin(rad)];
  const across = [-Math.sin(rad), Math.cos(rad)];
  const point = (u, v) => [u * along[0] + v * across[0], u * along[1] + v * across[1]];
  const corners = [[bounds.min[0], bounds.min[1]], [bounds.min[0], bounds.max[1]], [bounds.max[0], bounds.min[1]], [bounds.max[0], bounds.max[1]]];
  const us = corners.map(([x, y]) => x * along[0] + y * along[1]);
  const vs = corners.map(([x, y]) => x * across[0] + y * across[1]);
  const u0 = Math.min(...us) - extension;
  const u1 = Math.max(...us) + extension;
  const v0 = Math.min(...vs);
  const v1 = Math.max(...vs);
  const rows = Math.max(1, Math.floor((v1 - v0) / stepover) + 1);
  const rowStep = rows > 1 ? (v1 - v0) / (rows - 1) : 0;
  const count = Math.max(2, Math.floor((u1 - u0) / spacing) + 1);
  const colStep = (u1 - u0) / (count - 1);
  const stockTop = setup.stock.max[2];

  // Cut runs along each row.
  const passes = [];
  let skippedSteep = 0;
  let skippedRest = 0;
  for (let row = 0; row < rows; row += 1) {
    const v = v0 + row * rowStep;
    // The rows are cut in order, so the stock not yet cut lies on the far
    // side of each one, towards +across: which way keeps it on the tool's
    // right is judged over the first of the surface the row meets.
    let oneWay = null;
    if (direction !== "zigzag") {
      for (let step = 0; step < count && oneWay === null; step += 1) {
        const [x, y] = point(u0 + step * colStep, v);
        const sample = sampleField(field, x, y);
        if (sample.hit) oneWay = oneWayForward(direction, [along[0], along[1], 0], heldAxis(params.axis, sample.n), [across[0], across[1], 0], params.spindleDirection) ?? true;
      }
    }
    const forward = oneWay === null ? row % 2 === 0 : oneWay;
    const sign = forward ? 1 : -1;
    const feed = [sign * along[0], sign * along[1], 0];
    let run = [];
    let lastHit = null;
    let lastZ = stockTop;
    const flush = () => {
      if (run.length > 1) passes.push(run);
      run = [];
    };
    for (let step = 0; step < count; step += 1) {
      const col = forward ? step : count - 1 - step;
      const u = u0 + col * colStep;
      const [x, y] = point(u, v);
      const sample = sampleField(field, x, y);
      if (!sample.hit) {
        // Past the end of the model the tool may still reach its edge, so
        // the run carries on into the air for the pass extension.
        const sinceHit = lastHit === null ? Infinity : Math.abs(col - lastHit) * colStep;
        if (sinceHit <= extension) {
          run.push({ x, y, surface: Number.isFinite(sample.z) ? sample.z : lastZ, n: null, feed });
        } else if (run.length) {
          flush();
        }
        continue;
      }
      lastHit = col;
      lastZ = sample.z;
      // Steepness is how far the surface leans from horizontal.
      if (sample.n) {
        const steep = (Math.acos(Math.min(1, Math.max(-1, sample.n[2]))) * 180) / Math.PI;
        if ((skipSteeperThan > 0 && steep > skipSteeperThan) || (skipShallowerThan > 0 && steep < skipShallowerThan)) {
          skippedSteep += 1;
          flush();
          continue;
        }
      }
      if (restMaterial > 0 && backend.stockTop && backend.stockRemaining(x, y, sample.z) <= restMaterial) {
        skippedRest += 1;
        flush();
        continue;
      }
      run.push({ x, y, surface: sample.z, n: sample.n, feed });
    }
    flush();
  }
  if (!passes.length) {
    throw new Error("No toolpath: the surface has nothing to cut with these settings.");
  }
  return { passes, info: { Passes: rows, "Skipped, steeper than asked": skippedSteep, "Skipped, no stock left": skippedRest, Stepover: Number((rowStep || stepover).toFixed(4)), "Point spacing": Number(colStep.toFixed(4)) } };
}
