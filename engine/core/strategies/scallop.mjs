// Constant scallop and pencil finishing, both read off the tool's own
// surface: the height its tip rests at over every point of a grid, the tool
// upright.
//
// Constant scallop: passes one stepover apart measured along that surface
// rather than in plan, so slopes get the same ridge as flats. The distance
// in from every edge is found over the surface, and the passes are its
// contours.
//
// Pencil: where the tool touches two faces at once its surface has a crease.
// The creases are found, thinned to lines, and followed.

import { contourLoops, resample, smooth, length } from "../contour.mjs";
import { grownTool, stepoverForScallop, toolShape } from "../tool.mjs";

const positive = (value, name) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
};
const MOST_NODES = 1.5e6;

export const SCALLOP_DEFAULTS = { strategy: "scallop", stepover: 0.3, scallop: "", pointSpacing: 0.4, order: "inward", direction: "climb", steepest: 75 };
export const PENCIL_DEFAULTS = { strategy: "pencil", pointSpacing: 0.3, cornerAngle: 20, shortest: 2, sidePasses: 0, stepover: 0.3 };

// The tip's height on a grid over the model and `margin` round it, NaN where
// the tool meets nothing. `at` asks it at any points [[x, y], ...].
async function tipSurface({ backend, tool, params, pitch, margin }) {
  const bounds = backend.bounds;
  const width = bounds.max[0] - bounds.min[0] + 2 * margin;
  const depth = bounds.max[1] - bounds.min[1] + 2 * margin;
  const h = Math.max(pitch, Math.sqrt((width * depth) / MOST_NODES));
  const nx = Math.ceil(width / h) + 1;
  const ny = Math.ceil(depth / h) + 1;
  const x0 = bounds.min[0] - margin;
  const y0 = bounds.min[1] - margin;
  const shape = toolShape(grownTool(tool, Math.max(0, Number(params.stockLeave) || 0)));
  const from = bounds.min[2] - tool.diameter - 1;
  const at = async (points) => {
    if (!points.length) return new Float32Array(0);
    const rows = new Float32Array(points.length * 6);
    points.forEach((p, k) => rows.set([p[0], p[1], from, 0, 0, 1], k * 6));
    return (await backend.drop(shape, rows)).z.map((value) => value + from);
  };
  const rows = new Float32Array(nx * ny * 6);
  for (let k = 0; k < nx * ny; k += 1) rows.set([x0 + (k % nx) * h, y0 + Math.floor(k / nx) * h, from, 0, 0, 1], k * 6);
  const z = (await backend.drop(shape, rows)).z.map((value) => value + from);
  return { x0, y0, h, nx, ny, z, at };
}

const drivesOf = (points, heights) => points.map((p, k) => {
  const a = points[Math.max(0, k - 1)];
  const b = points[Math.min(points.length - 1, k + 1)];
  const run = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return { x: p[0], y: p[1], surface: heights[k], n: null, feed: [(b[0] - a[0]) / run, (b[1] - a[1]) / run, 0] };
});

