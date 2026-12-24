// Adaptive and spiral roughing, constant scallop, pencil, helical boring and
// thread milling, generated whole on models whose shape is known exactly.

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createBackend } from "../engine/core/backend.mjs";
import { generateOperation } from "../engine/core/cam.mjs";
import { defaultMachine } from "../engine/core/machine.mjs";
import { defaultTools, normalizeTool } from "../engine/core/tool.mjs";
import { bounds, vertexNormals } from "../engine/core/mesh.mjs";
import { MOVE } from "../engine/core/path.mjs";
import { close, dome } from "./helpers.mjs";

const R = 20;
const machine = defaultMachine();
const tools = Object.fromEntries(["ball6", "flat10"].map((id) => [id, normalizeTool(defaultTools().find((tool) => tool.id === id))]));
const flat4 = normalizeTool({ id: "flat4", type: "flat", diameter: 4, flute: 12, stickout: 25, holderDiameter: 12 });
const thread = normalizeTool({ id: "tm", type: "flat", diameter: 5, flute: 2, shankDiameter: 3.4, stickout: 25, holderDiameter: 12 });

const quad = (out, a, b, c, d) => out.push(...a, ...b, ...c, ...a, ...c, ...d);
// A profile [[x, z], ...] over z = 0, drawn out along Y from -L to L.
function extruded(profile, L) {
  const out = [];
  for (let k = 0; k + 1 < profile.length; k += 1) {
    const [x0, z0] = profile[k];
    const [x1, z1] = profile[k + 1];
    quad(out, [x0, -L, z0], [x1, -L, z1], [x1, L, z1], [x0, L, z0]);
    if (x1 > x0) {
      quad(out, [x0, -L, 0], [x1, -L, 0], [x1, -L, z1], [x0, -L, z0]);
      quad(out, [x1, L, 0], [x0, L, 0], [x0, L, z0], [x1, L, z1]);
      quad(out, [x0, L, 0], [x1, L, 0], [x1, -L, 0], [x0, -L, 0]);
    }
  }
  const [xa, za] = profile[0];
  const [xb, zb] = profile[profile.length - 1];
  quad(out, [xa, L, 0], [xa, -L, 0], [xa, -L, za], [xa, L, za]);
  quad(out, [xb, -L, 0], [xb, L, 0], [xb, L, zb], [xb, -L, zb]);
  return Float32Array.from(out);
}
// A square plate with a round hole through it.
function plate(hole, half = 15, height = 10, count = 96) {
  const out = [];
  const inner = (k) => [hole * Math.cos((2 * Math.PI * k) / count), hole * Math.sin((2 * Math.PI * k) / count)];
  const outer = (k) => {
    const [x, y] = inner(k).map((value) => value / hole);
    const scale = half / Math.max(Math.abs(x), Math.abs(y));
    return [x * scale, y * scale];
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

const models = {
  dome: dome({ radius: R, rings: 48, segments: 96 }),
  // A floor at 5 with a wall up to 20 on the left and a 45 degree slope on the right.
  corners: extruded([[-25, 20], [-10, 20], [-10, 5], [10, 5], [25, 20]], 15),
  bored: plate(6),
  tapped: plate(3.4),
};
const hasGpu = existsSync(new URL("../bin/cam-gpu-engine.exe", import.meta.url));
const engines = [["cpu", { prefer: "cpu", threads: 2 }], ...(hasGpu ? [["gpu", { prefer: "gpu" }]] : [])];
const ready = {};
before(async () => {
  for (const [name, options] of engines) ready[name] = await createBackend(options);
});
after(async () => {
  for (const [name] of engines) await ready[name]?.close();
});

const runs = (points) => {
  const out = [];
  let run = null;
  for (const point of points) {
    if (point.move !== MOVE.CUT) run = null;
    else if (run) run.push(point);
    else out.push((run = [point]));
  }
  return out;
};

for (const [name] of engines) {
  describe(`the ${name.toUpperCase()} engine: strategies`, () => {
    const make = async (model, tool, operation, stock = {}, extra = {}) => {
      const positions = models[model];
      const normals = vertexNormals(positions);
      await ready[name].load(positions, normals);
      return generateOperation({ backend: ready[name], modelBounds: bounds(positions), model: { positions, normals }, operation: { toolId: tool.id, feed: 600, plunge: 200, spindle: 8000, ...operation }, machine, tool, setupParams: { origin: "stock-center-bottom", ...stock }, ...extra });
    };
    // The highest the part and what is to be left on it come under a flat end mill.
    const domeUnder = (x, y, radius) => {
      const near = Math.max(0, Math.hypot(x, y) - radius);
      return near >= R ? 0 : Math.sqrt(R * R - near * near);
    };

    for (const strategy of ["adaptive", "spiralrough"]) {
      test(`${strategy} clears the block round a dome and keeps off it`, { timeout: 300000 }, async (t) => {
        const result = await make("dome", tools.flat10, { strategy, stepdown: 4, stepover: strategy === "adaptive" ? 1.5 : 4, stockLeave: 0.3, axialLeave: 0.15 }, { stockX: 50, stockY: 50, stockZ: 22 });
        const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
        for (const p of result.toolpath.points) assert.ok(p.z >= domeUnder(p.x, p.y, 5) - 0.06, `into the dome at ${p.x.toFixed(2)} ${p.y.toFixed(2)} ${p.z.toFixed(2)}`);
        // Everything well clear of the dome comes down to the last floor.
        const s = ready[name].stock;
        let open = 0;
        let standing = 0;
        result.stockAfter.forEach((top, k) => {
          const x = s.x0 + (k % s.nx) * s.dx;
          const y = s.y0 + Math.floor(k / s.nx) * s.dy;
          const rho = Math.hypot(x, y);
          if (!Number.isFinite(top)) return;
          assert.ok(top >= (rho < R - 0.5 ? Math.sqrt(R * R - rho * rho) : 0) - 0.3, `stock cut into the dome at ${x.toFixed(1)} ${y.toFixed(1)}`);
          if (rho < R + 1.5) return;
          open += 1;
          if (top > 0.6) standing += 1;
        });
        t.diagnostic(`${cuts.length} cut points, ${runs(result.toolpath.points).length} runs, ${result.stats.time.toFixed(1)} min, standing ${((100 * standing) / open).toFixed(2)} %, ${JSON.stringify(result.info)} ${JSON.stringify(result.warnings)}`);
        assert.ok(standing / open < 0.03, `${standing} of ${open} cells beside the dome left standing`);
      });
    }

    test("constant scallop: passes stay one stepover apart along the slope", { timeout: 300000 }, async (t) => {
      const result = await make("dome", tools.ball6, { strategy: "scallop", stepover: 1, pointSpacing: 0.5, steepest: 70, linking: "retract" });
      const passes = runs(result.toolpath.points).filter((run) => {
        // Whole rings: the last few may be broken where the ball leaves the foot.
        let round = 0;
        for (let k = 1; k < run.length; k += 1) round += Math.abs(Math.atan2(run[k - 1].x * run[k].y - run[k - 1].y * run[k].x, run[k - 1].x * run[k].x + run[k - 1].y * run[k].y));
        return round > 6;
      });
      // The ball's centre is 3 mm off the dome: its angle from the top gives the place along the surface.
      const along = passes.map((run) => {
        const places = run.map((p) => {
          close(Math.hypot(p.x, p.y, p.z + 3), R + 3, 0.06, "the ball rests on the dome");
          return (R + 3) * Math.atan2(Math.hypot(p.x, p.y), p.z + 3);
        });
        return places.reduce((sum, value) => sum + value, 0) / places.length;
      }).sort((a, b) => a - b);
      const gaps = along.slice(1).map((value, k) => value - along[k]);
      t.diagnostic(`${passes.length} rings, gaps ${Math.min(...gaps).toFixed(3)} to ${Math.max(...gaps).toFixed(3)}`);
      assert.ok(passes.length > 15);
      assert.ok(gaps.every((gap) => gap > 0.85 && gap < 1.08), gaps.map((gap) => gap.toFixed(2)).join(" "));
    });

    test("pencil follows the inside corners and nothing else", { timeout: 300000 }, async (t) => {
      // Straight into solid stock it is refused, as any finishing pass is.
      const buried = await make("corners", tools.ball6, { strategy: "pencil" });
      assert.ok(buried.stats.buriedPoints > 150 && buried.warnings.some((text) => /stock left by the operations before/.test(text)), JSON.stringify(buried.warnings));
      const result = await make("corners", tools.ball6, { strategy: "pencil", maxStock: 50 });
      const passes = runs(result.toolpath.points);
      const cuts = passes.flat();
      // Against the wall the centre is a radius off it; in the slope's foot
      // it is where a 3 mm ball touches floor and slope together.
      const wall = -7;
      const foot = 10 - 3 * Math.tan(Math.PI / 8);
      let atWall = 0;
      let atFoot = 0;
      for (const p of cuts) {
        const near = Math.min(Math.abs(p.x - wall), Math.abs(p.x - foot));
        assert.ok(near < 0.35, `off the corners at X${p.x.toFixed(2)} Y${p.y.toFixed(2)} Z${p.z.toFixed(2)}`);
        assert.ok(p.z > 4.75 && p.z < 5.4, `Z${p.z}`);
      }
      for (const run of passes) {
        const span = Math.abs(run[run.length - 1].y - run[0].y);
        if (Math.abs(run[0].x - wall) < 0.35) atWall += span;
        else atFoot += span;
      }
      t.diagnostic(`${atWall.toFixed(1)} mm along the wall, ${atFoot.toFixed(1)} mm along the slope's foot`);
      assert.ok(atWall > 29 && atFoot > 29);
    });

    test("helical boring: the hole to size, never into the part", { timeout: 120000 }, async () => {
      const operation = { strategy: "boring", holes: "0 0", diameter: 12, depth: 10, pitch: 1, stepover: 1.2 };
      const result = await make("bored", flat4, operation);
      const cuts = result.toolpath.points.filter((point) => point.move === MOVE.CUT);
      close(Math.max(...cuts.map((p) => Math.hypot(p.x, p.y))), 4, 1e-6, "outermost circle");
      close(Math.min(...cuts.map((p) => p.z)), 0, 1e-4, "floor");
      // Anticlockwise: climb with a clockwise spindle.
      assert.ok(cuts.slice(1, 200).every((p, k) => cuts[k].x * p.y - cuts[k].y * p.x > -1e-9));
      await assert.rejects(make("bored", flat4, { ...operation, diameter: 14 }), /does not fit the model/);
      await assert.rejects(make("bored", flat4, { ...operation, holes: "2 0" }), /does not fit the model/);
      await assert.rejects(make("bored", tools.flat10, { ...operation, diameter: 10 }), /no room to circle/);
    });

    test("thread milling: hand, pitch and depth of thread", { timeout: 120000 }, async () => {
      const operation = { strategy: "threading", holes: "0 0", diameter: 8, pitch: 1.25, depth: 8, radialPasses: 1 };
      await assert.rejects(make("tapped", thread, operation), /still has stock/);
      // The hole first, with a tool that fits it.
      const bored = await make("tapped", flat4, { strategy: "boring", holes: "0 0", diameter: 6.8, depth: 10 });
      const previous = { previousStock: bored.stockAfter, previousSolid: bored.solidAfter };
      for (const [extra, hand] of [[{}, 1], [{ hand: "left" }, -1], [{ rows: 3 }, 1], [{ spindleDirection: "ccw" }, 1]]) {
        const result = await make("tapped", thread, { ...operation, ...extra }, {}, previous);
        let turned = 0;
        let climbed = 0;
        for (const run of runs(result.toolpath.points)) {
          for (let k = 1; k < run.length; k += 1) {
            const [a, b] = [run[k - 1], run[k]];
            if (Math.hypot(a.x, a.y) < 1.5 - 1e-6 || Math.hypot(b.x, b.y) < 1.5 - 1e-6) continue;
            close(Math.hypot(b.x, b.y), 1.5, 1e-6, "full depth of thread");
            turned += Math.atan2(a.x * b.y - a.y * b.x, a.x * b.x + a.y * b.y);
            climbed += b.z - a.z;
          }
          // Every point on one and the same thread.
          for (const p of run) {
            if (Math.hypot(p.x, p.y) < 1.4) continue;
            const off = Math.atan2(p.y, p.x) / (2 * Math.PI) - (hand * p.z) / 1.25;
            const first = Math.atan2(run[Math.floor(run.length / 2)].y, run[Math.floor(run.length / 2)].x) / (2 * Math.PI) - (hand * run[Math.floor(run.length / 2)].z) / 1.25;
            close(Math.abs(off - first - Math.round(off - first)), 0, 1e-6, "on the thread");
          }
        }
        close((climbed / turned) * 2 * Math.PI, hand * 1.25, 1e-6, `lead ${JSON.stringify(extra)}`);
      }
      await assert.rejects(make("tapped", flat4, { ...operation, diameter: 4.4, pitch: 0.8 }, {}, previous), /does not go into/);
      await assert.rejects(make("tapped", thread, { ...operation, holes: "1.2 0" }, {}, previous), /in its way|still has stock/);
    });
  });
}
