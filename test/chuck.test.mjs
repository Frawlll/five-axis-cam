// The chuck: the cutter and its holder must stay out of the cylinder the
// chuck is taken for, however the tool is held. A tool tilted over the jaw
// tips reaches below its axis, which the check has to see; one held upright
// over them is asked nothing more than that its tip is above them.

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createBackend } from "../engine/core/backend.mjs";
import { assemble } from "../engine/core/assemble.mjs";
import { defaultMachine, normalizeMachine } from "../engine/core/machine.mjs";
import { defaultTools, normalizeTool } from "../engine/core/tool.mjs";
import { bounds } from "../engine/core/mesh.mjs";
import { describeSetup } from "../engine/core/setup.mjs";
import { MOVE } from "../engine/core/path.mjs";
import { close } from "./helpers.mjs";

const machine = normalizeMachine(defaultMachine());
const tool = normalizeTool(defaultTools().find((item) => item.id === "ball6"));
// The 6 mm ball's holder: 12 across, from 30 to 70 mm up the axis.
const HOLDER = { radius: tool.holderDiameter / 2, from: tool.stickout, to: tool.stickout + tool.holderLength };

// A wall facing +X at model x = 0, from y -60 to 60 and z -30 to 10, with the
// work zero at the model origin: the chuck is centred under it.
const model = Float32Array.from([0, -60, -30, 0, 60, -30, 0, 60, 10, 0, -60, -30, 0, 60, 10, 0, -60, 10]);
const ready = {};
const hasGpu = existsSync(new URL("../bin/cam-gpu-engine.exe", import.meta.url));
const engines = [["cpu", { prefer: "cpu", threads: 2 }], ...(hasGpu ? [["gpu", { prefer: "gpu" }]] : [])];

// Assembles one pass along the wall. The stock is a skin behind the wall,
// on the side the tool never goes, so the model and the chuck are all that
// is asked of it.
async function cut(backend, { axis, tip, fixture = null }) {
  const setup = describeSetup(bounds(model), { origin: "custom", originOffset: [0, 0, 0], ...(fixture || {}) });
  setup.stock = { min: [-1, -60, -30], max: [0, 60, 10], shape: "box", center: [-0.5, 0], diameter: 0 };
  backend.setOrigin(setup.origin);
  await backend.stockInit(setup.stock, { cell: 0.5 });
  await backend.solidInit(setup.stock, { cell: 0.5 });
  const pass = [];
  for (let y = -40; y <= 40; y += 5) pass.push({ x: tip[0], y, surface: tip[2], feed: [0, 1, 0], axis, tip: [tip[0], y, tip[2]] });
  const result = await assemble({
    backend,
    tool,
    machine,
    setup,
    passes: [pass],
    params: { strategy: "parallel", axis: { mode: "fixed", fixed: axis }, linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, feed: 600, plunge: 200, maxAngleStep: 5, stockLeave: 0, axialLeave: 0 },
    name: "Chuck",
  });
  result.setup = setup;
  return result;
}

const DRIVES = 17;
const cuts = (result) => result.toolpath.points.filter((point) => point.move === MOVE.CUT);

before(async () => {
  for (const [name, options] of engines) {
    ready[name] = await createBackend(options);
    await ready[name].load(model, null);
  }
});

after(async () => {
  for (const [name] of engines) await ready[name].close();
});

for (const [name] of engines) {
  describe(`the ${name.toUpperCase()} engine: the chuck`, () => {
    const backend = () => ready[name];
    const chuck = (top) => ({ fixtureDiameter: 110, fixtureTop: top, fixtureHeight: 80 });

    test("held sideways on the wall, a holder skimming the jaw tips is lifted clear of them", async () => {
      // The tip 0.5 above the jaw tips. The holder, 12 across about an axis
      // that high, reaches to 5.5 below them: over the chuck, so the tool is
      // backed out along its axis until the holder is past the chuck's edge.
      const result = await cut(backend(), { axis: [1, 0, 0], tip: [0, 0, 0.5], fixture: chuck(-5) });
      close(result.setup.fixture.top, -5);
      const points = cuts(result);
      assert.equal(points.length, 16, "every drive but the first is a cut");
      // Every drive is lifted, the first too, where the lead arrives.
      assert.equal(result.stats.lifted, DRIVES);
      for (const point of points) {
        // No part of the holder over the chuck now, and one step back it was.
        let nearest = Infinity;
        // The first half millimetre past the stickout is the holder's.
        for (let h = HOLDER.from + 0.5; h <= HOLDER.to; h += 0.5) nearest = Math.min(nearest, Math.hypot(point.x + h, point.y));
        const edge = result.setup.fixture.radius + HOLDER.radius;
        assert.ok(nearest > edge - 1e-6, `X${point.x.toFixed(2)} Y${point.y.toFixed(2)}: the holder comes within ${nearest.toFixed(2)} of the chuck, ${edge} is its edge`);
        assert.ok(Math.hypot(point.x - 0.5 + HOLDER.from, point.y) <= edge + 1e-6, `X${point.x.toFixed(2)}: further out than it takes`);
        close(point.z, 0.5, 1e-6);
      }
      assert.equal(result.stats.buriedPoints, 0);
    });

    test("with the jaw tips 0.5 lower, the same pass is cut as it was placed", async () => {
      const result = await cut(backend(), { axis: [1, 0, 0], tip: [0, 0, 0.5], fixture: chuck(-6) });
      const points = cuts(result);
      assert.equal(points.length, 16);
      assert.equal(result.stats.lifted, 0);
      for (const point of points) {
        close(point.x, 0, 1e-6);
        close(point.z, 0.5, 1e-6);
      }
    });

    test("held upright with its tip on the jaw tips, it is raised only off them", async () => {
      // The tip 1 below the jaw tips, the ball's side on the wall: it is
      // backed out up the axis only as far as it takes to be above them.
      const result = await cut(backend(), { axis: [0, 0, 1], tip: [3, 0, -6], fixture: chuck(-5) });
      const points = cuts(result);
      // Upright, the tool can be brought down onto the first drive as well.
      assert.ok(points.length >= 16, `${points.length} cuts`);
      assert.equal(result.stats.lifted, DRIVES);
      for (const point of points) {
        assert.ok(point.z > -5 && point.z < -3, `Z${point.z.toFixed(2)}`);
        close(point.x, 3, 1e-6);
        close(point.y - Math.round((point.y + 40) / 5) * 5 + 40, 0, 1e-6);
      }
    });

    test("with no chuck said, nothing is asked of the tool", async () => {
      const result = await cut(backend(), { axis: [1, 0, 0], tip: [0, 0, 0.5] });
      assert.equal(result.setup.fixture, null);
      const points = cuts(result);
      assert.equal(points.length, 16);
      assert.equal(result.stats.lifted, 0);
      for (const point of points) close(point.x, 0, 1e-6);
    });
  });
}