// Distance along a height grid from the edge of what is open, for every open
// node: shortest ways over 32 directions, at most 1.4 % long, so contours of
// it are never further apart than asked.
export function surfaceDistance({ z, nx, ny, h }, open, steepest) {
  const rise = Math.tan((steepest * Math.PI) / 180) * h;
  const out = new Float32Array(nx * ny).fill(-Infinity);
  const steps = [];
  for (let b = -3; b <= 3; b += 1) {
    for (let a = -3; a <= 3; a += 1) {
      const [p, q] = [Math.abs(a), Math.abs(b)].sort((m, n) => m - n);
      if (!((p === 0 && q === 1) || (p === 1 && q >= 1) || (p === 2 && q === 3))) continue;
      const via = [];
      for (let s = 1; s < q; s += 1) via.push(Math.round((b * s) / q) * nx + Math.round((a * s) / q));
      steps.push({ a, b, plan: Math.hypot(a, b) * h, jump: b * nx + a, via, most: rise * Math.hypot(a, b) });
    }
  }
  // A binary heap of [distance, node].
  const keys = [];
  const nodes = [];
  const swap = (a, b) => {
    [keys[a], keys[b]] = [keys[b], keys[a]];
    [nodes[a], nodes[b]] = [nodes[b], nodes[a]];
  };
  const push = (key, value) => {
    keys.push(key);
    nodes.push(value);
    let at = keys.length - 1;
    while (at > 0) {
      const up = (at - 1) >> 1;
      if (keys[up] <= keys[at]) break;
      swap(up, at);
      at = up;
    }
  };
  const pop = () => {
    const top = [keys[0], nodes[0]];
    const key = keys.pop();
    const value = nodes.pop();
    if (keys.length) {
      keys[0] = key;
      nodes[0] = value;
      let at = 0;
      for (;;) {
        let low = 2 * at + 1;
        if (low >= keys.length) break;
        if (low + 1 < keys.length && keys[low + 1] < keys[low]) low += 1;
        if (keys[at] <= keys[low]) break;
        swap(at, low);
        at = low;
      }
    }
    return top;
  };
  for (let k = 0; k < open.length; k += 1) if (open[k]) out[k] = Infinity;
  for (let k = 0; k < open.length; k += 1) {
    if (!open[k]) continue;
    const i = k % nx;
    if (i === 0 || i === nx - 1 || k < nx || k >= nx * (ny - 1) || !open[k - 1] || !open[k + 1] || !open[k - nx] || !open[k + nx]) {
      out[k] = 0;
      push(0, k);
    }
  }
  while (keys.length) {
    const [distance, k] = pop();
    if (distance > out[k]) continue;
    const i = k % nx;
    const j = (k - i) / nx;
    for (const step of steps) {
      if (i + step.a < 0 || i + step.a >= nx || j + step.b < 0 || j + step.b >= ny) continue;
      const to = k + step.jump;
      if (!open[to] || step.via.some((v) => !open[k + v])) continue;
      const up = z[to] - z[k];
      if (Math.abs(up) > step.most) continue;
      const next = distance + Math.hypot(step.plan, up);
      if (next < out[to] - 1e-6) {
        out[to] = next;
        push(next, to);
      }
    }
  }
  return out;
}

