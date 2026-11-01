"use strict";

// STL mesh for the independent CAM. Triangles stay in a grid so a
// vertical ray can find the top surface without testing every face.

(function (root) {
  function add(a, b) {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  }

  function scale(a, s) {
    return [a[0] * s, a[1] * s, a[2] * s];
  }

  function cross(a, b) {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0]
    ];
  }

  function len(a) {
    return Math.hypot(a[0], a[1], a[2]);
  }

  function norm(a) {
    const l = len(a);
    if (l < 1e-12) return null;
    return scale(a, 1 / l);
  }

  function boundsOf(triangles) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    triangles.forEach(function (tri) {
      [tri.a, tri.b, tri.c].forEach(function (p) {
        for (let i = 0; i < 3; i += 1) {
          if (p[i] < min[i]) min[i] = p[i];
          if (p[i] > max[i]) max[i] = p[i];
        }
      });
    });
    return { min: min, max: max };
  }

  function buildMesh(triangles, cellSize) {
    if (!triangles.length) {
      throw new Error("The model has no triangles.");
    }
    const bounds = boundsOf(triangles);
    const span = Math.max(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], 1);
    const cell = cellSize > 0 ? cellSize : Math.max(span / 40, 1);
    const grid = new Map();
    // Cell keys are packed integers, not strings: the collision sweep runs
    // millions of grid lookups per toolpath and string hashing dominated it.
    // Cells outside the packed range hold no triangles, so they fold onto a
    // key that is never stored.
    const CELL_SPAN = 2048;
    function key2(ix, iy) {
      if (ix < 0 || iy < 0 || ix >= CELL_SPAN || iy >= CELL_SPAN) return -1;
      return ix * CELL_SPAN + iy;
    }
    function key3(ix, iy, iz) {
      if (ix < 0 || iy < 0 || iz < 0 || ix >= CELL_SPAN || iy >= CELL_SPAN || iz >= CELL_SPAN) return -1;
      return (ix * CELL_SPAN + iy) * CELL_SPAN + iz;
    }
    function cellIndex(v, origin) {
      return Math.floor((v - origin) / cell);
    }
    triangles.forEach(function (tri, index) {
      const minX = Math.min(tri.a[0], tri.b[0], tri.c[0]);
      const maxX = Math.max(tri.a[0], tri.b[0], tri.c[0]);
      const minY = Math.min(tri.a[1], tri.b[1], tri.c[1]);
      const maxY = Math.max(tri.a[1], tri.b[1], tri.c[1]);
      const ix0 = cellIndex(minX, bounds.min[0]);
      const ix1 = cellIndex(maxX, bounds.min[0]);
      const iy0 = cellIndex(minY, bounds.min[1]);
      const iy1 = cellIndex(maxY, bounds.min[1]);
      for (let ix = ix0; ix <= ix1; ix += 1) {
        for (let iy = iy0; iy <= iy1; iy += 1) {
          const id = key2(ix, iy);
          let bucket = grid.get(id);
          if (!bucket) {
            bucket = [];
            grid.set(id, bucket);
          }
          bucket.push(index);
        }
      }
    });

    const grid3 = new Map();
    const columns3 = new Map();
    const bigTriangles = [];
    triangles.forEach(function (tri, index) {
      const minX = Math.min(tri.a[0], tri.b[0], tri.c[0]);
      const maxX = Math.max(tri.a[0], tri.b[0], tri.c[0]);
      const minY = Math.min(tri.a[1], tri.b[1], tri.c[1]);
      const maxY = Math.max(tri.a[1], tri.b[1], tri.c[1]);
      const minZ = Math.min(tri.a[2], tri.b[2], tri.c[2]);
      const maxZ = Math.max(tri.a[2], tri.b[2], tri.c[2]);
      const ix0 = cellIndex(minX, bounds.min[0]);
      const ix1 = cellIndex(maxX, bounds.min[0]);
      const iy0 = cellIndex(minY, bounds.min[1]);
      const iy1 = cellIndex(maxY, bounds.min[1]);
      const iz0 = cellIndex(minZ, bounds.min[2]);
      const iz1 = cellIndex(maxZ, bounds.min[2]);
      const cellCount = (ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (iz1 - iz0 + 1);
      if (!Number.isFinite(cellCount) || cellCount > 256) {
        bigTriangles.push(index);
      } else {
        for (let ix = ix0; ix <= ix1; ix += 1) {
          for (let iy = iy0; iy <= iy1; iy += 1) {
            const xy = key2(ix, iy);
            let column = columns3.get(xy);
            if (!column) {
              column = [];
              columns3.set(xy, column);
            }
            for (let iz = iz0; iz <= iz1; iz += 1) {
              const id = key3(ix, iy, iz);
              let bucket = grid3.get(id);
              if (!bucket) {
                bucket = [];
                grid3.set(id, bucket);
                column.push(iz, bucket);
              }
              bucket.push(index);
            }
          }
        }
      }
    });
    columns3.forEach(function (column) {
      const order = [];
      for (let i = 0; i < column.length; i += 2) order.push(i);
      order.sort(function (a, b) { return column[a] - column[b]; });
      const sorted = [];
      for (let i = 0; i < order.length; i += 1) {
        const at = order[i];
        sorted.push(column[at], column[at + 1]);
      }
      column.length = 0;
      for (let i = 0; i < sorted.length; i += 1) column.push(sorted[i]);
    });

    function raycast(x, y) {
      const ix = cellIndex(x, bounds.min[0]);
      const iy = cellIndex(y, bounds.min[1]);
      const bucket = grid.get(key2(ix, iy));
      if (!bucket) return null;
      let best = null;
      for (let i = 0; i < bucket.length; i += 1) {
        const tri = triangles[bucket[i]];
        const hit = hitTriangle(tri, x, y);
        if (!hit) continue;
        if (!best || hit.z > best.z) best = hit;
      }
      return best;
    }

    function raycastAlong(origin, direction, maxDistance) {
      const dir = norm(direction);
      if (!dir || !(maxDistance > 0)) return null;
      let ix = cellIndex(origin[0], bounds.min[0]);
      let iy = cellIndex(origin[1], bounds.min[1]);
      let iz = cellIndex(origin[2], bounds.min[2]);
      const stepX = dir[0] < 0 ? -1 : 1;
      const stepY = dir[1] < 0 ? -1 : 1;
      const stepZ = dir[2] < 0 ? -1 : 1;
      function boundaryT(index, step, value, min, component) {
        if (Math.abs(component) < 1e-12) return Infinity;
        const boundary = min + (step > 0 ? index + 1 : index) * cell;
        return (boundary - value) / component;
      }
      let tMaxX = boundaryT(ix, stepX, origin[0], bounds.min[0], dir[0]);
      let tMaxY = boundaryT(iy, stepY, origin[1], bounds.min[1], dir[1]);
      let tMaxZ = boundaryT(iz, stepZ, origin[2], bounds.min[2], dir[2]);
      const tDeltaX = Math.abs(dir[0]) < 1e-12 ? Infinity : cell / Math.abs(dir[0]);
      const tDeltaY = Math.abs(dir[1]) < 1e-12 ? Infinity : cell / Math.abs(dir[1]);
      const tDeltaZ = Math.abs(dir[2]) < 1e-12 ? Infinity : cell / Math.abs(dir[2]);
      let best = null;
      // Stamp dedup instead of a fresh Set per ray: sampling fires hundreds
      // of thousands of these on dense meshes, and the Set allocations
      // dominated the pass.
      const stamp = (raycastAlong.stamp = (raycastAlong.stamp || 0) + 1);
      const limit = Math.min(4000, Math.ceil(maxDistance / cell) + 8);
      for (let step = 0; step < limit; step += 1) {
        const bucket = grid3.get(key3(ix, iy, iz));
        if (bucket) {
          for (let i = 0; i < bucket.length; i += 1) {
            const tri = triangles[bucket[i]];
            if (tri._rs === stamp) continue;
            tri._rs = stamp;
            const hit = intersectTriangle(tri, origin, dir, maxDistance);
            if (hit && (!best || hit.t < best.t)) best = hit;
          }
        }
        const exit = Math.min(tMaxX, tMaxY, tMaxZ);
        if (best && best.t <= exit) break;
        if (exit > maxDistance) break;
        if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
          ix += stepX;
          tMaxX += tDeltaX;
        } else if (tMaxY <= tMaxZ) {
          iy += stepY;
          tMaxY += tDeltaY;
        } else {
          iz += stepZ;
          tMaxZ += tDeltaZ;
        }
      }
      for (let i = 0; i < bigTriangles.length; i += 1) {
        const hit = intersectTriangle(triangles[bigTriangles[i]], origin, dir, maxDistance);
        if (hit && (!best || hit.t < best.t)) best = hit;
      }
      if (!best) return null;
      return { point: best.point, normal: best.normal, distance: best.t };
    }

    function trianglesNear(min, max) {
      const ix0 = cellIndex(min[0] - 1e-4, bounds.min[0]);
      const ix1 = cellIndex(max[0] + 1e-4, bounds.min[0]);
      const iy0 = cellIndex(min[1] - 1e-4, bounds.min[1]);
      const iy1 = cellIndex(max[1] + 1e-4, bounds.min[1]);
      const iz0 = cellIndex(min[2] - 1e-4, bounds.min[2]);
      const iz1 = cellIndex(max[2] + 1e-4, bounds.min[2]);
      const span = (ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (iz1 - iz0 + 1);
      const found = [];
      const stamp = (trianglesNear.stamp = (trianglesNear.stamp || 0) + 1);
      const boxMin = [min[0] - 1e-4, min[1] - 1e-4, min[2] - 1e-4];
      const boxMax = [max[0] + 1e-4, max[1] + 1e-4, max[2] + 1e-4];
      function hitsBox(tri) {
        let minX = tri.a[0];
        let maxX = tri.a[0];
        let minY = tri.a[1];
        let maxY = tri.a[1];
        let minZ = tri.a[2];
        let maxZ = tri.a[2];
        const verts = [tri.b, tri.c];
        for (let v = 0; v < verts.length; v += 1) {
          const p = verts[v];
          if (p[0] < minX) minX = p[0];
          else if (p[0] > maxX) maxX = p[0];
          if (p[1] < minY) minY = p[1];
          else if (p[1] > maxY) maxY = p[1];
          if (p[2] < minZ) minZ = p[2];
          else if (p[2] > maxZ) maxZ = p[2];
        }
        return maxX >= boxMin[0] && minX <= boxMax[0] &&
          maxY >= boxMin[1] && minY <= boxMax[1] &&
          maxZ >= boxMin[2] && minZ <= boxMax[2];
      }
      if (Number.isFinite(span) && span > 0 && span < 20000) {
        for (let ix = ix0; ix <= ix1; ix += 1) {
          for (let iy = iy0; iy <= iy1; iy += 1) {
            const column = columns3.get(key2(ix, iy));
            if (!column) continue;
            for (let n = 0; n < column.length; n += 2) {
              const iz = column[n];
              if (iz < iz0) continue;
              if (iz > iz1) break;
              const bucket = column[n + 1];
              for (let i = 0; i < bucket.length; i += 1) {
                const tri = triangles[bucket[i]];
                if (tri._near === stamp) continue;
                tri._near = stamp;
                found.push(tri);
              }
            }
          }
        }
      }
      for (let i = 0; i < bigTriangles.length; i += 1) {
        const tri = triangles[bigTriangles[i]];
        if (tri._near === stamp) continue;
        if (!hitsBox(tri)) continue;
        tri._near = stamp;
        found.push(tri);
      }
      return found;
    }

    // Bounding-volume hierarchy over triangle bounding spheres, built on
    // first use. Collision queries walk it as a capsule around the tool and
    // visit only the few triangles that can touch it, instead of every
    // surface triangle inside a query box.
    let bvh = null;
    function ensureBvh() {
      if (bvh) return;
      const items = new Array(triangles.length);
      for (let i = 0; i < triangles.length; i += 1) {
        const tri = triangles[i];
        const cx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
        const cy = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
        const cz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
        const ra = Math.hypot(tri.a[0] - cx, tri.a[1] - cy, tri.a[2] - cz);
        const rb = Math.hypot(tri.b[0] - cx, tri.b[1] - cy, tri.b[2] - cz);
        const rc = Math.hypot(tri.c[0] - cx, tri.c[1] - cy, tri.c[2] - cz);
        items[i] = { i: i, x: cx, y: cy, z: cz, r: Math.max(ra, rb, rc) };
      }
      const nodes = [];
      function build(lo, hi) {
        let minx = Infinity, miny = Infinity, minz = Infinity;
        let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
        for (let k = lo; k < hi; k += 1) {
          const it = items[k];
          if (it.x - it.r < minx) minx = it.x - it.r;
          if (it.y - it.r < miny) miny = it.y - it.r;
          if (it.z - it.r < minz) minz = it.z - it.r;
          if (it.x + it.r > maxx) maxx = it.x + it.r;
          if (it.y + it.r > maxy) maxy = it.y + it.r;
          if (it.z + it.r > maxz) maxz = it.z + it.r;
        }
        const cx = (minx + maxx) / 2;
        const cy = (miny + maxy) / 2;
        const cz = (minz + maxz) / 2;
        let r = 0;
        for (let k = lo; k < hi; k += 1) {
          const it = items[k];
          const d = Math.hypot(it.x - cx, it.y - cy, it.z - cz) + it.r;
          if (d > r) r = d;
        }
        const node = { lo: lo, hi: hi, a: -1, b: -1, x: cx, y: cy, z: cz, r: r };
        nodes.push(node);
        const id = nodes.length - 1;
        if (hi - lo <= 4) return id;
        const ex = maxx - minx;
        const ey = maxy - miny;
        const ez = maxz - minz;
        const axis = ex >= ey && ex >= ez ? 0 : (ey >= ez ? 1 : 2);
        const slice = items.slice(lo, hi);
        slice.sort(function (m, n) {
          if (axis === 0) return m.x - n.x;
          if (axis === 1) return m.y - n.y;
          return m.z - n.z;
        });
        for (let k = 0; k < slice.length; k += 1) items[lo + k] = slice[k];
        const mid = (lo + hi) >> 1;
        node.a = build(lo, mid);
        node.b = build(mid, hi);
        return id;
      }
      build(0, items.length);
      bvh = { nodes: nodes, items: items };
    }

    // Triangles whose bounding sphere reaches within `radius` of the segment
    // from `point` along unit `dir` for `length`. A conservative superset of
    // every triangle the segment's capsule can touch.
    function nearCapsule(point, dir, length, radius) {
      ensureBvh();
      const ux = dir[0], uy = dir[1], uz = dir[2];
      const reach = radius * radius;
      const out = [];
      const stack = [0];
      while (stack.length) {
        const node = bvh.nodes[stack.pop()];
        const rx = node.x - point[0];
        const ry = node.y - point[1];
        const rz = node.z - point[2];
        let t = rx * ux + ry * uy + rz * uz;
        if (t < 0) t = 0; else if (t > length) t = length;
        const dx = rx - ux * t;
        const dy = ry - uy * t;
        const dz = rz - uz * t;
        const pad = node.r + radius;
        if (dx * dx + dy * dy + dz * dz > pad * pad) continue;
        if (node.a < 0) {
          for (let k = node.lo; k < node.hi; k += 1) {
            const it = bvh.items[k];
            const ix = it.x - point[0];
            const iy = it.y - point[1];
            const iz = it.z - point[2];
            let tt = ix * ux + iy * uy + iz * uz;
            if (tt < 0) tt = 0; else if (tt > length) tt = length;
            const ex = ix - ux * tt;
            const ey = iy - uy * tt;
            const ez = iz - uz * tt;
            const hit = it.r + radius;
            if (ex * ex + ey * ey + ez * ez <= hit * hit) out.push(triangles[it.i]);
          }
        } else {
          stack.push(node.a, node.b);
        }
      }
      return out;
    }

    return {
      triangles: triangles,
      bounds: bounds,
      cell: cell,
      raycast: raycast,
      raycastAlong: raycastAlong,
      trianglesNear: trianglesNear,
      nearCapsule: nearCapsule
    };
  }

  function intersectTriangle(tri, origin, dir, maxT) {
    const e1 = [tri.b[0] - tri.a[0], tri.b[1] - tri.a[1], tri.b[2] - tri.a[2]];
    const e2 = [tri.c[0] - tri.a[0], tri.c[1] - tri.a[1], tri.c[2] - tri.a[2]];
    const px = dir[1] * e2[2] - dir[2] * e2[1];
    const py = dir[2] * e2[0] - dir[0] * e2[2];
    const pz = dir[0] * e2[1] - dir[1] * e2[0];
    const det = e1[0] * px + e1[1] * py + e1[2] * pz;
    if (Math.abs(det) < 1e-12) return null;
    const inv = 1 / det;
    const tx = origin[0] - tri.a[0];
    const ty = origin[1] - tri.a[1];
    const tz = origin[2] - tri.a[2];
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < -1e-5 || u > 1 + 1e-5) return null;
    const qx = ty * e1[2] - tz * e1[1];
    const qy = tz * e1[0] - tx * e1[2];
    const qz = tx * e1[1] - ty * e1[0];
    const v = (dir[0] * qx + dir[1] * qy + dir[2] * qz) * inv;
    if (v < -1e-5 || u + v > 1 + 1e-5) return null;
    const t = (e2[0] * qx + e2[1] * qy + e2[2] * qz) * inv;
    if (t < 1e-4 || t > maxT) return null;
    return {
      t: t,
      point: [origin[0] + dir[0] * t, origin[1] + dir[1] * t, origin[2] + dir[2] * t],
      normal: tri.n
    };
  }

  function hitTriangle(tri, x, y) {
    const ax = tri.a[0];
    const ay = tri.a[1];
    const bx = tri.b[0];
    const by = tri.b[1];
    const cx = tri.c[0];
    const cy = tri.c[1];
    const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(denom) < 1e-12) return null;
    const wa = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / denom;
    const wb = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / denom;
    const wc = 1 - wa - wb;
    if (wa < -1e-5 || wb < -1e-5 || wc < -1e-5) return null;
    const z = wa * tri.a[2] + wb * tri.b[2] + wc * tri.c[2];
    let normal = tri.n;
    if (!normal || normal[2] < 0) {
      normal = normal ? [-normal[0], -normal[1], -normal[2]] : [0, 0, 1];
    }
    return { point: [x, y, z], z: z, normal: normal };
  }

  function triangle(a, b, c) {
    const n = norm(cross(
      [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
      [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    ));
    return { a: a, b: b, c: c, n: n || [0, 0, 1] };
  }

  function parseBinary(view, count) {
    const triangles = [];
    let offset = 84;
    function f(at) {
      return view.getFloat32(at, true);
    }
    for (let i = 0; i < count; i += 1) {
      const n = [f(offset), f(offset + 4), f(offset + 8)];
      const a = [f(offset + 12), f(offset + 16), f(offset + 20)];
      const b = [f(offset + 24), f(offset + 28), f(offset + 32)];
      const c = [f(offset + 36), f(offset + 40), f(offset + 44)];
      const face = triangle(a, b, c);
      if (len(n) > 1e-8) face.n = norm(n);
      triangles.push(face);
      offset += 50;
    }
    return triangles;
  }

  function parseASCII(text) {
    const triangles = [];
    const vertex = /vertex\s+([+-eE\d.]+)\s+([+-eE\d.]+)\s+([+-eE\d.]+)/g;
    const chunks = text.split(/endfacet/i);
    chunks.forEach(function (chunk) {
      const points = [];
      let match;
      vertex.lastIndex = 0;
      while ((match = vertex.exec(chunk))) {
        points.push([Number(match[1]), Number(match[2]), Number(match[3])]);
      }
      if (points.length >= 3) triangles.push(triangle(points[0], points[1], points[2]));
    });
    return triangles;
  }

  function dataViewOf(data) {
    if (data instanceof ArrayBuffer) return new DataView(data);
    if (ArrayBuffer.isView(data)) {
      return new DataView(data.buffer, data.byteOffset, data.byteLength);
    }
    return null;
  }

  function textOf(data) {
    if (typeof data === "string") return data;
    if (typeof TextDecoder !== "undefined") {
      const view = dataViewOf(data);
      if (!view) return "";
      return new TextDecoder("utf-8").decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    }
    return "";
  }

  function parseSTL(data) {
    if (typeof data === "string") {
      const triangles = parseASCII(data);
      if (!triangles.length) throw new Error("No triangles found in that STL.");
      return buildMesh(triangles);
    }
    const view = dataViewOf(data);
    if (!view) throw new Error("STL data must be binary or text.");
    if (view.byteLength >= 84) {
      const count = view.getUint32(80, true);
      if (count > 0 && view.byteLength === 84 + count * 50) {
        return buildMesh(parseBinary(view, count));
      }
    }
    const triangles = parseASCII(textOf(data));
    if (!triangles.length) throw new Error("No triangles found in that STL.");
    return buildMesh(triangles);
  }

  function translate(mesh, delta) {
    if (Math.abs(delta[0]) < 1e-12 && Math.abs(delta[1]) < 1e-12 && Math.abs(delta[2]) < 1e-12) {
      return mesh;
    }
    const moved = mesh.triangles.map(function (tri) {
      return triangle(
        [tri.a[0] + delta[0], tri.a[1] + delta[1], tri.a[2] + delta[2]],
        [tri.b[0] + delta[0], tri.b[1] + delta[1], tri.b[2] + delta[2]],
        [tri.c[0] + delta[0], tri.c[1] + delta[1], tri.c[2] + delta[2]]
      );
    });
    return buildMesh(moved, mesh.cell);
  }

  function transformMesh(mesh, options) {
    const scale = options && Number.isFinite(options.scale) ? options.scale : 1;
    const up = options && options.up ? options.up : "z";
    const turn = ((options && options.turn) || 0) * Math.PI / 180;
    const cosine = Math.cos(turn);
    const sine = Math.sin(turn);
    if (!(scale > 0)) throw new Error("Scale must be a positive number.");
    function mapPoint(point) {
      let x = point[0] * scale;
      let y = point[1] * scale;
      let z = point[2] * scale;
      if (up === "y") {
        const nextY = -z;
        z = y;
        y = nextY;
      } else if (up === "-y") {
        const nextY = z;
        z = -y;
        y = nextY;
      } else if (up === "x") {
        const nextX = y;
        y = z;
        z = x;
        x = nextX;
      } else if (up === "-x") {
        const nextX = -y;
        y = z;
        z = -x;
        x = nextX;
      } else if (up === "-z") {
        y = -y;
        z = -z;
      }
      return [x * cosine - y * sine, x * sine + y * cosine, z];
    }
    const moved = mesh.triangles.map(function (tri) {
      return triangle(mapPoint(tri.a), mapPoint(tri.b), mapPoint(tri.c));
    });
    return buildMesh(moved, mesh.cell > 0 ? mesh.cell * scale : 0);
  }

  function placeOnTable(mesh) {
    const origin = mesh.bounds.min.slice();
    const placed = translate(mesh, [-origin[0], -origin[1], -origin[2]]);
    placed.origin = origin;
    return placed;
  }

  function sampleSurface(width, depth, zAt) {
    const columns = 24;
    const rows = 16;
    const triangles = [];
    function at(i, j) {
      const x = (width * i) / columns;
      const y = (depth * j) / rows;
      return [x, y, zAt(x, y)];
    }
    for (let j = 0; j < rows; j += 1) {
      for (let i = 0; i < columns; i += 1) {
        const p00 = at(i, j);
        const p10 = at(i + 1, j);
        const p01 = at(i, j + 1);
        const p11 = at(i + 1, j + 1);
        triangles.push(triangle(p00, p10, p11));
        triangles.push(triangle(p00, p11, p01));
      }
    }
    return buildMesh(triangles);
  }

  // Flat typed arrays for moving a mesh between the page and a worker.
  // Structured clone of one object per triangle is slow on real STLs.
  function meshArrays(mesh) {
    const count = mesh.triangles.length;
    // Float32 halves the transfer size between workers; at G-code's three
    // decimals the nanometre-scale rounding is invisible, and every path
    // (single- or multi-core) uses the same arrays so results stay identical.
    const positions = new Float32Array(count * 9);
    const normals = new Float32Array(count * 9);
    for (let i = 0; i < count; i += 1) {
      const tri = mesh.triangles[i];
      const at = i * 9;
      positions[at] = tri.a[0]; positions[at + 1] = tri.a[1]; positions[at + 2] = tri.a[2];
      positions[at + 3] = tri.b[0]; positions[at + 4] = tri.b[1]; positions[at + 5] = tri.b[2];
      positions[at + 6] = tri.c[0]; positions[at + 7] = tri.c[1]; positions[at + 8] = tri.c[2];
      for (let k = 0; k < 3; k += 1) {
        normals[at + k * 3] = tri.n ? tri.n[0] : 0;
        normals[at + k * 3 + 1] = tri.n ? tri.n[1] : 0;
        normals[at + k * 3 + 2] = tri.n ? tri.n[2] : 1;
      }
    }
    return { count: count, positions: positions, normals: normals, cell: mesh.cell || 0 };
  }

  function buildMeshFromArrays(arrays) {
    const count = arrays.count;
    const positions = arrays.positions;
    const normals = arrays.normals;
    const triangles = [];
    for (let i = 0; i < count; i += 1) {
      const at = i * 9;
      const face = triangle(
        [positions[at], positions[at + 1], positions[at + 2]],
        [positions[at + 3], positions[at + 4], positions[at + 5]],
        [positions[at + 6], positions[at + 7], positions[at + 8]]
      );
      const n = [normals[at], normals[at + 1], normals[at + 2]];
      if (Math.hypot(n[0], n[1], n[2]) > 1e-8) face.n = norm(n);
      triangles.push(face);
    }
    return buildMesh(triangles, arrays.cell > 0 ? arrays.cell : 0);
  }

  const api = {
    add: add,
    triangle: triangle,
    buildMesh: buildMesh,
    meshArrays: meshArrays,
    buildMeshFromArrays: buildMeshFromArrays,
    parseSTL: parseSTL,
    translate: translate,
    transformMesh: transformMesh,
    placeOnTable: placeOnTable,
    sampleSurface: sampleSurface
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CamSTL = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
