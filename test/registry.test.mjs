import test from "node:test";
import assert from "node:assert/strict";
import { STRATEGIES, normalizeOperation, operationIssues, fieldList, WORKPIECE_FIELDS, serializeOperation } from "../engine/core/strategies/index.mjs";
import { close } from "./helpers.mjs";

const IDS = ["simultaneous", "parallel", "steep", "waterline", "spiral", "scallop", "pencil", "rotary", "indexed", "flanks", "roughing", "adaptive", "spiralrough", "facing", "sideways", "drilling", "boring", "threading"];

test("the strategies offered", () => {
  assert.deepEqual(Object.keys(STRATEGIES), IDS);
  for (const [id, definition] of Object.entries(STRATEGIES)) {
    assert.ok(definition.title, id);
    assert.ok(definition.help, id);
    assert.ok(definition.group, id);
    assert.equal(typeof definition.run, "function", id);
    assert.equal(definition.defaults.strategy, id);
  }
});

test("every strategy is usable from its defaults alone", () => {
  for (const id of IDS) {
    const operation = normalizeOperation({ strategy: id, name: "  Test  " });
    assert.equal(operation.strategy, id);
    assert.equal(operation.name, "Test", id);
    assert.equal(typeof operation.feed, "number", `${id} feed`);
    assert.ok(operation.feed > 0, `${id} feed`);
    assert.equal(operation.spindle, 18000, `${id} default spindle speed`);
    assert.equal(operation.spindleDirection, "cw", id);
    assert.ok(operation.axis && typeof operation.axis.mode === "string", `${id} axis`);
    assert.deepEqual(operationIssues(operation), [], id);
  }
  // A name left out is the strategy's title.
  assert.equal(normalizeOperation({ strategy: "parallel" }).name, STRATEGIES.parallel.title);
});

test("tool axis defaults suit each strategy", () => {
  assert.equal(normalizeOperation({ strategy: "simultaneous" }).axis.mode, "normal");
  assert.equal(normalizeOperation({ strategy: "parallel" }).axis.mode, "normal");
  assert.equal(normalizeOperation({ strategy: "roughing" }).axis.mode, "vertical");
  assert.equal(normalizeOperation({ strategy: "facing" }).axis.mode, "vertical");
  assert.equal(normalizeOperation({ strategy: "drilling" }).axis.mode, "vertical");
  assert.equal(normalizeOperation({ strategy: "waterline" }).axis.mode, "to-line");
  // Axis settings merge over the defaults rather than replacing them.
  const merged = normalizeOperation({ strategy: "parallel", axis: { lead: 10 } }).axis;
  close(merged.lead, 10);
  assert.equal(merged.mode, "normal");
});

test("every default is a field on the form, and fields are sound", () => {
  for (const [id, definition] of Object.entries(STRATEGIES)) {
    const fields = fieldList(definition);
    const keys = fields.map((field) => field.key);
    assert.equal(new Set(keys).size, keys.length, `${id}: a field repeats`);
    for (const field of fields) {
      assert.ok(field.label, `${id}: ${field.key} has a label`);
      if (field.type === "number") assert.ok(field.min === undefined || Number.isFinite(field.min), `${id}: ${field.key} has a numeric minimum`);
      if (field.type === "choice") assert.ok(field.options.length >= 2, `${id}: ${field.key} has options`);
      assert.ok(["number", "choice", "check", "text"].includes(field.type), `${id}: ${field.key} type`);
    }
    for (const group of definition.fields.filter((field) => field.type === "group")) {
      assert.ok(group.fields.length > 0, `${id}: group ${group.label} is not empty`);
    }
    // Settings the engine reads without a box to set them in.
    const hidden = Object.keys(definition.defaults).filter((key) => key !== "strategy" && key !== "axis" && !keys.includes(key));
    assert.deepEqual(hidden, [], `${id}: settings with no field`);
  }
  const workpiece = WORKPIECE_FIELDS.map((field) => field.key);
  assert.equal(new Set(workpiece).size, workpiece.length);
});

