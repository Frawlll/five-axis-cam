// Model loading. A mesh is a triangle soup: 9 floats per triangle (x, y, z of
// each corner). All functions work on Float32Array and return new arrays
// rather than changing their input.

import { rotate, UP, rad } from "./vec.mjs";

export const STL = ".stl";
export const OBJ = ".obj";

export function looksLikeName(path, extension) {
  return path.toLowerCase().endsWith(extension);
}

// Binary or ASCII STL.
export function parseStl(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 84) throw new Error("The STL file is too short to be a model.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  if (84 + count * 50 === bytes.length && count > 0) return readBinaryStl(bytes, count);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (!/^\s*solid/i.test(text) || !/facet/i.test(text)) {
    throw new Error("The STL file is not a valid binary or ASCII STL.");
  }
  return readAsciiStl(text);
}

function readBinaryStl(bytes, count) {
  const positions = new Float32Array(count * 9);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let t = 0; t < count; t += 1) {
    const at = 84 + t * 50 + 12;
    const row = t * 9;
    for (let k = 0; k < 9; k += 1) positions[row + k] = view.getFloat32(at + k * 4, true);
  }
  return positions;
}

function readAsciiStl(text) {
  const pattern = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  const values = [];
  let match;
  while ((match = pattern.exec(text))) values.push(+match[1], +match[2], +match[3]);
  if (values.length < 9 || values.length % 9 !== 0) {
    throw new Error("The ASCII STL does not hold complete triangles.");
  }
  return Float32Array.from(values);
}

// Triangle OBJ. Faces with more corners are fanned.
export function parseObj(text) {
  const vertices = [];
  const positions = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // v x y z, with an optional w; "vt", "vn" and the like are skipped.
    if (parts[0] === "v" && parts.length >= 4) {
      const vertex = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
      if (!vertex.every(Number.isFinite)) throw new Error(`The OBJ vertex "${line.trim()}" is not three numbers.`);
      vertices.push(vertex);
    } else if (parts[0] === "f" && parts.length >= 4) {
      const corners = parts.slice(1).map((token) => {
        const index = Number.parseInt(token.split("/")[0], 10);
        return index < 0 ? vertices.length + index : index - 1;
      });
      for (let k = 1; k + 1 < corners.length; k += 1) {
        for (const index of [corners[0], corners[k], corners[k + 1]]) {
          const vertex = vertices[index];
          if (!vertex) throw new Error("The OBJ refers to a vertex that does not exist.");
          positions.push(vertex[0], vertex[1], vertex[2]);
        }
      }
    }
  }
  if (!positions.length) throw new Error("The OBJ file has no triangles.");
  return Float32Array.from(positions);
}

export function loadModel(path, buffer) {
  const positions = looksLikeName(path, OBJ) ? parseObj(String(buffer)) : parseStl(buffer);
  return { positions, triangles: positions.length / 9 };
}

export function bounds(positions) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let k = 0; k < positions.length; k += 3) {
    const x = positions[k];
    const y = positions[k + 1];
    const z = positions[k + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) throw new Error("The model has no vertices.");
  const min = [minX, minY, minZ];
  const max = [maxX, maxY, maxZ];
  const center = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
  // How far the model's points reach from its centre in X and Y: what round
  // stock centred on it has to be at least as wide as. Usually well inside
  // the box's corners, which say nothing about a round part.
  let footprint = 0;
  for (let k = 0; k < positions.length; k += 3) {
    const d = Math.hypot(positions[k] - center[0], positions[k + 1] - center[1]);
    if (d > footprint) footprint = d;
  }
  return { min, max, size: [maxX - minX, maxY - minY, maxZ - minZ], center, footprint };
}

// Orientation of the model as designed. Each is a proper rotation taking the
// named model axis onto machine +Z.
const ORIENTATIONS = {
  Z: [0, 1, 2, 1, 1, 1],
  "-Z": [0, 1, 2, 1, -1, -1],
  Y: [0, 2, 1, 1, -1, 1],
  "-Y": [0, 2, 1, 1, 1, -1],
  X: [2, 1, 0, -1, 1, 1],
  "-X": [2, 1, 0, 1, 1, -1],
};

