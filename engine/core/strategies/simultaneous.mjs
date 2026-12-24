// Simultaneous 5-axis: the whole surface in one operation, cut with the tool
// held along the surface so all five axes move together.
//
// How a face is cut depends on how it leans. Near-vertical surface is cut as
// contours: where the model's triangles cross each height, taken straight
// off the mesh, one loop round the part at each height a stepover below the
// last. Gentler surface is cut as rings at each distance from the centre
// line. Either way one stepover leaves between one and 1.4 stepovers on the
// surface, and every pass is one unbroken line.

import { tiltRange } from "../machine.mjs";
import { surfaceField, sampleField } from "../field.mjs";

// How close two ends of a line must be, in millimetres, to be one point.
const JOIN = 1e-3;
const JOIN_SHIFT = 2 ** 21;
// Degrees under the crossover that the contours still take in.
const MARGIN = 12;

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

export const SIMULTANEOUS_DEFAULTS = {
  strategy: "simultaneous",
  stepover: 0.3,
  pointSpacing: 0.5,
  stepdown: "",
  center: "",
  crossoverAngle: 45,
};

// How far a point of the surface is from the boundary of the stock along the
// surface normal: the material a pass from this direction has to take off.
export function stockRoom(point, normal, stock) {
  let room = Infinity;
  if (stock.shape === "cylinder") {
    const dx = point[0] - stock.center[0];
    const dy = point[1] - stock.center[1];
    const radius = stock.diameter / 2;
    const a = normal[0] * normal[0] + normal[1] * normal[1];
    const b = dx * normal[0] + dy * normal[1];
    const c = dx * dx + dy * dy - radius * radius;
    const root = a > 1e-12 ? b * b - a * c : -1;
    if (root >= 0) room = Math.min(room, Math.max(0, (-b + Math.sqrt(root)) / a));
  } else {
    for (const axis of [0, 1]) {
      if (normal[axis] > 1e-9) room = Math.min(room, Math.max(0, (stock.max[axis] - point[axis]) / normal[axis]));
      else if (normal[axis] < -1e-9) room = Math.min(room, Math.max(0, (stock.min[axis] - point[axis]) / normal[axis]));
    }
  }
  if (normal[2] > 1e-9) room = Math.min(room, Math.max(0, (stock.max[2] - point[2]) / normal[2]));
  else if (normal[2] < -1e-9) room = Math.min(room, Math.max(0, (stock.min[2] - point[2]) / normal[2]));
  return room;
}

