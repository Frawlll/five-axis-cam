// A pass that runs where the tool can be got in and out only through the
// model: the toolpath stops short of that, rather than the operation failing.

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

const rad = (degrees) => (degrees * Math.PI) / 180;
// The 6 mm ball held 60 degrees from vertical, leaning back over -X.
const LEAN = 60;
const AXIS = [-Math.sin(rad(LEAN)), 0, Math.cos(rad(LEAN))];
const SIDE = [Math.cos(rad(LEAN)), 0, Math.sin(rad(LEAN))];
const machine = normalizeMachine(defaultMachine());
const tool = normalizeTool(defaultTools().find((item) => item.id === "ball6"));
const top = tool.stickout + tool.holderLength;
// The tool's tip at its cut: a tenth of a millimetre above the floor, on its
// axis where that passes through (0, 0, 0), and how far up the axis that is.
const CUT = { x: -Math.tan(rad(LEAN)) * 1.6, z: 1.6, along: 1.6 / AXIS[2] };
// The work zero: the floor's -X, -Y corner, on the floor.
const ORIGIN = [-100, -60, 0];

// A floor from x = -100 to 150 and y = -60 to 60 at z = 0, in model
// coordinates. Over its y >= 4 part a lean-to: two walls parallel to the
// tool's axis, 14 either side of it, and a roof across them 6 mm beyond the
// top of the tool at its cut. There the tool is shut in: it rises into a
// wall, and backs out along its axis 6 mm before it hits the roof. Over
// y < 4 there is nothing above the floor: there it rises freely. A pass
// along Y at x = 0 runs into the lean-to past y = -2, when its holder comes
// under the roof.
const ROOF = CUT.along + top + 6;
const at = (distance, side, y) => [AXIS[0] * distance + SIDE[0] * side, y, AXIS[2] * distance + SIDE[2] * side];
function floor(leanTo = true) {
  const positions = [];
  const quad = (a, b, c, d) => positions.push(...a, ...b, ...c, ...a, ...c, ...d);
  quad([-100, -60, 0], [150, -60, 0], [150, 60, 0], [-100, 60, 0]);
  if (leanTo) {
    for (const side of [-14, 14]) quad(at(CUT.along - 2, side, 4), at(CUT.along - 2, side, 70), at(ROOF + 2, side, 70), at(ROOF + 2, side, 4));
    quad(at(ROOF, -17, 4), at(ROOF, -17, 70), at(ROOF, 17, 70), at(ROOF, 17, 4));
  }
  return Float32Array.from(positions);
}

// A pass along Y at model x = 0, every 4 mm in model y, from `first` to `last`,
// the tool placed at each point as at its cut (drives in work coordinates).
const passFrom = (first, last = first === -60 ? 60 : -60) => {
  const pass = [];
  const step = last > first ? 4 : -4;
  for (let y = first; step > 0 ? y <= last : y >= last; y += step) pass.push({ model: y, x: 100, y: y + 60, surface: 0, feed: [0, step, 0], axis: AXIS, tip: [100 + CUT.x, y + 60, CUT.z] });
  return pass;
};

const model = floor();
const ready = {};
const hasGpu = existsSync(new URL("../bin/cam-gpu-engine.exe", import.meta.url));
const engines = [["cpu", { prefer: "cpu", threads: 2 }], ...(hasGpu ? [["gpu", { prefer: "gpu" }]] : [])];

// Assembles passes on the model as an operation would, the stock being a
// skin on the floor.
async function cut(backend, positions, passes) {
  const setup = describeSetup(bounds(positions), { origin: "custom", originOffset: ORIGIN });
  setup.stock = { min: [0, 0, 0], max: [250, 120, 1], shape: "box", center: [125, 60], diameter: 0 };
  backend.setOrigin(setup.origin);
  await backend.stockInit(setup.stock, { cell: 0.5 });
  await backend.solidInit(setup.stock, { cell: 0.5 });
  return assemble({
    backend,
    tool,
    machine,
    setup,
    passes,
    params: { strategy: "parallel", axis: { mode: "fixed", fixed: AXIS }, linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, feed: 600, plunge: 200, maxAngleStep: 5, stockLeave: 0, axialLeave: 0 },
    name: "Shut in",
  });
}

