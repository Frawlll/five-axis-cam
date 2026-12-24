// Which way a pass runs: back and forth, or one way throughout as climb or
// as conventional milling. Climb milling takes the thickest chip as each
// tooth enters: with a clockwise spindle and a right-hand cutter that is the
// pass that keeps the uncut material on the tool's right, seen from behind
// the spindle. A counter-clockwise spindle swaps the sides.

// The choices on the form.
export const PASS_DIRECTIONS = [
  ["zigzag", "Both ways"],
  ["climb", "Climb (one way)"],
  ["conventional", "Conventional (one way)"],
];

export const PASS_DIRECTIONS_HELP = "Both ways cuts each pass back and forth. Climb and conventional cut every pass the same way, at the cost of the return moves: with a clockwise spindle, climb keeps the uncut material on the tool's right and conventional on its left. A counter-clockwise spindle swaps them.";

// "zigzag", "climb" or "conventional".
export function passDirection(params) {
  return params.direction === "climb" || params.direction === "conventional" ? params.direction : "zigzag";
}

// The tool's right of travel, seen from behind the spindle: the feed turned
// towards the axis.
const rightOf = (feed, axis) => [feed[1] * axis[2] - feed[2] * axis[1], feed[2] * axis[0] - feed[0] * axis[2], feed[0] * axis[1] - feed[1] * axis[0]];

// Whether a pass travelling `feed` with the uncut material towards `material`
// mills climb, the tool held along `axis`. Null when the material lies
// neither to the left nor to the right of the way: square to it.
export function forwardIsClimb(feed, axis, material, spindleDirection) {
  const right = rightOf(feed, axis);
  const side = right[0] * material[0] + right[1] * material[1] + right[2] * material[2];
  if (Math.abs(side) < 1e-9 * Math.hypot(...right) * Math.hypot(...material)) return null;
  // A clockwise spindle cuts climb with the material on the right.
  const rightSide = side > 0;
  return spindleDirection === "ccw" ? !rightSide : rightSide;
}

// Which way a one-way row runs: true from its start, false from its end.
// Null for both ways, or where the side cannot be told.
export function oneWayForward(direction, feed, axis, material, spindleDirection) {
  if (direction === "zigzag") return null;
  const climb = forwardIsClimb(feed, axis, material, spindleDirection);
  if (climb === null) return null;
  return direction === "climb" ? climb : !climb;
}

// How the tool is held over a surface with the normal `n`, as far as the
// side of the material matters.
export function heldAxis(axis, n) {
  const mode = axis && axis.mode;
  if (!mode || mode === "vertical") return [0, 0, 1];
  if (mode === "fixed" && Array.isArray(axis.fixed)) return axis.fixed;
  return n || [0, 0, 1];
}