// The model's triangles by how they lean. Those steeper than the crossover
// less a margin are the ones to slice, so that a surface hovering round the
// crossover still cuts as unbroken contours (the rings cut it too); those
// leaning further than the machine can reach are counted, since nothing here
// can cut them. `reach` degrees are allowed past the machine's lean: a ball
// tip held tilted from a face still touches it at its point.
export function classifyTriangles(positions, crossover, limit, reach = 0) {
  const count = positions.length / 9;
  const steep = [];
  const gentle = Math.cos(((crossover - MARGIN) * Math.PI) / 180);
  // By cosine, so that a limit past 90 degrees still takes a vertical wall.
  const reachable = Math.cos((Math.min(179, limit + reach) * Math.PI) / 180);
  let pastLean = 0;
  let pastArea = 0;
  let wholeArea = 0;
  for (let triangle = 0; triangle < count; triangle += 1) {
    const base = triangle * 9;
    const ux = positions[base + 3] - positions[base];
    const uy = positions[base + 4] - positions[base + 1];
    const uz = positions[base + 5] - positions[base + 2];
    const vx = positions[base + 6] - positions[base];
    const vy = positions[base + 7] - positions[base + 1];
    const vz = positions[base + 8] - positions[base + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const area = Math.hypot(nx, ny, nz);
    if (!(area > 1e-14)) continue;
    wholeArea += area;
    if (nz < reachable * area) {
      pastLean += 1;
      pastArea += area;
    } else if (nz < gentle * area) steep.push(triangle);
  }
  return { steep, pastLean, pastShare: wholeArea > 0 ? pastArea / wholeArea : 0 };
}

// The heights to slice: half a stepover below the top of the model, then
// one a stepover down to the bottom. Each with the triangles that reach it.
export function planLevels(positions, triangles, top, bottom, stepover) {
  const count = Math.max(1, Math.floor((top - bottom) / stepover + 0.5));
  const levels = [];
  for (let index = 0; index < count; index += 1) levels.push({ z: top - (index + 0.5) * stepover, triangles: [] });
  const last = count - 1;
  for (const triangle of triangles) {
    const base = triangle * 9;
    const za = positions[base + 2];
    const zb = positions[base + 5];
    const zc = positions[base + 8];
    const high = Math.max(za, zb, zc);
    const low = Math.min(za, zb, zc);
    const from = Math.max(0, Math.ceil((top - high) / stepover - 0.5));
    const to = Math.min(last, Math.floor((top - low) / stepover - 0.5));
    for (let index = from; index <= to; index += 1) levels[index].triangles.push(triangle);
  }
  return levels;
}

// Where the given triangles cross a height, as lines: each a list of points
// with the surface normal at each, and whether it closes on itself. Ends
// within `join` of each other are one point: meshes have small cracks.
export function crossSection(positions, normals, triangles, z, origin, join = 0.3) {
  const [ox, oy, oz] = origin;
  // A hair off, so a corner of a triangle never falls exactly on the height.
  const level = z + 1e-7;
  const count = triangles.length;
  const x = new Float64Array(count * 2);
  const y = new Float64Array(count * 2);
  const n = new Float64Array(count * 6);
  let segments = 0;
  const crossing = (p, q, at) => {
    const t = (level - positions[p * 3 + 2]) / (positions[q * 3 + 2] - positions[p * 3 + 2]);
    x[at] = positions[p * 3] + (positions[q * 3] - positions[p * 3]) * t - ox;
    y[at] = positions[p * 3 + 1] + (positions[q * 3 + 1] - positions[p * 3 + 1]) * t - oy;
    if (normals) {
      const sx = normals[p * 3] + (normals[q * 3] - normals[p * 3]) * t;
      const sy = normals[p * 3 + 1] + (normals[q * 3 + 1] - normals[p * 3 + 1]) * t;
      const sz = normals[p * 3 + 2] + (normals[q * 3 + 2] - normals[p * 3 + 2]) * t;
      const length = Math.hypot(sx, sy, sz) || 1;
      n[at * 3] = sx / length;
      n[at * 3 + 1] = sy / length;
      n[at * 3 + 2] = sz / length;
    } else {
      n[at * 3 + 2] = 1;
    }
  };
  for (const triangle of triangles) {
    const a = triangle * 3;
    const above = [positions[a * 3 + 2] > level, positions[(a + 1) * 3 + 2] > level, positions[(a + 2) * 3 + 2] > level];
    if (above[0] === above[1] && above[1] === above[2]) continue;
    const edges = [];
    if (above[0] !== above[1]) edges.push([a, a + 1]);
    if (above[1] !== above[2]) edges.push([a + 1, a + 2]);
    if (above[2] !== above[0]) edges.push([a + 2, a]);
    if (edges.length !== 2) continue;
    crossing(edges[0][0], edges[0][1], segments * 2);
    crossing(edges[1][0], edges[1][1], segments * 2 + 1);
    segments += 1;
  }
  // Join the pieces end to end. Ends are filed in squares `join` wide; the
  // piece that continues a line is the unused end nearest to it, if that is
  // within `join`.
  const square = (px, py) => `${Math.floor(px / join)},${Math.floor(py / join)}`;
  const ends = new Map();
  for (let k = 0; k < segments; k += 1) {
    for (const at of [0, 1]) {
      const key = square(x[k * 2 + at], y[k * 2 + at]);
      const list = ends.get(key);
      if (list) list.push([k, at]);
      else ends.set(key, [[k, at]]);
    }
  }
  const used = new Uint8Array(segments);
  const point = (k, at) => [x[k * 2 + at], y[k * 2 + at]];
  const normal = (k, at) => [n[k * 6 + at * 3], n[k * 6 + at * 3 + 1], n[k * 6 + at * 3 + 2]];
  const continuation = (px, py) => {
    const cx = Math.floor(px / join);
    const cy = Math.floor(py / join);
    let best = null;
    let distance = join;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = ends.get(`${cx + dx},${cy + dy}`);
        if (!list) continue;
        for (const entry of list) {
          if (used[entry[0]]) continue;
          const d = Math.hypot(x[entry[0] * 2 + entry[1]] - px, y[entry[0] * 2 + entry[1]] - py);
          if (d <= distance) {
            distance = d;
            best = entry;
          }
        }
      }
    }
    return best;
  };
  const lines = [];
  for (let k = 0; k < segments; k += 1) {
    if (used[k]) continue;
    used[k] = 1;
    const line = { p: [point(k, 0), point(k, 1)], n: [normal(k, 0), normal(k, 1)], closed: false, z: level - oz };
    // On from the second end, then back from the first.
    for (const [side, grow] of [[1, "push"], [0, "unshift"]]) {
      let [px, py] = point(k, side);
      for (;;) {
        const next = continuation(px, py);
        if (!next) break;
        used[next[0]] = 1;
        const other = 1 - next[1];
        [px, py] = point(next[0], other);
        if (grow === "push") {
          line.p.push([px, py]);
          line.n.push(normal(next[0], other));
        } else {
          line.p.unshift([px, py]);
          line.n.unshift(normal(next[0], other));
        }
      }
    }
    const first = line.p[0];
    const last = line.p[line.p.length - 1];
    if (line.p.length > 2 && Math.hypot(first[0] - last[0], first[1] - last[1]) <= join) {
      line.closed = true;
      line.p.pop();
      line.n.pop();
    }
    lines.push(line);
  }
  return lines;
}

