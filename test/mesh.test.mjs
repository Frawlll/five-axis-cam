import test from "node:test";
import assert from "node:assert/strict";
import { parseStl, parseObj, loadModel, bounds, orient, placeOnTable, translate, vertexNormals, rotateAbout, looksLikeName } from "../engine/core/mesh.mjs";
import { close, closeVector, dome, stlOf, objOf } from "./helpers.mjs";

const TRIANGLE = Float32Array.from([0, 0, 0, 10, 0, 0, 0, 10, 0]);

test("file types by name", () => {
  assert.equal(looksLikeName("Part.STL", ".stl"), true);
  assert.equal(looksLikeName("part.obj", ".obj"), true);
  assert.equal(looksLikeName("part.stl", ".obj"), false);
});

test("a binary STL reads back its triangles", () => {
  const positions = parseStl(stlOf(dome()));
  assert.equal(positions.length / 9, 24 * 48 * 2 - 48 + 48);
  const box = bounds(positions);
  closeVector(box.min, [-20, -20, 0], 1e-4);
  closeVector(box.max, [20, 20, 20], 1e-4);
});

test("an ASCII STL reads back its triangles", () => {
  const fromBinary = parseStl(stlOf(dome({ rings: 6, segments: 12 })));
  const fromText = parseStl(new TextEncoder().encode(stlOf(dome({ rings: 6, segments: 12 }), { ascii: true })));
  assert.equal(fromText.length, fromBinary.length);
  for (let k = 0; k < fromText.length; k += 1) close(fromText[k], fromBinary[k], 1e-5);
});

test("anything else is refused with a reason", () => {
  assert.throws(() => parseStl(new Uint8Array(10)), /too short/);
  assert.throws(() => parseStl(new TextEncoder().encode("x".repeat(200))), /not a valid/);
});

test("an OBJ fans quads into triangles and keeps the order of corners", () => {
  const text = ["# a square", "v 0 0 0", "v 10 0 0", "v 10 10 0", "v 0 10 0", "vt 0 0", "vn 0 0 1", "f 1/1/1 2/1/1 3/1/1 4/1/1"].join("\n");
  const positions = parseObj(text);
  assert.equal(positions.length, 18);
  closeVector([...positions.slice(0, 9)], [0, 0, 0, 10, 0, 0, 10, 10, 0], 1e-6);
  closeVector([...positions.slice(9)], [0, 0, 0, 10, 10, 0, 0, 10, 0], 1e-6);
  // Counted from the end, and with an optional w.
  const back = parseObj("v 0 0 0 1\nv 1 0 0\nv 0 1 0\nf -3 -2 -1");
  closeVector([...back], [0, 0, 0, 1, 0, 0, 0, 1, 0], 1e-6);
  assert.throws(() => parseObj("v 0 0 0\nv 1 0 0\nf 1 2 3"), /does not exist/);
  assert.throws(() => parseObj("v 0 0 x\nv 1 0 0\nf 1 2"), /no triangles|three numbers/);
});

test("loadModel picks the reader from the file name", () => {
  const positions = dome({ rings: 4, segments: 8 });
  assert.equal(loadModel("part.stl", stlOf(positions)).triangles, positions.length / 9);
  assert.equal(loadModel("PART.OBJ", objOf(positions)).triangles, positions.length / 9);
});

test("bounds of a triangle", () => {
  const box = bounds(TRIANGLE);
  closeVector(box.min, [0, 0, 0]);
  closeVector(box.max, [10, 10, 0]);
  closeVector(box.size, [10, 10, 0]);
  closeVector(box.center, [5, 5, 0]);
  assert.throws(() => bounds(new Float32Array(0)), /no vertices/);
});

test("orient stands a model up and scales it", () => {
  // Y is up in the file: the model's Y becomes Z.
  const placed = orient(TRIANGLE, { up: "Y", scale: 0.5 });
  closeVector([...placed.slice(0, 9)], [0, 0, 0, 5, 0, 0, 0, 0, 5], 1e-6);
  // Z is up: unchanged apart from the scale.
  const same = orient(TRIANGLE, { up: "Z", scale: 2 });
  closeVector([...same.slice(0, 9)], [0, 0, 0, 20, 0, 0, 0, 20, 0], 1e-6);
  // Turning 90 degrees about up swaps X and Y.
  const turned = orient(TRIANGLE, { up: "Z", scale: 1, turn: 90 });
  closeVector([...turned.slice(3, 6)], [0, 10, 0], 1e-6);
  closeVector([...turned.slice(6, 9)], [-10, 0, 0], 1e-6);
  assert.throws(() => orient(TRIANGLE, { up: "Q" }), /orientation/);
  assert.throws(() => orient(TRIANGLE, { scale: 0 }), /positive/);
});

