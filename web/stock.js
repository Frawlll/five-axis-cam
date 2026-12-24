/* global THREE */

// The stock as cells on a grid coarser than the engine's, for showing in the
// viewer what the tool has cut away so far: whole at the start of the first
// operation, as the one before left it at the start of any other, and
// emptied by the cutting end along the toolpath, from any side.
//
// The cells are drawn as the faces between material and air. The skin of
// cells round the finished part, which no operation cuts away, is left out
// of the drawing: the part itself stands there.

// Points between saved states, so that going back is quick.
const CHECK = 2000;
// Faces room is made for at once; more is made when needed.
const FACES = 60000;

// The cell side that keeps a part to about this many cells along its largest
// side, from the steps a ruler has.
export function displayCell(extent) {
  const wanted = Math.max(extent, 10) / 96;
  const steps = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  return steps.find((step) => step >= wanted) || 10;
}

export class StockCells {
  // box: the stock in work coordinates ({ min, max, shape, center, diameter
  // }). shape: the tool as toolShape has it. cell: millimetres.
  constructor(box, shape, cell) {
    this.box = box;
    this.h = cell;
    this.x0 = box.min[0];
    this.y0 = box.min[1];
    this.z0 = box.min[2];
    this.nx = Math.max(1, Math.ceil((box.max[0] - box.min[0]) / cell));
    this.ny = Math.max(1, Math.ceil((box.max[1] - box.min[1]) / cell));
    this.nz = Math.max(1, Math.ceil((box.max[2] - box.min[2]) / cell));
    this.cells = new Uint8Array(this.nx * this.ny * this.nz);
    this.hidden = new Uint8Array(this.cells.length);
    this.saved = new Map();
    this.rows = null;
    this.at = 0;
    this.dirty = true;
    // The cutting end alone: the shank and the holder cut nothing.
    this.parts = shape ? shape.primitives.filter((p) => p.part !== 4) : [];
    this.length = shape ? shape.info[2] : 0;
    this.radius = shape ? shape.info[3] : 0;
    this.limit = 0;
    this.quads = 0;
  }

  whole() {
    const { nx, ny, nz, cells, h, box } = this;
    const radius = box.shape === "cylinder" && box.diameter ? box.diameter / 2 : 0;
    for (let k = 0; k < nz; k += 1) {
      for (let j = 0; j < ny; j += 1) {
        const y = this.y0 + (j + 0.5) * h - box.center[1];
        for (let i = 0; i < nx; i += 1) {
          const x = this.x0 + (i + 0.5) * h - box.center[0];
          cells[(k * ny + j) * nx + i] = radius && x * x + y * y > radius * radius ? 0 : 1;
        }
      }
    }
    this.dirty = true;
  }

  // For each cell, the share of it that is material in the engine's cells
  // ({ nx ny nz x0 y0 z0 h, cells }), which are finer.
  shares(fine) {
    const total = new Uint32Array(this.cells.length);
    const full = new Uint32Array(this.cells.length);
    const { nx, ny, nz, h } = fine;
    const cells = fine.cells;
    const step = this.h;
    for (let k = 0; k < nz; k += 1) {
      const z = fine.z0 + (k + 0.5) * h;
      const level = Math.min(this.nz - 1, Math.max(0, Math.floor((z - this.z0) / step)));
      for (let j = 0; j < ny; j += 1) {
        const y = fine.y0 + (j + 0.5) * h;
        const row = Math.min(this.ny - 1, Math.max(0, Math.floor((y - this.y0) / step)));
        const base = (level * this.ny + row) * this.nx;
        let at = (k * ny + j) * nx;
        for (let i = 0; i < nx; i += 1, at += 1) {
          const x = fine.x0 + (i + 0.5) * h;
          const column = Math.min(this.nx - 1, Math.max(0, Math.floor((x - this.x0) / step)));
          total[base + column] += 1;
          if (cells[at]) full[base + column] += 1;
        }
      }
    }
    const share = new Float32Array(this.cells.length);
    for (let at = 0; at < share.length; at += 1) share[at] = total[at] ? full[at] / total[at] : 0;
    return share;
  }