// A line as drives every `spacing` along it. A closed line starts and ends
// at the point nearest to where the last pass ended and turns the way given
// (closed lines alternate, so the C axis does not wind up turn after turn);
// an open one starts from whichever end is nearer to it. Each drive carries
// what is left to come off at its point of the surface (`room`, from `rooms`,
// a value for each point of the line, blended along it).
function lineDrives(line, spacing, enter, extra, maxOffset, forward = true, rooms = null) {
  const count = line.p.length;
  if (count < 2) return [];
  const toEnter = (p) => (enter ? Math.hypot(p[0] - enter[0], p[1] - enter[1]) : 0);
  let start = 0;
  if (enter) {
    if (line.closed) {
      // Any point of a closed line can be the way in.
      for (let k = 0; k < count; k += 1) {
        if (toEnter(line.p[k]) < toEnter(line.p[start])) start = k;
      }
    } else if (toEnter(line.p[count - 1]) < toEnter(line.p[0])) {
      start = count - 1;
      forward = false;
    }
  }
  // The points in cutting order; a closed line comes back to its first.
  const order = [];
  for (let step = 0; step < (line.closed ? count + 1 : count); step += 1) {
    const at = line.closed ? start + (forward ? step : -step) : forward ? start + step : start - step;
    order.push(((at % count) + count) % count);
  }
  const drive = (p, normal, feed, room) => {
    const base = { n: normal, feed, room };
    return extra === null
      ? { ...base, x: p[0], y: p[1], surface: line.z, maxOffset }
      : { ...base, x: p[0] + normal[0] * extra, y: p[1] + normal[1] * extra, surface: line.z + normal[2] * extra, stand: true };
  };
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const drives = [];
  let carry = 0;
  for (let step = 0; step + 1 < order.length; step += 1) {
    const pa = line.p[order[step]];
    const pb = line.p[order[step + 1]];
    const segment = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
    if (segment < 1e-9) continue;
    const feed = [(pb[0] - pa[0]) / segment, (pb[1] - pa[1]) / segment, 0];
    if (!drives.length) drives.push(drive(pa, line.n[order[step]], feed, rooms ? rooms[order[step]] : 0));
    let due = spacing - carry;
    while (due < segment - 1e-9) {
      const t = due / segment;
      const room = rooms ? rooms[order[step]] + (rooms[order[step + 1]] - rooms[order[step]]) * t : 0;
      drives.push(drive([pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t], mix(line.n[order[step]], line.n[order[step + 1]], t), feed, room));
      due += spacing;
    }
    carry = due - segment;
    // The end of the line is always a point.
    const last = drives[drives.length - 1];
    if (step + 2 === order.length && Math.hypot(last.x - pb[0], last.y - pb[1]) > 1e-9) drives.push(drive(pb, line.n[order[step + 1]], feed, rooms ? rooms[order[step + 1]] : 0));
  }
  return drives;
}

