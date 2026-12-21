import test from "node:test";
import assert from "node:assert/strict";
import { normalizeAxisOptions, rawAxis, AxisController, interpolatePose, angleBetween, AXIS_MODES } from "../engine/core/toolaxis.mjs";
import { defaultMachine, normalizeMachine } from "../engine/core/machine.mjs";
import { close, closeVector } from "./helpers.mjs";

const trunnion = () => normalizeMachine(defaultMachine());
const UP = [0, 0, 1];

test("options, with the machine's reach filled in", () => {
  const options = normalizeAxisOptions({}, trunnion());
  assert.equal(options.mode, "normal");
  // The machine's B swings 90 either way.
  close(options.maxTilt, 90, 0.5);
  close(options.minTilt, 3);
  close(options.hold, 8);
  close(normalizeAxisOptions({ maxTilt: "40" }, trunnion()).maxTilt, 40);
  // Without rotaries there is nothing to cap.
  assert.equal(normalizeAxisOptions({}, normalizeMachine({ ...defaultMachine(), structure: "3-axis", rotaries: [] })).maxTilt, null);
  assert.throws(() => normalizeAxisOptions({ mode: "sideways" }), /Unknown tool axis mode/);
  assert.throws(() => normalizeAxisOptions({ minTilt: -1 }), /cannot be negative/);
  assert.throws(() => normalizeAxisOptions({ lead: "much" }), /Lead angle must be a number/);
  assert.throws(() => normalizeAxisOptions({ mode: "from-point", point: [1, 2] }), /three numbers/);
  assert.equal(new Set(AXIS_MODES.map(([id]) => id)).size, AXIS_MODES.length);
});

test("the axis each mode asks for", () => {
  const tip = [5, 0, 0];
  const normal = UP;
  const feed = [1, 0, 0];
  closeVector(rawAxis(normalizeAxisOptions({ mode: "vertical" }), normal, feed, tip), UP);
  closeVector(rawAxis(normalizeAxisOptions({ mode: "fixed", fixed: [0, -1, 0] }), normal, feed, tip), [0, -1, 0]);
  // Toward and away from the pivot under the part.
  const pivot = { point: [0, 0, -51.35] };
  closeVector(rawAxis(normalizeAxisOptions({ mode: "to-point", ...pivot }), normal, feed, [0, 0, 0]), [0, 0, -1]);
  closeVector(rawAxis(normalizeAxisOptions({ mode: "from-point", ...pivot }), normal, feed, [0, 0, 0]), UP);
  const toward = [-10, 0, -51.35];
  closeVector(rawAxis(normalizeAxisOptions({ mode: "to-point", ...pivot }), normal, feed, [10, 0, 0]), toward.map((value) => value / Math.hypot(...toward)), 1e-9);
  // A line up the Z axis: from the side the tool leans away from or toward it.
  const line = { line: { point: [0, 0, 0], direction: [0, 0, 1] } };
  closeVector(rawAxis(normalizeAxisOptions({ mode: "to-line", ...line }), normal, feed, [5, 0, 10]), [-1, 0, 0]);
  closeVector(rawAxis(normalizeAxisOptions({ mode: "from-line", ...line }), normal, feed, [5, 0, 10]), [1, 0, 0]);
  // On the line itself there is no sideways direction: the tool stands vertical.
  closeVector(rawAxis(normalizeAxisOptions({ mode: "to-line", ...line }), [0.2, 0, 0.98], feed, [0, 0, 10]), UP);
  // With no normal to go by either, the tool is vertical.
  closeVector(rawAxis(normalizeAxisOptions({}), null, feed, tip), UP);
  // Lead leans forward along the feed, lean to its left.
  closeVector(rawAxis(normalizeAxisOptions({ lead: 30 }), normal, feed, tip), [0.5, 0, Math.cos(Math.PI / 6)], 1e-9);
  closeVector(rawAxis(normalizeAxisOptions({ lean: 30 }), normal, feed, tip), [0, 0.5, Math.cos(Math.PI / 6)], 1e-9);
  closeVector(rawAxis(normalizeAxisOptions({ mode: "tilt", tilt: 30, tiltDirection: 90 }), normal, feed, tip), [0, 0.5, Math.cos(Math.PI / 6)], 1e-9);
  // No normal to go by: vertical.
  closeVector(rawAxis(normalizeAxisOptions({}), null, feed, tip), UP);
});

test("the controller keeps the tool inside the machine's reach", () => {
  const machine = trunnion();
  const controller = new AxisController(machine, normalizeAxisOptions({ mode: "normal" }, machine));
  controller.start(null);
  // A flat surface gives no direction: the tool leans the minimum off vertical.
  const flat = controller.next([0, 0, 0], UP, [1, 0, 0]);
  assert.equal(flat.raised, true);
  close(flat.axis[2], Math.cos((3 * Math.PI) / 180), 1e-9);
  // Leaning forward along the feed.
  close(flat.axis[0], Math.sin((3 * Math.PI) / 180), 1e-9);
  close(flat.axis[1], 0, 1e-9);
  // A wall needing 150 degrees is clamped to the 90 the machine has.
  const wall = controller.next([0, 0, 0], [0.5, 0, -Math.cos(Math.PI / 6)], [1, 0, 0]);
  assert.equal(wall.clamped, true);
  close(wall.axis[2], 0, 1e-9);
  assert.ok(Math.hypot(wall.axis[0], wall.axis[1]) > 0.999);
  // A maximum tilt set below the machine's is respected.
  const capped = new AxisController(machine, normalizeAxisOptions({ maxTilt: 45 }, machine));
  capped.start(null);
  const result = capped.next([0, 0, 0], [Math.sin((80 * Math.PI) / 180), 0, Math.cos((80 * Math.PI) / 180)], [1, 0, 0]);
  assert.equal(result.clamped, true);
  close(Math.hypot(...result.axis), 1);
  close(result.axis[2], Math.cos((45 * Math.PI) / 180), 1e-9);
});

test("a vertical tool stays vertical and needs no minimum tilt", () => {
  const machine = trunnion();
  const controller = new AxisController(machine, normalizeAxisOptions({ mode: "vertical" }, machine));
  controller.start(null);
  const result = controller.next([0, 0, 0], [0.6, 0, 0.8], [1, 0, 0]);
  closeVector(result.axis, UP);
  assert.equal(result.raised, false);
  assert.equal(result.clamped, false);
});

test("interpolating poses", () => {
  const a = { x: 0, y: 0, z: 0, i: 0, j: 0, k: 1 };
  const b = { x: 4, y: 8, z: -4, i: 1, j: 0, k: 0 };
  const mid = interpolatePose(a, b, 0.5);
  closeVector([mid.x, mid.y, mid.z], [2, 4, -2]);
  close(Math.hypot(mid.i, mid.j, mid.k), 1);
  close(angleBetween([a.i, a.j, a.k], [mid.i, mid.j, mid.k]), 45, 1e-9);
  closeVector([interpolatePose(a, b, 1).i, interpolatePose(a, b, 1).j, interpolatePose(a, b, 1).k], [1, 0, 0]);
  // The same pose twice: no division by zero.
  closeVector([interpolatePose(a, a, 0.5).i, interpolatePose(a, a, 0.5).k], [0, 1]);
  close(angleBetween([0, 0, 1], [0, 0, -1]), 180);
});
