// The geometry engines against a shape whose surface is known in closed
// form. The CPU engine always runs; the CUDA engine joins in when it is built.

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createBackend } from "../engine/core/backend.mjs";
import { generateOperation } from "../engine/core/cam.mjs";
import { defaultMachine, normalizeMachine, toMachine } from "../engine/core/machine.mjs";
import { defaultTools, normalizeTool, toolShape, toolIssues } from "../engine/core/tool.mjs";
import { vertexNormals, bounds } from "../engine/core/mesh.mjs";
import { postProgram } from "../engine/core/post.mjs";
import { MOVE } from "../engine/core/path.mjs";
import { Columns } from "../engine/core/columns.mjs";
import { acrossAxes } from "../engine/core/strategies/indexing.mjs";
import { SKIN } from "../engine/core/columns.mjs";
import { stockAlong } from "../engine/core/link.mjs";
import { interpolatePose } from "../engine/core/toolaxis.mjs";
import { dome, domeHeight, close, closeVector } from "./helpers.mjs";

const R = 20;
const positions = dome();
const normals = vertexNormals(positions);
const modelBounds = bounds(positions);
const machine = defaultMachine();
const tools = defaultTools();
const pick = (id) => normalizeTool(tools.find((tool) => tool.id === id));
const ball = pick("ball6");
const flat = pick("flat10");
const rad = (degrees) => (degrees * Math.PI) / 180;

const hasGpu = existsSync(new URL("../bin/cam-gpu-engine.exe", import.meta.url));
const engines = [["cpu", { prefer: "cpu", threads: 2 }], ...(hasGpu ? [["gpu", { prefer: "gpu" }]] : [])];
const ready = {};

// A ball of radius r held along `axis` resting on the dome above (x, y):
// its centre is r up the axis from the tip and R + r from the dome's centre.
function ballRest(x, y, r, axis = [0, 0, 1]) {
  const base = [-r * axis[0], -r * axis[1], -r * axis[2]];
  const wx = (x - base[0]) / (R + r);
  const wy = (y - base[1]) / (R + r);
  const wz = Math.sqrt(Math.max(0, 1 - wx * wx - wy * wy));
  return [x, y, base[2] + (R + r) * wz];
}

// A flat cutter of radius r resting on the dome: its face touches the
// highest point within r of (x, y).
const flatRest = (x, y, r) => domeHeight(Math.max(0, Math.hypot(x, y) - r));

// The same ball held along a tilted axis, brought in along that axis from
// a drive point: how far up the axis the tip travels before it rests.
function ballTravel(from, axis, r) {
  const b = from[0] * axis[0] + from[1] * axis[1] + from[2] * axis[2];
  const c = from[0] ** 2 + from[1] ** 2 + from[2] ** 2 - (R + r) ** 2;
  return -b + Math.sqrt(b * b - c) - r;
}

// The chord error of the faceted dome, as a bound for every comparison.
const slack = 0.15;

before(async () => {
  for (const [name, options] of engines) {
    ready[name] = await createBackend(options);
    await ready[name].load(positions, normals);
  }
});

after(async () => {
  for (const backend of Object.values(ready)) await backend.close();
});

const drives = (points, axis = [0, 0, 1]) => Float32Array.from(points.flatMap(([x, y, z]) => [x, y, z, ...axis]));
const poses = (points) => Float32Array.from(points.flatMap(([x, y, z, i = 0, j = 0, k = 1]) => [x, y, z, i, j, k]));

