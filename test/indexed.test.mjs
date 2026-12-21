// The indexed operation: each surface cut from the direction it faces most
// closely, passes that run along the part when turned 90 degrees, and a
// height band the surface is cut between.

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createBackend } from "../engine/core/backend.mjs";
import { generateOperation } from "../engine/core/cam.mjs";
import { defaultMachine } from "../engine/core/machine.mjs";
import { defaultTools, normalizeTool } from "../engine/core/tool.mjs";
import { bounds, vertexNormals } from "../engine/core/mesh.mjs";
import { MOVE } from "../engine/core/path.mjs";
import { close } from "./helpers.mjs";

const HALF = 10;
const HEIGHT = 40;
// A closed block standing on Z, every normal pointing out.
function block() {
  const positions = [];
  const face = (a, b, c, d) => positions.push(...a, ...b, ...c, ...a, ...c, ...d);
  face([-HALF, -HALF, HEIGHT], [HALF, -HALF, HEIGHT], [HALF, HALF, HEIGHT], [-HALF, HALF, HEIGHT]);
  face([-HALF, -HALF, 0], [-HALF, HALF, 0], [HALF, HALF, 0], [HALF, -HALF, 0]);
  face([HALF, -HALF, 0], [HALF, HALF, 0], [HALF, HALF, HEIGHT], [HALF, -HALF, HEIGHT]);
  face([-HALF, HALF, 0], [-HALF, -HALF, 0], [-HALF, -HALF, HEIGHT], [-HALF, HALF, HEIGHT]);
  face([HALF, HALF, 0], [-HALF, HALF, 0], [-HALF, HALF, HEIGHT], [HALF, HALF, HEIGHT]);
  face([-HALF, -HALF, 0], [HALF, -HALF, 0], [HALF, -HALF, HEIGHT], [-HALF, -HALF, HEIGHT]);
  return Float32Array.from(positions);
}

const positions = block();
const normals = vertexNormals(positions);
const modelBounds = bounds(positions);
const machine = defaultMachine();
const tool = normalizeTool(defaultTools().find((item) => item.id === "ball6"));
const setupParams = { origin: "stock-center-bottom", stockX: 2 * HALF, stockY: 2 * HALF, stockZ: HEIGHT };
const R = tool.radius;
// Tool directions leaning 40 degrees off vertical towards +X and -X: the
// tool comes from that side and above.
const TILT = (40 * Math.PI) / 180;
const right = [Math.sin(TILT), 0, Math.cos(TILT)];
const left = [-Math.sin(TILT), 0, Math.cos(TILT)];
const settings = { name: "Index", strategy: "indexed", toolId: "ball6", directions: [right, left], coneAngle: 60, stepover: 2, pointSpacing: 1, feed: 500, plunge: 200, spindle: 10000, linking: "retract" };

// How far a point lies outside the block; 0 when inside it.
const outside = ([x, y, z]) => Math.hypot(Math.max(Math.abs(x) - HALF, 0), Math.max(Math.abs(y) - HALF, 0), Math.max(-z, z - HEIGHT, 0));
const same = (a, b) => a.every((value, at) => Math.abs(value - b[at]) < 1e-6);

const ready = {};
const hasGpu = existsSync(new URL("../bin/cam-gpu-engine.exe", import.meta.url));
const engines = [["cpu", { prefer: "cpu", threads: 2 }], ...(hasGpu ? [["gpu", { prefer: "gpu" }]] : [])];

before(async () => {
  for (const [name, options] of engines) {
    ready[name] = await createBackend(options);
    await ready[name].load(positions, normals);
  }
});

after(async () => {
  for (const [name] of engines) await ready[name].close();
});

