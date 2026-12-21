// The rotary operation: a helix round a part held on the rotary axis, the
// tool facing the axis and brought in from outside the stock to rest on the
// surface, however slim the part is beside its stock.

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createBackend } from "../engine/core/backend.mjs";
import { generateOperation } from "../engine/core/cam.mjs";
import { defaultMachine } from "../engine/core/machine.mjs";
import { defaultTools } from "../engine/core/tool.mjs";
import { bounds, vertexNormals } from "../engine/core/mesh.mjs";
import { MOVE } from "../engine/core/path.mjs";
import { close } from "./helpers.mjs";

// A pin standing on Z, `radius` wide and `height` tall, closed: its side in
// flat facets and a disc at each end, every normal pointing out.
function pin(radius, height, segments = 48) {
  const positions = [];
  const tri = (a, b, c) => positions.push(...a, ...b, ...c);
  const ring = (z) => Array.from({ length: segments }, (_, k) => {
    const angle = (2 * Math.PI * k) / segments;
    return [radius * Math.cos(angle), radius * Math.sin(angle), z];
  });
  const low = ring(0);
  const high = ring(height);
  for (let k = 0; k < segments; k += 1) {
    const n = (k + 1) % segments;
    tri(low[k], high[n], high[k]);
    tri(low[k], low[n], high[n]);
    tri([0, 0, height], high[k], high[n]);
    tri([0, 0, 0], low[n], low[k]);
  }
  return Float32Array.from(positions);
}

const HEIGHT = 40;
// A slim stem on a wide foot: as far round as the foot, the stem is 6 mm
// in from where the tool used to be started, out past the foot.
const positions = Float32Array.from([...pin(4, HEIGHT), ...pin(10, 3)]);
const normals = vertexNormals(positions);
const modelBounds = bounds(positions);
const machine = defaultMachine();
const tool = defaultTools().find((item) => item.id === "ball6");
const setupParams = { origin: "stock-center-bottom", stockShape: "cylinder", stockDiameter: 20, stockZ: HEIGHT };
const settings = { name: "Turn", strategy: "rotary", toolId: "ball6", pitch: 4, pointSpacing: 0.5, fromStockTop: false, feed: 500, plunge: 200, spindle: 10000 };

// Where the tip rests at a height: on the stem above the ball's reach past
// the foot, on the foot below it, and between the two on the foot's edge,
// where the ball touches that corner before the stem behind it.
const resting = (point) => {
  const radius = Math.hypot(point.x, point.y);
  if (point.z >= 6) return radius - 4;
  if (point.z <= 3) return radius - 10;
  return radius - (7 + Math.sqrt(9 - (point.z - 3) ** 2));
};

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
  describe(`the ${name.toUpperCase()} engine: the rotary operation`, () => {
    const turn = async (extra = {}, on = machine) => generateOperation({ backend: ready[name], modelBounds, model: { positions, normals }, operation: { ...settings, ...extra }, machine: on, tool, setupParams });

    test("every point of the helix is brought in to rest on a pin far slimmer than its stock", async () => {
      const result = await turn();
      // Ten turns from the top of the pin to its foot, at 0.5 mm spacing on a
      // circle the tool could start from.
      assert.equal(result.stats.noSurface, 0, "drives that found no surface");
      assert.equal(result.stats.dropped, 0);
      const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
      assert.ok(cuts.length > 900, `cut points: ${cuts.length}`);
      // The ball's tip rests on the surface: 4 from the axis up the stem, 10
      // round the foot.
      let lowest = Infinity;
      let highest = -Infinity;
      let stem = 0;
      let edge = 0;
      for (const point of cuts) {
        close(resting(point), 0, 0.06, "tip's distance from the axis");
        if (point.z >= 6) stem += 1;
        else if (point.z > 3) edge += 1;
        close(Math.hypot(point.i, point.j, point.k), 1, 1e-9, "the tool axis is a unit vector");
        lowest = Math.min(lowest, point.z);
        highest = Math.max(highest, point.z);
      }
      assert.ok(stem > cuts.length * 0.8, `points on the stem: ${stem} of ${cuts.length}`);
      assert.ok(edge > 20 && edge < cuts.length * 0.15, `points on the foot's edge: ${edge} of ${cuts.length}`);
      // A step of the helix below the top, where the first cut is.
      close(highest, HEIGHT, 0.05, "starts at the top");
      assert.ok(lowest >= -1e-6 && lowest < 1, `ends at the foot: Z${lowest.toFixed(3)}`);
      // One turn every 4 mm of height, all one way while cutting.
      const points = result.toolpath.points;
      let turned = 0;
      let sign = 0;
      points.forEach((point, at) => {
        if (at === 0 || point.move !== MOVE.CUT || points[at - 1].move !== MOVE.CUT) return;
        const step = point.angles.C - points[at - 1].angles.C;
        turned += step;
        sign = sign || Math.sign(step);
        assert.equal(Math.sign(step), sign, "the part turns one way while cutting");
      });
      close(Math.abs(turned), 360 * (HEIGHT / 4), 40, "degrees turned while cutting");
    });

    test("the axis that turns without end is brought back near zero once wound up, unless the machine says never", async () => {
      // Ten turns, with a retract or two on the way: by the usual limit of a
      // turn and a half the axis has come back each time, so it ends near
      // where it began; told never, it winds the whole way.
      const wound = await turn({}, { ...machine, windup: 0 });
      const angles = wound.toolpath.points.map((point) => point.angles.C);
      close(angles.at(-1) - angles[0], 360 * (HEIGHT / 4), 40, "degrees wound, never brought back");
      assert.ok(angles.every((value, at) => at === 0 || value >= angles[at - 1] - 1e-6), "one way only");
      const usual = await turn();
      const usualAngles = usual.toolpath.points.map((point) => point.angles.C);
      assert.ok(Math.abs(usualAngles.at(-1) - usualAngles[0]) < 360 * (HEIGHT / 4) - 360, `brought back: net ${Math.abs(usualAngles.at(-1) - usualAngles[0]).toFixed(0)} degrees`);
    });

    test("a lead angle turns the tool into the feed, and it still rests on the pin", async () => {
      const result = await turn({ leadAngle: 10 });
      assert.equal(result.stats.noSurface, 0);
      const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
      assert.ok(cuts.length > 900);
      for (const point of cuts) {
        // Turned 10 degrees off facing the axis: still a unit vector, still
        // horizontal, and the ball still on the pin (a ball rests the same
        // way however it is held).
        close(Math.hypot(point.i, point.j, point.k), 1, 1e-9, "the tool axis is a unit vector");
        close(point.k, 0, 1e-9, "still level");
        close(resting(point), 0, 0.06, "tip's distance from the axis");
      }
    });

    test("a plain pin, as wide as it is tall a tenth over", async () => {
      // The same pass on a pin with no foot: the tip on its side, 9 from the axis.
      const wide = pin(9, HEIGHT);
      const backend = ready[name];
      await backend.load(wide, vertexNormals(wide));
      const result = await generateOperation({ backend, modelBounds: bounds(wide), model: { positions: wide, normals: vertexNormals(wide) }, operation: settings, machine, tool, setupParams: { origin: "stock-center-bottom", stockShape: "cylinder", stockDiameter: 20, stockZ: HEIGHT } });
      await backend.load(positions, normals);
      assert.equal(result.stats.noSurface, 0);
      for (const point of result.toolpath.points.filter((cut) => cut.move === MOVE.CUT)) close(Math.hypot(point.x, point.y), 9, 0.02);
    });
  });
}