// The model y of each cut point of a toolpath: in work coordinates the pass
// is at y = model y + 60.
const modelY = (point) => Math.round(point.y - 60);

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
  describe(`the ${name.toUpperCase()} engine: a pass the tool is shut in`, () => {
    const backend = () => ready[name];

    // What the given drives read as once cut: every one but the first of a
    // pass (the lead arrives there) is a cut, the tool where it was placed.
    const placed = (result, drives) => {
      const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
      assert.deepEqual(cuts.map(modelY), drives.map((drive) => drive.model).slice(1));
      for (const point of cuts) {
        assert.ok(Math.abs(point.z - CUT.z) < 2e-3, `tip at Y${point.y.toFixed(2)} is Z${point.z.toFixed(4)}, expected ${CUT.z}`);
        assert.ok(Math.abs(point.x - (100 + CUT.x)) < 2e-3, `tip at X${point.x.toFixed(2)}, expected ${(100 + CUT.x).toFixed(3)}`);
      }
      return cuts;
    };

    test("stops short of the end it could not be got out of, and says so", async () => {
      const pass = passFrom(-60);
      const result = await cut(backend(), model, [pass]);
      // The part of the pass under no roof is cut; the rest is left out, and
      // counted and placed in a warning.
      const kept = pass.filter((drive) => drive.model < -2);
      assert.equal(kept.length, 15, "the drives under no roof");
      placed(result, kept);
      assert.equal(result.stats.cutShort, pass.length - kept.length);
      assert.equal(result.stats.cutShortPasses, 1);
      assert.equal(result.stats.shutIn, 0);
      assert.equal(result.stats.links, 1);
      const warning = result.warnings.find((text) => /could not be brought in or taken out/.test(text));
      assert.ok(warning, `warnings: ${result.warnings.join(" | ")}`);
      const first = { x: 100 + CUT.x, y: 60, z: CUT.z };
      assert.match(warning, new RegExp(`^${pass.length - kept.length} points at the edge of a pass are where the tool could not be brought in or taken out, along its axis or straight up, without hitting the model, and are left out, the pass stopping short of them; the first is at X${first.x.toFixed(2)} Y${first.y.toFixed(2)} Z${first.z.toFixed(2)}\\.`));
    });

    test("begins beyond the start it could not be brought to", async () => {
      // The tool could be brought in along its axis from 5 mm out, but the
      // program's first move is a rapid to where the first pass is entered,
      // so that pass has to be one the tool can come down onto from above.
      const pass = passFrom(60);
      const result = await cut(backend(), model, [pass]);
      const kept = pass.filter((drive) => drive.model < -2);
      placed(result, kept);
      assert.equal(result.stats.cutShort, pass.length - kept.length);
      assert.equal(result.stats.cutShortPasses, 1);
      assert.equal(result.stats.shutIn, 0);
      assert.equal(result.stats.links, 1);
      assert.ok(result.warnings.some((text) => /points at the edge of a pass are where the tool could not be brought in or taken out/.test(text)), `warnings: ${result.warnings.join(" | ")}`);
    });

    test("with the whole pass shut in, says so rather than cutting any of it", async () => {
      const pass = passFrom(20, 60);
      await assert.rejects(() => cut(backend(), model, [pass]), new RegExp(`No toolpath: of ${pass.length} drive points.*${pass.length} lay where the tool could not be brought in or taken out without hitting the model`));
    });

    test("under no roof, cuts the whole pass and says nothing", async () => {
      const open = floor(false);
      await backend().load(open, null);
      const pass = passFrom(-60);
      const result = await cut(backend(), open, [pass]);
      placed(result, pass);
      assert.equal(result.stats.cutShort, 0);
      assert.equal(result.stats.shutIn, 0);
      assert.ok(!result.warnings.some((text) => /could not be brought in or taken out/.test(text)), `warnings: ${result.warnings.join(" | ")}`);
      await backend().load(model, null);
    });
  });
}
