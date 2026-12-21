import test from "node:test";
import assert from "node:assert/strict";
import { Toolpath, MOVE, summarize, formatTime, cycleList, attachCycles } from "../engine/core/path.mjs";
import { defaultMachine, normalizeMachine } from "../engine/core/machine.mjs";
import { packToolpath, unpackToolpath } from "../server/store.mjs";
import { close, closeVector } from "./helpers.mjs";

const point = (x, y, z, extra = {}) => ({ x, y, z, i: 0, j: 0, k: 1, angles: { B: 0, C: 0 }, feed: 500, move: MOVE.CUT, lifted: 0, ...extra });

function sample() {
  const path = new Toolpath({ name: "Sample" });
  path.add(point(0, 0, 10, { move: MOVE.RAPID }));
  path.add(point(0, 0, 0, { move: MOVE.LEAD, feed: 200 }));
  path.add(point(10, 0, 0));
  path.add(point(10, 0, 0, { angles: { B: 30, C: 45 }, feed: 400 }));
  path.add(point(10, 5, 0, { lifted: 0.2, dropped: true }));
  path.add(point(0, 0, 10, { move: MOVE.RAPID, unreachable: true, violation: 4 }));
  return path;
}

test("cut poses are the cutting points only, six numbers each", () => {
  const poses = sample().cutPoses();
  assert.equal(poses.length, 3 * 6);
  closeVector([...poses.slice(0, 6)], [10, 0, 0, 0, 0, 1]);
  assert.equal(new Toolpath().cutPoses().length, 0);
});

test("statistics of a toolpath", () => {
  const stats = summarize(sample(), { machine: normalizeMachine(defaultMachine()) });
  assert.equal(stats.points, 6);
  assert.equal(stats.cutPoints, 3);
  assert.equal(stats.leadPoints, 1);
  assert.equal(stats.rapidPoints, 1);
  close(stats.cutLength, 15, 1e-9, "in, across, and along");
  close(stats.leadLength, 10, 1e-9);
  close(stats.rapidLength, 15, 1e-9);
  close(stats.cutTime, 15 / 500, 1e-12);
  close(stats.leadTime, 10 / 200, 1e-12);
  close(stats.rapidTime, 15 / 20000, 1e-12);
  // B turns 30 degrees into the third point and back before the fourth: the
  // extra time over what the moves themselves take.
  close(stats.rotaryTime, 30 / 1200 + (30 / 1200 - 5 / 500), 1e-12);
  close(stats.minFeed, 400);
  assert.equal(stats.lifted, 1);
  close(stats.maxLift, 0.2);
  assert.equal(stats.dropped, 1);
  assert.equal(stats.unreachable, 1);
  close(stats.angles.B.min, 0);
  close(stats.angles.B.max, 30);
  close(stats.angles.C.max, 45);
  closeVector(stats.work.min, [0, 0, 0]);
  closeVector(stats.work.max, [10, 5, 10]);
  assert.ok(Array.isArray(stats.machine.min));
});

test("statistics without a machine", () => {
  const stats = summarize(sample(), { rapidFeed: 6000 });
  assert.equal(stats.machine, null);
  close(stats.rapidTime, 15 / 6000, 1e-12);
  close(stats.rotaryTime, 0);
  const empty = summarize(new Toolpath());
  assert.equal(empty.points, 0);
  close(empty.minFeed, 0);
});

test("times as text", () => {
  assert.equal(formatTime(0), "0m 0s");
  assert.equal(formatTime(1.5), "1m 30s");
  assert.equal(formatTime(125), "2h 5m");
  assert.equal(formatTime(NaN), "-");
});

test("drilling cycles survive the file format", () => {
  const path = new Toolpath({ name: "Drill" });
  path.add(point(20, 20, 52, { move: MOVE.RAPID }));
  path.add(point(20, 20, 42, { cycle: { code: "G83", z: 42, r: 51, q: 2, p: null, feed: 100 } }));
  const cycles = cycleList(path);
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0].at, 1);
  assert.equal(cycles[0].code, "G83");
  const rows = packToolpath(path, ["C", "B"]);
  const back = unpackToolpath({ name: "Drill" }, rows, ["C", "B"]);
  assert.equal(back.cycle, undefined, "the packed rows carry no cycle");
  attachCycles(back, cycles);
  close(back.points[1].cycle.z, 42);
  close(back.points[1].cycle.q, 2);
  assert.equal(back.points[0].cycle, undefined);
  assert.equal(cycleList(new Toolpath()).length, 0);
});

test("the packed rows keep position, angles, feed and move type", () => {
  const path = sample();
  const rows = packToolpath(path, ["C", "B"]);
  assert.equal(rows.length, 60);
  // Ten floats a point; the angles follow the machine's chain order.
  close(rows[36], 45, 1e-6, "C is the first letter");
  close(rows[37], 30, 1e-6, "B the second");
  assert.equal(rows[9], 2, "a rapid in");
  assert.equal(rows[19], 1, "a lead in");
  assert.equal(rows[59], 2, "a rapid out");
  // A lifted cut is a negative feed; the sign comes back as the lifted flag.
  assert.ok(rows[48] < 0);
  assert.ok(rows[38] > 0);
  const back = unpackToolpath({ name: "x" }, rows, ["C", "B"]);
  close(back.points[4].feed, 500);
  assert.ok(back.points[4].lifted > 0);
  assert.equal(back.points[0].move, "rapid");
  closeVector([back.points[3].x, back.points[3].angles.B, back.points[3].k], [10, 30, 1]);
});