for (const [name, options] of engines) {
  describe(`the ${name.toUpperCase()} engine`, () => {
    let backend;
    before(() => {
      backend = ready[name];
    });

    test("the model's bounds in work coordinates", () => {
      backend.setOrigin([0, 0, 0]);
      closeVector(backend.bounds.min, [-R, -R, 0], 1e-3);
      closeVector(backend.bounds.max, [R, R, R], 1e-3);
      // A work zero off the corner shifts everything.
      backend.setOrigin([-R, -R, 0]);
      closeVector(backend.bounds.min, [0, 0, 0], 1e-3);
      closeVector(backend.bounds.max, [2 * R, 2 * R, R], 1e-3);
      backend.setOrigin([0, 0, 0]);
    });

    test("surface heights and normals", async () => {
      const field = await backend.heightField({ x0: -10, y0: -10, zTop: 50, dx: 5, dy: 5, nx: 5, ny: 5 });
      assert.equal(field.z.length, 25);
      for (let j = 0; j < 5; j += 1) {
        for (let i = 0; i < 5; i += 1) {
          const x = -10 + 5 * i;
          const y = -10 + 5 * j;
          close(field.z[j * 5 + i], domeHeight(Math.hypot(x, y)), slack, `height at ${x}, ${y}`);
          const n = [field.n[(j * 5 + i) * 3], field.n[(j * 5 + i) * 3 + 1], field.n[(j * 5 + i) * 3 + 2]];
          close(Math.hypot(...n), 1, 1e-3, "unit normal");
          close(n[2], domeHeight(Math.hypot(x, y)) / R, 0.03, "normal follows the sphere");
        }
      }
      // Off the model there is no surface.
      const off = await backend.heightField({ x0: 30, y0: 0, zTop: 50, dx: 1, dy: 1, nx: 1, ny: 1 });
      assert.ok(Number.isNaN(off.z[0]));
    });

    test("a ball tool rests on the surface", async () => {
      const points = [[0, 0, 0], [5, 0, 0], [10, 0, 0], [9, 9, 0], [15, 4, 0]];
      const result = await backend.drop(toolShape(ball), drives(points));
      points.forEach(([x, y], index) => {
        close(result.z[index], ballRest(x, y, ball.radius)[2], slack, `ball at ${x}, ${y}`);
        close(Math.hypot(result.n[index * 3], result.n[index * 3 + 1], result.n[index * 3 + 2]), 1, 1e-3);
      });
      // Nothing under it: no rest.
      const off = await backend.drop(toolShape(ball), drives([[30, 0, 0]]));
      assert.ok(Number.isNaN(off.z[0]));
    });

    test("a flat tool rests on the highest point under its face", async () => {
      const points = [[3, 0, 0], [12, 0, 0], [17, 17, 0]];
      const result = await backend.drop(toolShape(flat), drives(points));
      points.forEach(([x, y], index) => close(result.z[index], flatRest(x, y, flat.radius), slack, `flat at ${x}, ${y}`));
    });

    test("a tilted ball tool", async () => {
      const axis = [Math.sin(rad(20)), 0, Math.cos(rad(20))];
      const points = [[8, 0, 0], [0, 6, 0], [-5, 4, 2]];
      const result = await backend.drop(toolShape(ball), drives(points, axis));
      // What comes back is the travel along the axis from the drive point.
      points.forEach((point, index) => close(result.z[index], ballTravel(point, axis, ball.radius), slack, `tilted ball from ${point}`));
    });

    test("stock to leave keeps the tool off the surface", async () => {
      const { grownTool } = await import("../engine/core/tool.mjs");
      const grown = normalizeTool(grownTool(ball, 0.3));
      const result = await backend.drop(toolShape(grown), drives([[10, 0, 0]]));
      // The grown ball rests a little higher, and the real tip is then the
      // allowance further up its axis from the grown tip.
      close(result.z[0], ballRest(10, 0, ball.radius + 0.3)[2], slack);
      const plain = ballRest(10, 0, ball.radius)[2];
      assert.ok(result.z[0] > plain, `grown tip ${result.z[0]} above ${plain}`);
      assert.ok(result.z[0] + 0.3 - plain > 0.3, "the real tip keeps the allowance off the surface");
    });

    test("how far a tool must come out to be clear", async () => {
      const rest = ballRest(10, 0, ball.radius);
      const shape = toolShape(ball);
      const touching = await backend.clear(shape, poses([[rest[0], rest[1], rest[2]]]));
      assert.ok(touching.lift[0] <= slack, `resting: lift ${touching.lift[0]}`);
      assert.equal(touching.ok[0], 1);
      const pushed = await backend.clear(shape, poses([[rest[0], rest[1], rest[2] - 1]]));
      close(pushed.lift[0], 1, slack, "a millimetre in needs a millimetre out");
      assert.equal(pushed.ok[0], 1);
      // The shank across the dome: the tool lying on its side at mid height
      // must come a long way out, or never clear.
      const side = [1, 0, 0];
      const lying = await backend.clear(shape, poses([[0, 0, 5, ...side]]));
      assert.ok(lying.lift[0] > 5 || lying.ok[0] === 0);
      // Clear of the model altogether.
      const away = await backend.clear(shape, poses([[40, 0, 5]]));
      assert.equal(away.ok[0], 1);
      close(away.lift[0], 0, 1e-6);
    });

    test("the stock map follows the cutter", async () => {
      await backend.stockInit({ min: [-25, -25, 0], max: [25, 25, 24], shape: "box", center: [0, 0], diameter: null }, { cell: 0.5 });
      close(backend.stockHeightAt(0, 0), 24, 1e-6);
      close(backend.stockHeightAt(12, 12), 24, 1e-6);
      assert.equal(backend.stockHeightAt(40, 0), Infinity, "outside the stock");
      // One pass of the flat cutter along Y at X 0, down to Z 15.
      const pass = [];
      for (let y = -21; y <= 21; y += 0.5) pass.push([0, y, 15]);
      await backend.stockCarve(toolShape(flat), poses(pass));
      close(backend.stockHeightAt(0, 0), 15, 0.2);
      close(backend.stockHeightAt(2.5, 7), 15, 0.2);
      // The cutter is 10 across: beyond its radius nothing is touched.
      close(backend.stockHeightAt(-5.6, 0), 24, 1e-6, "beyond the cutter");
      close(backend.stockHeightAt(4.4, 3), 15, 0.2, "inside its radius");
      close(backend.stockHeightAt(12, 12), 24, 1e-6);
      // It only ever comes down.
      await backend.stockCarve(toolShape(flat), poses([[0, 0, 30]]));
      close(backend.stockHeightAt(0, 0), 15, 0.2);
      // Saved and restored.
      const saved = await backend.stockGet();
      await backend.stockInit({ min: [-25, -25, 0], max: [25, 25, 24], shape: "box", center: [0, 0], diameter: null }, { cell: 0.5 });
      close(backend.stockHeightAt(0, 0), 24, 1e-6);
      await backend.stockSet(saved);
      close(backend.stockHeightAt(0, 0), 15, 0.2);
      assert.equal(saved.length, 101 * 101);
    });

    test("a round stock map is empty outside the circle", async () => {
      await backend.stockInit({ min: [-15, -15, 0], max: [15, 15, 30], shape: "cylinder", center: [0, 0], diameter: 30 }, { cell: 0.5 });
      close(backend.stockHeightAt(0, 0), 30, 1e-6);
      assert.equal(backend.stockHeightAt(14.5, 0), 30, "just inside");
      assert.ok(!Number.isFinite(backend.stockHeightAt(14.5, 14.5)), "outside the round stock");
    });

    test("operations cut the surface without gouging it", async () => {
      const run = async (operation, setupParams = { origin: "stock-min" }) => generateOperation({ backend, modelBounds, operation, machine, tool: tools.find((item) => item.id === operation.toolId), setupParams });
      // 3-axis parallel: every cut point rests on or above the surface.
      const plain = await run({ name: "Plain", strategy: "parallel", toolId: "ball6", stepover: 1, pointSpacing: 0.5, feed: 600, plunge: 200, spindle: 10000, axis: { mode: "vertical" }, linking: "retract" });
      // The work zero is the model's bottom corner, in placed-model coordinates.
      const origin = plain.setup.origin;
      closeVector(origin, [-R, -R, 0], 1e-9);
      const cuts = plain.toolpath.points.filter((point) => point.move === MOVE.CUT);
      assert.ok(cuts.length > 300, `cut points: ${cuts.length}`);
      let resting = 0;
      for (const point of cuts) {
        const x = point.x + origin[0];
        const y = point.y + origin[1];
        const rho = Math.hypot(x, y);
        assert.ok(point.z >= -slack, `below the foot at ${x}, ${y}: ${point.z}`);
        if (rho < R - 0.5) {
          const expected = ballRest(x, y, ball.radius)[2];
          assert.ok(point.z >= expected - slack, `gouge at ${x.toFixed(2)}, ${y.toFixed(2)}: ${point.z.toFixed(3)} < ${expected.toFixed(3)}`);
          if (point.z <= expected + slack) resting += 1;
        }
        closeVector([point.i, point.j, point.k], [0, 0, 1], 1e-9, "vertical tool");
      }
      assert.ok(resting / cuts.length > 0.6, `resting on the surface: ${resting} of ${cuts.length}`);
      assert.ok(plain.stats.cutLength > 500);
      assert.ok(plain.stockAfter.length > 0, "the stock map after the operation");
      // The stock is no higher than where the tool went.
      assert.ok(backend.stockHeightAt(0, 0) < domeHeight(0) + 0.5);

      // 5-axis: the tool leans with the surface inside the machine's reach.
      const five = await run({ name: "Five", strategy: "parallel", toolId: "ball6", stepover: 1, pointSpacing: 0.5, feed: 600, plunge: 200, spindle: 10000, axis: { mode: "normal" }, linking: "retract", maxAngleStep: 5 });
      const turned = five.toolpath.points.filter((point) => point.move === MOVE.CUT);
      assert.ok(turned.length > 300);
      for (const point of turned) {
        const tilt = Math.acos(Math.min(1, Math.max(-1, point.k))) * (180 / Math.PI);
        assert.ok(tilt <= 90 + 1e-6, `tilt ${tilt}`);
        assert.ok(point.angles.B >= -90 - 1e-6 && point.angles.B <= 90 + 1e-6, `B ${point.angles.B}`);
        assert.ok(point.z >= -slack);
      }
      assert.ok(five.stats.angles.B.max > 60, `the steepest lean: ${five.stats.angles.B.max}`);

      // Roughing from a block: flat passes that stay above the dome, from
      // above; then what they leave at the dome's foot is cut with the tool
      // tilted, in layers square to it.
      const rough = await run({ name: "Rough", strategy: "roughing", toolId: "flat10", stepdown: 2, stepover: 5, pointSpacing: 1, feed: 800, plunge: 300, spindle: 8000 }, { origin: "stock-min", stockX: 44, stockY: 44, stockZ: 24 });
      const level = rough.toolpath.points.filter((point) => point.move === MOVE.CUT);
      assert.ok(level.length > 200);
      const block = rough.setup.origin;
      let tilted = 0;
      for (const point of level) {
        const x = point.x + block[0];
        const y = point.y + block[1];
        if (point.k < 1 - 1e-9) {
          // The dome is the upper half of a ball on its equatorial disc. The
          // tilted cutter, sampled over its side and its end, stays outside
          // that ball or below the disc (the tool keeps the stock to leave
          // off the model, so a hair is given for the mesh's facets).
          tilted += 1;
          const [u, v] = acrossAxes([point.i, point.j, point.k]);
          for (let t = 0; t <= flat.flute; t += 1) {
            for (let a = 0; a < 24; a += 1) {
              const turn = (a * Math.PI) / 12;
              const px = x + (point.i * t + (u[0] * Math.cos(turn) + v[0] * Math.sin(turn)) * flat.radius) / 1;
              const py = y + point.j * t + (u[1] * Math.cos(turn) + v[1] * Math.sin(turn)) * flat.radius;
              const pz = point.z + point.k * t + (u[2] * Math.cos(turn) + v[2] * Math.sin(turn)) * flat.radius;
              assert.ok(pz <= 0.3 || Math.hypot(px, py, pz) >= R - 0.3, `indexed roughing into the model near ${x.toFixed(1)}, ${y.toFixed(1)}: the cutter at (${px.toFixed(2)}, ${py.toFixed(2)}, ${pz.toFixed(2)})`);
            }
          }
          assert.ok(point.angles.B >= -90 - 1e-6 && point.angles.B <= 90 + 1e-6, `B ${point.angles.B}`);
          continue;
        }
        if (Math.hypot(x, y) < R + flat.radius) assert.ok(point.z >= flatRest(x, y, flat.radius) - slack, `roughing into the model at ${x.toFixed(1)}, ${y.toFixed(1)}: ${point.z.toFixed(2)} < ${flatRest(x, y, flat.radius).toFixed(2)}`);
      }
      // The layers from above cannot clear beside the dome's foot: a position
      // was found that takes stock off there, and was cut.
      assert.ok(tilted > 100, `cut points with the tool tilted: ${tilted}`);
      assert.ok(rough.info["Index positions"] >= 1, JSON.stringify(rough.info));
      assert.ok(rough.stats.inHolder === 0 && rough.stats.buriedPoints === 0 && rough.stats.brokenMoves === 0, JSON.stringify({ inHolder: rough.stats.inHolder, buried: rough.stats.buriedPoints, broken: rough.stats.brokenMoves }));

      // Posted: TCP with the rotaries named.
      const program = postProgram({ operations: [{ toolpath: five.toolpath, tool: ball, operation: five.operation, result: five }], machine: normalizeMachine(machine), setup: five.setup, project: { name: "Dome" } });
      assert.ok(program.text.includes("G43.4 H1"));
      assert.ok(/^G1 X-?\d+\.\d{3} Y-?\d+\.\d{3} Z-?\d+\.\d{3} B-?\d+\.\d{3} C-?\d+\.\d{3} F/m.test(program.text));
      assert.deepEqual(program.warnings.filter((text) => /travel/.test(text)), []);
    });

    test("the machine stands as the set-up places it: the pivot below the jaw tips, as far down as the zero is above them", async () => {
      // A 5-axis pass over the dome with the work zero 5 mm above the jaw tips.
      const result = await generateOperation({ backend, modelBounds, operation: { name: "Placed", strategy: "parallel", toolId: "ball6", stepover: 2, pointSpacing: 1, feed: 600, plunge: 200, spindle: 10000, axis: { mode: "normal" }, linking: "retract", maxAngleStep: 5 }, machine, tool: ball, setupParams: { origin: "stock-min", aboveJaws: 5 } });
      close(result.setup.aboveJaws, 5);
      assert.ok(result.stats.angles.B.max > 30, `the steepest lean: ${result.stats.angles.B.max}`);
      // Where the tool went in machine coordinates is worked out about the
      // pivot as placed, 5 mm below the machine's own.
      const placed = normalizeMachine(machine, result.setup);
      closeVector(placed.pivot, [0, 0, -56.35]);
      const own = normalizeMachine(machine);
      const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      let moved = 0;
      for (const point of result.toolpath.points) {
        const m = toMachine(placed, [point.x, point.y, point.z], point.angles);
        if (Math.abs(m[2] - toMachine(own, [point.x, point.y, point.z], point.angles)[2]) > 1e-6) moved += 1;
        for (let axis = 0; axis < 3; axis += 1) {
          box.min[axis] = Math.min(box.min[axis], m[axis]);
          box.max[axis] = Math.max(box.max[axis], m[axis]);
        }
      }
      assert.ok(moved > 100, `points the 5 mm moves: ${moved}`);
      closeVector(result.stats.machine.min, box.min, 1e-6);
      closeVector(result.stats.machine.max, box.max, 1e-6);
    });

    test("the simultaneous 5-axis operation finishes the whole surface with the tool along it", async () => {
      const block = { origin: "stock-min", stockX: 44, stockY: 44, stockZ: 24 };
      const run = async (operation, after = null) => generateOperation({ backend, modelBounds, model: { positions, normals }, operation, machine, tool: tools.find((item) => item.id === operation.toolId), setupParams: block, previousStock: after ? after.stockAfter : null, previousSolid: after ? after.solidAfter : null });
      // As it would be run: after roughing has left the dome's shape in the block.
      const rough = await run({ name: "Rough", strategy: "roughing", toolId: "flat10", stepdown: 2, stepover: 5, pointSpacing: 1, feed: 800, plunge: 300, spindle: 8000 });
      const result = await run({ name: "Simultaneous", strategy: "simultaneous", toolId: "ball6", stepover: 1, pointSpacing: 0.5, feed: 600, plunge: 200, spindle: 10000 }, rough);
      const origin = result.setup.origin;
      const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
      assert.ok(cuts.length > 1000, `cut points: ${cuts.length}`);
      let resting = 0;
      let leaned = 0;
      for (const point of cuts) {
        // A ballnose held along the surface normal touches at its tip, so its
        // centre is a tool radius out from the dome's centre.
        const centre = [point.x + origin[0] + ball.radius * point.i, point.y + origin[1] + ball.radius * point.j, point.z + origin[2] + ball.radius * point.k];
        const out = Math.hypot(centre[0], centre[1], centre[2]);
        assert.ok(out >= R + ball.radius - slack, `into the surface at ${point.x.toFixed(2)}, ${point.y.toFixed(2)}, ${point.z.toFixed(2)}: ${out.toFixed(3)}`);
        if (out <= R + ball.radius + slack) resting += 1;
        const tilt = Math.acos(Math.min(1, Math.max(-1, point.k))) * (180 / Math.PI);
        assert.ok(tilt <= 90 + 1e-6, `tilt ${tilt}`);
        assert.ok(point.angles.B >= -90 - 1e-6 && point.angles.B <= 90 + 1e-6, `B ${point.angles.B}`);
        if (tilt > 45) leaned += 1;
      }
      assert.ok(resting / cuts.length > 0.9, `on the surface: ${resting} of ${cuts.length}`);
      assert.ok(leaned > cuts.length * 0.1, `cut with the tool leaned past 45°: ${leaned} of ${cuts.length}`);
      // Neighbouring contours are joined by a lift and slide rather than a retract to the clearance plane.
      assert.ok(result.stats.ways.slide > 0, `links: ${JSON.stringify(result.stats.ways)}`);
      assert.ok(result.info.Passes > 10);
      // The dome's foot faces down, out of the machine's reach, and it is said so.
      assert.deepEqual(result.warnings, ["48 faces, 33 % of the surface, face down, further than B/C can lean under them even with the tool tilted 30° from the surface. They are undercuts in this set-up: left as the operations before cut them, and finished only with the part held another way."]);
      // Each contour turns the other way from the last, so C swings to and fro instead of winding up a turn per contour.
      assert.ok(result.stats.angles.C.max - result.stats.angles.C.min < 2 * 360, `C from ${result.stats.angles.C.min} to ${result.stats.angles.C.max}`);

      // A pass lying under more stock than the tool may plough through is left out and said so.
      assert.equal(result.stats.buriedPoints, 0, "nothing is buried deeper than a 6 mm ball's two diameters");
      // From the height map alone (no cells kept) the stock is read the same way.
      const mapped = await generateOperation({ backend, modelBounds, model: { positions, normals }, operation: { name: "Mapped", strategy: "simultaneous", toolId: "ball6", stepover: 1, pointSpacing: 0.5, feed: 600, plunge: 200, spindle: 10000 }, machine, tool: tools.find((item) => item.id === "ball6"), setupParams: block, previousStock: rough.stockAfter });
      assert.equal(mapped.stats.buriedPoints, 0, `buried from the map alone: ${mapped.stats.buriedPoints}`);
      const shallow = await run({ name: "Shallow", strategy: "simultaneous", toolId: "ball6", stepover: 1, pointSpacing: 0.5, feed: 600, plunge: 200, spindle: 10000, maxStock: 0.5 }, rough);
      assert.ok(shallow.stats.cutPoints > 100, `cut points: ${shallow.stats.cutPoints}`);
      assert.ok(shallow.stats.buriedPoints > 0, "the cusps roughing leaves on the slopes are more than half a millimetre");
      assert.ok(shallow.warnings.some((text) => /Most stock to enter/.test(text)), shallow.warnings.join(" | "));
    });

    test("no move off a cut runs through stock left: a rapid never, by the tool's whole volume; any other only along the tool axis, straight up, or a slide", async () => {
      const block = { origin: "stock-min", stockX: 44, stockY: 44, stockZ: 24 };
      const run = (operation) => generateOperation({ backend, modelBounds, model: { positions, normals }, operation, machine, tool: tools.find((item) => item.id === operation.toolId), setupParams: block });
      // A 5-axis pass cutting a dome out of the whole block in depth, its tool
      // leaned every way, so that it works under stock of its own leaving.
      const five = await run({ name: "Five-axis roughing", strategy: "simultaneous", toolId: "ball6", stepover: 1.5, pointSpacing: 1, stepdown: 2, stockLeave: 0.4, feed: 800, plunge: 300, spindle: 8000, linking: "link" });
      assert.ok(five.stats.cutPoints > 1000, `cut points: ${five.stats.cutPoints}`);
      assert.equal(five.stats.ways.through, 0, `links with no way clear of stock: ${five.stats.ways.through} of ${five.stats.links}`);
      // The pass again, from the whole block, asking at every pose of every
      // move off a cut what stands in front of the tool.
      await backend.stockInit(five.setup.stock);
      await backend.solidInit(five.setup.stock);
      const shape = toolShape(ball);
      const columns = new Columns({ ...backend.solid, top: five.setup.stock.max[2] });
      const points = five.toolpath.points;
      const pose = (p) => [p.x, p.y, p.z, p.i, p.j, p.k];
      let cut = null;
      let cutEnd = -1;
      let sampled = [];
      const carve = async () => {
        if (!cut) return;
        await backend.stockCarve(shape, Float32Array.from(cut.flatMap(pose)));
        cut = null;
      };
      const ask = async () => {
        if (!sampled.length) return;
        const depths = await backend.solidRay(Float32Array.from(sampled.flatMap((s) => s.pose)));
        sampled.forEach((s, at) => {
          if (depths[at] <= 1) return;
          const where = s.pose.slice(0, 3).map((v) => v.toFixed(2)).join(", ");
          assert.notEqual(s.move, MOVE.RAPID, `a rapid with ${depths[at].toFixed(1)} mm of stock in front of the tool at ${where}`);
          const slide = Math.abs(s.along) <= 0.99 && Math.abs(s.up) <= 0.99;
          if (slide) assert.ok(depths[at] <= 2 * ball.diameter + 1, `a link with ${depths[at].toFixed(1)} mm of stock in front of the tool at ${where}, neither along the tool axis nor straight up`);
        });
        sampled = [];
      };
      for (let at = 1; at < points.length; at += 1) {
        const a = points[at - 1];
        const b = points[at];
        if (b.move === MOVE.CUT) {
          if (cut && cutEnd === at - 1) cut.push(b);
          else {
            await carve();
            cut = [a, b];
          }
          cutEnd = at;
          continue;
        }
        // Whether the move leaves a cut: it starts where a cut ended.
        const out = cutEnd === at - 1;
        await carve();
        const length = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
        // The whole tool along a rapid, every quarter millimetre and by its
        // own volume, shank and holder counted: no stock may lie in it. A
        // rapid leaving a cut may go on touching what the tool reaches at the
        // cut (the walls of its own cut), within the skin of the cutting end.
        if (b.move === MOVE.RAPID) {
          const steps = Math.max(1, Math.ceil(length / 0.25));
          const path = [];
          for (let k = 1; k <= steps; k += 1) path.push(interpolatePose(a, b, k / steps));
          let clear;
          if (out) {
            // Along the tool's axis or straight up: the tool swept whole, as the engine asks.
            const run = (b.x - a.x) * a.i + (b.y - a.y) * a.j + (b.z - a.z) * a.k;
            const whole = Math.abs(Math.abs(run) - length) < 1e-6 || Math.abs(Math.abs(b.z - a.z) - length) < 1e-6;
            const built = whole
              ? columns.leaving(shape, a, null, Math.abs(Math.abs(run) - length) < 1e-6 ? { axial: [Math.min(0, run), Math.max(0, run)] } : { rise: b.z - a.z })
              : columns.leaving(shape, a, [a, ...path], { pad: 0 });
            const heights = await backend.solidRange(columns.take().subarray(built.from * 4));
            clear = columns.leavingClear(heights, built, backend.solid.h);
          } else {
            clear = (await stockAlong(backend, columns, shape, path.map((p) => [p]), { pad: 0 })).every((top) => top === -Infinity);
          }
          assert.ok(clear, `a rapid with stock in the tool from X${a.x.toFixed(2)} Y${a.y.toFixed(2)} Z${a.z.toFixed(2)} to X${b.x.toFixed(2)} Y${b.y.toFixed(2)} Z${b.z.toFixed(2)} (skin ${SKIN})`);
        }
        const count = Math.max(1, Math.ceil(length / 0.5));
        const along = ((b.x - a.x) * a.i + (b.y - a.y) * a.j + (b.z - a.z) * a.k) / (length || 1);
        const up = (b.z - a.z) / (length || 1);
        for (let k = 1; k <= count; k += 1) {
          const t = k / count;
          sampled.push({ pose: [a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, a.i, a.j, a.k], move: b.move, along, up });
        }
        if (sampled.length >= 20000) await ask();
      }
      await carve();
      await ask();
    });

    test("a ramp beside a tall feature is cut short where the tool may stand, and no move off a cut passes through the model", async () => {
      // A plate with a thin pillar standing on it.
      const box = (min, max) => {
        const middle = min.map((value, axis) => (value + max[axis]) / 2);
        const corners = [min, [max[0], min[1], min[2]], [max[0], max[1], min[2]], [min[0], max[1], min[2]], [min[0], min[1], max[2]], [max[0], min[1], max[2]], max, [min[0], max[1], max[2]]];
        const out = [];
        for (const [a, b, c, d] of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]]) {
          for (const [p, q, r] of [[a, b, c], [a, c, d]]) {
            const u = corners[q].map((value, axis) => value - corners[p][axis]);
            const v = corners[r].map((value, axis) => value - corners[p][axis]);
            const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            const outward = normal.reduce((sum, value, axis) => sum + value * (corners[p][axis] - middle[axis]), 0);
            for (const corner of outward >= 0 ? [p, q, r] : [p, r, q]) out.push(...corners[corner]);
          }
        }
        return out;
      };
      const shape = new Float32Array([...box([-20, -20, 0], [20, 20, 2]), ...box([-1, -1, 2], [1, 1, 22])]);
      const own = await createBackend(options);
      try {
        await own.load(shape, vertexNormals(shape));
        const result = await generateOperation({
          backend: own,
          modelBounds: bounds(shape),
          operation: { name: "Rough", strategy: "roughing", toolId: "flat10", stepdown: 2, stepover: 6, pointSpacing: 1, feed: 800, plunge: 300, spindle: 8000 },
          machine,
          tool: flat,
          setupParams: { origin: "stock-min", stockX: 44, stockY: 44, stockZ: 22 },
        });
        // The ramp in front of a pass beside the pillar starts only where
        // the tool may stand at its height, so none has to be broken; and no
        // cut point, ramp or layer, puts the tool into the model.
        const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
        const stood = await own.free(toolShape(flat), Float32Array.from(cuts.flatMap((point) => [point.x, point.y, point.z, point.i, point.j, point.k])));
        assert.equal(Array.from(stood).filter((value) => value !== 1).length, 0, "cut points with the tool in the model");
        assert.equal(result.stats.brokenMoves, 0, `moves broken: ${result.stats.brokenMoves}`);
        assert.equal(result.stats.lifted, 0, `points lifted off their layer: ${result.stats.lifted}`);
        // Every move that leaves or reaches a cut, sampled every half millimetre.
        const rows = [];
        const points = result.toolpath.points;
        for (let at = 1; at < points.length; at += 1) {
          const a = points[at - 1];
          const b = points[at];
          if (a.move === MOVE.CUT && b.move === MOVE.CUT) continue;
          const length = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
          const count = Math.max(1, Math.ceil(length / 0.5));
          for (let k = 0; k <= count; k += 1) {
            if ((k === 0 && a.move === MOVE.CUT) || (k === count && b.move === MOVE.CUT)) continue;
            const t = k / count;
            rows.push(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, a.i + (b.i - a.i) * t, a.j + (b.j - a.j) * t, a.k + (b.k - a.k) * t);
          }
        }
        const clearance = await own.clear(toolShape(flat), new Float32Array(rows));
        const blocked = Array.from(clearance.ok).filter((ok, at) => !ok || clearance.lift[at] > 0.01).length;
        assert.equal(blocked, 0, `${blocked} poses on moves off cuts are in the model`);
      } finally {
        await own.close();
      }
    });

    test("roughing from the sides takes off what the layers from above leave under a roof", async () => {
      // A plate on a post, in a block: round the post and under the plate,
      // nothing can come off from above.
      const box = (min, max) => {
        const middle = min.map((value, axis) => (value + max[axis]) / 2);
        const corners = [min, [max[0], min[1], min[2]], [max[0], max[1], min[2]], [min[0], max[1], min[2]], [min[0], min[1], max[2]], [max[0], min[1], max[2]], max, [min[0], max[1], max[2]]];
        const out = [];
        for (const [a, b, c, d] of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]]) {
          for (const [p, q, r] of [[a, b, c], [a, c, d]]) {
            const u = corners[q].map((value, axis) => value - corners[p][axis]);
            const v = corners[r].map((value, axis) => value - corners[p][axis]);
            const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            const outward = normal.reduce((sum, value, axis) => sum + value * (corners[p][axis] - middle[axis]), 0);
            for (const corner of outward >= 0 ? [p, q, r] : [p, r, q]) out.push(...corners[corner]);
          }
        }
        return out;
      };
      // In work coordinates, the stock 40 × 40 × 26 from the origin.
      const shape = new Float32Array([...box([8, 8, 16], [32, 32, 20]), ...box([16, 16, 0], [24, 24, 16])]);
      const own = await createBackend(options);
      try {
        await own.load(shape, vertexNormals(shape));
        const result = await generateOperation({
          backend: own,
          modelBounds: bounds(shape),
          operation: { name: "Sides", strategy: "sideways", toolId: "flat10", sides: "all", stepdown: 2, stepover: 6, pointSpacing: 1, stockLeave: 0.3, feed: 800, plunge: 300, spindle: 8000 },
          machine,
          tool: flat,
          setupParams: { origin: "stock-min", stockX: 40, stockY: 40, stockZ: 26 },
        });
        assert.ok(result.stats.cutPoints > 200, `cut points: ${result.stats.cutPoints}`);
        assert.equal(result.stats.ways.through, 0, `links with no way clear of stock: ${result.stats.ways.through}`);
        // Every cut is made with the tool lying along a face's normal.
        for (const point of result.toolpath.points) if (point.move === MOVE.CUT) assert.ok(Math.abs(point.k) < 1e-6, `the tool is not flat: k = ${point.k}`);
        const { nx, ny, h, x0, y0, z0 } = own.solid;
        const cells = result.solidAfter;
        const stands = (x, y, z) => cells[Math.floor((z - z0) / h) * nx * ny + Math.floor((y - y0) / h) * nx + Math.floor((x - x0) / h)] === 1;
        // Under the plate, beside the post's way in: gone.
        assert.ok(!stands(36.25, 9.25, 5.25), "stock left under the plate by the +X face");
        assert.ok(!stands(14.25, 9.25, 5.25), "stock left under the plate by the -X face");
        assert.ok(!stands(9.25, 36.25, 5.25), "stock left under the plate by the +Y face");
        // The post and the plate themselves, and the gap under the plate too
        // low for the tool: left.
        assert.ok(stands(20.25, 20.25, 5.25), "the post cut into");
        assert.ok(stands(20.25, 20.25, 18.25), "the plate cut into");
        assert.ok(stands(12.25, 12.25, 14.25), "stock taken from where the tool cannot go");
      } finally {
        await own.close();
      }
    });

    test("roughing indexes the part by itself where the layers from above cannot reach", async () => {
      // The plate on a post again: from above, nothing comes off under the
      // plate, and the tool is too wide for the ring of stock round it.
      const box = (min, max) => {
        const middle = min.map((value, axis) => (value + max[axis]) / 2);
        const corners = [min, [max[0], min[1], min[2]], [max[0], max[1], min[2]], [min[0], max[1], min[2]], [min[0], min[1], max[2]], [max[0], min[1], max[2]], max, [min[0], max[1], max[2]]];
        const out = [];
        for (const [a, b, c, d] of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]]) {
          for (const [p, q, r] of [[a, b, c], [a, c, d]]) {
            const u = corners[q].map((value, axis) => value - corners[p][axis]);
            const v = corners[r].map((value, axis) => value - corners[p][axis]);
            const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            const outward = normal.reduce((sum, value, axis) => sum + value * (corners[p][axis] - middle[axis]), 0);
            for (const corner of outward >= 0 ? [p, q, r] : [p, r, q]) out.push(...corners[corner]);
          }
        }
        return out;
      };
      // In work coordinates, the stock 40 × 40 × 26 from the origin.
      const shape = new Float32Array([...box([8, 8, 16], [32, 32, 20]), ...box([16, 16, 0], [24, 24, 16])]);
      const settings = { name: "Rough", strategy: "roughing", toolId: "flat10", stepdown: 2, stepover: 6, pointSpacing: 1, stockLeave: 0.3, feed: 800, plunge: 300, spindle: 8000 };
      const setupParams = { origin: "stock-min", stockX: 40, stockY: 40, stockZ: 26 };
      const own = await createBackend(options);
      try {
        await own.load(shape, vertexNormals(shape));
        // From above only: the same part, for comparison.
        const plain = await generateOperation({ backend: own, modelBounds: bounds(shape), operation: { ...settings, indexing: "none" }, machine, tool: flat, setupParams });
        assert.ok(plain.toolpath.points.every((point) => point.k === 1), "from above only, the tool stands upright throughout");
        const { nx, ny, h, x0, y0, z0 } = own.solid;
        const stands = (cells, x, y, z) => cells[Math.floor((z - z0) / h) * nx * ny + Math.floor((y - y0) / h) * nx + Math.floor((x - x0) / h)] === 1;
        assert.ok(stands(plain.solidAfter, 14.25, 9.25, 5.25), "from above alone leaves the stock under the plate by the -X face");

        const result = await generateOperation({ backend: own, modelBounds: bounds(shape), operation: settings, machine, tool: flat, setupParams });
        const info = result.info;
        // The stock under the plate comes off from the four flat faces, the
        // face with most to come off first, then from positions that take
        // off less; each for real took off at least half the least worth
        // a turn (what 10 mm of a full-width pass, one layer deep, takes off).
        assert.ok(info["Index positions"] >= 4, `index positions: ${JSON.stringify(info)}`);
        assert.ok(info["Index positions"] <= 6, "no more than the most allowed");
        for (const [key, value] of Object.entries(info)) {
          if (!/^Position \d+$/.test(key)) continue;
          const taken = Number(/: ([\d.]+) cm³$/.exec(value)[1]);
          assert.ok(taken >= 0.1, `${key} was not worth a turn: ${value}`);
          // Each position is named by the angles the table is turned to, as they are posted.
          assert.match(value, /^B [+-]?\d+\.\d°, C [+-]?\d+\.\d°; the tool (flat|\d+° from vertical) over the part's ([+-][XY] side|side between [+-][XY] and [+-][XY]): /, value);
        }
        // The tool flat, in layers square to it; B within the machine's range.
        const flatCuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT && Math.abs(point.k) < 1e-6);
        assert.ok(flatCuts.length > 400, `cut points with the tool flat: ${flatCuts.length}`);
        for (const point of flatCuts) assert.ok(point.angles.B >= -90 - 1e-6 && point.angles.B <= 90 + 1e-6, `B ${point.angles.B}`);
        // Every cut is upright or at one of the tilts tried: the outermost
        // as flat as the machine leans, which is what reaches under a roof.
        const tilts = [0, 0.5, Math.sqrt(3) / 2];
        assert.ok(result.toolpath.points.filter((point) => point.move === MOVE.CUT).every((point) => point.k === 1 || tilts.some((k) => Math.abs(Math.abs(point.k) - k) < 1e-6)), "a cut at a tilt that was never tried");
        const cells = result.solidAfter;
        // Under the plate, from the four flat faces: gone, as "Roughing from
        // the sides" leaves it.
        assert.ok(!stands(cells, 36.25, 9.25, 5.25), "stock left under the plate by the +X face");
        assert.ok(!stands(cells, 14.25, 9.25, 5.25), "stock left under the plate by the -X face");
        assert.ok(!stands(cells, 9.25, 36.25, 5.25), "stock left under the plate by the +Y face");
        assert.ok(!stands(cells, 9.25, 14.25, 5.25), "stock left under the plate by the -Y face");
        // The post and the plate themselves, and the gap under the plate too
        // low for the tool: left.
        assert.ok(stands(cells, 20.25, 20.25, 5.25), "the post cut into");
        assert.ok(stands(cells, 20.25, 20.25, 18.25), "the plate cut into");
        assert.equal(result.stats.inHolder + result.stats.buriedPoints + result.stats.brokenMoves, 0, JSON.stringify({ inHolder: result.stats.inHolder, buried: result.stats.buriedPoints, broken: result.stats.brokenMoves }));
        // No move off a cut, with the tool as it is held there, passes through the model.
        const rows = [];
        const points = result.toolpath.points;
        for (let at = 1; at < points.length; at += 1) {
          const a = points[at - 1];
          const b = points[at];
          if (a.move === MOVE.CUT && b.move === MOVE.CUT) continue;
          const count = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) / 0.5));
          for (let k = 0; k <= count; k += 1) {
            if ((k === 0 && a.move === MOVE.CUT) || (k === count && b.move === MOVE.CUT)) continue;
            const t = k / count;
            rows.push(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, a.i + (b.i - a.i) * t, a.j + (b.j - a.j) * t, a.k + (b.k - a.k) * t);
          }
        }
        const clearance = await own.free(toolShape(flat), new Float32Array(rows));
        assert.equal(Array.from(clearance).filter((value) => value !== 1).length, 0, "poses on moves off cuts are in the model");

        // Most index positions 1: one position only, and it says more would have been worth it.
        const brief = await generateOperation({ backend: own, modelBounds: bounds(shape), operation: { ...settings, indexLimit: 1 }, machine, tool: flat, setupParams });
        assert.equal(brief.info["Index positions"], 1);
        assert.ok(brief.warnings.some((text) => /more index position/.test(text)), JSON.stringify(brief.warnings));
        // A machine without rotaries cannot index: from above only, and no positions claimed.
        const still = normalizeMachine({ ...defaultMachine(), structure: "3-axis", rotaries: [] });
        const fixed = await generateOperation({ backend: own, modelBounds: bounds(shape), operation: settings, machine: still, tool: flat, setupParams });
        assert.equal(fixed.info["Index positions"], undefined, JSON.stringify(fixed.info));
        assert.ok(fixed.toolpath.points.every((point) => point.k === 1), "the tool stands upright without rotaries");
      } finally {
        await own.close();
      }
    });

    test("the table is held still where one tool direction serves, the tool cutting on its point of contact there", async () => {
      // A broad block with a flat top. Across it, led along the feed, the
      // tool keeps one direction from one end of every pass to the other.
      const box = (min, max) => {
        const middle = min.map((value, axis) => (value + max[axis]) / 2);
        const corners = [min, [max[0], min[1], min[2]], [max[0], max[1], min[2]], [min[0], max[1], min[2]], [min[0], min[1], max[2]], [max[0], min[1], max[2]], max, [min[0], max[1], max[2]]];
        const out = [];
        for (const [a, b, c, d] of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]]) {
          for (const [p, q, r] of [[a, b, c], [a, c, d]]) {
            const u = corners[q].map((value, axis) => value - corners[p][axis]);
            const v = corners[r].map((value, axis) => value - corners[p][axis]);
            const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            const outward = normal.reduce((sum, value, axis) => sum + value * (corners[p][axis] - middle[axis]), 0);
            for (const corner of outward >= 0 ? [p, q, r] : [p, r, q]) out.push(...corners[corner]);
          }
        }
        return out;
      };
      // In work coordinates: the top from X0 to X40 and Y0 to Y30, at Z10.
      const shape = new Float32Array(box([-20, -15, 0], [20, 15, 10]));
      const own = await createBackend(options);
      try {
        await own.load(shape, vertexNormals(shape));
        const model = { positions: shape, normals: vertexNormals(shape) };
        const run = (operation) => generateOperation({ backend: own, modelBounds: bounds(shape), model, operation, machine, tool: ball, setupParams: { origin: "stock-min", stockX: 40, stockY: 30, stockZ: 10 } });
        // Passes along Y, their points 0.5 apart from Y-3, a millimetre apart in X.
        const settings = { name: "Top", strategy: "parallel", angle: 90, toolId: "ball6", stepover: 1, pointSpacing: 0.5, feed: 600, plunge: 200, spindle: 10000, linking: "retract", axis: { mode: "normal", lead: 15 } };
        const held = await run(settings);
        const swivelling = await run({ ...settings, axis: { mode: "normal", lead: 15, lock: 0 } });
        assert.ok(held.stats.locked > 0, JSON.stringify(held.info));
        assert.match(held.info["Table locked"], /^\d+ % of the cut, in \d+ runs?$/);
        assert.equal(swivelling.stats.locked, 0);
        assert.equal(swivelling.info["Table locked"], undefined);
        const r = ball.radius;
        const offGrid = (value) => Math.abs((value + 3) / 0.5 - Math.round((value + 3) / 0.5));
        for (const [label, result, locked] of [["held", held, true], ["swivelling", swivelling, false]]) {
          const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
          // Well in from the edges of the top. The ball's lowest point, where it
          // touches a level surface, is on the top at a point of a pass. Held still, the
          // tip sits a radius up its axis from there; swivelling, the tool is brought down
          // along its axis until the ball rests, which leaves the tip by its pass point.
          let seen = 0;
          for (const point of cuts) {
            const touchX = point.x + r * point.i;
            const touchY = point.y + r * point.j;
            const touchZ = point.z + r * point.k - r;
            if (touchX < 4 || touchX > 36 || touchY < 4 || touchY > 26 || point.z < 5 || point.z > 15) continue;
            seen += 1;
            close(touchZ, 10, 1e-5, `${label}: the ball into the top near X${touchX.toFixed(2)} Y${touchY.toFixed(2)}`);
            assert.ok(Math.abs(point.x - Math.round(point.x)) < 1e-6, `${label}: off its row at X${point.x.toFixed(4)}`);
            if (locked) {
              assert.ok(offGrid(touchY) < 1e-6, `${label}: the ball touches at Y${touchY.toFixed(4)}, not a point of a pass`);
            } else {
              assert.ok(offGrid(point.y) < 0.12, `${label}: the tip off its pass point at Y${point.y.toFixed(4)}`);
              assert.ok(offGrid(touchY) > 0.1, `${label}: the tip over the pass point at Y${point.y.toFixed(4)}, as when the tool is brought down its axis`);
            }
          }
          assert.ok(seen > 1000, `${label}: points over the top: ${seen}`);
          // The whole tool clear at every cut, and no move off a cut through the model: as with the tool steered.
          const stood = await own.free(toolShape(ball), Float32Array.from(cuts.flatMap((point) => [point.x, point.y, point.z, point.i, point.j, point.k])));
          assert.equal(Array.from(stood).filter((value) => value !== 1).length, 0, `${label}: cut points with the tool in the model`);
        }
        // No move cut short and linked over that the steered tool would have cut whole.
        assert.ok(held.stats.brokenMoves <= swivelling.stats.brokenMoves, `${held.stats.brokenMoves} moves broken held still, ${swivelling.stats.brokenMoves} swivelling`);
        assert.ok(held.stats.links <= swivelling.stats.links, `${held.stats.links} links held still, ${swivelling.stats.links} swivelling`);
        // Over the top the tool was locked in one direction each way of the feed: the top's, tilted forward by the lead.
        const directions = new Set(held.toolpath.points.filter((point) => point.move === MOVE.CUT && point.x >= 4 && point.x <= 36 && point.z > 5 && point.z < 15).map((point) => `${point.i.toFixed(6)} ${point.j.toFixed(6)} ${point.k.toFixed(6)}`));
        assert.ok(directions.size <= 2, `directions over the top: ${[...directions].join(" / ")}`);
        for (const direction of directions) {
          const [i, j, k] = direction.split(" ").map(Number);
          closeVector([i, j, k], [0, Math.sign(j) * Math.sin(rad(15)), Math.cos(rad(15))], 1e-6, "the top's way, led forward");
        }
      } finally {
        await own.close();
      }
    });

    test("an operation that cannot be run says why", async () => {
      await assert.rejects(
        () => generateOperation({ backend, modelBounds, operation: { strategy: "parallel", toolId: "ball6", stepover: 0 }, machine, tool: ball, setupParams: {} }),
        /cannot be below/
      );
      await assert.rejects(() => generateOperation({ backend, modelBounds, operation: { strategy: "nope" }, machine, tool: ball, setupParams: {} }), /Unknown operation type/);
      assert.deepEqual(toolIssues(ball), []);
    });
  });
}

