// Helical boring and internal thread milling: holes from a list, cut by an
// end mill or a thread mill going round inside them, the tool upright.
//
// Written straight to the toolpath, as drilling is, for a thread cuts into
// the hole the model has. What drilling leaves to the user is checked here:
// the tool against the model all the way down, the collet against the stock
// left standing, and the chuck.

import { Toolpath, MOVE, summarize } from "../path.mjs";
import { normalizeMachine } from "../machine.mjs";
import { normalizeTool, toolShape } from "../tool.mjs";

const positive = (value, name) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
};
const given = (value) => (value === undefined || value === null || value === "" ? null : Number.isFinite(Number(value)) ? Number(value) : null);

// Faceted holes stand this far inside their true circle, at most.
const FACETS = 0.12;
// How far a chord may stray from its arc.
const CHORD = 0.005;

export const BORING_DEFAULTS = { strategy: "boring", holes: [], diameter: 12, depth: 5, pitch: 0.5, stepover: 2, stockLeave: 0, clearance: 5, rapidHeight: 1 };
export const THREADING_DEFAULTS = { strategy: "threading", holes: [], diameter: 8, pitch: 1.25, depth: 10, hand: "right", rows: 1, radialPasses: 2, clearance: 5, rapidHeight: 1 };

const stepsFor = (radius) => Math.max(16, Math.ceil(Math.PI / Math.acos(Math.max(0, 1 - CHORD / Math.max(radius, 2 * CHORD)))));

// Highest stock within `reach` of a point.
function highest(backend, x, y, reach) {
  const s = backend.stock;
  let top = -Infinity;
  if (!s) return top;
  for (let j = Math.max(0, Math.ceil((y - reach - s.y0) / s.dy)); j <= Math.min(s.ny - 1, Math.floor((y + reach - s.y0) / s.dy)); j += 1) {
    for (let i = Math.max(0, Math.ceil((x - reach - s.x0) / s.dx)); i <= Math.min(s.nx - 1, Math.floor((x + reach - s.x0) / s.dx)); i += 1) {
      const value = backend.stockTop[j * s.nx + i];
      if (value > top && Math.hypot(s.x0 + i * s.dx - x, s.y0 + j * s.dy - y) <= reach) top = value;
    }
  }
  return top;
}

