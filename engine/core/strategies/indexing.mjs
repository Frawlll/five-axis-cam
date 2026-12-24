// Roughing from fixed directions, and the choice of them. The part is turned
// so the tool comes in along one direction, and layers square to the tool
// are cut in from the stock's far side along it, as far as the cutter can go
// before the model stops it or the parts of the tool wider than its cutting
// end would pass through stock left standing.
//
// Which directions is measured, not guessed. What the layers from above left
// is read from the stock cells onto a lattice laid across the tool: a
// millimetre or so over the face, the cells' own spacing along it. Each
// candidate direction is cut in the lattice, layer by layer as it would be
// cut for real, and what it takes off counted. The one that takes off the
// most goes first; then the best of the rest against what then remains, until
// a position would take off too little to be worth a retract and a turn.

import { PART } from "../cpu-geom.mjs";
import { recentered } from "../emit.mjs";
import { tiltRange, solveRotaries } from "../machine.mjs";
import { grownTool, toolShape } from "../tool.mjs";
import { cross, dot, normalize, rad } from "../vec.mjs";
import { passDirection, oneWayForward } from "./direction.mjs";

// The lattice is kept under this many nodes, coarsened over the face for a
// part too large to hold at a millimetre.
const MOST_NODES = 8e6;
// After the first round a candidate that would take off less than this share
// of what the best one does is not asked again: its share only falls.
const ALSO_RAN = 0.15;

// The directions tried, as unit tool axes (tip towards the holder): rings
// round the vertical, the outermost as flat as the machine can lean, with a
// direction towards each face of the stock and each corner of it. Only those
// the rotaries can reach.
export function candidateDirections(machine) {
  const chain = machine && machine.chain ? machine.chain : [];
  if (!chain.length) return [];
  const [, most] = tiltRange(machine);
  if (!(most >= 10)) return [];
  const out = [];
  const ring = (tilt, count, offset) => {
    for (let k = 0; k < count; k += 1) {
      const azimuth = rad(offset + (k * 360) / count);
      const lean = rad(tilt);
      out.push([Math.sin(lean) * Math.cos(azimuth), Math.sin(lean) * Math.sin(azimuth), Math.cos(lean)]);
    }
  };
  ring(most, 8, 0);
  if (most > 30) ring((2 * most) / 3, 8, 22.5);
  if (most > 60) ring(most / 3, 4, 45);
  return out.filter((axis) => solveRotaries(machine, axis).reachable);
}

