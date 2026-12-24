// Indexed machining (3+2): the part is finished from a list of fixed
// directions. For each direction the tool is rested on the surface along
// it over a grid, the points whose surface faces that direction are kept,
// and they are cut in straight passes in the plane perpendicular to it.
// Where directions overlap, a surface is cut from the one it faces most
// closely, so nothing is gone over twice.

import { normalize } from "../vec.mjs";
import { toolShape } from "../tool.mjs";
import { passDirection, oneWayForward } from "./direction.mjs";

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

// A height the surface is cut from or up to; null when none is given.
function limit(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be a number.`);
  return number;
}

export const INDEXED_DEFAULTS = {
  strategy: "indexed",
  directions: [[0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]],
  coneAngle: 60,
  stepover: 0.3,
  pointSpacing: 0.5,
  angle: 0,
  direction: "zigzag",
  overlap: "nearest",
  zMin: "",
  zMax: "",
};

// The direction with two axes across it that span the plane of the passes:
// one level, round the part, and one as near upright as the plane allows,
// along it. A vertical direction has no "along", and runs along Y.
function frame(direction) {
  const d = normalize(direction);
  if (!d) throw new Error("An indexed direction cannot be zero.");
  const helper = Math.abs(d[2]) < 1 - 1e-9 ? [0, 0, 1] : [1, 0, 0];
  const u = normalize([helper[1] * d[2] - helper[2] * d[1], helper[2] * d[0] - helper[0] * d[2], helper[0] * d[1] - helper[1] * d[0]]);
  const v = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
  return [d, u, v];
}

export async function indexed({ backend, tool, setup, params, onProgress = () => {} }) {
  const stepover = positive(params.stepover, "Stepover");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const cone = Math.cos(((Number(params.coneAngle) || 60) * Math.PI) / 180);
  const direction = passDirection(params);
  const angle = (Number(params.angle) || 0) * (Math.PI / 180);
  const nearest = params.overlap !== "all";
  const zFrom = limit(params.zMin, "From height");
  const zTo = limit(params.zMax, "To height");
  if (zFrom !== null && zTo !== null && zFrom > zTo) throw new Error("From height cannot be above To height.");
  const directions = Array.isArray(params.directions) && params.directions.length ? params.directions : INDEXED_DEFAULTS.directions;
  const units = directions.map((direction) => frame(direction)[0]);
  const bounds = backend.bounds;
  const shape = toolShape(tool);
  const passes = [];
  const corners = [];
  for (const x of [bounds.min[0], bounds.max[0]]) for (const y of [bounds.min[1], bounds.max[1]]) for (const z of [bounds.min[2], bounds.max[2]]) corners.push([x, y, z]);
  void setup;

  for (let index = 0; index < directions.length; index += 1) {
    const [d, u0, v0] = frame(directions[index]);
    const cu = Math.cos(angle);
    const su = Math.sin(angle);
    const u = [u0[0] * cu + v0[0] * su, u0[1] * cu + v0[1] * su, u0[2] * cu + v0[2] * su];
    const v = [v0[0] * cu - u0[0] * su, v0[1] * cu - u0[1] * su, v0[2] * cu - u0[2] * su];
    const us = corners.map((p) => p[0] * u[0] + p[1] * u[1] + p[2] * u[2]);
    const vs = corners.map((p) => p[0] * v[0] + p[1] * v[1] + p[2] * v[2]);
    const ws = corners.map((p) => p[0] * d[0] + p[1] * d[1] + p[2] * d[2]);
    const u0m = Math.min(...us) - tool.radius;
    const u1m = Math.max(...us) + tool.radius;
    const v0m = Math.min(...vs);
    const v1m = Math.max(...vs);
    const rows = Math.max(1, Math.floor((v1m - v0m) / stepover) + 1);
    const rowStep = rows > 1 ? (v1m - v0m) / (rows - 1) : 0;
    const count = Math.max(2, Math.floor((u1m - u0m) / spacing) + 1);
    const colStep = (u1m - u0m) / (count - 1);
    // The drive lines start just outside the model's extent along the
    // direction, so the first surface they meet is the near one.
    const start = Math.min(...ws) - 1;
    // The rows are cut in order, so the stock not yet cut lies towards +v of
    // each one: a one-way direction runs them whichever way keeps it on the
    // side asked for.
    const oneWay = oneWayForward(direction, u, d, v, params.spindleDirection);
    const drives = new Float32Array(rows * count * 6);
    const place = (uu, vv, w) => [uu * u[0] + vv * v[0] + w * d[0], uu * u[1] + vv * v[1] + w * d[1], uu * u[2] + vv * v[2] + w * d[2]];
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < count; col += 1) {
        const [x, y, z] = place(u0m + col * colStep, v0m + row * rowStep, start);
        drives.set([x, y, z, d[0], d[1], d[2]], (row * count + col) * 6);
      }
    }
    const dropped = await backend.drop(shape, drives);
    for (let row = 0; row < rows; row += 1) {
      const forward = oneWay === null ? row % 2 === 0 : oneWay;
      const sign = forward ? 1 : -1;
      let run = [];
      const flush = () => {
        if (run.length > 1) passes.push(run);
        run = [];
      };
      for (let step = 0; step < count; step += 1) {
        const col = forward ? step : count - 1 - step;
        const k = row * count + col;
        const nx = dropped.n[k * 3];
        const ny = dropped.n[k * 3 + 1];
        const nz = dropped.n[k * 3 + 2];
        const facing = nx * d[0] + ny * d[1] + nz * d[2];
        // Another direction the surface faces more squarely takes it.
        const taken = nearest && units.some((other, at) => at !== index && nx * other[0] + ny * other[1] + nz * other[2] > facing + 1e-9);
        if (!Number.isFinite(dropped.z[k]) || facing < cone || taken) {
          flush();
          continue;
        }
        const uu = u0m + col * colStep;
        const vv = v0m + row * rowStep;
        const [x, y, z] = place(uu, vv, start + dropped.z[k]);
        if ((zFrom !== null && z < zFrom) || (zTo !== null && z > zTo)) {
          flush();
          continue;
        }
        run.push({ x, y, surface: z, n: null, feed: [sign * u[0], sign * u[1], sign * u[2]], axis: [d[0], d[1], d[2]] });
      }
      flush();
    }
    onProgress((index + 1) / directions.length, `Direction ${index + 1} of ${directions.length}`);
  }
  if (!passes.length) throw new Error("No toolpath: no surface faces the indexed directions closely enough, between these heights. Widen the cone angle or check the heights.");
  return { passes, info: { passes: passes.length, Directions: directions.length } };
}
