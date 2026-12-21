import test from "node:test";
import assert from "node:assert/strict";
import { belowTip, planLink, planFinal, normalizeLinkOptions, clearanceHeight, probeRows, applyProbe, levelProbes, applyLevel, applyRoutes, chooseWay, orderWays, emitLink, stockAbove } from "../engine/core/link.mjs";
import { Emitter } from "../engine/core/emit.mjs";
import { Toolpath, MOVE } from "../engine/core/path.mjs";
import { defaultMachine, normalizeMachine } from "../engine/core/machine.mjs";
import { normalizeTool, toolShape } from "../engine/core/tool.mjs";
import { close, closeVector } from "./helpers.mjs";

const shapeOf = (tool) => toolShape(normalizeTool(tool));
const rad = (degrees) => (degrees * Math.PI) / 180;
// A pose with the tool leaning `tilt` from vertical, towards `azimuth`.
const leaning = (tilt, azimuth, z = 10) => ({ x: 0, y: 0, z, i: Math.sin(rad(tilt)) * Math.cos(rad(azimuth)), j: Math.sin(rad(tilt)) * Math.sin(rad(azimuth)), k: Math.cos(rad(tilt)) });

test("how far a leaning tool hangs below its tip", () => {
  // Upright, nothing does.
  close(belowTip(shapeOf({ type: "flat", diameter: 10, flute: 25 }), 1), 0, 1e-9);
  close(belowTip(shapeOf({ type: "ball", diameter: 6, flute: 20 }), 1), 0, 1e-9);
  // A ball held sideways hangs by its radius when nothing above it is wider.
  close(belowTip(shapeOf({ type: "ball", diameter: 6, flute: 20, holderDiameter: 6 }), 0), -3, 1e-9);
  // The usual holder is wider than a small cutter, and hangs lower still.
  close(belowTip(shapeOf({ type: "ball", diameter: 6, flute: 20 }), 0), -5, 1e-9, "the 10 mm holder of a 6 mm tool");
  close(belowTip(shapeOf({ type: "flat", diameter: 10, flute: 25 }), 0), -7, 1e-9, "the 14 mm holder of a 10 mm tool");
  // Half way up, the ball hangs by a little less than its radius.
  close(belowTip(shapeOf({ type: "ball", diameter: 6, flute: 20, holderDiameter: 6 }), Math.SQRT1_2), -3 * (1 - Math.SQRT1_2), 1e-9);
  // A flat cutter leans by its rim; a long holder held nearly upright is above that.
  close(belowTip(shapeOf({ type: "flat", diameter: 10, flute: 25 }), 0.95), -5 * Math.sqrt(1 - 0.95 * 0.95), 1e-9);
});

test("at the clearance plane it is the lowest point of the tool, not its tip, that is the clearance above the stock", () => {
  const shape = shapeOf({ type: "flat", diameter: 10, flute: 25 });
  const setup = { stock: { min: [0, 0, 0], max: [40, 40, 30] }, model: { min: [0, 0, 0], max: [40, 40, 20] } };
  const options = normalizeLinkOptions({ clearance: 5, linking: "retract" }, setup);
  const top = clearanceHeight(options);
  const upright = planLink({ shape, from: null, to: leaning(0, 0), options, reach: 100, backend: {} });
  close(upright.entry.above.z, top, 1e-9);
  // Held sideways the holder hangs 7 below the tip, so the tip goes that much higher.
  const sideways = planLink({ shape, from: null, to: leaning(90, 0), options, reach: 100, backend: {} });
  close(sideways.entry.above.z, top + 7, 1e-9);
  closeVector([sideways.entry.above.i, sideways.entry.above.j, sideways.entry.above.k], [1, 0, 0], 1e-9, "the tool keeps its lean");
  // The way down is checked from there, and for an upright tool only from
  // the clearance height itself.
  assert.ok(sideways.probes[0].poses[0].z > top, `first pose checked ${sideways.probes[0].poses[0].z}`);
  assert.ok(upright.probes[0].poses[0].z < top);
  const last = planFinal(leaning(60, 0), options, 100, shape);
  close(last.exit.above.z, top + Math.max(0, -belowTip(shape, 0.5)), 1e-9);
});

