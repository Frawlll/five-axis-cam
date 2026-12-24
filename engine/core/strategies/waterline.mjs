// Waterline finishing: the contour of the surface at a series of heights,
// from the top down. The tool tip follows the contour at each level, which
// is what finishes steep walls evenly. With the tool axis steered along
// the wall, the wall normal is found by resting the tool against it.

import { surfaceField, sampleField } from "../field.mjs";
import { contourLoops, resample, smooth, length } from "../contour.mjs";
import { toolShape } from "../tool.mjs";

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

export const WATERLINE_DEFAULTS = {
  strategy: "waterline",
  stepdown: 0.5,
  pointSpacing: 0.3,
  onlySteeperThan: 0,
  contourSmoothing: 2,
  fromStockTop: false,
  climb: true,
};

export async function waterline({ backend, tool, setup, params, onProgress = () => {} }) {
  const stepdown = positive(params.stepdown, "Stepdown");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const onlySteeperThan = optional(params.onlySteeperThan, "Only surfaces steeper than");
  const smoothing = optional(params.contourSmoothing, "Contour smoothing");
  const normalSmoothing = params.normalSmoothing === undefined || params.normalSmoothing === "" ? Math.min(3, Math.max(0.5, 2 * tool.radius)) : optional(params.normalSmoothing, "Normal smoothing");
  const climb = params.climb !== false;
  const needsNormal = params.axis && params.axis.mode !== "vertical" && params.axis.mode !== "fixed" && params.axis.mode !== "from-point" && params.axis.mode !== "to-point" && params.axis.mode !== "from-line" && params.axis.mode !== "to-line";
  const bounds = backend.bounds;
  const zTop = Math.max(bounds.max[2], setup.stock.max[2]) + 1;
  onProgress(0, "Measuring the surface");
  const field = await surfaceField(backend, { spacing: Math.min(0.35, Math.max(0.1, Math.min(spacing, stepdown) / 2)), zTop, smoothing: normalSmoothing, bounds });
  const reach = Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]) + 2;
  const top = params.fromStockTop ? Math.max(setup.stock.max[2], bounds.max[2]) : bounds.max[2];
  const levels = [];
  for (let z = top; z > bounds.min[2] + 1e-6; z -= stepdown) levels.push(z);
  levels.push(bounds.min[2]);

  const slopeAt = (x, y) => {
    // Steepness of the surface from the lattice slopes, in degrees.
    const fx = (x - field.x0) / field.dx;
    const fy = (y - field.y0) / field.dy;
    const i = Math.round(fx);
    const j = Math.round(fy);
    const at = (a, b) => (a < 0 || b < 0 || a >= field.nx || b >= field.ny ? NaN : field.z[b * field.nx + a]);
    const hx = (at(i + 1, j) - at(i - 1, j)) / (2 * field.dx);
    const hy = (at(i, j + 1) - at(i, j - 1)) / (2 * field.dy);
    if (!Number.isFinite(hx) || !Number.isFinite(hy)) return 0;
    return (Math.atan(Math.hypot(hx, hy)) * 180) / Math.PI;
  };

  const passes = [];
  const pending = []; // drives still needing a wall normal
  levels.forEach((level, index) => {
    onProgress((0.1 + (0.8 * index)) / levels.length, "Tracing contours");
    const loops = contourLoops(field.z, field.nx, field.ny, field.x0, field.y0, field.dx, field.dy, level);
    loops.sort((a, b) => length(b.points, b.closed) - length(a.points, a.closed));
    for (const loop of loops) {
      let points = resample(loop.points, spacing, loop.closed);
      if (!(points.length >= 2)) continue;
      points = smooth(points, smoothing, loop.closed);
      // Which way is out of the material: the side where the surface
      // drops below the level.
      const outward = (k) => {
        const a = points[Math.max(0, k - 1)];
        const b = points[Math.min(points.length - 1, k + 1)];
        const tx = b[0] - a[0];
        const ty = b[1] - a[1];
        const norm = Math.hypot(tx, ty) || 1;
        const right = [ty / norm, -tx / norm];
        const probe = sampleField(field, points[k][0] + right[0] * 2 * field.dx, points[k][1] + right[1] * 2 * field.dx);
        return Number.isFinite(probe.z) && probe.z > level ? [-right[0], -right[1]] : right;
      };
      if (loop.closed) {
        // Which side of the way is open. Climb milling keeps the uncut
        // material on the tool's right with a clockwise spindle, on its left
        // with a counter-clockwise one: so the open side is the other one.
        const open = outward(0);
        const onRight = open[0] * (points[1][1] - points[0][1]) - open[1] * (points[1][0] - points[0][0]) > 0;
        const openRight = climb === (params.spindleDirection === "ccw");
        if (onRight !== openRight) points.reverse();
      }
      let run = [];
      const flush = () => {
        if (run.length > 1) passes.push(run);
        run = [];
      };
      points.forEach((point, k) => {
        const steep = onlySteeperThan > 0 ? slopeAt(point[0], point[1]) : 90;
        if (steep < onlySteeperThan) {
          flush();
          return;
        }
        const drive = { x: point[0], y: point[1], surface: level, n: null, feed: [0, 1, 0] };
        const before = points[Math.max(0, k - 1)];
        const after = points[Math.min(points.length - 1, k + 1)];
        const norm = Math.hypot(after[0] - before[0], after[1] - before[1]) || 1;
        drive.feed = [(after[0] - before[0]) / norm, (after[1] - before[1]) / norm, 0];
        run.push(drive);
      });
      flush();
      if (needsNormal) {
        points.forEach((point, k) => {
          const out = outward(k);
          pending.push({ x: point[0], y: point[1], level, out });
        });
      }
    }
  });

  // Rest the tool against the wall from inside out to read the wall normal.
  if (needsNormal && pending.length) {
    onProgress(0.9, "Measuring the walls");
    const shape = toolShape(tool);
    const rows = new Float32Array(pending.length * 6);
    pending.forEach((item, k) => {
      rows.set([item.x - item.out[0] * reach, item.y - item.out[1] * reach, item.level, item.out[0], item.out[1], 0], k * 6);
    });
    const dropped = await backend.drop(shape, rows);
    const normals = new Map();
    pending.forEach((item, k) => {
      const key = `${item.x.toFixed(4)},${item.y.toFixed(4)},${item.level.toFixed(4)}`;
      if (Number.isFinite(dropped.z[k])) normals.set(key, [dropped.n[k * 3], dropped.n[k * 3 + 1], dropped.n[k * 3 + 2]]);
      else normals.set(key, [item.out[0], item.out[1], 0.15]);
    });
    for (const pass of passes) {
      for (const drive of pass) {
        const normal = normals.get(`${drive.x.toFixed(4)},${drive.y.toFixed(4)},${drive.surface.toFixed(4)}`);
        if (normal) drive.n = normal;
      }
    }
  }
  if (!passes.length) throw new Error("No toolpath: nothing is steep enough for a waterline with these settings.");
  return { passes, info: { Heights: levels.length } };
}
