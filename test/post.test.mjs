import test from "node:test";
import assert from "node:assert/strict";
import { postOperation, postProgram, postOptions } from "../engine/core/post.mjs";
import { defaultMachine, normalizeMachine, toMachine } from "../engine/core/machine.mjs";
import { normalizeTool } from "../engine/core/tool.mjs";
import { normalizeOperation } from "../engine/core/strategies/index.mjs";
import { Toolpath, MOVE } from "../engine/core/path.mjs";
import { attachCycles } from "../engine/core/path.mjs";
import { close, closeVector } from "./helpers.mjs";

const ball = () => normalizeTool({ id: "b", name: "6 mm ballnose", type: "ball", diameter: 6, flute: 18, stickout: 30, number: 3, holderDiameter: 12 });
const drill = () => normalizeTool({ id: "d", name: "6 mm drill", type: "drill", diameter: 6, flute: 30, stickout: 40, number: 6, taperAngle: 59, holderDiameter: 12 });
const finish = () => normalizeOperation({ strategy: "parallel", name: "Finish", feed: 500, plunge: 200, spindle: 10000 });

const pose = (x, y, z, angles = { B: 0, C: 0 }, extra = {}) => ({ x, y, z, i: 0, j: 0, k: 1, angles, feed: 500, move: MOVE.CUT, ...extra });

function finishPath() {
  const path = new Toolpath({ name: "Finish" });
  path.add(pose(0, 0, 10, { B: 0, C: 0 }, { move: MOVE.RAPID }));
  path.add(pose(10, 0, 0, { B: 0, C: 0 }));
  path.add(pose(10, 0, 0, { B: 30, C: 45 }, { feed: 400, i: 0.5, k: Math.cos(Math.PI / 6) }));
  return path;
}

// What the drilling strategy makes for one hole with its top at 52.
function drillPath(angles = { B: 0, C: 0 }, cycle = { code: "G83", z: 42, r: 51, q: 2, p: null, feed: 100 }) {
  const path = new Toolpath({ name: "Drill" });
  path.add(pose(20, 20, 54, angles, { move: MOVE.RAPID, feed: 100 }));
  path.add(pose(20, 20, 51, angles, { move: MOVE.RAPID, feed: 100 }));
  path.add(pose(20, 20, 42, angles, { feed: 100, cycle }));
  path.add(pose(20, 20, 51, angles, { move: MOVE.RAPID, feed: 100 }));
  return path;
}

const motion = (lines) => lines.filter((line) => /^G\d/.test(line));

test("the dialect of the trunnion: every word on every line", () => {
  const machine = normalizeMachine(defaultMachine());
  const { lines, time, warnings } = postOperation(finishPath(), { machine, tool: ball(), operation: finish(), setup: null });
  assert.deepEqual(warnings, []);
  assert.deepEqual(motion(lines), [
    "G94",
    "G0 X0.000 Y0.000 Z10.000 B0.000 C0.000",
    "G1 X10.000 Y0.000 Z0.000 B0.000 C0.000 F500.000",
    "G1 X10.000 Y0.000 Z0.000 B30.000 C45.000 F400.000",
  ]);
  // Comments name the operation, the tool and the pivot.
  assert.equal(lines[0], "(Finish)");
  assert.ok(lines.includes("(pivot in work coordinates X0.000 Y0.000 Z-51.350)"));
  assert.ok(lines.includes("(TCP: X Y Z are the tool tip in work coordinates)"));
  // The in-move, then the turn of B at 1200 a minute.
  close(time, Math.hypot(10, 10) / 500 + 30 / 1200, 1e-9);
});

