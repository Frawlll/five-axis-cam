import test from "node:test";
import assert from "node:assert/strict";
import { classifyTriangles, crossSection, planLevels, stockRoom, SIMULTANEOUS_DEFAULTS } from "../engine/core/strategies/simultaneous.mjs";
import { vertexNormals } from "../engine/core/mesh.mjs";
import { dome, close } from "./helpers.mjs";

// A closed cylinder standing on z = 0: radius 10, height 20, with a cap.
function cylinder(radius = 10, height = 20, segments = 96) {
  const positions = [];
  const tri = (a, b, c) => positions.push(...a, ...b, ...c);
  const at = (k, z) => [radius * Math.cos((2 * Math.PI * k) / segments), radius * Math.sin((2 * Math.PI * k) / segments), z];
  for (let k = 0; k < segments; k += 1) {
    // The wall, facing out.
    const a = at(k, 0);
    const b = at(k + 1, 0);
    const c = at(k + 1, height);
    const d = at(k, height);
    tri(a, b, c);
    tri(a, c, d);
    // The cap, facing up.
    tri([0, 0, height], at(k, height), at(k + 1, height));
  }
  const array = new Float32Array(positions);
  return { positions: array, normals: vertexNormals(array) };
}

test("triangles are sorted by how they lean", () => {
  const { positions } = cylinder();
  const { steep, pastLean } = classifyTriangles(positions, 45, 90.5);
  // Every wall triangle, none of the cap, nothing past the lean.
  assert.equal(steep.length, 96 * 2);
  assert.equal(pastLean, 0);
  // A machine that cannot lean on a wall leaves it out and counts it.
  const upright = classifyTriangles(positions, 45, 10);
  assert.equal(upright.steep.length, 0);
  assert.equal(upright.pastLean, 96 * 2);
});

test("a height is cut from the mesh as one closed line round the part", () => {
  const { positions, normals } = cylinder();
  const { steep } = classifyTriangles(positions, 45, 90.5);
  const lines = crossSection(positions, normals, steep, 7, [0, 0, 0]);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].closed);
  const length = lines[0].p.length;
  let perimeter = 0;
  for (let k = 0; k < length; k += 1) {
    const a = lines[0].p[k];
    const b = lines[0].p[(k + 1) % length];
    perimeter += Math.hypot(b[0] - a[0], b[1] - a[1]);
    // Every point of the line is on the wall (on the facets, so up to the
    // depth of a facet inside the true cylinder), and its normal faces out.
    // (Near the cap the corner normals are smoothed with the cap's and lean
    // a few degrees, so only nearly.)
    const radius = Math.hypot(a[0], a[1]);
    assert.ok(radius > 10 * Math.cos(Math.PI / 96) - 1e-6 && radius < 10 + 1e-6, `point ${k} is off the wall: ${radius}`);
    close((lines[0].n[k][0] * a[0] + lines[0].n[k][1] * a[1]) / radius, 1, 0.01);
  }
  // As long as the wall's 96 facets, not the true circle.
  close(perimeter, 96 * 2 * 10 * Math.sin(Math.PI / 96), 1e-6);
  // The work zero moves the line with the part.
  const shifted = crossSection(positions, normals, steep, 7, [5, 0, 2]);
  close(shifted[0].p[0][0] + 5, lines[0].p[0][0], 1e-9);
  close(shifted[0].z, 5, 1e-5);
});

test("lines join across the small cracks meshes have, and stay apart when they are apart", () => {
  // Two pieces of a wall, each a quad of two triangles, whose shared ends
  // are 0.05 mm apart.
  const wall = (x0, x1) => [x0, 0, 0, x1, 0, 0, x1, 0, 10, x0, 0, 0, x1, 0, 10, x0, 0, 10];
  const cracked = new Float32Array([...wall(0, 4), ...wall(4.05, 8)]);
  const lines = crossSection(cracked, null, [0, 1, 2, 3], 5, [0, 0, 0]);
  assert.equal(lines.length, 1, "one line across the crack");
  assert.equal(lines[0].closed, false);
  close(Math.max(...lines[0].p.map((p) => p[0])) - Math.min(...lines[0].p.map((p) => p[0])), 8, 1e-9);
  // A gap wider than the join is two lines.
  const apart = new Float32Array([...wall(0, 4), ...wall(5, 9)]);
  assert.equal(crossSection(apart, null, [0, 1, 2, 3], 5, [0, 0, 0]).length, 2);
});

test("heights are planned half a stepover below the top, each with the triangles that reach it", () => {
  const { positions } = cylinder();
  const levels = planLevels(positions, [0, 1, 2], 20, 0, 2);
  assert.equal(levels.length, 10);
  close(levels[0].z, 19);
  close(levels[9].z, 1);
  // A wall triangle 10 tall reaches five heights of 2.
  const tall = new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 10]);
  const plan = planLevels(tall, [0], 10, 0, 2);
  assert.equal(plan.filter((level) => level.triangles.length).length, 5);
});

test("how much there is to come off, measured along the surface normal", () => {
  const box = { shape: "box", min: [0, 0, 0], max: [40, 40, 30] };
  // Straight up from the floor: the whole height.
  close(stockRoom([10, 10, 0], [0, 0, 1], box), 30, 1e-9);
  // Out along +X from the wall at x = 20: to the stock's side.
  close(stockRoom([20, 10, 5], [1, 0, 0], box), 20, 1e-9);
  // Diagonally up and out: the nearer of the two ways.
  close(stockRoom([35, 10, 20], [Math.SQRT1_2, 0, Math.SQRT1_2], box), 5 * Math.SQRT2, 1e-9);
  // A face looking down inside the stock has the stock's floor below it.
  close(stockRoom([10, 10, 5], [0, 0, -1], box), 5, 1e-9);
  // One looking down from the stock's bottom face has nothing.
  close(stockRoom([10, 10, 0], [0, 0, -1], box), 0, 1e-9);
  const round = { shape: "cylinder", center: [20, 20], diameter: 40, min: [0, 0, 0], max: [40, 40, 30] };
  // Out of the side of round stock held at its centre.
  close(stockRoom([25, 20, 5], [1, 0, 0], round), 15, 1e-9);
  // From a point off the centre, the same way round.
  close(stockRoom([30, 20, 5], [0, 1, 0], round), Math.sqrt(400 - 100), 1e-9);
});

test("the defaults describe the operation", () => {
  assert.equal(SIMULTANEOUS_DEFAULTS.strategy, "simultaneous");
  assert.equal(SIMULTANEOUS_DEFAULTS.crossoverAngle, 45);
  assert.equal(SIMULTANEOUS_DEFAULTS.stepdown, "");
});

test("a dome's contours close and shrink towards the top", () => {
  const positions = new Float32Array(dome({ radius: 20, rings: 40, segments: 80 }));
  const normals = vertexNormals(positions);
  const { steep } = classifyTriangles(positions, 45, 90.5);
  const levels = planLevels(positions, steep, 20, 0, 1);
  // The lowest of the steep heights: a closed line at the dome's own radius there.
  const low = levels[levels.length - 1];
  const lines = crossSection(positions, normals, low.triangles, low.z, [0, 0, 0]);
  assert.ok(lines.some((line) => line.closed));
  const longest = lines.reduce((best, line) => (line.p.length > best.p.length ? line : best));
  const mean = longest.p.reduce((sum, p) => sum + Math.hypot(p[0], p[1]), 0) / longest.p.length;
  close(mean, Math.sqrt(400 - low.z * low.z), 0.05);
});