if (hasGpu) {
  test("the two engines agree", async () => {
    const { cpu, gpu } = ready;
    // The engines keep the work zero of the last operation; back to the model's.
    cpu.setOrigin([0, 0, 0]);
    gpu.setOrigin([0, 0, 0]);
    const points = [];
    for (let x = -18; x <= 18; x += 3) for (let y = -18; y <= 18; y += 3) if (Math.hypot(x, y) <= 19.5) points.push([x, y, 0]);
    const same = (label, a, b, index, tolerance) => {
      if (Number.isNaN(a) || Number.isNaN(b)) assert.equal(Number.isNaN(a), Number.isNaN(b), `${label}: rest or no rest`);
      else close(a, b, tolerance, `${label}: ${a} against ${b}`);
    };
    for (const tool of [ball, flat, pick("taperball1")]) {
      const shape = toolShape(tool);
      const [a, b] = await Promise.all([cpu.drop(shape, drives(points)), gpu.drop(shape, drives(points))]);
      a.z.forEach((value, index) => {
        same(`${tool.type} rest at ${points[index]}`, value, b.z[index], index, 2e-3);
        close(a.n[index * 3] * b.n[index * 3] + a.n[index * 3 + 1] * b.n[index * 3 + 1] + a.n[index * 3 + 2] * b.n[index * 3 + 2], 1, 2e-3, `${tool.type} normal`);
      });
    }
    const axis = [Math.sin(rad(25)), 0, Math.cos(rad(25))];
    const tilted = points.filter(([x, y]) => Math.hypot(x, y) <= 12).map(([x, y]) => [x, y, domeHeight(Math.hypot(x, y)) - 0.5]);
    const [a, b] = await Promise.all([cpu.drop(toolShape(ball), drives(tilted, axis)), gpu.drop(toolShape(ball), drives(tilted, axis))]);
    tilted.forEach((point, index) => {
      close(b.z[index], ballTravel(point, axis, ball.radius), slack, "tilted rest on the GPU");
      close(a.z[index], b.z[index], 2e-3, "tilted rest agrees");
    });
    const stuck = points.slice(0, 20).map(([x, y]) => {
      const rest = ballRest(x, y, ball.radius);
      return [rest[0], rest[1], rest[2] - 0.7];
    });
    const [ca, cb] = await Promise.all([cpu.clear(toolShape(ball), poses(stuck)), gpu.clear(toolShape(ball), poses(stuck))]);
    ca.lift.forEach((value, index) => same(`lift at ${points[index]}`, value, cb.lift[index], index, 2e-3));
  });
}

