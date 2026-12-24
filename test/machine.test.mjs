import test from "node:test";
import assert from "node:assert/strict";
import { carried, defaultMachine, machineIssues, normalizeMachine, pivotIn, toolAxisAt, toMachine, toWork, solveRotaries, rotaryTime, tiltRange, travelReport, STRUCTURES, UNLIMITED } from "../engine/core/machine.mjs";
import { close, closeVector } from "./helpers.mjs";
import { rad, rotate } from "../engine/core/vec.mjs";

// An AC head: C turns about the spindle's vertical axis nearest the column,
// A tilts the tool after it.
const headMachine = () => ({
  ...defaultMachine(),
  id: "ac-head",
  name: "AC head",
  structure: "head",
  rotaries: [
    { letter: "C", mount: "head", order: 1, axis: [0, 0, 1], min: -360, max: 360, maxRate: 3600 },
    { letter: "A", mount: "head", order: 2, axis: [1, 0, 0], min: -110, max: 110, maxRate: 2000 },
  ],
  gaugeLength: 120,
  pivot: [0, 0, 0],
});

const mixedMachine = () => ({
  ...defaultMachine(),
  id: "ca-mixed",
  name: "C table, A head",
  structure: "mixed",
  rotaries: [
    { letter: "C", mount: "table", order: 1, axis: [0, 0, 1], min: -360, max: 360, maxRate: 3600 },
    { letter: "A", mount: "head", order: 1, axis: [1, 0, 0], min: -110, max: 110, maxRate: 2000 },
  ],
  gaugeLength: 100,
});

const threeAxis = () => ({ ...defaultMachine(), id: "3ax", name: "Mill", structure: "3-axis", rotaries: [] });

test("the default machine is the BC trunnion with its pivot below the jaw tips", () => {
  const machine = defaultMachine();
  assert.deepEqual(machineIssues(machine), []);
  assert.equal(machine.pivot[2], -51.35);
  const normalized = normalizeMachine(machine);
  // B is bolted to the table and carries C: B swings 90 either way from
  // jaws-up, C turns without end.
  assert.deepEqual(normalized.chain.map((rotary) => rotary.letter), ["B", "C"]);
  assert.deepEqual(normalized.table.map((rotary) => [rotary.order, rotary.min, rotary.max]), [[1, -90, 90], [2, -UNLIMITED, UNLIMITED]]);
  assert.deepEqual(normalized.post.workOffset, 54);
  // The endless rotary is brought back after a turn and a half unless said otherwise.
  assert.equal(machine.windup, 540);
  assert.equal(normalizeMachine({ ...machine, windup: 0 }).windup, 0);
  assert.equal(normalizeMachine({ ...machine, windup: "" }).windup, 540, "left empty: the usual");
  assert.ok(machineIssues({ ...machine, windup: -1 }).some((issue) => /Unwind after/.test(issue)), "a negative is refused, not quietly replaced");
  // Normalising leaves the original alone.
  assert.equal("chain" in machine, false);
});

test("every gap in a machine record is named, not guessed", () => {
  assert.deepEqual(machineIssues(null).length > 0, true);
  const broken = defaultMachine();
  broken.name = " ";
  broken.structure = "spindle";
  broken.rotaries[0].axis = [0, 0, 0];
  broken.rotaries[0].max = -130;
  broken.rotaries[1].maxRate = 0;
  broken.pivot = [0, "x"];
  broken.linear.Y = { min: 10, max: -10 };
  broken.maxFeed = 0;
  const issues = machineIssues(broken).join(" ");
  for (const expected of ["name", "Structure", "axis cannot be zero", "maximum below its minimum", "maximum rate", "pivot", "Y needs valid travel", "maximum cutting feed"]) {
    assert.ok(issues.includes(expected), `"${expected}" missing from: ${issues}`);
  }
  const words = defaultMachine();
  words.rotaries[0].min = "lots";
  words.linear.Z = { min: 0, max: 10, maxFeed: "fast" };
  words.rapidFeed = "";
  words.spindleMax = "";
  words.spindleGap = -5;
  words.spindleDiameter = -2;
  assert.ok(machineIssues(words).some((issue) => /numeric angle limits/.test(issue)));
  assert.ok(machineIssues(words).some((issue) => /Z needs a maximum feed/.test(issue)));
  assert.ok(machineIssues(words).some((issue) => /needs a rapid feed/.test(issue)));
  assert.ok(machineIssues(words).some((issue) => /maximum spindle speed/.test(issue)));
  assert.ok(machineIssues(words).some((issue) => /collet to the spindle/.test(issue)));
  assert.ok(machineIssues(words).some((issue) => /spindle nose diameter/.test(issue)));
  // Left blank or out, the nose is not checked: nothing is said of it.
  const nose = defaultMachine();
  nose.spindleGap = "";
  nose.spindleDiameter = "";
  assert.ok(!machineIssues(nose).some((issue) => /spindle/i.test(issue)));
  nose.spindleDiameter = 65;
  nose.spindleGap = 12.5;
  const ready = normalizeMachine(nose);
  close(ready.spindleGap, 12.5, 1e-9);
  close(ready.spindleDiameter, 65, 1e-9);
  assert.throws(() => normalizeMachine(broken), /not set up/);
});

