// Drilling: holes from a list, as canned cycles. The top of each hole is
// read from the model unless given; the bottom is the top less the depth.

import { Toolpath, MOVE, summarize } from "../path.mjs";
import { normalizeMachine } from "../machine.mjs";

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

export const DRILLING_DEFAULTS = {
  strategy: "drilling",
  holes: [],
  cycle: "peck",
  depth: 5,
  peck: 1,
  dwell: 0,
  clearance: 2,
  rapidHeight: 1,
  pitch: 1,
};

export const DRILL_CYCLES = [
  ["drill", "Drill (G81)"],
  ["peck", "Peck drill (G83)"],
  ["chip-break", "Chip break drill (G73)"],
  ["ream", "Ream (G85)"],
  ["tap", "Rigid tap (G84)"],
];

const G_CODE = { drill: "G81", peck: "G83", "chip-break": "G73", ream: "G85", tap: "G84" };

export async function drilling({ backend, tool, setup, params, machine: machineInput, onProgress = () => {} }) {
  const machine = normalizeMachine(machineInput);
  const holes = Array.isArray(params.holes) ? params.holes : [];
  if (!holes.length) throw new Error("Drilling needs at least one hole: give its X and Y.");
  const cycle = DRILL_CYCLES.some(([id]) => id === params.cycle) ? params.cycle : "peck";
  const depth = positive(params.depth, "Hole depth");
  const peck = positive(params.peck, "Peck depth");
  const clearance = positive(params.clearance, "Clearance above the hole");
  const rapidHeight = positive(params.rapidHeight, "Rapid height above the hole");
  const dwell = Math.max(0, Number(params.dwell) || 0);
  const feed = positive(params.feed, "Feed");
  // A tap feeds one thread per revolution.
  const pitch = Math.max(1e-6, Number(params.pitch) || 1);
  const cycleFeed = cycle === "tap" ? pitch * Math.max(1, Number(params.spindle) || 0) : feed;
  const zero = {};
  for (const rotary of machine.chain) zero[rotary.letter] = 0;
  const toolpath = new Toolpath({ name: params.name || "Drilling", strategy: "drilling", toolId: tool.id });
  onProgress(0.1, "Locating the holes");
  const given = (value) => (value === undefined || value === null || value === "" ? null : Number.isFinite(Number(value)) ? Number(value) : null);
  const tops = await Promise.all(holes.map(async (hole) => {
    const x = Number(hole.x);
    const y = Number(hole.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Every hole needs numeric X and Y.");
    // A hole may give its own top and bottom, or its depth; otherwise the top
    // is the surface there and the bottom the operation's depth below it.
    let top = given(hole.top);
    if (top === null) {
      const field = await backend.heightField({ x0: x, y0: y, zTop: Math.max(backend.bounds.max[2], setup.stock.max[2]) + 1, dx: 0, dy: 0, nx: 1, ny: 1 });
      top = Number.isFinite(field.z[0]) ? field.z[0] : setup.stock.max[2];
    }
    const bottom = given(hole.bottom) ?? top - (given(hole.depth) ?? depth);
    return { x, y, top, bottom };
  }));
  // Nearest first from the first hole.
  const order = [0];
  const left = tops.map((hole, index) => index).filter((index) => index !== 0);
  while (left.length) {
    const last = tops[order[order.length - 1]];
    let best = 0;
    left.forEach((index, at) => {
      const candidate = tops[index];
      if (Math.hypot(candidate.x - last.x, candidate.y - last.y) < Math.hypot(tops[left[best]].x - last.x, tops[left[best]].y - last.y)) best = at;
    });
    order.push(left.splice(best, 1)[0]);
  }
  order.forEach((index, at) => {
    const hole = tops[index];
    const rapid = hole.top + rapidHeight;
    const point = (z, move, extra = {}) => toolpath.add({ x: hole.x, y: hole.y, z, i: 0, j: 0, k: 1, angles: { ...zero }, feed, move, ...extra });
    point(hole.top + clearance, MOVE.RAPID);
    point(rapid, MOVE.RAPID);
    point(hole.bottom, MOVE.CUT, {
      cycle: { code: G_CODE[cycle], z: hole.bottom, r: rapid, q: cycle === "peck" || cycle === "chip-break" ? peck : null, p: dwell > 0 ? dwell : null, feed: cycleFeed },
    });
    point(rapid, MOVE.RAPID);
    onProgress((at + 1) / order.length, `Hole ${at + 1} of ${order.length}`);
  });
  const stats = summarize(toolpath, { machine });
  stats.holes = tops.length;
  return { toolpath, stats, info: { holes: tops.length } };
}
