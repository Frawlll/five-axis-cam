// Where the rotaries need not turn. Over a stretch of a pass where one tool
// direction serves as well as the steered one would, the table is held
// still and the tool cuts as in 3-axis milling, its tip where it touches
// the surface from that direction; where the tool has a turn to make from
// one such stretch to what comes next, the pass is split and the turn is
// made in the link.
//
// A stretch is worth locking when it costs nothing, the tool having hardly
// a turn to make where it begins and ends; when it is long, as over a flat;
// or when it saves a turn worth the retract at each end. What tells a turn
// worth saving from a surface that merely leans steadily further, which no
// one direction serves for long, is how much the axis would turn inside the
// cone: following a leaning surface it turns by so little there that the
// retracts cost more than they save, while an axis wandering back and
// forth, or spinning over a nearly flat patch, turns that much and more.

import { AxisController, angleBetween } from "./toolaxis.mjs";
import { contactTip } from "./tool.mjs";

// Degrees the axis would turn inside the cone to make a stretch of a pass
// worth a retract at each of its ends. A surface leaning steadily further
// turns it by less than 55° inside any cone of 20° or less.
const WORTH_A_TURN = 60;
// A locked direction within this of the next point's: the cut goes on
// without a retract. More would be a jerk of the rotaries within one
// point's travel.
const CARRIES_ON = 2;
// Points at a pass's end, past a stretch, that the stretch takes in, so
// that the lock runs up to the end and adds no link there.
const EDGE = 3;
// A round tool placed on its point of contact is asked how far it has to
// come, brought in from this far down its axis, before it rests: it rests
// where it was placed, to within the engine's own precision, if the
// surface normal it was placed by was the surface's own. One averaged over
// an edge leans, and the tool placed by it would be into the corner.
const PROBE = 0.5;
const RESTS = 2e-3;

const toward = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (v) => {
  const length = Math.hypot(v[0], v[1], v[2]);
  return length > 1e-12 ? [v[0] / length, v[1] / length, v[2] / length] : null;
};

