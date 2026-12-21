// Tool axis control: the direction the tool is held in at each cut point.
//
// mode        axis before limits and smoothing
// normal      the surface normal, tilted forward by `lead` and sideways by
//             `lean` (both degrees, relative to the feed direction)
// vertical    machine +Z
// tilt        `tilt` degrees off the normal, toward `tiltDirection` degrees
//             from the feed direction (0 forward, 90 left)
// fixed       a constant direction
// from-point  away from a point (work coordinates)
// to-point    toward a point
// from-line   away from the closest point of a line
// to-line     toward the closest point of a line
//
// Limits follow: the tilt stays inside what the machine can reach, and off
// vertical by at least `minTilt`, which is what keeps C from wandering on
// flat areas where the normal carries no direction.

import { clamp, cross, deg, dot, normalize, rad, rotate, scale, sub, tiltOf, unit } from "./vec.mjs";
import { tiltRange } from "./machine.mjs";

export const AXIS_MODES = [
  ["normal", "Normal to the surface"],
  ["vertical", "Vertical (3-axis)"],
  ["tilt", "Tilted from the surface normal"],
  ["fixed", "Fixed direction"],
  ["from-point", "Pointing away from a point"],
  ["to-point", "Pointing toward a point"],
  ["from-line", "Pointing away from a line"],
  ["to-line", "Pointing toward a line"],
];

const rangeCache = new WeakMap();

function machineTiltRange(machine) {
  if (!machine) return [0, 0];
  let range = rangeCache.get(machine);
  if (!range) {
    range = tiltRange(machine);
    rangeCache.set(machine, range);
  }
  return range;
}

