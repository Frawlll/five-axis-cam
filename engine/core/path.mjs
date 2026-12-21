// A toolpath is an ordered list of moves for one operation, in work
// coordinates. Points carry the tool tip, the tool axis, the rotary angles
// and the feed for the move that arrives at them.

import { rotaryTime, toMachine } from "./machine.mjs";

export const MOVE = { CUT: "cut", RAPID: "rapid", LEAD: "lead" };

// point: { x, y, z, i, j, k, angles: {B, C, ...}, feed, move, lifted, contact }
export class Toolpath {
  constructor(meta = {}) {
    this.points = [];
    this.meta = meta;
  }

  get length() {
    return this.points.length;
  }

  add(point) {
    this.points.push(point);
    return point;
  }

  // Cut moves only, for carving the stock map: 6 floats per pose.
  cutPoses() {
    const rows = [];
    for (const point of this.points) {
      if (point.move !== MOVE.CUT) continue;
      rows.push(point.x, point.y, point.z, point.i, point.j, point.k);
    }
    return Float32Array.from(rows);
  }

  // For each pose of cutPoses(): 1 where a cut begins, after a move that
  // was not a cut. The stock is swept from one cut point to the next only
  // within a cut: between two cuts the tool went another way.
  cutStarts() {
    const starts = [];
    let before = false;
    for (const point of this.points) {
      if (point.move !== MOVE.CUT) {
        before = false;
        continue;
      }
      starts.push(before ? 0 : 1);
      before = true;
    }
    return Uint8Array.from(starts);
  }
}

// Drilling cycles by point index, so they survive the toolpath file. The
// functions take any { points } so a toolpath read back from disk qualifies.
export function cycleList(toolpath) {
  return toolpath.points.flatMap((point, at) => (point.cycle ? [{ at, ...point.cycle }] : []));
}

export function attachCycles(toolpath, list = []) {
  for (const cycle of list) {
    const point = toolpath.points[cycle.at];
    if (point) point.cycle = { code: cycle.code, z: cycle.z, r: cycle.r, q: cycle.q ?? null, p: cycle.p ?? null, feed: cycle.feed };
  }
  return toolpath;
}

const duration = (point, previous, rapidFeed) => {
  if (!previous) return 0;
  const length = Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z);
  if (point.move === MOVE.RAPID) return length / rapidFeed;
  return length / Math.max(1, point.feed);
};

// Lengths, times, angle ranges and travel checks. Times are in minutes.
export function summarize(toolpath, { machine, rapidFeed } = {}) {
  const stats = {
    points: toolpath.points.length,
    cutPoints: 0,
    rapidPoints: 0,
    leadPoints: 0,
    cutLength: 0,
    leadLength: 0,
    rapidLength: 0,
    cutTime: 0,
    leadTime: 0,
    rapidTime: 0,
    rotaryTime: 0,
    lifted: 0,
    maxLift: 0,
    dropped: 0,
    singular: 0,
    unreachable: 0,
    minFeed: Infinity,
    angles: {},
    work: { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] },
    machine: machine ? { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] } : null,
  };
  let previous = null;
  let previousAngles = null;
  for (const point of toolpath.points) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = [point.x, point.y, point.z][axis];
      if (value < stats.work.min[axis]) stats.work.min[axis] = value;
      if (value > stats.work.max[axis]) stats.work.max[axis] = value;
    }
    if (machine) {
      const m = toMachine(machine, [point.x, point.y, point.z], point.angles);
      for (let axis = 0; axis < 3; axis += 1) {
        if (m[axis] < stats.machine.min[axis]) stats.machine.min[axis] = m[axis];
        if (m[axis] > stats.machine.max[axis]) stats.machine.max[axis] = m[axis];
      }
    }
    for (const [letter, value] of Object.entries(point.angles)) {
      const range = stats.angles[letter] || (stats.angles[letter] = { min: Infinity, max: -Infinity });
      if (value < range.min) range.min = value;
      if (value > range.max) range.max = value;
    }
    if (point.lifted > 1e-6) {
      stats.lifted += 1;
      stats.maxLift = Math.max(stats.maxLift, point.lifted);
    }
    if (point.dropped) stats.dropped += 1;
    if (point.singular) stats.singular += 1;
    if (point.unreachable) stats.unreachable += 1;
    if (!previous) {
      previous = point;
      previousAngles = point.angles;
      continue;
    }
    const length = Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z);
    let time = 0;
    if (point.move === MOVE.RAPID) {
      stats.rapidPoints += 1;
      stats.rapidLength += length;
      time = duration(point, previous, rapidFeed || (machine && machine.rapidFeed) || 10000);
      stats.rapidTime += time;
    } else {
      time = length / Math.max(1, point.feed);
      if (point.move === MOVE.CUT) {
        stats.cutPoints += 1;
        stats.cutLength += length;
        stats.cutTime += time;
        stats.minFeed = Math.min(stats.minFeed, point.feed);
      } else {
        stats.leadPoints += 1;
        stats.leadLength += length;
        stats.leadTime += time;
      }
    }
    if (machine) {
      const rotary = rotaryTime(machine, previousAngles, point.angles);
      stats.rotaryTime = Math.max(stats.rotaryTime, 0);
      if (rotary > time) {
        stats.rotaryTime += rotary - time;
        time = rotary;
      }
    }
    previous = point;
    previousAngles = point.angles;
  }
  stats.time = stats.cutTime + stats.leadTime + stats.rapidTime;
  if (stats.minFeed === Infinity) stats.minFeed = 0;
  return stats;
}

export function formatTime(minutes) {
  if (!Number.isFinite(minutes)) return "-";
  const seconds = Math.round(minutes * 60);
  const hours = Math.floor(seconds / 3600);
  const minutesLeft = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours}h ${minutesLeft}m` : `${minutesLeft}m ${seconds % 60}s`;
}