// The stock as cells: emptied by the cutting end along any axis, and read
// along any direction, where the height map only knows the top.
const block = { min: [-22, -22, -2], max: [22, 22, 28], shape: "box", center: [0, 0, 13], diameter: 0 };

// Cuts two tools into whole cells and asks the cells a set of questions; the
// same on every engine, so their answers can be set side by side.
async function cellScenario(backend) {
  await backend.setOrigin([0, 0, 0]);
  await backend.stockInit(block);
  await backend.solidInit(block);
  const flat = toolShape(pick("flat10"));
  const ball = toolShape(pick("ball6"));
  await backend.stockCarve(flat, poses([[0, 0, 10]]));
  await backend.stockCarve(ball, poses([[0, 0, 4, 1, 0, 0], [8, 0, 4, 1, 0, 0]]));
  // Each question: a point, then the direction it is asked along.
  const ask = async (questions) => Array.from(await backend.solidRay(Float32Array.from(questions.flatMap(([p, d]) => [...p, ...d]))));
  const depths = await ask([
    [[0, 4, 0], [0, 0, 1]],       // up into the floor of the flat cutter's cut
    [[0, 0, 9.5], [0, 0, 1]],     // at that floor
    [[0, 0, 20], [0, 0, 1]],      // up through the column already cut
    [[0, 0, 40], [0, 0, 1]],      // above the stock
    [[-21, 0, 20], [1, 0, 0]],    // in from the side to the flat cutter's column
    [[-21, 0, 4], [1, 0, 0]],     // in from the side to the ball's bore
    [[-21, 0, 7.4], [1, 0, 0]],   // just clear of the ball's bore: solid to the far side
    [[4, 0, 4], [1, 0, 0]],       // inside the ball's bore, between its two points
    [[-21, 0, 8], [0, -1, 0]],    // under the flat cutter's tip, over the ball: never touched
  ]);
  // A bore that ends inside the stock: cut as far as the flute reaches, for
  // the shank behind it cuts nothing.
  await backend.stockCarve(ball, poses([[-21, 10, 4, 1, 0, 0]]));
  return { depths, cells: await backend.solidGet(), layout: { ...backend.solid } };
}