test("a machine's rotaries must suit its layout", () => {
  const table = defaultMachine();
  table.rotaries[1].mount = "head";
  assert.ok(machineIssues(table).some((issue) => /cannot also have a head rotary/.test(issue)));
  const head = headMachine();
  head.rotaries = head.rotaries.filter((rotary) => rotary.mount === "head").slice(0, 1);
  head.rotaries[0].mount = "table";
  assert.ok(machineIssues(head).some((issue) => /needs a head rotary/.test(issue)));
  const noGauge = headMachine();
  noGauge.gaugeLength = -1;
  assert.ok(machineIssues(noGauge).some((issue) => /gauge length/.test(issue)));
  const parallel = defaultMachine();
  parallel.rotaries[0].axis = [0, 0, 2];
  assert.ok(machineIssues(parallel).some((issue) => /parallel/.test(issue)));
  const twice = defaultMachine();
  twice.rotaries[1].letter = "B";
  assert.ok(machineIssues(twice).some((issue) => /repeats a letter/.test(issue)));
  assert.deepEqual(STRUCTURES, ["table", "head", "mixed", "3-axis"]);
});

test("tool axis from rotary angles on a BC trunnion", () => {
  const machine = normalizeMachine(defaultMachine());
  closeVector(toolAxisAt(machine, { B: 0, C: 0 }), [0, 0, 1]);
  closeVector(toolAxisAt(machine, { B: 90, C: 0 }), [1, 0, 0]);
  // C swings the tilted tool around Z.
  closeVector(toolAxisAt(machine, { B: 90, C: 90 }), [0, 1, 0]);
  closeVector(toolAxisAt(machine, { B: 30, C: 0 }), [0.5, 0, Math.cos(Math.PI / 6)]);
  // The control's familiar i j k.
  for (const [b, c] of [[30, 45], [-75, 200], [12, -131]]) {
    const radians = (value) => (value * Math.PI) / 180;
    closeVector(toolAxisAt(machine, { B: b, C: c }), [Math.sin(radians(b)) * Math.cos(radians(c)), Math.sin(radians(b)) * Math.sin(radians(c)), Math.cos(radians(b))], 1e-9);
  }
});

// The tool axis and the movement of the part are two halves of one
// kinematic: wherever the tool axis points in work coordinates, that line
// through a part point must stand along the tool in the machine, once the
// part is swung to the same angles. Head rotaries turn the tool there.
function standsVertical(machine, angles, tolerance = 1e-9) {
  const direction = toolAxisAt(machine, angles);
  let along = [0, 0, 1];
  for (let index = machine.head.length - 1; index >= 0; index -= 1) {
    const rotary = machine.head[index];
    along = rotate(along, rotary.axis, rad(angles[rotary.letter] || 0));
  }
  const start = [12.5, -7, 33];
  const end = start.map((value, axis) => value + 20 * direction[axis]);
  const a = toMachine(machine, start, angles);
  const b = toMachine(machine, end, angles);
  closeVector([0, 1, 2].map((axis) => (b[axis] - a[axis]) / 20), along, tolerance);
  return direction;
}

test("the tool axis is the inverse of the part swinging on the table", () => {
  const machine = normalizeMachine(defaultMachine());
  for (const [b, c] of [[0, 0], [30, 0], [30, 45], [-60, -120], [89.9, 90], [-90, 37.5]]) {
    standsVertical(machine, { B: b, C: c });
  }
});