test("a rotary that turns without end is brought back from winding up", () => {
  const machine = normalizeMachine(defaultMachine());
  const path = new Toolpath();
  const emitter = new Emitter(path, machine, { feed: 500 });
  const turn = (from, to) => {
    for (let azimuth = from; azimuth <= to; azimuth += 10) emitter.moveTo({ ...leaning(30, azimuth), x: azimuth / 10, y: 0 }, MOVE.CUT, 500, 5);
  };
  // Two and a half turns round, in steps: the solver follows.
  turn(0, 900);
  const before = path.points.length;
  const wound = path.points[before - 1].angles.C;
  assert.ok(Math.abs(wound) > 890, `C should have wound up: ${wound}`);
  // Where a retract stands the tool at the clearance plane, the part can
  // turn under it.
  assert.equal(emitter.recenter(), true, "beyond a turn and a half it comes back");
  const here = path.points[before - 1];
  emitter.moveTo({ x: here.x, y: here.y, z: here.z, i: here.i, j: here.j, k: here.k }, MOVE.RAPID, 5000, 5);
  const after = path.points[path.points.length - 1];
  close(((after.angles.C % 360) + 540) % 360 - 180, ((wound % 360) + 540) % 360 - 180, 1e-9, "the same direction");
  assert.ok(Math.abs(after.angles.C) <= 180, `C within half a turn: ${after.angles.C}`);
  // It turned on the spot, in steps no larger than the rest of the program.
  for (let at = before; at < path.points.length; at += 1) {
    closeVector([path.points[at].x, path.points[at].y, path.points[at].z], [here.x, here.y, here.z], 1e-9);
    assert.ok(Math.abs(path.points[at].angles.C - path.points[at - 1].angles.C) <= 5 + 1e-9, `step ${at}`);
  }
  closeVector([after.i, after.j, after.k], [here.i, here.j, here.k], 1e-9);
  // Near zero, there is nothing to bring back.
  assert.equal(emitter.recenter(), false);
  // A little winding is left alone, and a turn and a half is not.
  turn(910, 1240);
  assert.equal(emitter.recenter(), false, `C ${path.points[path.points.length - 1].angles.C}`);
  turn(1250, 1900);
  assert.equal(emitter.recenter(), true, `C ${path.points[path.points.length - 1].angles.C}`);
});

test("only the rotary that spins the part about the vertical comes back", () => {
  // A C with stops a turn apart or less cannot be turned a full turn.
  const stops = normalizeMachine({ ...defaultMachine(), rotaries: [{ letter: "B", mount: "table", order: 1, axis: [0, 1, 0], min: -90, max: 90, maxRate: 1200 }, { letter: "C", mount: "table", order: 2, axis: [0, 0, 1], min: -170, max: 170, maxRate: 3600 }] });
  const path = new Toolpath();
  const emitter = new Emitter(path, stops, { feed: 500 });
  for (let azimuth = 0; azimuth <= 700; azimuth += 10) emitter.moveTo({ ...leaning(30, azimuth), x: azimuth / 10, y: 0 }, MOVE.CUT, 500, 5);
  assert.equal(emitter.recenter(), false);
  // A part spun about a horizontal axis is not turned under the tool.
  const sideways = normalizeMachine({ ...defaultMachine(), rotaries: [{ letter: "B", mount: "table", order: 1, axis: [0, 1, 0], min: -90, max: 90, maxRate: 1200 }, { letter: "A", mount: "table", order: 2, axis: [1, 0, 0], min: -99999, max: 99999, maxRate: 3600 }] });
  assert.equal(new Emitter(new Toolpath(), sideways).recenter(), false);
});

