import test from "node:test";
import assert from "node:assert/strict";
import { detectHole, findAllHoles } from "../web/pick.js";
import { close } from "./helpers.mjs";

const quad = (out, a, b, c, d) => out.push(...a, ...b, ...c, ...a, ...c, ...d);

// Square plate with a round hole of radius `holeR` centered at (cx, cy).
function plateWithHole(cx, cy, holeR, half = 20, height = 10, count = 48) {
  const out = [];
  const inner = (k) => [cx + holeR * Math.cos((2 * Math.PI * k) / count), cy + holeR * Math.sin((2 * Math.PI * k) / count)];
  const outer = (k) => {
    const a = (2 * Math.PI * k) / count;
    const scale = half / Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a)));
    return [cx + Math.cos(a) * scale, cy + Math.sin(a) * scale];
  };
  let holeWallFace = -1;
  let topFace = -1;
  let outerWallFace = -1;
  for (let k = 0; k < count; k += 1) {
    const [a, b, c, d] = [inner(k), inner(k + 1), outer(k + 1), outer(k)];
    if (topFace < 0) topFace = out.length / 9;
    quad(out, [...a, height], [...d, height], [...c, height], [...b, height]);
    quad(out, [...a, 0], [...b, 0], [...c, 0], [...d, 0]);
    if (holeWallFace < 0) holeWallFace = out.length / 9;
    quad(out, [...a, 0], [...a, height], [...b, height], [...b, 0]);
    if (outerWallFace < 0) outerWallFace = out.length / 9;
    quad(out, [...d, 0], [...c, 0], [...c, height], [...d, height]);
  }
  return { positions: Float32Array.from(out), holeWallFace, topFace, outerWallFace };
}

test("detectHole finds center, diameter, top and bottom of an internal hole", () => {
  const { positions, holeWallFace, topFace, outerWallFace } = plateWithHole(12, -5, 6, 25, 10);
  const hole = detectHole(positions, holeWallFace, [2, 1, 0]);
  assert.ok(hole, "hole detected");
  close(hole.x, 10, 1e-3, "x");
  close(hole.y, -6, 1e-3, "y");
  close(hole.diameter, 12, 1e-3, "diameter");
  close(hole.top, 10, 1e-3, "top");
  close(hole.bottom, 0, 1e-3, "bottom");
  close(hole.depth, 10, 1e-3, "depth");
  assert.equal(detectHole(positions, topFace, [2, 1, 0]), null, "flat top face is not a hole");
  assert.equal(detectHole(positions, outerWallFace, [2, 1, 0]), null, "outer wall is not a hole");
});

test("findAllHoles scans the whole mesh and finds the one hole, not the outer wall", () => {
  const { positions } = plateWithHole(12, -5, 6, 25, 10);
  const started = Date.now();
  const holes = findAllHoles(positions, [2, 1, 0]);
  assert.ok(Date.now() - started < 2000, "whole-mesh scan stays fast");
  assert.equal(holes.length, 1);
  close(holes[0].x, 10, 1e-3, "x");
  close(holes[0].y, -6, 1e-3, "y");
  close(holes[0].diameter, 12, 1e-3, "diameter");
  close(holes[0].top, 10, 1e-3, "top");
  close(holes[0].bottom, 0, 1e-3, "bottom");
});