// Material left to come off at a point of the surface, as reckoned from the
// stock's bounds and, where it can be seen from above, the stock map.
function roomAt(point, normal, backend, setup) {
  let left = stockRoom(point, normal, setup.stock);
  // Where the surface can be seen from above, the stock map knows better.
  if (normal[2] > 0.25) left = Math.min(left, backend.stockRemaining(point[0], point[1], point[2]) / normal[2]);
  return Math.max(0, left);
}

// What is left to come off at each of `points` ({ p: a point of the surface,
// n: its normal }), asked all at once. Where the stock is kept as cells it is
// read along the surface normal, which knows a face under an overhang from
// solid stock; otherwise it is reckoned from the bounds and the stock map.
async function roomsAt(points, backend, setup) {
  if (!points.length) return new Float32Array(0);
  if (!backend.solid) return Float32Array.from(points, (point) => roomAt(point.p, point.n, backend, setup));
  const rows = new Float32Array(points.length * 6);
  points.forEach((point, at) => {
    const length = Math.hypot(point.n[0], point.n[1], point.n[2]) || 1;
    rows.set([point.p[0], point.p[1], point.p[2], point.n[0] / length, point.n[1] / length, point.n[2] / length], at * 6);
  });
  const depth = await backend.solidRay(rows);
  return Float32Array.from(depth, (value, at) => Math.max(0, Math.min(stockRoom(points[at].p, points[at].n, setup.stock), value)));
}

// Rings on the gentle surface, read off the surface lattice: one at each
// stepover of the mean radius round the centre, from the middle out. The
// lattice and what is left to come off on it (`rooms`, a value a cell) are
// read once for every pass in depth.
function ringPasses(setup, stepover, spacing, center, gentle, extra, maxOffset, field, rooms) {
  const bounds = setup.model;
  const a = Math.max(...[bounds.min[0], bounds.max[0]].map((value) => Math.abs(value - center[0])));
  const b = Math.max(...[bounds.min[1], bounds.max[1]].map((value) => Math.abs(value - center[1])));
  const mean = (a + b) / 2 || 1;
  const rings = Math.max(1, Math.ceil(mean / stepover));
  const passes = [];
  for (let ring = 1; ring <= rings; ring += 1) {
    const rho = (ring * stepover) / mean;
    const steps = Math.max(12, Math.ceil((2 * Math.PI * Math.max(a, b) * rho) / spacing));
    // Each ring turns the other way from the one before, so one ends where the next starts.
    const forward = ring % 2 === 1;
    let run = [];
    for (let step = 0; step <= steps; step += 1) {
      const theta = ((forward ? step : steps - step) * 2 * Math.PI) / steps;
      const x = center[0] + a * rho * Math.cos(theta);
      const y = center[1] + b * rho * Math.sin(theta);
      const sample = sampleField(field, x, y);
      const i = Math.max(0, Math.min(field.nx - 1, Math.round((x - field.x0) / field.dx)));
      const j = Math.max(0, Math.min(field.ny - 1, Math.round((y - field.y0) / field.dy)));
      // Only the gentle surface, and only where this pass has that much left
      // to take off: the steep surface is cut by the contours.
      const keep = sample.hit && sample.n && sample.n[2] >= gentle && (extra === null || rooms[j * field.nx + i] + 1e-6 >= extra);
      if (keep) {
        const tangent = [-Math.sin(theta) * a * (forward ? 1 : -1), Math.cos(theta) * b * (forward ? 1 : -1)];
        const length = Math.hypot(tangent[0], tangent[1]) || 1;
        run.push({
          x: x + sample.n[0] * (extra || 0),
          y: y + sample.n[1] * (extra || 0),
          surface: sample.z + sample.n[2] * (extra || 0),
          n: sample.n,
          feed: [tangent[0] / length, tangent[1] / length, 0],
          ...(extra === null ? { maxOffset } : { stand: true }),
        });
      } else if (run.length) {
        if (run.length > 1) passes.push(run);
        run = [];
      }
    }
    if (run.length > 1) passes.push(run);
  }
  return passes;
}

// A pass cut in shells, in pieces: each where at least `extra` is left.
function splitByRoom(pass, extra) {
  const pieces = [];
  let run = [];
  for (const drive of pass) {
    if (drive.room + 1e-6 >= extra) run.push(drive);
    else if (run.length) {
      pieces.push(run);
      run = [];
    }
  }
  if (run.length) pieces.push(run);
  return pieces;
}