// A model of two obstacles, a ceiling over the first pass and a pillar
// between the passes, seen by a stand-in engine: the tool, as a rod of
// radius 2 and length 30 up its axis, may not touch either.
function standIn(blocked) {
  const flat = (rows) => {
    const poses = [];
    for (let k = 0; k < rows.length; k += 6) poses.push({ x: rows[k], y: rows[k + 1], z: rows[k + 2], i: rows[k + 3], j: rows[k + 4], k: rows[k + 5] });
    return poses;
  };
  return {
    stockTop: null,
    poses: flat,
    blocked,
    async clear(shape, rows) {
      const poses = flat(rows);
      const ok = new Uint8Array(poses.length);
      const lift = new Float32Array(poses.length);
      poses.forEach((p, k) => {
        ok[k] = blocked(p) ? 0 : 1;
        lift[k] = blocked(p) ? Infinity : 0;
      });
      return { ok, lift };
    },
  };
}

// Whether the rod touches any of the boxes.
const touching = (boxes) => (p) => {
  for (let h = 0; h <= 30; h += 0.25) {
    for (const [x0, x1, y0, y1, z0, z1] of boxes) {
      if (p.x + p.i * h > x0 - 2 && p.x + p.i * h < x1 + 2 && p.y + p.j * h > y0 - 2 && p.y + p.j * h < y1 + 2 && p.z + p.k * h > z0 - 2 && p.z + p.k * h < z1 + 2) return true;
    }
  }
  return false;
};

// Plans one link the way the assembly does.
async function planned(backend, shape, from, to, options) {
  const links = [planLink({ shape, from, to, options, reach: 100, backend })];
  let probe = probeRows(links);
  if (probe.length) applyProbe(links, await backend.clear(shape, probe));
  for (let level = 0; ; level += 1) {
    const distance = Math.min(100, options.clearance * 2 ** level);
    probe = levelProbes(links, distance, undefined, true);
    if (!probe.length) break;
    applyLevel(links, await backend.clear(shape, probe));
    probe = probeRows(links);
    applyRoutes(links, probe.length ? await backend.clear(shape, probe) : { ok: new Uint8Array(0), lift: new Float32Array(0) });
    if (distance >= 100) break;
  }
  return links[0];
}

// The moves written, with the way between each pair of points sampled too.
function written(link, backend, inStock) {
  const path = new Toolpath();
  const emitter = new Emitter(path, normalizeMachine(defaultMachine()), {});
  emitLink(link, emitter, { feed: 500, plunge: 200, rapid: 5000, maxStep: 5, inStock });
  for (let at = 1; at < path.points.length; at += 1) {
    const a = path.points[at - 1];
    const b = path.points[at];
    const length = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const count = Math.max(1, Math.ceil(length / 0.25));
    for (let k = 0; k <= count; k += 1) {
      const t = k / count;
      const pose = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t, i: a.i + (b.i - a.i) * t, j: a.j + (b.j - a.j) * t, k: a.k + (b.k - a.k) * t };
      assert.ok(!backend.blocked(pose), `the tool touches something on the way from ${a.x.toFixed(2)},${a.z.toFixed(2)} to ${b.x.toFixed(2)},${b.z.toFixed(2)} at ${pose.x.toFixed(2)},${pose.y.toFixed(2)},${pose.z.toFixed(2)}`);
    }
  }
  return path.points;
}

const place = (p) => [p.x, p.y, p.z];
const setup = { stock: { min: [-20, -20, 0], max: [20, 20, 30] }, model: { min: [-20, -20, 0], max: [20, 20, 30] } };
const rod = () => shapeOf({ type: "flat", diameter: 4, flute: 20, holderDiameter: 4 });

