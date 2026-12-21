// Flank finishing. The section of the part where a level plane cuts it, in
// the middle of the band, is sampled closely, and at each sample a pass
// runs along Z with the ball leaning against the wall from the side the
// wall faces. An inside corner has a pass of its own, where the ball
// touches both its sides at once. A groove, a slot or a spline too narrow
// for the tool to stand over is cut along its length that way, each wall in
// its turn, with the table still while the tool travels. This is for walls
// that stand straight along Z through the band; holes in the section are
// left alone.

import { smooth } from "../contour.mjs";
import { normalizeTool, toolShape } from "../tool.mjs";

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

// A height the passes run from or up to; null when none is given.
function limit(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be a number.`);
  return number;
}

// How close the ends of two sides must be to join, and the side of the
// squares they are listed by.
const JOIN = 0.005;
const CELL = 0.01;

// Where the plane z cuts the model: loops in work coordinates, each a list
// of points with, for the side from each point to the next, the direction
// out of the material. A loop is followed with the material on its right,
// so one round the outside of the part runs clockwise and one round a hole
// runs the other way. A chain that does not close is marked with the gap
// left in it.
export function section(positions, origin, z) {
  const sides = [];
  const starts = new Map();
  const cellKey = (x, y) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
  for (let t = 0; t < positions.length; t += 9) {
    const ax = positions[t] - origin[0];
    const ay = positions[t + 1] - origin[1];
    const bx = positions[t + 3] - origin[0];
    const by = positions[t + 4] - origin[1];
    const cx = positions[t + 6] - origin[0];
    const cy = positions[t + 7] - origin[1];
    // A vertex in the plane counts as above it.
    const az = positions[t + 2] - origin[2] - z >= 0 ? Math.max(positions[t + 2] - origin[2] - z, 1e-9) : positions[t + 2] - origin[2] - z;
    const bz = positions[t + 5] - origin[2] - z >= 0 ? Math.max(positions[t + 5] - origin[2] - z, 1e-9) : positions[t + 5] - origin[2] - z;
    const cz = positions[t + 8] - origin[2] - z >= 0 ? Math.max(positions[t + 8] - origin[2] - z, 1e-9) : positions[t + 8] - origin[2] - z;
    if ((az > 0 && bz > 0 && cz > 0) || (az < 0 && bz < 0 && cz < 0)) continue;
    const crossing = (px, py, pz, qx, qy, qz) => {
      const at = pz / (pz - qz);
      return [px + (qx - px) * at, py + (qy - py) * at];
    };
    const points = [];
    if ((az > 0) !== (bz > 0)) points.push(crossing(ax, ay, az, bx, by, bz));
    if ((bz > 0) !== (cz > 0)) points.push(crossing(bx, by, bz, cx, cy, cz));
    if ((cz > 0) !== (az > 0)) points.push(crossing(cx, cy, cz, ax, ay, az));
    if (points.length !== 2) continue;
    // The triangle's outward normal, on the plane and turned clockwise:
    // along that, the material is on the right.
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    if ((points[1][0] - points[0][0]) * ny - (points[1][1] - points[0][1]) * nx < 0) points.reverse();
    const dx = points[1][0] - points[0][0];
    const dy = points[1][1] - points[0][1];
    const length = Math.hypot(dx, dy);
    if (length < 1e-9) continue;
    const side = { ax: points[0][0], ay: points[0][1], bx: points[1][0], by: points[1][1], dx: dx / length, dy: dy / length, nx: -dy / length, ny: dx / length, used: false };
    sides.push(side);
    const key = cellKey(side.ax, side.ay);
    if (!starts.has(key)) starts.set(key, []);
    starts.get(key).push(side);
  }
  // The side to walk on to from the end of one: of those starting there,
  // the one that turns most sharply to the right, so the walk keeps to the
  // boundary of the space in front of it.
  const next = (side) => {
    let best = null;
    let bestTurn = Infinity;
    const i = Math.floor(side.bx / CELL);
    const j = Math.floor(side.by / CELL);
    for (let di = -1; di <= 1; di += 1) {
      for (let dj = -1; dj <= 1; dj += 1) {
        for (const other of starts.get(`${i + di},${j + dj}`) || []) {
          if (other.used || Math.hypot(other.ax - side.bx, other.ay - side.by) > JOIN) continue;
          const turn = Math.atan2(side.dx * other.dy - side.dy * other.dx, side.dx * other.dx + side.dy * other.dy);
          if (turn < bestTurn) {
            best = other;
            bestTurn = turn;
          }
        }
      }
    }
    return best;
  };
  const loops = [];
  for (const first of sides) {
    if (first.used) continue;
    first.used = true;
    const loop = { points: [[first.ax, first.ay], [first.bx, first.by]], outward: [[first.nx, first.ny]], closed: false, gap: 0 };
    let side = first;
    let length = Math.hypot(first.bx - first.ax, first.by - first.ay);
    for (let step = 0; step < sides.length; step += 1) {
      loop.gap = Math.hypot(side.bx - first.ax, side.by - first.ay);
      if (loop.gap <= JOIN) {
        loop.closed = true;
        break;
      }
      const other = next(side);
      if (!other) break;
      other.used = true;
      loop.points.push([other.bx, other.by]);
      loop.outward.push([other.nx, other.ny]);
      length += Math.hypot(other.bx - other.ax, other.by - other.ay);
      side = other;
    }
    loop.length = length;
    // A closed loop's last point is its first.
    if (loop.closed) loop.points.pop();
    else if (loop.points.length > 2 && loop.gap <= Math.max(0.01, 0.02 * length)) {
      // Nearly closed: the short way back closes it.
      const a = loop.points[loop.points.length - 1];
      const b = loop.points[0];
      const across = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      loop.outward.push([(a[1] - b[1]) / across, (b[0] - a[0]) / across]);
      loop.length += across;
      loop.closed = true;
    }
    loops.push(loop);
  }
  return loops;
}

// Twice the signed area of a loop: negative when it runs clockwise.
function turned(points) {
  let sum = 0;
  for (let k = 0; k < points.length; k += 1) {
    const a = points[k];
    const b = points[(k + 1) % points.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

// Where a ball the size of the tip touches two sides of the outline at once:
// from one side the way turns only to the left, into an inside corner, and
// the two sides taken a radius out of the material meet over a place the
// ball fits in. Each is found by the side it comes after, with the direction
// out of the corner between the two it touches.
export function corners(loop, radius) {
  const { points, outward } = loop;
  const count = points.length;
  const sides = [];
  for (let k = 0; k < count; k += 1) {
    const a = points[k];
    const b = points[(k + 1) % count];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    if (length < 1e-9) continue;
    sides.push({ at: k, a, dx: dx / length, dy: dy / length, length, nx: outward[k][0], ny: outward[k][1] });
  }
  // The least distance from a point to the outline.
  const clearance = (x, y) => {
    let least = Infinity;
    for (const side of sides) {
      const along = Math.min(side.length, Math.max(0, (x - side.a[0]) * side.dx + (y - side.a[1]) * side.dy));
      least = Math.min(least, Math.hypot(x - side.a[0] - side.dx * along, y - side.a[1] - side.dy * along));
    }
    return least;
  };
  const found = [];
  for (const [first, side] of sides.entries()) {
    let walk = 0;
    let turned = 0;
    let previous = side;
    for (let step = 1; step < sides.length && walk <= 2 * radius; step += 1) {
      const other = sides[(first + step) % sides.length];
      walk += other.length;
      const turn = Math.atan2(previous.dx * other.dy - previous.dy * other.dx, previous.dx * other.dx + previous.dy * other.dy);
      previous = other;
      // A turn to the right is the outside of a corner: the inside one is
      // over. (A few degrees of one is the triangles' own roughness: a
      // curved surface comes as chords that turn slightly either way.)
      if (turn < -0.1) break;
      turned += turn;
      if (turned < 0.35) continue;
      const cross = side.dx * other.dy - side.dy * other.dx;
      if (Math.abs(cross) < 1e-9) continue;
      const ox = other.a[0] + radius * other.nx - side.a[0] - radius * side.nx;
      const oy = other.a[1] + radius * other.ny - side.a[1] - radius * side.ny;
      const t = (ox * other.dy - other.dx * oy) / cross;
      const s = (side.dy * ox - side.dx * oy) / cross;
      // Each side meets the other's outline somewhere along itself.
      const slack = Math.max(0.02, 0.02 * radius);
      if (t < -slack || t > side.length + slack || s < -slack || s > other.length + slack) continue;
      const x = side.a[0] + radius * side.nx + t * side.dx;
      const y = side.a[1] + radius * side.ny + t * side.dy;
      // Nothing else of the outline in the way of the ball there.
      if (!(clearance(x, y) >= radius - 0.01)) continue;
      if (found.some((one) => Math.hypot(one.x - x, one.y - y) < 0.05)) continue;
      const width = Math.hypot(side.nx + other.nx, side.ny + other.ny);
      found.push({ at: side.at, x, y, out: [(side.nx + other.nx) / width, (side.ny + other.ny) / width], wedged: true });
    }
  }
  return found;
}

export const FLANKS_DEFAULTS = {
  strategy: "flanks",
  stepover: 0.2,
  pointSpacing: 1,
  tilt: 45,
  outward: 45,
  onlySteeperThan: 45,
  contourSmoothing: 0,
  direction: "zigzag",
  zMin: "",
  zMax: "",
};

export async function flanks({ backend, tool, setup, params, model, onProgress = () => {} }) {
  const tip = tool.type === "ball" ? tool.radius : tool.tipRadius;
  if (!(tip > 0)) throw new Error("Flank finishing needs a ball-nose or a tapered ball tool.");
  const rowSpacing = positive(params.stepover, "Row spacing");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const tilt = Math.min(85, Math.max(1, Number(params.tilt) || 45)) * (Math.PI / 180);
  const swing = optional(params.outward, "Swing to the outside") * (Math.PI / 180);
  const steep = Math.sin((Math.PI / 180) * Math.min(89.9, optional(params.onlySteeperThan, "Only surfaces steeper than")));
  const smoothing = optional(params.contourSmoothing, "Contour smoothing");
  const zigzag = params.direction !== "one-way";
  const bounds = backend.bounds;
  const zFrom = limit(params.zMin, "From height") ?? bounds.min[2];
  const zTo = limit(params.zMax, "To height") ?? bounds.max[2];
  if (!(zTo > zFrom)) throw new Error("From height must be below To height.");
  // A hair off the middle, where a ring of the mesh's own vertices is less
  // likely to lie.
  const level = (zFrom + zTo) / 2 + 0.0137;

  // The section at the middle of the band, sampled along its length. Where
  // a sample lands exactly does not matter, as the ball is rested against
  // the wall behind each one.
  onProgress(0, "Tracing the outline");
  if (!model || !model.positions) throw new Error("Flank finishing needs the model's triangles.");
  const samples = [];
  let unclosed = 0;
  for (const loop of section(model.positions, setup.origin, level)) {
    // An outline with a gap in it cannot be told from the outside of the part.
    if (!loop.closed) {
      if (loop.length >= 4 * rowSpacing) unclosed += 1;
      continue;
    }
    // A hole in the section runs the other way round: left alone.
    if (turned(loop.points) > 0) continue;
    // Half a spacing in from each corner, so no sample sits where two sides meet.
    const count = loop.points.length;
    const perSide = Array.from({ length: count }, () => []);
    let carry = rowSpacing / 2;
    for (let k = 0; k < count; k += 1) {
      const a = loop.points[k];
      const b = loop.points[(k + 1) % count];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 1e-9) continue;
      while (carry <= length) {
        perSide[k].push({ x: a[0] + ((b[0] - a[0]) * carry) / length, y: a[1] + ((b[1] - a[1]) * carry) / length, out: loop.outward[k] });
        carry += rowSpacing;
      }
      carry -= length;
    }
    const traced = perSide.flat();
    const placed = smooth(traced.map((sample) => [sample.x, sample.y]), smoothing, true);
    traced.forEach((sample, k) => {
      sample.x = placed[k][0];
      sample.y = placed[k][1];
    });
    // An inside corner has a pass of its own, where the ball touches both
    // its sides at once.
    const wedged = corners(loop, tip);
    for (let k = 0; k < count; k += 1) samples.push(...perSide[k], ...wedged.filter((corner) => corner.at === k));
  }
  if (!samples.length) throw new Error("No toolpath: the model has no outline between these heights.");

  // The wall behind each sample: a ball the size of the tip, started beyond
  // the part and brought out through it, rests against that wall last.
  onProgress(0.2, "Measuring the walls");
  const reach = Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]) + 2 * tip + 1;
  const probe = toolShape(normalizeTool({ id: "probe", name: "probe", type: "ball", diameter: 2 * tip, flute: 2 * tip, stickout: 2 * tip + 1 }));
  const rows = new Float32Array(samples.length * 6);
  samples.forEach((sample, k) => rows.set([sample.x - sample.out[0] * reach, sample.y - sample.out[1] * reach, level, sample.out[0], sample.out[1], 0], k * 6));
  const dropped = await backend.drop(probe, rows);

  const heights = [];
  for (let z = zFrom; z < zTo - 1e-9; z += spacing) heights.push(z);
  heights.push(zTo);
  const passes = [];
  let at = 0;
  samples.forEach((sample, k) => {
    // How far the ball came before it rested on something, and on what.
    const travel = tip + dropped.z[k];
    // Something else stood in the way well before this sample.
    if (!(travel >= reach - 2 * tip - 1)) return;
    const m = [dropped.n[k * 3], dropped.n[k * 3 + 1], dropped.n[k * 3 + 2]];
    const length = Math.hypot(m[0], m[1], m[2]);
    const flat = Math.hypot(m[0], m[1]) / (length || 1);
    // A surface facing straight up or down has no side to lean from.
    if (!(flat >= steep) || flat < 1e-6) return;
    const centre = [sample.x - sample.out[0] * reach + travel * sample.out[0], sample.y - sample.out[1] * reach + travel * sample.out[1], level];
    // What the ball rests on is not the surface at this sample: a radius
    // from it, or the very spot found for an inside corner.
    const off = Math.hypot(centre[0] - sample.x, centre[1] - sample.y);
    if (sample.wedged ? off > 0.02 + 0.02 * tip : off > tip * 1.05 + 0.01) return;
    // The tool leans towards the wall from over the space in front of it,
    // swung from straight at the wall towards the outside of the part, so
    // that over a groove its shank passes the wall across rather than into
    // it; and its tip is a radius back down its own axis from the ball's centre.
    const along = sample.out;
    const radius = Math.hypot(centre[0], centre[1]);
    const away = radius > 1e-6 ? [centre[0] / radius, centre[1] / radius] : along;
    const sideways = [Math.cos(swing) * along[0] + Math.sin(swing) * away[0], Math.cos(swing) * along[1] + Math.sin(swing) * away[1]];
    const width = Math.hypot(sideways[0], sideways[1]) || 1;
    const axis = [(Math.sin(tilt) * sideways[0]) / width, (Math.sin(tilt) * sideways[1]) / width, Math.cos(tilt)];
    const x = centre[0] - tip * axis[0];
    const y = centre[1] - tip * axis[1];
    const forward = !zigzag || at % 2 === 0;
    at += 1;
    // The drive is set a hair back down the tool's axis, so that resting
    // the tool there eases it forward to the place it just touches.
    passes.push((forward ? heights : [...heights].reverse()).map((z) => ({ x: x - 0.02 * axis[0], y: y - 0.02 * axis[1], surface: z - 0.02 * axis[2], n: null, feed: [0, 0, forward ? 1 : -1], axis })));
  });
  if (!passes.length) throw new Error("No toolpath: nothing steep enough stands along Z between these heights. Lower \"Only surfaces steeper than\".");
  onProgress(1, "Done");
  return { passes, info: { Passes: passes.length, ...(unclosed ? { "Outlines with gaps": unclosed } : {}) } };
}
