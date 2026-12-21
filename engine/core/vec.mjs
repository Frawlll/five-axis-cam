// Three-component vectors as plain arrays [x, y, z].

export const UP = [0, 0, 1];

export function add(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function scale(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function madd(a, b, s) {
  return [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
}

export function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function length(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

export function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function normalize(a) {
  const l = length(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : null;
}

export function unit(a) {
  return normalize(a) || [0, 0, 1];
}

// Rodrigues rotation of v about the unit axis k by radians.
export function rotate(v, k, radians) {
  const c = Math.cos(radians);
  const s = Math.sin(radians);
  const kv = cross(k, v);
  const kd = dot(k, v);
  return [
    v[0] * c + kv[0] * s + k[0] * kd * (1 - c),
    v[1] * c + kv[1] * s + k[1] * kd * (1 - c),
    v[2] * c + kv[2] * s + k[2] * kd * (1 - c),
  ];
}

// Rotate `v` by the matrix with rows ux, uy, uz (an orthonormal basis).
export function toBasis(v, ux, uy, uz) {
  return [dot(v, ux), dot(v, uy), dot(v, uz)];
}

export function fromBasis(v, ux, uy, uz) {
  return [
    ux[0] * v[0] + uy[0] * v[1] + uz[0] * v[2],
    ux[1] * v[0] + uy[1] * v[1] + uz[1] * v[2],
    ux[2] * v[0] + uy[2] * v[1] + uz[2] * v[2],
  ];
}

// Two vectors perpendicular to a: u and v with u x v = a.
export function perpendicular(a) {
  const h = Math.abs(a[2]) < 0.9 ? UP : [1, 0, 0];
  const u = unit(cross(h, a));
  return [u, cross(a, u)];
}

export const rad = (degrees) => (degrees * Math.PI) / 180;
export const deg = (radians) => (radians * 180) / Math.PI;

// Angle of a unit axis away from vertical, in degrees (0 = straight up).
export function tiltOf(axis) {
  return deg(Math.acos(Math.min(1, Math.max(-1, axis[2]))));
}

// Bisection on f over [lo, hi] where f(lo) and f(hi) have opposite signs:
// the point where f changes sign, to within the number of steps.
export function bisect(f, lo, hi, steps = 40) {
  let a = lo;
  let b = hi;
  let fa = f(a);
  for (let i = 0; i < steps; i += 1) {
    const mid = 0.5 * (a + b);
    if (mid === a || mid === b) break;
    const fm = f(mid);
    if (fm === 0) return mid;
    if (Math.sign(fm) === Math.sign(fa)) {
      a = mid;
      fa = fm;
    } else {
      b = mid;
    }
  }
  return 0.5 * (a + b);
}

export function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

export function roundTo(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// Interpolate a pose: position lerp, axis slerp-ish (lerp + normalize).
export function mixPose(a, b, t) {
  const axis = normalize([
    a.i + (b.i - a.i) * t,
    a.j + (b.j - a.j) * t,
    a.k + (b.k - a.k) * t,
  ]) || [a.i, a.j, a.k];
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
    i: axis[0],
    j: axis[1],
    k: axis[2],
    b: a.b + (b.b - a.b) * t,
    c: a.c + (b.c - a.c) * t,
  };
}