  // Material where the engine's cells have at least half of the cell.
  adopt(fine) {
    const share = this.shares(fine);
    for (let at = 0; at < this.cells.length; at += 1) this.cells[at] = share[at] >= 0.5 ? 1 : 0;
    this.dirty = true;
  }

  // The cells left out of the drawing: those straddling the finished surface
  // (part of them is the part, part air no operation fills), and those
  // inside it. Stock left standing at the end, the underside a set-up cannot
  // reach, is all material next to air and stays drawn.
  conceal(fine) {
    const share = this.shares(fine);
    const { nx, ny, nz } = this;
    const part = (i, j, k) => (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz ? 0 : share[(k * ny + j) * nx + i]);
    for (let k = 0; k < nz; k += 1) {
      for (let j = 0; j < ny; j += 1) {
        for (let i = 0; i < nx; i += 1) {
          const at = (k * ny + j) * nx + i;
          if (share[at] < 0.1) continue;
          const inside = part(i - 1, j, k) >= 0.1 && part(i + 1, j, k) >= 0.1 && part(i, j - 1, k) >= 0.1 && part(i, j + 1, k) >= 0.1 && part(i, j, k - 1) >= 0.1 && part(i, j, k + 1) >= 0.1;
          this.hidden[at] = share[at] < 0.98 || inside ? 1 : 0;
        }
      }
    }
    this.dirty = true;
  }

  // What the toolpath is, for sweeping.
  follow(rows) {
    this.rows = rows;
    this.saved = new Map([[0, this.cells.slice()]]);
    this.at = 0;
    this.part = 0;
  }

  // Empties the cells whose centres lie inside the cutting end at a pose.
  carve(x, y, z, a0, a1, a2) {
    const { nx, ny, nz, h, cells } = this;
    const length = this.length;
    const radius = this.radius;
    if (!this.parts.length || !length) return;
    const axis = [a0, a1, a2];
    const tip = [x, y, z];
    const origin = [this.x0, this.y0, this.z0];
    const size = [nx, ny, nz];
    const low = [0, 0, 0];
    const high = [0, 0, 0];
    for (let e = 0; e < 3; e += 1) {
      const centre = tip[e] + 0.5 * length * axis[e];
      const half = 0.5 * length * Math.abs(axis[e]) + radius * Math.sqrt(Math.max(0, 1 - axis[e] * axis[e])) + h;
      low[e] = Math.max(0, Math.floor((centre - half - origin[e]) / h));
      high[e] = Math.min(size[e] - 1, Math.floor((centre + half - origin[e]) / h));
    }
    const help = Math.abs(a2) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const u = [help[1] * a2 - help[2] * a1, help[2] * a0 - help[0] * a2, help[0] * a1 - help[1] * a0];
    const norm = Math.hypot(u[0], u[1], u[2]) || 1;
    const v = [a1 * u[2] / norm - a2 * u[1] / norm, a2 * u[0] / norm - a0 * u[2] / norm, a0 * u[1] / norm - a1 * u[0] / norm];
    const parts = this.parts;
    const radius2 = radius * radius;
    for (let k = low[2]; k <= high[2]; k += 1) {
      const qz = origin[2] + (k + 0.5) * h - z;
      for (let j = low[1]; j <= high[1]; j += 1) {
        const qy = origin[1] + (j + 0.5) * h - y;
        let cell = (k * ny + j) * nx + low[0];
        for (let i = low[0]; i <= high[0]; i += 1, cell += 1) {
          if (!cells[cell]) continue;
          const qx = origin[0] + (i + 0.5) * h - x;
          const along = qx * a0 + qy * a1 + qz * a2;
          if (along < 0 || along > length) continue;
          const rx = qx - a0 * along;
          const ry = qy - a1 * along;
          const rz = qz - a2 * along;
          const sideways = rx * rx + ry * ry + rz * rz;
          if (sideways > radius2) continue;
          let inside = false;
          for (const p of parts) {
            if (p.kind === 0) {
              const turn = Math.cos(p.phase);
              const other = Math.sin(p.phase);
              const cx = a0 * p.h0 + (u[0] * turn + v[0] * other) * p.ring;
              const cy = a1 * p.h0 + (u[1] * turn + v[1] * other) * p.ring;
              const cz = a2 * p.h0 + (u[2] * turn + v[2] * other) * p.ring;
              const dx = qx - cx;
              const dy = qy - cy;
              const dz = qz - cz;
              if (dx * dx + dy * dy + dz * dz <= p.r0 * p.r0) {
                inside = true;
                break;
              }
            } else {
              if (along < p.h0 || along > p.h1) continue;
              const r = p.h1 > p.h0 ? p.r0 + ((p.r1 - p.r0) * (along - p.h0)) / (p.h1 - p.h0) : Math.max(p.r0, p.r1);
              if (sideways <= r * r) {
                inside = true;
                break;
              }
            }
          }
          if (inside) cells[cell] = 0;
        }
      }
    }
  }

