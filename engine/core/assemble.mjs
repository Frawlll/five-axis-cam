// Turns a strategy's drive points into a verified toolpath: the rotaries
// are held still where one tool direction serves (lock.mjs), the tool is
// oriented at every point, brought down along its axis until it rests on
// the surface (a round tool held still is set on its point of contact),
// lifted clear where its shank, holder or the fixture would hit, and the
// passes are linked; a pass the tool could not be got into or out of is
// cut short of that point, and what is given up is reported.
//
// A drive is { x, y, surface, n, feed }: a point on the surface (x, y and
// its height), the surface normal there when known, and the feed direction
// for the tool axis options that refer to it. A strategy may dictate the
// axis itself with `axis`; the lock gives the points it holds `axis`, and
// a round tool `tip`.

import { AxisController, normalizeAxisOptions, interpolatePose } from "./toolaxis.mjs";
import { lockTable } from "./lock.mjs";
import { Emitter } from "./emit.mjs";
import { MOVE, Toolpath, summarize } from "./path.mjs";
import { planLink, planFinal, probeRows, applyProbe, levelProbes, applyLevel, applyRoutes, chooseWay, emitLink, emitFinal, throughMoves, enterMove, feedPlan, normalizeLinkOptions, stockAbove, stockLeft, stockAlong, samePlace, apart, along } from "./link.mjs";
import { Asking, Columns, toolBox, belowTip } from "./columns.mjs";
import { PART } from "./cpu-geom.mjs";
import { toolBasis } from "./cpu-query.mjs";
import { SPINDLE_LENGTH, grownTool, profileRadius, toolLength, toolShape } from "./tool.mjs";

// The last stretch in to every cut is made at the plunge feed, be it through
// nothing or through the skin the cut takes off itself: a few stock cells.
const FEED_PLANE = 1.5;

