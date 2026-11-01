"use strict";

// Independent 5-axis CAM core. BC trunnion, TCP mode:
// spindle is machine +Z; B rotates about Y, C about Z.
// i = sin(B) * cos(C), j = sin(B) * sin(C), k = cos(B)
// Programmed XYZ is the tool tip in the workpiece. Linear axes are X, Y, Z.

(function (root) {
  function add(a, b) {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  }

  function sub(a, b) {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  }

  function scale(a, s) {
    return [a[0] * s, a[1] * s, a[2] * s];
  }

  function dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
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
    if (l < 1e-12) {
      return null;
    }
    return scale(a, 1 / l);
  }

  function deg(rad) {
    return (rad * 180) / Math.PI;
  }

  function rad(degrees) {
    return (degrees * Math.PI) / 180;
  }

  function unwrap(previous, next) {
    if (previous == null || !Number.isFinite(previous)) {
      return next;
    }
    let delta = next - previous;
    while (delta > 180) delta -= 360;
    while (delta < -180) delta += 360;
    return previous + delta;
  }

  function forwardBC(bDeg, cDeg) {
    const b = rad(bDeg);
    const c = rad(cDeg);
    return norm([
      Math.sin(b) * Math.cos(c),
      Math.sin(b) * Math.sin(c),
      Math.cos(b)
    ]);
  }

  // Workpiece point swung about the trunnion center. `pivot` is that center
  // in work coordinates at B0 C0. A zero pivot spins about the work origin.
  function pivotPoint(point, pivot, bDeg, cDeg) {
    const center = [
      Number(pivot && pivot[0]) || 0,
      Number(pivot && pivot[1]) || 0,
      Number(pivot && pivot[2]) || 0
    ];
    const relative = [point[0] - center[0], point[1] - center[1], point[2] - center[2]];
    const spun = tablePoint(relative, bDeg, cDeg);
    return [spun[0] + center[0], spun[1] + center[1], spun[2] + center[2]];
  }

  // Table trunnion: the tool stays on machine +Z. B about Y and C about Z
  // spin the workpiece about the build-plate origin.
  function tablePoint(point, bDeg, cDeg) {
    const c = rad(-(cDeg || 0));
    const b = rad(-(bDeg || 0));
    const cc = Math.cos(c);
    const sc = Math.sin(c);
    const cb = Math.cos(b);
    const sb = Math.sin(b);
    const x1 = cc * point[0] - sc * point[1];
    const y1 = sc * point[0] + cc * point[1];
    const z1 = point[2];
    return [cb * x1 + sb * z1, y1, -sb * x1 + cb * z1];
  }

  function linkChoice(distance, params) {
    const stay = params && params.stayDown === true;
    const link = params && params.linking === true;
    if (!stay && !link) return "retract";
    const reach = Number(params.linkDistance);
    if (!(reach > 0) || distance > reach + 1e-6) return "retract";
    return stay ? "stay" : "link";
  }

  function linkLift(params) {
    const height = Number(params.linkHeight);
    return Number.isFinite(height) && height > 0 ? height : 1;
  }

  function solveBC(axis, previous) {
    const d = norm(axis);
    if (!d) {
      throw new Error("Tool axis must be a non-zero vector.");
    }
    const horiz = Math.hypot(d[0], d[1]);
    const b = deg(Math.atan2(horiz, d[2]));
    let c;
    if (horiz < 1e-8) {
      c = previous && Number.isFinite(previous.c) ? previous.c : 0;
    } else {
      c = deg(Math.atan2(d[1], d[0]));
    }
    const unwrapped = {
      b: unwrap(previous ? previous.b : null, b),
      c: unwrap(previous ? previous.c : null, c)
    };
    return { axis: d, b: unwrapped.b, c: unwrapped.c, singular: horiz < 1e-8 };
  }

  function requirePositive(value, name) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(name + " must be a positive number.");
    }
  }

  function requireNonNegative(value, name) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(name + " must be zero or a positive number.");
    }
  }

  function stlApi() {
    if (typeof require === "function") {
      return require("./stl.js");
    }
    return root.CamSTL;
  }

  function describeSetup(mesh, params) {
    if (!mesh || !mesh.bounds) {
      throw new Error("Load an STL model first.");
    }
    const bounds = mesh.bounds;
    const radialLeave = Number.isFinite(params.radialLeave) ? params.radialLeave : 0;
    const axialLeave = Number.isFinite(params.axialLeave) ? params.axialLeave : 0;
    requireNonNegative(radialLeave, "Radial stock to leave");
    requireNonNegative(axialLeave, "Axial stock to leave");
    let stockMin;
    let stockMax;
    let stockShape = "square";
    let stockDiameter = null;
    const below = Number.isFinite(params.stockBelow) ? params.stockBelow : 0;
    const centerX = (bounds.min[0] + bounds.max[0]) / 2;
    const centerY = (bounds.min[1] + bounds.max[1]) / 2;
    if (params.stockShape === "round") {
      requirePositive(params.stockDiameter, "Stock diameter");
      requirePositive(params.stockHeight, "Stock length");
      requireNonNegative(below, "Stock below the model");
      stockShape = "round";
      stockDiameter = params.stockDiameter;
      const radius = params.stockDiameter / 2;
      const halfX = (bounds.max[0] - bounds.min[0]) / 2;
      const halfY = (bounds.max[1] - bounds.min[1]) / 2;
      if (Math.hypot(halfX, halfY) > radius + 1e-4) {
        throw new Error("Round stock does not cover the model. Increase the diameter.");
      }
      stockMin = [centerX - radius, centerY - radius, bounds.min[2] - below];
      stockMax = [centerX + radius, centerY + radius, stockMin[2] + params.stockHeight];
    } else if (Number.isFinite(params.stockWidth) && Number.isFinite(params.stockDepth) && Number.isFinite(params.stockHeight)) {
      requirePositive(params.stockWidth, "Stock X");
      requirePositive(params.stockDepth, "Stock Y");
      requirePositive(params.stockHeight, "Stock Z");
      requireNonNegative(below, "Stock below the model");
      stockMin = [centerX - params.stockWidth / 2, centerY - params.stockDepth / 2, bounds.min[2] - below];
      stockMax = [stockMin[0] + params.stockWidth, stockMin[1] + params.stockDepth, stockMin[2] + params.stockHeight];
      if (stockMin[0] > bounds.min[0] + 1e-4 || stockMax[0] < bounds.max[0] - 1e-4 ||
          stockMin[1] > bounds.min[1] + 1e-4 || stockMax[1] < bounds.max[1] - 1e-4) {
        throw new Error("Square stock does not cover the model. Increase stock X or stock Y.");
      }
    } else {
      stockMin = bounds.min.slice();
      stockMax = bounds.max.slice();
    }
    if (stockMax[2] < bounds.max[2] - 1e-4) {
      throw new Error("Stock length does not cover the model. Increase the stock height or reduce the stock below the model.");
    }
    let origin;
    if (params.origin === "stock-min") {
      origin = stockMin.slice();
    } else if (params.origin === "stock-top-center") {
      origin = [(stockMin[0] + stockMax[0]) / 2, (stockMin[1] + stockMax[1]) / 2, stockMax[2]];
    } else if (params.origin === "stock-center-bottom") {
      origin = [(stockMin[0] + stockMax[0]) / 2, (stockMin[1] + stockMax[1]) / 2, stockMin[2]];
    } else if (params.origin === "model-top-center") {
      origin = [(bounds.min[0] + bounds.max[0]) / 2, (bounds.min[1] + bounds.max[1]) / 2, bounds.max[2]];
    } else if (params.origin === "model-center-bottom") {
      origin = [centerX, centerY, bounds.min[2]];
    } else {
      origin = bounds.min.slice();
    }
    function shift(point) {
      return [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];
    }
    // The chuck, collet closer, or jaw body the cutter must stay clear of.
    // Entered as a cylinder on the stock centerline; its top height is
    // measured from work Z0, so 0 puts the fixture face on the origin plane.
    const fixtureDiameter = Number(params.fixtureDiameter);
    let fixture = null;
    if (Number.isFinite(fixtureDiameter) && fixtureDiameter > 0) {
      const fixtureTop = Number.isFinite(params.fixtureTop) ? params.fixtureTop : 0;
      const fixtureHeight = Number.isFinite(params.fixtureHeight) && params.fixtureHeight > 0
        ? params.fixtureHeight
        : 80;
      fixture = {
        radius: fixtureDiameter / 2,
        top: fixtureTop,
        bottom: fixtureTop - fixtureHeight
      };
    }
    return {
      origin: origin,
      radialLeave: radialLeave,
      axialLeave: axialLeave,
      stock: {
        min: shift(stockMin),
        max: shift(stockMax),
        shape: stockShape,
        diameter: stockDiameter
      },
      model: { min: shift(bounds.min), max: shift(bounds.max) },
      fixture: fixture
    };
  }

  function prepare(mesh, params) {
    const setup = describeSetup(mesh, params);
    return {
      mesh: stlApi().translate(mesh, [-setup.origin[0], -setup.origin[1], -setup.origin[2]]),
      stock: setup.stock,
      model: setup.model,
      origin: setup.origin,
      radialLeave: setup.radialLeave,
      axialLeave: setup.axialLeave,
      fixture: setup.fixture
    };
  }

  function driveContact(point, normal, params) {
    const radial = Number.isFinite(params.radialLeave) ? params.radialLeave : 0;
    const axial = Number.isFinite(params.axialLeave) ? params.axialLeave : 0;
    return [
      point[0] + normal[0] * radial,
      point[1] + normal[1] * radial,
      point[2] + axial
    ];
  }

  // Z is up, matching the machine. Yaw spins around Z. Pitch 0 looks across
  // the table from the -Y side; positive pitch looks down toward a top view.
  function viewAxes(yaw, pitch) {
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    return {
      right: [cy, sy, 0],
      up: [-sy * sp, cy * sp, cp],
      forward: [-sy * cp, cy * cp, -sp]
    };
  }

  function panTarget(target, yaw, pitch, dx, dy, zoom) {
    const axes = viewAxes(yaw, pitch);
    const scale = 1 / zoom;
    return [
      target[0] - (axes.right[0] * dx - axes.up[0] * dy) * scale,
      target[1] - (axes.right[1] * dx - axes.up[1] * dy) * scale,
      target[2] - (axes.right[2] * dx - axes.up[2] * dy) * scale
    ];
  }

  function projectView(point, camera) {
    const shifted = [
      point[0] - camera.target[0],
      point[1] - camera.target[1],
      point[2] - camera.target[2]
    ];
    const axes = viewAxes(camera.yaw, camera.pitch);
    let x = 0;
    let y = 0;
    for (let axis = 0; axis < 3; axis += 1) {
      x += shifted[axis] * axes.right[axis];
      y += shifted[axis] * axes.up[axis];
    }
    return [
      camera.width / 2 + x * camera.zoom,
      camera.height / 2 - y * camera.zoom
    ];
  }

  function pushRetract(points, tip, axis, retract, previous) {
    const solved = solveBC(axis, previous);
    const up = add(tip, scale(solved.axis, retract));
    points.push({
      x: up[0], y: up[1], z: up[2],
      i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
      b: solved.b, c: solved.c, rapid: true
    });
    return solved;
  }

  function toolAxis(normal, feed, leadDeg, tiltDeg, fiveAxis) {
    const up = norm(normal) || [0, 0, 1];
    if (!fiveAxis) return [0, 0, 1];
    const lead = rad(leadDeg || 0);
    const tilt = rad(tiltDeg || 0);
    const tangent = norm(sub(feed, scale(up, dot(feed, up)))) || norm(cross(up, [0, 1, 0])) || [1, 0, 0];
    const side = norm(cross(up, tangent)) || [0, 1, 0];
    return norm(add(
      add(scale(up, Math.cos(lead) * Math.cos(tilt)), scale(tangent, Math.sin(lead))),
      scale(side, Math.sin(tilt))
    ));
  }

  function surfaceNormal(mesh, x, y, fallback, delta) {
    const east = mesh.raycast(x + delta, y);
    const west = mesh.raycast(x - delta, y);
    const north = mesh.raycast(x, y + delta);
    const south = mesh.raycast(x, y - delta);
    if (!east || !west || !north || !south) return fallback;
    const slopeX = (east.z - west.z) / (2 * delta);
    const slopeY = (north.z - south.z) / (2 * delta);
    const graded = norm([-slopeX, -slopeY, 1]);
    if (!graded || graded[2] <= 0) return fallback;
    return graded;
  }

  function pose(sample, normal, feed, params, radius, fiveAxis) {
    const contact = driveContact(sample, normal, params);
    const axis = toolAxis(normal, feed, params.leadDeg, params.tiltDeg, fiveAxis !== false);
    const center = add(contact, scale(normal, radius));
    return { tip: sub(center, scale(axis, radius)), axis: axis, contact: contact };
  }

  function pushCut(points, tip, axis, previous, contact, state) {
    const solved = solveBC(axis, previous);
    if (solved.singular) state.singularities += 1;
    points.push({
      x: tip[0], y: tip[1], z: tip[2],
      i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
      b: solved.b, c: solved.c, rapid: false,
      contact: contact
    });
    return solved;
  }

  function emitMove(points, from, to, previous, state) {
    const start = solveBC(from.axis, previous);
    const end = solveBC(to.axis, start);
    const steps = Math.min(36, Math.max(1, Math.ceil(Math.max(Math.abs(end.b - start.b), Math.abs(end.c - start.c)) / 5)));
    for (let step = 1; step <= steps; step += 1) {
      const t = step / steps;
      previous = pushCut(
        points,
        [
          from.tip[0] + (to.tip[0] - from.tip[0]) * t,
          from.tip[1] + (to.tip[1] - from.tip[1]) * t,
          from.tip[2] + (to.tip[2] - from.tip[2]) * t
        ],
        forwardBC(start.b + (end.b - start.b) * t, start.c + (end.c - start.c) * t),
        previous,
        [
          from.contact[0] + (to.contact[0] - from.contact[0]) * t,
          from.contact[1] + (to.contact[1] - from.contact[1]) * t,
          from.contact[2] + (to.contact[2] - from.contact[2]) * t
        ],
        state
      );
    }
    return previous;
  }

  function generateSurface(mesh, params) {
    if (!mesh || typeof mesh.raycast !== "function") {
      throw new Error("Load an STL model first.");
    }
    const stepover = params.stepover;
    const spacing = params.pointSpacing;
    const retract = params.retract;
    const radius = params.toolDiameter / 2;
    const fiveAxis = params.mode !== "3axis";
    requirePositive(stepover, "Stepover");
    requirePositive(spacing, "Point spacing");
    requirePositive(retract, "Retract");
    requirePositive(params.toolDiameter, "Tool diameter");
    requirePositive(params.feed, "Feed");
    requirePositive(params.spindle, "Spindle");
    const source = mesh;
    const prepared = prepare(mesh, params);
    mesh = prepared.mesh;

    const min = mesh.bounds.min;
    const max = mesh.bounds.max;
    const xCount = Math.max(2, Math.floor((max[0] - min[0]) / spacing) + 1);
    const yCount = Math.max(1, Math.floor((max[1] - min[1]) / stepover) + 1);
    const points = [];
    let previous = null;
    let lastCut = null;
    let singularities = 0;
    let skippedSteep = 0;
    let restSkipped = 0;
    const rows = [];
    let maxRoom = 0;

    for (let row = 0; row < yCount; row += 1) {
      const y = min[1] + (yCount === 1 ? 0 : (row / (yCount - 1)) * (max[1] - min[1]));
      const forward = row % 2 === 0;
      const hits = [];
      for (let col = 0; col < xCount; col += 1) {
        const index = forward ? col : xCount - 1 - col;
        const x = min[0] + (xCount === 1 ? 0 : (index / (xCount - 1)) * (max[0] - min[0]));
        const hit = mesh.raycast(x, y);
        if (!hit) continue;
        if (hit.normal[2] < 0.2) {
          skippedSteep += 1;
          hits.push(null);
          continue;
        }
        const sample = { x: x, y: y, point: hit.point, normal: hit.normal };
        let room;
        if (!fiveAxis) {
          const contact = driveContact(hit.point, hit.normal, params);
          const center = add(contact, scale(hit.normal, radius));
          room = prepared.stock.max[2] - (center[2] - radius);
        } else {
          room = distanceToStock(hit.point, hit.normal, prepared.stock) - leaveAlong(hit.normal, params);
        }
        room = applyRest(room, hit.normal, params);
        if (room == null) {
          restSkipped += 1;
          hits.push(null);
          continue;
        }
        sample.room = room;
        if (sample.room > maxRoom) maxRoom = sample.room;
        hits.push(sample);
      }
      rows.push({ forward: forward, hits: hits });
    }

    const flute = fluteLength(params);
    const alongTool = flute == null ? null : axisBite(params, flute);
    const offsets = finishShells(maxRoom, params, alongTool, flute, fiveAxis ? toolAlign(params) : 1);

    offsets.forEach(function (extra) {
      rows.forEach(function (row) {
        const forward = row.forward;
        const hits = [];
        row.hits.forEach(function (hit) {
          if (!hit) {
            hits.push(null);
            return;
          }
          if (extra > 0 && hit.room + 1e-6 < extra) {
            hits.push(null);
            return;
          }
          if (!(extra > 0)) {
            hits.push(hit);
            return;
          }
          const point = fiveAxis
            ? add(hit.point, scale(hit.normal, extra))
            : [hit.point[0], hit.point[1], hit.point[2] + extra];
          hits.push({ x: point[0], y: point[1], point: point, normal: hit.normal });
        });

        let segment = [];
        function flush() {
          if (segment.length < 2) {
            segment = [];
            return;
          }
          for (let i = 0; i < segment.length; i += 1) {
            const sample = segment[i];
            const next = segment[Math.min(segment.length - 1, i + 1)];
            const prev = segment[Math.max(0, i - 1)];
            const toward = i === segment.length - 1 ? prev : next;
            const feed = norm([
              toward.x - sample.x,
              toward.y - sample.y,
              toward.point[2] - sample.point[2]
            ]) || [forward ? 1 : -1, 0, 0];
            const axis = toolAxis(sample.normal, feed, params.leadDeg, params.tiltDeg, fiveAxis);
            const contact = driveContact(sample.point, sample.normal, params);
            const center = add(contact, scale(sample.normal, radius));
            const tip = sub(center, scale(axis, radius));
            const posed = { tip: tip, axis: axis, contact: contact };
            if (i === 0 && lastCut) {
              const state = { singularities: 0 };
              previous = appendLink(points, lastCut, posed, previous, state, params, retract);
              singularities += state.singularities;
              previous = solveBC(axis, previous);
            } else {
              const solved = solveBC(axis, previous);
              if (i === 0) {
                previous = pushRetract(points, tip, axis, retract, previous);
                if (previous.singular) singularities += 1;
              }
              if (solved.singular) singularities += 1;
              points.push({
                x: tip[0], y: tip[1], z: tip[2],
                i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
                b: solved.b, c: solved.c, rapid: false,
                contact: contact
              });
              previous = solved;
            }
            if (i === segment.length - 1) lastCut = posed;
          }
          segment = [];
        }

        hits.forEach(function (hit) {
          if (!hit) {
            flush();
            return;
          }
          segment.push(hit);
        });
        flush();
      });
    });

    if (!points.some(function (point) { return !point.rapid; })) {
      if (restSkipped > 0) throw new Error("The rest operation already finished the upward faces. Nothing is left to cut.");
      throw new Error("No toolpath. The STL has no upward-facing surface in this stepover.");
    }
    const toolpath = finishToolpath(fiveAxis ? "5-axis parallel finish" : "3-axis parallel finish", "ball", params, points, singularities);
    toolpath.tcp = fiveAxis;
    toolpath.stats.skippedSteep = skippedSteep;
    if (flute != null) {
      recordFlute(toolpath, params, alongTool);
      toolpath.stats.stepdowns = offsets.length;
    }
    if (restParams(params)) {
      recordRest(toolpath, params, restSkipped);
      toolpath.stats.stepdowns = offsets.length;
    }
    const builtPath = prependZClear(source, params, withSetup(toolpath, prepared, params));
    if (params.__skipAvoid) return builtPath;
    return avoidModel(mesh, builtPath, params);
  }

  // Marching squares over the top-surface heightfield. Nodes with no surface
  // above them count as below the level, so the contour follows the part
  // silhouette where the model ends. `resolve` places each edge crossing;
  // the default interpolates, callers can pass a sharper locator.
  // Returns [a, b] point pairs in XY.
  function contourSegments(level, nx, ny, xAt, yAt, heightAt, resolve) {
    const segments = [];
    function node(i, j) {
      const height = heightAt(i, j);
      return height == null ? -Infinity : height;
    }
    const place = resolve || function (ax, ay, az, bx, by, bz) {
      let t;
      if (az === -Infinity) t = 0;
      else if (bz === -Infinity) t = 1;
      else t = (level - az) / (bz - az);
      if (!(t > 0) || !(t < 1)) t = Math.min(1, Math.max(0, t));
      return [ax + (bx - ax) * t, ay + (by - ay) * t];
    };
    for (let j = 0; j < ny - 1; j += 1) {
      for (let i = 0; i < nx - 1; i += 1) {
        const x0 = xAt[i];
        const x1 = xAt[i + 1];
        const y0 = yAt[j];
        const y1 = yAt[j + 1];
        const v00 = node(i, j);
        const v10 = node(i + 1, j);
        const v11 = node(i + 1, j + 1);
        const v01 = node(i, j + 1);
        const b00 = v00 > level;
        const b10 = v10 > level;
        const b11 = v11 > level;
        const b01 = v01 > level;
        const crossings = [];
        if (b00 !== b10) crossings.push(place(x0, y0, v00, x1, y0, v10));
        if (b10 !== b11) crossings.push(place(x1, y0, v10, x1, y1, v11));
        if (b11 !== b01) crossings.push(place(x1, y1, v11, x0, y1, v01));
        if (b01 !== b00) crossings.push(place(x0, y1, v01, x0, y0, v00));
        if (crossings.length === 2) {
          segments.push([crossings[0], crossings[1]]);
        } else if (crossings.length === 4) {
          // Saddle cell: the center height decides which corners pair up.
          if ((v00 + v10 + v11 + v01) / 4 > level) {
            segments.push([crossings[0], crossings[1]]);
            segments.push([crossings[2], crossings[3]]);
          } else {
            segments.push([crossings[3], crossings[0]]);
            segments.push([crossings[1], crossings[2]]);
          }
        }
      }
    }
    return segments;
  }

  // Chain raw contour segments into open polylines by matching endpoints on a
  // 0.05 mm lattice. Shared cell edges give identical points, so the lattice
  // only has to absorb float noise.
  function chainSegments(segments) {
    function keyOf(point) {
      return Math.round(point[0] * 20) + "," + Math.round(point[1] * 20);
    }
    const ends = new Map();
    segments.forEach(function (segment, index) {
      [0, 1].forEach(function (end) {
        const key = keyOf(segment[end]);
        let list = ends.get(key);
        if (!list) {
          list = [];
          ends.set(key, list);
        }
        list.push({ segment: index, end: end });
      });
    });
    const used = segments.map(function () { return false; });
    const lines = [];
    segments.forEach(function (segment, index) {
      if (used[index]) return;
      used[index] = true;
      const line = [segment[0], segment[1]];
      // Extend off the tail, then off the head, each time claiming the
      // unused segment that shares the current endpoint key.
      for (let side = 0; side < 2; side += 1) {
        let walking = true;
        while (walking) {
          const point = side === 0 ? line[line.length - 1] : line[0];
          const candidates = ends.get(keyOf(point)) || [];
          walking = false;
          candidates.forEach(function (candidate) {
            if (used[candidate.segment] || walking) return;
            const other = segments[candidate.segment][candidate.end === 0 ? 1 : 0];
            used[candidate.segment] = true;
            if (side === 0) line.push(other);
            else line.unshift(other);
            walking = true;
          });
        }
      }
      if (line.length >= 2) lines.push(line);
    });
    return lines;
  }

  // Constant-Z contour finish for steep walls. The tool stays vertical, so B
  // and C hold zero and every contact rides a contour of the top surface.
  function generateWaterline(mesh, params) {
    if (!mesh || typeof mesh.raycast !== "function") {
      throw new Error("Load an STL model first.");
    }
    const stepdown = params.stepdown;
    const spacing = params.pointSpacing;
    const retract = params.retract;
    requirePositive(stepdown, "Stepdown");
    requirePositive(spacing, "Point spacing");
    requirePositive(retract, "Retract");
    requirePositive(params.toolDiameter, "Tool diameter");
    requirePositive(params.feed, "Feed");
    requirePositive(params.spindle, "Spindle");
    const radius = tipRadius(params);
    const source = mesh;
    const prepared = prepare(mesh, params);
    mesh = prepared.mesh;

    const gap = Math.max(spacing, stepdown);
    // Sample past the model to the stock edge plus a cell, so the silhouette
    // has empty nodes to cross. Contours live where the surface steps through
    // the level, including the boundary where the model ends.
    const domainX0 = Math.min(mesh.bounds.min[0], prepared.stock.min[0]) - spacing;
    const domainX1 = Math.max(mesh.bounds.max[0], prepared.stock.max[0]) + spacing;
    const domainY0 = Math.min(mesh.bounds.min[1], prepared.stock.min[1]) - spacing;
    const domainY1 = Math.max(mesh.bounds.max[1], prepared.stock.max[1]) + spacing;
    const xAt = [];
    const yAt = [];
    const nx = Math.max(3, Math.ceil((domainX1 - domainX0) / spacing) + 1);
    const ny = Math.max(3, Math.ceil((domainY1 - domainY0) / spacing) + 1);
    for (let i = 0; i < nx; i += 1) {
      xAt.push(domainX0 + (i / (nx - 1)) * (domainX1 - domainX0));
    }
    for (let j = 0; j < ny; j += 1) {
      yAt.push(domainY0 + (j / (ny - 1)) * (domainY1 - domainY0));
    }
    const heights = new Array(nx * ny);
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const hit = mesh.raycast(xAt[i], yAt[j]);
        heights[j * nx + i] = hit ? hit.z : null;
      }
    }
    function heightAt(i, j) {
      return heights[j * nx + i];
    }

    const top = mesh.bounds.max[2];
    const bottom = mesh.bounds.min[2];
    const levels = [];
    for (let level = top - stepdown * 0.5; level > bottom + 1e-6; level -= stepdown) {
      levels.push(level);
    }

    // Bisection along the sampling edge finds where the surface really steps
    // through the level, instead of the linear guess that drifts up to a full
    // spacing off a vertical wall.
    function surfaceZ(x, y) {
      const hit = mesh.raycast(x, y);
      return hit ? hit.z : null;
    }
    function resolveCross(ax, ay, az, bx, by, bz, level) {
      const aAbove = az > level;
      // `known` tracks the t where the surface is on the same side as node a,
      // `other` the t where it flipped. The crossing lies between them.
      let known = 0;
      let other = 1;
      for (let step = 0; step < 11; step += 1) {
        const mid = (known + other) / 2;
        const z = surfaceZ(ax + (bx - ax) * mid, ay + (by - ay) * mid);
        const above = z != null && z > level;
        if (above === aAbove) known = mid;
        else other = mid;
      }
      const t = (known + other) / 2;
      return [ax + (bx - ax) * t, ay + (by - ay) * t];
    }

    const points = [];
    let restSkipped = 0;
    let levelCount = 0;
    let lastTip = null;
    levels.forEach(function (level) {
      const segments = contourSegments(level, nx, ny, xAt, yAt, heightAt, function (ax, ay, az, bx, by, bz) {
        return resolveCross(ax, ay, az, bx, by, bz, level);
      });
      if (!segments.length) return;
      const lines = chainSegments(segments);
      if (!lines.length) return;
      // Greedy nearest ordering, alternating travel direction per contour.
      const remaining = lines.slice();
      const ordered = [];
      while (remaining.length) {
        let bestIndex = 0;
        let bestEnd = 1;
        let bestDistance = Infinity;
        if (lastTip) {
          remaining.forEach(function (line, index) {
            [0, line.length - 1].forEach(function (end) {
              const distance = Math.hypot(line[end][0] - lastTip[0], line[end][1] - lastTip[1]);
              if (distance < bestDistance) {
                bestDistance = distance;
                bestIndex = index;
                bestEnd = end;
              }
            });
          });
        }
        let line = remaining.splice(bestIndex, 1)[0];
        if (bestEnd === 0) line = line.slice().reverse();
        lastTip = line[line.length - 1];
        ordered.push(line);
      }
      let emitted = false;
      ordered.forEach(function (line) {
        const samples = [];
        let run = [];
        function flush() {
          if (run.length >= 2) {
            run.forEach(function (sample) { samples.push(sample); });
          }
          run = [];
        }
        line.forEach(function (point, index) {
          if (points.length + samples.length + run.length > 200000) {
            throw new Error("Point spacing is too fine for this model. Increase point spacing and generate again.");
          }
          // Near the silhouette the finite-difference normal loses a raycast
          // neighbor, so fall back to the contour tangent turned outward:
          // the side where the surface drops away is the side the tool is on.
          function outwardFallback() {
            const prev = line[Math.max(0, index - 1)];
            const next = line[Math.min(line.length - 1, index + 1)];
            let tx = next[0] - prev[0];
            let ty = next[1] - prev[1];
            const tl = Math.hypot(tx, ty) || 1;
            tx /= tl;
            ty /= tl;
            const first = [-ty, tx, 0];
            const second = [ty, -tx, 0];
            const eps = Math.max(spacing * 0.5, 0.5);
            const highA = mesh.raycast(point[0] + first[0] * eps, point[1] + first[1] * eps);
            const highB = mesh.raycast(point[0] + second[0] * eps, point[1] + second[1] * eps);
            const za = highA ? highA.z : -Infinity;
            const zb = highB ? highB.z : -Infinity;
            const flat = za <= zb ? first : second;
            return norm([flat[0], flat[1], 0.25]) || [flat[0], flat[1], 0];
          }
          let normal = surfaceNormal(mesh, point[0], point[1], null, spacing * 0.5);
          if (!normal) normal = outwardFallback();
          if (!normal) {
            flush();
            return;
          }
          const sample = { x: point[0], y: point[1], point: [point[0], point[1], level], normal: normal };
          if (restParams(params)) {
            const room = applyRest(
              distanceToStock(sample.point, normal, prepared.stock) - leaveAlong(normal, params),
              normal,
              params
            );
            if (room == null) {
              restSkipped += 1;
              flush();
              return;
            }
          }
          run.push(sample);
        });
        flush();
        if (samples.length < 2) return;
        const cuts = cutOrdered(samples, params, radius, retract, gap, false);
        cuts.points.forEach(function (point) { points.push(point); });
        emitted = true;
      });
      if (emitted) levelCount += 1;
    });

    if (!points.some(function (point) { return !point.rapid; })) {
      if (restSkipped > 0) throw new Error("The rest operation already finished these walls. Nothing is left to cut.");
      throw new Error("No waterline contours. The model has no steep walls at this stepdown.");
    }
    const toolpath = finishToolpath("waterline finish", params.toolType || "ball", params, points, 0);
    toolpath.tcp = false;
    toolpath.stats.levels = levelCount;
    // The vertical tool sits on the C singularity by design; C never moves.
    toolpath.stats.singularities = 0;
    if (restParams(params)) recordRest(toolpath, params, restSkipped);
    const builtPath = prependZClear(source, params, withSetup(toolpath, prepared, params));
    if (params.__skipAvoid) return builtPath;
    return avoidModel(mesh, builtPath, params);
  }

  function triangleSamples(tri, spacing) {
    const ab = Math.hypot(tri.b[0] - tri.a[0], tri.b[1] - tri.a[1], tri.b[2] - tri.a[2]);
    const ac = Math.hypot(tri.c[0] - tri.a[0], tri.c[1] - tri.a[1], tri.c[2] - tri.a[2]);
    const bc = Math.hypot(tri.c[0] - tri.b[0], tri.c[1] - tri.b[1], tri.c[2] - tri.b[2]);
    const steps = Math.max(1, Math.min(8, Math.ceil(Math.max(ab, ac, bc) / spacing)));
    const points = [];
    for (let i = 0; i <= steps; i += 1) {
      for (let j = 0; j <= steps - i; j += 1) {
        const u = i / steps;
        const v = j / steps;
        const w = 1 - u - v;
        points.push([
          tri.a[0] * w + tri.b[0] * u + tri.c[0] * v,
          tri.a[1] * w + tri.b[1] * u + tri.c[1] * v,
          tri.a[2] * w + tri.b[2] * u + tri.c[2] * v
        ]);
      }
    }
    return points;
  }

  function collectAccessible(mesh, spacing, stickout, bMin, bMax) {
    const kept = new Map();
    const reach = Math.max(stickout, spacing);
    let blocked = 0;
    let pastTilt = 0;
    mesh.triangles.forEach(function (tri) {
      if (!tri.n) return;
      const tilt = deg(Math.atan2(Math.hypot(tri.n[0], tri.n[1]), tri.n[2]));
      if (tilt < bMin - 0.5 || tilt > bMax + 0.5) {
        pastTilt += 1;
        return;
      }
      triangleSamples(tri, spacing).forEach(function (point) {
        const id = [
          Math.round(point[0] / spacing),
          Math.round(point[1] / spacing),
          Math.round(point[2] / spacing)
        ].join(",");
        if (kept.has(id)) return;
        const origin = [
          point[0] + tri.n[0] * reach,
          point[1] + tri.n[1] * reach,
          point[2] + tri.n[2] * reach
        ];
        const hit = mesh.raycastAlong(origin, [-tri.n[0], -tri.n[1], -tri.n[2]], reach + spacing);
        if (!hit || hit.distance < reach - Math.max(spacing, 0.5)) {
          blocked += 1;
          return;
        }
        if (kept.size >= 200000) {
          throw new Error("Point spacing is too fine for this model. Increase point spacing and generate again.");
        }
        kept.set(id, { x: point[0], y: point[1], point: point, normal: tri.n });
      });
    });
    return { samples: Array.from(kept.values()), blocked: blocked, pastTilt: pastTilt };
  }

  function orderAround(samples, stepover, min, max) {
    const cx = (min[0] + max[0]) / 2;
    const cy = (min[1] + max[1]) / 2;
    samples.forEach(function (sample) {
      sample.angle = Math.atan2(sample.y - cy, sample.x - cx);
      sample.radius = Math.hypot(sample.x - cx, sample.y - cy);
      sample.band = Math.round(sample.point[2] / stepover);
      sample.ring = Math.round(sample.radius / stepover);
    });
    function rank(value) {
      return Number.isFinite(value) ? value : 0;
    }
    samples.sort(function (a, b) {
      const band = rank(b.band) - rank(a.band);
      if (band) return band > 0 ? 1 : -1;
      const ring = rank(b.ring) - rank(a.ring);
      if (ring) return ring > 0 ? 1 : -1;
      const angle = rank(a.angle) - rank(b.angle);
      if (angle) return angle > 0 ? 1 : -1;
      return 0;
    });
    const ordered = [];
    let run = [];
    let flip = false;
    let last = null;
    function dump() {
      if (flip) run.reverse();
      run.forEach(function (sample) { ordered.push(sample); });
      run = [];
      flip = !flip;
    }
    samples.forEach(function (sample) {
      const id = sample.band + ":" + sample.ring;
      if (last !== null && id !== last) dump();
      last = id;
      run.push(sample);
    });
    dump();
    return ordered;
  }

  function poseAt(toolpath, index) {
    const points = toolpath.points;
    if (!points.length) return null;
    const clamped = Math.max(0, Math.min(points.length - 1, index));
    const start = Math.floor(clamped);
    const end = Math.min(points.length - 1, start + 1);
    const t = clamped - start;
    const a = points[start];
    const b = points[end];
    function mix(left, right) { return left + (right - left) * t; }
    const axis = norm([mix(a.i, b.i), mix(a.j, b.j), mix(a.k, b.k)]) || [a.i, a.j, a.k];
    return {
      x: mix(a.x, b.x), y: mix(a.y, b.y), z: mix(a.z, b.z),
      i: axis[0], j: axis[1], k: axis[2],
      b: mix(a.b, b.b), c: mix(a.c, b.c),
      rapid: a.rapid && b.rapid
    };
  }

  // Corner radius that stays tangent to the surface. A ball or tapered ball
  // uses the tool radius. A flat or drill has a sharp end, so the programmed
  // tip is the center of that end. Bull, taper, and chamfer use their corner.
  function tipRadius(params) {
    const radius = params.toolDiameter / 2;
    if (params.toolType === "flat" || params.toolType === "drill") return 0;
    if (params.toolType === "bull") return Math.min(Math.max(params.cornerRadius || 0, 0), radius);
    if (params.toolType === "taper" || params.toolType === "chamfer") {
      return Math.min(Math.max(params.tipDiameter || 0, 0) / 2, radius);
    }
    return radius;
  }

  function defaultTools() {
    return [
      { id: "ball6", name: "6 mm ballnose", type: "ball", diameter: 6, flute: 18, stickout: 30, number: 1, cornerRadius: 0, taperAngle: 0, tipDiameter: 6, holderDiameter: 12 },
      { id: "flat10", name: "10 mm flat", type: "flat", diameter: 10, flute: 25, stickout: 40, number: 2, cornerRadius: 0, taperAngle: 0, tipDiameter: 0, holderDiameter: 20 },
      { id: "bull6", name: "6 mm bullnose", type: "bull", diameter: 6, flute: 18, stickout: 30, number: 3, cornerRadius: 1, taperAngle: 0, tipDiameter: 0, holderDiameter: 12 },
      { id: "taper6", name: "6 mm taper", type: "taper", diameter: 6, flute: 20, stickout: 30, number: 4, cornerRadius: 0, taperAngle: 5, tipDiameter: 1, holderDiameter: 12 },
      { id: "taperball6", name: "6 mm tapered ball, 5°", type: "taperball", diameter: 6, flute: 20, stickout: 30, number: 7, cornerRadius: 3, taperAngle: 5, tipDiameter: 6, holderDiameter: 12 },
      { id: "taperball1", name: "1 mm tapered ball, 3°", type: "taperball", diameter: 1, flute: 8, stickout: 20, number: 8, cornerRadius: 0.5, taperAngle: 3, tipDiameter: 1, holderDiameter: 10 },
      { id: "chamfer10", name: "10 mm chamfer", type: "chamfer", diameter: 10, flute: 8, stickout: 25, number: 5, cornerRadius: 0, taperAngle: 45, tipDiameter: 0, holderDiameter: 20 },
      { id: "drill6", name: "6 mm drill", type: "drill", diameter: 6, flute: 30, stickout: 40, number: 6, cornerRadius: 0, taperAngle: 59, tipDiameter: 0, holderDiameter: 12 }
    ];
  }

  function defaultMachines() {
    return [
      {
        id: "bc-trunnion",
        name: "BC trunnion",
        bMin: 0,
        bMax: 120,
        cMin: -99999,
        cMax: 99999,
        xMin: -300,
        xMax: 300,
        yMin: -200,
        yMax: 200,
        zMin: -100,
        zMax: 250
      }
    ];
  }

  function appendLink(points, from, to, previous, state, params, retract) {
    const distance = Math.hypot(to.tip[0] - from.tip[0], to.tip[1] - from.tip[1], to.tip[2] - from.tip[2]);
    const choice = linkChoice(distance, params);
    if (choice === "stay") return emitMove(points, from, to, previous, state);
    if (choice === "link") {
      const lift = linkLift(params);
      const up = add(from.tip, scale(from.axis, lift));
      const over = add(to.tip, scale(to.axis, lift));
      previous = pushCut(points, up, from.axis, previous, from.contact, state);
      previous = pushCut(points, over, to.axis, previous, to.contact, state);
      return pushCut(points, to.tip, to.axis, previous, to.contact, state);
    }
    previous = pushRetract(points, to.tip, to.axis, retract, previous);
    if (previous.singular) state.singularities += 1;
    return pushCut(points, to.tip, to.axis, previous, to.contact, state);
  }

  function cutOrdered(samples, params, radius, retract, stepover, fiveAxis) {
    const points = [];
    const state = { singularities: 0 };
    let previous = null;
    let lastCut = null;
    let segment = [];

    function feedAt(index) {
      const sample = segment[index];
      const other = segment[index === segment.length - 1 ? index - 1 : index + 1];
      const sign = index === segment.length - 1 ? -1 : 1;
      return norm([
        sign * (other.x - sample.x),
        sign * (other.y - sample.y),
        sign * (other.point[2] - sample.point[2])
      ]) || [1, 0, 0];
    }

    function flush() {
      if (segment.length < 2) {
        segment = [];
        return;
      }
      let last = null;
      for (let i = 0; i < segment.length; i += 1) {
        const sample = segment[i];
        const current = pose(sample.point, sample.normal, feedAt(i), params, radius, fiveAxis);
        if (!last) {
          if (lastCut) previous = appendLink(points, lastCut, current, previous, state, params, retract);
          else {
            previous = pushRetract(points, current.tip, current.axis, retract, previous);
            if (previous.singular) state.singularities += 1;
            previous = pushCut(points, current.tip, current.axis, previous, current.contact, state);
          }
        } else {
          previous = emitMove(points, last, current, previous, state);
        }
        last = current;
      }
      lastCut = last;
      segment = [];
    }

    samples.forEach(function (hit) {
      if (!hit) {
        flush();
        return;
      }
      if (segment.length) {
        const last = segment[segment.length - 1];
        const gap = Math.hypot(hit.x - last.x, hit.y - last.y, hit.point[2] - last.point[2]);
        if (gap > stepover * 4) flush();
      }
      segment.push(hit);
    });
    flush();
    return { points: points, singularities: state.singularities };
  }

  function distanceToStock(point, normal, stock) {
    const direction = norm(normal);
    if (!direction) return 0;
    let limit = Infinity;
    for (let axis = 0; axis < 3; axis += 1) {
      if (direction[axis] > 1e-8) limit = Math.min(limit, (stock.max[axis] - point[axis]) / direction[axis]);
      else if (direction[axis] < -1e-8) limit = Math.min(limit, (stock.min[axis] - point[axis]) / direction[axis]);
      else if (point[axis] < stock.min[axis] - 1e-6 || point[axis] > stock.max[axis] + 1e-6) return 0;
    }
    if (stock.shape === "round") {
      const centerX = (stock.min[0] + stock.max[0]) / 2;
      const centerY = (stock.min[1] + stock.max[1]) / 2;
      const radius = (stock.max[0] - stock.min[0]) / 2;
      const offsetX = point[0] - centerX;
      const offsetY = point[1] - centerY;
      const a = direction[0] * direction[0] + direction[1] * direction[1];
      const b = 2 * (offsetX * direction[0] + offsetY * direction[1]);
      const c = offsetX * offsetX + offsetY * offsetY - radius * radius;
      if (a < 1e-10) {
        if (c > 1e-6) return 0;
      } else {
        const disc = b * b - 4 * a * c;
        if (disc < 0) return 0;
        const root = (-b + Math.sqrt(Math.max(0, disc))) / (2 * a);
        if (root < -1e-6) return 0;
        limit = Math.min(limit, Math.max(0, root));
      }
    }
    if (!Number.isFinite(limit) || limit < 0) return 0;
    return limit;
  }

  function leaveAlong(normal, params) {
    const radial = Number.isFinite(params.radialLeave) ? params.radialLeave : 0;
    const axial = Number.isFinite(params.axialLeave) ? params.axialLeave : 0;
    return normal[0] * normal[0] * radial + normal[1] * normal[1] * radial + normal[2] * axial;
  }

  // Positive flute length, or null when the tool does not give one.
  // Missing means the older stepdown-only behavior.
  function fluteLength(params) {
    const flute = Number(params && params.flute);
    if (!Number.isFinite(flute) || flute <= 0) return null;
    return flute;
  }

  // How far the tool axis leans off the surface normal. Lead and side tilt
  // make a cut along the normal engage more stock along the flutes.
  function toolAlign(params) {
    const align = Math.cos(rad(params.leadDeg || 0)) * Math.cos(rad(params.tiltDeg || 0));
    if (!(align > 0.25)) return 0.25;
    return align;
  }

  // Deepest single engagement along the tool, in mm. The flute wins over stepdown.
  function axisBite(params, flute) {
    const stepdown = Number(params.stepdown);
    if (!Number.isFinite(stepdown) || stepdown <= 0) return flute;
    return Math.min(stepdown, flute);
  }

  // Distances out from the finished surface. The last entry is always the surface.
  // `limit` is the longest engagement allowed, in the same units as `bite`.
  // Without a limit, a leftover thinner than a quarter of the bite is merged,
  // which matches the older roughing shells. With a flute, no shell may exceed it.
  function shellOffsets(maxRoom, bite, limit) {
    const room = Math.max(0, maxRoom);
    if (!(bite > 0)) return [0];
    const strict = Number.isFinite(limit) && bite * 1.25 > limit + 1e-9;
    if (strict && room / bite > 400) {
      throw new Error("Flute length is too short for this stock. Increase the flute length or shorten the stock.");
    }
    if (!strict) {
      const offsets = [];
      for (let depth = room - bite; depth > bite * 0.25; depth -= bite) offsets.push(depth);
      offsets.push(0);
      return offsets;
    }
    const offsets = [];
    let remaining = room;
    while (remaining > bite + 1e-6) {
      remaining -= bite;
      offsets.push(remaining);
    }
    offsets.push(0);
    return offsets;
  }

  function restParams(params) {
    if (!params || !params.rest || typeof params.rest !== "object") return null;
    return params.rest;
  }

  // A 3-axis reference only clears faces it can see from above.
  // A 5-axis or indexed reference clears a face when the surface tilt is inside B.
  function restCanReach(normal, rest) {
    const mode = rest.mode || "";
    if (mode === "rough") return normal[2] > 0.05;
    if (mode === "3axis") return normal[2] > 0.2;
    const bMin = Number(rest.bMin);
    const bMax = Number(rest.bMax);
    const low = Number.isFinite(bMin) ? bMin : 0;
    const high = Number.isFinite(bMax) ? bMax : 120;
    const tilt = deg(Math.atan2(Math.hypot(normal[0], normal[1]), normal[2]));
    return tilt >= low - 0.5 && tilt <= high + 0.5;
  }

  // Ball and bull stepovers leave a cusp. Flat tools leave a flat floor.
  function restCusp(rest) {
    const type = rest.toolType || "";
    if (type !== "ball" && type !== "bull" && type !== "taperball") return 0;
    let radius = Number(rest.toolDiameter) / 2;
    if (!(radius > 0)) return 0;
    if (type === "bull") {
      const corner = Number(rest.cornerRadius);
      if (Number.isFinite(corner) && corner >= 0) radius = Math.min(radius, corner);
    }
    if (!(radius > 0)) return 0;
    const stepover = Number(rest.stepover);
    if (!(stepover > 0)) return 0;
    return Math.min(radius, (stepover * stepover) / (8 * radius));
  }

  // null means the reference operation already finished this point, so skip it.
  // Otherwise the finish room is the skin that operation left, capped by the full stock.
  function applyRest(fullRoom, normal, params) {
    const rest = restParams(params);
    if (!rest) return fullRoom;
    if (!restCanReach(normal, rest)) return fullRoom;
    const skin = leaveAlong(normal, {
      radialLeave: Number(rest.radialLeave),
      axialLeave: Number(rest.axialLeave)
    }) - leaveAlong(normal, params) + restCusp(rest);
    if (skin < 0.02 && fullRoom > skin + 1e-9) return null;
    return Math.min(Math.max(0, fullRoom), Math.max(0, skin));
  }

  // Without a flute or a rest operation this stays a single surface pass.
  // A rest operation shells that skin by the stepdown.
  function finishShells(maxRoom, params, alongTool, flute, align) {
    if (flute != null) {
      const factor = align > 0 ? align : 1;
      return shellOffsets(maxRoom, alongTool * factor, flute * factor);
    }
    if (restParams(params)) {
      const stepdown = Number(params.stepdown);
      return shellOffsets(maxRoom, stepdown > 0 ? stepdown : Math.max(maxRoom, 1e-6), null);
    }
    return [0];
  }

  function recordRest(toolpath, params, skipped) {
    const rest = restParams(params);
    if (!rest) return;
    const name = String(rest.name || "previous operation").replace(/[\r\n]+/g, " ").trim() || "previous operation";
    toolpath.stats.restFrom = name;
    toolpath.stats.restSkipped = skipped;
  }

  function recordFlute(toolpath, params, bite) {
    const flute = fluteLength(params);
    if (flute == null) return;
    const stepdown = Number(params.stepdown);
    toolpath.stats.flute = flute;
    toolpath.stats.depthOfCut = bite;
    toolpath.stats.fluteLimited = Number.isFinite(stepdown) && stepdown > flute + 1e-9;
  }

  function shiftSample(sample, extra, direction) {
    if (!(extra > 0)) return sample;
    const point = [
      sample.point[0] + direction[0] * extra,
      sample.point[1] + direction[1] * extra,
      sample.point[2] + direction[2] * extra
    ];
    return { x: point[0], y: point[1], point: point, normal: sample.normal };
  }

  function orderedHits(samples, stepover, bounds) {
    const ordered = orderAround(samples, stepover, bounds.min, bounds.max);
    const hits = [];
    ordered.forEach(function (sample, index) {
      if (index > 0) {
        const previousSample = ordered[index - 1];
        const gap = Math.hypot(
          sample.x - previousSample.x,
          sample.y - previousSample.y,
          sample.point[2] - previousSample.point[2]
        );
        if (gap > stepover * 4) hits.push(null);
      }
      hits.push(sample);
    });
    return hits;
  }

  function generateSimultaneous(mesh, params) {
    if (!mesh || typeof mesh.raycast !== "function") {
      throw new Error("Load an STL model first.");
    }
    const stepover = params.stepover;
    const spacing = params.pointSpacing;
    const retract = params.retract;
    let radius = params.toolDiameter / 2;
    requirePositive(stepover, "Stepover");
    requirePositive(spacing, "Point spacing");
    requirePositive(retract, "Retract");
    requirePositive(params.toolDiameter, "Tool diameter");
    requirePositive(params.feed, "Feed");
    requirePositive(params.spindle, "Spindle");
    radius = tipRadius(params);
    const bMin = Number.isFinite(params.bMin) ? params.bMin : 0;
    const bMax = Number.isFinite(params.bMax) ? params.bMax : 120;
    const stickout = Number.isFinite(params.stickout) ? params.stickout : 30;
    if (!(bMax > bMin)) throw new Error("Machine B max must be greater than B min.");
    requirePositive(stickout, "Tool stickout");
    const source = mesh;
    const prepared = prepare(mesh, params);
    mesh = prepared.mesh;

    const found = collectAccessible(mesh, spacing, stickout, bMin, bMax);
    found.samples = keepAboveHolder(found.samples, mesh, params, prepared.stock);
    const flute = fluteLength(params);
    const alongTool = flute == null ? null : axisBite(params, flute);
    let maxRoom = 0;
    let restSkipped = 0;
    const kept = [];
    found.samples.forEach(function (sample) {
      if (flute == null && !restParams(params)) {
        kept.push(sample);
        return;
      }
      const full = distanceToStock(sample.point, sample.normal, prepared.stock) - leaveAlong(sample.normal, params);
      const room = applyRest(full, sample.normal, params);
      if (room == null) {
        restSkipped += 1;
        return;
      }
      sample.room = room;
      if (room > maxRoom) maxRoom = room;
      kept.push(sample);
    });
    const offsets = finishShells(maxRoom, params, alongTool, flute, toolAlign(params));
    const points = [];
    let singularities = 0;
    offsets.forEach(function (extra) {
      const layer = [];
      kept.forEach(function (sample) {
        if (extra > 0 && sample.room + 1e-6 < extra) return;
        const direction = sample.normal;
        layer.push(shiftSample(sample, extra, direction));
      });
      if (layer.length < 2) return;
      const cuts = cutOrdered(orderedHits(layer, stepover, mesh.bounds), params, radius, retract, stepover);
      cuts.points.forEach(function (point) { points.push(point); });
      singularities += cuts.singularities;
    });

    if (!points.some(function (point) { return !point.rapid; })) {
      if (restSkipped > 0) throw new Error("The rest operation already finished this surface. Nothing is left to cut.");
      throw new Error("No reachable surface. Raise B max or tool stickout so the tool can approach the face, neck, and hair.");
    }
    const toolpath = finishToolpath("simultaneous 5-axis finish", params.toolType || "ball", params, points, singularities);
    toolpath.tcp = true;
    toolpath.stats.blocked = found.blocked;
    toolpath.stats.pastTilt = found.pastTilt;
    toolpath.stats.tiltedPoints = toolpath.points.filter(function (point) {
      return !point.rapid && point.k < 0.5;
    }).length;
    if (restParams(params)) {
      recordRest(toolpath, params, restSkipped);
      toolpath.stats.stepdowns = offsets.length;
    }
    if (flute != null) {
      recordFlute(toolpath, params, alongTool);
      toolpath.stats.stepdowns = offsets.length;
    }
    const builtPath = prependZClear(source, params, withSetup(toolpath, prepared, params));
    if (params.__skipAvoid) return builtPath;
    return avoidModel(mesh, builtPath, params);
  }

  // Spiral order: rings of constant radius connected by angle, so the cutter
  // sweeps one continuous curve from the center outward instead of jumping
  // between parallel rows. `flip` winds back inward for the next shell.
  function spiralHits(samples, stepover, bounds, flip) {
    const cx = (bounds.min[0] + bounds.max[0]) / 2;
    const cy = (bounds.min[1] + bounds.max[1]) / 2;
    samples.forEach(function (sample) {
      sample.angle = Math.atan2(sample.y - cy, sample.x - cx);
      sample.radius = Math.hypot(sample.x - cx, sample.y - cy);
    });
    samples.sort(function (a, b) {
      const left = (a.radius / stepover) * Math.PI * 2 + a.angle;
      const right = (b.radius / stepover) * Math.PI * 2 + b.angle;
      return left - right;
    });
    if (flip) samples.reverse();
    const hits = [];
    samples.forEach(function (sample, index) {
      if (index > 0) {
        const previousSample = samples[index - 1];
        const gap = Math.hypot(
          sample.x - previousSample.x,
          sample.y - previousSample.y,
          sample.point[2] - previousSample.point[2]
        );
        if (gap > stepover * 4) hits.push(null);
      }
      hits.push(sample);
    });
    return hits;
  }

  function generateSpiral(mesh, params) {
    if (!mesh || typeof mesh.raycast !== "function") {
      throw new Error("Load an STL model first.");
    }
    const stepover = params.stepover;
    const spacing = params.pointSpacing;
    const retract = params.retract;
    requirePositive(stepover, "Stepover");
    requirePositive(spacing, "Point spacing");
    requirePositive(retract, "Retract");
    requirePositive(params.toolDiameter, "Tool diameter");
    requirePositive(params.feed, "Feed");
    requirePositive(params.spindle, "Spindle");
    const radius = tipRadius(params);
    const bMin = Number.isFinite(params.bMin) ? params.bMin : 0;
    const bMax = Number.isFinite(params.bMax) ? params.bMax : 120;
    const stickout = Number.isFinite(params.stickout) ? params.stickout : 30;
    if (!(bMax > bMin)) throw new Error("Machine B max must be greater than B min.");
    requirePositive(stickout, "Tool stickout");
    const source = mesh;
    const prepared = prepare(mesh, params);
    mesh = prepared.mesh;

    const found = collectAccessible(mesh, spacing, stickout, bMin, bMax);
    found.samples = keepAboveHolder(found.samples, mesh, params, prepared.stock);
    const flute = fluteLength(params);
    const alongTool = flute == null ? null : axisBite(params, flute);
    let maxRoom = 0;
    let restSkipped = 0;
    const kept = [];
    found.samples.forEach(function (sample) {
      if (flute == null && !restParams(params)) {
        kept.push(sample);
        return;
      }
      const full = distanceToStock(sample.point, sample.normal, prepared.stock) - leaveAlong(sample.normal, params);
      const room = applyRest(full, sample.normal, params);
      if (room == null) {
        restSkipped += 1;
        return;
      }
      sample.room = room;
      if (room > maxRoom) maxRoom = room;
      kept.push(sample);
    });
    const offsets = finishShells(maxRoom, params, alongTool, flute, toolAlign(params));
    const points = [];
    let singularities = 0;
    offsets.forEach(function (extra, shell) {
      const layer = [];
      kept.forEach(function (sample) {
        if (extra > 0 && sample.room + 1e-6 < extra) return;
        layer.push(shiftSample(sample, extra, sample.normal));
      });
      if (layer.length < 2) return;
      const cuts = cutOrdered(spiralHits(layer, stepover, mesh.bounds, shell % 2 === 1), params, radius, retract, stepover, true);
      cuts.points.forEach(function (point) { points.push(point); });
      singularities += cuts.singularities;
    });

    if (!points.some(function (point) { return !point.rapid; })) {
      if (restSkipped > 0) throw new Error("The rest operation already finished this surface. Nothing is left to cut.");
      throw new Error("No reachable surface. Raise B max or tool stickout so the tool can approach the face.");
    }
    const toolpath = finishToolpath("5-axis spiral finish", params.toolType || "ball", params, points, singularities);
    toolpath.tcp = true;
    toolpath.stats.blocked = found.blocked;
    toolpath.stats.pastTilt = found.pastTilt;
    toolpath.stats.rings = Math.max(1, Math.ceil(
      Math.hypot(mesh.bounds.max[0] - mesh.bounds.min[0], mesh.bounds.max[1] - mesh.bounds.min[1]) / 2 / stepover
    ));
    toolpath.stats.tiltedPoints = toolpath.points.filter(function (point) {
      return !point.rapid && point.k < 0.5;
    }).length;
    if (restParams(params)) {
      recordRest(toolpath, params, restSkipped);
      toolpath.stats.stepdowns = offsets.length;
    }
    if (flute != null) {
      recordFlute(toolpath, params, alongTool);
      toolpath.stats.stepdowns = offsets.length;
    }
    const builtPath = prependZClear(source, params, withSetup(toolpath, prepared, params));
    if (params.__skipAvoid) return builtPath;
    return avoidModel(mesh, builtPath, params);
  }

  // B nearest 90 degrees that this trunnion can reach. That presents the side
  // of the stock so C can carry the cutter all the way around.
  function sideTilt(params) {
    const bMin = Number.isFinite(params.bMin) ? params.bMin : 0;
    const bMax = Number.isFinite(params.bMax) ? params.bMax : 120;
    if (!(bMax > bMin)) return null;
    return Math.min(bMax, Math.max(bMin, 90));
  }

  // Leave the stock under the model unless the operation asks to cut it.
  // A side cutter also stays one radius above that bottom so the body does not
  // dig under the part and drop it off the machine. With a fixture modeled,
  // the sides stop above its top face: nothing below the collet or jaws can
  // be reached anyway, and trying would only drive the holder into them.
  function sideFloor(mesh, stock, params, toolRadius) {
    let floor = stock.min[2];
    if (params && params.cutUnder !== true) {
      const bottom = mesh && mesh.bounds ? mesh.bounds.min[2] : stock.min[2];
      floor = Math.max(floor, bottom + Math.max(toolRadius, 0));
    }
    const fixture = fixtureOf(params, stock);
    if (fixture && params && params.cutUnder !== true) {
      floor = Math.max(floor, fixture.top + 0.5);
    }
    return floor;
  }

  function keepAboveHolder(samples, mesh, params, stock) {
    const fixture = fixtureOf(params, stock);
    const cutUnder = params && params.cutUnder === true;
    const fixtureTop = fixture && !cutUnder ? fixture.top + 0.05 : -Infinity;
    const bottom = mesh && mesh.bounds ? mesh.bounds.min[2] : -Infinity;
    return samples.filter(function (sample) {
      if (!cutUnder && sample.normal[2] < -0.05) return false;
      if (sample.point[2] < bottom - 0.05) return false;
      // Surface inside the grip zone is not reachable without hitting the
      // chuck, so it is not sampled at all.
      if (sample.point[2] < fixtureTop) return false;
      return true;
    });
  }

  function levelPlanes(top, deepest, bite, limitFloor) {
    const levels = [];
    let plane = top;
    const floor = Number.isFinite(limitFloor) ? limitFloor : -Infinity;
    while (plane > deepest + 1e-6 && plane > floor + 1e-6) {
      let next = plane - bite;
      if (next < deepest) next = deepest;
      if (next < floor) next = floor;
      if (next >= plane - 1e-6) break;
      levels.push(next);
      plane = next;
    }
    return levels;
  }

  function radialDirs(count) {
    const dirs = [];
    const steps = Math.max(12, Math.min(72, count));
    for (let i = 0; i < steps; i += 1) {
      const theta = (i / steps) * Math.PI * 2;
      dirs.push([Math.cos(theta), Math.sin(theta), theta]);
    }
    return dirs;
  }

  function stockReach(stock, center, dir) {
    let t = Infinity;
    const minX = stock.min[0];
    const maxX = stock.max[0];
    const minY = stock.min[1];
    const maxY = stock.max[1];
    if (dir[0] > 1e-9) t = Math.min(t, (maxX - center[0]) / dir[0]);
    else if (dir[0] < -1e-9) t = Math.min(t, (minX - center[0]) / dir[0]);
    else if (center[0] < minX || center[0] > maxX) return 0;
    if (dir[1] > 1e-9) t = Math.min(t, (maxY - center[1]) / dir[1]);
    else if (dir[1] < -1e-9) t = Math.min(t, (minY - center[1]) / dir[1]);
    else if (center[1] < minY || center[1] > maxY) return 0;
    if (stock.shape === "round") {
      t = Math.min(t, Math.max(0, (stock.max[0] - stock.min[0]) / 2));
    }
    if (!Number.isFinite(t) || t < 0) return 0;
    return t;
  }

  // How far from the stock center the tip may come at this angle and height.
  // A side wall stops the tip on the wall. A floor under the cutter stops it
  // a tool radius outside that floor, so the body does not plow across the top.
  function profileRadius(mesh, stock, center, dir, z, toolRadius, stand) {
    const reach = stockReach(stock, center, dir);
    if (!(reach > 0.2)) return { reach: 0, inner: 0 };
    let surface = 0;
    const heights = [z, z + toolRadius * 0.75, z - toolRadius * 0.75];
    heights.forEach(function (height) {
      const origin = [
        center[0] + dir[0] * (reach + toolRadius + 2),
        center[1] + dir[1] * (reach + toolRadius + 2),
        height
      ];
      const hit = mesh.raycastAlong(origin, [-dir[0], -dir[1], 0], reach + toolRadius + 4);
      if (!hit || !hit.point) return;
      const along = (hit.point[0] - center[0]) * dir[0] + (hit.point[1] - center[1]) * dir[1];
      if (along > surface) surface = along;
    });
    const step = Math.max(toolRadius * 0.5, 0.8);
    let column = 0;
    for (let r = 0; r <= reach; r += step) {
      const top = mesh.raycast(center[0] + dir[0] * r, center[1] + dir[1] * r);
      if (top && top.z >= z - toolRadius - 1e-4 && top.z <= z + toolRadius + 1e-4) column = r;
    }
    let inner = surface > 0 ? surface + stand : 0;
    if (!(surface > 0) && column > 0) inner = column + Math.max(stand, toolRadius);
    else if (column > surface + toolRadius * 0.25) inner = Math.max(inner, column + stand);
    return { reach: reach, inner: inner, surface: surface, column: column };
  }

  function convexHull(points) {
    const uniq = [];
    const seen = new Set();
    points.forEach(function (point) {
      const key = Math.round(point[0] * 100) + "," + Math.round(point[1] * 100);
      if (seen.has(key)) return;
      seen.add(key);
      uniq.push(point);
    });
    if (uniq.length < 3) return uniq;
    uniq.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    function turn(o, a, b) {
      return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    }
    const lower = [];
    uniq.forEach(function (point) {
      while (lower.length >= 2 && turn(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
      lower.push(point);
    });
    const upper = [];
    for (let i = uniq.length - 1; i >= 0; i -= 1) {
      const point = uniq[i];
      while (upper.length >= 2 && turn(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
      upper.push(point);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  function supportOf(hull, center, dir) {
    let best = -Infinity;
    for (let i = 0; i < hull.length; i += 1) {
      const value = (hull[i][0] - center[0]) * dir[0] + (hull[i][1] - center[1]) * dir[1];
      if (value > best) best = value;
    }
    return best;
  }

  // The slice the horizontal cutter can hit. Staying outside its convex hull
  // keeps a full turn from cutting a chord through the model.
  function fitSlice(profiles, mesh, center, z, toolRadius, stand) {
    const wall = [];
    const column = [];
    const seen = new Set();
    mesh.triangles.forEach(function (tri) {
      [tri.a, tri.b, tri.c].forEach(function (vertex) {
        if (vertex[2] < z - toolRadius - 1e-4 || vertex[2] > z + toolRadius + 1e-4) return;
        const key = Math.round(vertex[0] * 50) + "," + Math.round(vertex[1] * 50);
        if (seen.has(key)) return;
        seen.add(key);
        wall.push(vertex);
      });
    });
    profiles.forEach(function (profile) {
      if (profile.surface > 0) {
        wall.push([center[0] + profile.dir[0] * profile.surface, center[1] + profile.dir[1] * profile.surface]);
      }
      if (profile.column > 0) {
        column.push([center[0] + profile.dir[0] * profile.column, center[1] + profile.dir[1] * profile.column]);
      }
    });
    const wallHull = convexHull(wall);
    const columnHull = convexHull(column);
    profiles.forEach(function (profile) {
      let inner = 0;
      const wallSupport = supportOf(wallHull, center, profile.dir);
      const columnSupport = supportOf(columnHull, center, profile.dir);
      if (wallSupport > 0) inner = Math.max(inner, wallSupport + stand);
      if (columnSupport > 0) inner = Math.max(inner, columnSupport + Math.max(stand, toolRadius));
      profile.inner = inner;
    });
  }

  function emitAxis(points, previous, tip, axis, rapid, markIndex, feed) {
    const solved = solveBC(axis, previous);
    points.push({
      x: tip[0], y: tip[1], z: tip[2],
      i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
      b: solved.b, c: solved.c,
      rapid: !!rapid, index: !!markIndex, feed: feed,
      contact: [tip[0], tip[1], tip[2]]
    });
    return solved;
  }

  function raiseClear(points, previous, stock, clearance) {
    if (!points.length) return previous;
    const last = points[points.length - 1];
    const safeZ = stock.max[2] + clearance;
    if (last.z >= safeZ - 1e-6) return previous || last;
    return emitAxis(points, previous || last, [last.x, last.y, safeZ], [last.i, last.j, last.k], true, false);
  }

  // Material memory: the stock grid with every emitted pass carved out of
  // it. A planned cut whose footprint has no stock left above its plane is
  // air, and air is skipped instead of cut again.
  function materialAt(grid, x, y, z, pad) {
    if (!grid) return true;
    const reach = pad + grid.cell * 0.5;
    const i0 = Math.max(0, Math.floor((x - reach - grid.minX) / grid.sizeX));
    const i1 = Math.min(grid.nx - 1, Math.floor((x + reach - grid.minX) / grid.sizeX));
    const j0 = Math.max(0, Math.floor((y - reach - grid.minY) / grid.sizeY));
    const j1 = Math.min(grid.ny - 1, Math.floor((y + reach - grid.minY) / grid.sizeY));
    for (let j = j0; j <= j1; j += 1) {
      for (let i = i0; i <= i1; i += 1) {
        const column = grid.columns[j * grid.nx + i];
        for (let s = 0; s < column.spans.length; s += 1) {
          if (column.spans[s][1] > z + 0.15) return true;
        }
      }
    }
    return false;
  }

  function carveSweep(grid, slice, params) {
    if (!grid || slice.length < 2) return;
    carveInto(grid, {
      points: slice,
      from: 1,
      until: slice.length - 1,
      diameter: params.toolDiameter,
      flute: fluteLength(params) || params.toolDiameter,
      toolType: params.toolType || "flat"
    });
  }

  // The vertical opening a tilting rough starts from: the flute-limited
  // clear the operation asked for, or a full-depth peel when it did not.
  // Returns null when there is nothing above the floor to open.
  function openingPass(source, params, clearance) {
    const flute = fluteLength(params);
    try {
      return generateRough(source, Object.assign({}, params, {
        clearance: clearance > 0 ? clearance : 8,
        zClear: false,
        depthLimit: params.zClear === true && flute != null ? flute : undefined
      }));
    } catch (error) {
      if (error && error.message && error.message.indexOf("No roughing levels") === 0) return null;
      throw error;
    }
  }

  // Full turns around the stock. Each pass holds one height and one radial
  // stock allowance, so C advances evenly instead of jumping across the part.
  // `memory` drops whole turns whose ring is already carved away.
  function appendRotary(points, mesh, stock, params, tilt, bite, clearance, memory) {
    const toolRadius = params.toolDiameter / 2;
    const stand = toolRadius - tipRadius(params) + (Number.isFinite(params.radialLeave) ? params.radialLeave : 0);
    const center = [(stock.min[0] + stock.max[0]) / 2, (stock.min[1] + stock.max[1]) / 2];
    const spacing = Math.max(params.pointSpacing || bite, 0.5);
    const reachGuess = Math.max(stock.max[0] - stock.min[0], stock.max[1] - stock.min[1]) / 2;
    const dirs = radialDirs(Math.ceil((Math.PI * 2 * Math.max(reachGuess, spacing)) / spacing));
    const levels = levelPlanes(stock.max[2], sideFloor(mesh, stock, params, toolRadius), bite, -Infinity);
    let previous = points.length ? points[points.length - 1] : null;
    previous = raiseClear(points, previous, stock, clearance);
    let turns = 0;
    levels.forEach(function (z) {
      const profiles = dirs.map(function (dir) {
        const profile = profileRadius(mesh, stock, center, dir, z, toolRadius, stand);
        return { dir: dir, reach: profile.reach, inner: profile.inner, surface: profile.surface, column: profile.column };
      });
      fitSlice(profiles, mesh, center, z, toolRadius, stand);
      let room = 0;
      profiles.forEach(function (profile) {
        room = Math.max(room, profile.reach - Math.min(profile.reach, profile.inner));
      });
      const extras = [Math.max(0, room)];
      let left = room;
      while (left > bite + 1e-6) {
        left -= bite;
        extras.push(left);
      }
      if (extras[extras.length - 1] > 0.05) extras.push(0);
      extras.forEach(function (extra, index) {
        // Reverse at the end of a turn so the next pass comes back instead of
        // winding the rotary another full revolution.
        let forward = true;
        if (previous && Number.isFinite(previous.c)) {
          const mod = ((previous.c % 360) + 360) % 360;
          if (mod > 180 || (mod < 1e-3 && previous.c > 1)) forward = false;
        }
        const loop = [];
        const count = profiles.length;
        for (let n = 0; n <= count; n += 1) {
          const indexOn = forward ? (n % count) : ((count - (n % count)) % count);
          const sample = profiles[indexOn];
          let theta = sample.dir[2];
          if (forward && n === count) theta += Math.PI * 2;
          if (!forward && n === 0) theta += Math.PI * 2;
          // Keep every angle. Dropping a sample makes C jump while the tip
          // barely moves. Open angles stay on a core circle instead of the center.
          if (!(sample.reach > 0.2)) continue;
          const radius = Math.min(sample.reach, Math.max(0, sample.inner) + extra);
          const use = Math.min(sample.reach, Math.max(radius, Math.min(sample.reach, toolRadius)));
          loop.push({
            tip: [center[0] + sample.dir[0] * use, center[1] + sample.dir[1] * use, z],
            axis: forwardBC(tilt, theta * 180 / Math.PI)
          });
        }
        if (loop.length < 8) return;
        if (memory && !loop.some(function (entry) {
          return materialAt(memory, entry.tip[0], entry.tip[1], z, toolRadius);
        })) {
          // The whole ring at this height is already carved: skip the turn
          // instead of spending a revolution and a C unwind cutting air.
          return;
        }
        const mark = points.length;
        const first = loop[0];
        if (index === 0) {
          const safeZ = stock.max[2] + clearance;
          previous = emitAxis(points, previous, [first.tip[0], first.tip[1], safeZ], first.axis, true, true, null);
          previous = emitAxis(points, previous, first.tip, first.axis, true, false, null);
        }
        const start = index === 0 ? 1 : 0;
        for (let n = start; n < loop.length; n += 1) {
          const prevTip = n === 0 ? null : loop[n - 1].tip;
          const gap = prevTip ? Math.hypot(loop[n].tip[0] - prevTip[0], loop[n].tip[1] - prevTip[1], loop[n].tip[2] - prevTip[2]) : 0;
          if (prevTip && gap > spacing * 4) {
            const safeZ = stock.max[2] + clearance;
            previous = emitAxis(points, previous, [prevTip[0], prevTip[1], safeZ], loop[n - 1].axis, true, false, null);
            previous = emitAxis(points, previous, [loop[n].tip[0], loop[n].tip[1], safeZ], loop[n].axis, true, false, null);
            previous = emitAxis(points, previous, loop[n].tip, loop[n].axis, true, false, null);
          }
          previous = emitAxis(points, previous, loop[n].tip, loop[n].axis, false, false, params.feed);
        }
        carveSweep(memory, points.slice(mark), params);
        turns += 1;
      });
      previous = raiseClear(points, previous, stock, clearance);
    });
    return turns;
  }

  // One locked B/C per index step, rastered from that side. The stations
  // together turn a full 360. C changes only on a rapid above the stock.
  // `memory` drops raster cells, rows, and whole stations whose stock was
  // already carved by the opening pass or an earlier station.
  function appendStations(points, mesh, stock, params, tilt, bite, clearance, memory) {
    const toolRadius = params.toolDiameter / 2;
    const stand = toolRadius - tipRadius(params) + (Number.isFinite(params.radialLeave) ? params.radialLeave : 0);
    const center = [(stock.min[0] + stock.max[0]) / 2, (stock.min[1] + stock.max[1]) / 2];
    const spacing = Math.max(params.pointSpacing || bite, params.stepover || bite, 0.5);
    const reachGuess = Math.max(stock.max[0] - stock.min[0], stock.max[1] - stock.min[1]) / 2;
    const dirs = radialDirs(Math.ceil((Math.PI * 2 * Math.max(reachGuess, spacing)) / spacing));
    const indexAngle = Number.isFinite(params.indexAngle) && params.indexAngle > 0 ? params.indexAngle : 30;
    const stations = Math.max(4, Math.round(360 / indexAngle));
    const levels = levelPlanes(stock.max[2], sideFloor(mesh, stock, params, toolRadius), bite, -Infinity);
    let previous = points.length ? points[points.length - 1] : null;
    previous = raiseClear(points, previous, stock, clearance);
    const sMax = reachGuess + toolRadius;
    levels.forEach(function (z) {
      const profiles = dirs.map(function (dir) {
        const profile = profileRadius(mesh, stock, center, dir, z, toolRadius, stand);
        return {
          dir: dir, angle: dir[2], reach: profile.reach, inner: profile.inner,
          surface: profile.surface, column: profile.column
        };
      });
      fitSlice(profiles, mesh, center, z, toolRadius, stand);
      const reverse = previous && Number.isFinite(previous.c) && ((((previous.c % 360) + 360) % 360) > 180 || (Math.abs(previous.c % 360) < 1e-3 && previous.c > 1));
      function at(theta) {
        let angle = theta % (Math.PI * 2);
        if (angle < 0) angle += Math.PI * 2;
        const slot = angle / (Math.PI * 2) * profiles.length;
        const low = Math.floor(slot) % profiles.length;
        const high = (low + 1) % profiles.length;
        const mix = slot - Math.floor(slot);
        return {
          reach: profiles[low].reach + (profiles[high].reach - profiles[low].reach) * mix,
          inner: profiles[low].inner + (profiles[high].inner - profiles[low].inner) * mix
        };
      }
      for (let step = 0; step < stations; step += 1) {
        const station = reverse ? stations - 1 - step : step;
        const theta = (station / stations) * Math.PI * 2;
        const radial = [Math.cos(theta), Math.sin(theta)];
        const uHat = [-Math.sin(theta), Math.cos(theta)];
        const axis = forwardBC(tilt, theta * 180 / Math.PI);
        const fluteLimit = fluteLength(params);
        let runLo = null;
        let runHi = null;
        function axialOf(tip) {
          return tip[0] * axis[0] + tip[1] * axis[1] + tip[2] * axis[2];
        }
        function fits(tip) {
          if (!(fluteLimit > 0) || runLo == null) return true;
          const value = axialOf(tip);
          return Math.max(runHi, value) - Math.min(runLo, value) <= fluteLimit + 0.05;
        }
        function note(tip) {
          const value = axialOf(tip);
          runLo = runLo == null ? value : Math.min(runLo, value);
          runHi = runHi == null ? value : Math.max(runHi, value);
        }
        const uValues = [];
        for (let u = -sMax; u <= sMax + 1e-6; u += spacing) uValues.push(u);
        let room = 0;
        uValues.forEach(function (u) {
          const profile = at(Math.atan2(u, Math.max(sMax, 1)));
          room = Math.max(room, profile.reach);
        });
        const depths = [];
        let s = room;
        if (!(s > 0)) continue;
        depths.push(s);
        while (s > bite + 1e-6) {
          s -= bite;
          depths.push(s);
        }
        if (depths[depths.length - 1] > 0.05) depths.push(0);
        let entry = true;
        depths.forEach(function (depth) {
          const mark = points.length;
          const across = entry ? uValues : uValues.slice().reverse();
          const row = [];
          across.forEach(function (u) {
            const radius = Math.hypot(depth, u);
            const angle = Math.atan2(
              radial[1] * depth + uHat[1] * u,
              radial[0] * depth + uHat[0] * u
            );
            const profile = at(angle);
            if (!(profile.reach > 0.2) || radius > profile.reach + 0.2 || radius + 1e-4 < profile.inner) return;
            const cellX = center[0] + radial[0] * depth + uHat[0] * u;
            const cellY = center[1] + radial[1] * depth + uHat[1] * u;
            if (memory && !materialAt(memory, cellX, cellY, z, toolRadius)) return;
            row.push([cellX, cellY, z]);
          });
          if (row.length < 2) return;
          const safeZ = stock.max[2] + clearance;
          const link = points.length && !points[points.length - 1].rapid
            ? Math.hypot(row[0][0] - points[points.length - 1].x, row[0][1] - points[points.length - 1].y, row[0][2] - points[points.length - 1].z)
            : Infinity;
          const canLink = link <= spacing * 3 && fits(row[0]);
          if (!canLink) {
            previous = emitAxis(points, previous, [row[0][0], row[0][1], safeZ], axis, true, entry, null);
            previous = emitAxis(points, previous, row[0], axis, true, false, null);
            runLo = null;
            runHi = null;
          }
          for (let n = canLink ? 0 : 1; n < row.length; n += 1) {
            const prevTip = n === 0
              ? [points[points.length - 1].x, points[points.length - 1].y, points[points.length - 1].z]
              : row[n - 1];
            const gap = Math.hypot(row[n][0] - prevTip[0], row[n][1] - prevTip[1], row[n][2] - prevTip[2]);
            if ((n > 0 && gap > spacing * 2.5) || !fits(row[n])) {
              previous = emitAxis(points, previous, [prevTip[0], prevTip[1], safeZ], axis, true, false, null);
              previous = emitAxis(points, previous, [row[n][0], row[n][1], safeZ], axis, true, false, null);
              previous = emitAxis(points, previous, row[n], axis, true, false, null);
              runLo = null;
              runHi = null;
            }
            previous = emitAxis(points, previous, row[n], axis, false, false, params.feed);
            note(row[n]);
          }
          carveSweep(memory, points.slice(mark), params);
          entry = false;
        });
        previous = raiseClear(points, previous, stock, clearance);
      }
    });
    return stations;
  }

  function generateSimultaneousRough(mesh, params) {
    if (!mesh || typeof mesh.raycast !== "function") {
      throw new Error("Load an STL model first.");
    }
    const stepover = params.stepover;
    const spacing = params.pointSpacing;
    const stepdown = params.stepdown;
    const retract = params.retract;
    let radius = params.toolDiameter / 2;
    requirePositive(stepover, "Stepover");
    requirePositive(spacing, "Point spacing");
    requirePositive(stepdown, "Stepdown");
    requirePositive(retract, "Retract");
    requirePositive(params.toolDiameter, "Tool diameter");
    requirePositive(params.feed, "Feed");
    requirePositive(params.spindle, "Spindle");
    radius = tipRadius(params);
    const bMin = Number.isFinite(params.bMin) ? params.bMin : 0;
    const bMax = Number.isFinite(params.bMax) ? params.bMax : 120;
    const stickout = Number.isFinite(params.stickout) ? params.stickout : 30;
    if (!(bMax > bMin)) throw new Error("Machine B max must be greater than B min.");
    requirePositive(stickout, "Tool stickout");
    const source = mesh;
    const prepared = prepare(mesh, params);
    mesh = prepared.mesh;
    // Radial step per side pass follows the stepdown: bulk removal is not
    // flute-limited. The flute still bounds one orientation's axial span.
    const alongTool = stepdown;
    const clearance = Number(params.clearance) > 0 ? Number(params.clearance) : retract;
    const tilt = sideTilt(params);
    if (tilt == null) throw new Error("Machine B max must be greater than B min.");
    const points = [];
    // Memory of what the opener and each turn already carved, so the rotary
    // never spends revolutions peeling stock that is already gone.
    const memory = makeStockGrid(prepared.stock);
    let carried = 0;
    let opened = 0;
    const opener = openingPass(source, params, clearance);
    if (opener) {
      opener.points.forEach(function (point) { points.push(point); });
      carveSweep(memory, opener.points, params);
      carried = opener.stats && opener.stats.gougesAvoided || 0;
      opened = opener.stats && opener.stats.stepdowns || 0;
    }
    const turns = appendRotary(points, mesh, prepared.stock, params, tilt, alongTool, clearance, memory);
    if (!points.some(function (point) { return !point.rapid; })) {
      throw new Error("No simultaneous roughing passes. Add stock around the model or reduce the stock to leave.");
    }
    const toolpath = finishToolpath("simultaneous 5-axis roughing", params.toolType || "ball", params, points, 0);
    toolpath.tcp = true;
    toolpath.stats.stepdowns = Math.max(turns, 1);
    toolpath.stats.rotary = turns;
    if (opened && params.zClear === true) toolpath.stats.zClear = opened;
    if (carried) toolpath.stats.gougesAvoided = carried;
    recordFlute(toolpath, params, alongTool);
    toolpath.stats.tiltedPoints = points.filter(function (point) {
      return !point.rapid && point.k < 0.5;
    }).length;
    return avoidModel(mesh, withSetup(toolpath, prepared, params), params);
  }

  function axisFrame(axis) {
    const tool = norm(axis) || [0, 0, 1];
    const helper = Math.abs(tool[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const u = norm(cross(helper, tool)) || [1, 0, 0];
    const v = norm(cross(tool, u)) || [0, 1, 0];
    return { tool: tool, u: u, v: v };
  }

  // One orientation may only cover `flute` mm along the tool. The next band
  // is a new pass, so the shank above the flutes stays out of the cut.
  function axialBands(samples, axis, flute) {
    if (!(flute > 0) || samples.length < 2) return [samples];
    const tagged = samples.map(function (sample) {
      return {
        sample: sample,
        axial: sample.point[0] * axis[0] + sample.point[1] * axis[1] + sample.point[2] * axis[2]
      };
    });
    tagged.sort(function (a, b) { return b.axial - a.axial; });
    if (tagged[0].axial - tagged[tagged.length - 1].axial <= flute + 1e-6) return [samples];
    const bands = [];
    let start = 0;
    while (start < tagged.length) {
      const high = tagged[start].axial;
      let end = start + 1;
      while (end < tagged.length && high - tagged[end].axial <= flute + 1e-6) end += 1;
      const group = [];
      for (let i = start; i < end; i += 1) group.push(tagged[i].sample);
      bands.push(group);
      start = end;
    }
    return bands;
  }

  function indexBins(samples, indexAngle) {
    const bins = new Map();
    samples.forEach(function (sample) {
      const normal = sample.normal;
      const tilt = deg(Math.atan2(Math.hypot(normal[0], normal[1]), normal[2]));
      const azimuth = Math.atan2(normal[1], normal[0]) * 180 / Math.PI;
      const key = tilt < indexAngle / 2
        ? "top"
        : Math.round(tilt / indexAngle) + ":" + Math.round((((azimuth % 360) + 360) % 360) / indexAngle);
      let bin = bins.get(key);
      if (!bin) {
        bin = { samples: [], sum: [0, 0, 0] };
        bins.set(key, bin);
      }
      bin.samples.push(sample);
      bin.sum = add(bin.sum, normal);
    });
    const grouped = [];
    bins.forEach(function (bin) {
      const axis = norm(bin.sum);
      if (!axis || bin.samples.length < 2) return;
      grouped.push({ axis: axis, samples: bin.samples, tilt: Math.acos(Math.max(-1, Math.min(1, axis[2]))) });
    });
    grouped.sort(function (a, b) { return a.tilt - b.tilt; });
    return grouped;
  }

  function machineIndex(points, samples, locked, params, radius, retract, stepover, previous) {
    const frame = axisFrame(locked);
    const solved = solveBC(frame.tool, previous);
    const origin = samples[0].point;
    const rows = new Map();
    samples.forEach(function (sample) {
      const relative = sub(sample.point, origin);
      const copy = {
        point: sample.point,
        normal: sample.normal,
        u: dot(relative, frame.u),
        v: dot(relative, frame.v)
      };
      const row = Math.round(copy.v / stepover);
      if (!rows.has(row)) rows.set(row, []);
      rows.get(row).push(copy);
    });
    const keys = Array.from(rows.keys()).sort(function (a, b) { return a - b; });
    let started = false;

    function poseAtSample(sample) {
      const contact = driveContact(sample.point, sample.normal, params);
      const center = add(contact, scale(sample.normal, radius));
      return { tip: sub(center, scale(solved.axis, radius)), contact: contact };
    }

    function pushAt(sample, rapid, markIndex) {
      const posed = poseAtSample(sample);
      points.push({
        x: posed.tip[0], y: posed.tip[1], z: posed.tip[2],
        i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
        b: solved.b, c: solved.c,
        rapid: rapid, contact: posed.contact, index: markIndex || false
      });
      return posed.tip;
    }

    function retractFrom(tip) {
      points.push({
        x: tip[0] + solved.axis[0] * retract,
        y: tip[1] + solved.axis[1] * retract,
        z: tip[2] + solved.axis[2] * retract,
        i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
        b: solved.b, c: solved.c, rapid: true
      });
    }

    keys.forEach(function (key, index) {
      const row = rows.get(key).slice().sort(function (a, b) { return a.u - b.u; });
      if (index % 2 === 1) row.reverse();
      let lastTip = null;
      row.forEach(function (sample) {
        if (!started) {
          if (points.length) {
            const last = points[points.length - 1];
            points.push({
              x: last.x + last.i * retract, y: last.y + last.j * retract, z: last.z + last.k * retract,
              i: last.i, j: last.j, k: last.k, b: last.b, c: last.c, rapid: true
            });
          }
          const approach = poseAtSample(sample);
          points.push({
            x: approach.tip[0] + solved.axis[0] * retract,
            y: approach.tip[1] + solved.axis[1] * retract,
            z: approach.tip[2] + solved.axis[2] * retract,
            i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
            b: solved.b, c: solved.c, rapid: true, index: true
          });
          lastTip = pushAt(sample, false, false);
          started = true;
          return;
        }
        const next = poseAtSample(sample);
        const gap = lastTip ? Math.hypot(next.tip[0] - lastTip[0], next.tip[1] - lastTip[1], next.tip[2] - lastTip[2]) : 0;
        if (gap > stepover * 4) {
          const choice = linkChoice(gap, params);
          if (choice === "link") {
            const lift = linkLift(params);
            points.push({
              x: lastTip[0] + solved.axis[0] * lift,
              y: lastTip[1] + solved.axis[1] * lift,
              z: lastTip[2] + solved.axis[2] * lift,
              i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
              b: solved.b, c: solved.c, rapid: false
            });
            points.push({
              x: next.tip[0] + solved.axis[0] * lift,
              y: next.tip[1] + solved.axis[1] * lift,
              z: next.tip[2] + solved.axis[2] * lift,
              i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
              b: solved.b, c: solved.c, rapid: false
            });
          } else if (choice !== "stay") {
            retractFrom(lastTip);
            points.push({
              x: next.tip[0] + solved.axis[0] * retract,
              y: next.tip[1] + solved.axis[1] * retract,
              z: next.tip[2] + solved.axis[2] * retract,
              i: solved.axis[0], j: solved.axis[1], k: solved.axis[2],
              b: solved.b, c: solved.c, rapid: true
            });
          }
        }
        lastTip = pushAt(sample, false, false);
      });
    });
    return solved;
  }

  function generateIndexed(mesh, params) {
    if (!mesh || typeof mesh.raycast !== "function") {
      throw new Error("Load an STL model first.");
    }
    const rough = params.roughIndex === true;
    const source = mesh;
    const stepover = params.stepover;
    const spacing = params.pointSpacing;
    const stepdown = params.stepdown;
    const retract = params.retract;
    const indexAngle = Number.isFinite(params.indexAngle) && params.indexAngle > 0 ? params.indexAngle : 30;
    let radius = params.toolDiameter / 2;
    requirePositive(stepover, "Stepover");
    requirePositive(spacing, "Point spacing");
    requirePositive(retract, "Retract");
    requirePositive(params.toolDiameter, "Tool diameter");
    requirePositive(params.feed, "Feed");
    requirePositive(params.spindle, "Spindle");
    if (rough) requirePositive(stepdown, "Stepdown");
    radius = tipRadius(params);
    const bMin = Number.isFinite(params.bMin) ? params.bMin : 0;
    const bMax = Number.isFinite(params.bMax) ? params.bMax : 120;
    const stickout = Number.isFinite(params.stickout) ? params.stickout : 30;
    if (!(bMax > bMin)) throw new Error("Machine B max must be greater than B min.");
    requirePositive(stickout, "Tool stickout");
    const prepared = prepare(mesh, params);
    mesh = prepared.mesh;
    if (rough) {
      // Radial step per side pass follows the stepdown: bulk removal is not
      // flute-limited. The flute still bounds one orientation's axial span.
      const alongTool = stepdown;
      const clearance = Number(params.clearance) > 0 ? Number(params.clearance) : retract;
      const tilt = sideTilt(params);
      if (tilt == null) throw new Error("Machine B max must be greater than B min.");
      const points = [];
      // Memory of the carved stock: the opening pass eats into it first and
      // every station row after that, so stations skip what is already gone
      // and a station with nothing left never indexes C at all.
      const memory = makeStockGrid(prepared.stock);
      let carried = 0;
      let opened = 0;
      const opener = openingPass(source, params, clearance);
      if (opener) {
        opener.points.forEach(function (point) { points.push(point); });
        carveSweep(memory, opener.points, params);
        carried = opener.stats && opener.stats.gougesAvoided || 0;
        opened = opener.stats && opener.stats.stepdowns || 0;
      }
      const stations = appendStations(points, mesh, prepared.stock, params, tilt, alongTool, clearance, memory);
      if (!points.some(function (point) { return !point.rapid; })) {
        throw new Error("No indexed toolpath. Increase the index angle or add stock around the model.");
      }
      const toolpath = finishToolpath("auto index roughing", params.toolType || "ball", params, points, 0);
      toolpath.tcp = true;
      toolpath.stats.indexes = stations;
      toolpath.stats.stepdowns = stations;
      if (opened && params.zClear === true) toolpath.stats.zClear = opened;
      if (carried) toolpath.stats.gougesAvoided = carried;
      recordFlute(toolpath, params, alongTool);
      return avoidModel(mesh, withSetup(toolpath, prepared, params), params);
    }
    const found = collectAccessible(mesh, spacing, stickout, bMin, bMax);
    found.samples = keepAboveHolder(found.samples, mesh, params, prepared.stock);
    const bins = indexBins(found.samples, indexAngle).filter(function (bin) {
      const tilt = deg(bin.tilt);
      return tilt >= bMin - 0.5 && tilt <= bMax + 0.5;
    });
    if (!bins.length) {
      throw new Error("No index orientations. Raise B max or increase the index angle.");
    }
    const points = [];
    let previous = null;
    const flute = fluteLength(params);
    const alongTool = flute == null ? (rough ? stepdown : null) : axisBite(params, flute);
    const useRest = !rough && !!restParams(params);
    let shells = 0;
    let restSkipped = 0;
    bins.forEach(function (bin) {
      const locked = bin.axis;
      const bands = flute == null ? [bin.samples] : axialBands(bin.samples, locked, flute);
      bands.forEach(function (band) {
        let maxRoom = 0;
        const shelled = rough || flute != null || useRest;
        if (shelled) {
          band.forEach(function (sample) {
            let room = distanceToStock(sample.point, locked, prepared.stock) - leaveAlong(sample.normal, params);
            if (useRest) {
              const rested = applyRest(room, sample.normal, params);
              if (rested == null) {
                sample.skip = true;
                restSkipped += 1;
                return;
              }
              room = rested;
            }
            sample.skip = false;
            sample.room = room;
            if (room > maxRoom) maxRoom = room;
          });
        }
        const layers = shelled ? shellOffsets(maxRoom, rough && flute == null ? stepdown : (flute == null ? (stepdown > 0 ? stepdown : Math.max(maxRoom, 1e-6)) : alongTool), flute) : [0];
        layers.forEach(function (extra) {
          const layer = [];
          band.forEach(function (sample) {
            if (sample.skip) return;
            if (extra > 0 && sample.room + 1e-6 < extra) return;
            const point = add(sample.point, scale(locked, extra));
            layer.push({ point: point, normal: sample.normal });
          });
          if (layer.length < 2) return;
          previous = machineIndex(points, layer, locked, params, radius, retract, stepover, previous);
          shells += 1;
        });
      });
    });
    if (!points.some(function (point) { return !point.rapid; })) {
      if (restSkipped > 0) throw new Error("The rest operation already finished this surface. Nothing is left to cut.");
      throw new Error("No indexed toolpath. Increase the index angle or add stock around the model.");
    }
    const toolpath = finishToolpath(rough ? "auto index roughing" : "auto index finishing", params.toolType || "ball", params, points, 0);
    toolpath.tcp = true;
    toolpath.stats.indexes = bins.length;
    if (rough || (flute != null && shells > 1) || useRest) toolpath.stats.stepdowns = shells;
    if (flute != null) recordFlute(toolpath, params, alongTool);
    if (useRest) recordRest(toolpath, params, restSkipped);
    const builtPath = prependZClear(source, params, withSetup(toolpath, prepared, params));
    if (params.__skipAvoid) return builtPath;
    return avoidModel(mesh, builtPath, params);
  }

  function prependZClear(mesh, params, toolpath) {
    if (!params || params.zClear !== true) return toolpath;
    const clearance = Number(params.clearance) > 0 ? Number(params.clearance) : Number(params.retract);
    const flute = fluteLength(params);
    // Tilting strategies carve the lower stock from the sides, clear of the
    // chuck, so their vertical opening only exposes the top by one flute.
    // A vertical 3-axis finish cannot reach around, so it clears full depth.
    // generateRough also stops levels above a modeled fixture either way.
    const tilting = /index|simultaneous|spiral|5-axis/.test(toolpath.strategy || "");
    let layers;
    try {
      layers = generateRough(mesh, Object.assign({}, params, {
        clearance: clearance > 0 ? clearance : 8,
        zClear: false,
        depthLimit: flute != null && tilting ? flute : undefined
      }));
    } catch (error) {
      if (error && error.message && error.message.indexOf("No roughing levels") === 0) return toolpath;
      throw error;
    }
    const points = layers.points.concat(toolpath.points);
    toolpath.points = points;
    if (!toolpath.stats) toolpath.stats = {};
    toolpath.stats.stepdowns = layers.stats.stepdowns;
    toolpath.stats.zClear = layers.stats.stepdowns;
    if (layers.stats && layers.stats.gougesAvoided) {
      toolpath.stats.gougesAvoided = (toolpath.stats.gougesAvoided || 0) + layers.stats.gougesAvoided;
    }
    toolpath.stats.points = points.filter(function (point) { return !point.rapid; }).length;
    toolpath.stats.rapids = points.length - toolpath.stats.points;
    toolpath.stats.length = pathLength(points);
    return toolpath;
  }

  function generateRough(mesh, params) {
    if (!mesh || typeof mesh.raycast !== "function") {
      throw new Error("Load an STL model first.");
    }
    const stepover = params.stepover;
    const spacing = params.pointSpacing;
    // Bulk stock removal steps down by the stepdown alone: the flute does not
    // limit facing, because the cut only ever engages at the tip. Flute and
    // holder checks against what remains (model, fixture) run per point in
    // avoidModel.
    const bite = params.stepdown;
    const clearance = params.clearance;
    const toolRadius = params.toolDiameter / 2;
    const plunge = Number.isFinite(params.plunge) ? params.plunge : params.feed;
    requirePositive(stepover, "Stepover");
    requirePositive(spacing, "Point spacing");
    requirePositive(bite, "Stepdown");
    requirePositive(clearance, "Clearance");
    requirePositive(params.toolDiameter, "Tool diameter");
    requirePositive(params.feed, "Feed");
    requirePositive(plunge, "Plunge feed");
    requirePositive(params.spindle, "Spindle");
    const prepared = prepare(mesh, params);
    mesh = prepared.mesh;
    const stock = prepared.stock;
    const reach = toolRadius + prepared.radialLeave;
    const x0 = stock.min[0] + toolRadius;
    const x1 = stock.max[0] - toolRadius;
    const y0 = stock.min[1] + toolRadius;
    const y1 = stock.max[1] - toolRadius;
    if (x1 <= x0 || y1 <= y0) {
      throw new Error("Stock is smaller than the tool. Increase the stock or use a smaller tool.");
    }

    const xCount = Math.max(2, Math.floor((x1 - x0) / spacing) + 1);
    const yCount = Math.max(2, Math.floor((y1 - y0) / stepover) + 1);
    const columns = [];
    let deepest = Infinity;
    for (let row = 0; row < yCount; row += 1) {
      const y = y0 + (yCount === 1 ? 0 : (row / (yCount - 1)) * (y1 - y0));
      const rowPoints = [];
      for (let col = 0; col < xCount; col += 1) {
        const x = x0 + (xCount === 1 ? 0 : (col / (xCount - 1)) * (x1 - x0));
        let floor = floorAt(mesh, x, y, reach, prepared, stock);
        if (stock.shape === "round") {
          const stockRadius = (stock.max[0] - stock.min[0]) / 2 - toolRadius;
          const stockCenterX = (stock.min[0] + stock.max[0]) / 2;
          const stockCenterY = (stock.min[1] + stock.max[1]) / 2;
          if (Math.hypot(x - stockCenterX, y - stockCenterY) > stockRadius) floor = Infinity;
        }
        rowPoints.push({ x: x, y: y, floor: floor });
        deepest = Math.min(deepest, rowPoints[rowPoints.length - 1].floor);
      }
      columns.push(rowPoints);
    }

    // depthLimit caps a vertical opening pass, used when auto-index will
    // rotate B and take the deeper side stock within the flute length.
    const depthLimit = Number(params.depthLimit);
    // A fixture under the stock also caps the vertical reach: the holder must
    // clear the fixture face, so the tip stops `flute` above it at the deepest.
    const roughFixture = fixtureOf(params, stock);
    let floorLimit = Number.isFinite(depthLimit) && depthLimit > 0 ? stock.max[2] - depthLimit : -Infinity;
    if (roughFixture) {
      const reach = fluteLength(params) || Math.max(toolRadius * 2, 1);
      floorLimit = Math.max(floorLimit, roughFixture.top + 0.5 - reach);
    }
    const levels = [];
    let plane = stock.max[2];
    while (plane > deepest + 1e-6 && plane > floorLimit + 1e-6) {
      let next = plane - bite;
      if (next < deepest) next = deepest;
      if (next < floorLimit) next = floorLimit;
      if (next >= plane - 1e-6) break;
      levels.push(next);
      plane = next;
    }
    if (!levels.length) {
      throw new Error("No roughing levels. The stock does not extend above the stock-to-leave floor.");
    }

    const points = [];
    function push3(x, y, z, rapid, feed) {
      points.push({
        x: x, y: y, z: z,
        i: 0, j: 0, k: 1, b: 0, c: 0,
        rapid: rapid, feed: feed, contact: [x, y, z]
      });
    }

    levels.forEach(function (level, levelIndex) {
      // The material top at this level is the plane the last level cut, so a
      // rapid may come down to it and no further, then one plunge at plunge
      // feed opens the layer.
      const planeBefore = levelIndex === 0 ? stock.max[2] : levels[levelIndex - 1];
      for (let row = 0; row < columns.length; row += 1) {
        const forward = row % 2 === 0;
        const source = columns[row];
        const hits = [];
        for (let col = 0; col < source.length; col += 1) {
          const sample = source[forward ? col : source.length - 1 - col];
          if (sample.floor <= level + 1e-4) hits.push(sample);
          else hits.push(null);
        }
        let segment = [];
        function cutLayer(from) {
          for (let i = from; i < segment.length; i += 1) {
            push3(segment[i].x, segment[i].y, level, false, params.feed);
          }
        }
        function flush() {
          if (segment.length < 2) {
            segment = [];
            return;
          }
          const previous = points[points.length - 1];
          const gap = previous ? Math.hypot(segment[0].x - previous.x, segment[0].y - previous.y, level - previous.z) : Infinity;
          const dropping = previous && previous.z > level + 1e-4;
          const choice = previous && !dropping ? linkChoice(gap, params) : "retract";
          if (choice === "stay") {
            push3(segment[0].x, segment[0].y, level, false, params.feed);
            cutLayer(1);
          } else if (choice === "link") {
            const z = Math.min(stock.max[2] + clearance, level + linkLift(params));
            push3(previous.x, previous.y, z, false, params.feed);
            push3(segment[0].x, segment[0].y, z, false, params.feed);
            push3(segment[1].x, segment[1].y, level, false, plunge);
            cutLayer(2);
          } else {
            const safeZ = stock.max[2] + clearance;
            if (previous && previous.z < safeZ - 1e-6) push3(previous.x, previous.y, safeZ, true);
            push3(segment[0].x, segment[0].y, safeZ, true);
            const engageZ = Math.min(safeZ, planeBefore);
            if (engageZ < safeZ - 1e-6) push3(segment[0].x, segment[0].y, engageZ, true);
            // Plunge straight down at the row start, then the whole row cuts
            // flat at one Z: a layer is finished before Z steps down again.
            push3(segment[0].x, segment[0].y, level, false, plunge);
            cutLayer(1);
          }
          segment = [];
        }
        hits.forEach(function (hit) {
          if (!hit) {
            flush();
            return;
          }
          segment.push(hit);
        });
        flush();
      }
    });

    if (!points.some(function (point) { return !point.rapid; })) {
      throw new Error("No roughing toolpath. Lower the stock to leave or raise the stock.");
    }
    const toolpath = finishToolpath("roughing, Z layers", "flat", params, points, 0);
    toolpath.tcp = false;
    toolpath.stats.stepdowns = levels.length;
    recordFlute(toolpath, params, bite);
    return avoidModel(mesh, withSetup(toolpath, prepared, params), params);
  }

  function floorAt(mesh, x, y, reach, prepared, stock) {
    const offsets = [
      [0, 0], [1, 0], [-1, 0], [0, 1], [0, -1],
      [0.707, 0.707], [0.707, -0.707], [-0.707, 0.707], [-0.707, -0.707]
    ];
    let highest = null;
    offsets.forEach(function (offset) {
      const hit = mesh.raycast(x + offset[0] * reach, y + offset[1] * reach);
      if (hit && (highest === null || hit.z > highest)) highest = hit.z;
    });
    if (highest === null) return stock.min[2];
    return highest + prepared.axialLeave;
  }

  // Allocation-free closest point on a triangle: this runs millions of times
  // per toolpath, and the vector helpers' per-call arrays dominated the
  // collision sweep. Same operations in the same order as the vector form.
  function closestOnTriangle(point, tri) {
    const ax = tri.a[0], ay = tri.a[1], az = tri.a[2];
    const bx = tri.b[0], by = tri.b[1], bz = tri.b[2];
    const cx = tri.c[0], cy = tri.c[1], cz = tri.c[2];
    const px = point[0], py = point[1], pz = point[2];
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) return tri.a.slice();
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) return tri.b.slice();
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const v = d1 / (d1 - d3);
      return [ax + abx * v, ay + aby * v, az + abz * v];
    }
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) return tri.c.slice();
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const w = d2 / (d2 - d6);
      return [ax + acx * w, ay + acy * w, az + acz * w];
    }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
      const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
      return [bx + (cx - bx) * w, by + (cy - by) * w, bz + (cz - bz) * w];
    }
    const denom = 1 / (va + vb + vc);
    const v = vb * denom;
    const w = vc * denom;
    return [ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w];
  }

  function pointInTriangle(point, tri) {
    const closest = closestOnTriangle(point, tri);
    return len(sub(closest, point)) < 1e-4;
  }

  // Holder body above the flute, out to the stickout (gauge line). A stickout
  // no longer than the flute leaves no holder to check.
  function holderRadiusOf(params) {
    const holder = Number(params && params.holderDiameter);
    if (Number.isFinite(holder) && holder > 0) return holder / 2;
    const diameter = Number(params && params.toolDiameter);
    return Number.isFinite(diameter) && diameter > 0 ? diameter / 2 : 0;
  }

  // Fixture cylinder for collision checks, centered on the stock. The setup
  // already built one in work coordinates; this rebuild accepts raw params so
  // avoidModel can work from a toolpath plus its params alone.
  function fixtureOf(params, stock) {
    const diameter = Number(params && params.fixtureDiameter);
    if (!Number.isFinite(diameter) || diameter <= 0) return null;
    const top = Number.isFinite(params.fixtureTop) ? params.fixtureTop : 0;
    const height = Number.isFinite(params.fixtureHeight) && params.fixtureHeight > 0 ? params.fixtureHeight : 80;
    const cx = stock && stock.min != null ? (stock.min[0] + stock.max[0]) / 2 : 0;
    const cy = stock && stock.min != null ? (stock.min[1] + stock.max[1]) / 2 : 0;
    return { radius: diameter / 2, top: top, bottom: top - height, cx: cx, cy: cy };
  }

  // Closest approach of the cutter to the fixture cylinder. The flute body
  // plus the holder above it is sampled along the tool axis; a sample inside
  // the cylinder's footprint and below its top face is a collision. This is
  // the machine's own structure, so it is checked everywhere the model is.
  function fixtureContact(tip, axis, params, fixture) {
    if (!fixture || !(fixture.radius > 0)) return null;
    const toolAxis = norm(axis) || [0, 0, 1];
    const radius = Number(params.toolDiameter) / 2;
    if (!(radius > 0)) return null;
    const type = params.toolType || "flat";
    const flute = fluteLength(params) || Math.max(radius * 2, 1);
    const stickout = Number(params.stickout);
    const top = Number.isFinite(stickout) && stickout > flute ? stickout : flute;
    const holderRadius = top > flute ? Math.max(holderRadiusOf(params), radius) : 0;
    const allow = Math.max(0.08, radius * 0.02);
    const tipR = tipRadius(params);
    const ball = type === "ball" || type === "taperball" || type === "bull";
    const taper = type === "taper" || type === "taperball" || type === "chamfer"
      ? Math.tan(rad(Number(params.taperAngle) || 0))
      : 0;
    const base = type === "taperball" ? radius : Math.max(tipR, 0.05);
    function radiusAt(distance) {
      if (distance <= 0) return ball ? radius : Math.max(tipR, 0.05);
      if (distance < flute) return taper > 0 ? Math.min(base + distance * taper, radius) : radius;
      return holderRadius > 0 ? holderRadius : radius;
    }
    let worst = null;
    const step = Math.max(0.5, top / 120);
    for (let distance = 0; distance <= top + 1e-6; distance += step) {
      const px = tip[0] + toolAxis[0] * distance;
      const py = tip[1] + toolAxis[1] * distance;
      const pz = tip[2] + toolAxis[2] * distance;
      if (pz > fixture.top + allow) continue;
      const offset = Math.hypot(px - fixture.cx, py - fixture.cy);
      const limit = fixture.radius + radiusAt(distance) - allow;
      if (offset < limit) {
        const depth = Math.max(0, Math.min(limit - offset, fixture.top + allow - pz));
        if (!worst || depth > worst.depth) worst = { part: "fixture", depth: depth };
      }
    }
    return worst;
  }

  // Which part of the cutter crosses the model: "tip" (ball or end face),
  // "shank" (flute body), or "holder" (the solid above the flute). Touching
  // the cutting surface is allowed, so contact only counts past a small margin.
  // One or two local grid queries and one closest-point test per triangle.
  // Sampling every edge of every triangle made generation stall on a real STL.
  function toolContact(mesh, tip, axis, params) {
    if (!mesh || typeof mesh.trianglesNear !== "function") return null;
    const toolAxis = norm(axis) || [0, 0, 1];
    const radius = Number(params.toolDiameter) / 2;
    if (!(radius > 0)) return null;
    const type = params.toolType || "flat";
    const flute = fluteLength(params) || Math.max(radius * 2, 1);
    const stickout = Number(params.stickout);
    const holderTop = Number.isFinite(stickout) && stickout > flute ? stickout : flute;
    const holderRadius = holderTop > flute ? Math.max(holderRadiusOf(params), radius) : 0;
    const allow = Math.max(0.08, radius * 0.02);
    const tipR = tipRadius(params);
    const ball = type === "ball" || type === "taperball" || type === "bull";
    const ballRadius = type === "bull" ? Math.max(tipR, 0.05) : (type === "taperball" ? radius : (type === "taper" ? Math.max(tipR, 0.05) : radius));
    const ballCenter = ball ? add(tip, scale(toolAxis, ballRadius)) : tip;
    const reach = Math.max(flute, holderTop);
    const bounds = mesh.bounds;
    if (bounds) {
      if (toolAxis[2] > 0.98 && tip[2] > bounds.max[2] + allow) return null;
      const far = add(tip, scale(toolAxis, reach));
      const pad = Math.max(radius, holderRadius) + allow;
      if (Math.max(tip[0], far[0]) + pad < bounds.min[0] || Math.min(tip[0], far[0]) - pad > bounds.max[0] ||
          Math.max(tip[1], far[1]) + pad < bounds.min[1] || Math.min(tip[1], far[1]) - pad > bounds.max[1] ||
          Math.max(tip[2], far[2]) + pad < bounds.min[2] || Math.min(tip[2], far[2]) - pad > bounds.max[2]) {
        return null;
      }
    }

    // Tool-cylindrical placement of one world point, kept in two scalars so
    // the per-triangle sweep allocates nothing. This is the hottest loop in
    // the app: every toolpath point, plus interpolation checks, lands here.
    let placeAxial = 0;
    let placeRadial = 0;
    function radialPlace(qx, qy, qz) {
      const rx = qx - tip[0];
      const ry = qy - tip[1];
      const rz = qz - tip[2];
      const axial = rx * toolAxis[0] + ry * toolAxis[1] + rz * toolAxis[2];
      const radial2 = Math.max(0, rx * rx + ry * ry + rz * rz - axial * axial);
      placeAxial = axial;
      placeRadial = Math.sqrt(radial2);
    }

    function limitRadius(axial) {
      if (type === "taper" || type === "taperball" || type === "chamfer") {
        const angle = Math.tan(rad(Number(params.taperAngle) || 0));
        const base = type === "taperball" ? radius : Math.max(tipR, 0.05);
        return Math.max(0.05, base + Math.max(0, axial) * angle);
      }
      return radius;
    }

    function inShankPlace() {
      const limit = limitRadius(placeAxial) - allow;
      if (!(limit > 0)) return null;
      const shankStart = ball ? ballRadius + allow : allow;
      if (placeAxial > shankStart && placeAxial < flute + allow && placeRadial < limit) {
        return { part: "shank", depth: limit - placeRadial };
      }
      return null;
    }

    function inHolderPlace() {
      if (!(holderRadius > 0)) return null;
      const limit = holderRadius - allow;
      if (!(limit > 0)) return null;
      if (placeAxial > flute + allow && placeAxial < holderTop + allow && placeRadial < limit) {
        return { part: "holder", depth: limit - placeRadial };
      }
      return null;
    }

    const box = Math.max(radius, holderRadius) + allow + 0.5;
    const useBvh = typeof mesh.nearCapsule === "function";
    // Candidate lists, one per cutter region, instead of one fat capsule
    // spanning the whole tool at holder radius. A detail tool hugging the
    // surface then only pays for triangles its tip can actually reach, and
    // the holder query high above the surface usually comes back empty.
    let tipNear;
    let bodyNear;
    if (useBvh) {
      const tipRadius = (ball ? ballRadius : Math.max(tipR, radius)) + allow;
      tipNear = mesh.nearCapsule(ball ? ballCenter : tip, toolAxis, 0.001, tipRadius);
      bodyNear = mesh.nearCapsule(tip, toolAxis, flute, limitRadius(flute) + allow);
      if (holderTop > flute) {
        const holderNear = mesh.nearCapsule(tip, toolAxis, holderTop, holderRadius + allow);
        for (let t = 0; t < holderNear.length; t += 1) bodyNear.push(holderNear[t]);
      }
    } else {
      tipNear = mesh.trianglesNear(
        [tip[0] - box, tip[1] - box, tip[2] - box],
        [tip[0] + box, tip[1] + box, tip[2] + box]
      );
      bodyNear = tipNear;
    }
    const near = tipNear;
    const discRadius = type === "bull"
      ? Math.max(0, radius - ballRadius)
      : (type === "taper" || type === "chamfer" ? Math.max(tipR, 0) : (ball ? 0 : radius));
    const checkDisc = discRadius > allow;

    // Per-triangle bounding sphere, computed once and cached on the face.
    // Dense meshes put hundreds of surface-hugging triangles in every query
    // box; almost all clear the cutter and are rejected on this sphere
    // before the exact closest-point test runs.
    function boundingSphere(tri) {
      let bs = tri._bs;
      if (bs === undefined) {
        const cx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
        const cy = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
        const cz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
        const ra = Math.hypot(tri.a[0] - cx, tri.a[1] - cy, tri.a[2] - cz);
        const rb = Math.hypot(tri.b[0] - cx, tri.b[1] - cy, tri.b[2] - cz);
        const rc = Math.hypot(tri.c[0] - cx, tri.c[1] - cy, tri.c[2] - cz);
        bs = [cx, cy, cz, Math.max(ra, rb, rc)];
        tri._bs = bs;
      }
      return bs;
    }

    // True when no point of the triangle can land in the flute or holder
    // band: entirely below the shank start, or wholly outside the widest
    // radius the cutter presents along its axis.
    function clearsBody(tri) {
      const bs = boundingSphere(tri);
      const axC = (bs[0] - tip[0]) * toolAxis[0] + (bs[1] - tip[1]) * toolAxis[1] + (bs[2] - tip[2]) * toolAxis[2];
      const shankStart = ball ? ballRadius + allow : allow;
      if (axC + bs[3] <= shankStart) return true;
      const axHi = Math.min(axC + bs[3], Math.max(flute, holderTop));
      const widest = Math.max(limitRadius(axHi), holderRadius);
      const dx = bs[0] - tip[0] - toolAxis[0] * axC;
      const dy = bs[1] - tip[1] - toolAxis[1] * axC;
      const dz = bs[2] - tip[2] - toolAxis[2] * axC;
      const axisDist = Math.sqrt(Math.max(0, dx * dx + dy * dy + dz * dz));
      return axisDist - bs[3] >= widest + allow;
    }

    function ballHit(tri) {
      const bs = boundingSphere(tri);
      const gx = bs[0] - ballCenter[0];
      const gy = bs[1] - ballCenter[1];
      const gz = bs[2] - ballCenter[2];
      if (Math.sqrt(gx * gx + gy * gy + gz * gz) - bs[3] >= ballRadius - allow) return null;
      const closestBall = closestOnTriangle(ballCenter, tri);
      const bx = closestBall[0] - ballCenter[0];
      const by = closestBall[1] - ballCenter[1];
      const bz = closestBall[2] - ballCenter[2];
      const gap = Math.sqrt(bx * bx + by * by + bz * bz);
      if (gap < ballRadius - allow) return { part: "tip", depth: ballRadius - allow - gap };
      return null;
    }

    function bodyHit(tri) {
      if (clearsBody(tri)) return null;
      const closestTip = closestOnTriangle(tip, tri);
      radialPlace(closestTip[0], closestTip[1], closestTip[2]);
      const shankHit = inShankPlace();
      if (shankHit) return shankHit;
      const holderHit = inHolderPlace();
      if (holderHit) return holderHit;
      if (checkDisc && placeRadial <= discRadius + allow) {
        const normal = tri.n || [0, 0, 1];
        const outside = (tip[0] - closestTip[0]) * normal[0] + (tip[1] - closestTip[1]) * normal[1] + (tip[2] - closestTip[2]) * normal[2];
        const cosine = Math.max(-1, Math.min(1, normal[0] * toolAxis[0] + normal[1] * toolAxis[1] + normal[2] * toolAxis[2]));
        const sine = Math.sqrt(Math.max(0, 1 - cosine * cosine));
        if (outside < discRadius * sine - allow) return { part: "tip", depth: discRadius * sine - allow - outside };
      }
      return null;
    }

    for (let t = 0; t < tipNear.length; t += 1) {
      if (ball) {
        const hit = ballHit(tipNear[t]);
        if (hit) return hit;
      }
    }
    for (let t = 0; t < bodyNear.length; t += 1) {
      const hit = bodyHit(bodyNear[t]);
      if (hit) return hit;
    }
    // The per-region capsules already spanned tip to the holder top, so the
    // vertex-and-midspan shank pass runs over the same list; the grid
    // fallback keeps its separate upper query below.
    if (useBvh) {
      const shankPoint = add(tip, scale(toolAxis, reach * 0.5));
      for (let t = 0; t < bodyNear.length; t += 1) {
        const tri = bodyNear[t];
        if (clearsBody(tri)) continue;
        radialPlace(tri.a[0], tri.a[1], tri.a[2]);
        const vA = inShankPlace() || inHolderPlace();
        if (vA) return vA;
        radialPlace(tri.b[0], tri.b[1], tri.b[2]);
        const vB = inShankPlace() || inHolderPlace();
        if (vB) return vB;
        radialPlace(tri.c[0], tri.c[1], tri.c[2]);
        const vC = inShankPlace() || inHolderPlace();
        if (vC) return vC;
        const closestShank = closestOnTriangle(shankPoint, tri);
        radialPlace(closestShank[0], closestShank[1], closestShank[2]);
        const vS = inShankPlace() || inHolderPlace();
        if (vS) return vS;
      }
      return null;
    }
    if (reach <= box * 2) return null;
    const shankFrom = add(tip, scale(toolAxis, box * 2));
    const shankTo = add(tip, scale(toolAxis, reach));
    const upper = mesh.trianglesNear(
      [
        Math.min(shankFrom[0], shankTo[0]) - box,
        Math.min(shankFrom[1], shankTo[1]) - box,
        Math.min(shankFrom[2], shankTo[2]) - box
      ],
      [
        Math.max(shankFrom[0], shankTo[0]) + box,
        Math.max(shankFrom[1], shankTo[1]) + box,
        Math.max(shankFrom[2], shankTo[2]) + box
      ]
    );
    const shankPoint = add(tip, scale(toolAxis, (box * 2 + reach) * 0.5));
    for (let t = 0; t < upper.length; t += 1) {
      const tri = upper[t];
      if (clearsBody(tri)) continue;
      radialPlace(tri.a[0], tri.a[1], tri.a[2]);
      const vA = inShankPlace() || inHolderPlace();
      if (vA) return vA;
      radialPlace(tri.b[0], tri.b[1], tri.b[2]);
      const vB = inShankPlace() || inHolderPlace();
      if (vB) return vB;
      radialPlace(tri.c[0], tri.c[1], tri.c[2]);
      const vC = inShankPlace() || inHolderPlace();
      if (vC) return vC;
      const closestShank = closestOnTriangle(shankPoint, tri);
      radialPlace(closestShank[0], closestShank[1], closestShank[2]);
      const vS = inShankPlace() || inHolderPlace();
      if (vS) return vS;
    }
    return null;
  }

  // True when any part of the cutter, holder included, crosses the model.
  function toolGouges(mesh, tip, axis, params) {
    return toolContact(mesh, tip, axis, params) != null;
  }

  function pushOffModel(mesh, tip, axis, params, fixture) {
    const toolAxis = norm(axis) || [0, 0, 1];
    function blocked(at) {
      if (toolGouges(mesh, at, toolAxis, params)) return true;
      return fixtureContact(at, toolAxis, params, fixture) != null;
    }
    if (!blocked(tip)) return 0;
    const flute = fluteLength(params) || Number(params.toolDiameter) || 8;
    const stickout = Number(params.stickout);
    const limit = Math.max(Number(params.retract) || 0, Number(params.clearance) || 0, flute,
      Number.isFinite(stickout) ? stickout : 0, 8);
    if (blocked(add(tip, scale(toolAxis, limit)))) return null;
    let low = 0;
    let high = limit;
    for (let step = 0; step < 6; step += 1) {
      const mid = (low + high) / 2;
      if (blocked(add(tip, scale(toolAxis, mid)))) low = mid;
      else high = mid;
    }
    return high;
  }

  // Per-point collision decisions for points[start:end). Each point is
  // independent, so a worker pool can cover ranges in parallel and merge in
  // index order; avoidModel uses this same function single-threaded, which
  // keeps pooled and local results identical by construction.
  function sweepRange(mesh, points, start, end, toolParams, fixture) {
    const out = new Array(end - start);
    for (let index = start; index < end; index += 1) {
      const point = points[index];
      if (point.checked) {
        out[index - start] = null;
        out[index - start] = { point: point };
        continue;
      }
      const axis = norm([point.i || 0, point.j || 0, point.k == null ? 1 : point.k]) || [0, 0, 1];
      const tip = [point.x, point.y, point.z];
      const hit = toolContact(mesh, tip, axis, toolParams) ||
        fixtureContact(tip, axis, toolParams, fixture);
      const push = pushOffModel(mesh, tip, axis, toolParams, fixture);
      if (push == null) {
        out[index - start] = { drop: true, part: hit ? hit.part : null };
        continue;
      }
      if (push > 0.05) {
        const lifted = Object.assign({}, point, {
          x: tip[0] + axis[0] * push,
          y: tip[1] + axis[1] * push,
          z: tip[2] + axis[2] * push,
          adjusted: push
        });
        if (hit) lifted.hitPart = hit.part;
        out[index - start] = { point: lifted, lifted: true, part: hit ? hit.part : null };
        continue;
      }
      out[index - start] = { point: point };
    }
    return out;
  }

  // The tool/fixture collision context shared by the sweep and the finisher.
  function avoidParams(toolpath, params) {
    const toolParams = Object.assign({}, params || {}, {
      toolType: (params && params.toolType) || (toolpath.tool && toolpath.tool.type) || "flat",
      toolDiameter: (params && params.toolDiameter) || (toolpath.tool && toolpath.tool.diameter) || 0,
      flute: (params && params.flute) || (toolpath.tool && toolpath.tool.flute) || 0,
      taperAngle: (params && params.taperAngle) || (toolpath.tool && toolpath.tool.taperAngle) || 0,
      cornerRadius: params && params.cornerRadius,
      tipDiameter: params && params.tipDiameter,
      holderDiameter: params && params.holderDiameter,
      stickout: params && params.stickout,
      fixtureDiameter: params && params.fixtureDiameter,
      fixtureTop: params && params.fixtureTop,
      fixtureHeight: params && params.fixtureHeight
    });
    return { toolParams: toolParams, fixture: fixtureOf(toolParams, toolpath.stock) };
  }

  // Sweep (optional, may have run on a worker pool) + link guarding + stats.
  function avoidFinish(mesh, toolpath, params, swept) {
    if (!toolpath || !toolpath.points || !mesh || typeof mesh.trianglesNear !== "function") return toolpath;
    const context = avoidParams(toolpath, params);
    const toolParams = context.toolParams;
    const fixture = context.fixture;
    if (!swept) {
      swept = sweepRange(mesh, toolpath.points, 0, toolpath.points.length, toolParams, fixture);
    }
    const kept = [];
    const partsHit = { tip: 0, shank: 0, holder: 0, fixture: 0 };
    let moved = 0;
    let dropped = 0;
    swept.forEach(function (decision) {
      if (decision == null) {
        kept.push(decision.point);
        return;
      }
      if (decision.drop) {
        dropped += 1;
        if (decision.part) partsHit[decision.part] += 1;
        return;
      }
      if (decision.lifted) {
        moved += 1;
        if (decision.part) partsHit[decision.part] += 1;
      }
      kept.push(decision.point);
    });
    const guarded = [];
    let relinked = 0;
    function poseAt(point) {
      return {
        axis: norm([point.i || 0, point.j || 0, point.k == null ? 1 : point.k]) || [0, 0, 1],
        tip: [point.x, point.y, point.z]
      };
    }
    kept.forEach(function (point) {
      const previous = guarded[guarded.length - 1];
      const bothChecked = point.checked && previous && previous.checked;
      if (!previous || bothChecked) {
        guarded.push(point);
        return;
      }
      const length = Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z);
      const swing = Math.hypot(point.b - previous.b, point.c - previous.c);
      if (point.rapid && previous.rapid && swing < 1e-6 && length < 1e-6) {
        guarded.push(point);
        return;
      }
      const steps = Math.min(10, Math.max(1, Math.ceil(Math.max(length / Math.max(Number(toolParams.toolDiameter) || 1, 1), swing / 8))));
      let hits = null;
      for (let step = 1; step < steps; step += 1) {
        const mix = step / steps;
        const tip = [
          previous.x + (point.x - previous.x) * mix,
          previous.y + (point.y - previous.y) * mix,
          previous.z + (point.z - previous.z) * mix
        ];
        const axis = norm([
          previous.i + (point.i - previous.i) * mix,
          previous.j + (point.j - previous.j) * mix,
          previous.k + (point.k - previous.k) * mix
        ]) || [0, 0, 1];
        const contact = toolContact(mesh, tip, axis, toolParams) ||
          fixtureContact(tip, axis, toolParams, fixture);
        if (contact) {
          hits = contact;
          break;
        }
      }
      if (!hits) {
        guarded.push(point);
        return;
      }
      partsHit[hits.part] += 1;
      const from = poseAt(previous);
      const to = poseAt(point);
      let lift = Math.max(Number(toolParams.retract) || 0, Number(toolParams.clearance) || 0, 8);
      const stock = toolpath.stock;
      if (stock && stock.max && from.axis[2] > 0.2 && to.axis[2] > 0.2) {
        const safeZ = stock.max[2] + Math.max(Number(toolParams.clearance) || 0, 1);
        lift = Math.max(lift, (safeZ - previous.z) / from.axis[2], (safeZ - point.z) / to.axis[2], 0);
      } else {
        const height = stock && stock.max ? stock.max[2] - stock.min[2] : 0;
        lift = Math.max(lift, height, Number(toolParams.flute) || 0);
      }
      guarded.push({
        x: previous.x + from.axis[0] * lift,
        y: previous.y + from.axis[1] * lift,
        z: previous.z + from.axis[2] * lift,
        i: from.axis[0], j: from.axis[1], k: from.axis[2],
        b: previous.b, c: previous.c, rapid: true
      });
      guarded.push({
        x: point.x + to.axis[0] * lift,
        y: point.y + to.axis[1] * lift,
        z: point.z + to.axis[2] * lift,
        i: to.axis[0], j: to.axis[1], k: to.axis[2],
        b: point.b, c: point.c, rapid: true
      });
      guarded.push(point);
      moved += 1;
      relinked += 1;
    });
    if (!guarded.some(function (point) { return !point.rapid; })) {
      throw new Error("The tool cannot reach this surface without going through the model.");
    }
    guarded.forEach(function (point) { point.checked = true; });
    toolpath.points = guarded;
    if (toolpath.stats) {
      const cuts = guarded.filter(function (point) { return !point.rapid; });
      toolpath.stats.points = cuts.length;
      toolpath.stats.rapids = guarded.length - cuts.length;
      toolpath.stats.length = pathLength(guarded);
      toolpath.stats.gougesAvoided = (toolpath.stats.gougesAvoided || 0) + moved + dropped;
      toolpath.stats.adjusted = (toolpath.stats.adjusted || 0) + moved;
      toolpath.stats.dropped = (toolpath.stats.dropped || 0) + dropped;
      toolpath.stats.relinked = (toolpath.stats.relinked || 0) + relinked;
      toolpath.stats.collisions = {
        tip: (toolpath.stats.collisions && toolpath.stats.collisions.tip || 0) + partsHit.tip,
        shank: (toolpath.stats.collisions && toolpath.stats.collisions.shank || 0) + partsHit.shank,
        holder: (toolpath.stats.collisions && toolpath.stats.collisions.holder || 0) + partsHit.holder,
        fixture: (toolpath.stats.collisions && toolpath.stats.collisions.fixture || 0) + partsHit.fixture
      };
    }
    return toolpath;
  }

  function avoidModel(mesh, toolpath, params) {
    if (!toolpath || !toolpath.points || !mesh || typeof mesh.trianglesNear !== "function") return toolpath;
    return avoidFinish(mesh, toolpath, params, null);
  }

  function withSetup(toolpath, prepared, params) {
    toolpath.modelName = params.modelName || "model";
    toolpath.stock = prepared.stock;
    toolpath.origin = prepared.origin;
    toolpath.modelBounds = prepared.model;
    toolpath.fixture = prepared.fixture || null;
    toolpath.leave = { radial: prepared.radialLeave, axial: prepared.axialLeave };
    toolpath.pivot = [
      Number(params.pivotX) || 0,
      Number(params.pivotY) || 0,
      Number(params.pivotZ) || 0
    ];
    toolpath.modelCenterBottom = [
      (prepared.model.min[0] + prepared.model.max[0]) / 2,
      (prepared.model.min[1] + prepared.model.max[1]) / 2,
      prepared.model.min[2]
    ];
    if (params && params.cutUnder === true && toolpath.stats) toolpath.stats.cutUnder = true;
    return toolpath;
  }

  function pathLength(points) {
    let total = 0;
    for (let i = 1; i < points.length; i += 1) {
      if (points[i].rapid || points[i - 1].rapid) continue;
      total += Math.hypot(
        points[i].x - points[i - 1].x,
        points[i].y - points[i - 1].y,
        points[i].z - points[i - 1].z
      );
    }
    return total;
  }

  function finishToolpath(strategy, toolType, params, points, singularities) {
    const cuts = points.filter(function (point) { return !point.rapid; });
    // A loop, not Math.min.apply: big indexed toolpaths run past the
    // browser's apply argument limit and blow the worker stack.
    const range = function (key) {
      let low = Infinity;
      let high = -Infinity;
      for (let i = 0; i < cuts.length; i += 1) {
        const value = cuts[i][key];
        if (value < low) low = value;
        if (value > high) high = value;
      }
      return { min: low, max: high };
    };
    return {
      strategy: strategy,
      tool: {
        type: toolType,
        diameter: params.toolDiameter,
        number: params.toolNumber || 1,
        flute: fluteLength(params),
        taperAngle: Number(params.taperAngle) > 0 ? Number(params.taperAngle) : 0
      },
      feed: params.feed,
      spindle: params.spindle,
      points: points,
      stats: {
        points: cuts.length,
        rapids: points.length - cuts.length,
        length: pathLength(points),
        b: range("b"),
        c: range("c"),
        singularities: singularities,
        axisSwing: axisSwing(points)
      }
    };
  }

  function axisSwing(points) {
    let maxTurn = 0;
    let previous = null;
    points.forEach(function (point) {
      if (point.rapid) {
        previous = null;
        return;
      }
      if (previous) {
        const cosine = Math.max(-1, Math.min(1, previous.i * point.i + previous.j * point.j + previous.k * point.k));
        maxTurn = Math.max(maxTurn, deg(Math.acos(cosine)));
      }
      previous = point;
    });
    return maxTurn;
  }

  function fmt(value) {
    return (Math.round(value * 1000) / 1000).toFixed(3);
  }

  function toGcode(toolpath) {
    const tool = toolpath.tool;
    const lines = [
      "(independent " + toolpath.strategy + " of " + (toolpath.modelName || "model") + ")",
      "(BC machine, TCP, tool tip in workpiece coordinates)",
      "(X Y Z linear, B about Y, C about Z, spindle machine +Z)",
      "(tool " + tool.type + " D" + fmt(tool.diameter) + ")"
    ];
    if (tool.taperAngle) {
      lines.push("(taper half-angle " + fmt(tool.taperAngle) + " deg)");
    }
    if (toolpath.stats && toolpath.stats.flute) {
      lines.push("(flute length " + fmt(toolpath.stats.flute) + " mm, max depth of cut " + fmt(toolpath.stats.depthOfCut) + " mm)");
    }
    if (toolpath.stats && toolpath.stats.restFrom) {
      lines.push("(rest from " + toolpath.stats.restFrom + ")");
    }
    if (toolpath.stats && toolpath.stats.zClear) {
      lines.push("(Z layers cleared first, " + toolpath.stats.zClear + " stepdowns)");
    }
    if (toolpath.stats && toolpath.stats.cutUnder) {
      lines.push("(machines under the model)");
    }
    lines.push(
      "(WCS origin in model coordinates X" + fmt(toolpath.origin[0]) + " Y" + fmt(toolpath.origin[1]) + " Z" + fmt(toolpath.origin[2]) + ")",
    );
    const pivot = toolpath.pivot || [0, 0, 0];
    if (Math.abs(pivot[0]) > 1e-9 || Math.abs(pivot[1]) > 1e-9 || Math.abs(pivot[2]) > 1e-9) {
      const bottom = toolpath.modelCenterBottom || [0, 0, 0];
      const at90 = pivotPoint(bottom, pivot, 90, 0);
      lines.push("(trunnion center in WCS at B0 C0 X" + fmt(pivot[0]) + " Y" + fmt(pivot[1]) + " Z" + fmt(pivot[2]) + ")");
      lines.push("(model center bottom at B90 C0 X" + fmt(at90[0]) + " Y" + fmt(at90[1]) + " Z" + fmt(at90[2]) + ")");
    }
    lines.push(
      "(stock min X" + fmt(toolpath.stock.min[0]) + " Y" + fmt(toolpath.stock.min[1]) + " Z" + fmt(toolpath.stock.min[2]) +
        " max X" + fmt(toolpath.stock.max[0]) + " Y" + fmt(toolpath.stock.max[1]) + " Z" + fmt(toolpath.stock.max[2]) + ")",
      "(stock to leave radial " + fmt(toolpath.leave.radial) + " axial " + fmt(toolpath.leave.axial) + ")",
      "G21",
      "G90",
      "G17",
      "G54",
      "T" + tool.number + " M6",
      "S" + Math.round(toolpath.spindle) + " M3",
      (toolpath.tcp ? "G43.4 H" : "G43 H") + tool.number
    );
    toolpath.points.forEach(function (point) {
      if (point.index) lines.push("(index B" + fmt(point.b) + " C" + fmt(point.c) + ")");
      const word = point.rapid ? "G0" : "G1";
      const feed = point.rapid ? "" : " F" + fmt(point.feed || toolpath.feed);
      lines.push(
        word +
        " X" + fmt(point.x) +
        " Y" + fmt(point.y) +
        " Z" + fmt(point.z) +
        " B" + fmt(point.b) +
        " C" + fmt(point.c) +
        feed
      );
    });
    lines.push("G49");
    lines.push("M5");
    lines.push("M30");
    return lines.join("\n") + "\n";
  }

  function operationSection(program) {
    const lines = String(program || "").trim().split(/\r?\n/);
    const start = lines.findIndex(function (line) { return /^T\d+\s+M6/.test(line); });
    if (start < 0) throw new Error("A toolpath is missing its tool change.");
    const body = [];
    for (let i = start; i < lines.length; i += 1) {
      if (lines[i] === "M30") break;
      body.push(lines[i]);
    }
    if (!body.length) throw new Error("A toolpath has no moves to combine.");
    return body;
  }

  // One program for several operations. Each keeps its own tool change.
  function combinePrograms(programs, projectName) {
    if (!programs || !programs.length) throw new Error("Generate a toolpath before exporting.");
    const lines = [
      "(combined " + (projectName || "project") + ")",
      "(BC machine, TCP, tool tip in workpiece coordinates)",
      "(X Y Z linear, B about Y, C about Z, spindle machine +Z)",
      "(operations are posted in list order, with a tool change before each one)",
      "G21",
      "G90",
      "G17",
      "G54"
    ];
    programs.forEach(function (program, index) {
      lines.push("(operation " + (index + 1) + ")");
      operationSection(program).forEach(function (line) { lines.push(line); });
    });
    lines.push("M30");
    return lines.join("\n") + "\n";
  }

  function subtractSpan(spans, z0, z1) {
    if (!(z1 > z0)) return spans;
    const next = [];
    spans.forEach(function (span) {
      if (z1 <= span[0] || z0 >= span[1]) {
        next.push(span);
        return;
      }
      if (z0 > span[0]) next.push([span[0], Math.min(span[1], z0)]);
      if (z1 < span[1]) next.push([Math.max(span[0], z1), span[1]]);
    });
    return next.filter(function (span) { return span[1] - span[0] > 1e-3; });
  }

  function makeStockGrid(stock) {
    const min = stock.min;
    const max = stock.max;
    const span = Math.max(max[0] - min[0], max[1] - min[1], 1);
    const cells = 72;
    const nx = Math.max(1, Math.round((max[0] - min[0]) / (span / cells)));
    const ny = Math.max(1, Math.round((max[1] - min[1]) / (span / cells)));
    const sizeX = (max[0] - min[0]) / nx;
    const sizeY = (max[1] - min[1]) / ny;
    const round = stock.shape === "round";
    const centerX = (min[0] + max[0]) / 2;
    const centerY = (min[1] + max[1]) / 2;
    const limit = (max[0] - min[0]) / 2;
    const columns = [];
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const x = min[0] + (i + 0.5) * sizeX;
        const y = min[1] + (j + 0.5) * sizeY;
        const empty = round && Math.hypot(x - centerX, y - centerY) > limit;
        columns.push({ x: x, y: y, spans: empty ? [] : [[min[2], max[2]]] });
      }
    }
    return {
      minX: min[0], minY: min[1], minZ: min[2],
      maxX: max[0], maxY: max[1], maxZ: max[2],
      sizeX: sizeX, sizeY: sizeY, cell: Math.max(sizeX, sizeY),
      nx: nx, ny: ny, columns: columns
    };
  }

  function cloneStockGrid(grid) {
    return {
      minX: grid.minX, minY: grid.minY, minZ: grid.minZ,
      maxX: grid.maxX, maxY: grid.maxY, maxZ: grid.maxZ,
      sizeX: grid.sizeX, sizeY: grid.sizeY, cell: grid.cell,
      nx: grid.nx, ny: grid.ny,
      columns: grid.columns.map(function (column) {
        return {
          x: column.x,
          y: column.y,
          spans: column.spans.map(function (span) { return [span[0], span[1]]; })
        };
      })
    };
  }

  // Z interval where a vertical column at (x, y) passes through the tool cylinder.
  function cylinderInterval(tip, axis, radius, length, x, y) {
    const dx = x - tip[0];
    const dy = y - tip[1];
    const ax = axis[0];
    const ay = axis[1];
    const az = axis[2];
    const flat = ax * ax + ay * ay;
    if (flat < 1e-6) {
      if (Math.hypot(dx, dy) > radius) return null;
      const z0 = tip[2];
      const z1 = tip[2] + az * length;
      return [Math.min(z0, z1), Math.max(z0, z1)];
    }
    const crossZ = dx * ay - dy * ax;
    const linear = -2 * (dy * az * ay + ax * dx * az);
    const constant = dy * dy * az * az + dx * dx * az * az + crossZ * crossZ;
    const disc = linear * linear - 4 * flat * (constant - radius * radius);
    if (disc < 0) return null;
    const root = Math.sqrt(disc);
    const dz0 = (-linear - root) / (2 * flat);
    const dz1 = (-linear + root) / (2 * flat);
    const low = Math.min(dz0, dz1);
    const high = Math.max(dz0, dz1);
    const base = dx * ax + dy * ay;
    if (Math.abs(az) <= 1e-3) {
      if (base < -1e-4 || base > length + 1e-4) return null;
      return [tip[2] + low, tip[2] + high];
    }
    const marks = [low, high, -base / az, (length - base) / az];
    let zLo = Infinity;
    let zHi = -Infinity;
    marks.forEach(function (dz) {
      if (dz < low - 1e-4 || dz > high + 1e-4) return;
      const along = base + dz * az;
      if (along < -1e-3 || along > length + 1e-3) return;
      const z = tip[2] + dz;
      if (z < zLo) zLo = z;
      if (z > zHi) zHi = z;
    });
    if (!(zHi > zLo)) return null;
    return [zLo, zHi];
  }

  function sphereInterval(center, radius, x, y) {
    const distance = Math.hypot(x - center[0], y - center[1]);
    if (distance > radius) return null;
    const half = Math.sqrt(Math.max(0, radius * radius - distance * distance));
    return [center[2] - half, center[2] + half];
  }

  function carvePose(grid, tip, axis, radius, flute, toolType) {
    const ball = toolType === "ball" || toolType === "taperball";
    const origin = ball
      ? [tip[0] + axis[0] * radius, tip[1] + axis[1] * radius, tip[2] + axis[2] * radius]
      : tip.slice();
    const shank = ball ? Math.max(0, flute - radius) : flute;
    const reach = radius + grid.cell;
    const far = [
      origin[0] + axis[0] * shank,
      origin[1] + axis[1] * shank,
      origin[2] + axis[2] * shank
    ];
    const minX = Math.min(tip[0], origin[0], far[0]) - reach;
    const maxX = Math.max(tip[0], origin[0], far[0]) + reach;
    const minY = Math.min(tip[1], origin[1], far[1]) - reach;
    const maxY = Math.max(tip[1], origin[1], far[1]) + reach;
    let i0 = Math.floor((minX - grid.minX) / grid.sizeX);
    let i1 = Math.floor((maxX - grid.minX) / grid.sizeX);
    let j0 = Math.floor((minY - grid.minY) / grid.sizeY);
    let j1 = Math.floor((maxY - grid.minY) / grid.sizeY);
    if (i0 < 0) i0 = 0;
    if (j0 < 0) j0 = 0;
    if (i1 >= grid.nx) i1 = grid.nx - 1;
    if (j1 >= grid.ny) j1 = grid.ny - 1;
    for (let j = j0; j <= j1; j += 1) {
      for (let i = i0; i <= i1; i += 1) {
        const column = grid.columns[j * grid.nx + i];
        if (!column.spans.length) continue;
        if (ball) {
          const sphere = sphereInterval(origin, radius, column.x, column.y);
          if (sphere) column.spans = subtractSpan(column.spans, sphere[0], sphere[1]);
        }
        if (shank > 0) {
          const cut = cylinderInterval(origin, axis, radius, shank, column.x, column.y);
          if (cut) column.spans = subtractSpan(column.spans, cut[0], cut[1]);
        }
      }
    }
  }

  function carveInto(grid, sweep) {
    const points = sweep.points || [];
    const until = Number.isFinite(sweep.until) ? sweep.until : points.length - 1;
    const start = Math.max(1, sweep.from || 1);
    const radius = Number(sweep.diameter) / 2;
    const flute = Number(sweep.flute) > 0 ? Number(sweep.flute) : Math.max(radius * 2, 1);
    const toolType = sweep.toolType || "flat";
    if (!(radius > 0)) return grid;
    for (let index = start; index <= until && index < points.length; index += 1) {
      const end = points[index];
      const from = points[index - 1];
      if (!end || end.rapid || !from) continue;
      const length = Math.hypot(end.x - from.x, end.y - from.y, end.z - from.z);
      const steps = Math.max(1, Math.ceil(length / Math.max(grid.cell, 0.5)));
      for (let step = 0; step <= steps; step += 1) {
        const t = step / steps;
        const tip = [
          from.x + (end.x - from.x) * t,
          from.y + (end.y - from.y) * t,
          from.z + (end.z - from.z) * t
        ];
        const axis = norm([
          (from.i || 0) + ((end.i || 0) - (from.i || 0)) * t,
          (from.j || 0) + ((end.j || 0) - (from.j || 0)) * t,
          (from.k == null ? 1 : from.k) + ((end.k == null ? 1 : end.k) - (from.k == null ? 1 : from.k)) * t
        ]) || [0, 0, 1];
        carvePose(grid, tip, axis, radius, flute, toolType);
      }
    }
    return grid;
  }

  function carveStock(stock, sweeps) {
    const grid = makeStockGrid(stock);
    (sweeps || []).forEach(function (sweep) { carveInto(grid, sweep); });
    return grid;
  }

  function columnTop(grid, x, y) {
    let best = null;
    let bestDistance = Infinity;
    grid.columns.forEach(function (column) {
      const distance = Math.hypot(column.x - x, column.y - y);
      if (distance >= bestDistance) return;
      bestDistance = distance;
      let top = null;
      column.spans.forEach(function (span) {
        if (top == null || span[1] > top) top = span[1];
      });
      best = top;
    });
    return best;
  }

  function copyProjectPoint(point) {
    if (!point || point.length < 3) throw new Error("A triangle in this project is incomplete.");
    const copy = [Number(point[0]), Number(point[1]), Number(point[2])];
    if (!copy.every(Number.isFinite)) throw new Error("A triangle in this project has a bad coordinate.");
    return copy;
  }

  function copyProjectTriangle(tri) {
    const points = tri && tri.a ? [tri.a, tri.b, tri.c] : tri;
    if (!points || points.length < 3) throw new Error("A triangle in this project is incomplete.");
    return [copyProjectPoint(points[0]), copyProjectPoint(points[1]), copyProjectPoint(points[2])];
  }

  function copyOperation(operation, index) {
    if (!operation || typeof operation !== "object") throw new Error("An operation in this project is incomplete.");
    const name = String(operation.name || "").trim() || ("Operation " + (index + 1));
    let setup = {};
    if (operation.setup && typeof operation.setup === "object") {
      setup = JSON.parse(JSON.stringify(operation.setup));
    }
    return {
      id: operation.id || ("op-" + index),
      name: name,
      mode: String(operation.mode || (setup.mode || "rough")),
      toolId: operation.toolId || "",
      toolName: operation.toolName || "",
      restFrom: typeof operation.restFrom === "string" ? operation.restFrom : "",
      setup: setup,
      gcode: typeof operation.gcode === "string" ? operation.gcode : "",
      toolpath: operation.toolpath || null
    };
  }

  // Compact, JSON-safe form of a finished toolpath so a saved project reopens
  // with its path intact. Each point collapses to a number row; fields only
  // the generator needs (per-point contact, checked marks) are dropped so a
  // 100k-point program stays storable.
  function roundTo(value, digits) {
    const factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
  }

  function serializeToolpath(toolpath) {
    if (!toolpath || !toolpath.points || !toolpath.points.length) return null;
    const points = toolpath.points.map(function (point) {
      return [
        roundTo(point.x, 3), roundTo(point.y, 3), roundTo(point.z, 3),
        roundTo(point.i == null ? 0 : point.i, 5),
        roundTo(point.j == null ? 0 : point.j, 5),
        roundTo(point.k == null ? 1 : point.k, 5),
        roundTo(point.b, 3), roundTo(point.c, 3),
        (point.rapid ? 1 : 0) | (point.index ? 2 : 0) | (point.adjusted ? 4 : 0),
        point.feed == null ? 0 : point.feed,
        point.adjusted == null ? 0 : roundTo(point.adjusted, 3)
      ];
    });
    return {
      strategy: toolpath.strategy,
      tool: toolpath.tool,
      feed: toolpath.feed,
      spindle: toolpath.spindle,
      tcp: !!toolpath.tcp,
      points: points,
      stats: toolpath.stats,
      stock: toolpath.stock,
      origin: toolpath.origin,
      modelBounds: toolpath.modelBounds,
      modelCenterBottom: toolpath.modelCenterBottom,
      modelName: toolpath.modelName,
      leave: toolpath.leave,
      pivot: toolpath.pivot,
      fixture: toolpath.fixture || null
    };
  }

  function deserializeToolpath(saved) {
    if (!saved || !saved.points || !saved.points.length) return null;
    const points = saved.points.map(function (row) {
      const flags = row[8] || 0;
      const point = {
        x: row[0], y: row[1], z: row[2],
        i: row[3], j: row[4], k: row[5],
        b: row[6], c: row[7],
        rapid: !!(flags & 1)
      };
      if (flags & 2) point.index = true;
      if (flags & 4) point.adjusted = row[10] || 0;
      if (row[9]) point.feed = row[9];
      return point;
    });
    return {
      strategy: saved.strategy,
      tool: saved.tool,
      feed: saved.feed,
      spindle: saved.spindle,
      tcp: !!saved.tcp,
      points: points,
      stats: saved.stats,
      stock: saved.stock,
      origin: saved.origin,
      modelBounds: saved.modelBounds,
      modelCenterBottom: saved.modelCenterBottom,
      modelName: saved.modelName,
      leave: saved.leave,
      pivot: saved.pivot,
      fixture: saved.fixture || null
    };
  }

  // Plain JSON for one job: the untouched STL triangles plus the setup form.
  function makeProject(fields) {
    const name = String(fields && fields.name || "").trim();
    if (!name) throw new Error("Name the project before saving.");
    const orientation = fields.orientation || {};
    const scale = Number(orientation.scale);
    const turn = Number(orientation.turn);
    const triangles = Array.isArray(fields.triangles) ? fields.triangles.map(copyProjectTriangle) : [];
    return {
      format: "five-axis-cam-project",
      version: 1,
      id: fields.id || ("proj-" + Date.now()),
      name: name,
      savedAt: fields.savedAt || new Date().toISOString(),
      modelName: fields.modelName || "",
      triangles: triangles,
      orientation: {
        up: orientation.up || "z",
        turn: Number.isFinite(turn) ? turn : 0,
        scale: Number.isFinite(scale) && scale > 0 ? scale : 1
      },
      setup: fields.setup || {},
      toolId: fields.toolId || "",
      toolName: fields.toolName || "",
      machineId: fields.machineId || "",
      machineName: fields.machineName || "",
      operations: Array.isArray(fields.operations) ? fields.operations.map(copyOperation) : []
    };
  }

  function readProject(data) {
    let project = data;
    if (typeof data === "string") {
      try {
        project = JSON.parse(data);
      } catch (error) {
        throw new Error("That file is not a five-axis CAM project.");
      }
    }
    if (!project || project.format !== "five-axis-cam-project" || project.version !== 1) {
      throw new Error("That file is not a five-axis CAM project.");
    }
    return makeProject(project);
  }

  const api = {
    add: add,
    sub: sub,
    scale: scale,
    len: len,
    norm: norm,
    forwardBC: forwardBC,
    solveBC: solveBC,
    tablePoint: tablePoint,
    pivotPoint: pivotPoint,
    unwrap: unwrap,
    describeSetup: describeSetup,
    panTarget: panTarget,
    projectView: projectView,
    viewAxes: viewAxes,
    poseAt: poseAt,
    defaultTools: defaultTools,
    defaultMachines: defaultMachines,
    generateSurface: generateSurface,
    generateSimultaneous: generateSimultaneous,
    generateSpiral: generateSpiral,
    generateWaterline: generateWaterline,
    generateSimultaneousRough: generateSimultaneousRough,
    generateIndexed: generateIndexed,
    generateRough: generateRough,
    avoidModel: avoidModel,
    toolContact: toolContact,
    toolGouges: toolGouges,
    fixtureOf: fixtureOf,
    sweepRange: sweepRange,
    avoidFinish: avoidFinish,
    avoidParams: avoidParams,
    fixtureContact: fixtureContact,
    toGcode: toGcode,
    combinePrograms: combinePrograms,
    makeStockGrid: makeStockGrid,
    cloneStockGrid: cloneStockGrid,
    carveInto: carveInto,
    carveStock: carveStock,
    columnTop: columnTop,
    makeProject: makeProject,
    readProject: readProject,
    serializeToolpath: serializeToolpath,
    deserializeToolpath: deserializeToolpath
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.FiveAxisCam = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
