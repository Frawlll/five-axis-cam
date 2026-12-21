// The surface as a lattice: height and normal on a regular XY grid, with
// the normals averaged over a disc so that scan noise does not reach the
// tool axis. Strategies sample it at any position and angle.


// spacing: lattice pitch in millimetres. smoothing: radius over which the
// normals are averaged, in millimetres (0 keeps them as they are).
export async function surfaceField(backend, { spacing, zTop, smoothing = 0, bounds = null }) {
  const box = bounds || backend.bounds;
  const pitch = Math.max(0.05, spacing);
  const nx = Math.max(2, Math.ceil((box.max[0] - box.min[0]) / pitch) + 1);
  const ny = Math.max(2, Math.ceil((box.max[1] - box.min[1]) / pitch) + 1);
  const x0 = box.min[0];
  const y0 = box.min[1];
  const dx = (box.max[0] - box.min[0]) / (nx - 1);
  const dy = (box.max[1] - box.min[1]) / (ny - 1);
  const grid = await backend.heightField({ x0, y0, zTop, dx, dy, nx, ny });
  const field = { x0, y0, dx, dy, nx, ny, z: grid.z, n: grid.n, spacing: pitch, smoothing };
  if (smoothing > 0) field.n = blurNormals(grid.z, grid.n, nx, ny, smoothing / pitch);
  return field;
}

// Two box passes (rows then columns) over the valid cells only, which
// stands in for a disc: the result is a wide, flat average.
export function blurNormals(z, n, nx, ny, radiusCells) {
  const reach = Math.max(1, Math.round(radiusCells));
  const temp = new Float32Array(nx * ny * 3);
  const out = new Float32Array(nx * ny * 3);
  const valid = (index) => Number.isFinite(z[index]);
  for (let j = 0; j < ny; j += 1) {    for (let i = 0; i < nx; i += 1) {
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let count = 0;
      for (let k = Math.max(0, i - reach); k <= Math.min(nx - 1, i + reach); k += 1) {
        const index = j * nx + k;
        if (!valid(index)) continue;
        sx += n[index * 3];
        sy += n[index * 3 + 1];
        sz += n[index * 3 + 2];
        count += 1;
      }
      const at = (j * nx + i) * 3;
      if (count) {
        temp[at] = sx / count;
        temp[at + 1] = sy / count;
        temp[at + 2] = sz / count;
      } else {
        temp[at] = n[at];
        temp[at + 1] = n[at + 1];
        temp[at + 2] = n[at + 2];
      }
    }
  }
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let count = 0;
      for (let k = Math.max(0, j - reach); k <= Math.min(ny - 1, j + reach); k += 1) {
        const index = k * nx + i;
        if (!valid(index)) continue;
        sx += temp[index * 3];
        sy += temp[index * 3 + 1];
        sz += temp[index * 3 + 2];
        count += 1;
      }
      const at = (j * nx + i) * 3;
      if (count) {
        const length = Math.hypot(sx, sy, sz) || 1;
        out[at] = sx / length;
        out[at + 1] = sy / length;
        out[at + 2] = sz / length;
      } else {
        out[at] = n[at];
        out[at + 1] = n[at + 1];
        out[at + 2] = n[at + 2];
      }
    }
  }
  return out;
}

// Height and normal at (x, y). On the model the height is interpolated
// between the cells; off it, the nearest cell with a surface is used, and
// `hit` says whether (x, y) itself is over the model. The exact position
// always comes from dropping the tool, so this is only a reference.
export function sampleField(field, x, y) {
  const fx = (x - field.x0) / field.dx;
  const fy = (y - field.y0) / field.dy;
  const i = Math.floor(fx);
  const j = Math.floor(fy);
  const index = (a, b) => b * field.nx + a;
  const zAt = (a, b) => (a < 0 || b < 0 || a >= field.nx || b >= field.ny ? NaN : field.z[index(a, b)]);
  const corners = [zAt(i, j), zAt(i + 1, j), zAt(i, j + 1), zAt(i + 1, j + 1)];
  let hit = false;
  let z = NaN;
  if (corners.every(Number.isFinite)) {
    const tx = fx - i;
    const ty = fy - j;
    z = corners[0] * (1 - tx) * (1 - ty) + corners[1] * tx * (1 - ty) + corners[2] * (1 - tx) * ty + corners[3] * tx * ty;
    hit = true;
  } else {
    // The nearest lattice cell that is over the model, within two cells.
    let best = Infinity;
    const ci = Math.round(fx);
    const cj = Math.round(fy);
    for (let b = cj - 2; b <= cj + 2; b += 1) {
      for (let a = ci - 2; a <= ci + 2; a += 1) {
        const value = zAt(a, b);
        if (!Number.isFinite(value)) continue;
        const distance = (a - fx) ** 2 + (b - fy) ** 2;
        if (distance < best) {
          best = distance;
          z = value;
        }
      }
    }
  }
  // The normal comes from the nearest cell with a surface.
  let normal = null;
  let best = Infinity;
  const ci = Math.round(fx);
  const cj = Math.round(fy);
  for (let b = cj - 2; b <= cj + 2 && normal === null; b += 1) {
    for (let a = ci - 2; a <= ci + 2; a += 1) {
      if (!Number.isFinite(zAt(a, b))) continue;
      const distance = (a - fx) ** 2 + (b - fy) ** 2;
      if (distance < best) {
        best = distance;
        normal = [field.n[index(a, b) * 3], field.n[index(a, b) * 3 + 1], field.n[index(a, b) * 3 + 2]];
      }
    }
  }
  return { z, n: normal, hit };
}
