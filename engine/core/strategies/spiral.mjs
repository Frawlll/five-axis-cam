// Spiral, circular and radial finishing over the top of the model. The
// passes are read off the surface lattice, so they work at any shape; off
// the model a pass carries on into the air for the pass extension.

import { surfaceField, sampleField } from "../field.mjs";

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

export const SPIRAL_DEFAULTS = {
  strategy: "spiral",
  mode: "spiral",
  stepover: 0.3,
  pointSpacing: 0.5,
  direction: "outward",
  restMaterial: 0,
};

export async function spiral({ backend, tool, setup, params, onProgress = () => {} }) {
  const stepover = positive(params.stepover, "Stepover");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const mode = ["spiral", "circular", "radial"].includes(params.mode) ? params.mode : "spiral";
  const outward = params.direction !== "inward";
  const restMaterial = Number(params.restMaterial) > 0 ? Number(params.restMaterial) : 0;
  const normalSmoothing = params.normalSmoothing === undefined || params.normalSmoothing === "" ? Math.min(3, Math.max(0.5, 2 * tool.radius)) : Number(params.normalSmoothing);
  const extension = tool.radius;
  const bounds = backend.bounds;
  const zTop = Math.max(bounds.max[2], setup.stock.max[2]) + 1;
  onProgress(0, "Measuring the surface");
  const field = await surfaceField(backend, { spacing: Math.min(0.5, Math.max(0.1, Math.min(spacing, stepover) / 2)), zTop, smoothing: normalSmoothing, bounds });
  const center = Array.isArray(params.center) && params.center.length === 2 ? params.center.map(Number) : [(bounds.min[0] + bounds.max[0]) / 2, (bounds.min[1] + bounds.max[1]) / 2];
  // The passes fill an ellipse around the centre that holds the model.
  const a = Math.max(...[bounds.min[0], bounds.max[0]].map((x) => Math.abs(x - center[0]))) + extension;
  const b = Math.max(...[bounds.min[1], bounds.max[1]].map((y) => Math.abs(y - center[1]))) + extension;
  const mean = (a + b) / 2;
  const stockTop = setup.stock.max[2];

  const keep = (x, y, z) => !(restMaterial > 0 && backend.stockTop && backend.stockRemaining(x, y, z) <= restMaterial);
  const push = (run, x, y, feed) => {
    const sample = sampleField(field, x, y);
    if (!sample.hit) {
      if (run.length) run.push({ x, y, surface: Number.isFinite(sample.z) ? sample.z : stockTop, n: null, feed });
      return;
    }
    run.push({ x, y, surface: sample.z, n: sample.n, feed });
  };
  const passes = [];
  let skippedRest = 0;

  if (mode === "spiral" || mode === "circular") {
    // Radius as a fraction of the ellipse, per turn.
    const perTurn = stepover / mean;
    if (mode === "spiral") {
      const turns = 1 / perTurn;
      const rings = [];
      for (let ring = 0; ring <= turns; ring += 1) rings.push(ring);
      for (const ring of rings) {
        const rho0 = Math.min(1, ring * perTurn);
        const rho1 = Math.min(1, (ring + 1) * perTurn);
        const theta0 = ring * 2 * Math.PI;
        const theta1 = theta0 + 2 * Math.PI;
        const at = (theta) => {
          const rho = rho0 + (rho1 - rho0) * ((theta - theta0) / (theta1 - theta0));
          return [center[0] + a * rho * Math.cos(theta), center[1] + b * rho * Math.sin(theta)];
        };
        const steps = Math.max(8, Math.ceil((2 * Math.PI * Math.max(a, b) * Math.max(rho1, 0.05)) / spacing));
        const run = [];
        for (let step = 0; step <= steps; step += 1) {
          const theta = theta0 + ((theta1 - theta0) * step) / steps;
          const [x, y] = at(theta);
          const before = at(theta - 0.01);
          const norm = Math.hypot(x - before[0], y - before[1]) || 1;
          if (keep(x, y, sampleField(field, x, y).z)) push(run, x, y, [(x - before[0]) / norm, (y - before[1]) / norm, 0]);
          else skippedRest += 1;
        }
        if (!outward) run.reverse();
        if (run.length > 1) passes.push(run);
      }
    } else {
      const count = Math.max(1, Math.round(1 / perTurn));
      const rings = [];
      for (let ring = 1; ring <= count; ring += 1) {
        const rho = (ring / count) * (1 - perTurn) + perTurn;
        const steps = Math.max(12, Math.ceil((2 * Math.PI * Math.max(a, b) * rho) / spacing));
        const run = [];
        for (let step = 0; step <= steps; step += 1) {
          const theta = (2 * Math.PI * step) / steps;
          const x = center[0] + a * rho * Math.cos(theta);
          const y = center[1] + b * rho * Math.sin(theta);
          if (keep(x, y, sampleField(field, x, y).z)) push(run, x, y, [-Math.sin(theta), Math.cos(theta), 0]);
          else skippedRest += 1;
        }
        if (run.length > 1) rings.push(run);
      }
      if (outward) rings.reverse();
      passes.push(...rings);
    }
  } else {
    // Rays from the centre, one every `stepover` at the rim.
    const rim = Math.max(a, b);
    const rays = Math.max(8, Math.round((2 * Math.PI * rim) / stepover));
    const length = (theta) => 1 / Math.hypot(Math.cos(theta) / a, Math.sin(theta) / b);
    for (let ray = 0; ray < rays; ray += 1) {
      const theta = (2 * Math.PI * ray) / rays;
      const far = length(theta);
      const cos = Math.cos(theta);
      const sin = Math.sin(theta);
      const steps = Math.max(2, Math.ceil(far / spacing));
      const run = [];
      for (let step = 0; step <= steps; step += 1) {
        const r = (far * step) / steps;
        const x = center[0] + r * cos;
        const y = center[1] + r * sin;
        if (keep(x, y, sampleField(field, x, y).z)) push(run, x, y, [cos, sin, 0]);
        else skippedRest += 1;
      }
      if (!outward) run.reverse();
      if (run.length > 1) passes.push(run);
    }
  }
  onProgress(1, "Done");
  if (!passes.length) throw new Error("No toolpath: the surface has nothing to cut with these settings.");
  return { passes, info: { passes: passes.length, skippedRest } };
}