test("a tool that cannot rise from a pass backs out along its axis first, and travels between passes only where it was found clear", async () => {
  // A ceiling over the end of the first pass. The next pass starts 40 mm
  // back, tool held the same way.
  const ceiling = [[-6, 6, -6, 6, 15, 30]];
  const options = normalizeLinkOptions({ clearance: 5, linking: "retract" }, setup);
  const from = { x: 0, y: 0, z: 10, i: 1, j: 0, k: 0 };
  const to = { x: -40, y: 0, z: 10, i: 1, j: 0, k: 0 };
  const shape = rod();
  const boxed = standIn(touching(ceiling));
  const link = await planned(boxed, shape, from, to, options);
  assert.equal(link.out, null, "straight up from the cut is blocked by the ceiling");
  assert.equal(link.in, "vertical");
  // Five out along the axis is not far enough to clear the ceiling above; ten
  // is, and every lower way across is blocked by the ceiling's edge.
  assert.equal(link.route.out, 10, `backed out ${link.route.out}`);
  assert.equal(link.route.outHigh, true);
  assert.equal(link.route.inHigh, true);
  assert.equal(link.route.way, "plane", link.route.way);
  const points = written(link, boxed, stockAbove(boxed, shape, options));
  // Out along the axis to 10, up to the clearance plane there, across, and down.
  closeVector(place(points[0]), [10, 0, 10], 1e-9, "backed out");
  closeVector(place(points[1]), [10, 0, 37], 1e-9, "risen to the plane: the lowest point of the sideways tool is the clearance up");
  closeVector(place(points[points.length - 2]), [-40, 0, 15], 1e-9, "come down to where the next pass is entered from");
  closeVector(place(points[points.length - 1]), [-40, 0, 10], 1e-9, "arrives at the next pass");
  // A ceiling over the end of the pass only: five out along the axis clears
  // it, and from there the tool goes straight to where the next pass, on the
  // other side, is entered from.
  const lip = standIn(touching([[-6, 1, -6, 6, 15, 30]]));
  const direct = await planned(lip, shape, from, { x: 40, y: 0, z: 10, i: 1, j: 0, k: 0 }, options);
  assert.equal(direct.out, null);
  assert.equal(direct.route.out, 5);
  assert.equal(direct.route.way, "low", direct.route.way);
  const low = written(direct, lip, stockAbove(lip, shape, options));
  closeVector(place(low[0]), [5, 0, 10], 1e-9);
  closeVector(place(low[1]), [40, 0, 15], 1e-9);
  closeVector(place(low[2]), [40, 0, 10], 1e-9);
  // The first pass of all, with something in the way of the descent onto
  // it, is entered along the tool axis from the side the way is clear.
  const covered = standIn(touching([[45, 60, -6, 6, 17, 30]]));
  const first = await planned(covered, shape, null, { x: 40, y: 0, z: 10, i: 1, j: 0, k: 0 }, options);
  assert.equal(first.in, null);
  assert.equal(first.route.way, "low", first.route.way);
  const entered = written(first, covered, stockAbove(covered, shape, options));
  closeVector(place(entered[0]), [45, 0, 10], 1e-9);
  closeVector(place(entered[1]), [40, 0, 10], 1e-9);
});

test("a tool with no way in or out at all is said to be stuck, not sent through", async () => {
  const options = normalizeLinkOptions({ clearance: 5, linking: "retract" }, setup);
  // Clear for 3 mm around each cut, and solid everywhere else.
  const clear = (p) => Math.hypot(p.x, p.y, p.z - 10) < 3 || Math.hypot(p.x + 40, p.y, p.z - 10) < 3;
  const walled = standIn((p) => !clear(p));
  const link = await planned(walled, rod(), { x: 0, y: 0, z: 10, i: 1, j: 0, k: 0 }, { x: -40, y: 0, z: 10, i: 1, j: 0, k: 0 }, options);
  assert.equal(link.stuck, true);
  assert.equal(link.route, null);
});

