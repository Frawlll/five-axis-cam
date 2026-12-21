// The flank finish: the section of a part where a level plane cuts it in
// the middle of the height band, and a straight pass along Z leaning
// against every wall in it. Holes in the section are left alone.

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createBackend } from "../engine/core/backend.mjs";
import { generateOperation } from "../engine/core/cam.mjs";
import { defaultMachine } from "../engine/core/machine.mjs";
import { defaultTools, normalizeTool } from "../engine/core/tool.mjs";
import { bounds, vertexNormals } from "../engine/core/mesh.mjs";
import { section, corners } from "../engine/core/strategies/flanks.mjs";
import { MOVE } from "../engine/core/path.mjs";
import { close, closeVector } from "./helpers.mjs";

const HALF = 10;
const HEIGHT = 40;
const HOLE = 3;

// A closed block standing on Z, every normal pointing out, with a square
// hole up through it when asked.
function block({ hole = 0 } = {}) {
  const positions = [];
  const face = (a, b, c, d) => positions.push(...a, ...b, ...c, ...a, ...c, ...d);
  const h = hole;
  // Top and bottom: a ring round the hole, or the whole square.
  const quads = h
    ? [[[-HALF, -HALF], [HALF, -HALF], [h, -h], [-h, -h]], [[HALF, -HALF], [HALF, HALF], [h, h], [h, -h]], [[HALF, HALF], [-HALF, HALF], [-h, h], [h, h]], [[-HALF, HALF], [-HALF, -HALF], [-h, -h], [-h, h]]]
    : [[[-HALF, -HALF], [HALF, -HALF], [HALF, HALF], [-HALF, HALF]]];
  for (const [a, b, c, d] of quads) face([...a, HEIGHT], [...b, HEIGHT], [...c, HEIGHT], [...d, HEIGHT]);
  for (const [a, b, c, d] of quads) face([...d, 0], [...c, 0], [...b, 0], [...a, 0]);
  face([HALF, -HALF, 0], [HALF, HALF, 0], [HALF, HALF, HEIGHT], [HALF, -HALF, HEIGHT]);
  face([-HALF, HALF, 0], [-HALF, -HALF, 0], [-HALF, -HALF, HEIGHT], [-HALF, HALF, HEIGHT]);
  face([HALF, HALF, 0], [-HALF, HALF, 0], [-HALF, HALF, HEIGHT], [HALF, HALF, HEIGHT]);
  face([-HALF, -HALF, 0], [HALF, -HALF, 0], [HALF, -HALF, HEIGHT], [-HALF, -HALF, HEIGHT]);
  if (h) {
    face([h, -h, 0], [-h, -h, 0], [-h, -h, HEIGHT], [h, -h, HEIGHT]);
    face([-h, h, 0], [h, h, 0], [h, h, HEIGHT], [-h, h, HEIGHT]);
    face([-h, -h, 0], [-h, h, 0], [-h, h, HEIGHT], [-h, -h, HEIGHT]);
    face([h, h, 0], [h, -h, 0], [h, -h, HEIGHT], [h, h, HEIGHT]);
  }
  return Float32Array.from(positions);
}

// A closed block with a step cut out of one corner, so its outline has an
// inside corner at the origin between the sides x = 0 and y = 0.
function stepped() {
  const positions = [];
  const face = (a, b, c, d) => positions.push(...a, ...b, ...c, ...a, ...c, ...d);
  const triangle = (a, b, c) => positions.push(...a, ...b, ...c);
  const top = [
    [[[-HALF, -HALF], [0, -HALF], [0, HALF]], [[-HALF, -HALF], [0, HALF], [-HALF, HALF]]],
    [[[0, -HALF], [HALF, -HALF], [HALF, 0]], [[0, -HALF], [HALF, 0], [0, 0]]],
  ];
  for (const [a, b, c] of top.flat()) triangle([...a, HEIGHT], [...b, HEIGHT], [...c, HEIGHT]);
  for (const [a, b, c] of top.flat()) triangle([...c, 0], [...b, 0], [...a, 0]);
  face([-HALF, -HALF, 0], [HALF, -HALF, 0], [HALF, -HALF, HEIGHT], [-HALF, -HALF, HEIGHT]);
  face([HALF, -HALF, 0], [HALF, 0, 0], [HALF, 0, HEIGHT], [HALF, -HALF, HEIGHT]);
  face([HALF, 0, 0], [0, 0, 0], [0, 0, HEIGHT], [HALF, 0, HEIGHT]);
  face([0, 0, 0], [0, HALF, 0], [0, HALF, HEIGHT], [0, 0, HEIGHT]);
  face([0, HALF, 0], [-HALF, HALF, 0], [-HALF, HALF, HEIGHT], [0, HALF, HEIGHT]);
  face([-HALF, HALF, 0], [-HALF, -HALF, 0], [-HALF, -HALF, HEIGHT], [-HALF, HALF, HEIGHT]);
  return Float32Array.from(positions);
}

