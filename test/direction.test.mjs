// Pass direction: both ways, or every pass one way as climb or as
// conventional milling. Climb milling keeps the uncut material on the tool's
// right with a clockwise spindle, on its left with a counter-clockwise one.

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { forwardIsClimb, oneWayForward, passDirection } from "../engine/core/strategies/direction.mjs";
import { createBackend } from "../engine/core/backend.mjs";
import { generateOperation } from "../engine/core/cam.mjs";
import { defaultMachine } from "../engine/core/machine.mjs";
import { defaultTools, normalizeTool } from "../engine/core/tool.mjs";
import { bounds, vertexNormals } from "../engine/core/mesh.mjs";
import { MOVE } from "../engine/core/path.mjs";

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

test("climb milling is the uncut material on the tool's right, by the spindle's turning", () => {
  // Along +Y with the tool upright: +X is the tool's right.
  assert.equal(forwardIsClimb([0, 1, 0], [0, 0, 1], [1, 0, 0], "cw"), true, "clockwise: material on the right is climb");
  assert.equal(forwardIsClimb([0, 1, 0], [0, 0, 1], [-1, 0, 0], "cw"), false, "clockwise: material on the left is conventional");
  assert.equal(forwardIsClimb([0, 1, 0], [0, 0, 1], [1, 0, 0], "ccw"), false, "counter-clockwise swaps the sides");
  assert.equal(forwardIsClimb([0, 1, 0], [0, 0, 1], [-1, 0, 0], "ccw"), true);
  // The feed turned round runs the other way.
  assert.equal(forwardIsClimb([0, -1, 0], [0, 0, 1], [1, 0, 0], "cw"), false);
  // Square to the material: neither.
  assert.equal(forwardIsClimb([1, 0, 0], [0, 0, 1], [1, 0, 0], "cw"), null);
  assert.equal(oneWayForward("zigzag", [0, 1, 0], [0, 0, 1], [1, 0, 0], "cw"), null);
  assert.equal(oneWayForward("climb", [0, 1, 0], [0, 0, 1], [1, 0, 0], "cw"), true);
  assert.equal(oneWayForward("conventional", [0, 1, 0], [0, 0, 1], [1, 0, 0], "cw"), false);
  assert.equal(oneWayForward("climb", [0, 1, 0], [0, 0, 1], [1, 0, 0], "ccw"), false);
  // Settings as they come off the form.
  assert.equal(passDirection({ direction: "climb" }), "climb");
  assert.equal(passDirection({ direction: "conventional" }), "conventional");
  assert.equal(passDirection({ direction: "zigzag" }), "zigzag");
  assert.equal(passDirection({}), "zigzag");
});

const mesh = block();
const model = { positions: mesh, normals: vertexNormals(mesh) };
const modelBounds = bounds(mesh);
const machine = defaultMachine();
const ball = normalizeTool(defaultTools().find((item) => item.id === "ball6"));
const flat = normalizeTool(defaultTools().find((item) => item.id === "flat10"));
const feeds = { feed: 500, plunge: 200, spindle: 10000 };

// The cut points, in the passes they were cut in.
const passesOf = (result) => {
  const passes = [];
  let pass = [];
  for (const point of result.toolpath.points) {
    if (point.move !== MOVE.CUT) {
      if (pass.length > 1) passes.push(pass);
      pass = [];
      continue;
    }
    pass.push(point);
  }
  if (pass.length > 1) passes.push(pass);
  return passes;
};
// Which way each pass runs along X: +1, -1 or 0 for hardly at all.
const waysAlongX = (passes) => passes.map((pass) => Math.sign(Math.round((pass[pass.length - 1].x - pass[0].x) * 1000)));
const all = (values, expected) => values.length > 3 && values.every((value) => value === expected);

const ready = {};
const hasGpu = existsSync(new URL("../bin/cam-gpu-engine.exe", import.meta.url));
const engines = [["cpu", { prefer: "cpu", threads: 2 }], ...(hasGpu ? [["gpu", { prefer: "gpu" }]] : [])];

before(async () => {
  for (const [name, options] of engines) {
    ready[name] = await createBackend(options);
    await ready[name].load(model.positions, model.normals);
  }
});

after(async () => {
  for (const [name] of engines) await ready[name].close();
});