test("the pivot named is the one the set-up stands the machine at", () => {
  const machine = defaultMachine();
  const setup = { radialLeave: 0, axialLeave: 0, stock: { min: [0, 0, 0], max: [10, 10, 10] }, aboveJaws: 5 };
  const { lines } = postOperation(finishPath(), { machine, tool: ball(), operation: finish(), setup });
  assert.ok(lines.includes("(pivot in work coordinates X0.000 Y0.000 Z-56.350)"), lines.join("\n"));
  // An operation saved before the jaws were placed says nothing of them.
  const earlier = postOperation(finishPath(), { machine, tool: ball(), operation: finish(), setup: { ...setup, aboveJaws: undefined } });
  assert.ok(earlier.lines.includes("(pivot in work coordinates X0.000 Y0.000 Z-51.350)"), earlier.lines.join("\n"));
  // A whole program places it once, not once more per operation.
  const entry = () => ({ toolpath: finishPath(), tool: ball(), operation: finish(), result: { stats: { time: 1 } } });
  const text = postProgram({ operations: [entry(), entry()], machine, setup, project: {} }).text;
  assert.equal(text.split("(pivot in work coordinates X0.000 Y0.000 Z-56.350)").length, 3);
  assert.ok(!text.includes("Z-61.350"), "placed twice");
  // Without TCP the retract is swung about the placed pivot too.
  const plain = { ...defaultMachine(), rtcp: false };
  const angles = { B: 30, C: 45 };
  const swung = toMachine(normalizeMachine(plain, setup), [10, 0, 0], angles)[2];
  assert.notEqual(swung, toMachine(normalizeMachine(plain), [10, 0, 0], angles)[2]);
  const posted = postProgram({ operations: [entry()], machine: plain, setup, project: {} }).text.split("\n");
  assert.equal(posted.filter((line) => line.startsWith("G0 Z")).at(-1), `G0 Z${swung.toFixed(3)}`);
});

test("modal output leaves out what has not changed", () => {
  const machine = normalizeMachine({ ...defaultMachine(), post: { modal: true } });
  const { lines } = postOperation(finishPath(), { machine, tool: ball(), operation: finish() });
  // Y has not changed, so it is left out.
  assert.deepEqual(motion(lines), ["G94", "G0 X0.000 Y0.000 Z10.000 B0.000 C0.000", "G1 X10.000 Z0.000 F500.000", "G1 B30.000 C45.000 F400.000"]);
});

test("inverse time feeds under G93", () => {
  const machine = normalizeMachine({ ...defaultMachine(), post: { inverseTime: true } });
  const { lines } = postOperation(finishPath(), { machine, tool: ball(), operation: finish() });
  const moves = motion(lines);
  assert.equal(moves[0], "G93");
  // Feed as blocks a minute: 1 / minutes of the move.
  close(Number(moves[2].split("F")[1]), 1 / (Math.hypot(10, 10) / 500), 0.05);
  close(Number(moves[3].split("F")[1]), 1 / (30 / 1200), 0.05);
});

test("without TCP the program is in machine coordinates", () => {
  const machine = normalizeMachine({ ...defaultMachine(), rtcp: false });
  const { lines } = postOperation(finishPath(), { machine, tool: ball(), operation: finish() });
  const moves = motion(lines);
  const turned = toMachine(machine, [10, 0, 0], { B: 30, C: 45 });
  const words = moves[3].split(" ");
  close(Number(words[1].slice(1)), turned[0], 1e-3);
  close(Number(words[2].slice(1)), turned[1], 1e-3);
  close(Number(words[3].slice(1)), turned[2], 1e-3);
  assert.ok(lines.includes("(no TCP: X Y Z are machine coordinates of the tool tip)"));
});

test("line numbers, decimals and warnings", () => {
  const machine = normalizeMachine({ ...defaultMachine(), post: { lineNumbers: true, decimals: 2 }, linear: { X: { min: -5, max: 5, maxFeed: 10000 }, Y: { min: -200, max: 200, maxFeed: 10000 }, Z: { min: -100, max: 250, maxFeed: 10000 } } });
  const path = finishPath();
  path.points[2].unreachable = true;
  path.points[2].violation = 12.345;
  const { lines, warnings } = postOperation(path, { machine, tool: ball(), operation: finish() });
  assert.equal(lines[0], "(Finish)", "comments are not numbered");
  assert.ok(lines.includes("N1 G94"), "numbering starts after the comments");
  assert.ok(lines.includes("N4 G1 X10.00 Y0.00 Z0.00 B0.00 C0.00 F500.00"));
  const numbered = lines.filter((line) => /^N[0-9]+ /.test(line)).length;
  assert.equal(numbered, lines.filter((line) => line && !line.startsWith("(")).length, "every program line, the feed line included");
  assert.deepEqual(motion(lines.map((line) => line.replace(/^N[0-9]+ /, ""))), ["G94", "G0 X0.00 Y0.00 Z10.00 B0.00 C0.00", "G1 X10.00 Y0.00 Z0.00 B0.00 C0.00 F500.00", "G1 X10.00 Y0.00 Z0.00 B30.00 C45.00 F400.00"]);
  // Point 2 sits 5 outside X; point 3, swung about the pivot at B30 C45,
  // lands at machine X-19.55, which is 14.55 outside.
  assert.ok(warnings.some((text) => /^2 points leave the X travel by up to 14\.55 mm\.$/.test(text)), warnings.join("; "));
  assert.ok(warnings.some((text) => /needs 12.35 degrees more rotary travel/.test(text)));
  assert.ok(lines.some((line) => /^\(WARNING: 2 points leave the X travel by up to 14\.55 mm\.\)$/.test(line)));
});

