import test from "node:test";
import assert from "node:assert/strict";
import { contourLoops, resample, smooth, length } from "../engine/core/contour.mjs";
import { close } from "./helpers.mjs";

// A 5 × 5 lattice one unit apart with a single high point in the middle.
const peak = () => {
  const values = new Float32Array(25);
  values[12] = 1;
  return values;
};

test("a contour rings a lone peak", () => {
  const loops = contourLoops(peak(), 5, 5, 0, 0, 1, 1, 0.5);
  assert.equal(loops.length, 1);
  assert.equal(loops[0].closed, true);
  assert.equal(loops[0].points.length, 4);
  // Half way along the four edges that leave the peak.
  for (const point of [[1.5, 2], [2, 2.5], [2.5, 2], [2, 1.5]]) {
    assert.ok(loops[0].points.some(([x, y]) => Math.hypot(x - point[0], y - point[1]) < 1e-6), `${point}`);
  }
  close(length(loops[0].points), 3 * Math.SQRT2 / 2, 1e-9, "open: three sides");
  close(length(loops[0].points, true), 2 * Math.SQRT2, 1e-9, "closed: all four");
});

test("a level above everything, or missing data", () => {
  assert.deepEqual(contourLoops(peak(), 5, 5, 0, 0, 1, 1, 2), []);
  // Cells with no value count as below the level, so a contour closes along
  // the edge of the data.
  const values = peak();
  values[12] = 1;
  for (let k = 0; k < 25; k += 1) if (k % 5 === 4) values[k] = NaN;
  const loops = contourLoops(values, 5, 5, 0, 0, 1, 1, 0.5);
  assert.equal(loops.length, 1);
  assert.equal(loops[0].closed, true);
  assert.ok(loops[0].points.every(([x]) => x <= 3 + 1e-9));
});

test("a step in the data gives an open contour", () => {
  const values = new Float32Array(25);
  for (let j = 0; j < 5; j += 1) for (let i = 0; i < 5; i += 1) values[j * 5 + i] = i;
  const loops = contourLoops(values, 5, 5, 0, 0, 1, 1, 1.5);
  assert.equal(loops.length, 1);
  assert.equal(loops[0].closed, false);
  assert.equal(loops[0].points.length, 5);
  assert.ok(loops[0].points.every(([x]) => Math.abs(x - 1.5) < 1e-9));
});

test("resampling spaces the points out", () => {
  const square = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const points = resample(square, 0.25, true);
  assert.equal(points.length, 16, "sixteen steps round, the start not repeated");
  const spaced = [...points, points[0]];
  for (let k = 1; k < spaced.length; k += 1) close(Math.hypot(spaced[k][0] - spaced[k - 1][0], spaced[k][1] - spaced[k - 1][1]), 0.25, 1e-9);
  assert.deepEqual(points[0], [0, 0]);
  // Open: the end is kept even when it is not on a step.
  const open = resample([[0, 0], [1, 0]], 0.4, false);
  assert.deepEqual(open, [[0, 0], [0.4, 0], [0.8, 0], [1, 0]]);
  assert.deepEqual(resample([[0, 0]], 0.4, true), []);
});

test("smoothing rounds corners and keeps the ends", () => {
  const zigzag = [[0, 0], [1, 1], [2, 0], [3, 1]];
  const smoothed = smooth(zigzag, 1, false);
  assert.equal(smoothed.length, 4);
  assert.deepEqual(smoothed[0], [0, 0]);
  assert.deepEqual(smoothed[3], [3, 1]);
  close(smoothed[1][1], 0.5);
  assert.equal(smooth(zigzag, 0, false), zigzag);
  const ring = [[0, 0], [1, 0], [1, 1], [0, 1]];
  assert.equal(smooth(ring, 1, true).length, 4);
  close(length([[0, 0], [3, 4]]), 5);
  close(length([[0, 0]]), 0);
});