  // Cuts the moves from point `from` up to point `to` into the cells: every
  // move but a rapid, swept between its points. Of the last move only the
  // share `part` is cut.
  sweep(from, to, part = 1) {
    const rows = this.rows;
    if (!rows) return;
    const step = 0.45 * this.h;
    for (let k = Math.max(1, from + 1); k <= to; k += 1) {
      if (rows[k * 10 + 9] === 2) continue;
      const a = (k - 1) * 10;
      const b = k * 10;
      const length = Math.hypot(rows[b] - rows[a], rows[b + 1] - rows[a + 1], rows[b + 2] - rows[a + 2]);
      const share = k === to ? part : 1;
      const count = Math.max(1, Math.ceil((length * share) / step));
      for (let s = 1; s <= count; s += 1) {
        const t = (share * s) / count;
        const i = rows[a + 3] + (rows[b + 3] - rows[a + 3]) * t;
        const j = rows[a + 4] + (rows[b + 4] - rows[a + 4]) * t;
        const l = rows[a + 5] + (rows[b + 5] - rows[a + 5]) * t;
        const norm = Math.hypot(i, j, l) || 1;
        this.carve(rows[a] + (rows[b] - rows[a]) * t, rows[a + 1] + (rows[b + 1] - rows[a + 1]) * t, rows[a + 2] + (rows[b + 2] - rows[a + 2]) * t, i / norm, j / norm, l / norm);
      }
    }
    this.dirty = true;
  }

  // Brings the cells to where the toolpath stands at point `index`, and the
  // share `part` of the move after it, which the tool is on.
  seek(index, part = 0) {
    const end = this.rows ? this.rows.length / 10 - 1 : 0;
    index = Math.max(0, Math.min(index, end));
    // Behind what has been cut, of the move the tool is on too.
    if (index < this.at || (index === this.at && part < this.part)) {
      let back = 0;
      for (const at of this.saved.keys()) if (at <= index && at > back) back = at;
      this.cells.set(this.saved.get(back));
      this.at = back;
      this.dirty = true;
    }
    if (index > this.at) {
      // States saved every CHECK points along the way.
      let start = this.at;
      for (let at = (Math.floor(start / CHECK) + 1) * CHECK; at <= index; at += CHECK) {
        this.sweep(start, at);
        this.saved.set(at, this.cells.slice());
        start = at;
      }
      this.sweep(start, index);
      this.at = index;
    }
    if (part > 0 && index < end) this.sweep(index, index + 1, part);
    this.part = part;
  }

