// Roughing from the sides. What the layers taken off from above leave beside
// steep faces and under overhangs is taken off the same way, with the tool
// turned to come in from a face of the stock: in layers perpendicular to the
// tool axis, one face inward, and rasters over that face, as far as the grown
// tool can go before the model stops it. Where material stands is read from
// the stock cells as they are when the operation starts, each face by itself.

import { grownTool, toolShape } from "../tool.mjs";

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

function nonNegative(value, name) {
  if (value === undefined || value === "") return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be zero or a positive number.`);
  return number;
}

export const SIDEWAYS_DEFAULTS = {
  strategy: "sideways",
  sides: "all",
  // The layers are taken off along the tool's axis, so the stepdown is an
  // axial depth for a flat cutter: a few millimetres, not the skin a layer
  // from above takes off radially.
  stepdown: 4,
  stepover: 6,
  pointSpacing: 1,
  stockLeave: 0.3,
  axialLeave: 0.15,
  // The ramp comes down one layer over this distance: a gentler slope than
  // a layer from above needs, for it is taken along the tool's axis.
  rampLength: 12,
  rampFeed: 50,
};

// The faces of the stock the tool can come in from: which axis the tool lies
// along, and on which end of it the face is.
const FACES = [
  { id: "-x", axis: 0, sign: -1 },
  { id: "+x", axis: 0, sign: 1 },
  { id: "-y", axis: 1, sign: -1 },
  { id: "+y", axis: 1, sign: 1 },
];

export async function sideways({ backend, tool, setup, params, onProgress = () => {} }) {
  if (!backend.solid) throw new Error("Roughing from the sides needs the stock cells, which could not be built.");
  const stepdown = positive(params.stepdown, "Stepdown");
  const stepover = positive(params.stepover, "Stepover");
  const spacing = positive(params.pointSpacing, "Point spacing");
  const stockLeave = nonNegative(params.stockLeave, "Stock to leave");
  const rampLength = nonNegative(params.rampLength, "Ramp length");
  const rampFeed = Math.min(100, positive(params.rampFeed === undefined ? 50 : params.rampFeed, "Ramp feed")) / 100;
  const faces = params.sides && params.sides !== "all" ? FACES.filter((face) => face.id === params.sides) : FACES;
  if (!faces.length) throw new Error(`Unknown side "${params.sides}".`);

  const stock = setup.stock;
  const { nx, ny, nz, h, x0, y0, z0 } = backend.solid;
  const cells = await backend.solidGet();
  // The tool grown by the allowance over its whole length, the shank as well
  // as the cutting end. So it is that a tool clear of the model at one depth
  // in from a face is clear at every depth nearer the face (below), which
  // the grown flute alone would not promise: set deeper, its top passes
  // where the shank, slimmer by the allowance, had been.
  const grown = toolShape(grownTool({ ...tool, shankDiameter: tool.shankDiameter + 2 * stockLeave }, stockLeave));
  const radius = tool.radius;
  const counts = [nx, ny, nz];
  const starts = [x0, y0, z0];
  const strides = [ny * nx, nx, 1];
  const size = [stock.max[0] - stock.min[0], stock.max[1] - stock.min[1], stock.max[2] - stock.min[2]];
  const reachCells = Math.ceil(radius / h);

  const passes = [];
  let layer = 0;
  let leftBehind = 0;
  for (const face of faces) {
    const e = face.axis;
    // Over the face: the other horizontal axis, then Z.
    const [p, q] = e === 0 ? [1, 2] : [0, 2];
    const faceAt = face.sign < 0 ? stock.min[e] : stock.max[e];
    // The tool at (u, v) over the face, its tip `depth` in from the face.
    const place = (u, v, depth) => {
      const at = [0, 0, 0];
      at[e] = faceAt - face.sign * depth;
      at[p] = u;
      at[q] = v;
      return at;
    };
    const axis = [0, 0, 0];
    axis[e] = face.sign;

    // Material along the axis in each column of the face: how far in the
    // first lies from the face, and the last.
    const columns = counts[p] * counts[q];
    const near = new Float32Array(columns).fill(Infinity);
    const far = new Float32Array(columns).fill(-Infinity);
    const index = [0, 0, 0];
    for (let a = 0; a < counts[e]; a += 1) {
      const depth = face.sign < 0 ? (a + 0.5) * h : (counts[e] - a - 0.5) * h;
      index[e] = a;
      for (let b = 0; b < counts[q]; b += 1) {
        index[q] = b;
        for (let c = 0; c < counts[p]; c += 1) {
          index[p] = c;
          if (!cells[index[0] * strides[0] + index[1] * strides[1] + index[2] * strides[2]]) continue;
          const at = b * counts[p] + c;
          if (depth < near[at]) near[at] = depth;
          if (depth > far[at]) far[at] = depth;
        }
      }
    }
    // The same widened by the tool's radius, along p then along q: material
    // somewhere under the tool when its centre is at a point.
    const widen = (source, least) => {
      let current = source;
      for (const [along, other, first] of [[p, q, true], [q, p, false]]) {
        const out = new Float32Array(columns);
        const n = counts[along];
        const m = counts[other];
        for (let b = 0; b < m; b += 1) {
          for (let c = 0; c < n; c += 1) {
            let best = least ? Infinity : -Infinity;
            for (let d = Math.max(0, c - reachCells); d <= Math.min(n - 1, c + reachCells); d += 1) {
              const value = first ? current[b * n + d] : current[d * m + b];
              best = least ? Math.min(best, value) : Math.max(best, value);
            }
            out[first ? b * n + c : c * m + b] = best;
          }
        }
        current = out;
      }
      return current;
    };
    const nearWide = widen(near, true);
    const farWide = widen(far, false);
    let deepest = -Infinity;
    for (let at = 0; at < far.length; at += 1) if (far[at] > deepest) deepest = far[at];
    if (!(deepest > 0)) continue;
    // The depth of a column of the face holding a point over it.
    const columnOf = (u, v) => {
      const c = Math.min(counts[p] - 1, Math.max(0, Math.floor((u - starts[p]) / h)));
      const b = Math.min(counts[q] - 1, Math.max(0, Math.floor((v - starts[q]) / h)));
      return b * counts[p] + c;
    };

    const levels = [];
    for (let depth = stepdown; depth < deepest - 0.35 * stepdown; depth += stepdown) levels.push(depth);
    levels.push(deepest);
    // Rows across the face, the tool's lowest and highest point within the stock.
    const rows = [];
    const low = starts[q] + radius;
    const high = starts[q] + size[q] - radius;
    for (let v = low; v <= high + 1e-9; v += stepover) rows.push(v);
    if (rows.length && high - rows[rows.length - 1] > 0.35 * stepover) rows.push(high);
    const length = size[p];
    const count = Math.max(2, Math.floor(length / spacing) + 1);
    const step = length / (count - 1);

    // Whether the grown tool may go in from the face as far as each level at
    // each point over it: by its whole length from the face in being clear
    // of the model. The levels that matter at a point are those with
    // material somewhere under the tool. Clear at one level, the tool is
    // clear at every level nearer the face too, for inside the stock it is
    // then the same tool set that much further in, and the model lies within
    // the stock: so the deepest level is asked first, and only where that
    // touches the model is the boundary looked for by halving. (A face the
    // model sticks out of: every level asked by itself.)
    const model = backend.bounds;
    const within = model.min[e] >= stock.min[e] - 1e-3 && model.max[e] <= stock.max[e] + 1e-3;
    const stride = rows.length * count;
    const allowed = new Uint8Array(levels.length * stride);
    let wanted = 0;
    let open = [];
    rows.forEach((v, row) => {
      for (let pos = 0; pos < count; pos += 1) {
        const column = columnOf(starts[p] + pos * step, v);
        const first = levels.findIndex((depth) => depth >= nearWide[column] - 1e-9);
        let last = levels.length - 1;
        while (last >= first && levels[last] > farWide[column] + 1e-9) last -= 1;
        if (first < 0 || first > last) continue;
        wanted += last - first + 1;
        open.push({ row, pos, u: starts[p] + pos * step, v, low: first, high: last, at: within ? last : first });
      }
    });
    for (let round = 0; open.length; round += 1) {
      onProgress((0.3 * round) / (round + 1), `Face ${face.id.toUpperCase()}, level ${round + 1}`);
      // The grown tool at the depth, its whole length from the face in: clear of the model, or not.
      const poses = new Float32Array(open.length * 6);
      open.forEach((point, k) => poses.set([...place(point.u, point.v, levels[point.at]), ...axis], k * 6));
      const free = await backend.free(grown, poses);
      const next = [];
      open.forEach((point, k) => {
        const clear = free[k] === 1;
        const base = point.row * count + point.pos;
        if (!within) {
          if (clear) allowed[point.at * stride + base] = 1;
          point.at += 1;
        } else if (clear) {
          for (let l = point.low; l <= point.at; l += 1) allowed[l * stride + base] = 1;
          point.low = point.at + 1;
        } else point.high = point.at - 1;
        if (!within ? point.at <= point.high : point.low <= point.high) {
          point.at = within ? Math.floor((point.low + point.high) / 2) : point.at;
          next.push(point);
        }
      });
      open = next;
    }
    leftBehind += wanted - allowed.reduce((sum, value) => sum + value, 0);

    for (let at = 0; at < levels.length; at += 1) {
      const depth = levels[at];
      onProgress(0.3 + (0.7 * at) / levels.length, `Face ${face.id.toUpperCase()}, layer ${at + 1} of ${levels.length}`);
      layer += 1;
      // The points of the rows with material under the tool at this depth
      // that the grown tool may reach.
      const candidates = [];
      rows.forEach((v, row) => {
        const forward = row % 2 === 0;
        for (let k = 0; k < count; k += 1) {
          if (!allowed[at * stride + row * count + (forward ? k : count - 1 - k)]) continue;
          candidates.push({ row, forward, k, u: starts[p] + (forward ? k * step : length - k * step), v });
        }
      });
      // A pass is a stretch of neighbouring points: where the model stops
      // the tool in the middle of a row, the pass ends and another begins
      // past it, and the tool is taken out and brought in again between.
      const runs = [];
      let run = [];
      let runRow = -1;
      let runForward = true;
      let runAt = -2;
      const flush = () => {
        if (run.length > 1) runs.push(run);
        run = [];
      };
      candidates.forEach((c) => {
        if (c.row !== runRow || c.forward !== runForward || c.k !== runAt + 1) {
          flush();
          runRow = c.row;
          runForward = c.forward;
        }
        runAt = c.k;
        const at = place(c.u, c.v, depth);
        const feed = [0, 0, 0];
        feed[p] = c.forward ? 1 : -1;
        run.push({ at, feed, drive: { x: at[0], y: at[1], z: at[2], surface: at[2], axis, stand: true, layer, feed } });
      });
      flush();
      // A pass that starts in material ramps in over its first stretch, from
      // one layer further out. Its points are held to the same test as the
      // pass: where the grown tool would touch the model, the ramp is cut
      // short, and the way in from there is left to the linking.
      const entries = runs.map((points) => {
        const first = points[0];
        const sign = first.feed[p] > 0 ? 1 : -1;
        if (!(rampLength > 0) || farWide[columnOf(first.at[p], first.at[q])] < depth - 1e-3) return [];
        const steps = Math.max(1, Math.min(Math.round(rampLength / step), points.length - 1));
        const entry = [];
        for (let k = steps; k >= 1; k -= 1) {
          const u = first.at[p] - sign * (k - 1) * step;
          const at = place(u, first.at[q], depth - (stepdown * (k - 1)) / steps);
          entry.push({ x: at[0], y: at[1], z: at[2], surface: at[2], axis, stand: true, layer, feed: first.feed, feedScale: rampFeed });
        }
        return entry;
      });
      const flat = entries.flat();
      const keep = entries.map((entry) => entry.map(() => true));
      if (flat.length) {
        const poses = new Float32Array(flat.length * 6);
        flat.forEach((point, k) => poses.set([point.x, point.y, point.z, ...point.axis], k * 6));
        const free = await backend.free(grown, poses);
        let at = 0;
        for (const entry of keep) for (let k = 0; k < entry.length; k += 1, at += 1) entry[k] = free[at] === 1;
      }
      runs.forEach((points, r) => passes.push([...entries[r].filter((point, k) => keep[r][k]), ...points.map((point) => point.drive)]));
    }
  }
  if (!passes.length) throw new Error("No toolpath: nothing is left on these sides for this tool to remove.");
  return { passes, info: { levels: layer, leftBehind } };
}
