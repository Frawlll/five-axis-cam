// Adaptive clearing of one layer, replayed on its own grid: what each step
// bites off, and what is left where the tool could have gone.

import test from "node:test";
import assert from "node:assert/strict";
import { adaptiveLayer, distanceTo } from "../engine/core/strategies/clearing.mjs";

const R = 5;
const H = R / 16;
const WIDTH = 1.5;

function layer({ W = 60, D = 50, boss = 0, pocket = 0, side = 1 }) {
  const m = R + 3 * H;
  const grid = { x0: -W / 2 - m, y0: -D / 2 - m, h: H, nx: Math.ceil((W + 2 * m) / H) + 1, ny: Math.ceil((D + 2 * m) / H) + 1 };
  const total = grid.nx * grid.ny;
  const material = new Uint8Array(total);
  const allowed = new Uint8Array(total);
  const at = (k) => [grid.x0 + (k % grid.nx) * H, grid.y0 + Math.floor(k / grid.nx) * H];
  for (let k = 0; k < total; k += 1) {
    const [x, y] = at(k);
    material[k] = Math.abs(x) <= W / 2 && Math.abs(y) <= D / 2 ? 1 : 0;
    allowed[k] = boss ? Number(Math.hypot(x, y) >= boss + R) : pocket ? Number(Math.max(Math.abs(x), Math.abs(y)) <= pocket - R) : 1;
  }
  const near = distanceTo(allowed, grid.nx, grid.ny);
  const stock = material.slice();
  let reachable = 0;
  for (let k = 0; k < total; k += 1) if (stock[k] && near[k] * H <= R - H) reachable += 1;
  const result = adaptiveLayer({ grid, material, allowed, radius: R, width: WIDTH, step: 1, side });
  // Cut again, by plain distance.
  const cut = (x, y, r) => {
    let count = 0;
    for (let j = Math.max(0, Math.ceil((y - r - grid.y0) / H)); j <= Math.min(grid.ny - 1, Math.floor((y + r - grid.y0) / H)); j += 1) {
      for (let i = Math.max(0, Math.ceil((x - r - grid.x0) / H)); i <= Math.min(grid.nx - 1, Math.floor((x + r - grid.x0) / H)); i += 1) {
        const k = j * grid.nx + i;
        if (stock[k] && (grid.x0 + i * H - x) ** 2 + (grid.y0 + j * H - y) ** 2 <= r * r) {
          stock[k] = 0;
          count += 1;
        }
      }
    }
    return count * H * H;
  };
  let widest = 0;
  let length = 0;
  for (const way of result.ways) {
    if (way.helix) cut(way.helix.x, way.helix.y, R + way.helix.radius);
    way.points.forEach(([x, y], k) => {
      const area = cut(x, y, R);
      if (k) {
        widest = Math.max(widest, area);
        length += 1;
      }
    });
  }
  let left = 0;
  for (let k = 0; k < total; k += 1) if (stock[k] && near[k] * H <= R - H) left += 1;
  return { ...result, replayed: widest, length, left: left / reachable, ideal: (reachable * H * H) / WIDTH };
}

const CASES = { "an open block": {}, "round a boss": { boss: 12 }, "round a boss, stock on the left": { boss: 12, side: -1 }, "a closed pocket": { pocket: 20 } };
for (const [name, shape] of Object.entries(CASES)) {
  test(`adaptive clearing, ${name}: no wide bites, and little left`, { timeout: 60000 }, (t) => {
    const result = layer(shape);
    t.diagnostic(`${result.ways.length} ways, ${result.length} mm (${result.ideal.toFixed(0)} at the full width), widest ${result.replayed.toFixed(2)} mm, left ${(100 * result.left).toFixed(2)} %`);
    assert.ok(result.replayed <= 1.3 * WIDTH, `widest bite ${result.replayed}`);
    assert.ok(result.left < 0.02, `left ${result.left}`);
    assert.ok(result.length < 2.5 * result.ideal, `length ${result.length} against ${result.ideal}`);
    assert.equal(result.ways.some((way) => way.helix), name === "a closed pocket");
  });
}

test("a pocket too tight for a helix is given up, not plunged into", { timeout: 60000 }, () => {
  const result = layer({ pocket: 5.5 });
  assert.equal(result.ways.length, 0);
  assert.ok(result.givenUp > 0);
});
