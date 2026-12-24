import test from "node:test";
import assert from "node:assert/strict";
import { analyzeMesh, planOperations } from "../web/wizard.js";
import { close } from "./helpers.mjs";

const quad = (out, a, b, c, d) => out.push(...a, ...b, ...c, ...a, ...c, ...d);

// Flat plate (top, bottom, outer walls) with one round hole, as in pick.test.
function plateWithHole(cx, cy, holeR, half = 20, height = 10, count = 48) {
  const out = [];
  const inner = (k) => [cx + holeR * Math.cos((2 * Math.PI * k) / count), cy + holeR * Math.sin((2 * Math.PI * k) / count)];
  const outer = (k) => {
    const a = (2 * Math.PI * k) / count;
    const scale = half / Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a)));
    return [cx + Math.cos(a) * scale, cy + Math.sin(a) * scale];
  };
  for (let k = 0; k < count; k += 1) {
    const [a, b, c, d] = [inner(k), inner(k + 1), outer(k + 1), outer(k)];
    quad(out, [...a, height], [...d, height], [...c, height], [...b, height]);
    quad(out, [...a, 0], [...b, 0], [...c, 0], [...d, 0]);
    quad(out, [...a, 0], [...a, height], [...b, height], [...b, 0]);
    quad(out, [...d, 0], [...c, 0], [...c, height], [...d, height]);
  }
  return Float32Array.from(out);
}

const meta = {
  strategies: {
    facing: { title: "Facing", defaults: { stepdown: 1 } },
    adaptive: { title: "Adaptive roughing", defaults: { stepdown: 2 } },
    waterline: { title: "Waterline finish", defaults: { stepdown: 0.5 } },
    drilling: { title: "Drilling", defaults: { depth: 5 } },
    boring: { title: "Helical boring", defaults: { depth: 5 } },
  },
};

const tools = [
  { id: "flat12", type: "flat", diameter: 12 },
  { id: "flat4", type: "flat", diameter: 4 },
  { id: "drill6", type: "drill", diameter: 6 },
];

test("wizard analysis of a flat plate: not curved, and its hole is found", () => {
  const positions = plateWithHole(0, 0, 3, 20, 10);
  const analysis = analyzeMesh(positions, [0, 0, 0]);
  assert.equal(analysis.isCurved, false);
  assert.equal(analysis.hasUndercuts, false);
  assert.equal(analysis.holes.length, 1);
  close(analysis.holes[0].diameter, 6, 0.05, "hole diameter");
  assert.equal(analysis.holeGroups.length, 1);
});

test("wizard plan: facing (stock above part), roughing with leave, finish, then drill", () => {
  const positions = plateWithHole(0, 0, 3, 20, 10);
  const analysis = analyzeMesh(positions, [0, 0, 0]);
  const project = { setup: {} };
  const machine = { id: "m3", rotaries: [{ letter: "X" }] };
  const ops = planOperations({
    project,
    machine,
    tools,
    meta,
    analysis,
    options: { roughing: "adaptive", finishing: "auto", includeFacing: true, includeHoles: true, topMargin: 2 },
    suggestions: () => ({}),
  });
  assert.deepEqual(ops.map((o) => o.strategy), ["facing", "adaptive", "waterline", "drilling"]);
  assert.equal(ops[0].toolId, "flat12");
  assert.equal(ops[1].stockLeave, 0.3);
  assert.equal(ops[3].toolId, "drill6");
  assert.equal(ops[3].holes.length, 1);
  // No stock above the part: no facing pass.
  const ops2 = planOperations({
    project,
    machine,
    tools,
    meta,
    analysis,
    options: { roughing: "adaptive", finishing: "auto", includeFacing: true, includeHoles: true, topMargin: 0 },
    suggestions: () => ({}),
  });
  assert.deepEqual(ops2.map((o) => o.strategy), ["adaptive", "waterline", "drilling"]);
});

test("wizard plan: a 5-axis machine (rotaries, no chain) finishes simultaneously on a curved part", () => {
  const analysis = { isCurved: true, hasUndercuts: false, holes: [], holeGroups: [] };
  const ops = planOperations({
    project: { setup: {} },
    machine: { id: "bc", rotaries: [{ letter: "B" }, { letter: "C" }] },
    tools,
    meta: { strategies: { ...meta.strategies, simultaneous: { title: "Simultaneous 5-axis", defaults: {} } } },
    analysis,
    options: { roughing: "none", finishing: "auto", includeFacing: false, includeHoles: false, topMargin: 0 },
    suggestions: () => ({}),
  });
  assert.deepEqual(ops.map((o) => o.strategy), ["simultaneous"]);
});