export async function scallop({ backend, tool, params, onProgress = () => {} }) {
  const asked = Number(params.scallop) > 0 ? Number(params.scallop) : 0;
  if (!["ball", "bull", "taperball"].includes(tool.type)) throw new Error("Constant scallop needs a tool with a round end: ball, bull nose or tapered ball.");
  const stepover = asked ? stepoverForScallop(tool, asked) : positive(params.stepover, "Stepover");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const steepest = positive(params.steepest, "Steepest surface");
  onProgress(0, "Measuring the surface");
  const surface = await tipSurface({ backend, tool, params, pitch: Math.min(0.4, Math.max(0.06, Math.min(stepover, spacing) / 2)), margin: tool.radius + 0.5 });
  const { x0, y0, h, nx, ny, z } = surface;
  const bounds = backend.bounds;
  // Open: where the tool rests on the model on no steeper a slope than asked.
  // Next to anything steeper is closed as well, so that no pass between two
  // open nodes cuts across the foot of a wall.
  const rise = Math.tan((steepest * Math.PI) / 180) * h;
  const over = await backend.heightField({ x0, y0, zTop: bounds.max[2] + 1, dx: h, dy: h, nx, ny });
  const open = new Uint8Array(nx * ny);
  for (let j = 1; j < ny - 1; j += 1) {
    for (let i = 1; i < nx - 1; i += 1) {
      const k = j * nx + i;
      if (!Number.isFinite(z[k])) continue;
      const step = (n) => (Number.isFinite(z[n]) ? Math.abs(z[n] - z[k]) : 0);
      if (Math.hypot(Math.max(step(k - 1), step(k + 1)), Math.max(step(k - nx), step(k + nx))) > rise) continue;
      if (!Number.isFinite(over.z[k])) {
        // Beside the model only while the tool still touches a face that
        // slopes as it does; past that it is rolling round the edge.
        const slope = (a, b) => (Number.isFinite(z[a]) && Number.isFinite(z[b]) ? (z[a] - z[b]) / (2 * h) : NaN);
        const sx = slope(k + 1, k - 1);
        const sy = slope(k + nx, k - nx);
        const steep = Math.hypot(sx, sy);
        if (!(steep > 1e-3)) continue;
        const round = (tool.type === "bull" ? tool.radius : tool.tipRadius || tool.radius) * (tool.type === "bull" ? 1 : steep / Math.hypot(1, steep));
        const height = (extra) => {
          const u = i + ((sx / steep) * (round + extra)) / h;
          const v = j + ((sy / steep) * (round + extra)) / h;
          const [a, b] = [Math.floor(u), Math.floor(v)];
          if (a < 0 || b < 0 || a + 1 >= nx || b + 1 >= ny) return NaN;
          const at = b * nx + a;
          const [s, t] = [u - a, v - b];
          return (over.z[at] * (1 - s) + over.z[at + 1] * s) * (1 - t) + (over.z[at + nx] * (1 - s) + over.z[at + nx + 1] * s) * t;
        };
        const face = (height(4.5 * h) - height(1.5 * h)) / (3 * h);
        if (!Number.isFinite(face) || Math.abs(Math.atan(face) - Math.atan(steep)) > 0.35) continue;
      }
      open[k] = 1;
    }
  }
  onProgress(0.4, "Measuring along the surface");
  const distance = surfaceDistance(surface, open, steepest);
  let far = 0;
  for (const value of distance) if (Number.isFinite(value) && value > far) far = value;
  for (let k = 0; k < distance.length; k += 1) if (distance[k] === Infinity) distance[k] = -Infinity;
  onProgress(0.6, "Laying the passes");
  const inward = params.order !== "outward";
  const climb = params.direction !== "conventional";
  // Climb keeps the uncut stock on the right with a clockwise spindle.
  const uncutRight = climb === (params.spindleDirection !== "ccw");
  const valueAt = (x, y) => {
    const i = Math.round((x - x0) / h);
    const j = Math.round((y - y0) / h);
    return i < 0 || j < 0 || i >= nx || j >= ny ? -Infinity : distance[j * nx + i];
  };
  const levels = [];
  for (let level = 1e-4; level < far; level += stepover) {
    levels.push(contourLoops(distance, nx, ny, x0, y0, h, h, level).filter((loop) => length(loop.points, loop.closed) > Math.min(2 * h, stepover)).map((loop) => {
      let points = smooth(resample(loop.points, spacing, loop.closed), 2, loop.closed);
      if (points.length < 2) return null;
      // Which side is further in, told by most of the points.
      let right = 0;
      for (let k = 1; k < points.length; k += 1) {
        const [dx, dy] = [points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]];
        const run = Math.hypot(dx, dy) || 1;
        const [mx, my] = [(points[k][0] + points[k - 1][0]) / 2, (points[k][1] + points[k - 1][1]) / 2];
        const reach = 1.5 * h;
        right += Math.sign(valueAt(mx + (dy / run) * reach, my - (dx / run) * reach) - valueAt(mx - (dy / run) * reach, my + (dx / run) * reach)) || 0;
      }
      if (right > 0 !== (inward ? uncutRight : !uncutRight)) points = points.reverse();
      return { points, closed: loop.closed, inner: [] };
    }).filter(Boolean));
  }
  // Each loop belongs to the nearest one outside it, and is cut with it, so
  // that one hill is finished before the next.
  const gap = (point, loop) => loop.points.reduce((best, p) => Math.min(best, Math.hypot(p[0] - point[0], p[1] - point[1])), Infinity);
  const roots = [];
  levels.forEach((loops, at) => {
    for (const loop of loops) {
      let parent = null;
      let best = 3 * stepover;
      for (const other of at ? levels[at - 1] : []) {
        const d = gap(loop.points[0], other);
        if (d < best) {
          best = d;
          parent = other;
        }
      }
      (parent ? parent.inner : roots).push(loop);
    }
  });
  const order = [];
  const waiting = roots.slice().reverse();
  while (waiting.length) {
    const loop = waiting.pop();
    order.push(loop);
    waiting.push(...loop.inner);
  }
  if (!inward) order.reverse();
  const lines = [];
  let last = null;
  for (const { points, closed } of order) {
    let line = points;
    if (closed) {
      // Begin where the pass before ended, and close the ring.
      let start = 0;
      if (last) points.forEach((p, k) => {
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) < Math.hypot(points[start][0] - last[0], points[start][1] - last[1])) start = k;
      });
      line = [...points.slice(start), ...points.slice(0, start), points[start]];
    }
    last = line[line.length - 1];
    lines.push(line);
  }
  const heights = await surface.at(lines.flat());
  const restMaterial = Math.max(0, Number(params.restMaterial) || 0);
  const passes = [];
  let at = 0;
  for (const line of lines) {
    let run = [];
    let tops = [];
    const flush = () => {
      if (run.length > 1) passes.push(drivesOf(run, tops));
      run = [];
      tops = [];
    };
    for (const p of line) {
      const top = heights[at];
      at += 1;
      if (!Number.isFinite(top) || (restMaterial > 0 && backend.stockTop && backend.stockRemaining(p[0], p[1], top) <= restMaterial)) {
        flush();
        continue;
      }
      run.push(p);
      tops.push(top);
    }
    flush();
  }
  onProgress(1, "Done");
  if (!passes.length) throw new Error("No toolpath: nothing on the model is gentle enough for these settings. Walls are for Waterline finish.");
  return { passes, info: { Passes: passes.length, "Stepover along the surface": `${stepover.toFixed(3)} mm` }, warnings: h > stepover ? [`The part is so large that its surface is measured every ${h.toFixed(2)} mm, coarser than the stepover: passes may stand unevenly.`] : [] };
}