for (const [name] of engines) {
  describe(`the ${name.toUpperCase()} engine: the indexed operation`, () => {
    const run = async (extra = {}) => generateOperation({ backend: ready[name], modelBounds, model: { positions, normals }, operation: { ...settings, ...extra }, machine, tool, setupParams });
    // The cut points, in the passes they were cut in: a pass ends where a
    // move that is not a cut comes, or the tool is held differently.
    const passesOf = (result) => {
      const passes = [];
      let pass = null;
      for (const point of result.toolpath.points) {
        const axis = [point.i, point.j, point.k];
        if (point.move !== MOVE.CUT || (pass && !same(pass.axis, axis))) {
          pass = null;
          if (point.move !== MOVE.CUT) continue;
        }
        if (!pass) {
          pass = { axis, points: [] };
          passes.push(pass);
        }
        pass.points.push(point);
      }
      return passes;
    };

    test("the ball rests on the faces it is brought to, never inside the block", async () => {
      const result = await run();
      const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
      assert.ok(cuts.length > 200, `cut points: ${cuts.length}`);
      assert.equal(result.stats.dropped, 0);
      for (const point of cuts) {
        close(Math.hypot(point.i, point.j, point.k), 1, 1e-6, "the tool axis is a unit vector");
        // The ball's centre is a ball's radius from the block, give or take the hair the facets and the resampling ask.
        const centre = [point.x + R * point.i, point.y + R * point.j, point.z + R * point.k];
        assert.ok(outside(centre) >= R - 0.05, `the ball into the block at ${centre.map((v) => v.toFixed(2)).join(", ")}: ${outside(centre).toFixed(3)} out`);
      }
    });

    test("a surface facing several directions is cut once, from the nearest", async () => {
      // The top faces all three directions; only the upright one has it square on.
      const directions = [[0, 0, 1], right, left];
      const once = await run({ directions, stepover: 1.5 });
      const cuts = once.toolpath.points.filter((point) => point.move === MOVE.CUT);
      const leaning = cuts.filter((point) => Math.abs(point.k) < 0.999);
      assert.ok(leaning.length > 100, `points cut leaning: ${leaning.length}`);
      // Leaning, the tool meets a side face, or its top edge; none of those
      // passes has the ball standing over the top, which the upright pass
      // has to itself.
      const overTheTop = (point) => point.z + R * point.k > HEIGHT + 1e-6 && Math.abs(point.x + R * point.i) < HALF - 1e-6 && Math.abs(point.y + R * point.j) < HALF - 1e-6;
      assert.equal(leaning.filter(overTheTop).length, 0, "the top cut leaning");
      const upright = cuts.filter((point) => point.k > 0.999);
      assert.ok(upright.length > 100, `points cut upright: ${upright.length}`);
      // Well inside the top: on it. (Within a radius of an edge the ball rests on the edge instead.)
      upright.filter((point) => Math.abs(point.x) < HALF - R && Math.abs(point.y) < HALF - R).forEach((point) => close(point.z, HEIGHT, 1e-6, "the tip on the top"));

      // Asked to, every direction within the cone cuts the top as well.
      const every = await run({ directions, stepover: 1.5, overlap: "all" });
      const tops = every.toolpath.points.filter((point) => point.move === MOVE.CUT && Math.abs(point.k) < 0.999 && overTheTop(point));
      assert.ok(tops.length > 20, `the top cut from the leaning directions: ${tops.length}`);
      tops.forEach((point) => close(point.z, HEIGHT + R * (1 - Math.cos(TILT)), 0.02, "the tip above the top, the ball resting on it"));
      assert.ok(every.toolpath.points.filter((point) => point.move === MOVE.CUT).length > cuts.length, "more cut once every direction has its go");
    });

    test("the surface is cut only between the heights given", async () => {
      const result = await run({ zMin: 10, zMax: 20 });
      const zs = result.toolpath.points.filter((point) => point.move === MOVE.CUT).map((point) => point.z);
      assert.ok(zs.length > 20, `cut points: ${zs.length}`);
      assert.ok(Math.min(...zs) >= 10 - 1e-6 && Math.max(...zs) <= 20 + 1e-6, `cut between ${Math.min(...zs).toFixed(2)} and ${Math.max(...zs).toFixed(2)}`);
      await assert.rejects(run({ zMin: 30, zMax: 20 }), /From height cannot be above/);
    });

    test("passes turned 90 degrees run along the part, and straight along it turned back", async () => {
      const along = passesOf(await run({ angle: 90, stepover: 3 }));
      // The passes down the side faces, not those lying on the top.
      const onX = along.filter((pass) => Math.abs(pass.axis[0]) > 0.5 && pass.points.length >= 4 && Math.min(...pass.points.map((point) => point.z)) < HEIGHT - R);
      assert.ok(onX.length >= 4, `passes on the X faces: ${onX.length}`);
      for (const pass of onX) {
        const ys = pass.points.map((point) => point.y);
        const zs = pass.points.map((point) => point.z);
        assert.ok(Math.max(...ys) - Math.min(...ys) < 0.05, `a pass along the part stays on one line round it: y ${Math.min(...ys).toFixed(2)} to ${Math.max(...ys).toFixed(2)}`);
        assert.ok(Math.max(...zs) - Math.min(...zs) > 5, `a pass along the part is long: z ${Math.min(...zs).toFixed(2)} to ${Math.max(...zs).toFixed(2)}`);
      }
      const round = passesOf(await run({ angle: 0, stepover: 3 }));
      const level = round.filter((pass) => Math.abs(pass.axis[0]) > 0.5 && pass.points.length >= 4 && Math.min(...pass.points.map((point) => point.z)) < HEIGHT - R);
      assert.ok(level.length >= 4, `passes on the X faces: ${level.length}`);
      for (const pass of level) {
        const zs = pass.points.map((point) => point.z);
        const ys = pass.points.map((point) => point.y);
        assert.ok(Math.max(...zs) - Math.min(...zs) < 0.05, `a pass round the part stays level: z ${Math.min(...zs).toFixed(2)} to ${Math.max(...zs).toFixed(2)}`);
        assert.ok(Math.max(...ys) - Math.min(...ys) > 5, "a pass round the part is long");
      }
    });
  });
}