export async function boring({ backend, tool, setup, params, machine: machineInput, onProgress = () => {} }) {
  const threading = params.strategy === "threading";
  const machine = normalizeMachine(machineInput, setup);
  const holes = Array.isArray(params.holes) ? params.holes : [];
  if (!holes.length) throw new Error(`${threading ? "Thread milling" : "Helical boring"} needs at least one hole: give its X and Y.`);
  const diameter = positive(params.diameter, threading ? "Thread diameter" : "Hole diameter");
  const depth = positive(params.depth, "Depth");
  const pitch = positive(params.pitch, threading ? "Thread pitch" : "Drop per turn");
  const clearance = positive(params.clearance, "Clearance");
  const rapidHeight = positive(params.rapidHeight, "Rapid height above the hole");
  const feed = positive(params.feed, "Feed");
  const plunge = positive(params.plunge, "Plunge feed");
  // ISO and UN internal threads: 5/8 of the full triangle.
  const threadDepth = threading ? (5 / 8) * (Math.sqrt(3) / 2) * pitch : 0;
  const minor = diameter - 2 * threadDepth;
  const final = (diameter - tool.diameter) / 2 - (threading ? 0 : Math.max(0, Number(params.stockLeave) || 0));
  if (threading ? tool.diameter > minor - 0.1 : final < 0.05 * tool.diameter) {
    throw new Error(threading
      ? `A ${tool.diameter} mm cutter does not go into this thread: its hole is ${minor.toFixed(2)} mm. Use a smaller thread mill.`
      : `A ${tool.diameter} mm tool has no room to circle in a ${diameter} mm hole. Use a smaller tool.`);
  }
  if (threading && threadDepth >= tool.diameter / 2) throw new Error("The thread is deeper than half the cutter: check the pitch.");
  // Climb inside a hole is anticlockwise with a clockwise spindle.
  const turn = params.spindleDirection === "ccw" ? -1 : 1;
  // Anticlockwise and rising is a right-hand thread.
  const rising = threading && (params.hand === "left") !== (turn === 1);

  // The circles, inside out.
  const circles = [];
  if (threading) {
    const passes = Math.max(1, Math.round(Number(params.radialPasses) || 1));
    // Equal areas of the triangle, so that the last pass is not the heaviest.
    for (let k = 1; k <= passes; k += 1) circles.push(final - threadDepth * (1 - Math.sqrt(k / passes)));
  } else {
    const stepover = Math.min(positive(params.stepover, "Stepover"), 0.9 * tool.diameter);
    const first = Math.min(final, 0.45 * tool.diameter);
    const more = Math.ceil((final - first) / stepover - 1e-9);
    for (let k = 0; k <= more; k += 1) circles.push(more ? first + ((final - first) * k) / more : final);
  }

  // The tool as it is checked against the model: slimmer by the model's
  // facets, and the cutting end of a thread mill by the thread it cuts.
  const slim = (value, by) => Math.max(0.05, value - 2 * by);
  const cutter = slim(tool.diameter, FACETS + threadDepth);
  const checked = toolShape({
    ...normalizeTool({
      ...tool,
      diameter: cutter,
      cornerRadius: tool.type === "bull" ? Math.min(tool.cornerRadius, cutter / 2 - 0.01) : 0,
      shankDiameter: slim(tool.shankDiameter, FACETS),
      holderDiameter: tool.holderDiameter,
      tipDiameter: tool.tipDiameter ? Math.min(tool.tipDiameter, cutter) : 0,
    }),
    spindle: tool.spindle,
  });

  const zero = {};
  for (const rotary of machine.chain) zero[rotary.letter] = 0;
  const title = threading ? "Thread milling" : "Helical boring";
  const toolpath = new Toolpath({ name: params.name || title, strategy: params.strategy, toolId: tool.id });
  const point = (x, y, z, move, rate = feed) => toolpath.add({ x, y, z, i: 0, j: 0, k: 1, angles: { ...zero }, feed: rate, move });
  const plane = Math.max(setup.stock.max[2], backend.bounds.max[2]) + clearance;
  onProgress(0.1, "Locating the holes");
  const list = [];
  for (const [index, hole] of holes.entries()) {
    const x = Number(hole.x);
    const y = Number(hole.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Every hole needs numeric X and Y.");
    const name = `The hole at X${x} Y${y}`;
    let top = given(hole.top);
    if (top === null) {
      // The rim: the highest of the model just outside the hole. Its middle is open.
      const spots = Array.from({ length: 24 }, (_, k) => [x + (diameter / 2 + 0.3) * Math.cos((k * Math.PI) / 12), y + (diameter / 2 + 0.3) * Math.sin((k * Math.PI) / 12)]);
      const found = await Promise.all(spots.map(([sx, sy]) => backend.heightField({ x0: sx, y0: sy, zTop: plane + 1, dx: 0, dy: 0, nx: 1, ny: 1 })));
      top = Math.max(...found.map((field) => (Number.isFinite(field.z[0]) ? field.z[0] : -Infinity)));
      if (!Number.isFinite(top)) top = setup.stock.max[2];
    }
    const bottom = given(hole.bottom) ?? top - (given(hole.depth) ?? depth);
    if (!(bottom < top)) throw new Error(`${name} has its bottom at or above its top.`);
    // Stock still standing over the hole is bored through as well.
    const start = Math.max(top, highest(backend, x, y, diameter / 2 + 0.5));
    if (threading) {
      const left = highest(backend, x, y, 0.6 * (tool.diameter / 2));
      if (left > bottom + 0.75) throw new Error(`${name} still has stock in it down from Z${left.toFixed(2)}. Drill or bore it to ${minor.toFixed(2)} mm before this operation.`);
    }
    const around = highest(backend, x, y, final + tool.holderDiameter / 2);
    if (around > bottom + tool.stickout) throw new Error(`${name} is too deep for this tool: the collet would go into the stock ${(around - bottom - tool.stickout).toFixed(1)} mm. Set the tool further out of the collet.`);
    const fixture = setup.fixture;
    if (fixture && bottom < fixture.top && Math.hypot(x - fixture.center[0], y - fixture.center[1]) < fixture.radius + final + tool.diameter / 2) throw new Error(`${name} reaches Z${bottom.toFixed(2)}, below the top of the chuck.`);
    // Round the widest circle at the bottom, and up the middle.
    const poses = [];
    for (const z of [bottom, bottom + Math.min(1, (top - bottom) / 2), (top + bottom) / 2, top]) {
      for (const r of [0, final]) for (let k = 0; k < (r ? 32 : 1); k += 1) poses.push(x + r * Math.cos((k * Math.PI) / 16), y + r * Math.sin((k * Math.PI) / 16), z + 0.02, 0, 0, 1);
    }
    const free = await backend.free(checked, Float32Array.from(poses));
    if (free.some((ok) => ok !== 1)) {
      throw new Error(threading
        ? `${name} does not take this thread mill: the model is in its way. The hole in the model must be there, about ${minor.toFixed(2)} mm across, as deep as the thread; and the shank must clear it.`
        : `${name} does not fit the model: the tool would cut into the part. Check the hole's position, diameter and depth, and that the shank and collet clear it.`);
    }
    list.push({ x, y, top, bottom, start });
    onProgress(0.1 + (0.4 * (index + 1)) / holes.length, `Checked hole ${index + 1} of ${holes.length}`);
  }

  // Nearest first from the first hole.
  const order = [list.shift()];
  while (list.length) {
    const last = order[order.length - 1];
    let best = 0;
    list.forEach((hole, k) => {
      if (Math.hypot(hole.x - last.x, hole.y - last.y) < Math.hypot(list[best].x - last.x, list[best].y - last.y)) best = k;
    });
    order.push(list.splice(best, 1)[0]);
  }

  // The feed is for the cutting edge, which goes round further out than the
  // tool's centre does.
  const rate = (r) => Math.max(1, (feed * r) / (r + tool.diameter / 2));
  for (const hole of order) {
    const { x, y, top, bottom, start } = hole;
    const high = start + rapidHeight;
    const on = (r, angle) => [x + r * Math.cos(turn * angle), y + r * Math.sin(turn * angle)];
    point(x, y, plane, MOVE.RAPID);
    for (const r of circles) {
      const steps = stepsFor(r);
      if (!threading) {
        // Down from the open above the hole, then once round on its floor.
        point(x, y, high, MOVE.RAPID);
        point(...on(r, 0), high, MOVE.LEAD, plunge);
        const turns = (high - bottom) / pitch;
        const count = Math.ceil(turns * steps);
        for (let k = 1; k <= count; k += 1) point(...on(r, (2 * Math.PI * turns * k) / count), high - ((high - bottom) * k) / count, MOVE.CUT, rate(r));
        for (let k = 1; k <= steps; k += 1) point(...on(r, 2 * Math.PI * (turns + k / steps)), bottom, MOVE.CUT, rate(r));
        point(x, y, bottom, MOVE.LEAD, feed);
        point(x, y, high, MOVE.RAPID);
        continue;
      }
      // Rows of teeth cut that many pitches at once: one turn, then on by as
      // many. One row goes the whole depth in one helix.
      const rows = Math.max(1, Math.round(Number(params.rows) || 1));
      const height = top - bottom;
      const sections = rows > 1 ? Math.max(1, Math.ceil(height / (rows * pitch) - 1e-9)) : 1;
      for (let s = 0; s < sections; s += 1) {
        const low = bottom + s * rows * pitch;
        // Half a turn in and half a turn out, along the thread all the while.
        const turns = (rows > 1 ? 1 : height / pitch) + 1;
        const z0 = rising ? low : low + turns * pitch;
        const count = Math.ceil(turns * steps);
        if (s === 0) point(x, y, high, MOVE.RAPID);
        point(x, y, z0, MOVE.LEAD, plunge);
        // On the thread the angle and the height go together, whichever
        // section or pass it is.
        const phase = (2 * Math.PI * (z0 - bottom)) / pitch;
        for (let k = 0; k <= count; k += 1) {
          const t = (turns * k) / count;
          const ease = Math.min(1, 2 * t, 2 * (turns - t));
          const away = r * Math.sin((Math.PI / 2) * Math.max(0, ease));
          point(...on(away, (rising ? phase : -phase) + 2 * Math.PI * t), z0 + (rising ? 1 : -1) * t * pitch, MOVE.CUT, rate(r));
        }
      }
      point(x, y, high, MOVE.RAPID);
    }
    point(x, y, plane, MOVE.RAPID);
  }
  const stats = summarize(toolpath, { machine });
  stats.holes = order.length;
  const info = { Holes: order.length, "Circles per hole": circles.length };
  if (threading) info["Hole before threading"] = `${minor.toFixed(2)} mm`;
  const warnings = threading ? ["The simulation shows the thread as a plain hole of its full diameter. For the first thread, set the thread diameter a little small, try the gauge, then bring it up."] : [];
  return { toolpath, stats, info, warnings };
}