// `placement`: { up: "Z" | "Y" | "X" | "-Z" | "-Y" | "-X", turn: degrees about
// the model's up axis, scale: model units to millimetres }.
export function orient(positions, placement = {}) {
  const rule = ORIENTATIONS[placement.up || "Z"];
  if (!rule) throw new Error(`Unknown model orientation "${placement.up}".`);
  const scale = Number(placement.scale);
  if (!Number.isFinite(scale) || scale <= 0) throw new Error("Model scale must be a positive number.");
  const angle = rad(Number(placement.turn) || 0);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const out = new Float32Array(positions.length);
  for (let k = 0; k < positions.length; k += 3) {
    const a = positions[k + rule[0]] * rule[3];
    const b = positions[k + rule[1]] * rule[4];
    const up = positions[k + rule[2]] * rule[5];
    out[k] = (a * c - b * s) * scale;
    out[k + 1] = (a * s + b * c) * scale;
    out[k + 2] = up * scale;
  }
  return out;
}

// Shift so the lowest corner sits at the origin. Returns the shifted copy and
// the shift, which maps placed coordinates back to oriented ones.
export function placeOnTable(positions) {
  const { min } = bounds(positions);
  const out = new Float32Array(positions.length);
  for (let k = 0; k < positions.length; k += 3) {
    out[k] = positions[k] - min[0];
    out[k + 1] = positions[k + 1] - min[1];
    out[k + 2] = positions[k + 2] - min[2];
  }
  return { positions: out, shift: min };
}

export function translate(positions, offset) {
  const out = new Float32Array(positions.length);
  for (let k = 0; k < positions.length; k += 3) {
    out[k] = positions[k] + offset[0];
    out[k + 1] = positions[k + 1] + offset[1];
    out[k + 2] = positions[k + 2] + offset[2];
  }
  return out;
}

