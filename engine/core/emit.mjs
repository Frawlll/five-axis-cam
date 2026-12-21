// Adds moves to a toolpath, solving the rotary angles continuously and
// keeping the feed inside what the rotaries can follow.

import { rotaryTime, solveRotaries, toolAxisAt } from "./machine.mjs";

const MIN_FEED = 10;

// The rotary that spins the part about the vertical and turns without end: a
// full turn of it leaves the part exactly where it was.
function spinnerOf(machine) {
  const rotary = machine.table[machine.table.length - 1];
  if (!rotary || Math.max(rotary.min, rotary.max) - Math.min(rotary.min, rotary.max) < 360 - 1e-9) return null;
  return Math.abs(rotary.axis[2]) > 0.999 ? rotary : null;
}

// `angles` with that rotary brought back from beyond `limit` degrees to within
// half a turn of zero, so it does not wind up turn after turn through a long
// program (cables and coolant lines have their limits, whatever the control
// says). Null where there is no such rotary or nothing to bring back.
export function recentered(machine, angles, limit = 540) {
  const rotary = spinnerOf(machine);
  const value = rotary && angles ? angles[rotary.letter] || 0 : 0;
  if (!rotary || !(Math.abs(value) > limit)) return null;
  return { rotary, angles: { ...angles, [rotary.letter]: value - 360 * Math.round(value / 360) } };
}

export class Emitter {
  // params: { feed, plunge, linkFeed, maxAngleStep }
  constructor(toolpath, machine, params = {}) {
    this.toolpath = toolpath;
    this.machine = machine;
    this.params = params;
    this.previous = null;
    this.solution = null;
    this.rotaries = machine.chain.length > 0;
  }

  solve(axis) {
    if (!this.rotaries) return { angles: {}, singular: false, reachable: true, violation: 0 };
    return solveRotaries(this.machine, axis, this.solution);
  }

  spinner() {
    return spinnerOf(this.machine);
  }

  // Brings that rotary back (recentered). Only for a tool standing at the
  // clearance plane, where the part turns freely under it: the turn happens
  // in the move that follows. Says whether there is one to make. The limit is
  // the machine's (machine.windup, in degrees); 0 never brings it back.
  recenter(limit = Number.isFinite(Number(this.machine.windup)) ? Number(this.machine.windup) : 540) {
    if (!(limit > 0) || !this.solution || !this.solution.angles) return false;
    const back = recentered(this.machine, this.solution.angles, limit);
    if (!back) return false;
    this.solution = { ...this.solution, angles: back.angles };
    return true;
  }

  // pose: { x, y, z, i, j, k }. move: cut, lead or rapid. extra: flags kept
  // on the point (lifted, contact...).
  point(pose, move, feed, extra = {}, angles = null) {
    const solved = angles ? { ...this.solve([pose.i, pose.j, pose.k]), angles } : this.solve([pose.i, pose.j, pose.k]);
    let rate = feed;
    let wait = 0;
    if (this.previous) {
      const length = Math.hypot(pose.x - this.previous.x, pose.y - this.previous.y, pose.z - this.previous.z);
      const turning = this.rotaries ? rotaryTime(this.machine, this.previous.angles, solved.angles || {}) : 0;
      const moving = length / Math.max(MIN_FEED, feed);
      if (turning > moving) {
        wait = turning - moving;
        rate = length / Math.max(turning, 1e-9);
      }
    }
    const point = {
      x: pose.x,
      y: pose.y,
      z: pose.z,
      i: pose.i,
      j: pose.j,
      k: pose.k,
      angles: solved.angles || {},
      feed: Math.max(MIN_FEED, rate),
      move,
      singular: solved.singular,
      unreachable: !solved.reachable,
      violation: solved.reachable ? 0 : solved.violation,
      rotaryWait: wait,
      ...extra,
    };
    this.toolpath.add(point);
    this.previous = point;
    if (solved.angles) this.solution = solved;
    return point;
  }

  // A straight move from the last point to `pose`. The rotary angles change
  // linearly over the move, as the controller will interpolate them, and
  // the move is broken so no block turns more than `maxStep` degrees.
  // Without RTCP it is also broken into short pieces, because the control
  // interpolates machine coordinates, not work coordinates.
  moveTo(pose, move, feed, maxStep = this.params.maxAngleStep || 5, extra = {}) {
    const from = this.previous;
    if (!from) return this.point(pose, move, feed, extra);
    const length = Math.hypot(pose.x - from.x, pose.y - from.y, pose.z - from.z);
    let steps = 1;
    let target = null;
    if (this.rotaries) {
      target = this.solve([pose.i, pose.j, pose.k]);
      if (!target.angles) return this.point(pose, move, feed, extra);
      let worst = 0;
      for (const rotary of this.machine.chain) {
        worst = Math.max(worst, Math.abs(target.angles[rotary.letter] - (from.angles[rotary.letter] || 0)));
      }
      steps = Math.max(1, Math.ceil(worst / Math.max(0.1, maxStep)));
      if (!this.machine.rtcp && length > 0) steps = Math.max(steps, Math.ceil(length / 1.5));
    }
    let last = from;
    for (let step = 1; step <= steps; step += 1) {
      const t = step / steps;
      const at = {
        x: from.x + (pose.x - from.x) * t,
        y: from.y + (pose.y - from.y) * t,
        z: from.z + (pose.z - from.z) * t,
        i: pose.i,
        j: pose.j,
        k: pose.k,
      };
      let angles = null;
      if (target) {
        // From where the last point stood, which after a recenter is a
        // turn or more away from the solution it is recorded with.
        angles = {};
        for (const rotary of this.machine.chain) {
          angles[rotary.letter] = (from.angles[rotary.letter] || 0) + (target.angles[rotary.letter] - (from.angles[rotary.letter] || 0)) * t;
        }
        const axis = toolAxisAt(this.machine, angles);
        at.i = axis[0];
        at.j = axis[1];
        at.k = axis[2];
      }
      last = this.point(at, move, feed, step === steps ? extra : {}, angles);
    }
    return last;
  }
}