export async function simultaneous({ backend, tool, setup, params, machine, model, onProgress = () => {} }) {
  const stepover = positive(params.stepover, "Stepover");
  const spacing = positive(params.pointSpacing, "Point spacing");
  if (!model || !model.positions) throw new Error("The model's triangles are not loaded, so its whole surface cannot be sampled.");
  const stepdown = params.stepdown === undefined || params.stepdown === "" ? 0 : positive(params.stepdown, "Depth per pass");
  const crossover = Math.min(89, Math.max(5, Number(params.crossoverAngle) || 45));
  const rotary = machine && machine.chain && machine.chain.length;
  // Without rotaries the tool stays upright and reaches what a vertical
  // cutter can; the clearance check drops the rest.
  const limit = rotary ? tiltRange(machine)[1] + 0.5 : 80;
  const bounds = setup.model;
  const center = Array.isArray(params.center) && params.center.length === 2 ? params.center.map(Number) : [(bounds.min[0] + bounds.max[0]) / 2, (bounds.min[1] + bounds.max[1]) / 2];
  const stockLeave = Math.max(0, Number(params.stockLeave) || 0);
  const restMaterial = Math.max(0, Number(params.restMaterial) || 0);
  const gentle = Math.cos((crossover * Math.PI) / 180);
  const [ox, oy, oz] = setup.origin;
  // A ball tip touches the surface at its point however the tool is held.
  // So where it rests further above a drive than a hair, something else is
  // in the way along the axis; and faces leaning past what the machine can
  // lean on can still be cut, the tool tilted from the surface by up to
  // `reach`, every point checked for clearance like any other.
  const round = tool.type === "ball" || tool.type === "taperball" || tool.type === "bull";
  const maxOffset = round ? Math.max(0.05, 0.5 * stepover) : Infinity;
  const reach = round ? (params.reachUnder === undefined || params.reachUnder === "" ? 30 : Math.min(80, Math.max(0, Number(params.reachUnder)))) : 0;

  onProgress(0.02, "Sorting the surface by how it leans");
  const { steep, pastLean, pastShare } = classifyTriangles(model.positions, crossover, limit, reach);
  const levels = planLevels(model.positions, steep, bounds.max[2] + oz, bounds.min[2] + oz, stepover);

  // The surface is read once, for every pass in depth alike: the lattice
  // the rings follow, the contours of every height, and what there is left
  // to come off at each of their points.
  onProgress(0.06, "Reading the surface");
  const zTop = Math.max(bounds.max[2], setup.stock.max[2]) + 1;
  const smoothing = Number(params.normalSmoothing) > 0 ? Number(params.normalSmoothing) : Math.min(3, Math.max(0.5, 2 * tool.radius));
  const field = await surfaceField(backend, { spacing: Math.min(0.5, Math.max(0.1, Math.min(spacing, stepover) / 2)), zTop, smoothing, bounds });
  const lines = levels.map((level) => crossSection(model.positions, model.normals, level.triangles, level.z, setup.origin).filter((line) => line.p.length > 1));
  onProgress(0.14, "Measuring what is left to come off");
  const asked = [];
  const spans = [];
  let contourPoints = 0;
  for (const open of lines) {
    for (const line of open) {
      spans.push([line, contourPoints, line.p.length]);
      for (let k = 0; k < line.p.length; k += 1) {
        asked.push({ p: [line.p[k][0], line.p[k][1], line.z], n: line.n[k] });
        contourPoints += 1;
      }
    }
  }
  const cells = [];
  for (let at = 0; at < field.z.length; at += 1) {
    if (!Number.isFinite(field.z[at])) continue;
    cells.push(at);
    asked.push({ p: [field.x0 + (at % field.nx) * field.dx, field.y0 + Math.floor(at / field.nx) * field.dy, field.z[at]], n: [field.n[at * 3], field.n[at * 3 + 1], field.n[at * 3 + 2]] });
  }
  const rooms = await roomsAt(asked, backend, setup);
  for (const [line, start, count] of spans) line.room = rooms.subarray(start, start + count);
  const fieldRoom = new Float32Array(field.z.length);
  cells.forEach((cell, at) => {
    fieldRoom[cell] = rooms[contourPoints + at];
  });

  // How deep to go in each pass. Without a depth the one pass goes straight
  // to the surface, as after roughing. With one, the passes step down to the
  // surface from the outside, each cutting only where that much is left.
  let shells = [null];
  if (stepdown > 0) {
    // The most there is to come off anywhere the passes go.
    let most = 0;
    for (const value of rooms) most = Math.max(most, value);
    shells = most > 1e-6 ? [] : [stockLeave > 0 ? stockLeave : null];
    for (let extra = most; most > 1e-6 && extra > stockLeave + 1e-9; extra -= stepdown) shells.push(extra);
    if (most > 1e-6) shells.push(stockLeave);
  }

  const passes = [];
  let enter = null;
  // Passes cut in depth lie over those of the pass before, and not over one
  // another, so the stock is asked about them a pass in depth at a time.
  const finish = (piece, layer) => {
    const chunks = [];
    if (restMaterial > 0 && backend.stockTop) {
      let run = [];
      for (const p of piece) {
        if (backend.stockRemaining(p.x, p.y, p.surface) > restMaterial) run.push(p);
        else {
          if (run.length > 1) chunks.push(run);
          run = [];
        }
      }
      if (run.length > 1) chunks.push(run);
    } else {
      chunks.push(piece);
    }
    for (const chunk of chunks) {
      chunk.layer = layer;
      passes.push(chunk);
      const last = chunk[chunk.length - 1];
      enter = [last.x, last.y, last.surface];
    }
  };
  for (let shell = 0; shell < shells.length; shell += 1) {
    const extra = shells[shell];
    onProgress((0.2 + 0.8 * shell) / shells.length, shell ? `Pass ${shell + 1} of ${shells.length}` : "Laying out the passes");
    // The rings first, from the middle of the part out.
    for (const pass of ringPasses(setup, stepover, spacing, center, gentle, extra, maxOffset, field, fieldRoom)) if (pass.length > 1) finish(pass, shell);
    // Then the contours, from the top down, each starting where it is
    // nearest to where the last one ended, and each turning the other way
    // from the one before.
    let forward = true;
    for (let index = 0; index < levels.length; index += 1) {
      const open = lines[index].slice();
      for (;;) {
        let choice = -1;
        let best = Infinity;
        for (let k = 0; k < open.length; k += 1) {
          const line = open[k];
          if (!line) continue;
          // The nearest point of the line to where the last pass ended.
          let d = Infinity;
          if (enter) {
            if (line.closed) {
              for (const p of line.p) d = Math.min(d, Math.hypot(p[0] - enter[0], p[1] - enter[1]));
            } else {
              const ends = [line.p[0], line.p[line.p.length - 1]];
              d = Math.min(...ends.map((p) => Math.hypot(p[0] - enter[0], p[1] - enter[1])));
            }
          } else {
            d = 0;
          }
          if (d < best) {
            best = d;
            choice = k;
          }
        }
        if (choice < 0) break;
        const line = open[choice];
        open[choice] = null;
        if (line.closed) forward = !forward;
        const pass = lineDrives(line, spacing, enter, extra, maxOffset, forward, line.room);
        for (const piece of extra === null ? [pass] : splitByRoom(pass, extra)) if (piece.length > 1) finish(piece, shell);
      }
      if (index % 25 === 0) onProgress((0.2 + 0.8 * (shell + (index + 1) / levels.length)) / shells.length, `Contours: height ${index + 1} of ${levels.length}`);
    }
  }
  onProgress(1, "Done");
  if (!passes.length) {
    throw new Error(`No toolpath: of the model's faces, ${pastLean} are steeper than the machine can lean on and nothing else was left to cut. Widen the machine's B range or use a fixed direction under Tool axis.`);
  }
  // Faces that point down further than the machine can reach are undercuts
  // to it: they are left as the operations before cut them.
  const warnings = [];
  if (pastLean) {
    const letters = machine.chain.map((axis) => axis.letter).join("/");
    const how = reach ? `even with the tool tilted ${reach}° from the surface` : "with the tool along the surface";
    const reachText = rotary ? `further than ${letters} can lean under them ${how}` : `out of reach of the upright tool ${how}`;
    warnings.push(`${pastLean.toLocaleString("en-US")} faces, ${Math.round(pastShare * 100)} % of the surface, face down, ${reachText}. They are undercuts in this set-up: left as the operations before cut them, and finished only with the part held another way.`);
  }
  return { passes, info: { Heights: levels.length, Passes: passes.length, "Passes in depth": shells.length, ...(reach ? { "Reach under overhangs": reach } : {}) }, warnings };
}