// Vertex normals welded across shared corners, returned per triangle corner
// (9 floats per triangle) with area weighting. Vertices closer than `weld`
// millimetres are treated as the same point. Across an edge where the
// surface is convex and the faces meet at more than `crease` degrees, each
// face keeps its own normal: a flat reads flat to its edge and a wall
// upright, where a corner's faces averaged together would lean by halfway
// between them over every triangle that reaches the edge. Where the surface
// is concave they are averaged however sharply they meet: the bisector is
// the way into a valley for a tool, when square to either wall its flank
// would be in the other. A face wound the other way from the faces about
// it, as meshes from scans have, is taken the way they face before it is
// compared.
export function vertexNormals(positions, weld = 1e-4, crease = 30) {
  const corners = positions.length / 3;
  const triangles = corners / 3;
  const qx = new Int32Array(corners);
  const qy = new Int32Array(corners);
  const qz = new Int32Array(corners);
  const inv = 1 / weld;
  for (let v = 0; v < corners; v += 1) {
    qx[v] = Math.round(positions[v * 3] * inv);
    qy[v] = Math.round(positions[v * 3 + 1] * inv);
    qz[v] = Math.round(positions[v * 3 + 2] * inv);
  }
  // Open-addressed hash of quantized corners; the slot holds corner + 1.
  let bits = 1;
  while (2 ** bits < corners * 2) bits += 1;
  const mask = 2 ** bits - 1;
  const table = new Int32Array(mask + 1);
  const root = new Int32Array(corners);
  for (let v = 0; v < corners; v += 1) {
    let slot = ((qx[v] * 73856093) ^ (qy[v] * 19349663) ^ (qz[v] * 83492791)) & mask;
    for (;;) {
      const held = table[slot];
      if (!held) {
        table[slot] = v + 1;
        root[v] = v;
        break;
      }
      const w = held - 1;
      if (qx[w] === qx[v] && qy[w] === qy[v] && qz[w] === qz[v]) {
        root[v] = root[w];
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  // Each face's area vector, which weighs it in the average, its way, and
  // its centre.
  const area = new Float64Array(triangles * 3);
  const unit = new Float32Array(triangles * 3);
  const centre = new Float64Array(triangles * 3);
  for (let t = 0; t < triangles; t += 1) {
    const a = t * 9;
    const e1x = positions[a + 3] - positions[a];
    const e1y = positions[a + 4] - positions[a + 1];
    const e1z = positions[a + 5] - positions[a + 2];
    const e2x = positions[a + 6] - positions[a];
    const e2y = positions[a + 7] - positions[a + 1];
    const e2z = positions[a + 8] - positions[a + 2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const length = Math.hypot(nx, ny, nz);
    area[t * 3] = nx;
    area[t * 3 + 1] = ny;
    area[t * 3 + 2] = nz;
    centre[t * 3] = (positions[a] + positions[a + 3] + positions[a + 6]) / 3;
    centre[t * 3 + 1] = (positions[a + 1] + positions[a + 4] + positions[a + 7]) / 3;
    centre[t * 3 + 2] = (positions[a + 2] + positions[a + 5] + positions[a + 8]) / 3;
    if (length > 0) {
      unit[t * 3] = nx / length;
      unit[t * 3 + 1] = ny / length;
      unit[t * 3 + 2] = nz / length;
    }
  }
  // The faces at each welded point, counted out into one flat list, and
  // their area added up: the way most of them face.
  const start = new Int32Array(corners + 1);
  const whole = new Float64Array(corners * 3);
  for (let t = 0; t < triangles; t += 1) {
    for (let v = 0; v < 3; v += 1) {
      const r = root[t * 3 + v] * 3;
      start[r / 3 + 1] += 1;
      whole[r] += area[t * 3];
      whole[r + 1] += area[t * 3 + 1];
      whole[r + 2] += area[t * 3 + 2];
    }
  }
  for (let v = 0; v < corners; v += 1) start[v + 1] += start[v];
  const fill = start.slice();
  const faces = new Int32Array(corners);
  for (let t = 0; t < triangles; t += 1) {
    for (let v = 0; v < 3; v += 1) faces[fill[root[t * 3 + v]]++] = t;
  }
  const smooth = Math.cos((Math.max(0, Math.min(180, crease)) * Math.PI) / 180);
  const out = new Float32Array(corners * 3);
  for (let v = 0; v < corners; v += 1) {
    const r = root[v] * 3;
    // Which way round each face at the point counts: with the most of its area.
    const way = (t) => (area[t * 3] * whole[r] + area[t * 3 + 1] * whole[r + 1] + area[t * 3 + 2] * whole[r + 2] < 0 ? -1 : 1);
    const own = Math.floor(v / 3);
    const turn = way(own);
    const ox = turn * unit[own * 3];
    const oy = turn * unit[own * 3 + 1];
    const oz = turn * unit[own * 3 + 2];
    // A face with no way of its own (no area) is averaged with all the rest, as it always was.
    const any = ox === 0 && oy === 0 && oz === 0;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let at = start[root[v]]; at < start[root[v] + 1]; at += 1) {
      const t = faces[at];
      const sign = way(t);
      const ux = sign * unit[t * 3];
      const uy = sign * unit[t * 3 + 1];
      const uz = sign * unit[t * 3 + 2];
      if (!any && ux * ox + uy * oy + uz * oz < smooth) {
        // Square across a convex edge: kept apart. A concave one, where the
        // other face's centre stands before this face and this face's
        // before the other, is averaged however sharp.
        const between = (centre[t * 3] - centre[own * 3]) * (ox - ux) + (centre[t * 3 + 1] - centre[own * 3 + 1]) * (oy - uy) + (centre[t * 3 + 2] - centre[own * 3 + 2]) * (oz - uz);
        if (!(between > 0)) continue;
      }
      sx += sign * area[t * 3];
      sy += sign * area[t * 3 + 1];
      sz += sign * area[t * 3 + 2];
    }
    const length = Math.hypot(sx, sy, sz);
    if (length > 0) {
      out[v * 3] = sx / length;
      out[v * 3 + 1] = sy / length;
      out[v * 3 + 2] = sz / length;
    } else {
      out[v * 3 + 2] = 1;
    }
  }
  return out;
}

export function rotateAbout(positions, axis, degrees) {
  if (!degrees) return positions;
  const out = new Float32Array(positions.length);
  for (let k = 0; k < positions.length; k += 3) {
    const p = rotate([positions[k], positions[k + 1], positions[k + 2]], axis, rad(degrees));
    out[k] = p[0];
    out[k + 1] = p[1];
    out[k + 2] = p[2];
  }
  return out;
}

export { UP };