test("the linear travels are checked where the linear axes carry the tool, not at the tool tip", () => {
  // The ballnose is 30 from tip to collet with 40 of holder above: the spindle
  // nose stands 70 above the tip.
  const linear = (min, max) => ({ X: { min: -300, max: 300, maxFeed: 10000 }, Y: { min: -200, max: 200, maxFeed: 10000 }, Z: { min, max, maxFeed: 10000 } });
  const path = finishPath();
  path.add(pose(10, 0, -8, { B: 90, C: 0 }));
  // Z of the spindle nose from -5 to 75. The first point puts it at 80, 5 over.
  // The last, swung about the pivot, has its tip at machine Z-41.35, 36 below
  // the travel, but its nose at 28.65: the tool reaches what its holder cannot.
  for (const rtcp of [true, false]) {
    const machine = normalizeMachine({ ...defaultMachine(), rtcp, linear: linear(-5, 75) });
    const { lines, warnings, report } = postOperation(path, { machine, tool: ball(), operation: finish() });
    assert.deepEqual(warnings, ["1 point leaves the Z travel by up to 5.00 mm."], warnings.join("; "));
    assert.equal(report.outside.Z, 1);
    close(report.worst.Z, 5, 1e-9);
    if (rtcp) assert.ok(lines.includes("(travels checked at the spindle nose, 70.0 mm above the tool tip)"), lines.join("\n"));
  }
  // The same path with the tool set up 50 longer: every nose that much higher.
  const long = normalizeTool({ ...ball(), stickout: 60, holderLength: 60 });
  const longer = postOperation(path, { machine: normalizeMachine({ ...defaultMachine(), linear: linear(-5, 75) }), tool: long, operation: finish() });
  assert.deepEqual(longer.warnings, ["4 points leave the Z travel by up to 55.00 mm."], longer.warnings.join("; "));
  // A tool as the library stores it, its holder height left empty: posted with
  // the holder the program gives it, as it was generated with.
  const stored = postOperation(path, { machine: normalizeMachine({ ...defaultMachine(), linear: linear(-5, 75) }), tool: { id: "f", type: "flat", diameter: 10, flute: 25, stickout: 40, number: 2, holderDiameter: 20 }, operation: finish() });
  assert.ok(stored.lines.includes("(travels checked at the spindle nose, 80.0 mm above the tool tip)"), stored.lines.join("\n"));
  // With the rotaries on the head the axes carry the head's centre, which with
  // the tool turned flat stands 120 from the tip along it: at Y120 for a tip at Y0.
  const head = { ...defaultMachine(), structure: "head", rotaries: [{ letter: "C", mount: "head", order: 1, axis: [0, 0, 1], min: -360, max: 360, maxRate: 3600 }, { letter: "A", mount: "head", order: 2, axis: [1, 0, 0], min: -110, max: 110, maxRate: 2000 }], gaugeLength: 120, pivot: [0, 0, 0] };
  const flat = new Toolpath({ name: "Flat" });
  flat.add(pose(10, 0, 0, { C: 0, A: 90 }, { i: 0, j: -1, k: 0 }));
  for (const rtcp of [true, false]) {
    const machine = normalizeMachine({ ...head, rtcp, linear: { X: { min: -300, max: 300, maxFeed: 10000 }, Y: { min: -100, max: 100, maxFeed: 10000 }, Z: { min: -100, max: 250, maxFeed: 10000 } } });
    const { lines, warnings } = postOperation(flat, { machine, tool: ball(), operation: finish() });
    assert.deepEqual(warnings, ["1 point leaves the Y travel by up to 20.00 mm."], warnings.join("; "));
    assert.ok(lines.includes("(travels checked at the head centre)"), lines.join("\n"));
  }
});

