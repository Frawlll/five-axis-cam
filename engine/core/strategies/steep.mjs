// Steep and shallow: gentle slopes are cut by passes along one direction
// and steep ones by passes across it, each region left to the pattern that
// suits it. Both parts are parallel finishing with a steepness filter.

import { parallel } from "./parallel.mjs";

export const STEEP_DEFAULTS = {
  strategy: "steep",
  crossoverAngle: 35,
  stepover: 0.3,
  pointSpacing: 0.5,
  angle: 0,
  direction: "zigzag",
  restMaterial: 0,
};

export async function steep(context) {
  const { params, onProgress = () => {} } = context;
  const crossover = Number(params.crossoverAngle) > 0 ? Number(params.crossoverAngle) : 35;
  const angle = Number(params.angle) || 0;
  const shallow = await parallel({
    ...context,
    params: { ...params, skipSteeperThan: crossover, skipShallowerThan: 0 },
    onProgress: (fraction, label) => onProgress(fraction * 0.5, `Shallow areas: ${label}`),
  });
  const steepPart = await parallel({
    ...context,
    params: { ...params, angle: angle + 90, skipSteeperThan: 0, skipShallowerThan: crossover },
    onProgress: (fraction, label) => onProgress(0.5 + fraction * 0.5, `Steep areas: ${label}`),
  });
  if (!shallow.passes.length && !steepPart.passes.length) throw new Error("No toolpath: the surface has nothing to cut with these settings.");
  return {
    passes: [...shallow.passes, ...steepPart.passes],
    info: { shallowPasses: shallow.passes.length, steepPasses: steepPart.passes.length, crossover },
  };
}