test("placeOnTable puts the lowest corner at the origin", () => {
  const moved = translate(TRIANGLE, [5, -3, 2]);
  const { positions, shift } = placeOnTable(moved);
  closeVector(bounds(positions).min, [0, 0, 0], 1e-6);
  closeVector(shift, [5, -3, 2], 1e-6);
});

test("vertex normals are unit length: welded across a shallow crease and across an inside corner, each face keeping its own across a sharp edge", () => {
  const unit = (vector) => vector.map((value) => value / Math.hypot(...vector));
  // Two triangles of equal area meeting at one corner at right angles, a
  // sharp edge: every corner keeps its own face's normal, as a flat read
  // flat to its edge and the wall upright.
  const positions = Float32Array.from([0, 0, 0, 10, 0, 0, 0, 0, 10, 10, 0, 0, 10, 10, 0, 10, 0, 10]);
  const normals = vertexNormals(positions);
  assert.equal(normals.length, positions.length);
  const n = (corner) => [...normals.slice(corner * 3, corner * 3 + 3)];
  closeVector(n(0), [0, -1, 0], 1e-6);
  closeVector(n(1), [0, -1, 0], 1e-6);
  closeVector(n(2), [0, -1, 0], 1e-6);
  closeVector(n(3), [1, 0, 0], 1e-6);
  closeVector(n(4), [1, 0, 0], 1e-6);
  closeVector(n(5), [1, 0, 0], 1e-6);
  assert.equal(positions[0], 0, "the input is left alone");
  // The second face tipped a degree or so from the first instead: welded,
  // the shared corners get the average of the two and the others their own face normal.
  const tipped = Float32Array.from([0, 0, 0, 10, 0, 0, 0, 0, 10, 10, 0, 0, 20, -0.2, 10, 10, 0, 10]);
  const welded = vertexNormals(tipped);
  const w = (corner) => [...welded.slice(corner * 3, corner * 3 + 3)];
  closeVector(w(0), [0, -1, 0], 1e-6);
  closeVector(w(1), unit([-2, -200, 0]), 1e-6);
  closeVector(w(2), [0, -1, 0], 1e-6);
  closeVector(w(3), w(1), 1e-6);
  closeVector(w(4), unit([-2, -100, 0]), 1e-6);
  closeVector(w(5), w(4), 1e-6);
  // A floor and a wall meeting in an inside corner, square to each other:
  // as sharp as the block's edge, and averaged all the same, for the
  // bisector is the way out of the corner for a tool.
  const corner = Float32Array.from([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 0, 0, 10, 0, 0, 0, 10]);
  const inside = vertexNormals(corner);
  const c = (index) => [...inside.slice(index * 3, index * 3 + 3)];
  closeVector(c(0), [1, 0, 1].map((value) => value / Math.SQRT2), 1e-6);
  closeVector(c(3), c(0), 1e-6);
  closeVector(c(1), [0, 0, 1], 1e-6);
  // Both ends of the corner's line are shared: both take the bisector.
  closeVector(c(2), c(0), 1e-6);
  closeVector(c(4), c(0), 1e-6);
  closeVector(c(5), [1, 0, 0], 1e-6);
  // Asked for the old way, averaged across any edge at all.
  const smooth = vertexNormals(positions, 1e-4, 180);
  closeVector([...smooth.slice(3, 6)], [1, -1, 0].map((value) => value / Math.SQRT2), 1e-6);
});

test("rotateAbout turns the model about a line through the origin", () => {
  const turned = rotateAbout(TRIANGLE, [0, 0, 1], 90);
  closeVector([...turned.slice(3, 6)], [0, 10, 0], 1e-5);
  closeVector([...turned.slice(6, 9)], [-10, 0, 0], 1e-5);
  assert.equal(rotateAbout(TRIANGLE, [0, 0, 1], 0), TRIANGLE);
});