test("post options come from the machine and never go missing", () => {
  const options = postOptions({ ...defaultMachine(), post: { decimals: 9, workOffset: 99, programNumber: -3, coolant: "spray" } });
  assert.equal(options.decimals, 5);
  assert.equal(options.workOffset, 59);
  assert.equal(options.programNumber, 1);
  assert.equal(options.coolant, "off");
  assert.equal(options.rtcp, true);
  assert.equal(options.cycles, true);
  // An operation can ask for inverse time on its own.
  assert.equal(postOptions(defaultMachine(), { inverseTime: true }).inverseTime, true);
});

test("drilling as canned cycles", () => {
  const machine = normalizeMachine(defaultMachine());
  const operation = normalizeOperation({ strategy: "drilling", name: "Drill", holes: "20 20", cycle: "peck", feed: 100, spindle: 2000 });
  const { lines, warnings } = postOperation(drillPath(), { machine, tool: drill(), operation, setup: null });
  assert.deepEqual(warnings, []);
  assert.deepEqual(motion(lines), [
    "G94",
    "G0 X20.000 Y20.000 Z54.000 B0.000 C0.000",
    "G0 X20.000 Y20.000 Z51.000 B0.000 C0.000",
    "G98 G83 X20.000 Y20.000 Z42.000 R51.000 Q2.000 F100.000",
    "G80",
  ]);
  // A plain drill has no Q, a dwell is P, and a tap feeds a thread a turn.
  const plain = postOperation(drillPath({ B: 0, C: 0 }, { code: "G81", z: 42, r: 51, q: null, p: 1.5, feed: 250 }), { machine, tool: drill(), operation, setup: null }).lines;
  assert.ok(plain.includes("G98 G81 X20.000 Y20.000 Z42.000 R51.000 P1.500 F250.000"));
});

test("drilling as plain moves where cycles cannot run", () => {
  const machine = normalizeMachine(defaultMachine());
  const operation = normalizeOperation({ strategy: "drilling", name: "Drill", holes: "20 20", cycle: "peck", feed: 100, spindle: 2000 });
  // The part is turned: TCP is active, so the hole is pecked with moves.
  const turned = postOperation(drillPath({ B: 30, C: 10 }), { machine, tool: drill(), operation, setup: null });
  assert.deepEqual(motion(turned.lines), [
    "G94",
    "G0 X20.000 Y20.000 Z54.000 B30.000 C10.000",
    "G0 X20.000 Y20.000 Z51.000 B30.000 C10.000",
    "G1 Z49.000 F100.000",
    "G0 Z51.000",
    "G0 Z49.300",
    "G1 Z47.000",
    "G0 Z51.000",
    "G0 Z47.300",
    "G1 Z45.000",
    "G0 Z51.000",
    "G0 Z45.300",
    "G1 Z43.000",
    "G0 Z51.000",
    "G0 Z43.300",
    "G1 Z42.000",
    "G0 X20.000 Y20.000 Z51.000 B30.000 C10.000",
  ]);
  assert.ok(turned.warnings.some((text) => /turned positions/.test(text)));
  // Cycles switched off on the control: the same pecks on an untilted part,
  // and chip breaking just lifts a little each time.
  const off = normalizeMachine({ ...defaultMachine(), post: { cycles: false } });
  const pecks = motion(postOperation(drillPath(), { machine: off, tool: drill(), operation, setup: null }).lines);
  assert.deepEqual(pecks.slice(0, 5), ["G94", "G0 X20.000 Y20.000 Z54.000 B0.000 C0.000", "G0 X20.000 Y20.000 Z51.000 B0.000 C0.000", "G1 Z49.000 F100.000", "G0 Z51.000"]);
  const chips = motion(postOperation(drillPath({ B: 0, C: 0 }, { code: "G73", z: 42, r: 51, q: 2, p: null, feed: 100 }), { machine: off, tool: drill(), operation, setup: null }).lines);
  assert.deepEqual(chips.slice(3, 6), ["G1 Z49.000 F100.000", "G0 Z49.300", "G0 Z49.000"]);
});

