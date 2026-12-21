// Shared by the tests: assertions with a tolerance and small models built in code.

import assert from "node:assert/strict";

export function close(actual, expected, tolerance = 1e-9, message = "") {
  assert.ok(Number.isFinite(actual), `${message} expected ${expected}, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message} expected ${expected} ± ${tolerance}, got ${actual}`);
}

export function closeVector(actual, expected, tolerance = 1e-9, message = "") {
  assert.equal(actual.length, expected.length, `${message} length`);
  actual.forEach((value, index) => close(value, expected[index], tolerance, `${message}[${index}]`));
}

// The top half of a sphere of the given radius on its equatorial disc, which
// sits on z = 0 with the sphere's centre at the origin: a shape with a
// surface height known in closed form, z = sqrt(radius² - ρ²).
export function dome({ radius = 20, rings = 24, segments = 48 } = {}) {
  const positions = [];
  // Each triangle is turned to face away from `outward`.
  const tri = (a, b, c, outward = [0, 0, 0]) => {
    const centre = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const facing = n[0] * (centre[0] - outward[0]) + n[1] * (centre[1] - outward[1]) + n[2] * (centre[2] - outward[2]);
    if (facing >= 0) positions.push(...a, ...b, ...c);
    else positions.push(...a, ...c, ...b);
  };
  const point = (ring, segment) => {
    const theta = (Math.PI / 2) * (ring / rings);
    const phi = ((2 * Math.PI) * (segment % segments)) / segments;
    return [radius * Math.sin(theta) * Math.cos(phi), radius * Math.sin(theta) * Math.sin(phi), radius * Math.cos(theta)];
  };
  for (let ring = 0; ring < rings; ring += 1) {
    for (let segment = 0; segment < segments; segment += 1) {
      const a = point(ring, segment);
      const b = point(ring, segment + 1);
      const c = point(ring + 1, segment + 1);
      const d = point(ring + 1, segment);
      if (ring === 0) tri(a, c, d);
      else {
        tri(a, c, b);
        tri(a, d, c);
      }
    }
  }
  // The foot.
  const foot = [0, 0, 0];
  for (let segment = 0; segment < segments; segment += 1) tri(foot, point(rings, segment), point(rings, segment + 1), [0, 0, 1]);
  return Float32Array.from(positions);
}

// Height of the dome's surface at radius `rho` from its axis.
export const domeHeight = (rho, radius = 20) => (rho > radius ? NaN : Math.sqrt(Math.max(0, radius * radius - rho * rho)));

// A binary or ASCII STL holding the triangles.
export function stlOf(positions, { ascii = false } = {}) {
  const count = positions.length / 9;
  if (ascii) {
    const text = ["solid test"];
    for (let t = 0; t < count; t += 1) {
      text.push(" facet normal 0 0 0", "  outer loop");
      for (let k = 0; k < 3; k += 1) text.push(`   vertex ${positions[t * 9 + k * 3]} ${positions[t * 9 + k * 3 + 1]} ${positions[t * 9 + k * 3 + 2]}`);
      text.push("  endloop", " endfacet");
    }
    text.push("endsolid test");
    return text.join("\n");
  }
  const buffer = Buffer.alloc(84 + count * 50);
  buffer.write("five-axis-cam test", 0, "ascii");
  buffer.writeUInt32LE(count, 80);
  for (let t = 0; t < count; t += 1) {
    for (let k = 0; k < 9; k += 1) buffer.writeFloatLE(positions[t * 9 + k], 84 + t * 50 + 12 + k * 4);
  }
  return buffer;
}

// A triangle OBJ holding the same triangles.
export function objOf(positions) {
  const lines = [];
  for (let k = 0; k < positions.length; k += 3) lines.push(`v ${positions[k]} ${positions[k + 1]} ${positions[k + 2]}`);
  for (let t = 0; t < positions.length / 9; t += 1) lines.push(`f ${t * 3 + 1}//1 ${t * 3 + 2}//1 ${t * 3 + 3}//1`);
  return lines.join("\n");
}