// Twice the signed area of a loop: negative when it runs clockwise.
function turned(points) {
  let sum = 0;
  for (let k = 0; k < points.length; k += 1) {
    const a = points[k];
    const b = points[(k + 1) % points.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

// The volume the triangles enclose: positive when every one faces out.
function volume(positions) {
  let sum = 0;
  for (let t = 0; t < positions.length; t += 9) {
    sum += (positions[t] * (positions[t + 4] * positions[t + 8] - positions[t + 5] * positions[t + 7]) - positions[t + 1] * (positions[t + 3] * positions[t + 8] - positions[t + 5] * positions[t + 6]) + positions[t + 2] * (positions[t + 3] * positions[t + 7] - positions[t + 4] * positions[t + 6])) / 6;
  }
  return sum;
}

test("the section of a block is one closed loop, run with the material on its right", () => {
  const loops = section(block(), [0, 0, 0], 20.0137);
  assert.equal(loops.length, 1);
  assert.equal(loops[0].closed, true);
  assert.equal(loops[0].points.length, 8, "two triangles cut in each of the four sides");
  close(turned(loops[0].points), -8 * HALF * HALF, 1e-6, "twice the area, negative: clockwise round the outside");
  close(loops[0].length, 8 * HALF, 1e-6);
  const { points, outward } = loops[0];
  points.forEach((p, k) => {
    const q = points[(k + 1) % points.length];
    const [nx, ny] = outward[k];
    const mx = (p[0] + q[0]) / 2;
    const my = (p[1] + q[1]) / 2;
    assert.ok(Math.max(Math.abs(mx), Math.abs(my)) === HALF, `the side from ${p} to ${q} lies on the block`);
    assert.ok(nx * mx + ny * my > 0, `the side from ${p} to ${q} faces out of the material: ${outward[k]}`);
    // A step to its right is inside the block.
    assert.ok(Math.abs(mx - nx) <= HALF && Math.abs(my - ny) <= HALF, `the material is on the right of the side from ${p} to ${q}`);
  });
  // Placed anywhere on the table, the section is the same in work coordinates.
  const shift = [5, -2, 1];
  const placed = block().map((value, at) => value + shift[at % 3]);
  const moved = section(placed, shift, 20.0137);
  assert.equal(moved.length, 1);
  assert.deepEqual(moved[0].points, points);
  assert.deepEqual(moved[0].outward, outward);
});

test("a hole in the section is a loop of its own, run the other way", () => {
  const positions = block({ hole: HOLE });
  close(volume(positions), 4 * HALF * HALF * HEIGHT - 4 * HOLE * HOLE * HEIGHT, 1e-6, "the mesh with the hole is closed and faces out");
  const loops = section(positions, [0, 0, 0], 20.0137);
  assert.equal(loops.length, 2);
  assert.ok(loops.every((loop) => loop.closed));
  const outside = loops.find((loop) => turned(loop.points) < 0);
  const hole = loops.find((loop) => turned(loop.points) > 0);
  assert.ok(outside && hole);
  close(-turned(outside.points), 8 * HALF * HALF, 1e-6);
  close(turned(hole.points), 8 * HOLE * HOLE, 1e-6);
  hole.points.forEach((p, k) => {
    const q = hole.points[(k + 1) % hole.points.length];
    const [nx, ny] = hole.outward[k];
    const mx = (p[0] + q[0]) / 2;
    const my = (p[1] + q[1]) / 2;
    assert.ok(Math.max(Math.abs(mx), Math.abs(my)) === HOLE, "the side lies on the hole's wall");
    assert.ok(nx * mx + ny * my < 0, `the side from ${p} to ${q} faces into the hole: ${hole.outward[k]}`);
  });
});

test("an inside corner of the section is found where a ball touches both its sides", () => {
  const mesh = stepped();
  close(volume(mesh), (4 * HALF * HALF - HALF * HALF) * HEIGHT, 1e-6, "the stepped mesh is closed and faces out");
  const loops = section(mesh, [0, 0, 0], 20.0137);
  assert.equal(loops.length, 1);
  assert.ok(loops[0].closed);
  const found = corners(loops[0], 3);
  assert.equal(found.length, 1, JSON.stringify(found));
  // A ball's radius from both sides, over the step that was cut out.
  close(found[0].x, 3, 1e-9);
  close(found[0].y, 3, 1e-9);
  closeVector(found[0].out, [Math.SQRT1_2, Math.SQRT1_2], 1e-9);
  // Too big for the step, the ball has no corner to sit in.
  assert.deepEqual(corners(loops[0], 11), []);
  // The corner is found wherever the outline starts: the search wraps round it.
  const { points, outward } = loops[0];
  const at = points.findIndex((p) => p[0] === 0 && p[1] === 0);
  assert.ok(at > 0, `the corner is a point of the outline: ${JSON.stringify(points)}`);
  const around = corners({ points: [...points.slice(at), ...points.slice(0, at)], outward: [...outward.slice(at), ...outward.slice(0, at)] }, 3);
  assert.equal(around.length, 1, JSON.stringify(around));
  close(around[0].x, 3, 1e-9);
  close(around[0].y, 3, 1e-9);
});

const positions = block();
const holed = block({ hole: HOLE });
const machine = defaultMachine();
const tool = normalizeTool(defaultTools().find((item) => item.id === "ball6"));
const R = tool.radius;
const setupParams = { origin: "stock-center-bottom", stockX: 2 * HALF, stockY: 2 * HALF, stockZ: HEIGHT };
const TILT = 30;
const settings = { name: "Flanks", strategy: "flanks", toolId: "ball6", stepover: 2, pointSpacing: 2, tilt: TILT, outward: 0, onlySteeperThan: 45, feed: 500, plunge: 200, spindle: 10000, linking: "retract" };

// How far a point lies outside the block; 0 when inside it.
const outside = ([x, y, z]) => Math.hypot(Math.max(Math.abs(x) - HALF, 0), Math.max(Math.abs(y) - HALF, 0), Math.max(-z, z - HEIGHT, 0));
const same = (a, b) => a.every((value, at) => Math.abs(value - b[at]) < 1e-6);

const ready = {};
const hasGpu = existsSync(new URL("../bin/cam-gpu-engine.exe", import.meta.url));
const engines = [["cpu", { prefer: "cpu", threads: 2 }], ...(hasGpu ? [["gpu", { prefer: "gpu" }]] : [])];

before(async () => {
  for (const [name, options] of engines) {
    ready[name] = await createBackend(options);
  }
});

after(async () => {
  for (const [name] of engines) await ready[name].close();
});

for (const [name] of engines) {
  describe(`the ${name.toUpperCase()} engine: the flank finish`, () => {
    const run = async (mesh, extra = {}) => {
      const model = { positions: mesh, normals: vertexNormals(mesh) };
      await ready[name].load(model.positions, model.normals);
      return generateOperation({ backend: ready[name], modelBounds: bounds(mesh), model, operation: { ...settings, ...extra }, machine, tool, setupParams });
    };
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
    const centre = (point) => [point.x + R * point.i, point.y + R * point.j, point.z + R * point.k];

    test("every pass runs straight along Z, the ball resting against a wall and the tool leaning off it", async () => {
      const result = await run(positions);
      const passes = passesOf(result);
      assert.ok(passes.length >= 16, `passes: ${passes.length}`);
      assert.equal(result.stats.dropped, 0);
      for (const pass of passes) {
        assert.ok(pass.points.length >= 3, "a pass runs the height of the block");
        close(Math.hypot(...pass.axis), 1, 1e-6, "the tool axis is a unit vector");
        // Straight along Z: one place over the block, one way of holding the
        // tool. Resting the tool against the wall may ease it back a hair
        // along its own axis.
        assert.ok(Math.max(...pass.points.map((point) => point.x)) - Math.min(...pass.points.map((point) => point.x)) < 0.05, "the pass keeps its X");
        assert.ok(Math.max(...pass.points.map((point) => point.y)) - Math.min(...pass.points.map((point) => point.y)) < 0.05, "the pass keeps its Y");
        // Its way in and out are leads, not cuts, but it runs the height of
        // the block and no further.
        const zs = pass.points.map((point) => point.z);
        assert.ok(Math.min(...zs) >= -0.05 && Math.max(...zs) <= HEIGHT + 0.05, `between ${Math.min(...zs).toFixed(2)} and ${Math.max(...zs).toFixed(2)}`);
        assert.ok(Math.max(...zs) - Math.min(...zs) > HEIGHT - 3 * settings.pointSpacing, "the pass runs the height of the block");
        for (const point of pass.points) assert.ok(outside(centre(point)) >= R - 0.05, `the ball into the block at ${centre(point).map((v) => v.toFixed(2)).join(", ")}`);
      }
      // The passes down the X faces, not those lying on the Y faces.
      const onX = passes.filter((pass) => Math.abs(pass.points[0].x + R * pass.axis[0]) > HALF + R - 0.05 && Math.abs(pass.points[0].y + R * pass.axis[1]) < HALF);
      assert.ok(onX.length >= 8, `passes on the X faces: ${onX.length}`);
      const lean = Math.sin((TILT * Math.PI) / 180);
      for (const pass of onX) {
        const first = centre(pass.points[0]);
        // A ball's radius off the face, and the tool leaning away from it.
        close(Math.abs(first[0]), HALF + R, 0.05, "the ball against the X face");
        close(Math.abs(pass.axis[0]), lean, 1e-6, "leaning from vertical");
        assert.equal(Math.sign(pass.axis[0]), Math.sign(first[0]), "leaning off the wall, over the space in front of it");
        close(pass.axis[1], 0, 1e-6, "straight at the wall: no swing");
        close(pass.axis[2], Math.cos((TILT * Math.PI) / 180), 1e-6);
      }
    });

    test("the passes run only between the heights given", async () => {
      const result = await run(positions, { zMin: 10, zMax: 20 });
      const zs = result.toolpath.points.filter((point) => point.move === MOVE.CUT).map((point) => point.z);
      assert.ok(zs.length > 40, `cut points: ${zs.length}`);
      assert.ok(Math.min(...zs) >= 10 - 0.05 && Math.max(...zs) <= 20 + 0.05, `cut between ${Math.min(...zs).toFixed(2)} and ${Math.max(...zs).toFixed(2)}`);
      assert.ok(Math.max(...zs) - Math.min(...zs) > 10 - 3 * settings.pointSpacing, "the passes span the band");
      // Settling against the wall eases the tool forward to where it was put.
      close(Math.max(...zs), 20, 0.005, "the pass ends where it was told");
      await assert.rejects(run(positions, { zMin: 30, zMax: 20 }), /From height must be below/);
    });

    test("a hole in the section is left alone", async () => {
      const result = await run(holed);
      const passes = passesOf(result);
      assert.ok(passes.length >= 16, `passes: ${passes.length}`);
      for (const pass of passes) {
        const first = centre(pass.points[0]);
        assert.ok(Math.abs(first[0]) >= HOLE || Math.abs(first[1]) >= HOLE, `a pass inside the hole at ${first.map((v) => v.toFixed(2)).join(", ")}`);
      }
    });

    test("an inside corner gets a pass with the ball touching both its sides", async () => {
      // Rows 3.3 apart, so that none of them lands on the corner by chance.
      // (The step is still stock here, so a pass over it is cut only where
      // the tool stands clear of that: the corner's pass in its upper part.)
      const result = await run(stepped(), { stepover: 3.3 });
      const spots = new Map();
      for (const pass of passesOf(result)) {
        const first = centre(pass.points[0]);
        spots.set(`${first[0].toFixed(2)},${first[1].toFixed(2)}`, { first, axis: pass.axis });
      }
      assert.ok(spots.size >= 10, `passes: ${[...spots.values()].map((spot) => spot.first.slice(0, 2).map((v) => v.toFixed(1)).join(", ")).join(" | ")}`);
      const inCorner = [...spots.values()].filter((spot) => Math.hypot(spot.first[0] - R, spot.first[1] - R) < 0.05);
      assert.equal(inCorner.length, 1, `passes in the corner: ${JSON.stringify(inCorner)}`);
      // Leaning from the corner, out over the step, between its two walls.
      const lean = Math.sin((TILT * Math.PI) / 180) * Math.SQRT1_2;
      close(inCorner[0].axis[0], lean, 1e-6);
      close(inCorner[0].axis[1], lean, 1e-6);
    });

    test("only a ball-nose or a tapered ball can finish a flank", async () => {
      const flat = normalizeTool(defaultTools().find((item) => item.id === "flat10"));
      const model = { positions, normals: vertexNormals(positions) };
      await ready[name].load(model.positions, model.normals);
      await assert.rejects(generateOperation({ backend: ready[name], modelBounds: bounds(positions), model, operation: settings, machine, tool: flat, setupParams }), /ball-nose or a tapered ball/);
    });
  });
}
