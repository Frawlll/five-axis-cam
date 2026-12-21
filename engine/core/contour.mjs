// Contours of a height lattice: marching squares, then the pieces are
// chained into polylines. Cells with no value count as below the level, so
// a contour closes along the edge of the data.

// Values are indexed j * nx + i at (x0 + i * dx, y0 + j * dy). Returns
// [{ points: [[x, y], ...], closed }].
export function contourLoops(values, nx, ny, x0, y0, dx, dy, level) {
  const finite = (i, j) => (i < 0 || j < 0 || i >= nx || j >= ny ? -Infinity : (Number.isFinite(values[j * nx + i]) ? values[j * nx + i] : -Infinity));
  const xAt = (i) => x0 + i * dx;
  const yAt = (j) => y0 + j * dy;
  // A crossing lives on one lattice edge; its id is 2 * node + 0 for the
  // edge towards +X and + 1 for the edge towards +Y. Each edge of a cell
  // belongs to one of its corner nodes, given here as an offset from the
  // corner where the edge starts.
  const ids = [
    [0, 0, 0],
    [0, 0, 1],
    [-1, 0, 0],
    [0, -1, 1],
  ];
  const nodes = new Map();
  const node = (id, x, y) => {
    if (!nodes.has(id)) nodes.set(id, { x, y, links: [] });
    return id;
  };
  const link = (a, b) => {
    nodes.get(a).links.push(b);
    nodes.get(b).links.push(a);
  };
  for (let j = 0; j < ny - 1; j += 1) {
    for (let i = 0; i < nx - 1; i += 1) {
      const v = [finite(i, j), finite(i + 1, j), finite(i + 1, j + 1), finite(i, j + 1)];
      const inside = v.map((value) => value > level);
      // Corners in order: (i,j) (i+1,j) (i+1,j+1) (i,j+1); edge k joins
      // corner k to corner k + 1.
      const cx = [i, i + 1, i + 1, i];
      const cy = [j, j, j + 1, j + 1];
      const crossings = [];
      for (let edge = 0; edge < 4; edge += 1) {
        const next = (edge + 1) % 4;
        if (inside[edge] === inside[next]) continue;
        let t;
        if (v[edge] === -Infinity) t = 0;
        else if (v[next] === -Infinity) t = 1;
        else t = (level - v[edge]) / (v[next] - v[edge]);
        t = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0.5));
        const [di, dj, kind] = ids[edge];
        const id = 2 * ((cy[edge] + dj) * nx + (cx[edge] + di)) + kind;
        crossings.push(node(id, xAt(cx[edge]) + t * (xAt(cx[next]) - xAt(cx[edge])), yAt(cy[edge]) + t * (yAt(cy[next]) - yAt(cy[edge]))));
      }
      if (crossings.length === 2) link(crossings[0], crossings[1]);
      else if (crossings.length === 4) {
        // Saddle: the cell centre decides which corners pair up.
        if ((v[0] + v[1] + v[2] + v[3]) / 4 > level) {
          link(crossings[0], crossings[1]);
          link(crossings[2], crossings[3]);
        } else {
          link(crossings[3], crossings[0]);
          link(crossings[1], crossings[2]);
        }
      }
    }
  }
  const used = new Set();
  const key = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const walk = (start) => {
    const points = [[nodes.get(start).x, nodes.get(start).y]];
    let current = start;
    let closed = false;
    for (let guard = 0; guard <= nodes.size; guard += 1) {
      const next = nodes.get(current).links.find((id) => !used.has(key(current, id)));
      if (next === undefined) break;
      used.add(key(current, next));
      if (next === start) {
        closed = true;
        break;
      }
      points.push([nodes.get(next).x, nodes.get(next).y]);
      current = next;
    }
    return { points, closed };
  };
  const loops = [];
  const ends = [...nodes.keys()].filter((id) => nodes.get(id).links.length !== 2);
  const middles = [...nodes.keys()].filter((id) => nodes.get(id).links.length === 2);
  for (const id of [...ends, ...middles]) {
    for (const other of nodes.get(id).links) {
      if (used.has(key(id, other))) continue;
      loops.push(walk(id));
      break;
    }
  }
  return loops.filter((loop) => loop.points.length >= 2);
}

// Points of a polyline every `spacing` along it. Closed loops go back to
// where they started.
export function resample(points, spacing, closed) {
  const source = closed ? [...points, points[0]] : points;
  // Less than a line to walk along.
  if (source.length < 2 || (closed && points.length < 2)) return [];
  const out = [source[0].slice()];
  let carry = 0;
  for (let k = 0; k + 1 < source.length; k += 1) {
    const a = source[k];
    const b = source[k + 1];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length < 1e-9) continue;
    let at = spacing - carry;
    let last = 0;
    while (at < length - 1e-9) {
      const t = at / length;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      last = at;
      at += spacing;
    }
    carry = last > 0 ? length - last : carry + length;
  }
  if (!closed) {
    const end = source[source.length - 1];
    const tail = out[out.length - 1];
    if (Math.hypot(end[0] - tail[0], end[1] - tail[1]) > 0.25 * spacing) out.push(end.slice());
    else tail[0] = end[0], tail[1] = end[1];
  }
  return out;
}

// Moving average along a polyline. The ends of an open line stay where
// they are; a closed loop wraps.
export function smooth(points, passes, closed) {
  if (!(passes > 0)) return points;
  let current = points;
  for (let pass = 0; pass < passes; pass += 1) {
    current = current.map((b, k) => {
      if (!closed && (k === 0 || k === current.length - 1)) return b.slice();
      const a = closed ? current[(k - 1 + current.length) % current.length] : current[Math.max(0, k - 1)];
      const c = closed ? current[(k + 1) % current.length] : current[Math.min(current.length - 1, k + 1)];
      return [(a[0] + 2 * b[0] + c[0]) / 4, (a[1] + 2 * b[1] + c[1]) / 4];
    });
  }
  return current;
}

// Length of a polyline; a closed loop counts the way back to its start.
export function length(points, closed = false) {
  let total = 0;
  for (let k = 1; k < points.length; k += 1) total += Math.hypot(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]);
  if (closed && points.length > 2) total += Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]);
  return total;
}
