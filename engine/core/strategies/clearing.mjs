// Adaptive and spiral roughing: the stock comes off in layers from above, as
// in roughing.mjs, but not in straight rows.
//
// Spiral: one spiral from outside the stock in towards its middle on every
// layer, broken only where the model stands in the way, then once round the
// model for what the spiral left beside it.
//
// Adaptive: the way is found step by step on a grid of the layer. Each step
// is turned so that the cutter bites off no more than the asked width, with
// the uncut stock kept on one side, so it is never buried in a full slot.
// Where a layer has no open side left to start from, the tool goes down a
// helix first.

import { grownTool, toolShape } from "../tool.mjs";
import { contourLoops, resample, smooth } from "../contour.mjs";
import { widenedStock } from "./roughing.mjs";

const positive = (value, name) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
};
const nonNegative = (value, name) => {
  if (value === undefined || value === "") return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be zero or a positive number.`);
  return number;
};

const SHARED = {
  stepdown: 2,
  pointSpacing: 1,
  direction: "climb",
  stockLeave: 0.3,
  axialLeave: 0.15,
  rampFeed: 50,
  fromStockTop: true,
};
export const ADAPTIVE_DEFAULTS = { strategy: "adaptive", ...SHARED, stepdown: 4, stepover: 1.5, helixAngle: 3 };
export const SPIRAL_ROUGHING_DEFAULTS = { strategy: "spiralrough", ...SHARED, stepover: 3, rampLength: 6 };

// Distance from every node of a grid to the nearest node where mask is 1, in
// nodes (Felzenszwalb and Huttenlocher: rows, then columns).
export function distanceTo(mask, nx, ny) {
  const FAR = 1e12;
  const out = new Float64Array(nx * ny);
  for (let k = 0; k < out.length; k += 1) out[k] = mask[k] ? 0 : FAR;
  const longest = Math.max(nx, ny);
  const f = new Float64Array(longest);
  const v = new Int32Array(longest);
  const z = new Float64Array(longest + 1);
  const pass = (count, start, step) => {
    for (let q = 0; q < count; q += 1) f[q] = out[start + q * step];
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < count; q += 1) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * (q - v[k]));
      while (s <= z[k]) {
        k -= 1;
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * (q - v[k]));
      }
      k += 1;
      v[k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < count; q += 1) {
      while (z[k + 1] < q) k += 1;
      out[start + q * step] = (q - v[k]) ** 2 + f[v[k]];
    }
  };
  for (let j = 0; j < ny; j += 1) pass(nx, j * nx, 1);
  for (let i = 0; i < nx; i += 1) pass(ny, i, nx);
  for (let k = 0; k < out.length; k += 1) out[k] = out[k] >= FAR / 2 ? Infinity : Math.sqrt(out[k]);
  return out;
}

// One layer cleared adaptively. grid: { x0, y0, h, nx, ny }; material and
// allowed: a byte per node, stock to come off and places the tool's centre
// may be. side: 1 keeps the uncut stock on the right of the way, -1 on its
// left. from: where the tool is, [x, y]. Changes `material` as it cuts.
// Returns the ways: { points: [[x, y], ...], helix: { x, y, radius } | null },
// the widest bite of any step in millimetres, and the nodes given up.
export function adaptiveLayer({ grid, material, allowed, radius, width, step, side = 1, from = null }) {
  const { x0, y0, h, nx, ny } = grid;
  const reach = Math.ceil(radius / h);
  const rows = [];
  for (let j = -reach - 1; j <= reach + 1; j += 1) rows.push(j);
  // Over each row of nodes under the cutter at (x, y): act(first, last).
  const under = (x, y, r, act) => {
    const top = Math.min(ny - 1, Math.floor((y + r - y0) / h));
    for (let j = Math.max(0, Math.ceil((y - r - y0) / h)); j <= top; j += 1) {
      const dy = y0 + j * h - y;
      const half = Math.sqrt(Math.max(0, r * r - dy * dy));
      const a = Math.max(0, Math.ceil((x - half - x0) / h));
      const b = Math.min(nx - 1, Math.floor((x + half - x0) / h));
      if (a <= b) act(j * nx + a, j * nx + b);
    }
  };
  // What the cutter would take at (x, y): all of it, and of that the part
  // that is worth going for (aim, below).
  const bite = (x, y) => {
    let count = 0;
    let aimed = 0;
    under(x, y, radius, (a, b) => {
      for (let k = a; k <= b; k += 1) {
        count += material[k];
        aimed += aim[k];
      }
    });
    return [count, aimed];
  };
  // What the way being made has cut, to put back if it is not worth making.
  let removed = [];
  const cut = (x, y, r = radius) => {
    let count = 0;
    let aimed = 0;
    under(x, y, r, (a, b) => {
      for (let k = a; k <= b; k += 1) {
        if (!material[k]) continue;
        removed.push(aim[k] ? k : -k - 1);
        count += 1;
        aimed += aim[k];
        material[k] = 0;
        aim[k] = 0;
      }
    });
    left -= aimed;
    return [count, aimed];
  };
  // All four nodes round the point, so that nothing between them is guessed.
  const may = (x, y) => {
    const i = Math.floor((x - x0) / h);
    const j = Math.floor((y - y0) / h);
    if (i < 0 || j < 0 || i + 1 >= nx || j + 1 >= ny) return false;
    const k = j * nx + i;
    return allowed[k] === 1 && allowed[k + 1] === 1 && allowed[k + nx] === 1 && allowed[k + nx + 1] === 1;
  };

  // What no allowed place reaches is the model's, or a smaller tool's: it
  // counts as stock where the cutter meets it, but is not gone after.
  const aim = new Uint8Array(material.length);
  const toAllowed = distanceTo(allowed, nx, ny);
  let left = 0;
  for (let k = 0; k < material.length; k += 1) {
    if (material[k] && toAllowed[k] * h <= radius - h) aim[k] = 1;
    left += aim[k];
  }
  const blocked = Uint8Array.from(allowed, (value) => (value ? 0 : 1));
  const room = distanceTo(blocked, nx, ny);

  const wanted = (width * step) / (h * h);
  const most = Math.max(2, wanted * 1.25);
  const ways = [];
  let widest = 0;
  let givenUp = 0;
  // Places a way was tried from and led nowhere: not tried again,
  // but once more, taking what it can get, when nowhere else is left.
  const tried = new Uint8Array(material.length);
  let bold = 0;
  let at = from || [x0, y0];
  const TURNS = [];
  for (let degrees = 0; degrees <= 150; degrees += degrees < 30 ? 5 : 10) TURNS.push((degrees * Math.PI) / 180);

  // From one place to another with the cutter clear of the stock throughout,
  // [[x, y], ...] in between; null when there is no such way, or a long one.
  const crossing = (a, b, toStock) => {
    const open = (x, y) => may(x, y) && toStock[Math.round((y - y0) / h) * nx + Math.round((x - x0) / h)] * h > radius - 0.75 * h;
    const straight = (p, q) => {
      const count = Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / (0.5 * h));
      for (let k = 1; k < count; k += 1) if (!open(p[0] + ((q[0] - p[0]) * k) / count, p[1] + ((q[1] - p[1]) * k) / count)) return false;
      return true;
    };
    const furthest = 8 * radius;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) > furthest) return null;
    let nodes = [a, b];
    if (!straight(a, b)) {
      const id = (p) => Math.round((p[1] - y0) / h) * nx + Math.round((p[0] - x0) / h);
      const [from, goal] = [id(a), id(b)];
      const before = new Map([[from, -1]]);
      let ring = [from];
      for (let far = 0; ring.length && !before.has(goal) && far * h < furthest; far += 1) {
        const next = [];
        for (const k of ring) {
          for (const n of [k - 1, k + 1, k - nx, k + nx, k - nx - 1, k - nx + 1, k + nx - 1, k + nx + 1]) {
            if (n < 0 || n >= nx * ny || before.has(n)) continue;
            if (n !== goal && !open(x0 + (n % nx) * h, y0 + Math.floor(n / nx) * h)) continue;
            before.set(n, k);
            next.push(n);
          }
        }
        ring = next;
      }
      if (!before.has(goal)) return null;
      const chain = [b];
      for (let k = before.get(goal); k !== -1 && k !== from; k = before.get(k)) chain.push([x0 + (k % nx) * h, y0 + Math.floor(k / nx) * h]);
      chain.push(a);
      chain.reverse();
      // Pulled straight wherever it can be.
      nodes = [chain[0]];
      for (let k = 0; k < chain.length - 1; ) {
        let far = Math.min(chain.length - 1, k + 60);
        while (far > k + 1 && !straight(chain[k], chain[far])) far -= 1;
        nodes.push(chain[far]);
        k = far;
      }
    }
    const out = [];
    for (let k = 1; k < nodes.length; k += 1) {
      const [p, q] = [nodes[k - 1], nodes[k]];
      const count = Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / step);
      for (let s = 1; s <= count; s += 1) if (k < nodes.length - 1 || s < count) out.push([p[0] + ((q[0] - p[0]) * s) / count, p[1] + ((q[1] - p[1]) * s) / count]);
    }
    return out;
  };

  // The way from a start on, cut as it goes: [x, y] and which way it sets off.
  const follow = (x, y, heading) => {
    const points = [[x, y]];
    let own = 0;
    let idle = 0;
    let taken = 0;
    cut(x, y);
    for (;;) {
      // The turn that bites most without biting too much: first towards the
      // stock or a little away; further away only when it must.
      let choice = null;
      const consider = (turn) => {
        const angle = heading + turn;
        const nxt = [x + step * Math.cos(angle), y + step * Math.sin(angle)];
        if (!may(nxt[0], nxt[1])) return;
        const [count, aimed] = bite(nxt[0], nxt[1]);
        if (count > most) return;
        // Straight on from there must not run in too deep either: a way that
        // turns at the stock for the most it can get is soon stuck in it.
        const steady = bold === 1 || bite(nxt[0] + 2 * step * Math.cos(angle), nxt[1] + 2 * step * Math.sin(angle))[0] <= 3 * most;
        if (!choice || (steady && !choice.steady) || (steady === choice.steady && aimed > choice.aimed)) choice = { angle, aimed, nxt, steady };
      };
      for (const turn of TURNS) {
        if (turn > 1.05) break;
        consider(-side * turn);
        if (turn > 0) consider(side * turn);
      }
      if (!choice) for (const turn of TURNS) if (turn > 1.05 && !choice) consider(side * turn);
      if (!choice) break;
      if (choice.aimed === 0) {
        if (idle >= 3) break;
        // Nothing within a step: on round towards the side the stock was on.
        const angle = heading - side * 0.35;
        const nxt = [x + step * Math.cos(angle), y + step * Math.sin(angle)];
        if (may(nxt[0], nxt[1]) && bite(nxt[0], nxt[1])[0] <= most) choice = { angle, aimed: 0, nxt };
      }
      heading = choice.angle;
      [x, y] = choice.nxt;
      points.push([x, y]);
      const [count, aimed] = cut(x, y);
      idle = aimed ? 0 : idle + 1;
      taken += aimed;
      own = Math.max(own, (count * h * h) / step);
    }
    // The last steps, after nothing worth having, lead nowhere.
    if (taken) points.length -= Math.min(idle, points.length - 1);
    const way = { points, taken, own, removed };
    removed = [];
    return way;
  };
  const putBack = (way) => {
    for (const k of way.removed) {
      material[k < 0 ? -k - 1 : k] = 1;
      if (k >= 0) {
        aim[k] = 1;
        left += 1;
      }
    }
  };
  const cutAgain = (way) => {
    for (const k of way.removed) {
      material[k < 0 ? -k - 1 : k] = 0;
      if (k >= 0) {
        aim[k] = 0;
        left -= 1;
      }
    }
  };
  // Along the stock from (x, y), with it on the side asked for.
  const alongStock = (x, y) => {
    let best = null;
    let close = Infinity;
    const span = reach + 4;
    const ci = Math.round((x - x0) / h);
    const cj = Math.round((y - y0) / h);
    for (let j = Math.max(0, cj - span); j <= Math.min(ny - 1, cj + span); j += 1) {
      for (let i = Math.max(0, ci - span); i <= Math.min(nx - 1, ci + span); i += 1) {
        if (!material[j * nx + i]) continue;
        const d = Math.hypot(i - ci, j - cj);
        if (d < close) {
          close = d;
          best = [i - ci, j - cj];
        }
      }
    }
    return Math.atan2(best[1], best[0]) + (side * Math.PI) / 2;
  };
  const place = (k) => [x0 + (k % nx) * h, y0 + Math.floor(k / nx) * h];

  while (left > 0) {
    // Places to start from: beside the stock, in the open.
    const toStock = distanceTo(material, nx, ny);
    const toAim = distanceTo(aim, nx, ny);
    const seeds = [];
    let nearest = -1;
    let nearestGap = Infinity;
    for (let k = 0; k < allowed.length; k += 1) {
      if (!allowed[k] || toStock[k] * h <= radius || toAim[k] * h > radius + 2 * h || tried[k] > bold) continue;
      const [x, y] = place(k);
      if (!may(x, y)) continue;
      const gap = Math.hypot(x - at[0], y - at[1]);
      if (gap < nearestGap) {
        nearestGap = gap;
        nearest = seeds.length;
      }
      seeds.push(k);
    }
    if (!seeds.length) {
      if (!bold) {
        bold = 1;
        continue;
      }
      // Shut in on every side: down a helix where there is most room. Only
      // for a body of stock, not for slivers left between the ways.
      const inside = distanceTo(Uint8Array.from(aim, (value) => (value ? 0 : 1)), nx, ny);
      let best = -1;
      for (let k = 0; k < allowed.length; k += 1) {
        if (allowed[k] && inside[k] * h >= 0.4 * radius && toStock[k] * h < radius && (best < 0 || room[k] > room[best])) best = k;
      }
      const turn = best < 0 ? 0 : Math.min(0.6 * radius, room[best] * h - 2 * h);
      if (!(turn >= 0.15 * radius)) {
        givenUp += left;
        break;
      }
      const [x, y] = place(best);
      cut(x, y, radius + turn);
      bold = 0;
      const way = follow(x + turn, y, (side * Math.PI) / 2);
      ways.push({ points: way.points, helix: { x, y, radius: turn } });
      widest = Math.max(widest, way.own);
      at = way.points[way.points.length - 1];
      continue;
    }
    // From the nearest; and where that does not lead far, from places all
    // round what is left as well, for the one that takes off most for its
    // length: a strip is cut along from one end, not across from the other.
    const starts = [seeds[nearest]];
    let way = null;
    let best = -Infinity;
    for (let n = 0; n < starts.length; n += 1) {
      const [x, y] = place(starts[n]);
      const own = follow(x, y, alongStock(x, y));
      putBack(own);
      const score = own.taken / (own.points.length * step + Math.hypot(x - at[0], y - at[1]) + radius);
      if (score > best) {
        best = score;
        way = own;
      }
      if (n === 0 && own.points.length * step < 12 * radius) for (let k = 0; k < 16; k += 1) starts.push(seeds[Math.floor(((k + 0.5) * seeds.length) / 16)]);
    }
    // A way that takes next to nothing is not worth going in for: that skin
    // stays for the finishing, and counts as stock for the ways after.
    if (way.taken * h * h < 0.03 * Math.PI * radius * radius) {
      for (const k of starts) {
        const i = k % nx;
        const j = Math.floor(k / nx);
        for (let b = Math.max(0, j - 2); b <= Math.min(ny - 1, j + 2); b += 1) for (let a = Math.max(0, i - 2); a <= Math.min(nx - 1, i + 2); a += 1) tried[b * nx + a] = bold + 1;
      }
      continue;
    }
    cutAgain(way);
    bold = 0;
    widest = Math.max(widest, way.own);
    // Not far off, and open all the way: over the cleared floor, as one way
    // with the last, rather than out and in again.
    const across = ways.length ? crossing(at, way.points[0], toStock) : null;
    if (across) ways[ways.length - 1].points.push(...across, ...way.points);
    else ways.push({ points: way.points, helix: null });
    at = way.points[way.points.length - 1];
  }
  return { ways, widest, givenUp };
}

export async function clearing({ backend, tool, setup, params, onProgress = () => {} }) {
  if (!backend.stock) throw new Error("Roughing needs the stock map, which could not be built.");
  const adaptive = params.strategy === "adaptive";
  const stepdown = positive(params.stepdown, "Stepdown");
  const stepover = positive(params.stepover, "Stepover");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const stockLeave = nonNegative(params.stockLeave, "Stock to leave");
  const axialLeave = nonNegative(params.axialLeave, "Axial stock to leave");
  const rampFeed = Math.min(100, positive(params.rampFeed, "Ramp feed")) / 100;
  if (stepdown > tool.flute) throw new Error(`The stepdown is deeper than the tool's ${tool.flute} mm of flute.`);
  if (stepover > (adaptive ? tool.radius : 2 * tool.radius)) throw new Error(adaptive ? "The width of cut must be at most half the tool's diameter." : "The stepover must be at most the tool's diameter.");
  const bounds = backend.bounds;
  const stock = setup.stock;
  const radius = tool.radius;
  const grown = toolShape(grownTool({ ...tool, shankDiameter: tool.shankDiameter + 2 * stockLeave, holderDiameter: tool.holderDiameter + 2 * stockLeave }, stockLeave));
  const top = params.fromStockTop !== false ? Math.max(stock.max[2], bounds.max[2]) : bounds.max[2];
  const bottom = bounds.min[2];
  const levels = [];
  for (let z = top - stepdown; z > bottom + 1e-6; z -= stepdown) levels.push(z);
  levels.push(bottom);
  if (levels.length > 1 && levels[levels.length - 2] - bottom < 0.35 * stepdown) levels.splice(levels.length - 2, 1);

  // Climb keeps the uncut stock on the right with a clockwise spindle.
  const side = (params.direction === "climb") === (params.spindleDirection !== "ccw") ? 1 : -1;
  const mayStand = async (points) => {
    if (!points.length) return [];
    const poses = new Float32Array(points.length * 6);
    points.forEach((p, k) => poses.set([p.x, p.y, p.minZ, 0, 0, 1], k * 6));
    return backend.free(grown, poses);
  };
  const drive = (x, y, z, floor, feed, slow = false) => ({ x, y, surface: floor, minZ: z, n: [0, 0, 1], feed: [...feed, 0], ...(slow ? { feedScale: rampFeed } : {}) });
  const wayAt = (points, k) => {
    const a = points[Math.max(0, k - 1)];
    const b = points[Math.min(points.length - 1, k + 1)];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
  };
  const passes = [];
  let widest = 0;
  let givenUp = 0;
  let helices = 0;
  // The pieces of a way where the tool may stand, checked at the very points
  // it goes to.
  const addPasses = async (list) => {
    const flat = list.flat();
    const ok = await mayStand(flat);
    let at = 0;
    for (const pass of list) {
      let run = [];
      for (const point of pass) {
        if (ok[at] === 1) run.push(point);
        else {
          if (run.length > 1) passes.push(run);
          run = [];
        }
        at += 1;
      }
      if (run.length > 1) passes.push(run);
    }
  };

  if (adaptive) {
    const h = Math.min(0.5, Math.max(0.05, radius / 16));
    const step = Math.min(spacing, Math.max(2 * h, 0.3 * radius));
    const margin = radius + 3 * h;
    const grid = { x0: stock.min[0] - margin, y0: stock.min[1] - margin, h, nx: Math.ceil((stock.max[0] - stock.min[0] + 2 * margin) / h) + 1, ny: Math.ceil((stock.max[1] - stock.min[1] + 2 * margin) / h) + 1 };
    if (grid.nx * grid.ny > 4e6) throw new Error("The stock is too large for adaptive roughing with a tool this small. Use a larger tool.");
    const helixAngle = (positive(params.helixAngle, "Helix angle") * Math.PI) / 180;
    let from = null;
    for (let index = 0; index < levels.length; index += 1) {
      const level = levels[index];
      const floor = level + axialLeave;
      onProgress(index / levels.length, `Layer ${index + 1} of ${levels.length}`);
      const nodes = grid.nx * grid.ny;
      const poses = new Float32Array(nodes * 6);
      const material = new Uint8Array(nodes);
      for (let k = 0; k < nodes; k += 1) {
        const x = grid.x0 + (k % grid.nx) * h;
        const y = grid.y0 + Math.floor(k / grid.nx) * h;
        poses.set([x, y, floor, 0, 0, 1], k * 6);
        const height = backend.stockHeightAt(x, y);
        material[k] = Number.isFinite(height) && height > floor + 1e-3 ? 1 : 0;
      }
      const allowed = await backend.free(grown, poses);
      const layer = adaptiveLayer({ grid, material, allowed, radius, width: stepover, step, side, from });
      widest = Math.max(widest, layer.widest);
      givenUp += layer.givenUp * h * h * stepdown;
      const list = [];
      const above = Math.min(top, (index ? levels[index - 1] : top) + (index ? axialLeave : 0));
      for (const way of layer.ways) {
        const points = smooth(way.points, 1, false);
        const pass = [];
        if (way.helix) {
          helices += 1;
          const { x, y, radius: r } = way.helix;
          const drop = above + 0.5 - floor;
          const turns = Math.max(1, drop / (2 * Math.PI * r * Math.tan(helixAngle)));
          const count = Math.ceil((turns * 2 * Math.PI * r) / Math.min(spacing, r / 2));
          // Down, then once round on the floor, ending where the way begins.
          const flat = Math.ceil((2 * Math.PI * r) / Math.min(spacing, r / 2));
          for (let k = -count; k <= flat; k += 1) {
            const angle = (side * 2 * Math.PI * (k - flat)) / flat;
            const z = floor + (k < 0 ? (drop * -k) / count : 0);
            pass.push(drive(x + r * Math.cos(angle), y + r * Math.sin(angle), z, floor, [-side * Math.sin(angle), side * Math.cos(angle)], true));
          }
        }
        points.forEach((p, k) => {
          if (k || !way.helix) pass.push(drive(p[0], p[1], floor, floor, wayAt(points, k)));
        });
        list.push(pass);
        from = way.points[way.points.length - 1];
      }
      await addPasses(list);
    }
  } else {
    const rampLength = nonNegative(params.rampLength, "Ramp length");
    const material = widenedStock(backend, radius);
    const [cx, cy] = [(stock.min[0] + stock.max[0]) / 2, (stock.min[1] + stock.max[1]) / 2];
    const rim = (stock.shape === "cylinder" ? stock.diameter / 2 : Math.hypot(stock.max[0] - cx, stock.max[1] - cy)) + radius;
    // From the rim in to the middle, a stepover nearer every turn.
    const spiral = [];
    for (let r = rim, angle = 0; r > 0; ) {
      spiral.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
      const turn = Math.min(0.35, spacing / Math.max(r, 0.5 * spacing));
      angle -= side * turn;
      r -= (stepover * turn) / (2 * Math.PI);
    }
    spiral.push([cx, cy]);
    // A grid to find the way round the model on.
    const margin = radius + 1;
    const [w, d] = [stock.max[0] - stock.min[0] + 2 * margin, stock.max[1] - stock.min[1] + 2 * margin];
    const h = Math.max(0.1, Math.min(0.5, radius / 12), Math.sqrt((w * d) / 1e6));
    const grid = { x0: stock.min[0] - margin, y0: stock.min[1] - margin, nx: Math.ceil(w / h) + 1, ny: Math.ceil(d / h) + 1 };
    const nodes = Array.from({ length: grid.nx * grid.ny }, (_, k) => ({ x: grid.x0 + (k % grid.nx) * h, y: grid.y0 + Math.floor(k / grid.nx) * h, minZ: 0 }));
    for (let index = 0; index < levels.length; index += 1) {
      const level = levels[index];
      const floor = level + axialLeave;
      onProgress(index / levels.length, `Layer ${index + 1} of ${levels.length}`);
      const points = spiral.map((p, k) => drive(p[0], p[1], floor, floor, wayAt(spiral, k)));
      const ok = await mayStand(points);
      const runs = [];
      let run = [];
      points.forEach((point, k) => {
        if (ok[k] === 1 && material(point.x, point.y) > floor + 1e-3) run.push(point);
        else {
          if (run.length > 1) runs.push(run);
          run = [];
        }
      });
      if (run.length > 1) runs.push(run);
      // A way that starts in stock comes down along its own first stretch,
      // backwards, then cuts it.
      const above = index ? levels[index - 1] + axialLeave : top;
      await addPasses(runs.map((own) => {
        if (!(rampLength > 0) || backend.stockRemaining(own[0].x, own[0].y, floor) <= 0.02) return own;
        const steps = Math.min(Math.ceil(rampLength / spacing), own.length - 1);
        const ramp = [];
        for (let k = steps; k >= 1; k -= 1) ramp.push(drive(own[k].x, own[k].y, floor + ((above - floor) * k) / steps, floor, [-own[k].feed[0], -own[k].feed[1]], true));
        return [...ramp, ...own];
      }));
      // Once round the model, starting where the spiral has been.
      for (const node of nodes) node.minZ = floor;
      const blocked = Uint8Array.from(await mayStand(nodes), (value) => (value === 1 ? 0 : 1));
      if (!blocked.includes(1)) continue;
      const room = distanceTo(blocked, grid.nx, grid.ny);
      const roomAt = (x, y) => room[Math.min(grid.ny - 1, Math.max(0, Math.round((y - grid.y0) / h))) * grid.nx + Math.min(grid.nx - 1, Math.max(0, Math.round((x - grid.x0) / h)))];
      const been = runs.flat();
      const rounds = [];
      for (const loop of contourLoops(room, grid.nx, grid.ny, grid.x0, grid.y0, h, h, 1.2)) {
        let line = smooth(resample(loop.points, spacing, loop.closed), 1, loop.closed);
        if (line.length < 3) continue;
        // The model on the side the uncut stock is to be on.
        let right = 0;
        for (let k = 1; k < line.length; k += 1) {
          const [dx, dy] = [line[k][0] - line[k - 1][0], line[k][1] - line[k - 1][1]];
          const run2 = (Math.hypot(dx, dy) || 1) / (2 * h);
          right += Math.sign(roomAt(line[k][0] - dy / run2, line[k][1] + dx / run2) - roomAt(line[k][0] + dy / run2, line[k][1] - dx / run2));
        }
        if (right > 0 !== side > 0) line = line.reverse();
        if (loop.closed) {
          let start = 0;
          let nearest = Infinity;
          line.forEach((p, k) => {
            for (const q of been) {
              const gap = Math.hypot(p[0] - q.x, p[1] - q.y);
              if (gap < nearest) {
                nearest = gap;
                start = k;
              }
            }
          });
          line = [...line.slice(start), ...line.slice(0, start), line[start]];
        }
        let part = [];
        line.forEach((p, k) => {
          if (material(p[0], p[1]) > floor + 1e-3) part.push(drive(p[0], p[1], floor, floor, wayAt(line, k)));
          else {
            if (part.length > 1) rounds.push(part);
            part = [];
          }
        });
        if (part.length > 1) rounds.push(part);
      }
      await addPasses(rounds);
    }
  }
  onProgress(1, "Done");
  if (!passes.length) throw new Error("No toolpath: the stock has nothing left for this tool to remove from above.");
  const info = { Layers: levels.length };
  const warnings = [];
  if (adaptive) {
    info["Widest cut"] = `${widest.toFixed(2)} mm of ${stepover} mm asked`;
    if (helices) info["Helix entries"] = helices;
    if (givenUp > 1) warnings.push(`About ${(givenUp / 1000).toFixed(2)} cm³ of stock is in places too tight for this tool to enter or follow, and is left standing. Use a smaller tool for it.`);
  }
  return { passes, info, warnings };
}