// A mask thinned to lines one node wide (Zhang and Suen).
export function thin(mask, nx, ny) {
  let live = [];
  for (let k = 0; k < mask.length; k += 1) {
    const i = k % nx;
    if (mask[k] && (i === 0 || i === nx - 1 || k < nx || k >= nx * (ny - 1))) mask[k] = 0;
    if (mask[k]) live.push(k);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const half of [0, 1]) {
      const gone = live.filter((k) => {
        const p = [k - nx, k - nx + 1, k + 1, k + nx + 1, k + nx, k + nx - 1, k - 1, k - nx - 1].map((n) => mask[n]);
        const count = p.reduce((sum, value) => sum + value, 0);
        if (count < 2 || count > 6) return false;
        let turns = 0;
        for (let s = 0; s < 8; s += 1) if (!p[s] && p[(s + 1) % 8]) turns += 1;
        if (turns !== 1) return false;
        return half ? !(p[0] && p[2] && p[6]) && !(p[0] && p[4] && p[6]) : !(p[0] && p[2] && p[4]) && !(p[2] && p[4] && p[6]);
      });
      if (!gone.length) continue;
      changed = true;
      for (const k of gone) mask[k] = 0;
      live = live.filter((k) => mask[k]);
    }
  }
  return live;
}

// The lines of a thinned mask as lists of nodes; `closed` where one comes
// back to its start.
export function traceLines(mask, nx) {
  const around = (k) => {
    const straight = [k - nx, k + 1, k + nx, k - 1].filter((n) => mask[n]);
    // A diagonal only where no straight step goes the same way round.
    const slant = [[-nx + 1, -nx, 1], [nx + 1, nx, 1], [nx - 1, nx, -1], [-nx - 1, -nx, -1]].filter(([d, a, b]) => mask[k + d] && !mask[k + a] && !mask[k + b]).map(([d]) => k + d);
    return [...straight, ...slant];
  };
  const nodes = [];
  for (let k = 0; k < mask.length; k += 1) if (mask[k]) nodes.push(k);
  const used = new Set();
  const key = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const lines = [];
  const walk = (start) => {
    for (const first of around(start)) {
      if (used.has(key(start, first))) continue;
      const line = [start];
      let before = start;
      let at = first;
      used.add(key(start, first));
      for (;;) {
        line.push(at);
        const ways = around(at);
        if (at === start || ways.length !== 2) break;
        const next = ways[0] === before ? ways[1] : ways[0];
        if (used.has(key(at, next))) break;
        used.add(key(at, next));
        before = at;
        at = next;
      }
      lines.push({ nodes: line, closed: at === start });
    }
  };
  for (const k of nodes) if (around(k).length !== 2) walk(k);
  for (const k of nodes) walk(k);
  return lines;
}