test("solving rotary angles round-trips on every layout", () => {
  // A trunnion swinging 90 each way reaches every lean up to horizontal;
  // the head's A goes further.
  const machines = { trunnion: [defaultMachine(), 89.9], head: [headMachine(), 110], mixed: [mixedMachine(), 110] };
  for (const [name, [input, steepest]] of Object.entries(machines)) {
    const machine = normalizeMachine(input);
    const solved = [];
    for (const tilt of [0, 5, 20, 45, 80, steepest]) {
      for (const azimuth of [0, 47, 180, 271]) {
        const radians = (tilt * Math.PI) / 180;
        const axis = [Math.sin(radians) * Math.cos((azimuth * Math.PI) / 180), Math.sin(radians) * Math.sin((azimuth * Math.PI) / 180), Math.cos(radians)];
        const result = solveRotaries(machine, axis, null);
        assert.ok(result.solutions > 0, `${name}: a solution for tilt ${tilt}`);
        closeVector(toolAxisAt(machine, result.angles), axis, 1e-6, `${name} tilt ${tilt} azimuth ${azimuth}`);
        // And the solved angles are the ones that swing the part so the tool stands on that axis.
        standsVertical(machine, result.angles, 1e-6);
        solved.push(result.angles);
      }
    }
    assert.ok(solved.length > 20, name);
  }
});

test("solving keeps to the limits and reports what it cannot reach", () => {
  const machine = normalizeMachine(defaultMachine());
  const tiltTo = (tilt, azimuth = 0) => [Math.sin((tilt * Math.PI) / 180) * Math.cos((azimuth * Math.PI) / 180), Math.sin((tilt * Math.PI) / 180) * Math.sin((azimuth * Math.PI) / 180), Math.cos((tilt * Math.PI) / 180)];
  // Tilt 150 needs 150 degrees of B; the machine has 90.
  const short = solveRotaries(machine, tiltTo(150), null);
  assert.equal(short.reachable, false);
  close(short.violation, 60, 1e-6);
  close(Math.abs(short.angles.B), 90, 1e-6);
  // The same pose from a previous C of 359 is C 360, not a wind back through zero.
  const near = solveRotaries(machine, tiltTo(30), { angles: { B: 20, C: 359 } });
  assert.equal(near.reachable, true);
  close(near.angles.C, 360, 1e-6);
  close(near.angles.B, 30, 1e-6);
  // A vertical tool leaves C free: the angle is carried over from before.
  const top = solveRotaries(machine, [0, 0, 1], { angles: { B: 10, C: 123 } });
  assert.equal(top.singular, true);
  close(top.angles.C, 123, 1e-9);
  // A pose to the side picks the branch that needs the least turning.
  const side = solveRotaries(machine, tiltTo(20, 135), { angles: { B: 25, C: 130 } });
  closeVector(toolAxisAt(machine, side.angles), tiltTo(20, 135), 1e-6);
  assert.ok(Math.abs(side.angles.C - 130) < 10, `C ${side.angles.C}`);
});

test("work and machine coordinates round-trip through the pivot", () => {
  const machine = normalizeMachine(defaultMachine());
  for (const angles of [{ B: 0, C: 0 }, { B: 30, C: 70 }, { B: 97.5, C: -140 }]) {
    for (const point of [[0, 0, 0], [12.5, -7, 33], [-40, 22, 5]]) {
      closeVector(toWork(machine, toMachine(machine, point, angles), angles), point, 1e-9);
    }
  }
  // Straight up from the pivot is the pivot in both frames.
  closeVector(toMachine(machine, machine.pivot, { B: 50, C: 20 }), machine.pivot, 1e-9);
  // B alone turns the part about Y: a point on +X above the pivot goes to −Z.
  const known = toMachine(machine, [0, 0, 0], { B: 90, C: 0 });
  closeVector(known, [-51.35, 0, -51.35], 1e-9);
});

test("the pivot follows the work zero down from the jaw tips", () => {
  const machine = normalizeMachine(defaultMachine());
  // As the machine is measured, with the zero on the jaw tips. A set-up that
  // says nothing of the jaws, as one saved before it could, leaves it there.
  closeVector(pivotIn(machine), [0, 0, -51.35]);
  closeVector(pivotIn(machine, {}), [0, 0, -51.35]);
  closeVector(pivotIn(machine, { stock: { min: [-10, -10, 0] } }), [0, 0, -51.35]);
  // The zero 5 above the jaw tips: the pivot 5 lower from the zero, the jaws
  // where they always were.
  closeVector(pivotIn(machine, { aboveJaws: 5 }), [0, 0, -56.35]);
  closeVector(pivotIn(machine, { aboveJaws: "5" }), [0, 0, -56.35]);
  closeVector(pivotIn(machine, { aboveJaws: 0 }), [0, 0, -51.35]);
  // Normalising for a set-up places the pivot; the record is left as it was.
  const raw = defaultMachine();
  const placed = normalizeMachine(raw, { aboveJaws: 5 });
  closeVector(placed.pivot, [0, 0, -56.35]);
  assert.equal(raw.pivot[2], -51.35);
  closeVector(normalizeMachine(placed).pivot, [0, 0, -56.35], 1e-9, "a placed machine, normalised again, is not moved twice");
  // It turns about it all the same.
  for (const angles of [{ B: 0, C: 0 }, { B: 30, C: 70 }, { B: 90, C: 0 }]) {
    closeVector(toWork(placed, toMachine(placed, [12.5, -7, 33], angles), angles), [12.5, -7, 33], 1e-9);
  }
  closeVector(toMachine(placed, placed.pivot, { B: 50, C: 20 }), placed.pivot, 1e-9);
  // B alone: the zero, 56.35 above the pivot, swings out to 56.35 before it.
  closeVector(toMachine(placed, [0, 0, 0], { B: 90, C: 0 }), [-56.35, 0, -56.35], 1e-9);
});

