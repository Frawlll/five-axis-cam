import test from "node:test";
import assert from "node:assert/strict";
import { add, sub, scale, madd, dot, cross, length, distance, normalize, unit, rotate, toBasis, fromBasis, perpendicular, rad, deg, tiltOf, bisect, clamp, roundTo, mixPose, UP } from "../engine/core/vec.mjs";
import { close, closeVector } from "./helpers.mjs";

test("vectors add, scale and measure", () => {
  closeVector(add([1, 2, 3], [4, 5, 6]), [5, 7, 9]);
  closeVector(sub([4, 5, 6], [1, 2, 3]), [3, 3, 3]);
  closeVector(scale([1, -2, 3], 2), [2, -4, 6]);
  closeVector(madd([1, 0, 0], [0, 2, 0], 3), [1, 6, 0]);
  close(dot([1, 2, 3], [4, 5, 6]), 32);
  closeVector(cross([1, 0, 0], [0, 1, 0]), [0, 0, 1]);
  close(length([3, 4, 0]), 5);
  close(distance([1, 1, 1], [4, 5, 1]), 5);
});

test("normalize drops a zero vector, unit does not", () => {
  closeVector(normalize([0, 0, 5]), UP);
  assert.equal(normalize([0, 0, 0]), null);
  assert.deepEqual(unit([0, 0, 0]), UP);
});

test("rotate turns about an axis by the right-hand rule", () => {
  closeVector(rotate([1, 0, 0], [0, 0, 1], rad(90)), [0, 1, 0]);
  closeVector(rotate([1, 0, 0], [0, 1, 0], rad(90)), [0, 0, -1]);
  closeVector(rotate([1, 2, 3], [0, 0, 1], rad(360)), [1, 2, 3]);
  // A vector on the axis stays.
  closeVector(rotate([0, 0, 3], [0, 0, 1], rad(37)), [0, 0, 3]);
  close(deg(rad(180)), 180);
});

test("a basis and back", () => {
  const ux = normalize([1, 1, 0]);
  const uy = normalize([-1, 1, 0]);
  closeVector(fromBasis(toBasis([3, -2, 5], ux, uy, UP), ux, uy, UP), [3, -2, 5]);
});

test("perpendicular, tilt, clamp and rounding", () => {
  const a = [2, 3, 4];
  const [u, v] = perpendicular(a);
  close(dot(u, a), 0);
  close(dot(v, a), 0);
  // u and v span the plane across a, with u × v = a.
  closeVector(cross(u, v), a, 1e-9);
  close(tiltOf([0, 0, 1]), 0);
  close(tiltOf([1, 0, 0]), 90);
  close(tiltOf([0, 0, -1]), 180);
  close(clamp(5, 0, 3), 3);
  close(clamp(-1, 0, 3), 0);
  close(roundTo(3.14159, 2), 3.14);
});

test("bisect finds a root", () => {
  close(bisect((x) => x * x - 2, 0, 3), Math.SQRT2, 1e-9);
  close(bisect((x) => x * x - 2, -3, 0), -Math.SQRT2, 1e-9);
  assert.equal(bisect((x) => x - 1, 0, 3, 0), 1.5, "no steps gives the midpoint");
});

test("mixPose is linear at the ends and halfway", () => {
  const a = { x: 0, y: 0, z: 0, i: 0, j: 0, k: 1 };
  const b = { x: 10, y: 4, z: -2, i: 1, j: 0, k: 0 };
  const mid = mixPose(a, b, 0.5);
  closeVector([mid.x, mid.y, mid.z], [5, 2, -1]);
  close(length([mid.i, mid.j, mid.k]), 1);
  closeVector([mixPose(a, b, 0).i, mixPose(a, b, 0).j, mixPose(a, b, 0).k], [0, 0, 1]);
});