// `passes`: the strategy's, each an array of drives with x, y, surface and
// (unless the strategy dictates the axis itself with `axis`) a normal `n`.
// `options`: the tool axis options, `lock` the cone's half angle. `drop`
// brings tools in along their axes until they rest and tells how far each
// came; `free` tells where the whole tool stands clear where it is. A
// point of a round tool where, held along the locked direction, it would
// not rest on its point of contact or would not stand clear, is left to
// the steered tool. Returns the passes with the locked drives given their
// `axis` (and a round tool its `tip`, on its point of contact), split where
// the tool must come out to turn, and how much was locked.
export async function lockTable(passes, { machine, options, tool, stockLeave = 0, axialLeave = 0, drop = null, free = null }) {
  const kept = { passes, points: 0, length: 0, runs: 0 };
  const controller = new AxisController(machine, options);
  if (!(options.lock > 0) || !controller.steered || !passes.length) return kept;
  const cone = Math.cos((options.lock * Math.PI) / 180);
  // A stretch shorter than this is not worth two links, let alone the
  // turning it saves; one at least this long is worth them for its own sake.
  const least = Math.max(10, 2 * tool.diameter);
  const long = Math.max(30, 4 * tool.diameter);
  const round = tool.type === "ball" || tool.type === "bull" || tool.type === "taperball";
  const exact = round && drop && free;
  const reference = (drive) => [drive.x, drive.y, drive.surface];
  const touch = (drive, axis) => contactTip(tool, axis, drive.n, reference(drive), stockLeave);
  // Whether the tool may be locked at a point of a stretch along `axis`:
  // the strategy has left the axis to the options, the point is on the
  // surface, and a round tool has a point that touches it from there.
  const open = (drive, axis) => {
    if (drive.axis || !drive.n || !Number.isFinite(drive.surface)) return false;
    return !round || Boolean(touch(drive, axis));
  };

  // 1. The axis at every point as it would be held with nothing locked.
  const axes = [];
  let carry = null;
  for (const pass of passes) {
    controller.start(carry);
    const along = [];
    for (const drive of pass) {
      if (drive.axis) {
        controller.previous = drive.axis.slice();
        controller.smoothed = drive.axis.slice();
        controller.lastTip = reference(drive);
        along.push(null);
      } else along.push(controller.next(reference(drive), drive.n, drive.feed).axis);
    }
    carry = controller.previous;
    axes.push(along);
  }

  const height = (drive) => (Number.isFinite(drive.z) ? drive.z : drive.surface);
  // How far the tool turns and travels from one point of a pass to another.
  const measure = (pass, along, start, end) => {
    let turn = 0;
    let length = 0;
    for (let k = start; k + 1 < end; k += 1) {
      turn += angleBetween(along[k], along[k + 1]);
      length += Math.hypot(pass[k + 1].x - pass[k].x, pass[k + 1].y - pass[k].y, height(pass[k + 1]) - height(pass[k]));
    }
    return { turn, length };
  };
  // The axis held at a point: the strategy's where it dictates one, else
  // the steered one.
  const held = (pass, along, k) => along[k] || pass[k].axis;
  // How far the tool has to turn from the axis before a stretch to its
  // direction, and from that to the axis after it.
  const jumps = (pass, along, run) => [
    run.start > 0 ? angleBetween(held(pass, along, run.start - 1), run.axis) : 0,
    run.end < pass.length ? angleBetween(run.axis, held(pass, along, run.end)) : 0,
  ];
  const worth = (pass, along, run) => {
    if (run.length < least) return false;
    const [before, after] = jumps(pass, along, run);
    return (before <= CARRIES_ON && after <= CARRIES_ON) || run.length >= long || run.turn >= WORTH_A_TURN;
  };

  // 2. The stretches of a pass over which one direction serves: grown from
  // their first point, the direction kept halfway between the furthest
  // points while that still serves, then each end taken back to where the
  // axis is nearest the direction, so that the tool has least way to turn
  // where the lock ends.
  const runsOf = (pass, along) => {
    const runs = [];
    let start = 0;
    while (start < pass.length) {
      if (!open(pass[start], along[start])) {
        start += 1;
        continue;
      }
      let axis = along[start].slice();
      let end = start + 1;
      while (end < pass.length && open(pass[end], axis)) {
        const next = along[end];
        if (toward(next, axis) >= cone) {
          end += 1;
          continue;
        }
        const middle = unit([axis[0] + next[0], axis[1] + next[1], axis[2] + next[2]]);
        let serves = toward(next, middle) >= cone;
        for (let k = start; k < end && serves; k += 1) if (toward(along[k], middle) < cone) serves = false;
        if (serves) {
          axis = middle;
          end += 1;
          continue;
        }
        break;
      }
      const near = (k) => toward(along[k], axis);
      while (end - 1 > start && near(end - 2) > near(end - 1)) end -= 1;
      while (start + 1 < end - 1 && near(start + 1) > near(start)) start += 1;
      // The few points left before the pass ends, where the surface turns
      // away, are taken in when that reaches the end: the lock then runs up
      // to it, with no link to add there.
      const edge = new Set();
      let back = 0;
      while (start > 0 && back < EDGE && !pass[start - 1].axis) {
        start -= 1;
        back += 1;
        edge.add(start);
      }
      if (start > 0) {
        start += back;
        for (let k = 0; k < back; k += 1) edge.delete(start - back + k);
      }
      let on = 0;
      while (end < pass.length && on < EDGE && !pass[end].axis) {
        edge.add(end);
        end += 1;
        on += 1;
      }
      if (end < pass.length) {
        for (let k = 0; k < on; k += 1) edge.delete(end - on + k);
        end -= on;
      }
      runs.push({ start, end, axis, edge, ...measure(pass, along, start, end) });
      start = end;
    }
    return runs;
  };
  let plans = passes.map((pass, p) => runsOf(pass, axes[p]).filter((run) => worth(pass, axes[p], run)));

  // 3. A round tool is placed on its point of contact. Where it is into
  // the surface there (the normal it was placed by was not the surface's
  // own) or the rest of the tool is not clear (a wall or a neighbouring
  // feature is in its way held so), the point is left to the steered tool,
  // which leans from it; at the very end of a pass it is rather cut with
  // the tool brought in along the locked axis, as any other point is. A
  // stretch broken by a point left out is asked about its pieces.
  if (exact) {
    const poses = [];
    const starts = [];
    const owners = [];
    plans.forEach((runs, p) => {
      for (const run of runs) {
        for (let k = run.start; k < run.end; k += 1) {
          const tip = touch(passes[p][k], run.axis);
          if (!tip) {
            if (passes[p][k].n) (run.stuck ??= new Set()).add(k);
            continue;
          }
          poses.push(...tip, ...run.axis);
          starts.push(tip[0] - PROBE * run.axis[0], tip[1] - PROBE * run.axis[1], tip[2] - PROBE * run.axis[2], ...run.axis);
          owners.push([run, k]);
        }
      }
    });
    if (poses.length) {
      const [travel, clear] = await Promise.all([drop(Float32Array.from(starts)), free(Float32Array.from(poses))]);
      owners.forEach(([run, k], at) => {
        const rests = Math.abs(travel[at] - PROBE) <= RESTS;
        if (rests && clear[at] === 1) return;
        (run.edge.has(k) ? (run.lose ??= new Set()) : (run.stuck ??= new Set())).add(k);
      });
      plans = plans.map((runs, p) =>
        runs.flatMap((run) => {
          if (!run.stuck) return [run];
          const pieces = [];
          let from = run.start;
          for (let k = run.start; k <= run.end; k += 1) {
            if (k < run.end && !run.stuck.has(k)) continue;
            if (k - from >= 2) {
              const piece = { start: from, end: k, axis: run.axis, lose: run.lose, ...measure(passes[p], axes[p], from, k) };
              if (worth(passes[p], axes[p], piece)) pieces.push(piece);
            }
            from = k + 1;
          }
          return pieces;
        })
      );
    }
  }

  // 4. Two stretches with less than a stretch's worth of cutting between
  // them would be cut to ribbons with retracts: of the two, the one with
  // the less turning to save gives way.
  plans = plans.map((runs, p) => {
    for (;;) {
      let gave = -1;
      for (let r = 0; r + 1 < runs.length; r += 1) {
        if (measure(passes[p], axes[p], runs[r].end - 1, runs[r + 1].start + 1).length < least) {
          gave = runs[r].turn < runs[r + 1].turn ? r : r + 1;
          break;
        }
      }
      if (gave < 0) return runs;
      runs.splice(gave, 1);
    }
  });

  // 5. The locked points take their direction, and where the tool has more
  // than a hair's turn to make at a stretch's end, the pass is split so
  // that the turn is made in a link.
  const out = [];
  plans.forEach((runs, p) => {
    const pass = passes[p];
    const along = axes[p];
    if (!runs.length) {
      out.push(pass);
      return;
    }
    const pieces = [];
    let from = 0;
    // Points of the surface by points off it (a pass's run-out past an
    // edge, where the tool is brought in along its axis until it rests on
    // whatever it meets) are placed that way too, so that the cut goes on
    // from one to the next as it does where nothing is locked: placed on
    // its point of contact, a tool would have the edge under its ball one
    // moment and rest on it from without the next.
    const off = (k) => k >= 0 && k < pass.length && !pass[k].n;
    const byOff = (k) => {
      for (let j = k - EDGE; j <= k + EDGE; j += 1) if (off(j)) return true;
      return false;
    };
    for (const run of runs) {
      const [before, after] = jumps(pass, along, run);
      if (run.start > from && before > CARRIES_ON) {
        pieces.push([from, run.start]);
        from = run.start;
      }
      for (let k = run.start; k < run.end; k += 1) {
        pass[k].axis = run.axis.slice();
        // A round tool's tip: on its point of contact, and the axial
        // allowance up the tool.
        const tip = exact && !run.lose?.has(k) && !byOff(k) ? touch(pass[k], run.axis) : null;
        pass[k].tip = tip ? tip.map((value, c) => value + axialLeave * run.axis[c]) : null;
      }
      kept.points += run.end - run.start;
      kept.length += run.length;
      kept.runs += 1;
      if (run.end < pass.length && after > CARRIES_ON) {
        pieces.push([from, run.end]);
        from = run.end;
      }
    }
    pieces.push([from, pass.length]);
    for (const [a, b] of pieces) {
      if (a === 0 && b === pass.length) out.push(pass);
      else {
        const piece = pass.slice(a, b);
        if (Number.isInteger(pass.layer)) piece.layer = pass.layer;
        out.push(piece);
      }
    }
  });
  kept.passes = out;
  return kept;
}