test("a head machine with no TCP programs the head centre", () => {
  const machine = normalizeMachine({ ...headMachine(), rtcp: false });
  // A = 90 turns the tool onto −Y, so the head centre is 120 up +Y from the tip.
  closeVector(toolAxisAt(machine, { A: 90, C: 0 }), [0, -1, 0]);
  closeVector(toMachine(machine, [10, 20, 30], { A: 90, C: 0 }), [10, 140, 30], 1e-9);
  closeVector(toWork(machine, [10, 140, 30], { A: 90, C: 0 }), [10, 20, 30], 1e-9);
  // With TCP the tip is programmed as it is.
  const tcp = normalizeMachine(headMachine());
  closeVector(toMachine(tcp, [10, 20, 30], { A: 90, C: 0 }), [10, 20, 30], 1e-9);
});

test("a 3-axis machine has no rotaries to solve", () => {
  const machine = normalizeMachine(threeAxis());
  assert.equal(machine.chain.length, 0);
  closeVector(toolAxisAt(machine, {}), [0, 0, 1]);
  assert.deepEqual(solveRotaries(machine, [0, 0, 1]).angles, {});
  assert.equal(solveRotaries(machine, [1, 0, 0]).reachable, false);
  assert.deepEqual(tiltRange(machine), [0, 0]);
});

test("tilt range, rotary time and travel report", () => {
  const machine = normalizeMachine(defaultMachine());
  close(tiltRange(machine)[0], 0, 0.5);
  close(tiltRange(machine)[1], 90, 0.5);
  close(rotaryTime(machine, { B: 0, C: 0 }, { B: 60, C: 30 }), 0.05, 1e-12);
  const report = travelReport(machine, [[400, 0, 0], [0, 0, 0], [-350, 0, 300]]);
  assert.equal(report.outside.X, 2);
  close(report.worst.X, 100);
  assert.equal(report.outside.Z, 1);
  close(report.worst.Z, 50);
  assert.equal(report.outside.Y, 0);
});

test("where the linear axes carry the tool: the spindle nose above the tip, or the head's centre", () => {
  const trunnion = normalizeMachine(defaultMachine());
  const swung = toMachine(trunnion, [10, 0, -8], { B: 90, C: 0 });
  // Swung about the pivot as the tip is; only Z takes the tool's length.
  closeVector(carried(trunnion, [10, 0, -8], { B: 90, C: 0 }, 70), [swung[0], swung[1], swung[2] + 70], 1e-9);
  closeVector(carried(trunnion, [10, 0, -8], { B: 90, C: 0 }), swung, 1e-9);
  closeVector(carried(trunnion, [1, 2, 3], {}, NaN), [1, 2, 3], 1e-9);
  closeVector(carried(normalizeMachine(threeAxis()), [1, 2, 3], {}, 70), [1, 2, 73], 1e-9);
  // With the rotaries on the head, the head's centre whether or not there is TCP.
  const withTcp = normalizeMachine(headMachine());
  const without = normalizeMachine({ ...headMachine(), rtcp: false });
  closeVector(carried(withTcp, [10, 0, 0], { C: 0, A: 90 }, 70), [10, 120, 0], 1e-9);
  closeVector(carried(withTcp, [10, 0, 0], { C: 0, A: 90 }, 70), toMachine(without, [10, 0, 0], { C: 0, A: 90 }), 1e-9);
  closeVector(carried(without, [10, 0, 0], { C: 0, A: 90 }, 70), toMachine(without, [10, 0, 0], { C: 0, A: 90 }), 1e-9);
});

test("post options are filled in from the defaults, never missing", () => {
  const bare = normalizeMachine({ ...defaultMachine(), post: { decimals: 4 } });
  assert.equal(bare.post.decimals, 4);
  assert.equal(bare.post.workOffset, 54);
  assert.equal(bare.post.cycles, true);
  // Feeds given as text are read; the pivot itself must be numbers.
  const text = normalizeMachine({ ...defaultMachine(), maxFeed: "2400" });
  close(text.maxFeed, 2400);
});
