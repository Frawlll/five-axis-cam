// The stock as cells in a box (model coordinates): 1 where material stands,
// 0 where it has been cut away. The cells live in shared memory so several
// threads empty them at once; a byte set to zero is its own atomic.
//
// The height map in cpu-stock.mjs records only the top of the stock and only
// goes down. Cells can be emptied from any side, which is what a tool leaning
// on a face under an overhang needs to know. The ray march is the same
// arithmetic, in doubles and unfused, as the CUDA engine's, so both engines
// name the same cells.

import { PART, norm } from "./cpu-geom.mjs";
import { toolBasis } from "./cpu-query.mjs";

export class Solid {
  static fromBuffer(buffer, layout) {
    const solid = Object.create(Solid.prototype);
    Object.assign(solid, layout);
    solid.cells = new Uint8Array(buffer);
    return solid;
  }

  // Each column's highest material cell, or -1, as the cells stand.
  static topsOf(cells, nx, ny, nz) {
    const tops = new Int32Array(nx * ny).fill(-1);
    for (let k = nz - 1; k >= 0; k -= 1) {
      let at = k * ny * nx;
      for (let col = 0; col < tops.length; col += 1, at += 1) if (tops[col] < 0 && cells[at]) tops[col] = k;
    }
    return tops;
  }

  // Empties the cells whose centres lie inside the cutting end at each pose.
  // The shank and the holder cut nothing, so they are skipped.
  carve(tool, poses) {
    const { nx, ny, nz, x0, y0, z0, h, cells } = this;
    const origin = [x0, y0, z0];
    const size = [nx, ny, nz];
    const length = tool.info[2];
    const radius = tool.info[3];
    const radius2 = radius * radius;
    const count = poses.length / 6;
    for (let p = 0; p < count; p += 1) {
      const at = p * 6;
      const tip = [poses[at], poses[at + 1], poses[at + 2]];
      const a = norm([poses[at + 3], poses[at + 4], poses[at + 5]]);
      const [u, v] = toolBasis(a);
      // The primitives in the tool's own frame, ready for the test.
      const spheres = [];
      const frustums = [];
      for (let m = 0; m < tool.n; m += 1) {
        if (tool.pb[m * 4 + 3] === PART.HOLDER) continue;
        if (tool.pa[m * 4] === 0) {
          const ring = tool.pb[m * 4 + 1];
          const turn = [u[0] * Math.cos(tool.pb[m * 4 + 2]) + v[0] * Math.sin(tool.pb[m * 4 + 2]), u[1] * Math.cos(tool.pb[m * 4 + 2]) + v[1] * Math.sin(tool.pb[m * 4 + 2]), u[2] * Math.cos(tool.pb[m * 4 + 2]) + v[2] * Math.sin(tool.pb[m * 4 + 2])];
          spheres.push([a[0] * tool.pa[m * 4 + 1] + turn[0] * ring, a[1] * tool.pa[m * 4 + 1] + turn[1] * ring, a[2] * tool.pa[m * 4 + 1] + turn[2] * ring, tool.pa[m * 4 + 2] * tool.pa[m * 4 + 2]]);
        } else {
          frustums.push([tool.pa[m * 4 + 1], tool.pa[m * 4 + 2], tool.pa[m * 4 + 3], tool.pb[m * 4]]);
        }
      }
      // The cutting end's bounds in world axes, as the cells they cover.
      const low = [0, 0, 0];
      const high = [0, 0, 0];
      for (let e = 0; e < 3; e += 1) {
        const centre = tip[e] + 0.5 * length * a[e];
        const half = 0.5 * length * Math.abs(a[e]) + radius * Math.sqrt(Math.max(0, 1 - a[e] * a[e])) + h;
        low[e] = Math.max(0, Math.floor((centre - half - origin[e]) / h));
        high[e] = Math.min(size[e] - 1, Math.floor((centre + half - origin[e]) / h));
      }
      for (let k = low[2]; k <= high[2]; k += 1) {
        const qz = origin[2] + (k + 0.5) * h - tip[2];
        for (let j = low[1]; j <= high[1]; j += 1) {
          const qy = origin[1] + (j + 0.5) * h - tip[1];
          let index = (k * ny + j) * nx;
          for (let i = low[0]; i <= high[0]; i += 1) {
            const cell = index + i;
            if (!cells[cell]) continue;
            const qx = origin[0] + (i + 0.5) * h - tip[0];
            const along = qx * a[0] + qy * a[1] + qz * a[2];
            if (along < 0 || along > length) continue;
            const rx = qx - a[0] * along;
            const ry = qy - a[1] * along;
            const rz = qz - a[2] * along;
            const sideways = rx * rx + ry * ry + rz * rz;
            if (sideways > radius2) continue;
            let inside = false;
            for (const sphere of spheres) {
              const dx = qx - sphere[0];
              const dy = qy - sphere[1];
              const dz = qz - sphere[2];
              if (dx * dx + dy * dy + dz * dz <= sphere[3]) {
                inside = true;
                break;
              }
            }
            for (let f = 0; !inside && f < frustums.length; f += 1) {
              const [h0, r0, h1, r1] = frustums[f];
              if (along < h0 || along > h1) continue;
              const at = h1 > h0 ? r0 + ((r1 - r0) * (along - h0)) / (h1 - h0) : Math.max(r0, r1);
              inside = sideways <= at * at;
            }
            if (inside) {
              cells[cell] = 0;
              // When the cell was its column's top, the top is one lower: a
              // bound, as the next material cell may be lower still.
              if (this.tops) Atomics.compareExchange(this.tops, j * nx + i, k, k - 1);
            }
          }
        }
      }
    }
  }