// The two axes across a tool direction that span its layers.
export function acrossAxes(direction) {
  const helper = Math.abs(direction[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const p = normalize(cross(helper, direction));
  return [p, cross(direction, p)];
}

// The stock's material for one tool direction: nodes `s` millimetres apart
// across the face (u along p, v along q) and `h` along the tool (w), each
// holding whether material lies there. u, v and w are distances along p, q
// and the tool axis from where the stock begins along each.
class Lattice {
  constructor(direction, stock, s, h) {
    [this.p, this.q] = acrossAxes(direction);
    this.d = direction;
    this.h = h;
    const corners = [];
    for (const x of [stock.min[0], stock.max[0]]) for (const y of [stock.min[1], stock.max[1]]) for (const z of [stock.min[2], stock.max[2]]) corners.push([x, y, z]);
    const extent = (axis) => {
      let low = Infinity;
      let high = -Infinity;
      for (const corner of corners) {
        const at = dot(corner, axis);
        low = Math.min(low, at);
        high = Math.max(high, at);
      }
      return [low, high];
    };
    [this.u0, this.u1] = extent(this.p);
    [this.v0, this.v1] = extent(this.q);
    [this.w0, this.w1] = extent(direction);
    // Coarsened over the face until the whole lattice fits.
    this.s = s;
    for (;;) {
      this.nu = Math.ceil((this.u1 - this.u0) / this.s) + 2;
      this.nv = Math.ceil((this.v1 - this.v0) / this.s) + 2;
      this.nw = Math.ceil((this.w1 - this.w0) / h) + 2;
      if (this.nu * this.nv * this.nw <= MOST_NODES || this.s > 64) break;
      this.s *= 1.25;
    }
    this.data = new Uint8Array(this.nu * this.nv * this.nw);
    // Per node over the face: how far in from the stock's outer plane, along
    // the tool, the line through it first meets the stock.
    this.entry = new Float32Array(this.nu * this.nv);
    for (let iv = 0; iv < this.nv; iv += 1) {
      for (let iu = 0; iu < this.nu; iu += 1) {
        const u = this.u(iu);
        const v = this.v(iv);
        let into = 0;
        for (let axis = 0; axis < 3; axis += 1) {
          if (Math.abs(direction[axis]) < 1e-9) continue;
          const at = u * this.p[axis] + v * this.q[axis] + this.w1 * direction[axis];
          into = Math.max(into, (at - (direction[axis] > 0 ? stock.max[axis] : stock.min[axis])) / direction[axis]);
        }
        this.entry[iv * this.nu + iu] = Math.max(0, into);
      }
    }
  }

  // A node's place along p or q.
  u(at) {
    return this.u0 + at * this.s;
  }

  v(at) {
    return this.v0 + at * this.s;
  }

  // A place on the lattice, in work coordinates: so far along p and q, and
  // `w` along the tool from where the stock begins along it.
  place(iu, iv, w) {
    const u = this.u(iu);
    const v = this.v(iv);
    return [u * this.p[0] + v * this.q[0] + w * this.d[0], u * this.p[1] + v * this.q[1] + w * this.d[1], u * this.p[2] + v * this.q[2] + w * this.d[2]];
  }

  // Material from the stock cells, each where its centre lies.
  fill(solid, cells) {
    this.data.fill(0);
    const { nx, ny, nz, x0, y0, z0 } = solid;
    const { p, q, d, nu, nv, nw, data, s } = this;
    let at = 0;
    for (let k = 0; k < nz; k += 1) {
      const z = z0 + (k + 0.5) * solid.h;
      const uz = z * p[2] - this.u0;
      const vz = z * q[2] - this.v0;
      const wz = z * d[2] - this.w0;
      for (let j = 0; j < ny; j += 1) {
        const y = y0 + (j + 0.5) * solid.h;
        const uy = uz + y * p[1];
        const vy = vz + y * q[1];
        const wy = wz + y * d[1];
        for (let i = 0; i < nx; i += 1, at += 1) {
          if (!cells[at]) continue;
          const x = x0 + (i + 0.5) * solid.h;
          const iu = Math.round((uy + x * p[0]) / s);
          const iv = Math.round((vy + x * q[0]) / s);
          const iw = Math.round((wy + x * d[0]) / this.h);
          if (iu < 0 || iu >= nu || iv < 0 || iv >= nv || iw < 0 || iw >= nw) continue;
          data[(iw * nv + iv) * nu + iu] = 1;
        }
      }
    }
  }
}

// Adds `source` (a value a node over the face) over the disc of `radius`
// nodes round each node, into `out`; `scratch` is working space. Only the
// nodes within `box` ([umin, umax, vmin, vmax], in nodes) and as far beyond
// as the disc reaches are written: nowhere else has material to spread.
// Row by row: each row takes the rows within the disc, each as a running
// sum along it, as far as the disc reaches on that row.
function spread(source, out, scratch, nu, nv, radius, box) {
  const reach = Math.ceil(radius);
  const fromU = Math.max(0, box[0] - reach);
  const toU = Math.min(nu - 1, box[1] + reach);
  const fromV = Math.max(0, box[2] - reach);
  const toV = Math.min(nv - 1, box[3] + reach);
  out.fill(0, fromV * nu + fromU, toV * nu + toU + 1);
  for (let dv = -reach; dv <= reach; dv += 1) {
    const half = Math.floor(Math.sqrt(Math.max(0, radius * radius - dv * dv)));
    const a = fromU - half;
    const b = toU + half;
    for (let iv = fromV; iv <= toV; iv += 1) {
      const row = iv + dv;
      if (row < 0 || row >= nv) continue;
      scratch[0] = 0;
      for (let k = a, at = 1; k <= b; k += 1, at += 1) scratch[at] = scratch[at - 1] + (k >= 0 && k < nu ? source[row * nu + k] : 0);
      for (let iu = fromU; iu <= toU; iu += 1) out[iv * nu + iu] += scratch[iu + half + 1 - a] - scratch[iu - half - a];
    }
  }
}

// The offsets of a disc of `radius` nodes, every `stride` nodes.
function discOffsets(radius, stride = 1) {
  const out = [];
  const reach = Math.ceil(radius);
  for (let dv = -reach; dv <= reach; dv += stride) {
    for (let du = -reach; du <= reach; du += stride) {
      if (du * du + dv * dv <= radius * radius) out.push([du, dv]);
    }
  }
  return out;
}

// The passes cut into the cells, as the toolpath will cut them: the tool at
// each point where its pass puts it, from each swept to the next. With a
// controller, a pass whose points do not bring an axis of their own is held
// as the assembly will hold it.
async function cutInto(backend, shape, passes, controller = null) {
  const rows = [];
  const starts = [];
  let carry = null;
  for (const pass of passes) {
    if (controller) controller.start(carry);
    pass.forEach((drive, at) => {
      // Roughing works at a height: the tip of a ramp point is where it is held.
      const tip = [drive.x, drive.y, Number.isFinite(drive.minZ) ? Math.max(drive.minZ, drive.surface) : drive.surface];
      const axis = drive.axis || (controller ? controller.next([drive.x, drive.y, drive.surface], drive.n, drive.feed).axis : [0, 0, 1]);
      rows.push(tip[0], tip[1], tip[2], axis[0], axis[1], axis[2]);
      starts.push(at === 0 ? 1 : 0);
    });
    carry = controller ? controller.previous : null;
  }
  if (rows.length) await backend.solidCarve(shape, Float32Array.from(rows), Uint8Array.from(starts));
}

// One direction: layers square to the tool, cut in from the stock's outer
// plane along it. `cells`: the stock as this direction would find it. On
// each layer the tool goes where material lies under the cutter, where the
// grown tool is clear of the model, and where nothing wider than the cutting
// end would pass through stock the layers before it leave standing. What it
// cuts comes off the lattice as it goes, so the next layer finds it gone.
// `known` keeps what the model allowed where last time (the model does not
// change with the stock); `layer` is the number the layers are counted from.
//
// Resolves the passes, each with its layer number; `volume`, what would be
// taken off, in cubic millimetres as the lattice sees it; and the model's
// answers, to pass back as `known`.
export async function cutFrom({ backend, tool, grown, stock, solid, cells, axis, stepdown, stepover, spacing, rampLength, rampFeed, direction = "zigzag", spindleDirection = "cw", known = null, layer: firstLayer = 0, onProgress = () => {} }) {
  const lattice = new Lattice(axis, stock, Math.min(1, Math.max(0.5, tool.radius / 2.5)), solid.h);
  const { nu, nv, nw, data, s, h } = lattice;
  const nodes = nu * nv;
  lattice.fill(solid, cells);
  const total = grown.info[0];
  const cut = grown.info[2];
  // The widest part of the tool above the cutting end, if any is wider: it
  // has to keep clear of stock.
  const wide = grown.primitives.filter((p) => p.part === PART.HOLDER && Math.max(p.r0, p.r1) > grown.info[3] + 1e-6);
  const holder = wide.length ? Math.max(...wide.map((p) => Math.max(p.r0, p.r1))) : 0;
  // The cutter's reach over the face, in nodes: a node's material lies
  // anywhere within half a node of it, so the disc is grown by that much.
  const reach = (tool.radius + 0.5 * s) / s;

  // The layers' floors, as depths from the stock's outer plane along the tool.
  const span = lattice.w1 - lattice.w0;
  const depths = [];
  for (let depth = stepdown; depth < span - 0.35 * stepdown; depth += stepdown) depths.push(depth);
  depths.push(span);
  const count = depths.length;
  // Per layer and node over the face: whether the grown tool may stand there
  // (1), may not (0), or has not been asked (255).
  const allowed = known && known.nu === nu && known.nv === nv && known.table.length >= count * nodes ? known : { nu, nv, table: new Uint8Array(count * nodes).fill(255) };
  const { table } = allowed;

  // Where material lies under the cutter on each layer: the slab the layer
  // takes off, in from its floor, spread by the cutter's radius.
  const slab = new Int32Array(nodes);
  const under = new Int32Array(nodes);
  const scratch = new Int32Array(nu + 2 * Math.ceil(reach) + 4);
  const layers = [];
  for (let l = 0; l < count; l += 1) {
    // The nodes along the tool within the slab: from this floor out to the
    // one above it.
    const from = Math.max(0, Math.floor((span - depths[l]) / h) + 1);
    const to = Math.min(nw - 1, Math.floor((span - (l ? depths[l - 1] : 0)) / h + 1e-9));
    slab.fill(0);
    for (let iw = from; iw <= to; iw += 1) {
      const base = iw * nodes;
      for (let n = 0; n < nodes; n += 1) if (data[base + n]) slab[n] += 1;
    }
    let u0 = nu;
    let u1 = -1;
    let v0 = nv;
    let v1 = -1;
    for (let iv = 0; iv < nv; iv += 1) {
      for (let iu = 0; iu < nu; iu += 1) {
        if (!slab[iv * nu + iu]) continue;
        u0 = Math.min(u0, iu);
        u1 = Math.max(u1, iu);
        v0 = Math.min(v0, iv);
        v1 = Math.max(v1, iv);
      }
    }
    const list = [];
    if (u1 >= 0) {
      spread(slab, under, scratch, nu, nv, reach, [u0, u1, v0, v1]);
      for (let iv = Math.max(0, v0 - 1); iv <= Math.min(nv - 1, v1 + 1); iv += 1) {
        for (let iu = Math.max(0, u0 - 1); iu <= Math.min(nu - 1, u1 + 1); iu += 1) if (under[iv * nu + iu] > 0) list.push(iv * nu + iu);
      }
    }
    layers.push({ list, under: under.slice() });
  }

  // Whether the model lets the tool stand at each place with material under
  // it. Within a depth of the tool's own length in from the stock's outer
  // plane, clear at one layer means clear at every layer further out: the
  // tool there is the same tool set that much further in. So a node's layers
  // are asked from the first in, then by halving; past that depth, each by
  // itself. What was asked before stands.
  const open = [];
  const settled = [];
  const lone = [];
  for (const [n, own] of perNodeOf(layers)) {
    let zone = 0;
    while (zone < own.length && depths[own[zone]] - lattice.entry[n] <= total) zone += 1;
    for (let k = zone; k < own.length; k += 1) if (table[own[k] * nodes + n] === 255) lone.push([n, own[k]]);
    if (!zone) continue;
    let low = 0;
    let high = zone - 1;
    for (let k = 0; k < zone; k += 1) {
      const state = table[own[k] * nodes + n];
      if (state === 1) low = k + 1;
      else if (state === 0) {
        high = k - 1;
        break;
      }
    }
    const item = { n, own, zone, low, high, first: true, pending: -1 };
    settled.push(item);
    if (low <= high) open.push(item);
  }
  const ask = async (places) => {
    if (!places.length) return;
    const poses = new Float32Array(places.length * 6);
    places.forEach(([n, l], at) => poses.set([...lattice.place(n % nu, Math.floor(n / nu), lattice.w1 - depths[l]), ...axis], at * 6));
    const free = await backend.free(grown, poses);
    places.forEach(([n, l], at) => {
      table[l * nodes + n] = free[at] === 1 ? 1 : 0;
    });
  };
  await ask(lone);
  for (let round = 0; open.length; round += 1) {
    onProgress(0, `Clearance of a direction: asking ${round + 1}`);
    const places = [];
    for (const item of open) {
      item.pending = item.first ? item.low : (item.low + item.high) >> 1;
      item.first = false;
      places.push([item.n, item.own[item.pending]]);
    }
    await ask(places);
    const next = [];
    for (const item of open) {
      if (table[item.own[item.pending] * nodes + item.n] === 1) item.low = item.pending + 1;
      else item.high = item.pending - 1;
      item.pending = -1;
      if (item.low <= item.high) next.push(item);
    }
    open.length = 0;
    open.push(...next);
  }
  // The layers each node was not asked about, one at a time, follow from its
  // neighbours: allowed further out than the last allowed, nowhere else.
  for (const item of settled) {
    for (let k = 0; k < item.zone; k += 1) if (table[item.own[k] * nodes + item.n] === 255) table[item.own[k] * nodes + item.n] = k < item.low ? 1 : 0;
  }

  // Rows over the face, a stepover apart, the cutter's width within the
  // stock's extent; along them, the points a spacing apart.
  const rows = [];
  for (let v = lattice.v0 + tool.radius; v <= lattice.v1 - tool.radius + 1e-9; v += stepover) rows.push(Math.round((v - lattice.v0) / s));
  const highest = Math.round((lattice.v1 - tool.radius - lattice.v0) / s);
  if (!rows.length) rows.push(Math.round(((lattice.v0 + lattice.v1) / 2 - lattice.v0) / s));
  else if (highest - rows[rows.length - 1] > 0.35 * stepover / s) rows.push(highest);
  // A stepover finer than the lattice names a row twice.
  const distinct = rows.filter((iv, at) => !at || iv !== rows[at - 1]);
  const stride = Math.max(1, Math.round(spacing / s));
  // A stretch shorter than the cutter's radius is a dimple, not a pass:
  // left for a smaller tool or a later operation.
  const leastPoints = Math.max(2, Math.ceil(tool.radius / (stride * s)));
  const swept = discOffsets(reach);
  // The holder's reach, sampled every other node: it is far wider than one.
  const around = holder > 0 ? discOffsets((holder + s) / s, 2) : [];
  // Whether anything stands where the parts of the tool wider than its
  // cutting end pass, from the top of the cutting end to the top of the tool,
  // as far as that lies within the stock.
  const clearAbove = (iu, iv, w, n) => {
    if (!around.length) return true;
    const from = Math.max(0, Math.ceil((w + cut - lattice.w0) / h));
    const to = Math.min(nw - 1, Math.floor((Math.min(w + total, lattice.w1 - lattice.entry[n]) - lattice.w0) / h));
    for (let iw = from; iw <= to; iw += 2) {
      const base = iw * nodes;
      for (const [du, dv] of around) {
        const ju = iu + du;
        const jv = iv + dv;
        if (ju < 0 || ju >= nu || jv < 0 || jv >= nv) continue;
        if (data[base + jv * nu + ju]) return false;
      }
    }
    return true;
  };

  const made = [];
  const rampAt = [];
  let volume = 0;
  let layer = firstLayer;
  for (let l = 0; l < count; l += 1) {
    const w = lattice.w1 - depths[l];
    const depth = l ? depths[l] - depths[l - 1] : depths[0];
    // The nodes the tool may stand at, by row.
    const good = new Map();
    for (const n of layers[l].list) {
      if (table[l * nodes + n] !== 1) continue;
      const iv = Math.floor(n / nu);
      if (!good.has(iv)) good.set(iv, new Set());
      good.get(iv).add(n % nu);
    }
    if (!good.size) continue;
    // The slab this layer takes off, along the tool.
    const from = Math.max(0, Math.floor((span - depths[l]) / h) + 1);
    const to = Math.min(nw - 1, Math.floor((span - (l ? depths[l - 1] : 0)) / h + 1e-9));
    const runs = [];
    const oneWay = oneWayForward(direction, lattice.p, axis, lattice.q, spindleDirection);
    distinct.forEach((iv, row) => {
      const places = good.get(iv);
      if (!places) return;
      const forward = oneWay === null ? row % 2 === 0 : oneWay;
      let run = [];
      // A stretch of neighbouring points: where the model or the stock left
      // stops the tool in the middle of a row, the pass ends and another
      // begins past it.
      for (let step = 0; step * stride < nu; step += 1) {
        const iu = forward ? step * stride : nu - 1 - step * stride;
        if (!places.has(iu) || !clearAbove(iu, iv, w, iv * nu + iu)) {
          if (run.length >= leastPoints) runs.push(run);
          run = [];
          continue;
        }
        run.push([iu, iv]);
      }
      if (run.length >= leastPoints) runs.push(run);
    });
    if (!runs.length) continue;
    layer += 1;
    for (const run of runs) {
      // Taken off the lattice: what the cutter reaches, through the slab.
      for (const [iu, iv] of run) {
        for (const [du, dv] of swept) {
          const ju = iu + du;
          const jv = iv + dv;
          if (ju < 0 || ju >= nu || jv < 0 || jv >= nv) continue;
          for (let iw = from; iw <= to; iw += 1) {
            const at = iw * nodes + jv * nu + ju;
            if (data[at]) {
              data[at] = 0;
              volume += s * s * h;
            }
          }
        }
      }
      const forward = run[run.length - 1][0] > run[0][0];
      // A pass that starts in material ramps in over its first stretch, from
      // one layer further out along the tool. Whether the model lets it is
      // asked with the rest below; where it does not, the ramp is cut short
      // there and the way in from there is left to the linking.
      const ramp = [];
      if (rampLength > 0 && layers[l].under[run[0][1] * nu + run[0][0]] > 0) {
        const steps = Math.max(1, Math.min(Math.round(rampLength / spacing), run.length - 1));
        for (let k = steps; k >= 1; k -= 1) {
          ramp.push(rampAt.length);
          rampAt.push(lattice.place(run[0][0] + (forward ? -1 : 1) * (k - 1) * stride, run[0][1], w + (depth * (k - 1)) / steps));
        }
      }
      made.push({ run, ramp, w, layer, forward });
    }
  }
  const entry = rampAt.length ? await backend.free(grown, Float32Array.from(rampAt.flatMap((at) => [...at, ...axis]))) : null;
  const passes = made.map(({ run, ramp, w, layer, forward }) => {
    const feed = [forward ? lattice.p[0] : -lattice.p[0], forward ? lattice.p[1] : -lattice.p[1], forward ? lattice.p[2] : -lattice.p[2]];
    const points = [];
    ramp.forEach((asked) => {
      if (!entry || entry[asked] !== 1) return;
      const at = rampAt[asked];
      points.push({ x: at[0], y: at[1], z: at[2], surface: at[2], axis, stand: true, layer, feed, feedScale: rampFeed });
    });
    for (const [iu, iv] of run) {
      const at = lattice.place(iu, iv, w);
      points.push({ x: at[0], y: at[1], z: at[2], surface: at[2], axis, stand: true, layer, feed });
    }
    return points.length > 1 ? points : [];
  });
  return { passes: passes.filter((points) => points.length), volume, allowed: { nu, nv, table }, layers: layer - firstLayer };
}

// Each node over the face with material under the cutter, and the layers it
// has it on, from the outermost in.
function perNodeOf(layers) {
  const perNode = new Map();
  layers.forEach(({ list }, l) => {
    for (const n of list) {
      const own = perNode.get(n);
      if (own) own.push(l);
      else perNode.set(n, [l]);
    }
  });
  return perNode;
}

const material = (cells) => {
  let count = 0;
  for (let at = 0; at < cells.length; at += 1) count += cells[at];
  return count;
};

// An angle in degrees with its sign shown.
const signed = (value) => `${value > 0 ? "+" : value < 0 ? "-" : ""}${Math.abs(value).toFixed(1)}°`;

// The side of the part a direction comes in over, measured round from +X
// towards +Y: one of the four, or the side between two of them.
function sideOf(azimuth) {
  const sides = ["+X", "+Y", "-X", "-Y"];
  const steps = (((azimuth % 360) + 360) % 360) / 45;
  const nearest = Math.round(steps) % 8;
  const low = Math.floor(nearest / 2);
  // A multiple of 45 is one side or exactly between two: which, the parity of its step says.
  if (nearest % 2 === 0) return `${sides[low]} side`;
  return `side between ${sides[low]} and ${sides[(low + 1) % 4]}`;
}

// What cutting from fixed directions adds to the layers from above: the
// directions in the order they are best cut in, each with its passes.
// `passes` are the layers from above, cut first; `controller` holds the tool
// over them as the assembly will, when they do not all stand vertical.
export async function indexRoughing({ backend, tool, machine, setup, params, passes, controller = null, onProgress = () => {} }) {
  const none = { passes: [], info: {}, warnings: [] };
  const solid = backend.solid;
  const directions = candidateDirections(machine);
  if (!solid || !directions.length) return none;
  const stockLeave = Math.max(0, Number(params.stockLeave) || 0);
  const stepdown = Number(params.stepdown) > 0 ? Number(params.stepdown) : 1;
  const stepover = Number(params.stepover) > 0 ? Number(params.stepover) : tool.radius;
  const spacing = Number(params.pointSpacing) > 0 ? Number(params.pointSpacing) : 1;
  const rampFeed = Math.min(100, Number(params.rampFeed === undefined ? 50 : params.rampFeed)) / 100;
  const grown = toolShape(grownTool({ ...tool, shankDiameter: tool.shankDiameter + 2 * stockLeave }, stockLeave));
  const shape = toolShape(tool);
  // 0: as many positions as take off stock worth a turn.
  const limit = Math.max(0, Math.round(Number(params.indexLimit) || 0));
  // A position is worth a retract and a turn if it takes off what a short
  // stretch of a full-width pass one layer deep takes off. Less than that is
  // better left to a smaller tool: a finishing cutter would be far longer
  // taking it off than the turn costs, so the stretch is short.
  const least = Number(params.indexLeast) > 0 ? Number(params.indexLeast) * 1000 : 10 * tool.diameter * stepdown;
  const saved = await backend.solidGet();
  const taken = [];
  const warnings = [];
  // Why the positions stopped: the limit, or none left worth a turn.
  let stopped = "positions";
  try {
    onProgress(0, "Indexing: what the layers from above leave");
    await cutInto(backend, shape, passes, controller);
    let cells = await backend.solidGet();
    let standing = material(cells);
    const open = directions.map((axis) => ({ axis }));
    // The layers of every position in one count, so that no two share a number.
    let numbered = 0;
    for (let round = 0; (!limit || round < limit) && open.length; round += 1) {
      for (const [at, candidate] of open.entries()) {
        onProgress(0, `Indexing: trying direction ${at + 1} of ${open.length}`);
        candidate.plan = await cutFrom({ backend, tool, grown, stock: setup.stock, solid, cells, axis: candidate.axis, stepdown, stepover, spacing, rampLength: Number(params.rampLength) || 0, rampFeed, direction: passDirection(params), spindleDirection: params.spindleDirection, known: candidate.known, layer: numbered });
        candidate.known = candidate.plan.allowed;
      }
      open.sort((a, b) => b.plan.volume - a.plan.volume);
      const [choice] = open;
      if (!(choice.plan.volume >= least)) {
        stopped = "least";
        break;
      }
      if (!round) {
        // Those far behind the best are not asked again.
        for (let at = open.length - 1; at > 0; at -= 1) if (open[at].plan.volume < ALSO_RAN * choice.plan.volume) open.splice(at, 1);
      }
      onProgress(0, "Indexing: cutting a direction");
      // Cut for real in the stock, and measured by what it takes off there:
      // the lattice, coarser than the cells, can have thought more of a
      // position than there is. One that then takes off less than half the
      // least is put back, and no position after it is worth a turn either.
      await cutInto(backend, shape, choice.plan.passes);
      const now = await backend.solidGet();
      const removed = standing - material(now);
      if (removed * solid.h ** 3 < 0.5 * least) {
        await backend.solidSet(cells);
        stopped = "thin";
        break;
      }
      cells = now;
      taken.push({ axis: choice.axis, passes: choice.plan.passes, layers: choice.plan.layers, removed, left: open.length - 1 });
      numbered += choice.plan.layers;
      standing -= removed;
      open.shift();
    }
  } finally {
    // The stock as the operation found it: the assembly cuts the passes for real.
    await backend.solidSet(saved);
  }
  if (!taken.length) return none;
  const each = solid.h ** 3;
  const cube = (count) => `${(count * each / 1000).toFixed(count * each >= 20000 ? 0 : 1)} cm³`;
  const info = { "Index positions": taken.length, "Taken off by indexing": cube(taken.reduce((sum, position) => sum + position.removed, 0)) };
  // Each position as the table is turned to it, the angles solved from the
  // direction one after another as the assembly solves them, with a rotary
  // that turns without end brought back near zero as the links bring it back
  // before the cut. The side of the part the tool comes in over is said in
  // words: an angle round from +X towards +Y reads as a direction of the
  // machine, and it is one of the part.
  let previous = null;
  taken.forEach((position, at) => {
    const tilt = Math.acos(Math.min(1, Math.max(-1, position.axis[2]))) * (180 / Math.PI);
    let azimuth = Math.atan2(position.axis[1], position.axis[0]) * (180 / Math.PI);
    if (azimuth < -1e-9) azimuth += 360;
    let solved = machine ? solveRotaries(machine, position.axis, previous) : null;
    const back = solved && solved.angles ? recentered(machine, solved.angles) : null;
    if (back) solved = { ...solved, angles: back.angles };
    if (solved && solved.angles) previous = solved;
    const turned = solved && solved.angles ? machine.chain.map((rotary) => `${rotary.letter} ${signed(solved.angles[rotary.letter] || 0)}`).join(", ") : `tool ${tilt.toFixed(0)}° from vertical`;
    info[`Position ${at + 1}`] = `${turned}; the tool ${tilt > 85 ? "flat" : `${tilt.toFixed(0)}° from vertical`} over the part's ${sideOf(azimuth)}: ${cube(position.removed)}`;
  });
  const left = taken[taken.length - 1].left;
  if (left && stopped === "positions") warnings.push(`${left} more index position${left > 1 ? "s" : ""} would take stock off too. Raise "Most index positions" to use them.`);
  else if (left && stopped === "least") warnings.push(`${left} more index position${left > 1 ? "s" : ""} were not used: the best left would take off less than "Least stock for one position". Lower it to use them.`);
  else if (left && stopped === "thin") warnings.push(`${left} index position${left > 1 ? "s" : ""} were not used: the last one tried took off less than half of "Least stock for one position" in the stock, and was put back.`);
  return { passes: taken.flatMap((position) => position.passes), info, warnings };
}