test("settings are checked before the engine sees them", () => {
  assert.throws(() => normalizeOperation({ strategy: "engrave" }), /Unknown operation type/);
  assert.throws(() => normalizeOperation({ strategy: "parallel", stepover: "thin" }), /Stepover must be a number/);
  assert.throws(() => normalizeOperation({ strategy: "parallel", stepover: 0.001 }), /Stepover cannot be below/);
  assert.throws(() => normalizeOperation({ strategy: "indexed", coneAngle: 95 }), /cannot above|above/);
  assert.throws(() => normalizeOperation({ strategy: "parallel", direction: "sideways" }), /Pass direction must be one of/);
  // A cleared box falls back to the default rather than failing.
  close(normalizeOperation({ strategy: "parallel", feed: "" }).feed, 500);
  assert.throws(() => normalizeOperation({ strategy: "parallel", feed: -5 }), /Feed cannot be below/);
  assert.throws(() => normalizeOperation({ strategy: "parallel", axis: { mode: "wobbly" } }), /Tool axis must be one of/);
  assert.throws(() => normalizeOperation({ strategy: "parallel", axis: { mode: "fixed", fixed: "1 2" } }), /3 numbers/);
  assert.throws(() => normalizeOperation({ strategy: "parallel", axis: { mode: "from-point", point: "" } }), /axis point needs three numbers/i);
  assert.throws(() => normalizeOperation({ strategy: "parallel", axis: { mode: "to-line", line: { point: [0, 0, 0], direction: [0, 0, 0] } } }), /line direction cannot be zero/);
  assert.throws(() => normalizeOperation({ strategy: "parallel", axis: { mode: "to-line", lineDirection: "1 2" } }), /line direction needs 3 numbers/i);
  // Nothing given at all: the defaults, the Z axis through the origin.
  assert.deepEqual(normalizeOperation({ strategy: "parallel", axis: { mode: "to-line" } }).axis.line, { point: [0, 0, 0], direction: [0, 0, 1] });
  assert.throws(() => normalizeOperation({ strategy: "parallel", center: "12" }), /Centre needs 2 numbers/);
  assert.throws(() => normalizeOperation({ strategy: "indexed", directions: "" }), /at least one direction/);
  assert.throws(() => normalizeOperation({ strategy: "indexed", directions: "1 0" }), /three numbers/);
  assert.throws(() => normalizeOperation({ strategy: "indexed", overlap: "both" }), /Where directions overlap must be one of/);
  assert.throws(() => normalizeOperation({ strategy: "indexed", zMin: "knee" }), /From height must be a number/);
  assert.throws(() => normalizeOperation({ strategy: "drilling", holes: "10" }), /two to four numbers/);
  assert.deepEqual(operationIssues({ strategy: "parallel", stepover: "wide" }).length, 1);
});

test("text from the form becomes numbers", () => {
  const operation = normalizeOperation({ strategy: "parallel", stepover: "0.4", feed: "600", linking: "link" });
  close(operation.stepover, 0.4);
  close(operation.feed, 600);
  // Left empty: the default when it is a number, otherwise nothing.
  close(normalizeOperation({ strategy: "parallel", stepover: "" }).stepover, 0.3);
  assert.equal(normalizeOperation({ strategy: "parallel", maxLift: "" }).maxLift, "");
  assert.equal(normalizeOperation({ strategy: "parallel", axis: { maxTilt: "" } }).axis.maxTilt, "");
  assert.equal(normalizeOperation({ strategy: "parallel", axis: { maxTilt: "40" } }).axis.maxTilt, 40);
  // The indexed heights stay empty until given, and the nearest direction is the rule.
  const indexed = normalizeOperation({ strategy: "indexed", zMin: "", zMax: "57.5" });
  assert.equal(indexed.zMin, "");
  close(indexed.zMax, 57.5);
  assert.equal(indexed.overlap, "nearest");
  assert.equal(normalizeOperation({ strategy: "waterline", fromStockTop: "true" }).fromStockTop, true);
  assert.equal(normalizeOperation({ strategy: "waterline", fromStockTop: undefined }).fromStockTop, false);
  // Vectors stay text or become lists, as given.
  assert.deepEqual(normalizeOperation({ strategy: "parallel", axis: { mode: "fixed", fixed: "0 -1 0" } }).axis.fixed, [0, -1, 0]);
  closeVector(normalizeOperation({ strategy: "spiral", center: "10 20" }).center, [10, 20]);
});

function closeVector(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, index) => close(value, expected[index]));
}

test("lists of lines", () => {
  const indexed = normalizeOperation({ strategy: "indexed", directions: "0 0 1\n1, 0, 0\n 0 1 0 " });
  assert.deepEqual(indexed.directions, [[0, 0, 1], [1, 0, 0], [0, 1, 0]]);
  const holes = normalizeOperation({ strategy: "drilling", holes: "10 20\n30 40 8\n50 60 12 2" }).holes;
  assert.deepEqual(holes[0], { x: 10, y: 20 });
  assert.deepEqual(holes[1], { x: 30, y: 40, depth: 8 });
  assert.deepEqual(holes[2], { x: 50, y: 60, top: 12, bottom: 2 });
});

test("the results of a run are not settings", () => {
  const operation = normalizeOperation({ strategy: "parallel", state: "ready", stats: { time: 5 }, info: { passes: 3 }, warnings: ["undercuts"], generatedAt: "now", letters: ["C", "B"], workpiece: {}, cycles: [{ at: 1 }], stepover: 0.5 });
  for (const key of ["state", "stats", "info", "warnings", "generatedAt", "letters", "workpiece", "cycles"]) assert.equal(key in operation, false, key);
  const round = JSON.parse(JSON.stringify(serializeOperation(operation)));
  close(round.stepover, 0.5);
});