for (const [name] of engines) {
  describe(`the ${name.toUpperCase()} engine: the stock as cells`, () => {
    let backend;
    before(() => {
      backend = ready[name];
    });

    test("whole at the start, and let go on request", async () => {
      await backend.setOrigin([0, 0, 0]);
      await backend.solidInit(block);
      const whole = await backend.solidGet();
      assert.equal(whole.length, 88 * 88 * 60);
      assert.ok(whole.every((cell) => cell === 1));
      assert.equal(backend.solidCells, whole.length);
      await backend.solidSet(whole);
      assert.ok((await backend.solidGet()).every((cell) => cell === 1));
    });

    test("a stock taller than it is wide keeps its columns' tops right when cut high up", async () => {
      // A bar 10 x 10 x 40: fewer columns across than layers up, so a layer's
      // number runs past the columns' count. Cutting away up there once broke
      // the processor engine, which took the layer for the column.
      const bar = { min: [-5, -5, 0], max: [5, 5, 40], shape: "box", center: [0, 0, 20], diameter: 0 };
      await backend.setOrigin([0, 0, 0]);
      await backend.stockInit(bar);
      await backend.solidInit(bar);
      await backend.stockCarve(toolShape(pick("ball6")), poses([[0, 0, 38]]));
      // The ball hangs from its tip at 38, so the middle column is empty from
      // 38 up. Its recorded top is a bound from above: brought down, never
      // below the material that is left, while the stock's edge is as it was.
      const tops = await backend.solidHigh(Float32Array.from([-0.2, -0.2, 0.2, 0.2, 4.2, -0.2, 4.8, 0.2]));
      assert.ok(tops[0] < 39.75 && tops[0] >= 37.75, `top of the cut column: ${tops[0]}`);
      assert.ok(tops[1] > 39.5 && tops[1] <= 40, `top of the untouched edge: ${tops[1]}`);
      // Up the middle column from 20: material as far as the ball's underside.
      const depths = await backend.solidRay(Float32Array.from([0, 0, 20, 0, 0, 1, 0, 0, 60, 0, 0, 1]));
      // As far as the last cell left under the ball, 38 up less half a cell.
      assert.ok(depths[0] > 17 && depths[0] <= 18.01, `up into the ball's cut: ${depths[0]}`);
      assert.equal(depths[1], 0, "from above the stock, nothing is in the way");
    });

    test("cut out along the tool's axis, whichever way it points, and read back along any direction", async () => {
      const { depths, cells, layout } = await cellScenario(backend);
      assert.deepEqual([layout.nx, layout.ny, layout.nz], [88, 88, 60]);
      const within = (at, low, high) => assert.ok(depths[at] >= low && depths[at] <= high, `answer ${at}: ${depths[at]} not in ${low}..${high}`);
      // One cell is let go on every answer.
      within(0, 9.4, 9.8);
      within(1, 0, 0);
      within(2, 0, 0);
      within(3, 0, 0);
      within(4, 15.4, 15.8);
      within(5, 20.4, 20.8);
      within(6, 42.4, 42.8);
      within(7, 0, 0);
      within(8, 21.4, 21.8);
      const cell = (x, y, z) => cells[Math.floor((z + 2) / layout.h) * layout.ny * layout.nx + Math.floor((y + 22) / layout.h) * layout.nx + Math.floor((x + 22) / layout.h)];
      // The flat cutter's column, from its tip up through its flute only.
      assert.equal(cell(0, 0, 9), 1);
      assert.equal(cell(0, 0, 11), 0);
      assert.equal(cell(0, 0, 27), 0);
      assert.equal(cell(5.6, 0, 20), 1);
      // The ball's bore along X, swept between its two points.
      assert.equal(cell(-1, 0, 4), 1);
      assert.equal(cell(0.6, 0, 4), 0);
      assert.equal(cell(8, 0, 4), 0);
      // The bore that ends inside the stock runs out with the flute.
      assert.equal(cell(-3.5, 10, 4), 0);
      assert.equal(cell(-2.5, 10, 4), 1);
      assert.equal(cell(4, 0, 6.2), 0);
      assert.equal(cell(4, 0, 7.4), 1);
      assert.equal(cell(4, 0, 8), 1);
    });

    test("cells are asked in work coordinates whatever the work zero", async () => {
      await backend.setOrigin([5, -3, 2]);
      await backend.stockInit(block);
      await backend.solidInit(block);
      // The ball's bore of the scenario above: the same in work coordinates,
      // and answered the same, wherever the work zero lies.
      await backend.stockCarve(toolShape(pick("ball6")), poses([[0, 0, 4, 1, 0, 0], [8, 0, 4, 1, 0, 0]]));
      const depths = await backend.solidRay(Float32Array.from([4, 0, 4, 1, 0, 0, 4, 0, 7.4, 1, 0, 0]));
      assert.equal(depths[0], 0);
      assert.ok(depths[1] > 17.4 && depths[1] < 17.8, depths[1]);
      await backend.setOrigin([0, 0, 0]);
    });
  });
}

if (hasGpu) {
  test("the GPU and the CPU empty and read the same cells", async () => {
    const gpu = await cellScenario(ready.gpu);
    const cpu = await cellScenario(ready.cpu);
    // The ray march is the same arithmetic on both: the same answers.
    assert.deepEqual(gpu.depths, cpu.depths);
    // The carve is single precision on the card: cells on the very edge of
    // a tool may differ, a handful out of tens of thousands.
    let cut = 0;
    let differ = 0;
    for (let k = 0; k < gpu.cells.length; k += 1) {
      if (gpu.cells[k] !== cpu.cells[k]) differ += 1;
      if (!cpu.cells[k]) cut += 1;
    }
    assert.ok(cut > 10000, `${cut} cells cut`);
    assert.ok(differ <= cut * 0.01, `${differ} of ${cut} cut cells differ`);
  });
}