function required(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

// Whether any part of the tool, from the tip up, is inside the chuck. The
// tool is walked along its axis and each slice of it taken as a disc square
// to the axis: one tilted reaches that much further below its axis than a
// vertical one, so a holder skimming over the jaw tips sideways is seen.
function fixtureHit(tool, tip, axis, fixture) {
  const span = toolLength(tool) + (tool.spindle ? SPINDLE_LENGTH : 0);
  // How much of its radius a slice reaches above and below the axis: all of
  // it for a horizontal tool, none for a vertical one.
  const reach = Math.sqrt(Math.max(0, 1 - axis[2] * axis[2]));
  const widest = Math.max(tool.holderDiameter, tool.shankDiameter || 0, tool.radius * 2) / 2;
  for (let h = 0; h <= span; h += 0.5) {
    const z = tip[2] + axis[2] * h;
    // From here the tool is no wider and, the way it points, no lower (or no
    // higher): it is past the chuck.
    if (axis[2] >= 0 ? z - widest * reach > fixture.top : z + widest * reach < fixture.bottom) break;
    const radius = Math.max(profileRadius(tool, h), 0);
    if (z - radius * reach > fixture.top || z + radius * reach < fixture.bottom) continue;
    const x = tip[0] + axis[0] * h;
    const y = tip[1] + axis[1] * h;
    if (Math.hypot(x - fixture.center[0], y - fixture.center[1]) <= fixture.radius + radius) return true;
  }
  return false;
}

// What the engine's clear() answers for each pose (the lift that frees the
// tool, whether it is then clear, and the part that crossed), asked the
// quick way: whether the tool is clear where it stands, which is most of
// them, and the full answer only where it is not.
async function freedom(backend, shape, poses) {
  const total = poses.length / 6;
  const free = await backend.free(shape, poses);
  const lift = new Float32Array(total);
  const ok = new Uint8Array(total);
  const parts = new Uint32Array(total);
  const stuck = [];
  for (let k = 0; k < total; k += 1) {
    if (free[k] === 1) ok[k] = 1;
    else stuck.push(k);
  }
  if (stuck.length) {
    const rows = new Float32Array(stuck.length * 6);
    stuck.forEach((k, at) => rows.set(poses.subarray(k * 6, k * 6 + 6), at * 6));
    const full = await backend.clear(shape, rows);
    stuck.forEach((k, at) => {
      lift[k] = full.lift[at];
      ok[k] = full.ok[at];
      parts[k] = full.parts[at];
    });
  }
  return { lift, ok, parts };
}

export async function assemble({ backend, tool, machine, setup, passes, params, onProgress = () => {}, name = "toolpath" }) {
  const shape = toolShape(tool);
  const axisOptions = normalizeAxisOptions(params.axis, machine);
  const linkOptions = normalizeLinkOptions(params, setup);
  const feed = required(params.feed, "Feed");
  const plunge = required(params.plunge, "Plunge feed");
  const rapid = Number(params.rapid) > 0 ? Number(params.rapid) : machine.rapidFeed;
  const maxStep = Number(params.maxAngleStep) > 0 ? Number(params.maxAngleStep) : 5;
  const bounds = backend.bounds;
  const reach = Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]) + 2;
  // Stock to leave: the tool rests on the surface offset by the allowance,
  // which for a ball tip is the surface a ball that much larger rests on.
  // The real tip then sits that much further up the axis from its centre.
  const stockLeave = Math.max(0, Number(params.stockLeave) || 0);
  const axialLeave = Math.max(0, Number(params.axialLeave) || 0);
  let dropShape = shape;
  let tipOffset = axialLeave;
  if (stockLeave > 0) {
    // A ball's tip sits a radius below its centre, so growing the ball
    // lifts the real tip by the allowance; the other tools keep their tip.
    dropShape = toolShape(grownTool(tool, stockLeave));
    tipOffset += tool.type === "ball" || tool.type === "taperball" ? stockLeave : 0;
  }
  // 0. The rotaries held still where one tool direction serves: those
  // points take their axis and, a round tool, its point of contact,
  // asked of the engine whether the tool rests on it and stands clear.
  const locked = await lockTable(passes, {
    machine,
    options: axisOptions,
    tool,
    stockLeave,
    axialLeave,
    drop: async (poses) => (await backend.drop(dropShape, poses)).z,
    free: (poses) => backend.free(shape, poses),
  });
  passes = locked.passes;
  const total = passes.reduce((sum, pass) => sum + pass.length, 0);
  if (!total) throw new Error("The strategy produced no points to cut.");

  // 1. Orient the tool along every pass.
  onProgress(0.02, "Orienting the tool");
  const rows = new Float32Array(total * 6);
  const tips = new Float32Array(total * 3);
  const floors = new Float32Array(total);
  const scales = new Float32Array(total);
  const placed = new Uint8Array(total);
  const controller = new AxisController(machine, axisOptions);
  const drives = [];
  let w = 0;
  let clamped = 0;
  let raised = 0;
  let carry = null;
  for (const pass of passes) {
    // A pass starts from the axis the previous one ended with, so the
    // rotary angles carry on across the links.
    controller.start(carry);
    for (const drive of pass) {
      if (!Number.isFinite(drive.surface)) throw new Error("A drive point is missing its surface height.");
      const reference = [drive.x, drive.y, drive.surface];
      drives.push(drive);
      // A strategy may dictate the axis itself (rotary passes wrap a part);
      // otherwise it comes from the tool axis options.
      const steered = drive.axis ? { axis: drive.axis, clamped: false, raised: false } : controller.next(reference, drive.n, drive.feed);
      const axis = steered.axis;
      clamped += steered.clamped ? 1 : 0;
      raised += steered.raised ? 1 : 0;
      if (drive.axis) {
        controller.previous = axis.slice();
        controller.smoothed = axis.slice();
        controller.lastTip = reference;
      }
      // Start clear of the model and bring the tool in along its axis; with
      // the rotaries locked, a round tool starts on its point of contact.
      const at = drive.tip ? drive.tip : reference;
      placed[w] = drive.tip ? 1 : 0;
      rows.set([at[0] - axis[0] * reach, at[1] - axis[1] * reach, at[2] - axis[2] * reach, axis[0], axis[1], axis[2]], w * 6);
      tips.set(at, w * 3);
      // Roughing works at a height: the tool may not go below its floor
      // even where the model leaves room. `feedScale` slows ramp entries.
      floors[w] = Number.isFinite(drive.minZ) ? drive.minZ : NaN;
      scales[w] = Number(drive.feedScale) > 0 ? Number(drive.feedScale) : 1;
      w += 1;
    }
    carry = controller.previous;
  }

  // 2. Drop onto the surface.
  onProgress(0.08, "Dropping onto the surface");
  const dropped = await backend.drop(dropShape, rows);
  const valid = new Uint8Array(total);
  let missing = 0;
  let blocked = 0;
  for (let k = 0; k < total; k += 1) {
    const drive = drives[k];
    const travel = dropped.z[k];
    // A pass cut in shells stands where the strategy put it, off the surface;
    // so does a round tool locked on its point of contact.
    if (drive.stand || placed[k]) {
      valid[k] = 1;
      continue;
    }
    let offset = 0;
    if (!Number.isFinite(travel)) {
      if (!Number.isFinite(drive.minZ)) {
        missing += 1;
        continue;
      }
      // Roughing works at a height, and nothing is in the tool's way down
      // there: the ground beside the part, as much as the part's floor. It
      // goes where the pass puts it, which a ramp's floor then raises.
    } else offset = travel - reach + tipOffset;
    valid[k] = 1;
    if (offset - tipOffset > (Number.isFinite(drive.maxOffset) ? drive.maxOffset : Infinity)) {
      // The tool rests further above the drive than it may: something else
      // is in the way along the axis, and cutting here would cut that.
      valid[k] = 0;
      blocked += 1;
      continue;
    }
    tips[k * 3] += rows[k * 6 + 3] * offset;
    tips[k * 3 + 1] += rows[k * 6 + 4] * offset;
    tips[k * 3 + 2] += rows[k * 6 + 5] * offset;
    if (Number.isFinite(floors[k]) && tips[k * 3 + 2] < floors[k] && rows[k * 6 + 5] > 0.05) {
      // Hold the tool at its floor, backing out along its axis.
      const lift = (floors[k] - tips[k * 3 + 2]) / rows[k * 6 + 5];
      tips[k * 3] += rows[k * 6 + 3] * lift;
      tips[k * 3 + 1] += rows[k * 6 + 4] * lift;
      tips[k * 3 + 2] += rows[k * 6 + 5] * lift;
    }
  }

  // 3. Lift out of the model where the shank or holder would hit.
  onProgress(0.25, "Checking clearance");
  const poses = new Float32Array(total * 6);
  for (let k = 0; k < total; k += 1) {
    poses.set([tips[k * 3], tips[k * 3 + 1], tips[k * 3 + 2], rows[k * 6 + 3], rows[k * 6 + 4], rows[k * 6 + 5]], k * 6);
  }
  const clearance = await freedom(backend, shape, poses);
  const lifted = new Float32Array(total);
  const counted = new Uint8Array(total);
  let liftedCount = 0;
  // A point that has to come out further than this is not a cut any more:
  // it is dropped and the pass links over it.
  const maxLift = Number(params.maxLift) > 0 ? Number(params.maxLift) : tool.flute;
  let droppedCollide = 0;
  const countLift = (k) => {
    if (!counted[k]) {
      counted[k] = 1;
      liftedCount += 1;
    }
  };
  for (let k = 0; k < total; k += 1) {
    if (!valid[k]) continue;
    if (!clearance.ok[k] || clearance.lift[k] > maxLift) {
      valid[k] = 0;
      droppedCollide += 1;
      continue;
    }
    const lift = clearance.lift[k];
    if (lift > 1e-4) {
      lifted[k] = lift;
      countLift(k);
      poses[k * 6] += poses[k * 6 + 3] * lift;
      poses[k * 6 + 1] += poses[k * 6 + 4] * lift;
      poses[k * 6 + 2] += poses[k * 6 + 5] * lift;
    }
  }
  const fixture = setup ? setup.fixture : null;
  if (fixture) {
    const span = toolLength(tool) + (tool.spindle ? SPINDLE_LENGTH : 0);
    for (let k = 0; k < total; k += 1) {
      if (!valid[k]) continue;
      const tip = [poses[k * 6], poses[k * 6 + 1], poses[k * 6 + 2]];
      const axis = [poses[k * 6 + 3], poses[k * 6 + 4], poses[k * 6 + 5]];
      if (Math.hypot(tip[0] - fixture.center[0], tip[1] - fixture.center[1]) > fixture.radius + shape.info[1] + span) continue;
      let clear = !fixtureHit(tool, tip, axis, fixture);
      for (let attempt = 0; !clear && attempt < 120; attempt += 1) {
        // Out of the chuck along the tool axis.
        tip[0] += axis[0] * 0.5;
        tip[1] += axis[1] * 0.5;
        tip[2] += axis[2] * 0.5;
        lifted[k] += 0.5;
        clear = !fixtureHit(tool, tip, axis, fixture);
      }
      if (clear) {
        if (lifted[k] > 1e-4) countLift(k);
        poses[k * 6] = tip[0];
        poses[k * 6 + 1] = tip[1];
        poses[k * 6 + 2] = tip[2];
      } else {
        valid[k] = 0;
      }
    }
  }

  // 3b. The move from one cut point to the next is checked like any other:
  // a ramp off the top of a tall feature, say, would otherwise dive through
  // its side. Where it would, the pass is broken and the pieces linked.
  onProgress(0.4, "Checking the moves between points");
  const broken = new Uint8Array(total);
  let brokenMoves = 0;
  {
    const samples = [];
    const owners = [];
    let index = 0;
    for (const pass of passes) {
      for (let at = 1; at < pass.length; at += 1) {
        const a = index + at - 1;
        const b = index + at;
        if (!valid[a] || !valid[b]) continue;
        const length = Math.hypot(poses[b * 6] - poses[a * 6], poses[b * 6 + 1] - poses[a * 6 + 1], poses[b * 6 + 2] - poses[a * 6 + 2]);
        const count = Math.ceil(length / 0.5) - 1;
        for (let k = 1; k <= count; k += 1) {
          const t = k / (count + 1);
          const axis = [0, 1, 2].map((c) => poses[a * 6 + 3 + c] + (poses[b * 6 + 3 + c] - poses[a * 6 + 3 + c]) * t);
          const norm = Math.hypot(axis[0], axis[1], axis[2]) || 1;
          samples.push(...[0, 1, 2].map((c) => poses[a * 6 + c] + (poses[b * 6 + c] - poses[a * 6 + c]) * t), axis[0] / norm, axis[1] / norm, axis[2] / norm);
          owners.push(b);
        }
      }
      index += pass.length;
    }
    if (owners.length) {
      const between = await freedom(backend, shape, Float32Array.from(samples));
      for (let k = 0; k < owners.length; k += 1) {
        // A cutting move touches the surface; this is about passing through it.
        if (!between.ok[k] || between.lift[k] > 0.05) broken[owners[k]] = 1;
      }
      for (let k = 0; k < total; k += 1) brokenMoves += broken[k];
    }
  }

  // 3c. A pass lying under more stock than the tool can plough through, left
  // by the operations before, is left for a smaller roughing tool or for
  // cutting in passes. Judged with the stock as it stands by the time the
  // pass would be cut, by what stands in front of the tip along the tool
  // axis. With the stock kept as cells that is read from them, which know a
  // face under an overhang from solid stock; without them, from the height
  // map, which sees only the top.
  const pose = (k) => ({ x: poses[k * 6], y: poses[k * 6 + 1], z: poses[k * 6 + 2], i: poses[k * 6 + 3], j: poses[k * 6 + 4], k: poses[k * 6 + 5] });
  const rowsOf = (indices) => {
    const rows = new Float32Array(indices.length * 6);
    indices.forEach((k, at) => rows.set(poses.subarray(k * 6, k * 6 + 6), at * 6));
    return rows;
  };
  const stepdown = Number(params.stepdown) > 0 ? Number(params.stepdown) : 0;
  const maxStock = Number(params.maxStock) > 0 ? Number(params.maxStock) : 2 * tool.diameter;
  // A pass cut in depth is meant to go that far in each time.
  const allowed = Math.max(maxStock, stepdown + (backend.solid ? backend.solid.h : 0));
  const buried = new Uint8Array(total);
  let buriedPoints = 0;
  // Brings the stock up to date with the points cut so far, a batch at a
  // time: nothing is told about them one by one.
  let waiting = [];
  // Whether anything has gone into the stock since the cells were last asked.
  let cutSince = false;
  // Where a cut begins: the cells are swept from one point to the next only
  // within a cut.
  const begins = new Uint8Array(total);
  // Poses along the moves that take the tool out of a cut once it is written,
  // each with whether it begins a move: the tool went that way, and what it
  // swept there (Columns.leaving: no more than the skin a cut leaves beside
  // itself) is gone from the stock.
  let leaving = [];
  const carve = async (indices) => {
    if (indices.length) begins[indices[0]] = 1;
    for (const k of indices) {
      waiting.push(k);
      if (waiting.length < 2000) continue;
      await tell(rowsOf(waiting), Uint8Array.from(waiting, (at) => begins[at]));
      waiting = [];
      cutSince = true;
    }
  };
  // A pass as it is written, the toolpath's own points six floats apart and,
  // seventh, whether the point begins a cut: the machine makes exactly those,
  // to the last digit, so they are what the stock is told, with the rest.
  let written = [];
  const write = (points) => points.forEach((p, at) => written.push(p.x, p.y, p.z, p.i, p.j, p.k, at === 0 ? 1 : 0));
  // With the stock as cells the height map is not asked anything while the
  // toolpath is made (it is made anew from the toolpath at the end), so
  // only the cells are told; without them, the map is told as well.
  const tell = backend.solid ? (rows, starts) => backend.solidCarve(shape, rows, starts) : (rows, starts) => backend.stockCarve(shape, rows, starts);
  const carved = async () => {
    if (!waiting.length && !leaving.length && !written.length) return;
    // All of it in one telling of the stock.
    const rows = [];
    const starts = [];
    for (const k of waiting) {
      for (let c = 0; c < 6; c += 1) rows.push(poses[k * 6 + c]);
      starts.push(begins[k]);
    }
    for (const p of leaving) {
      rows.push(p.x, p.y, p.z, p.i, p.j, p.k);
      starts.push(p.start);
    }
    for (let k = 0; k < written.length; k += 7) {
      for (let c = 0; c < 6; c += 1) rows.push(written[k + c]);
      starts.push(written[k + 6]);
    }
    waiting = [];
    leaving = [];
    written = [];
    await tell(Float32Array.from(rows), Uint8Array.from(starts));
    cutSince = true;
  };
  // The points of a pass that are cut, in the pieces the toolpath is written
  // in (runs, below): a point left out, or one the move to would go through
  // the model, begins a new piece, and the tool is taken out and brought in
  // again between the pieces. What it would sweep from one piece to the next
  // is cut by nothing, so is told to the stock here no more than there.
  const piecesOf = (pass, index, kept) => {
    let open = false;
    const cut = [];
    pass.forEach((drive, step) => {
      const k = index + step;
      if (!kept(k)) {
        open = false;
        return;
      }
      if (!open || broken[k]) begins[k] = 1;
      open = true;
      cut.push(k);
    });
    return cut;
  };
  const cells = backend.stockTop && backend.solid ? await backend.solidGet() : null;
  // The shank where it is wider than the cutting end, and the holder, cut
  // nothing: a point that would put them into stock left standing is left
  // out as well. Most are settled by asking whether any stock at all stands
  // over the box round them; the rest, by the tool's own columns. Asked
  // layer by layer, against the stock as the layer before it left it.
  const wider = { primitives: shape.primitives.filter((p) => p.part === PART.HOLDER && Math.max(p.r0, p.r1) > shape.info[3] + 1e-6), info: shape.info };
  let inHolder = 0;
  const queued = [];
  const boxes = [];
  const bottoms = [];
  const columns = cells ? new Columns({ ...backend.solid, top: setup.stock.max[2] }) : null;
  const holders = async () => {
    if (!queued.length) return;
    await carved();
    const rects = new Float32Array(queued.length * 4);
    queued.forEach((k, at) => rects.set(boxes[at], at * 4));
    const high = await backend.solidHigh(rects);
    const doubt = [];
    const places = [];
    queued.forEach((k, at) => {
      if (high[at] > bottoms[at] - 1e-6) {
        doubt.push(k);
        places.push(boxes[at]);
      }
    });
    if (doubt.length) {
      const asking = new Asking(backend, columns);
      const asked = doubt.map((k) => asking.pose(wider, pose(k)));
      const answers = await asking.end();
      doubt.forEach((k, at) => {
        if (answers[asked[at]] > -Infinity) {
          buried[k] = 1;
          buriedPoints += 1;
          inHolder += 1;
        }
      });
    }
    queued.length = 0;
    boxes.length = 0;
    bottoms.length = 0;
  };
  if (backend.stockTop) {
    onProgress(0.45, "Checking the stock left");
    const before = await backend.stockGet();
    if (cells) {
      const depth = new Float32Array(total);
      // Rows for the cells: each pose's tip, then the tool axis.
      const all = [];
      for (let k = 0; k < total; k += 1) if (valid[k]) all.push(k);
      const atStart = await backend.solidRay(rowsOf(all));
      all.forEach((k, at) => {
        depth[k] = atStart[at];
      });
      // Passes come in layers where the strategy says so (pass.layer): each
      // layer is cut into the stock the layer before left, and the passes of
      // one layer do not lie over one another. A pass without a layer is a
      // layer of its own.
      const groups = [];
      let open = null;
      let offset = 0;
      for (const pass of passes) {
        const layer = Number.isInteger(pass.layer) ? pass.layer : null;
        if (!open || open.layer !== layer) {
          open = { layer, passes: [] };
          groups.push(open);
        }
        open.passes.push([pass, offset]);
        if (layer === null) open = null;
        offset += pass.length;
      }
      for (const group of groups) {
        const doubt = [];
        for (const [pass, at] of group.passes) {
          pass.forEach((drive, step) => {
            const k = at + step;
            if (valid[k] && depth[k] > allowed) doubt.push(k);
          });
        }
        // All that was passed for cutting goes into the stock first; then
        // what looked too deep is asked again, for the passes before may
        // have cleared its way.
        if (doubt.length && cutSince) {
          await carved();
          const now = await backend.solidRay(rowsOf(doubt));
          doubt.forEach((k, at) => {
            depth[k] = now[at];
          });
        }
        for (const [pass, at] of group.passes) {
          pass.forEach((drive, step) => {
            const k = at + step;
            if (!valid[k] || depth[k] > allowed || !wider.primitives.length) return;
            const box = toolBox(wider, pose(k));
            boxes.push([box[0], box[1], box[3], box[4]]);
            bottoms.push(box[2]);
            queued.push(k);
          });
        }
        // Before any of the layer is cut, so that what it leaves out is left
        // out of the stock here as it is when the toolpath is written: cut
        // here all the same, the later layers would be told the stock was
        // clear where in the end it is left standing.
        await holders();
        for (const [pass, at] of group.passes) {
          await carve(piecesOf(pass, at, (k) => {
            if (!valid[k] || buried[k]) return false;
            if (depth[k] > allowed) {
              buried[k] = 1;
              buriedPoints += 1;
              return false;
            }
            return true;
          }));
        }
      }
    } else {
      let index = 0;
      for (const pass of passes) {
        // What this pass cuts and what lies too deep under stock, as the
        // stock stands; a pass told apart only because the ones before it,
        // not yet carved, have cleared its way is asked again once they are.
        const judge = () => {
          const cut = [];
          const deep = [];
          pass.forEach((drive, at) => {
            const k = index + at;
            if (valid[k]) (stockLeft(backend, shape, pose(k)) > maxStock ? deep : cut).push(k);
          });
          return { cut, deep };
        };
        let verdict = judge();
        if (verdict.deep.length && waiting.length) {
          await carved();
          verdict = judge();
        }
        for (const k of verdict.deep) {
          buried[k] = 1;
          buriedPoints += 1;
        }
        if (verdict.cut.length) {
          const deep = new Set(verdict.deep);
          await carve(piecesOf(pass, index, (k) => valid[k] && !deep.has(k)));
        }
        index += pass.length;
      }
    }
    await carved();
    await backend.stockSet(before);
    if (cells) await backend.solidSet(cells);
    waiting = [];
  }

  // 4. Link the passes and write the moves.
  onProgress(0.5, "Linking passes");
  const toolpath = new Toolpath({ name, strategy: params.strategy, toolId: tool.id, axisMode: axisOptions.mode });
  const emitter = new Emitter(toolpath, machine, { maxAngleStep: maxStep });
  const flags = (k) => ({ lifted: lifted[k], normal: [dropped.n[k * 3], dropped.n[k * 3 + 1], dropped.n[k * 3 + 2]] });
  // Cut passes are runs of valid points; a point that could not be held
  // clear of the model, or reached from the one before, ends one run and
  // starts the next. A point on its own is no pass: reaching it is a plunge
  // and a retreat that leaves a dimple, and costs a link like any pass.
  const runs = [];
  let singlePoints = 0;
  const keep = (run) => {
    if (run.length > 1) runs.push(run);
    else singlePoints += run.length;
  };
  let index = 0;
  for (const pass of passes) {
    let run = [];
    for (let at = 0; at < pass.length; at += 1) {
      const k = index + at;
      if (broken[k] && run.length) {
        keep(run);
        run = [];
      }
      if (valid[k] && !buried[k]) run.push(k);
      else if (run.length) {
        keep(run);
        run = [];
      }
    }
    keep(run);
    index += pass.length;
  }

  // Plan every link, then check them all in a few engine calls. The model
  // alone decides which ways are possible; which one is made is picked when
  // the link is written, by the stock as it stands by then, as is whether a
  // slide may be used.
  onProgress(0.5, "Checking the links");
  const inStock = stockAbove(backend, shape, linkOptions);
  const margin = linkOptions.stockClearance + 0.3;
  const pad = linkOptions.stockClearance;
  let previousEnd = null;
  const links = runs.map((run) => {
    const link = planLink({ shape, from: previousEnd, to: pose(run[0]), options: linkOptions, reach, backend: cells ? { stockTop: null } : backend, lean: Boolean(cells) });
    previousEnd = pose(run[run.length - 1]);
    return link;
  });
  if (previousEnd) links.push(planFinal(previousEnd, linkOptions, reach, shape, Boolean(cells)));
  let probe = probeRows(links);
  // Whether the tool is clear where each probe puts it is all the ways need to know.
  if (probe.length) applyProbe(links, await backend.free(shape, probe));
  // The stock before the start of a pass, along the tool axis: asked from the
  // tip and from points over the cutting end's face, for at the edge of the
  // stock the tip can hang off it while the end still lies over it. By the
  // stock as it stands now, which can only have less by the time the pass is
  // cut, so the way in is never taken further as a rapid than it may be. The
  // last stretch in is cut at the plunge feed through that stock; how long
  // it is, back from the cut along the way in, is link.approachDistance.
  const approachOf = (link, ahead) => {
    link.ahead = Math.max(0, ahead);
    // A leaning tool's cutting end hangs below its tip: the rapid stops that much further out too. Not one held flat: what hangs below its tip then is its side, and the way in along the axis does not lead with it.
    const cutting = { primitives: shape.primitives.filter((p) => p.part !== PART.HOLDER), info: shape.info };
    link.approachDistance = FEED_PLANE + link.ahead + (link.to.k > 0.25 ? Math.max(0, -belowTip(cutting, link.to.k)) : 0) + backend.solid.h;
    // On the tool's axis, back from the cut; whether a way in lies along it is seen per way (link.mjs, enterEnd).
    link.approach = { x: link.to.x + link.to.i * link.approachDistance, y: link.to.y + link.to.j * link.approachDistance, z: link.to.z + link.to.k * link.approachDistance };
  };
  // Points over the face of the cutting end, each where it is as wide as its
  // offset from the axis: its height up the axis, that offset, and the turn
  // round the axis.
  const face = [[0, 0, 0]];
  for (const share of [0.5, 0.9]) {
    const offset = share * shape.info[3];
    const outer = (height) => Math.max(0, ...shape.primitives.filter((p) => p.part !== PART.HOLDER).map((p) => {
      if (p.kind !== 0) return height < p.h0 || height > p.h1 ? -1 : p.r0 + ((p.r1 - p.r0) * (height - p.h0)) / (p.h1 - p.h0);
      const across = height - p.h0;
      return Math.abs(across) <= p.r0 ? p.ring + Math.sqrt(Math.max(0, p.r0 * p.r0 - across * across)) : -1;
    }));
    let height = 0;
    while (height < shape.info[2] && outer(height) < offset - 1e-9) height += 0.02;
    for (let k = 0; k < 8; k += 1) face.push([height, offset, (k / 8) * Math.PI * 2]);
  }
  const faceRows = (to) => {
    const [u, v] = toolBasis([to.i, to.j, to.k]);
    const rows = [];
    for (const [height, offset, turn] of face) {
      const across = [0, 1, 2].map((axis) => (u[axis] * Math.cos(turn) + v[axis] * Math.sin(turn)) * offset);
      rows.push(to.x + to.i * height + across[0], to.y + to.j * height + across[1], to.z + to.k * height + across[2], to.i, to.j, to.k);
    }
    return rows;
  };
  {
    // Every pass in one asking.
    const rows = [];
    for (const link of links) if (link.to) rows.push(...faceRows(link.to));
    const depths = cells && rows.length ? await backend.solidRay(Float32Array.from(rows)) : null;
    let at = 0;
    for (const link of links) {
      if (!link.to) continue;
      approachOf(link, cells ? Math.max(...depths.subarray(at, at + face.length)) : stockLeft(backend, shape, link.to));
      at += face.length;
    }
  }
  // A way's moves for the stock cells, each by what it is (link.mjs,
  // movesOf): the sink whole; the way in along the axis as far as the rapid
  // goes; the move across. Each is asked how much stock lies in the tool.
  // Resolves the jobs and, among them, the one for the way in.
  const askMoves = (asking, link, way, fed = true) => {
    const moves = way.moves || {};
    const jobs = [];
    let enter = -1;
    if (fed && moves.sink) jobs.push(asking.pose(shape, moves.sink.a, { rise: moves.sink.b.z - moves.sink.a.z, pad }));
    // The way in along the tool axis as one sweep of the tool, not pose by
    // pose. Only of a way through no stock: one through stock feeds through
    // whatever stands before the cut, as it does through what is over the
    // tool, from where the stock is met (feedPlans).
    const rapid = fed ? enterMove(link, way) : null;
    if (rapid) {
      enter = jobs.length;
      jobs.push(asking.sweep(shape, rapid.a, [-apart(rapid.a, rapid.b), 0], { pad }));
    }
    // The way across is kept by its two ends (link.mjs, found): sampled here, every half millimetre.
    if (moves.transit && moves.transit.length > 1) {
      const [a, b] = moves.transit;
      jobs.push(asking.path(shape, [a, ...along(a, b, 0.5)], { pad }));
    }
    return { jobs, enter };
  };
  // The moves out of a cut, along the tool axis and then straight up, go
  // apart from the rest: what the tool already reaches where each starts it
  // goes on touching (Columns.leaving); anything else along the move is stock
  // in the way. Asked by the tool's own volume, not grown: the cut itself
  // leaves slivers of cells thinner than a cell against the model's walls,
  // within any clearance of the tool, and rising past them touches nothing.
  // Adds to `asking`; what it returns says, once the cells have answered,
  // whether each way in the list leaves its cut clear.
  const askLeaving = (asking, list) => {
    const built = [];
    list.forEach((way, w) => {
      const moves = way.moves || {};
      for (const move of [moves.lead, moves.rise && { ...moves.rise, vertical: true }]) {
        if (!move) continue;
        asking.begin();
        // Straight up, or along the tool axis: the tool swept whole; any other
        // straight move, pose by pose. (A tool held flat leaves a cut straight up.)
        const run = (move.b.x - move.a.x) * move.a.i + (move.b.y - move.a.y) * move.a.j + (move.b.z - move.a.z) * move.a.k;
        const length = apart(move.a, move.b);
        const rows = move.vertical
          ? columns.leaving(shape, move.a, null, { rise: move.b.z - move.a.z })
          : Math.abs(Math.abs(run) - length) < 1e-6
            ? columns.leaving(shape, move.a, null, { axial: [Math.min(0, run), Math.max(0, run)] })
            : columns.leaving(shape, move.a, [move.a, ...along(move.a, move.b, 0.5)], { pad: 0 });
        built.push({ w, job: asking.endRaw(), rows });
      }
    });
    return () => {
      const clear = list.map(() => true);
      for (const entry of built) {
        if (clear[entry.w]) clear[entry.w] = columns.leavingClear(asking.rowHeights(entry.job), entry.rows, backend.solid.h);
      }
      return clear;
    };
  };
  // The ways found so far, judged against the stock as it stood at the start
  // of the operation: a way clear of that is clear whenever it is made, and
  // a link without such a way is searched on. The ways across, low down, are
  // left out here: each is a long path asked pose by pose, most are never
  // wanted, and one that is wanted is asked about the stock as it stands
  // when it is made. A few hundred ways at a time, so that no more is asked
  // at once than the engine takes in a handful of calls.
  const judgeStart = async () => {
    const fresh = [];
    const rising = [];
    for (const link of links) {
      // A link with a way already clear at the start needs no other judged.
      const settled = [...link.ways.plane, ...link.ways.low].some((way) => way.freeAtStart);
      for (const way of [...link.ways.low, ...link.ways.plane]) {
        if (!way.fresh) continue;
        way.fresh = false;
        way.freeAtStart = false;
        fresh.push(way);
        if (way.kind === "plane" && !settled) rising.push({ link, way });
      }
    }
    if (!fresh.length) return;
    if (!cells) {
      fresh.forEach((way) => {
        way.freeAtStart = !(way.rise.some(inStock.here) || way.transit.some(inStock.here));
      });
      return;
    }
    for (let at = 0; at < rising.length; at += 300) {
      const round = rising.slice(at, at + 300);
      const asking = new Asking(backend, columns);
      const jobs = round.map(({ link, way }) => (way.moves ? askMoves(asking, link, way).jobs : [asking.path(shape, way.rise, { pad }), asking.path(shape, way.transit, { pad })]));
      const read = askLeaving(asking, round.map((entry) => entry.way));
      const answers = await asking.end();
      const leaving = read();
      round.forEach((entry, w) => {
        entry.way.freeAtStart = leaving[w] && jobs[w].every((job) => answers[job] === -Infinity);
      });
    }
  };
  const empty = new Uint8Array(0);
  const search = async (links, distance, more, force = false) => {
    probe = levelProbes(links, distance, more, force);
    if (!links.some((link) => link.level)) return false;
    applyLevel(links, probe.length ? await backend.free(shape, probe) : empty, force);
    probe = probeRows(links);
    applyRoutes(links, probe.length ? await backend.free(shape, probe) : empty);
    return true;
  };
  // The links of the list judged at the start and searched to the full reach.
  const settle = async (list) => {
    await judgeStart();
    for (let level = 0; ; level += 1) {
      const distance = Math.min(reach, linkOptions.clearance * 2 ** level);
      if (!(await search(list, distance, undefined, true))) break;
      await judgeStart();
      if (distance >= reach) break;
    }
  };
  await settle(links);
  // A tool that cannot get out to the clearance plane, straight up or along
  // its axis, and has no slide to make instead, has no safe move to make next.
  const noWay = (link) => {
    const leaving = !link.to || link.out !== "vertical";
    const p = leaving ? link.from : link.to;
    return `No safe way ${leaving ? "out of the pass ending" : "into the pass starting"} at X${p.x.toFixed(2)} Y${p.y.toFixed(2)} Z${p.z.toFixed(2)}: straight up and along the tool axis are both blocked. Try another tool axis, a longer tool or a smaller one.`;
  };
  // One link planned like the rest: probed against the model, told how much
  // stock stands before the pass it leads to, and searched as the others were.
  const planned = async (from, to) => {
    const link = to ? planLink({ shape, from, to, options: linkOptions, reach, backend: cells ? { stockTop: null } : backend, lean: Boolean(cells) }) : planFinal(from, linkOptions, reach, shape, Boolean(cells));
    const rows = probeRows([link]);
    if (rows.length) applyProbe([link], await backend.free(shape, rows));
    await carved();
    if (to) approachOf(link, cells ? Math.max(...(await backend.solidRay(Float32Array.from(faceRows(to))))) : stockLeft(backend, shape, to));
    await settle([link]);
    return link;
  };
  // Whether the tool can be got to each of these points and out of them
  // again, rising to `height`: asked as the retract at the end of a
  // toolpath is planned from each, by the model alone and out to the full
  // reach. The way into a cut is the way out of it, backwards.
  const opens = async (indices, height) => {
    const list = indices.map((k) => planFinal(pose(k), linkOptions, reach, shape, Boolean(cells), height));
    const rows = probeRows(list);
    if (rows.length) applyProbe(list, await backend.free(shape, rows));
    for (let level = 0; ; level += 1) {
      const distance = Math.min(reach, linkOptions.clearance * 2 ** level);
      if (!(await search(list, distance, () => true, true))) break;
      if (distance >= reach) break;
    }
    return list.map((link) => link.ways.plane.length > 0);
  };
  // A pass the tool could not be got out of at its end, nor into at its
  // start, is cut short of that point: back to the last point the tool can
  // be got out from, on from the first it can be brought to. Whether each
  // point will do is asked a few dozen at a time from the end that is shut
  // in. A pass with no such point, or one that no way leads to from where
  // the tool stands, is left out whole. What is given up is kept for the
  // warning; a pass keeps its number through being cut.
  const OPENS_AT_A_TIME = 64;
  const openPoint = async (run, leaving, height) => {
    if (leaving) {
      for (let high = run.length; high > 0; high -= OPENS_AT_A_TIME) {
        const low = Math.max(0, high - OPENS_AT_A_TIME);
        const here = await opens(run.slice(low, high), height);
        for (let at = high - 1; at >= low; at -= 1) if (here[at - low]) return at;
      }
      return -1;
    }
    for (let low = 0; low < run.length; low += OPENS_AT_A_TIME) {
      const high = Math.min(run.length, low + OPENS_AT_A_TIME);
      const here = await opens(run.slice(low, high), height);
      for (let at = low; at < high; at += 1) if (here[at - low]) return at;
    }
    return run.length;
  };
  const part = (run, from, to) => Object.assign(run.slice(from, to), run.tag ? { tag: run.tag } : {});
  const givenUp = { short: 0, passes: new Set(), whole: 0, wholePoints: 0, first: null };
  const giveUp = (run, indices, whole = false) => {
    if (!indices.length) return;
    if (whole) {
      givenUp.whole += 1;
      givenUp.wholePoints += indices.length;
    } else {
      givenUp.short += indices.length;
      givenUp.passes.add(run.tag || (run.tag = givenUp.passes.size + 1));
    }
    if (!givenUp.first) givenUp.first = pose(indices[0]);
  };
  // The pass a link leads to, left out whole, and the links either side of it made one.
  const leftOutWhole = async (at) => {
    const link = links[at];
    giveUp(runs[at], runs[at], true);
    runs.splice(at, 1);
    const after = links[at + 1];
    links.splice(at, 2, ...(link.from || after.to ? [await planned(link.from, after.to)] : []));
  };
  // The first pass of the program is another such: the program's first move
  // is a rapid straight to where the tool enters it, so that has to be
  // somewhere the tool can come down to from the clearance plane, not a way
  // in along the tool axis from beside the model.
  for (;;) {
    const at = links.findIndex((link) => !link.slideFree && (link.stuck || (!link.from && link.to && !link.ways.plane.length)));
    if (at < 0) break;
    const link = links[at];
    // Which end is shut in, by the height this link rises to.
    const shut = async (k) => {
      const here = await opens([k], link.height);
      return !here[0];
    };
    const outShut = Boolean(link.from) && link.out !== "vertical" && (await shut(runs[at - 1][runs[at - 1].length - 1]));
    const inShut = Boolean(link.to) && link.in !== "vertical" && (await shut(runs[at][0]));
    if (outShut) {
      const run = runs[at - 1];
      const cut = await openPoint(run, true, link.height);
      if (cut < 1) {
        giveUp(run, run, true);
        runs.splice(at - 1, 1);
        const from = links[at - 1].from;
        links.splice(at - 1, 2, ...(link.to || from ? [await planned(from, link.to)] : []));
      } else {
        giveUp(run, run.slice(cut + 1));
        runs[at - 1] = part(run, 0, cut + 1);
        links[at] = await planned(pose(run[cut]), link.to);
      }
    } else if (inShut) {
      const run = runs[at];
      const cut = await openPoint(run, false, link.height);
      if (run.length - cut < 2) await leftOutWhole(at);
      else {
        giveUp(run, run.slice(0, cut));
        runs[at] = part(run, cut, run.length);
        links[at] = await planned(link.from, pose(run[cut]));
      }
    } else if (!link.to) {
      throw new Error(noWay(link));
    } else {
      // No way leads from where the tool stands to the next pass, though it can leave the one and come to the other.
      await leftOutWhole(at);
    }
  }
  // One link planned like the rest, for a pass that comes after one left
  // out when the toolpath is written: its link was planned from the end of
  // that pass, where the tool never is. `to` null: the retract at the end.
  const replan = async (from, to) => {
    const link = await planned(from, to);
    if (link.stuck && !link.slideFree) throw new Error(noWay(link));
    return link;
  };
  // The tool from one pose straight to another for the cells: whole where the
  // move is straight up or down or along the tool axis, pose by pose
  // otherwise.
  const swept = (asking, tool, a, b, { pad: grow = 0 } = {}) => {
    const run = (b.x - a.x) * a.i + (b.y - a.y) * a.j + (b.z - a.z) * a.k;
    const length = apart(a, b);
    if (!(length > 1e-6)) return null;
    if (Math.abs(Math.abs(b.z - a.z) - length) < 1e-6) return asking.pose(tool, a, { rise: b.z - a.z, pad: grow });
    if (Math.abs(Math.abs(run) - length) < 1e-6) return asking.sweep(tool, a, [Math.min(0, run), Math.max(0, run)], { pad: grow });
    return asking.path(tool, [a, ...along(a, b, 0.5)], { pad: grow });
  };
  // Whether no stock lies in the tool along the moves of a way: by the
  // cells, its whole volume in every column under it, each move as above; by
  // the height map otherwise, as far as that can tell. Fed false: a way
  // whose plunge goes through stock, so only its rapids are asked about the
  // cutting end; but the collet, or a shank wider than the cutting end, cuts
  // nothing, and is asked about along the fed moves too. The stock is told
  // about the passes cut so far only when something is about to ask it: a
  // link with a way clear at the start needs it not.
  const clearOfStock = async (link, rise, transit, way = null, fed = true) => {
    await carved();
    if (!cells || !way || !way.moves) {
      const paths = (fed ? [rise, transit] : [transit]).filter((poses) => poses.length);
      if (!paths.length) return true;
      const tops = await stockAlong(backend, columns, shape, paths, { pad, inStock });
      return tops.every((top) => top === -Infinity);
    }
    const asking = new Asking(backend, columns);
    const { jobs, enter } = askMoves(asking, link, way, fed);
    // By the holder's own volume, as at the cut points: the skin a cut leaves
    // on the part's upright faces stands within any clearance of it.
    const held = fed ? [] : throughMoves({ ...link, route: way }).map((move) => swept(asking, wider, move.a, move.b)).filter(Boolean);
    // The moves out of the cut, as a rapid may make them, are asked only of a
    // way through no stock: one that goes through stock feeds out through
    // whatever stands over the cutting end.
    const read = fed ? askLeaving(asking, [way]) : null;
    const answers = await asking.end();
    // Stock before the way in lies before the cut alike however far out the way starts, so no way further out gets past it. Not a reason to refuse the way: the tool feeds from where that stock is met (feedPlans).
    link.enterBlocked = fed && enter >= 0 && answers[jobs[enter]] !== -Infinity;
    // How the way stands: 2, no stock met at all; 1, the moves out of the cut met no more than what the tool reaches at the cut (Columns.leaving), or only the rapids were asked; 0, more than that.
    const left = read ? read()[0] : true;
    if (!left) return 0;
    if (!jobs.every((job, at) => at === enter || answers[job] === -Infinity) || !held.every((job) => answers[job] === -Infinity)) return 0;
    return fed && left === true ? 2 : 1;
  };
  // For a link whose ways all go through stock when it is written: one
  // distance further out along the tool axis than has been searched for it,
  // past where the planning stopped, every way looked for. Says whether
  // there was one.
  const further = (link) => {
    if (link.enterBlocked) return false;
    const done = link.searched || 0;
    const distance = Math.min(reach, (done || 0.5 * linkOptions.clearance) * 2);
    if (distance <= done) return false;
    return search([link], distance, () => true, true);
  };
  // For a way through stock, each of its straight moves and where the plunge
  // feed starts on it (feedPlan): a move straight up or down asked whole, any
  // other pose by pose, every half millimetre.
  const feedPlans = async (link) => {
    await carved();
    const asking = new Asking(backend, columns);
    // A way straight up or down is judged whole, by the highest material over the tool, which is exact for a tool held upright; one held otherwise is asked again, in halves, for how far it goes before it meets anything. Any other move pose by pose, every half millimetre.
    const upright = (pose) => pose.k > 0.95;
    const moves = [];
    for (const move of throughMoves(link)) {
      if (!samePlace(move.a, move.b)) {
        const count = Math.max(1, Math.ceil(apart(move.a, move.b) / 0.5));
        // The tool grown by half a cell, and as it is: the first says where it comes within a cell's skin of stock, as at the wall of a cut it runs along; the second where it meets stock itself.
        const samples = [];
        const itself = [];
        for (let k = 0; k <= count; k += 1) {
          const pose = interpolatePose(move.a, move.b, k / count);
          samples.push(asking.pose(shape, pose, { pad: 0.25 }));
          itself.push(asking.pose(shape, pose, { pad: 0 }));
        }
        moves.push({ ...move, samples, itself });
        continue;
      }
      const rise = move.b.z - move.a.z;
      const whole = asking.pose(shape, move.a, { rise });
      // Whether the tool, risen by a distance from where the move starts, has material in it.
      const met = async (risen) => {
        const job = asking.pose(shape, move.a, { rise: risen });
        return (await asking.end())[job] > -Infinity;
      };
      let contact;
      // The tool is not as tall in every column (its cutting end slimmer than its shank or holder): the highest material over it may lie over the wide part, above material the slim part meets sooner. So, rising: where the material lies lowest over it. By halving in seven at a time, the poses of a round asked together, three rounds: to a seventh of a seventh of a seventh of the rise, a quarter of a millimetre here.
      if (!upright(move.a) && rise > 0 && (await met(rise))) {
        let low = 0;
        let high = rise;
        for (let round = 0; round < 3; round += 1) {
          const jobs = [];
          for (let k = 1; k <= 6; k += 1) jobs.push(asking.pose(shape, move.a, { rise: low + ((high - low) * k) / 7 }));
          const metAt = await asking.end();
          let first = high;
          for (let k = 0; k < 6; k += 1) {
            if (metAt[jobs[k]] > -Infinity) {
              first = low + ((high - low) * (k + 1)) / 7;
              break;
            }
          }
          low = Math.max(low, first - (high - low) / 7);
          high = first;
        }
        contact = high;
      }
      moves.push({ ...move, whole, contact });
    }
    const answers = await asking.end();
    const plans = {};
    for (const move of moves) {
      const rise = move.b.z - move.a.z;
      if (Number.isInteger(move.whole) && move.contact !== undefined) {
        // Feeding from a margin before the tool meets anything (nothing within the last half cell of that is sure to be met), to where the tool's lowest point is a margin above the highest material.
        const from = Math.max(0, (move.contact - margin - 0.5 * backend.solid.h) / rise);
        plans[move.name] = { feed: [from, Math.max(from, Math.min(1, (answers[move.whole] + margin - (move.a.z + belowTip(shape, move.a.k))) / rise))] };
      } else if (Number.isInteger(move.whole)) plans[move.name] = feedPlan(shape, move.a, move.b, { top: answers[move.whole], margin });
      else {
        const plan = feedPlan(shape, move.a, move.b, { samples: move.samples.map((at) => answers[at] > -Infinity), margin });
        // Of the fed stretch, where the tool itself meets stock: cut at the plunge feed; the rest of it, where it comes no closer than a cell's skin to stock, at the link's rate.
        const deep = plan ? feedPlan(shape, move.a, move.b, { samples: move.itself.map((at) => answers[at] > -Infinity), margin }) : null;
        plans[move.name] = plan ? { ...plan, plunge: deep ? deep.feed : null } : null;
      }
    }
    return plans;
  };
  // What the stock says about one link just before it is written, by the
  // stock as it stands then: which of its ways to make, whether its slide is
  // through no more stock than a pass would cut, and where the way meets
  // stock.
  const stockOf = async (link) => {
    link.enterBlocked = false;
    const way = await chooseWay(link, (rise, transit, option, fed) => clearOfStock(link, rise, transit, option, fed), further);
    if (way) link.route = way;
    let slide = link.slideFree;
    let through = null;
    const ahead = link.to ? link.ahead : 0;
    if (cells) {
      if (slide) {
        // The slide may go through no more than the skin a pass cuts: the
        // tool raised by that must meet no stock along it.
        await carved();
        const { viaFrom, viaTo } = link.slide;
        const [top] = await stockAlong(backend, columns, shape, [[viaFrom, ...along(viaFrom, viaTo, 0.5)]], { lift: Math.max(1, ahead + 1) });
        slide = top === -Infinity;
      }
      if (link.route && link.route.throughStock) through = await feedPlans(link);
      // A way through no stock but for what stands before its way in: of that move alone, from where the stock is met.
      else if (link.route && link.enterBlocked) through = { inLow: (await feedPlans(link)).inLow };
    }
    return { way, slide, inStock: cells ? null : inStock, through, ahead };
  };

  // Whether the tool can leave the cut it is in by some way. The cutting end
  // may feed out through whatever stands over it, as a way through stock
  // does; the collet, or a shank wider than the cutting end, cuts nothing and
  // must be clear along the moves out (link.mjs, throughMoves). Where it is
  // not, no pass left out would free it.
  const outClear = async (link) => {
    if (!link.from || !cells) return true;
    const all = [...link.ways.plane, ...link.ways.low];
    if (all.some((way) => !way.moves)) return true;
    const asking = new Asking(backend, columns);
    const held = all.map((way) => throughMoves({ ...link, route: way }).filter((move) => move.name.startsWith("out")).map((move) => swept(asking, wider, move.a, move.b)).filter(Boolean));
    const answers = await asking.end();
    return held.some((jobs) => jobs.every((job) => answers[job] === -Infinity));
  };
  // With FACAM_DEBUG set, for a link that has no way when its turn comes:
  // what was found for it, and what the stock says of it.
  const explain = async (title, link) => {
    await carved();
    const f = (p) => (p ? `(${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}) k=${p.k.toFixed(2)}` : "null");
    console.log(`${title}: ${f(link.from)} -> ${f(link.to)}; out ${link.out}, in ${link.in}; ahead ${(link.ahead || 0).toFixed(2)}; approach ${f(link.approach)}; entry ${f(link.entry && link.entry.start)}, ${f(link.entry && link.entry.above)}; exit ${f(link.exit && link.exit.start)}, ${f(link.exit && link.exit.above)}; slide ${Boolean(link.slide)}`);
    if (!cells) return;
    for (const way of [...link.ways.plane, ...link.ways.low]) {
      const moves = Object.entries(way.moves || {}).map(([name, m]) => `${name}: ${Array.isArray(m) ? `${m.length} poses` : `${f(m.a)} -> ${f(m.b)}`}`);
      console.log(`  ${way.kind} ${way.way} ${way.distance}: clear at the start ${Boolean(way.freeAtStart)}; now ${await clearOfStock(link, way.rise, way.transit, way)}; rapids ${await clearOfStock(link, [], way.transit, way, false)}; ${moves.join("; ")}`);
    }
    const asking = new Asking(backend, columns);
    // The collet at the cut the link leads to, and along the fed moves.
    const jobs = [];
    if (link.to) jobs.push({ name: "the wider parts at the cut", job: asking.pose(wider, link.to) });
    for (const way of link.ways.plane.slice(0, 1)) {
      if (!way.moves) continue;
      for (const move of throughMoves({ ...link, route: way })) jobs.push({ name: `the wider parts along ${move.name}`, job: swept(asking, wider, move.a, move.b) });
      // The moves out of the cut, as they are asked when the link is written.
      for (const move of [way.moves.lead, way.moves.rise && { ...way.moves.rise, vertical: true }]) {
        if (!move) continue;
        const run = (move.b.x - move.a.x) * move.a.i + (move.b.y - move.a.y) * move.a.j + (move.b.z - move.a.z) * move.a.k;
        const length = apart(move.a, move.b);
        asking.begin();
        const rows = move.vertical ? columns.leaving(shape, move.a, null, { rise: move.b.z - move.a.z }) : Math.abs(Math.abs(run) - length) < 1e-6 ? columns.leaving(shape, move.a, null, { axial: [Math.min(0, run), Math.max(0, run)] }) : columns.leaving(shape, move.a, [move.a, ...along(move.a, move.b, 0.5)], { pad: 0 });
        jobs.push({ name: move.vertical ? "rise" : "lead", job: asking.endRaw(), rows });
      }
    }
    const answers = await asking.end();
    const rows = asking.columns.rows;
    for (const entry of jobs) {
      if (entry.job === null || entry.job === undefined) continue;
      const { batch, from, to } = asking.jobs[entry.job];
      const heights = asking.answers[batch];
      const shown = [];
      for (let r = from; r < to && shown.length < 4; r += 1) {
        if (!(heights[r] > -Infinity)) continue;
        shown.push(`(${rows[r * 4].toFixed(2)}, ${rows[r * 4 + 1].toFixed(2)}) tool ${rows[r * 4 + 2].toFixed(2)}..${rows[r * 4 + 3].toFixed(2)} material ${heights[r].toFixed(2)}`);
      }
      const clearText = entry.rows ? `; leaving clear ${columns.leavingClear(asking.rowHeights(entry.job), entry.rows, backend.solid.h)}` : "";
      console.log(`  ${entry.name}: ${Number.isInteger(entry.job) && !entry.rows ? answers[entry.job] : `${Array.from(heights.subarray(from, to)).filter((v) => v > -Infinity).length} columns with material`}${clearText}${shown.length ? `; first ${shown.join("; ")}` : ""}`);
    }
  };

  // The stock before each pass was asked for when the links were planned, of
  // the stock as it stood then. By the time a pass is cut there is less of
  // it, the passes before having cut into it, so the way in can then be a
  // rapid further than was allowed for. Asked again as the toolpath is
  // written, a few dozen links at a time: by the stock as it stands at the
  // start of each batch, which is as much as there will be at any of them.
  const AHEAD_BATCH = 64;
  let askedFrom = -1;
  const aheadAgain = async (from) => {
    if (!cells || (askedFrom <= from && from < askedFrom + AHEAD_BATCH)) return;
    await carved();
    const links2 = [];
    const rows = [];
    for (let k = from; k < Math.min(links.length, from + AHEAD_BATCH); k += 1) {
      if (!links[k].to) continue;
      links2.push(links[k]);
      rows.push(...faceRows(links[k].to));
    }
    if (!rows.length) {
      askedFrom = from;
      return;
    }
    const depths = await backend.solidRay(Float32Array.from(rows));
    links2.forEach((link, at) => {
      const before = link.approachDistance;
      approachOf(link, Math.max(...depths.subarray(at * face.length, (at + 1) * face.length)));
      // A way found clear of the stock at the start was asked about a shorter rapid than the way in now allows: left to the stock as it stands when the link is made.
      if (link.approachDistance < before - 1e-6) for (const way of [...link.ways.plane, ...link.ways.low]) way.freeAtStart = false;
    });
    askedFrom = from;
  };

  onProgress(0.6, "Writing the toolpath");
  const ways = { slide: 0, vertical: 0, direct: 0, axis: 0, through: 0 };
  let stayDown = 0;
  // The passes that no safe way led to when their turn came, by the stock as
  // it stood then: left out rather than failing the whole toolpath, with
  // what they would have cut left standing for the operations after.
  const leftOut = [];
  // Where the tool stands: the end of the last pass written. A pass left out
  // makes the next link, planned from the end of it, start from where the
  // tool is not: that link is planned again.
  let standing = null;
  let orphan = false;
  for (let r = 0; r < runs.length; r += 1) {
    const run = runs[r];
    if (orphan) {
      links[r] = await replan(standing, pose(run[0]));
      orphan = false;
    }
    await aheadAgain(r);
    const link = links[r];
    const now = await stockOf(link);
    if (!now.way && !now.slide) {
      if (process.env.FACAM_DEBUG) await explain("No way", link);
      // Out of the cut it is in the tool cannot get: no pass left out would
      // free it.
      if (!(await outClear(link))) throw new Error(noWay(link));
      leftOut.push(run);
      orphan = true;
      continue;
    }
    // A slide's last little way down is at the link's rate unless more than a
    // skin of stock lies before the cut.
    const firstPoint = toolpath.points.length;
    if (now.slide) emitLink(link, emitter, { feed, plunge, rapid, maxStep, inStock: now.inStock, enter: now.ahead > 1 ? null : linkOptions.linkFeed || feed });
    // The last stretch in to the cut is made at the plunge feed: a skin's
    // depth, and any stock the pass itself has to come through.
    else emitLink({ ...link, method: "retract" }, emitter, { feed, plunge, rapid, maxStep, inStock: now.inStock, through: now.through });
    // The moves that took the tool out of the cut before, queued for the
    // stock, and told to it before any link asks about it.
    const moves = now.slide ? [[link.from, link.slide.viaFrom], [link.slide.viaFrom, link.slide.viaTo], [link.slide.viaTo, link.to]] : throughMoves({ ...link, route: link.route }).filter((move) => move.name.startsWith("out")).map((move) => [move.a, move.b]);
    for (const [a, b] of moves) {
      if (!a || samePlace(a, b)) continue;
      [a, ...along(a, b, 0.5)].forEach((p, k) => leaving.push({ ...p, start: k === 0 ? 1 : 0 }));
    }
    const way = now.slide ? "slide" : link.route.throughStock ? "through" : link.route.way === "plane" ? "vertical" : link.route.way === "low" ? "direct" : "axis";
    ways[way] += 1;
    if (now.slide) stayDown += 1;
    Object.assign(emitter.previous, flags(run[0]));
    for (let k = 1; k < run.length; k += 1) emitter.moveTo(pose(run[k]), MOVE.CUT, feed * scales[run[k]], maxStep, flags(run[k]));
    // The pass as the toolpath has it, from the point its link brought the
    // tool to: the machine makes exactly those, to the last digit.
    const cutAt = toolpath.points.findIndex((p, at) => at >= firstPoint && p.move === MOVE.CUT);
    if (cutAt > firstPoint) write([toolpath.points[cutAt - 1], ...toolpath.points.slice(cutAt).filter((p) => p.move === MOVE.CUT)]);
    else await carve(run);
    standing = pose(run[run.length - 1]);
    if (r % 200 === 199) onProgress(0.6 + (0.38 * (r + 1)) / runs.length, "Writing the toolpath");
  }
  onProgress(0.99, "Finishing");
  let last = links[links.length - 1];
  if (standing) {
    await carved();
    if (orphan) last = links[links.length - 1] = await replan(standing, null);
    const out = await stockOf(last);
    if (!out.way && !out.slide) {
      if (process.env.FACAM_DEBUG) await explain("No way", last);
      throw new Error(noWay(last));
    }
    emitFinal(last, emitter, { rapid, maxStep, plunge, feed, inStock: out.inStock, through: out.through });
  }
  await carved();
  const stats = summarize(toolpath, { machine });
  const lastOut = links.length ? (last.out === "vertical" ? "vertical" : (last.route?.way ?? "none")) : "none";
  const leftOutPoints = leftOut.reduce((sum, run) => sum + run.length, 0);
  Object.assign(stats, {
    drives: total,
    noSurface: missing,
    blockedAxis: blocked,
    collideDropped: droppedCollide,
    lifted: liftedCount,
    clamped,
    raised,
    links: runs.length,
    stayDown,
    ways,
    brokenMoves,
    buriedPoints,
    inHolder,
    leftOut: leftOut.length,
    leftOutPoints,
    cutShort: givenUp.short,
    cutShortPasses: givenUp.passes.size,
    shutIn: givenUp.whole,
    shutInPoints: givenUp.wholePoints,
    singlePoints,
    lastOut,
    maxLift: lifted.reduce((m, value) => Math.max(m, value), 0),
    clearanceHeight: linkOptions.top + linkOptions.clearance,
    locked: locked.points,
    lockedLength: locked.length,
  });
  if (!stats.cutPoints) {
    if (missing === total) throw new Error("No toolpath: no drive point found the surface.");
    throw new Error(`No toolpath: of ${total} drive points, ${missing} found no surface, ${blocked} had something in the way along the tool axis, ${droppedCollide} could not be held clear of the model (the shank or holder would hit it) and ${givenUp.short + givenUp.wholePoints} lay where the tool could not be brought in or taken out without hitting the model. A shorter tool, a smaller stepover or a 5-axis tool axis may reach them.`);
  }
  const warnings = [];
  const info = {};
  if (locked.points) info["Table locked"] = `${Math.round((100 * locked.length) / stats.cutLength)} % of the cut, in ${locked.runs} run${locked.runs === 1 ? "" : "s"}`;
  if (buriedPoints - inHolder) warnings.push(`${(buriedPoints - inHolder).toLocaleString("en-US")} points lie under more than ${allowed.toFixed(allowed < 10 ? 1 : 0)} mm of stock left by the operations before, and are left out rather than ploughing through. Rough with a smaller tool first, cut in passes (Depth per pass), or raise "Most stock to enter".`);
  if (inHolder) warnings.push(`${inHolder.toLocaleString("en-US")} points would put the collet, or a shank wider than the cutting end, into stock left standing, and are left out. Rough that stock away from the side first (Roughing from the sides), or use a slimmer holder.`);
  const where = (p) => `X${p.x.toFixed(2)} Y${p.y.toFixed(2)} Z${p.z.toFixed(2)}`;
  const shutIn = "where the tool could not be brought in or taken out, along its axis or straight up, without hitting the model";
  if (givenUp.short) {
    const one = givenUp.short === 1;
    const passes = givenUp.passes.size === 1 ? "edge of a pass" : `edges of ${givenUp.passes.size.toLocaleString("en-US")} passes`;
    const stopping = givenUp.passes.size === 1 ? "pass stopping" : "passes stopping";
    warnings.push(`${givenUp.short.toLocaleString("en-US")} ${one ? "point" : "points"} at the ${passes} ${one ? "is" : "are"} ${shutIn}, and ${one ? "is" : "are"} left out, the ${stopping} short of ${one ? "it" : "them"}; the first is at ${where(givenUp.first)}. A longer or slimmer tool, or another tool axis, may reach ${one ? "it" : "them"}.`);
  }
  if (givenUp.whole) warnings.push(`${givenUp.whole.toLocaleString("en-US")} ${givenUp.whole === 1 ? "pass" : "passes"} (${givenUp.wholePoints.toLocaleString("en-US")} points), the first at ${where(givenUp.first)}, ${givenUp.whole === 1 ? "is" : "are"} ${shutIn}, or no way leads to ${givenUp.whole === 1 ? "it" : "them"} from the pass before, and ${givenUp.whole === 1 ? "is" : "are"} left out. A longer or slimmer tool, or another tool axis, may reach ${givenUp.whole === 1 ? "it" : "them"}.`);
  if (leftOut.length) {
    const first = pose(leftOut[0][0]);
    warnings.push(`${leftOut.length.toLocaleString("en-US")} ${leftOut.length === 1 ? "pass" : "passes"} (${leftOutPoints.toLocaleString("en-US")} points), the first at X${first.x.toFixed(2)} Y${first.y.toFixed(2)} Z${first.z.toFixed(2)}, could not be reached through the stock left standing when their turn came, and are left out. Cut that stock away first, or cut in smaller depths.`);
  }
  return { toolpath, stats, warnings, info };
}