  // rows: 4 floats each, (x, y, zFrom, zTo). Per row, the height of the
  // highest material cell of that column whose centre lies between the two,
  // NaN with none. The column's recorded top says where to start: it is a
  // bound from above, so the search goes down from there to the material.
  range(rows) {
    const { nx, ny, nz, x0, y0, z0, h, cells, tops } = this;
    const out = new Float32Array(rows.length / 4);
    for (let r = 0; r < out.length; r += 1) {
      const at = r * 4;
      out[r] = NaN;
      const i = Math.floor((rows[at] - x0) / h);
      const j = Math.floor((rows[at + 1] - y0) / h);
      if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
      const from = Math.max(0, Math.ceil((rows[at + 2] - z0) / h - 0.5));
      const to = Math.min(nz - 1, Math.floor((rows[at + 3] - z0) / h - 0.5));
      if (from > to) continue;
      const column = j * nx + i;
      const top = Atomics.load(tops, column);
      if (top < from) continue;
      // From the column's top, what is found is the top and is noted; from
      // lower down (the range ends below the top) it may not be.
      const whole = top <= to;
      let found = -1;
      for (let k = whole ? top : to; k >= from && found < 0; k -= 1) if (cells[(k * ny + j) * nx + i]) found = k;
      if (whole) Atomics.store(tops, column, found >= 0 ? found : from - 1);
      if (found < 0) continue;
      out[r] = z0 + (found + 0.5) * h;
    }
    return out;
  }

  // rows: 4 floats each, (xmin, ymin, xmax, ymax). Per row, the height of the
  // highest material cell over the columns of that rectangle, NaN with none.
  // Each column's recorded top is taken as it stands, a bound from above at
  // worst.
  high(rows) {
    const { nx, ny, x0, y0, z0, h, tops } = this;
    const out = new Float32Array(rows.length / 4);
    for (let r = 0; r < out.length; r += 1) {
      const at = r * 4;
      const i0 = Math.max(0, Math.floor((rows[at] - x0) / h));
      const i1 = Math.min(nx - 1, Math.floor((rows[at + 2] - x0) / h));
      const j0 = Math.max(0, Math.floor((rows[at + 1] - y0) / h));
      const j1 = Math.min(ny - 1, Math.floor((rows[at + 3] - y0) / h));
      let best = -1;
      for (let j = j0; j <= j1; j += 1) for (let i = i0; i <= i1; i += 1) best = Math.max(best, Atomics.load(tops, j * nx + i));
      out[r] = best < 0 ? NaN : z0 + (best + 0.5) * h;
    }
    return out;
  }

  // rows: 6 floats each, a point then a unit direction. Per row, how far
  // material runs from the point along the direction before the first empty
  // cell or the edge of the stock. One cell is let go: the skin of cells
  // round any cut is never quite empty.
  ray(rows) {
    const { nx, ny, nz, x0, y0, z0, h, cells } = this;
    const count = rows.length / 6;
    const out = new Float32Array(count);
    const step = h * 0.25;
    const limit = 8 * (nx + ny + nz);
    for (let k = 0; k < count; k += 1) {
      const at = k * 6;
      const px = rows[at];
      const py = rows[at + 1];
      const pz = rows[at + 2];
      const dx = rows[at + 3];
      const dy = rows[at + 4];
      const dz = rows[at + 5];
      let run = 0;
      for (let s = 0; s < limit; s += 1) {
        const t = s * step;
        const i = Math.floor((px + dx * t - x0) / h);
        const j = Math.floor((py + dy * t - y0) / h);
        const level = Math.floor((pz + dz * t - z0) / h);
        if (i < 0 || j < 0 || level < 0 || i >= nx || j >= ny || level >= nz || !cells[(level * ny + j) * nx + i]) break;
        run = t + step;
      }
      out[k] = Math.max(0, run - h);
    }
    return out;
  }
}