test("a whole program", () => {
  const machine = normalizeMachine({ ...defaultMachine(), post: { coolant: "flood", returnHome: true } });
  const drilling = normalizeOperation({ strategy: "drilling", name: "Drill", holes: "20 20", cycle: "peck", feed: 100, spindle: 2000 });
  const program = postProgram({
    operations: [
      { toolpath: finishPath(), tool: ball(), operation: finish(), result: { stats: { time: 1 } } },
      { toolpath: drillPath(), tool: drill(), operation: drilling, result: { stats: { time: 2 } } },
    ],
    machine,
    setup: null,
    project: { name: "Cap", modelName: "cap.stl" },
  });
  const lines = program.text.trim().split("\n");
  assert.equal(lines[0], "(Cap on cap.stl)");
  // Second line: the warning that nothing from this has run on a machine.
  assert.deepEqual(lines.slice(1, 3), ["(EXPERIMENTAL SOFTWARE: not proven on a machine)", "(Checked in simulation only. Prove out before the first cut.)"]);
  assert.ok(lines.includes("(Finish: 6 mm ballnose, about 1m 0s)"));
  // Header.
  assert.deepEqual(lines.slice(5, 9), ["G21", "G90", "G17 G40 G49 G80", "G54"]);
  // The 5-axis operation runs under TCP, the drilling under plain length compensation.
  const finishAt = lines.indexOf("T3 M6");
  assert.deepEqual(lines.slice(finishAt, finishAt + 3), ["T3 M6", "S10000 M3", "M8"]);
  assert.equal(lines[finishAt + 3], "G43.4 H3");
  const drillAt = lines.indexOf("T6 M6");
  assert.deepEqual(lines.slice(drillAt - 2, drillAt + 2), ["G0 Z0.000", "M5", "T6 M6", "S2000 M3"]);
  // TCP is cancelled first: cycles cannot run under it.
  const g43 = lines.indexOf("G43 H6");
  assert.ok(g43 > drillAt && lines[g43 - 1] === "G49");
  // Footer: TCP cancelled, coolant off, home, end.
  const end = lines.indexOf("M30");
  // TCP was already cancelled before the drilling, so only coolant and spindle.
  assert.deepEqual(lines.slice(end - 5, end), ["G0 Z51.000", "M9", "M5", "G28 G91 Z0", "G28 X Y"]);
  assert.match(lines[end + 1], /^\(total cycle time about /);
  assert.equal(program.lines, lines.length);
  assert.deepEqual(program.warnings, []);
  assert.equal(program.text.endsWith("\n"), true);
});

test("a program without rotaries or options", () => {
  const machine = normalizeMachine({ ...defaultMachine(), structure: "3-axis", rotaries: [], post: { safetyBlock: false } });
  const program = postProgram({ operations: [{ toolpath: finishPath(), tool: ball(), operation: finish(), result: { stats: { time: 0.5 } } }], machine, setup: null });
  const lines = program.text.split("\n");
  assert.ok(lines.includes("G43 H3"), "plain length compensation");
  assert.equal(lines.includes("G17 G40 G49 G80"), false, "no safety block when off");
  assert.ok(lines.some((line) => /^G1 X10\.000 Y0\.000 Z0\.000 F500\.000$/.test(line)), "no rotary words");
  const empty = postProgram({ operations: [], machine: normalizeMachine(defaultMachine()), setup: null });
  assert.ok(empty.text.includes("M30"));
});

test("cycles read back from a file post as cycles", () => {
  const machine = normalizeMachine(defaultMachine());
  const operation = normalizeOperation({ strategy: "drilling", name: "Drill", holes: "20 20", feed: 100, spindle: 2000 });
  // What reaches the post from disk: plain points, and the cycles beside them.
  const path = new Toolpath({ name: "Drill" });
  for (const point of drillPath().points) path.add({ x: point.x, y: point.y, z: point.z, i: point.i, j: point.j, k: point.k, angles: point.angles, feed: point.feed, move: point.move });
  attachCycles(path, JSON.parse(JSON.stringify([{ at: 2, code: "G81", z: 42, r: 51, q: null, p: null, feed: 100 }])));
  const { lines } = postOperation(path, { machine, tool: drill(), operation, setup: null });
  assert.ok(lines.includes("G98 G81 X20.000 Y20.000 Z42.000 R51.000 F100.000"));
});