  // The faces between material and air, into arrays a mesh can draw: four
  // corners and a normal each, and six indices. Room is made for more when
  // what is there does not hold them all.
  faces() {
    if (!this.dirty && this.positions) return;
    this.dirty = false;
    if (!this.positions) this.room(FACES);
    const { nx, ny, nz, h, cells, hidden } = this;
    const x0 = this.x0;
    const y0 = this.y0;
    const z0 = this.z0;
    const positions = this.positions;
    const normals = this.normals;
    const indices = this.indices;
    // The four corners of each face, and its normal, as it comes.
    const corners = [
      [[0, 0, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1]],
      [[1, 0, 0], [1, 0, 1], [1, 1, 1], [1, 1, 0]],
      [[0, 0, 0], [0, 0, 1], [1, 0, 1], [1, 0, 0]],
      [[0, 1, 0], [1, 1, 0], [1, 1, 1], [0, 1, 1]],
      [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
      [[0, 0, 1], [0, 1, 1], [1, 1, 1], [1, 0, 1]],
    ];
    const ways = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]];
    let quads = 0;
    const limit = this.limit;
    for (let k = 0; k < nz && quads < limit; k += 1) {
      for (let j = 0; j < ny && quads < limit; j += 1) {
        for (let i = 0; i < nx && quads < limit; i += 1) {
          const at = (k * ny + j) * nx + i;
          if (!cells[at] || hidden[at]) continue;
          for (let face = 0; face < 6 && quads < limit; face += 1) {
            const [di, dj, dk] = ways[face];
            const ni = i + di;
            const nj = j + dj;
            const nk = k + dk;
            if (ni >= 0 && nj >= 0 && nk >= 0 && ni < nx && nj < ny && nk < nz) {
              const other = (nk * ny + nj) * nx + ni;
              if (cells[other] && !hidden[other]) continue;
            }
            const base = quads * 4;
            const [dx, dy, dz] = ways[face];
            for (let corner = 0; corner < 4; corner += 1) {
              const [ci, cj, ck] = corners[face][corner];
              const vertex = (base + corner) * 3;
              positions[vertex] = x0 + (i + ci) * h;
              positions[vertex + 1] = y0 + (j + cj) * h;
              positions[vertex + 2] = z0 + (k + ck) * h;
              normals[vertex] = dx;
              normals[vertex + 1] = dy;
              normals[vertex + 2] = dz;
            }
            const index = quads * 6;
            indices[index] = base;
            indices[index + 1] = base + 2;
            indices[index + 2] = base + 1;
            indices[index + 3] = base;
            indices[index + 4] = base + 3;
            indices[index + 5] = base + 2;
            quads += 1;
          }
        }
      }
    }
    this.quads = quads;
    this.count = quads * 6;
    // Not enough room for all of it: make more, and go again.
    if (quads >= limit) {
      this.room(limit * 2);
      this.faces();
    }
  }

  // Room for quads faces.
  room(quads) {
    this.limit = quads;
    this.positions = new Float32Array(quads * 4 * 3);
    this.normals = new Float32Array(quads * 4 * 3);
    this.indices = quads * 4 > 65535 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6);
    this.count = 0;
    this.dirty = true;
    if (this.mesh) this.wire(this.mesh);
  }

  // Gives a three.js geometry the arrays to draw, as they are.
  wire(geometry) {
    this.mesh = geometry;
    geometry.setAttribute("position", new THREE.BufferAttribute(this.positions, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(this.normals, 3));
    geometry.setIndex(new THREE.BufferAttribute(this.indices, 1));
  }

  // After faces(): what the geometry should draw.
  publish() {
    if (!this.mesh) return;
    const geometry = this.mesh;
    // Room was made for more while drawing: the arrays changed under it.
    if (geometry.attributes.position.array !== this.positions) this.wire(geometry);
    geometry.setDrawRange(0, this.count);
    geometry.attributes.position.needsUpdate = true;
    geometry.attributes.normal.needsUpdate = true;
    if (geometry.index) geometry.index.needsUpdate = true;
  }
}