function degrees(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be a number.`);
  return number;
}

function vector(value, name) {
  const out = Array.isArray(value) && value.length === 3 ? value.map(Number) : null;
  if (!out || !out.every(Number.isFinite)) throw new Error(`${name} must be three numbers.`);
  return out;
}

export function normalizeAxisOptions(input = {}, machine = null) {
  const options = {
    mode: input.mode || "normal",
    lead: degrees(input.lead === undefined ? 0 : input.lead, "Lead angle"),
    lean: degrees(input.lean === undefined ? 0 : input.lean, "Lean angle"),
    tilt: degrees(input.tilt === undefined ? 5 : input.tilt, "Tilt"),
    tiltDirection: degrees(input.tiltDirection === undefined ? 0 : input.tiltDirection, "Tilt direction"),
    smoothing: degrees(input.smoothing === undefined ? 0 : input.smoothing, "Axis smoothing"),
    // Under this tilt the tool keeps the azimuth it had instead of
    // following the normal, which on a flat surface is only noise.
    hold: degrees(input.hold === undefined ? 8 : input.hold, "Azimuth hold tilt"),
    maxTilt: input.maxTilt === undefined || input.maxTilt === "" ? null : degrees(input.maxTilt, "Maximum tilt"),
    minTilt: input.minTilt === undefined || input.minTilt === "" ? 3 : degrees(input.minTilt, "Minimum tilt"),
    // Within this angle of one direction over a stretch of a pass, the
    // rotaries are held still there and the tool cuts as in 3-axis milling
    // (0: never; see lock.mjs).
    lock: input.lock === undefined || input.lock === "" ? 10 : degrees(input.lock, "Lock the table within"),
  };
  if (!AXIS_MODES.some(([mode]) => mode === options.mode)) throw new Error(`Unknown tool axis mode "${options.mode}".`);
  if (options.smoothing < 0) throw new Error("Axis smoothing cannot be negative.");
  if (options.minTilt < 0) throw new Error("Minimum tilt cannot be negative.");
  if (options.hold < 0) throw new Error("Azimuth hold tilt cannot be negative.");
  if (options.lock < 0) throw new Error("Lock the table within cannot be negative.");
  if (options.mode === "fixed") options.fixed = normalize(vector(input.fixed, "Fixed direction")) || [0, 0, 1];
  if (options.mode === "from-point" || options.mode === "to-point") options.point = vector(input.point, "Axis point");
  if (options.mode === "from-line" || options.mode === "to-line") {
    const point = vector(input.line && input.line.point !== undefined ? input.line.point : input.line, "Line point");
    const direction = normalize(vector(input.line && input.line.direction !== undefined ? input.line.direction : [0, 0, 1], "Line direction"));
    if (!direction) throw new Error("Line direction cannot be zero.");
    options.line = { point, direction };
  }
  const [, reachable] = machineTiltRange(machine);
  if (machine && machine.chain.length && options.maxTilt === null) options.maxTilt = reachable;
  return options;
}

function closestOnLine(point, line) {
  const d = sub(point, line.point);
  return [line.point[0] + line.direction[0] * dot(d, line.direction), line.point[1] + line.direction[1] * dot(d, line.direction), line.point[2] + line.direction[2] * dot(d, line.direction)];
}

// The axis asked for at one point, before limits and smoothing.
export function rawAxis(options, normal, feed, tip) {
  const up = normal ? normalize(normal) || [0, 0, 1] : [0, 0, 1];
  const along = normalize(feed) || [1, 0, 0];
  const tangent = normalize(sub(along, scale(up, dot(along, up)))) || normalize(cross([0, 1, 0], up)) || [1, 0, 0];
  const side = normalize(cross(up, tangent)) || [0, 1, 0];
  switch (options.mode) {
    case "vertical":
      return [0, 0, 1];
    case "fixed":
      return options.fixed.slice();
    case "from-point":
      return unit(sub(tip, options.point));
    case "to-point":
      return unit(sub(options.point, tip));
    case "from-line":
      return unit(sub(tip, closestOnLine(tip, options.line)));
    case "to-line":
      return unit(sub(closestOnLine(tip, options.line), tip));
    case "tilt": {
      const direction = rotate(tangent, up, rad(options.tiltDirection));
      const tilt = rad(options.tilt);
      return unit([up[0] * Math.cos(tilt) + direction[0] * Math.sin(tilt), up[1] * Math.cos(tilt) + direction[1] * Math.sin(tilt), up[2] * Math.cos(tilt) + direction[2] * Math.sin(tilt)]);
    }
    default: {
      const lead = rad(options.lead);
      const lean = rad(options.lean);
      const base = Math.cos(lead) * Math.cos(lean);
      return unit([
        up[0] * base + tangent[0] * Math.sin(lead) + side[0] * Math.sin(lean),
        up[1] * base + tangent[1] * Math.sin(lead) + side[1] * Math.sin(lean),
        up[2] * base + tangent[2] * Math.sin(lead) + side[2] * Math.sin(lean),
      ]);
    }
  }
}

// An axis `angle` degrees from vertical in the azimuth of `reference`.
function tiltToward(angle, reference) {
  let horizontal = [reference[0], reference[1], 0];
  if (Math.hypot(horizontal[0], horizontal[1]) < 1e-6) horizontal = [1, 0, 0];
  return unit(rotate([0, 0, 1], normalize(cross([0, 0, 1], horizontal)), rad(angle)));
}

// Walks a pass point by point, keeping the axis continuous: limits and the
// minimum tilt are applied against the previous axis, then the axis is
// smoothed over `smoothing` millimetres of travel.
export class AxisController {
  constructor(machine, options) {
    this.options = options;
    const [least, most] = machineTiltRange(machine);
    const steered = !(options.mode === "vertical" || options.mode === "fixed");
    this.least = machine && machine.chain.length && steered ? Math.max(least, options.minTilt) : 0;
    this.most = machine && machine.chain.length ? (options.maxTilt === null ? most : Math.min(most, options.maxTilt)) : 0;
    this.steered = steered;
    this.previous = null;
    this.smoothed = null;
    this.lastTip = null;
  }

  // Start of a pass: `previous` is the axis to stay near (or null).
  start(previous = null) {
    this.previous = previous ? normalize(previous) : null;
    this.smoothed = this.previous ? this.previous.slice() : null;
    this.lastTip = null;
  }

  // `tip` is only needed by the point and line modes. Returns the axis with
  // flags: clamped (brought back to the machine's reach) and raised (lifted
  // off vertical by the minimum tilt).
  next(tip, normal, feed) {
    const options = this.options;
    let axis = rawAxis(options, normal, feed, tip);
    let clamped = false;
    let raised = false;
    const limit = (candidate) => {
      const tilt = tiltOf(candidate);
      if (this.most > 0 && tilt > this.most + 1e-9) {
        candidate = tiltToward(this.most, candidate);
        clamped = true;
      }
      if (this.least > 0 && tiltOf(candidate) < this.least - 1e-9) {
        const reference = this.previous && tiltOf(this.previous) > 0.5 ? this.previous : feed || [1, 0, 0];
        candidate = tiltToward(this.least, reference);
        raised = true;
      }
      return candidate;
    };
    // Near vertical the direction of the tilt is meaningless on a scanned
    // surface, so the azimuth eases over from the previous one as the
    // surface tilts through the hold angle.
    if (this.steered && this.previous && options.hold > 0 && tiltOf(this.previous) > 0.5) {
      const tilt = tiltOf(axis);
      const horizontal = Math.hypot(axis[0], axis[1]);
      if (tilt < options.hold && horizontal > 1e-9) {
        const weight = (tilt / options.hold) ** 2;
        const before = Math.hypot(this.previous[0], this.previous[1]);
        const dx = (this.previous[0] / before) * (1 - weight) + (axis[0] / horizontal) * weight;
        const dy = (this.previous[1] / before) * (1 - weight) + (axis[1] / horizontal) * weight;
        if (Math.hypot(dx, dy) > 1e-9) axis = tiltToward(tilt, [dx, dy, 0]);
      }
    }
    axis = limit(axis);
    if (options.smoothing > 0 && this.smoothed && dot(axis, this.smoothed) > 0.2) {
      const distance = this.lastTip ? Math.hypot(tip[0] - this.lastTip[0], tip[1] - this.lastTip[1], tip[2] - this.lastTip[2]) : 0;
      const share = 1 - Math.exp((-2.5 * distance) / options.smoothing);
      axis = unit([this.smoothed[0] + (axis[0] - this.smoothed[0]) * share, this.smoothed[1] + (axis[1] - this.smoothed[1]) * share, this.smoothed[2] + (axis[2] - this.smoothed[2]) * share]);
      axis = limit(axis);
    }
    this.smoothed = axis.slice();
    this.previous = axis.slice();
    this.lastTip = tip.slice();
    return { axis, clamped, raised };
  }
}

// Position linear, axis by spherical interpolation.
export function interpolatePose(a, b, t) {
  const cosine = clamp(a.i * b.i + a.j * b.j + a.k * b.k, -1, 1);
  const omega = Math.acos(cosine);
  let axis;
  if (omega < 1e-6) axis = [b.i, b.j, b.k];
  else {
    const sa = Math.sin((1 - t) * omega) / Math.sin(omega);
    const sb = Math.sin(t * omega) / Math.sin(omega);
    axis = normalize([a.i * sa + b.i * sb, a.j * sa + b.j * sb, a.k * sa + b.k * sb]) || [b.i, b.j, b.k];
  }
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
    i: axis[0],
    j: axis[1],
    k: axis[2],
  };
}

export function angleBetween(a, b) {
  return deg(Math.acos(clamp(dot(a, b), -1, 1)));
}