export async function pencil({ backend, tool, params, onProgress = () => {} }) {
  const spacing = positive(params.pointSpacing, "Point spacing");
  const corner = (positive(params.cornerAngle, "Sharpest angle left alone") * Math.PI) / 180;
  const shortest = Math.max(0, Number(params.shortest) || 0);
  const sidePasses = Math.max(0, Math.round(Number(params.sidePasses) || 0));
  const stepover = sidePasses ? positive(params.stepover, "Stepover") : 0;
  onProgress(0, "Measuring the surface");
  const surface = await tipSurface({ backend, tool, params, pitch: Math.min(0.25, Math.max(0.05, Math.min(spacing / 2, tool.radius / 12))), margin: 1 });
  const { x0, y0, h, nx, ny, z } = surface;
  onProgress(0.4, "Finding the inside corners");
  const mask = new Uint8Array(nx * ny);
  const span = 2;
  const ways = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (let j = span; j < ny - span; j += 1) {
    for (let i = span; i < nx - span; i += 1) {
      const k = j * nx + i;
      if (!Number.isFinite(z[k])) continue;
      for (const [a, b] of ways) {
        const reach = span * h * Math.hypot(a, b);
        const one = z[k + span * (b * nx + a)];
        const two = z[k - span * (b * nx + a)];
        if (!Number.isFinite(one) || !Number.isFinite(two)) continue;
        // How far the surface turns up here, from one side to the other.
        if (Math.atan((one - z[k]) / reach) + Math.atan((two - z[k]) / reach) > corner) {
          mask[k] = 1;
          break;
        }
      }
    }
  }
  thin(mask, nx, ny);
  const lines = traceLines(mask, nx).map((line) => ({ ...line, points: line.nodes.map((k) => [x0 + (k % nx) * h, y0 + Math.floor(k / nx) * h]) })).filter((line) => length(line.points) >= Math.max(shortest, 2 * h));
  // Smoothed, but never up onto the wall beside: a point that would rest
  // higher than its node did goes back to the node.
  const smoothed = lines.map((line) => (line.closed ? (() => {
    const ring = smooth(line.points.slice(0, -1), 4, true);
    return [...ring, ring[0]];
  })() : smooth(line.points, 4, false)));
  const rest = await surface.at(smoothed.flat());
  let at = 0;
  const centres = lines.map((line, l) => {
    const points = line.points.map((p, k) => {
      const top = rest[at];
      at += 1;
      return Number.isFinite(top) && top <= z[line.nodes[k]] + h ? smoothed[l][k] : p;
    });
    const every = Math.max(1, Math.round(spacing / h));
    return points.filter((p, k) => k % every === 0 || k === points.length - 1);
  });
  // The furthest line to either side first, the corner itself last.
  const wanted = [];
  centres.forEach((points) => {
    for (let away = sidePasses; away >= 1; away -= 1) {
      for (const side of [1, -1]) {
        wanted.push({ away: away * stepover, points: points.map((p, k) => {
          const a = points[Math.max(0, k - 1)];
          const b = points[Math.min(points.length - 1, k + 1)];
          const run = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
          return [p[0] - (side * away * stepover * (b[1] - a[1])) / run, p[1] + (side * away * stepover * (b[0] - a[0])) / run];
        }), centre: points });
      }
    }
    wanted.push({ away: 0, points, centre: points });
  });
  const heights = await surface.at(wanted.flatMap((line) => line.points));
  const middle = await surface.at(wanted.flatMap((line) => line.centre));
  const passes = [];
  at = 0;
  for (const line of wanted) {
    let run = [];
    let tops = [];
    const flush = () => {
      if (run.length > 1) passes.push(drivesOf(run, tops));
      run = [];
      tops = [];
    };
    for (const p of line.points) {
      const top = heights[at];
      // Up a wall next to the corner there is nothing to clean.
      if (Number.isFinite(top) && (line.away === 0 || top - middle[at] <= 4 * line.away)) {
        run.push(p);
        tops.push(top);
      } else flush();
      at += 1;
    }
    flush();
  }
  onProgress(1, "Done");
  if (!passes.length) throw new Error("No toolpath: the tool finds no inside corner it touches on both sides. The corners may be rounder than the tool, or gentler than the angle set.");
  return { passes, info: { Corners: centres.length }, warnings: [] };
}