// Plans one link and looks for every way it could be made, as the assembly
// does for a link whose ways may all go through stock.
async function plannedAll(backend, shape, from, to, options) {
  const links = [planLink({ shape, from, to, options, reach: 100, backend })];
  let probe = probeRows(links);
  if (probe.length) applyProbe(links, await backend.clear(shape, probe));
  const empty = { ok: new Uint8Array(0), lift: new Float32Array(0) };
  for (let level = 0; ; level += 1) {
    const distance = Math.min(100, options.clearance * 2 ** level);
    probe = levelProbes(links, distance, undefined, true);
    if (!links.some((link) => link.level)) break;
    applyLevel(links, probe.length ? await backend.clear(shape, probe) : empty, true);
    probe = probeRows(links);
    applyRoutes(links, probe.length ? await backend.clear(shape, probe) : empty);
    if (distance >= 100) break;
  }
  return links[0];
}

// Whether no stock stands over the tool at any pose (the way itself, passed
// as a third argument, is not a list of poses).
const clearOf = (stock) => async (rise, transit) => [rise, transit].every((poses) => poses.every((p) => !stock(p)));

test("the stock as it stands when a link is written picks which of its ways to make", async () => {
  const shape = rod();
  const from = { x: 0, y: 0, z: 10, i: 1, j: 0, k: 0 };
  const to = { x: 40, y: 0, z: 10, i: 1, j: 0, k: 0 };
  // A ceiling over the end of the first pass only: by the model alone the
  // tool goes across low down, five out along its axis.
  const lip = standIn(touching([[-6, 1, -6, 6, 15, 30]]));
  const retracting = normalizeLinkOptions({ clearance: 5, linking: "retract" }, setup);
  const link = await plannedAll(lip, shape, from, to, retracting);
  assert.equal(link.route.way, "low", link.route.way);
  assert.ok(link.ways.plane.length >= 2, `ways up found: ${link.ways.plane.length}`);
  // Nothing in the way, and told to retract: the nearest way up, as before.
  const open = await chooseWay(link, clearOf(() => false), null);
  assert.equal(open.way, "plane");
  assert.equal(open.out, 5);
  assert.equal(open.throughStock, false);
  // Stock left over the end of the first pass, up to 20 mm along from it:
  // neither the way across nor the rise from five or ten out is clear, and
  // the way from twenty out is.
  const roof = (p) => p.x < 20 && p.z > 10.5;
  const backed = await chooseWay(link, clearOf(roof), null);
  assert.equal(backed.way, "plane");
  assert.equal(backed.out, 20, `backed out ${backed.out}`);
  assert.equal(backed.in, null, "the next pass is still entered from straight above");
  assert.equal(backed.throughStock, false);
  // With stock over every way, the rise to the plane is made through it, at
  // the plunge feed; a move between the passes down low never is.
  const through = await chooseWay(link, clearOf(() => true), null);
  assert.equal(through.way, "plane");
  assert.equal(through.throughStock, true);
  // Asked to link, the tool goes across from twenty out rather than up.
  const linking = normalizeLinkOptions({ clearance: 5, linking: "link", linkDistance: 50 }, setup);
  const close = await plannedAll(lip, shape, from, to, linking);
  assert.equal(close.wanted, true);
  const across = await chooseWay(close, clearOf(roof), null);
  assert.equal(across.way, "low");
  assert.equal(across.out, 20);
  assert.equal(across.throughStock, false);
  // A way clear of the stock as it stood at the start of the operation needs
  // no asking: stock is only ever cut away.
  const settled = await plannedAll(lip, shape, from, to, retracting);
  const first = orderWays(settled)[0];
  first.freeAtStart = true;
  let asked = 0;
  const kept = await chooseWay(settled, async (poses) => { asked += poses.length; return false; }, null);
  assert.equal(kept.way, first.way);
  assert.equal(asked, 0, "asked about nothing");
});