for (const [name] of engines) {
  describe(`the ${name.toUpperCase()} engine: pass direction`, () => {
    // The rows of the block's top run along X, cut in order towards +Y: the
    // stock not yet cut lies towards +Y of each.
    const parallel = (extra) => generateOperation({ backend: ready[name], modelBounds, model, operation: { name: "Top", strategy: "parallel", toolId: "ball6", stepover: 2, pointSpacing: 1, linking: "retract", ...feeds, ...extra }, machine, tool: ball, setupParams: { origin: "stock-center-bottom", stockX: 2 * HALF, stockY: 2 * HALF, stockZ: HEIGHT } });
    // The passes cut on the block's top (they overhang its edges at the sides).
    const onTop = (result) => passesOf(result).filter((pass) => Math.abs(pass[0].y) < HALF && pass[0].z > HEIGHT - 0.01);

    test("parallel passes: both ways run back and forth, and one way runs as asked", async () => {
      const both = waysAlongX(onTop(await parallel({ direction: "zigzag" })));
      assert.ok(both.length >= 6, `passes on the top: ${both.length}`);
      assert.ok(both.includes(1) && both.includes(-1) && both.filter((value, at) => at % 2 === 0).every((value) => value === both[0]), `alternating: ${both}`);
      // Along +X the uncut rows towards +Y are on the tool's left: conventional.
      assert.ok(all(waysAlongX(onTop(await parallel({ direction: "conventional" }))), 1), "conventional runs every pass along +X");
      assert.ok(all(waysAlongX(onTop(await parallel({ direction: "climb" }))), -1), "climb runs every pass along -X");
      // A counter-clockwise spindle swaps them.
      assert.ok(all(waysAlongX(onTop(await parallel({ direction: "climb", spindleDirection: "ccw" }))), 1), "climb the other way round with a counter-clockwise spindle");
      // The tool held upright rather than along the surface: the same.
      assert.ok(all(waysAlongX(onTop(await parallel({ direction: "climb", axis: { mode: "vertical" } }))), -1));
    });

    test("indexed passes run one way as asked", async () => {
      const indexed = (extra) => generateOperation({ backend: ready[name], modelBounds, model, operation: { name: "Top", strategy: "indexed", toolId: "ball6", directions: [[0, 0, 1]], coneAngle: 60, stepover: 2, pointSpacing: 1, linking: "retract", ...feeds, ...extra }, machine, tool: ball, setupParams: { origin: "stock-center-bottom", stockX: 2 * HALF, stockY: 2 * HALF, stockZ: HEIGHT } });
      // From straight above the passes run along Y, their rows cut towards +X.
      const onTop = (result) => passesOf(result).filter((pass) => Math.abs(pass[0].x) < HALF && pass[0].z > HEIGHT - 0.01);
      const ways = (result) => onTop(result).map((pass) => Math.sign(Math.round((pass[pass.length - 1].y - pass[0].y) * 1000)));
      const both = ways(await indexed({ direction: "zigzag" }));
      assert.ok(both.length >= 6, `passes on the top: ${both.length}`);
      assert.ok(both.includes(1) && both.includes(-1), `alternating: ${both}`);
      assert.ok(ways(await indexed({ direction: "conventional" })).every((value) => value === -1), "conventional: along -Y");
      assert.ok(ways(await indexed({ direction: "climb" })).every((value) => value === 1), "climb: along +Y");
    });

    test("roughing rows alternate both ways, and run one way as asked", async () => {
      // Stock 5 mm round the block: the layers clear it row by row along X,
      // cut in order towards +Y. Beside the block only the outermost row on
      // either side fits the tool, so both ways run them opposite ways.
      const rough = (extra) => generateOperation({ backend: ready[name], modelBounds, model, operation: { name: "Rough", strategy: "roughing", toolId: "flat10", stepdown: 10, stepover: 4, pointSpacing: 2, stockLeave: 0, axialLeave: 0, rampLength: 0, indexing: "none", linking: "retract", ...feeds, ...extra }, machine, tool: flat, setupParams: { origin: "stock-center-bottom", stockX: 2 * HALF + 10, stockY: 2 * HALF + 10, stockZ: HEIGHT } });
      const rows = (result) => passesOf(result).map((pass) => ({ y: pass[0].y, way: Math.sign(Math.round((pass[pass.length - 1].x - pass[0].x) * 1000)) })).filter((row) => row.way !== 0 && Math.abs(row.y) > HALF + 2);
      const both = rows(await rough({ direction: "zigzag" }));
      assert.ok(both.length >= 8, `rows beside the block: ${both.length}`);
      const low = both.filter((row) => row.y < 0).map((row) => row.way);
      const high = both.filter((row) => row.y > 0).map((row) => row.way);
      assert.ok(low.length > 3 && low.every((way) => way === -high[0]), `the two sides opposite ways: ${JSON.stringify(both)}`);
      assert.ok(rows(await rough({ direction: "conventional" })).every((row) => row.way === 1), "conventional: along +X");
      assert.ok(rows(await rough({ direction: "climb" })).every((row) => row.way === -1), "climb: along -X");
    });
  });
}
