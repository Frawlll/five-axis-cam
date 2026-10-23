"use strict";

const assert = require("assert");
const cam = require("./cam.js");
const stl = require("./stl.js");

function nearly(a, b, eps) {
  assert.ok(Math.abs(a - b) <= (eps || 1e-6), a + " !~ " + b);
}

function axisError(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

[[0, 0], [25, 10], [25, 90], [40, -120], [70, 200]].forEach(function (pair) {
  const expected = cam.forwardBC(pair[0], pair[1]);
  const solved = cam.solveBC(expected, null);
  const round = cam.forwardBC(solved.b, solved.c);
  assert.ok(axisError(expected, round) < 1e-9, pair.join(","));
});

const wrapped = cam.solveBC(cam.forwardBC(12, -170), { b: 10, c: 170 });
nearly(wrapped.c, 190, 1e-6);
const singular = cam.solveBC([0, 0, 1], { b: 0, c: 33 });
assert.strictEqual(singular.singular, true);
nearly(singular.c, 33, 1e-9);

const plane = stl.buildMesh([
  stl.triangle([0, 0, 0], [20, 0, 10], [0, 20, 0]),
  stl.triangle([20, 0, 10], [20, 20, 10], [0, 20, 0])
]);
const hit = plane.raycast(5, 5);
nearly(hit.z, 2.5, 1e-6);
assert.ok(hit.normal[2] > 0);

const placed = stl.placeOnTable(plane);
assert.ok(Math.abs(placed.bounds.min[2]) < 1e-9);

const path = cam.generateSurface(placed, {
  mode: "5axis",
  toolDiameter: 6,
  stepover: 5,
  pointSpacing: 5,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  modelName: "slant.stl"
});
assert.ok(path.stats.points >= 4);
assert.ok(path.stats.b.max > 20, "slanted face should tilt B, got " + path.stats.b.max);

const cuts = path.points.filter(function (point) { return point.contact; });
cuts.forEach(function (point) {
  const normal = plane.raycast(point.contact[0], point.contact[1]).normal;
  const ball = [
    point.contact[0] + normal[0] * 3,
    point.contact[1] + normal[1] * 3,
    point.contact[2] + normal[2] * 3
  ];
  const back = [ball[0] - point.x, ball[1] - point.y, ball[2] - point.z];
  nearly(Math.hypot(back[0], back[1], back[2]), 3, 1e-4);
});

const gcode = cam.toGcode(path);
assert.ok(gcode.indexOf("slant.stl") > 0);
assert.ok(gcode.indexOf("G43.4 H1") > 0);
assert.ok(gcode.indexOf(" B") > 0);
assert.ok(gcode.indexOf(" A") === -1);
assert.ok(!/NaN|Infinity/.test(gcode));

const flat = stl.buildMesh([
  stl.triangle([0, 0, 10], [40, 0, 10], [0, 40, 10]),
  stl.triangle([40, 0, 10], [40, 40, 10], [0, 40, 10])
]);
const simultaneous = cam.generateSimultaneous(flat, {
  toolDiameter: 6,
  stepover: 8,
  pointSpacing: 4,
  leadDeg: 15,
  tiltDeg: 0,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  modelName: "flat.stl"
});
const simCuts = simultaneous.points.filter(function (point) { return !point.rapid; });
simCuts.forEach(function (point) { nearly(point.b, 15, 0.2); });
const cSpan = Math.max.apply(null, simCuts.map(function (point) { return point.c; })) -
  Math.min.apply(null, simCuts.map(function (point) { return point.c; }));
assert.ok(cSpan > 180, "C should sweep during the cut, span " + cSpan);
const simGcode = cam.toGcode(simultaneous);
assert.ok(simGcode.indexOf("simultaneous 5-axis") > 0);
assert.ok(simGcode.indexOf("G43.4 H1") > 0);
const cWords = simGcode.split("\n").filter(function (line) { return line.indexOf("G1 ") === 0; })
  .map(function (line) { return line.match(/C([-\d.]+)/)[1]; });
assert.ok(new Set(cWords).size > 8, "cutting blocks should command different C values");

const flatSim = cam.generateSimultaneous(flat, {
  toolType: "flat",
  toolDiameter: 10,
  stepover: 8,
  pointSpacing: 4,
  leadDeg: 15,
  tiltDeg: 0,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  modelName: "flat.stl"
});
const flatSimCuts = flatSim.points.filter(function (point) { return !point.rapid; });
assert.ok(flatSimCuts.length > 2);
flatSimCuts.forEach(function (point) {
  nearly(point.b, 15, 0.2);
  assert.ok(point.z >= -0.05 && point.z < 4, "flat tip should stay just above the face, z " + point.z);
});
assert.ok(flatSimCuts.some(function (point) { return point.z > 0.4; }), "a leaned flat should lift so the end does not dig into the face");
assert.strictEqual(flatSim.tool.type, "flat");
const drillSim = cam.generateSimultaneous(flat, {
  toolType: "drill",
  toolDiameter: 6,
  stepover: 8,
  pointSpacing: 8,
  leadDeg: 10,
  tiltDeg: 0,
  retract: 5,
  feed: 800,
  spindle: 4000,
  modelName: "flat.stl"
});
assert.ok(drillSim.points.some(function (point) { return !point.rapid; }));
assert.strictEqual(drillSim.tool.type, "drill");

const taperBallTool = cam.defaultTools().filter(function (tool) { return tool.type === "taperball"; })[0];
assert.ok(taperBallTool && taperBallTool.taperAngle > 0, "the library should include a tapered ball nose");
const ballTip = cam.generateSimultaneous(flat, {
  toolType: "ball",
  toolDiameter: 6,
  stepover: 20,
  pointSpacing: 20,
  leadDeg: 15,
  tiltDeg: 0,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  modelName: "flat.stl"
});
const taperBallTip = cam.generateSimultaneous(flat, {
  toolType: "taperball",
  toolDiameter: 6,
  taperAngle: 5,
  stepover: 20,
  pointSpacing: 20,
  leadDeg: 15,
  tiltDeg: 0,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  modelName: "flat.stl"
});
const ballCut = ballTip.points.find(function (point) { return !point.rapid; });
const taperBallCut = taperBallTip.points.find(function (point) { return !point.rapid; });
nearly(taperBallCut.z, ballCut.z, 1e-6);
nearly(taperBallCut.b, ballCut.b, 1e-6);
assert.strictEqual(taperBallTip.tool.type, "taperball");
nearly(taperBallTip.tool.taperAngle, 5, 1e-9);
assert.ok(cam.toGcode(taperBallTip).indexOf("(taper half-angle 5.000 deg)") > 0);

const wave = stl.placeOnTable(stl.sampleSurface(60, 40, function (x, y) {
  return 6 + 8 * Math.sin(x / 9) * Math.cos(y / 11);
}));
const waved = cam.generateSimultaneous(wave, {
  toolDiameter: 6,
  stepover: 6,
  pointSpacing: 4,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 800,
  spindle: 6000,
  modelName: "wave.stl"
});
assert.ok(waved.stats.b.max - waved.stats.b.min > 5, "curved surface should move B");
assert.ok(waved.stats.axisSwing > 0.5);

const locked = cam.generateSurface(placed, {
  mode: "3axis",
  toolDiameter: 6,
  stepover: 5,
  pointSpacing: 5,
  leadDeg: 20,
  tiltDeg: 10,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  modelName: "slant.stl"
});
locked.points.forEach(function (point) { nearly(point.b, 0, 1e-6); });

const ascii = "solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 1\nvertex 1 0 1\nvertex 0 1 1\nendloop\nendfacet\nendsolid t\n";
const asciiMesh = stl.parseSTL(ascii);
nearly(asciiMesh.raycast(0.2, 0.2).z, 1, 1e-6);

function writeBinary(tris) {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach(function (tri, index) {
    const offset = 84 + index * 50;
    [tri.n, tri.a, tri.b, tri.c].forEach(function (vec, corner) {
      for (let k = 0; k < 3; k += 1) buf.writeFloatLE(vec[k], offset + corner * 12 + k * 4);
    });
  });
  return buf;
}
const binaryMesh = stl.parseSTL(writeBinary(plane.triangles));
nearly(binaryMesh.triangles.length, 2, 0);
nearly(binaryMesh.raycast(5, 5).z, 2.5, 1e-5);

const pad = stl.placeOnTable(stl.buildMesh([
  stl.triangle([0, 0, 5], [20, 0, 5], [0, 20, 5]),
  stl.triangle([20, 0, 5], [20, 20, 5], [0, 20, 5])
]));
const left = cam.generateSurface(pad, {
  mode: "3axis",
  toolDiameter: 6,
  stepover: 10,
  pointSpacing: 10,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  axialLeave: 2,
  radialLeave: 0,
  modelName: "pad.stl"
});
left.points.filter(function (point) { return !point.rapid; }).forEach(function (point) {
  nearly(point.z, 2, 1e-6);
});

const centered = cam.generateSurface(pad, {
  mode: "3axis",
  origin: "model-top-center",
  toolDiameter: 6,
  stepover: 10,
  pointSpacing: 10,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  axialLeave: 0,
  radialLeave: 0,
  modelName: "pad.stl"
});
const centerXs = centered.points.filter(function (point) { return !point.rapid; }).map(function (point) { return point.x; });
nearly((Math.min.apply(null, centerXs) + Math.max.apply(null, centerXs)) / 2, 0, 1e-6);

const block = stl.buildMesh([
  stl.triangle([0, 0, 10], [20, 0, 10], [0, 20, 10]),
  stl.triangle([20, 0, 10], [20, 20, 10], [0, 20, 10])
]);
const rough = cam.generateRough(block, {
  toolDiameter: 4,
  stepover: 6.5,
  pointSpacing: 6.5,
  stepdown: 4,
  clearance: 5,
  plunge: 200,
  feed: 800,
  spindle: 6000,
  radialLeave: 0,
  axialLeave: 1,
  stockWidth: 30,
  stockDepth: 30,
  stockHeight: 18,
  stockBelow: 10,
  origin: "stock-min",
  modelName: "block.stl"
});
assert.ok(rough.stats.stepdowns >= 4, "expected several stepdowns, got " + rough.stats.stepdowns);
rough.points.filter(function (point) { return !point.rapid; }).forEach(function (point) {
  if (Math.abs(point.x - 15) < 0.2 && Math.abs(point.y - 15) < 0.2) {
    assert.ok(point.z >= 10.99, "tool cut the model below the axial leave at Z " + point.z);
  }
});
assert.ok(rough.points.some(function (point) {
  return !point.rapid && Math.abs(point.z) < 1e-6;
}), "stock around the model should be cleared to the stock bottom");
const roughGcode = cam.toGcode(rough);
assert.ok(roughGcode.indexOf("G43 H1") > 0);
assert.ok(roughGcode.indexOf("F200") > 0);
assert.ok(roughGcode.indexOf("G43.4") === -1);

const looked = { target: [4, 5, 6], yaw: 0.4, pitch: -0.2, zoom: 3, width: 200, height: 100 };
const center = cam.projectView(looked.target, looked);
nearly(center[0], 100, 1e-6);
nearly(center[1], 50, 1e-6);
const panned = cam.panTarget(looked.target, looked.yaw, looked.pitch, 12, -6, looked.zoom);
const follow = cam.projectView(looked.target, {
  target: panned,
  yaw: looked.yaw,
  pitch: looked.pitch,
  zoom: looked.zoom,
  width: looked.width,
  height: looked.height
});
nearly(follow[0] - center[0], 12, 1e-6);
nearly(follow[1] - center[1], -6, 1e-6);

const level = { target: [0, 0, 0], yaw: 0, pitch: 0, zoom: 2, width: 200, height: 100 };
const zUp = cam.projectView([0, 0, 10], level);
nearly(zUp[0], 100, 1e-6);
assert.ok(zUp[1] < 40, "Z should point up on screen, got " + zUp[1]);
const xRight = cam.projectView([10, 0, 0], level);
assert.ok(xRight[0] > 110, "X should point right");
nearly(xRight[1], 50, 1e-6);
const yAcross = cam.projectView([0, 10, 0], level);
nearly(yAcross[0], 100, 1e-6);
nearly(yAcross[1], 50, 1e-6);
const levelAxes = cam.viewAxes(0, 0);
nearly(levelAxes.up[2], 1, 1e-9);
nearly(levelAxes.right[0], 1, 1e-9);
const tiltedCam = { target: [0, 0, 0], yaw: -0.8, pitch: 0.6, zoom: 2, width: 200, height: 100 };
const tiltedZ = cam.projectView([0, 0, 10], tiltedCam);
const tiltedOrigin = cam.projectView([0, 0, 0], tiltedCam);
assert.ok(tiltedZ[1] < tiltedOrigin[1], "Z stays upward in the three-quarter view");

const hat = stl.buildMesh([
  stl.triangle([-10, -10, 20], [10, -10, 20], [-10, 10, 20]),
  stl.triangle([10, -10, 20], [10, 10, 20], [-10, 10, 20]),
  stl.triangle([-6, 5, 4], [-6, 5, 16], [6, 5, 4]),
  stl.triangle([6, 5, 4], [-6, 5, 16], [6, 5, 16])
]);
const sculpt = cam.generateSimultaneous(hat, {
  toolDiameter: 4,
  stepover: 4,
  pointSpacing: 3,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 800,
  spindle: 8000,
  stickout: 40,
  bMin: 0,
  bMax: 120,
  modelName: "bust.stl"
});
const sculptCuts = sculpt.points.filter(function (point) { return !point.rapid; });
assert.ok(sculptCuts.some(function (point) { return point.k > 0.8; }), "hat top should be cut");
assert.ok(sculptCuts.some(function (point) { return point.j > 0.7; }), "front face under the hat should be cut");
assert.ok(sculpt.stats.tiltedPoints > 0);
const played = cam.poseAt(sculpt, 1.5);
assert.ok(played);
assert.ok(Number.isFinite(played.x) && Number.isFinite(played.b));

const yUp = stl.transformMesh(stl.buildMesh([
  stl.triangle([0, 0, 0], [10, 0, 0], [0, 20, 0])
]), { up: "y", turn: 0, scale: 2 });
nearly(yUp.bounds.max[2], 40, 1e-6);
nearly(yUp.bounds.max[0], 20, 1e-6);

const centeredStock = cam.describeSetup(pad, {
  stockShape: "square",
  stockWidth: 30,
  stockDepth: 30,
  stockHeight: 12,
  stockBelow: 2,
  origin: "stock-center-bottom",
  radialLeave: 0,
  axialLeave: 0
});
nearly(centeredStock.origin[0], 10, 1e-6);
nearly(centeredStock.origin[1], 10, 1e-6);
nearly(centeredStock.origin[2], -2, 1e-6);
nearly(centeredStock.stock.min[0], -15, 1e-6);
nearly(centeredStock.stock.min[2], 0, 1e-6);

const roundStock = cam.describeSetup(pad, {
  stockShape: "round",
  stockDiameter: 40,
  stockHeight: 12,
  stockBelow: 0,
  origin: "stock-center-bottom",
  radialLeave: 0,
  axialLeave: 0
});
assert.strictEqual(roundStock.stock.shape, "round");
nearly(roundStock.stock.max[0] - roundStock.stock.min[0], 40, 1e-6);

const rough5 = cam.generateSimultaneousRough(hat, {
  toolDiameter: 4,
  stepover: 4,
  pointSpacing: 4,
  stepdown: 3,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 800,
  spindle: 8000,
  stickout: 40,
  bMin: 0,
  bMax: 120,
  radialLeave: 0,
  axialLeave: 0,
  stockWidth: 36,
  stockDepth: 36,
  stockHeight: 24,
  stockBelow: 0,
  origin: "model-min",
  modelName: "bust.stl"
});
assert.ok(rough5.stats.stepdowns >= 2, "simultaneous roughing should take more than one shell");
assert.ok(rough5.stats.tiltedPoints > 0, "simultaneous roughing should tilt onto the front face");
assert.ok(rough5.points.some(function (point) {
  return !point.rapid && point.j > 0.7 && point.contact[1] > 6;
}), "an outer shell should stand off the front face");
assert.ok(!rough5.stats.zClear, "Z clearing stays off unless the operation asks for it");
const cleared5 = cam.generateSimultaneousRough(hat, {
  toolDiameter: 4,
  stepover: 4,
  pointSpacing: 4,
  stepdown: 3,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 800,
  spindle: 8000,
  stickout: 40,
  bMin: 0,
  bMax: 120,
  radialLeave: 0,
  axialLeave: 0,
  stockWidth: 36,
  stockDepth: 36,
  stockHeight: 24,
  stockBelow: 0,
  origin: "model-min",
  modelName: "bust.stl",
  zClear: true
});
assert.ok(cleared5.stats.zClear >= 2, "checked Z clearing should peel stock before the 5-axis shells");
assert.strictEqual(cleared5.strategy, "simultaneous 5-axis roughing");
assert.strictEqual(cleared5.tcp, true);
assert.ok(cleared5.stats.tiltedPoints > 0, "Z clearing should keep the tilted 5-axis shells");
const firstClear = cleared5.points.find(function (point) { return !point.rapid; });
nearly(firstClear.k, 1, 1e-6);
assert.ok(cam.toGcode(cleared5).indexOf("(Z layers cleared first") >= 0);
function angleGap(toolpath) {
  const angles = [];
  toolpath.points.forEach(function (point) {
    if (point.rapid || point.k > 0.5) return;
    angles.push(((point.c % 360) + 360) % 360);
  });
  angles.sort(function (a, b) { return a - b; });
  assert.ok(angles.length > 8, "side roughing should cut around the model");
  let gap = angles[0] + 360 - angles[angles.length - 1];
  for (let i = 1; i < angles.length; i += 1) gap = Math.max(gap, angles[i] - angles[i - 1]);
  return gap;
}
assert.ok(angleGap(rough5) <= 30, "simultaneous roughing should turn a full 360, largest C gap " + angleGap(rough5));
let wild = 0;
for (let i = 1; i < rough5.points.length; i += 1) {
  const before = rough5.points[i - 1];
  const point = rough5.points[i];
  if (point.rapid || before.rapid) continue;
  const travel = Math.hypot(point.x - before.x, point.y - before.y, point.z - before.z);
  if (travel > 24) wild += 1;
  if (Math.abs(point.b - before.b) > 30) wild += 1;
  if (Math.abs(point.c - before.c) > 45) wild += 1;
}
assert.strictEqual(wild, 0, "roughing feeds should stay short instead of jumping across the part");
rough5.points.forEach(function (point) {
  if (point.rapid || point.k > 0.5) return;
  assert.ok(point.z >= 1.95, "a side pass cut under the model at z " + point.z.toFixed(2));
});

const indexed = cam.generateIndexed(hat, {
  toolDiameter: 4,
  stepover: 4,
  pointSpacing: 4,
  retract: 5,
  feed: 800,
  spindle: 8000,
  stickout: 40,
  bMin: 0,
  bMax: 120,
  indexAngle: 30,
  leadDeg: 0,
  tiltDeg: 0,
  modelName: "bust.stl"
});
assert.ok(indexed.stats.indexes >= 2, "auto index should lock more than one orientation");
assert.ok(indexed.points.some(function (point) { return !point.rapid && point.k > 0.8; }));
assert.ok(indexed.points.some(function (point) { return !point.rapid && point.j > 0.7; }));
let lastCut = null;
indexed.points.forEach(function (point) {
  if (point.rapid) {
    if (point.index) lastCut = null;
    return;
  }
  if (lastCut) {
    nearly(point.b, lastCut.b, 1e-6);
    nearly(point.c, lastCut.c, 1e-6);
  }
  lastCut = point;
});
assert.ok(cam.toGcode(indexed).indexOf("(index B") > 0);

const openFlute = cam.generateRough(block, {
  toolDiameter: 4,
  stepover: 6.5,
  pointSpacing: 6.5,
  stepdown: 4,
  flute: 40,
  clearance: 5,
  plunge: 200,
  feed: 800,
  spindle: 6000,
  radialLeave: 0,
  axialLeave: 1,
  stockWidth: 30,
  stockDepth: 30,
  stockHeight: 18,
  stockBelow: 10,
  origin: "stock-min",
  modelName: "block.stl"
});
assert.strictEqual(openFlute.stats.stepdowns, rough.stats.stepdowns);
assert.strictEqual(openFlute.points.length, rough.points.length);
assert.strictEqual(openFlute.stats.fluteLimited, false);

function cutLevels(toolpath) {
  const levels = [];
  toolpath.points.forEach(function (point) {
    if (point.rapid) return;
    const z = Math.round(point.z * 1000) / 1000;
    if (levels.indexOf(z) < 0) levels.push(z);
  });
  levels.sort(function (a, b) { return b - a; });
  return levels;
}

function assertWithinFlute(toolpath, flute) {
  const levels = cutLevels(toolpath);
  const top = toolpath.stock.max[2];
  assert.ok(levels.length >= 2, "expected more than one pass, got " + levels.join(","));
  assert.ok(top - levels[0] <= flute + 0.05, "first pass engages " + (top - levels[0]) + " mm");
  for (let i = 1; i < levels.length; i += 1) {
    const gap = levels[i - 1] - levels[i];
    assert.ok(gap <= flute + 0.05, "a pass cuts " + gap + " mm, flute is " + flute);
  }
  assert.ok(levels[levels.length - 1] < 1, "final pass should reach the surface at Z " + levels[levels.length - 1]);
}

const plate = stl.buildMesh([
  stl.triangle([0, 0, 0], [30, 0, 0], [0, 30, 0]),
  stl.triangle([30, 0, 0], [30, 30, 0], [0, 30, 0])
]);
const underStock = {
  toolDiameter: 6,
  stepover: 8,
  pointSpacing: 8,
  stepdown: 6,
  retract: 5,
  feed: 800,
  spindle: 8000,
  stickout: 40,
  bMin: 0,
  bMax: 90,
  radialLeave: 0,
  axialLeave: 0,
  stockWidth: 40,
  stockDepth: 40,
  stockHeight: 20,
  stockBelow: 8,
  origin: "model-min",
  modelName: "plate.stl"
};
const held = cam.generateSimultaneousRough(plate, underStock);
held.points.forEach(function (point) {
  if (point.rapid || point.k > 0.5) return;
  assert.ok(point.z >= 2.95, "default roughing went under the model at z " + point.z.toFixed(2));
});
assert.ok(!held.stats.cutUnder, "undercutting stays off unless the operation asks for it");
const freed = cam.generateSimultaneousRough(plate, Object.assign({}, underStock, { cutUnder: true }));
assert.strictEqual(freed.stats.cutUnder, true);
assert.ok(freed.points.some(function (point) {
  return !point.rapid && point.k < 0.5 && point.z < 0;
}), "Machine under the model should cut the stock below the part");
assert.ok(cam.toGcode(freed).indexOf("(machines under the model)") > 0);
assert.ok(cam.toGcode(held).indexOf("(machines under the model)") < 0);

const tallStock = {
  toolDiameter: 6,
  stepover: 10,
  pointSpacing: 10,
  stepdown: 20,
  flute: 8,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 800,
  spindle: 8000,
  stickout: 40,
  bMin: 0,
  bMax: 90,
  radialLeave: 0,
  axialLeave: 0,
  stockWidth: 40,
  stockDepth: 40,
  stockHeight: 36,
  stockBelow: 0,
  origin: "model-min",
  modelName: "plate.stl"
};
const buried = cam.generateSimultaneous(plate, tallStock);
assert.strictEqual(buried.stats.fluteLimited, true);
nearly(buried.stats.depthOfCut, 8, 1e-9);
assert.ok(buried.stats.stepdowns >= 4, "finish into tall stock should be split, got " + buried.stats.stepdowns);
assertWithinFlute(buried, 8);
assert.ok(cam.toGcode(buried).indexOf("(flute length 8.000 mm") > 0);

const shallow = cam.generateSimultaneous(plate, {
  toolDiameter: 6,
  stepover: 10,
  pointSpacing: 10,
  stepdown: 2,
  flute: 18,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 800,
  spindle: 8000,
  stickout: 40,
  bMin: 0,
  bMax: 90,
  radialLeave: 0,
  axialLeave: 0,
  stockWidth: 40,
  stockDepth: 40,
  stockHeight: 36,
  stockBelow: 0,
  origin: "model-min",
  modelName: "plate.stl"
});
assert.strictEqual(shallow.stats.fluteLimited, false);
nearly(shallow.stats.depthOfCut, 2, 1e-9);
assertWithinFlute(shallow, 2.5);

const parallel = cam.generateSurface(plate, Object.assign({}, tallStock, { mode: "3axis", flute: 6, stepdown: 10 }));
assert.strictEqual(parallel.stats.fluteLimited, true);
nearly(parallel.stats.depthOfCut, 6, 1e-9);
assertWithinFlute(parallel, 6);

const indexedFlute = cam.generateIndexed(plate, tallStock);
assert.ok(indexedFlute.stats.stepdowns >= 4, "indexed finish should split at the flute");
assertWithinFlute(indexedFlute, 8);

const roughFlute = cam.generateRough(plate, {
  toolDiameter: 6,
  stepover: 10,
  pointSpacing: 10,
  stepdown: 10,
  flute: 4,
  clearance: 5,
  plunge: 200,
  feed: 800,
  spindle: 6000,
  radialLeave: 0,
  axialLeave: 0,
  stockWidth: 40,
  stockDepth: 40,
  stockHeight: 28,
  stockBelow: 0,
  origin: "model-min",
  modelName: "plate.stl"
});
// Bulk stock removal is not flute-limited: the stepdown governs the layer,
// and the flute flag only records that the stepdown exceeds it. The layer
// still cuts flat: any descending cut move is a pure vertical plunge.
assert.strictEqual(roughFlute.stats.fluteLimited, true);
nearly(roughFlute.stats.depthOfCut, 10, 1e-9);
(function () {
  const gaps = [];
  const levelsList = cutLevels(roughFlute);
  for (let i = 1; i < levelsList.length; i += 1) {
    gaps.push(levelsList[i - 1] - levelsList[i]);
  }
  gaps.forEach(function (gap) {
    assert.ok(gap <= 10.05, "a layer should cut one stepdown, gap " + gap.toFixed(2));
  });
})();
roughFlute.points.forEach(function (point, index) {
  if (!index || point.rapid) return;
  const before = roughFlute.points[index - 1];
  if (before.rapid || point.z >= before.z - 1e-6) return;
  assert.ok(Math.abs(point.x - before.x) < 1e-6 && Math.abs(point.y - before.y) < 1e-6,
    "a Z descent at " + point.x.toFixed(1) + "," + point.y.toFixed(1) + " must be a plunge, not a sloped pass");
});

const rough5Flute = cam.generateSimultaneousRough(plate, Object.assign({}, tallStock, { flute: 5, stepdown: 20 }));
assert.strictEqual(rough5Flute.stats.fluteLimited, true);
nearly(rough5Flute.stats.depthOfCut, 20, 1e-9);
(function () {
  const levelsList = cutLevels(rough5Flute);
  for (let i = 1; i < levelsList.length; i += 1) {
    assert.ok(levelsList[i - 1] - levelsList[i] <= 20.05,
      "a layer should cut one stepdown, gap " + (levelsList[i - 1] - levelsList[i]).toFixed(2));
  }
})();

const roughIndexFlute = cam.generateIndexed(plate, Object.assign({}, tallStock, { roughIndex: true, flute: 5, stepdown: 20 }));
assert.strictEqual(roughIndexFlute.stats.fluteLimited, true);
(function () {
  const levelsList = cutLevels(roughIndexFlute);
  for (let i = 1; i < levelsList.length; i += 1) {
    assert.ok(levelsList[i - 1] - levelsList[i] <= 20.05,
      "a layer should cut one stepdown, gap " + (levelsList[i - 1] - levelsList[i]).toFixed(2));
  }
})();

function tallBox() {
  const faces = [
    [[0, 0, 60], [20, 0, 60], [20, 20, 60], [0, 20, 60]],
    [[0, 0, 0], [0, 20, 0], [20, 20, 0], [20, 0, 0]],
    [[0, 0, 0], [20, 0, 0], [20, 0, 60], [0, 0, 60]],
    [[20, 0, 0], [20, 20, 0], [20, 20, 60], [20, 0, 60]],
    [[20, 20, 0], [0, 20, 0], [0, 20, 60], [20, 20, 60]],
    [[0, 20, 0], [0, 0, 0], [0, 0, 60], [0, 20, 60]]
  ];
  const tris = [];
  faces.forEach(function (face) {
    tris.push(stl.triangle(face[0], face[1], face[2]));
    tris.push(stl.triangle(face[0], face[2], face[3]));
  });
  return stl.buildMesh(tris);
}
const indexedSides = cam.generateIndexed(tallBox(), Object.assign({}, tallStock, {
  roughIndex: true,
  flute: 10,
  stepdown: 4,
  pointSpacing: 8,
  stepover: 6,
  stockWidth: 40,
  stockDepth: 40,
  stockHeight: 80,
  bMax: 120,
  indexAngle: 30,
  zClear: true,
  clearance: 6
}));
const boxTop = indexedSides.modelBounds.max[2];
const verticalCuts = indexedSides.points.filter(function (point) { return !point.rapid && point.k > 0.99; });
assert.ok(verticalCuts.length > 0, "the top of the stock should still be opened");
verticalCuts.forEach(function (point) {
  assert.ok(point.z >= boxTop - 10.5, "a vertical cut reached Z " + point.z.toFixed(1) + " instead of rotating B to cut the side");
});
assert.ok(indexedSides.points.some(function (point) {
  return !point.rapid && point.b > 45 && point.z < boxTop - 10;
}), "auto index should tip B and carve the sides below the flute");
let axialRun = [];
let axialSpan = 0;
function flushAxial() {
  if (axialRun.length) {
    const values = axialRun.map(function (point) {
      return point.x * point.i + point.y * point.j + point.z * point.k;
    });
    axialSpan = Math.max(axialSpan, Math.max.apply(null, values) - Math.min.apply(null, values));
  }
  axialRun = [];
}
indexedSides.points.forEach(function (point) {
  if (point.rapid) flushAxial();
  else axialRun.push(point);
});
flushAxial();
assert.ok(axialSpan <= 10.5, "one indexed pass engaged " + axialSpan.toFixed(2) + " mm along the tool");
assert.ok(angleGap(indexedSides) <= 45, "auto index roughing should present every side, largest C gap " + angleGap(indexedSides));

const savedProject = cam.makeProject({
  id: "proj-plate",
  name: "Plate",
  modelName: "plate.stl",
  triangles: [
    [[0, 0, 0], [30, 0, 0], [0, 30, 0]],
    [[30, 0, 0], [30, 30, 0], [0, 30, 0]]
  ],
  orientation: { up: "y", turn: 90, scale: 2 },
  setup: { origin: "stock-center-bottom", mode: "rough", stepdown: 4, flute: 8 },
  toolId: "ball6",
  toolName: "6 mm ballnose",
  machineId: "bc-trunnion",
  machineName: "BC trunnion",
  savedAt: "2026-10-22T12:00:00.000Z"
});
const openedProject = cam.readProject(JSON.stringify(savedProject));
assert.strictEqual(openedProject.name, "Plate");
assert.strictEqual(openedProject.id, "proj-plate");
assert.strictEqual(openedProject.orientation.up, "y");
assert.strictEqual(openedProject.orientation.turn, 90);
assert.strictEqual(openedProject.orientation.scale, 2);
assert.strictEqual(openedProject.setup.origin, "stock-center-bottom");
assert.strictEqual(openedProject.setup.flute, 8);
const restoredPlate = stl.buildMesh(openedProject.triangles.map(function (tri) {
  return stl.triangle(tri[0], tri[1], tri[2]);
}));
nearly(restoredPlate.bounds.max[0], 30, 1e-6);
nearly(restoredPlate.bounds.max[1], 30, 1e-6);
assert.throws(function () { cam.readProject("{"); }, /not a five-axis CAM project/);
assert.throws(function () { cam.readProject({ format: "other", version: 1 }); }, /not a five-axis CAM project/);
assert.throws(function () { cam.makeProject({ name: "  " }); }, /Name the project/);
assert.throws(function () {
  cam.makeProject({ name: "Bad", triangles: [[[0, 0, 0], [1, 0, NaN], [0, 1, 0]]] });
}, /bad coordinate/);

function programOf(number, tcp) {
  return cam.toGcode({
    strategy: number === 1 ? "roughing, Z levels" : "simultaneous 5-axis finish",
    modelName: "plate.stl",
    tcp: tcp,
    tool: { type: number === 1 ? "flat" : "ball", diameter: 6, number: number },
    feed: 1000,
    spindle: 8000,
    origin: [0, 0, 0],
    stock: { min: [0, 0, 0], max: [10, 10, 10] },
    leave: { radial: 0, axial: 0 },
    points: [
      { x: 0, y: 0, z: 1, b: 0, c: 0, rapid: true },
      { x: number, y: 0, z: 1, b: 0, c: 0, rapid: false }
    ]
  });
}
const roughProgram = programOf(1, false);
const finishProgram = programOf(2, true);
assert.strictEqual(roughProgram.split("M30").length, 2);
assert.ok(roughProgram.indexOf("T1 M6") > 0);
assert.ok(roughProgram.indexOf("G43 H1") > 0);
const combined = cam.combinePrograms([roughProgram, finishProgram], "Plate");
assert.strictEqual(combined.split("M30").length, 2);
assert.strictEqual(combined.split("G21").length, 2);
assert.ok(combined.indexOf("T1 M6") > 0);
assert.ok(combined.indexOf("T2 M6") > combined.indexOf("T1 M6"));
assert.ok(combined.indexOf("G43.4 H2") > combined.indexOf("G43 H1"));
assert.throws(function () { cam.combinePrograms([], "Plate"); }, /Generate a toolpath/);

const job = cam.makeProject({
  id: "proj-job",
  name: "Bust",
  operations: [
    { id: "op-rough", name: "Rough", mode: "rough", toolId: "flat10", toolName: "10 mm flat", setup: { mode: "rough", stepdown: 2 }, gcode: roughProgram },
    { id: "op-finish", name: "Finish", mode: "simultaneous", toolId: "ball6", toolName: "6 mm ballnose", setup: { mode: "simultaneous", stepover: 0.4 }, gcode: finishProgram }
  ]
});
const openedJob = cam.readProject(JSON.stringify(job));
assert.strictEqual(openedJob.operations.length, 2);
assert.strictEqual(openedJob.operations[0].name, "Rough");
assert.strictEqual(openedJob.operations[1].mode, "simultaneous");
assert.ok(openedJob.operations[1].gcode.indexOf("T2 M6") > 0);
assert.ok(openedJob.operations[0].toolpath == null, "operations without a path store no toolpath");

const restRough = {
  name: "Rough",
  mode: "rough",
  toolType: "flat",
  toolDiameter: 10,
  stepover: 4,
  radialLeave: 0.5,
  axialLeave: 0.5,
  bMin: 0,
  bMax: 90
};
const rested = cam.generateSimultaneous(plate, Object.assign({}, tallStock, { rest: restRough }));
assert.strictEqual(rested.stats.stepdowns, 1);
assert.strictEqual(rested.stats.restFrom, "Rough");
const restedCuts = rested.points.filter(function (point) { return !point.rapid; });
const restedTop = Math.max.apply(null, restedCuts.map(function (point) { return point.z; }));
assert.ok(restedTop < 2, "rest finish should stay on the skin, highest Z " + restedTop);
assert.ok(cam.toGcode(rested).indexOf("(rest from Rough)") > 0);
assert.throws(function () {
  cam.generateSimultaneous(plate, Object.assign({}, tallStock, {
    rest: Object.assign({}, restRough, { radialLeave: 0, axialLeave: 0 })
  }));
}, /already finished/);

const restedIndex = cam.generateIndexed(plate, Object.assign({}, tallStock, { rest: restRough }));
assert.strictEqual(restedIndex.stats.stepdowns, 1);
const indexTop = Math.max.apply(null, restedIndex.points.filter(function (point) { return !point.rapid; }).map(function (point) { return point.z; }));
assert.ok(indexTop < 2, "indexed rest finish should stay on the skin, highest Z " + indexTop);

const restedParallel = cam.generateSurface(plate, Object.assign({}, tallStock, {
  mode: "3axis",
  flute: 0,
  rest: restRough
}));
assert.strictEqual(restedParallel.stats.stepdowns, 1);
const parallelTop = Math.max.apply(null, restedParallel.points.filter(function (point) { return !point.rapid; }).map(function (point) { return point.z; }));
assert.ok(parallelTop < 2, "parallel rest finish should stay on the skin, highest Z " + parallelTop);

const restedHat = cam.generateSimultaneous(hat, {
  toolDiameter: 4,
  toolType: "ball",
  stepover: 4,
  pointSpacing: 3,
  stepdown: 4,
  leadDeg: 0,
  tiltDeg: 0,
  retract: 5,
  feed: 800,
  spindle: 8000,
  stickout: 40,
  bMin: 0,
  bMax: 120,
  stockWidth: 30,
  stockDepth: 30,
  stockHeight: 40,
  stockBelow: 0,
  origin: "model-min",
  modelName: "bust.stl",
  rest: {
    name: "Z rough",
    mode: "rough",
    toolType: "flat",
    toolDiameter: 10,
    stepover: 4,
    radialLeave: 0,
    axialLeave: 0,
    bMin: 0,
    bMax: 90
  }
});
const hatCuts = restedHat.points.filter(function (point) { return !point.rapid; });
assert.ok(hatCuts.some(function (point) { return point.j > 0.7; }), "the wall under the brim still has stock");
assert.ok(!hatCuts.some(function (point) { return point.k > 0.8; }), "the brim top was already finished by the 3-axis rest");
assert.ok(restedHat.stats.restSkipped > 0);

const restJob = cam.makeProject({
  id: "proj-rest",
  name: "Rest",
  operations: [
    { id: "op-rough", name: "Rough", mode: "rough", toolId: "flat10", toolName: "10 mm flat", setup: { mode: "rough", toolDiameter: 10 }, gcode: "" },
    { id: "op-finish", name: "Finish", mode: "simultaneous", restFrom: "op-rough", toolId: "ball6", toolName: "6 mm ballnose", setup: { mode: "simultaneous" }, gcode: "" }
  ]
});
const openedRest = cam.readProject(JSON.stringify(restJob));
assert.strictEqual(openedRest.operations[0].restFrom, "");
assert.strictEqual(openedRest.operations[1].restFrom, "op-rough");

const stockBlock = { min: [0, 0, 0], max: [30, 30, 20], shape: "square" };
const slot = cam.carveStock(stockBlock, [{
  points: [
    { x: 5, y: 15, z: 24, i: 0, j: 0, k: 1, rapid: true },
    { x: 5, y: 15, z: 12, i: 0, j: 0, k: 1, rapid: false },
    { x: 25, y: 15, z: 12, i: 0, j: 0, k: 1, rapid: false }
  ],
  diameter: 10,
  flute: 16,
  toolType: "flat"
}]);
nearly(cam.columnTop(slot, 15, 15), 12, 0.75);
nearly(cam.columnTop(slot, 15, 2), 20, 0.05);
const started = cam.carveStock(stockBlock, [{
  points: [
    { x: 5, y: 15, z: 24, i: 0, j: 0, k: 1, rapid: true },
    { x: 5, y: 15, z: 12, i: 0, j: 0, k: 1, rapid: false },
    { x: 25, y: 15, z: 12, i: 0, j: 0, k: 1, rapid: false }
  ],
  diameter: 10,
  flute: 16,
  toolType: "flat",
  until: 1
}]);
nearly(cam.columnTop(started, 5, 15), 12, 0.75);
nearly(cam.columnTop(started, 25, 15), 20, 0.05);
const roundBlock = { min: [-20, -20, 0], max: [20, 20, 10], shape: "round" };
const roundGrid = cam.carveStock(roundBlock, []);
assert.strictEqual(cam.columnTop(roundGrid, 18, 18), null);
nearly(cam.columnTop(roundGrid, 0, 0), 10, 0.05);

const leaned = cam.forwardBC(25, 40);
const upright = cam.tablePoint(leaned, 25, 40);
nearly(upright[0], 0, 1e-6);
nearly(upright[1], 0, 1e-6);
nearly(upright[2], 1, 1e-6);
const unmoved = cam.tablePoint([3, 4, 5], 0, 0);
nearly(unmoved[0], 3, 1e-9);
nearly(unmoved[1], 4, 1e-9);
nearly(unmoved[2], 5, 1e-9);
const movedOrigin = cam.pivotPoint([0, 0, 0], [0, 0, -40], 90, 0);
nearly(movedOrigin[0], -40, 1e-6);
nearly(movedOrigin[1], 0, 1e-6);
nearly(movedOrigin[2], -40, 1e-6);
const stillThere = cam.pivotPoint([3, 4, 5], [1, 2, 3], 0, 0);
nearly(stillThere[0], 3, 1e-9);
nearly(stillThere[1], 4, 1e-9);
nearly(stillThere[2], 5, 1e-9);
const spunPivot = cam.pivotPoint([3, 4, 5], [0, 0, 0], 25, 40);
const spunTable = cam.tablePoint([3, 4, 5], 25, 40);
nearly(spunPivot[0], spunTable[0], 1e-9);
nearly(spunPivot[1], spunTable[1], 1e-9);
nearly(spunPivot[2], spunTable[2], 1e-9);
const pivotPath = cam.generateRough(plate, {
  toolDiameter: 10,
  stepover: 20,
  pointSpacing: 20,
  stepdown: 8,
  clearance: 5,
  feed: 800,
  spindle: 6000,
  stockWidth: 40,
  stockDepth: 40,
  stockHeight: 12,
  stockBelow: 0,
  origin: "model-center-bottom",
  pivotX: 0,
  pivotY: 0,
  pivotZ: -40,
  radialLeave: 0,
  axialLeave: 0
});
nearly(pivotPath.modelCenterBottom[0], 0, 1e-6);
nearly(pivotPath.modelCenterBottom[2], 0, 1e-6);
const pivotCode = cam.toGcode(pivotPath);
assert.ok(pivotCode.indexOf("(trunnion center in WCS at B0 C0 X0.000 Y0.000 Z-40.000)") >= 0);
assert.ok(pivotCode.indexOf("(model center bottom at B90 C0 X-40.000 Y0.000 Z-40.000)") >= 0);

function rapidCount(toolpath) {
  return toolpath.points.filter(function (point) { return point.rapid; }).length;
}
const hopStock = {
  toolDiameter: 10,
  stepover: 8,
  pointSpacing: 8,
  stepdown: 4,
  clearance: 6,
  plunge: 200,
  feed: 800,
  spindle: 6000,
  radialLeave: 0,
  axialLeave: 0,
  stockWidth: 40,
  stockDepth: 40,
  stockHeight: 8,
  stockBelow: 0,
  origin: "model-min",
  modelName: "plate.stl"
};
const hopping = cam.generateRough(plate, hopStock);
const stayed = cam.generateRough(plate, Object.assign({}, hopStock, {
  stayDown: true,
  linking: true,
  linkDistance: 20,
  linkHeight: 1
}));
assert.ok(rapidCount(stayed) < rapidCount(hopping), "stay down should retract less, " + rapidCount(stayed) + " vs " + rapidCount(hopping));
const linked = cam.generateRough(plate, Object.assign({}, hopStock, {
  stayDown: false,
  linking: true,
  linkDistance: 20,
  linkHeight: 1
}));
assert.ok(linked.points.some(function (point) {
  return !point.rapid && Math.abs(point.z - 5) < 0.2;
}), "a linking pass should feed above the cut");

const layered = cam.generateRough(plate, Object.assign({}, hopStock, {
  stayDown: true,
  linking: true,
  linkDistance: 12,
  linkHeight: 1
}));
const stockTop = layered.stock.max[2];
const safeZ = stockTop + hopStock.clearance;
const layerZs = [];
layered.points.forEach(function (point) {
  if (point.rapid) return;
  const z = Math.round(point.z * 1000) / 1000;
  if (layerZs.indexOf(z) < 0) layerZs.push(z);
});
const wideLayers = layerZs.filter(function (z) {
  const xs = layered.points.filter(function (point) {
    return !point.rapid && Math.abs(point.z - z) < 0.02;
  }).map(function (point) { return point.x; });
  return Math.max.apply(null, xs) - Math.min.apply(null, xs) > hopStock.toolDiameter;
});
assert.ok(wideLayers.length >= 2, "roughing should clear more than one full layer, got " + wideLayers.join(","));
for (let i = 1; i < wideLayers.length; i += 1) {
  assert.ok(wideLayers[i - 1] - wideLayers[i] <= hopStock.stepdown + 0.05, "depths should step down, " + wideLayers.join(","));
}
function assertPeeled(path, stepdown) {
  const top = path.stock.max[2];
  const needX = (path.stock.max[0] - path.stock.min[0]) * 0.45;
  const needY = (path.stock.max[1] - path.stock.min[1]) * 0.45;
  let floor = top;
  let xs = [];
  let ys = [];
  path.points.forEach(function (point) {
    if (point.rapid) return;
    while (point.z < floor - stepdown - 0.2) {
      const spanX = xs.length ? Math.max.apply(null, xs) - Math.min.apply(null, xs) : 0;
      const spanY = ys.length ? Math.max.apply(null, ys) - Math.min.apply(null, ys) : 0;
      assert.ok(spanX >= needX && spanY >= needY, "Z " + point.z.toFixed(2) + " before the layer near " + floor.toFixed(2) + " crossed the stock (" + spanX.toFixed(1) + " by " + spanY.toFixed(1) + ")");
      floor -= stepdown;
      xs = [];
      ys = [];
    }
    xs.push(point.x);
    ys.push(point.y);
  });
}
assertPeeled(layered, hopStock.stepdown);

for (let i = 1; i < layered.points.length; i += 1) {
  const before = layered.points[i - 1];
  const point = layered.points[i];
  const drop = before.z - point.z;
  if (!point.rapid) {
    assert.ok(drop <= hopStock.stepdown + 0.05, "a feed dug " + drop.toFixed(2) + " mm, deeper than one stepdown");
    if (drop > 0.2) {
      const travel = Math.hypot(point.x - before.x, point.y - before.y);
      // A layer entry may plunge straight down, but only at plunge feed;
      // a sloped cutting pass that descends is a ramp the layers forbid.
      if (travel <= 0.2) {
        assert.ok(point.feed === hopStock.plunge,
          "a straight plunge ran at feed " + point.feed + " instead of the plunge feed");
      } else {
        assert.ok(drop <= 0.2 + 1e-9, "a sloped pass descended " + drop.toFixed(2) + " mm mid-layer");
      }
    }
  }
  const travel = Math.hypot(point.x - before.x, point.y - before.y);
  if (point.rapid && travel > 0.01) {
    assert.ok(point.z >= safeZ - 0.01 && before.z >= safeZ - 0.01, "a linking retract crossed inside the stock at Z " + point.z);
  }
}

const guardFace = stl.buildMesh([
  stl.triangle([0, 0, 10], [30, 0, 10], [0, 30, 10]),
  stl.triangle([30, 0, 10], [30, 30, 10], [0, 30, 10])
]);
const throughBall = cam.avoidModel(guardFace, {
  tool: { type: "ball", diameter: 6, flute: 12 },
  points: [
    { x: 8, y: 15, z: 20, i: 0, j: 0, k: 1, b: 0, c: 0, rapid: true },
    { x: 8, y: 15, z: 0, i: 0, j: 0, k: 1, b: 0, c: 0, rapid: false },
    { x: 22, y: 15, z: 0, i: 0, j: 0, k: 1, b: 0, c: 0, rapid: false }
  ],
  stats: { points: 2, rapids: 1, length: 0 }
}, { toolType: "ball", toolDiameter: 6, flute: 12, retract: 8, clearance: 8 });
throughBall.points.forEach(function (point) {
  if (!point.rapid) assert.ok(point.z >= 9.8, "ball tip went through the model at z " + point.z);
});
assert.ok(throughBall.stats.gougesAvoided > 0);
const tangentBall = cam.avoidModel(guardFace, {
  tool: { type: "ball", diameter: 6, flute: 12 },
  points: [
    { x: 15, y: 15, z: 10, i: 0, j: 0, k: 1, b: 0, c: 0, rapid: false }
  ],
  stats: { points: 1, rapids: 0, length: 0 }
}, { toolType: "ball", toolDiameter: 6, flute: 12, retract: 8, clearance: 8 });
nearly(tangentBall.points[0].z, 10, 0.05);
assert.ok(!tangentBall.stats.gougesAvoided, "a tangent ball should stay on the surface");
const guardBox = stl.buildMesh([
  stl.triangle([10, 0, 10], [20, 0, 10], [10, 10, 10]),
  stl.triangle([20, 0, 10], [20, 10, 10], [10, 10, 10]),
  stl.triangle([10, 0, 0], [10, 0, 10], [10, 10, 10]),
  stl.triangle([10, 0, 0], [10, 10, 10], [10, 10, 0]),
  stl.triangle([20, 0, 10], [20, 0, 0], [20, 10, 0]),
  stl.triangle([20, 0, 10], [20, 10, 0], [20, 10, 10]),
  stl.triangle([10, 0, 0], [20, 0, 0], [20, 0, 10]),
  stl.triangle([10, 0, 0], [20, 0, 10], [10, 0, 10]),
  stl.triangle([10, 10, 10], [20, 10, 10], [20, 10, 0]),
  stl.triangle([10, 10, 10], [20, 10, 0], [10, 10, 0])
]);
const across = cam.avoidModel(guardBox, {
  tool: { type: "flat", diameter: 6, flute: 10 },
  points: [
    { x: 0, y: 5, z: 5, i: 0, j: 0, k: 1, b: 0, c: 0, rapid: false },
    { x: 30, y: 5, z: 5, i: 0, j: 0, k: 1, b: 0, c: 0, rapid: false }
  ],
  stats: { points: 2, rapids: 0, length: 30 }
}, { toolType: "flat", toolDiameter: 6, flute: 10, retract: 8, clearance: 8 });
assert.ok(across.points.some(function (point) { return point.rapid; }), "a feed through the solid should retract");
assert.ok(across.stats.gougesAvoided > 0);

// Holder collision: a wide holder above a short flute clips the wall even
// when tip and flutes are clear of it.
const holderParams = { toolType: "flat", toolDiameter: 6, flute: 4, stickout: 20, holderDiameter: 20 };
const holderHit = cam.toolContact(guardBox, [4, 5, 5], [0, 0, 1], holderParams);
assert.ok(holderHit && holderHit.part === "holder", "wide holder beside the wall should report holder, got " + JSON.stringify(holderHit));
assert.ok(cam.toolGouges(guardBox, [4, 5, 5], [0, 0, 1], holderParams), "toolGouges should agree with toolContact");
const slimHolder = cam.toolContact(guardBox, [4, 5, 5], [0, 0, 1], Object.assign({}, holderParams, { holderDiameter: 12 }));
assert.strictEqual(slimHolder, null, "a slim holder at the same pose should be clear");
const shankHit = cam.toolContact(guardBox, [15, 5, 5], [0, 0, 1], { toolType: "flat", toolDiameter: 6, flute: 20, stickout: 30, holderDiameter: 12 });
assert.ok(shankHit && shankHit.part === "shank", "flute under the box top should report shank, got " + JSON.stringify(shankHit));
assert.ok(holderHit.depth > 0, "reported contact should carry a penetration depth");

// avoidModel marks lifted points so the viewer can highlight them.
assert.ok(throughBall.stats.adjusted > 0, "lifted points should be counted in stats.adjusted");
assert.ok(throughBall.points.some(function (point) { return point.adjusted > 0; }), "lifted points should carry point.adjusted");
assert.ok(throughBall.stats.collisions && throughBall.stats.collisions.shank > 0, "collisions should be counted per cutter part");

// Spiral finish: one continuous curve around the flat plate.
const spiral = cam.generateSpiral(flat, {
  toolDiameter: 6,
  stepover: 8,
  pointSpacing: 4,
  leadDeg: 15,
  tiltDeg: 0,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  modelName: "flat.stl"
});
assert.ok(spiral.points.some(function (point) { return !point.rapid; }), "spiral should cut");
assert.ok(spiral.tcp, "spiral should post in TCP mode");
assert.ok(spiral.stats.rings >= 1, "spiral should report rings");
spiral.points.filter(function (point) { return !point.rapid; }).forEach(function (point) {
  nearly(point.b, 15, 0.2);
});
const spiralC = spiral.points.filter(function (point) { return !point.rapid; }).map(function (point) { return point.c; });
const spiralSpan = Math.max.apply(null, spiralC) - Math.min.apply(null, spiralC);
assert.ok(spiralSpan > 180, "spiral should wind through C, span " + spiralSpan);
const spiralGcode = cam.toGcode(spiral);
assert.ok(spiralGcode.indexOf("5-axis spiral finish") > 0);
assert.ok(spiralGcode.indexOf("G43.4 H1") > 0);
assert.ok(!/NaN|Infinity/.test(spiralGcode));

// Waterline: constant-Z rings down the box walls with the tool vertical.
const water = cam.generateWaterline(guardBox, {
  toolType: "ball",
  toolDiameter: 6,
  stepdown: 3,
  pointSpacing: 2,
  retract: 5,
  feed: 1000,
  spindle: 8000,
  stockWidth: 30,
  stockDepth: 30,
  stockHeight: 10,
  stockBelow: 0,
  modelName: "guard.stl"
});
const waterCuts = water.points.filter(function (point) { return !point.rapid; });
assert.ok(waterCuts.length > 8, "waterline should cut several ring points, got " + waterCuts.length);
waterCuts.forEach(function (point) {
  nearly(point.b, 0, 1e-6);
  nearly(point.c, 0, 1e-6);
});
const waterContacts = water.points.filter(function (point) { return point.contact; }).map(function (point) { return point.contact; });
const waterWidth = Math.max.apply(null, waterContacts.map(function (p) { return p[0]; })) - Math.min.apply(null, waterContacts.map(function (p) { return p[0]; }));
const waterDepth = Math.max.apply(null, waterContacts.map(function (p) { return p[1]; })) - Math.min.apply(null, waterContacts.map(function (p) { return p[1]; }));
nearly(waterWidth, 10, 1.5, "contour should span the wall width");
nearly(waterDepth, 10, 1.5, "contour should span the wall depth");
assert.ok(water.stats.levels >= 2, "waterline should step down several levels, got " + water.stats.levels);
const waterGcode = cam.toGcode(water);
assert.ok(waterGcode.indexOf("waterline finish") > 0);
assert.ok(waterGcode.indexOf("G43 H") > 0, "3-axis waterline should post without TCP");
assert.ok(!/NaN|Infinity/.test(waterGcode));

// Mesh round trip through flat typed arrays, the worker transfer format.
const packed = stl.meshArrays(plane);
const unpacked = stl.buildMeshFromArrays(packed);
assert.strictEqual(unpacked.triangles.length, plane.triangles.length);
nearly(unpacked.raycast(5, 5).z, plane.raycast(5, 5).z, 1e-9);
assert.strictEqual(
  cam.toolGouges(unpacked, [4, 5, 5], [0, 0, 1], holderParams),
  cam.toolGouges(plane, [4, 5, 5], [0, 0, 1], holderParams)
);

// Memory machining: stations skip stock the vertical opening already took,
// so the tilted path only covers material that is really there.
const memoryRough = cam.generateIndexed(tallBox(), Object.assign({}, tallStock, {
  roughIndex: true,
  flute: 20,
  stepdown: 4,
  pointSpacing: 2,
  stepover: 4,
  stockHeight: 80,
  indexAngle: 30,
  zClear: true,
  clearance: 6
}));
const memoryCuts = memoryRough.points.filter(function (point) { return !point.rapid; });
const memoryTilted = memoryCuts.filter(function (point) { return point.k < 0.9; });
const openFloor = 80 - 20;
const airTilted = memoryTilted.filter(function (point) { return point.z > openFloor + 0.5; });
assert.ok(memoryTilted.length > 50, "the sides below the opened floor should still be carved");
airTilted.forEach(function (point) {
  // Above the opened floor the only honest work is at the stock skin:
  // corner slivers the raster cannot reach, and the wall scallops a cylinder
  // leaves between raster rows. The opened interior must be untouched.
  const wall = Math.min(point.x + 10, 30 - point.x, point.y + 10, 30 - point.y);
  assert.ok(wall < 7, "tilted cut above the opened floor at " + point.x.toFixed(1) + "," + point.y.toFixed(1) +
    " should sit on the stock skin, not in the opened interior");
});
assert.ok(airTilted.length < memoryTilted.length * 0.3,
  "memory machining should drop tilted passes into already-opened stock, " +
  airTilted.length + " of " + memoryTilted.length + " remain");

// Tilting is for overhangs: a vertical ray cannot see the ring under the
// mushroom cap, so B0 only faces the cap top and B90 carves the undercut.
function mushroomMesh() {
  function slab(x0, y0, x1, y1, z0, z1) {
    const faces = [
      [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
      [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]],
      [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
      [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
      [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]],
      [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]]
    ];
    const tris = [];
    faces.forEach(function (face) {
      tris.push(stl.triangle(face[0], face[1], face[2]));
      tris.push(stl.triangle(face[0], face[2], face[3]));
    });
    return tris;
  }
  return stl.buildMesh(slab(15, 15, 25, 25, 0, 20).concat(slab(0, 0, 40, 40, 20, 26)));
}
const mushroomRough = cam.generateIndexed(mushroomMesh(), {
  roughIndex: true,
  toolDiameter: 6,
  toolType: "flat",
  flute: 6,
  stickout: 40,
  stepover: 4,
  stepdown: 4,
  pointSpacing: 4,
  indexAngle: 30,
  clearance: 6,
  retract: 5,
  feed: 800,
  plunge: 300,
  spindle: 8000,
  stockWidth: 44,
  stockDepth: 44,
  stockHeight: 30,
  stockBelow: 0,
  origin: "stock-center-bottom",
  zClear: true,
  bMin: 0,
  bMax: 120,
  modelName: "mushroom.stl"
});
const mushroomCuts = mushroomRough.points.filter(function (point) { return !point.rapid; });
const mushroomVertical = mushroomCuts.filter(function (point) { return point.k > 0.99; });
const mushroomTilted = mushroomCuts.filter(function (point) { return point.k < 0.9; });
assert.ok(mushroomVertical.length > 0, "the cap top should be faced from B0");
mushroomVertical.forEach(function (point) {
  assert.ok(point.z >= 25.9, "a B0 cut at Z " + point.z.toFixed(1) + " reached under the cap it cannot see");
});
assert.ok(mushroomTilted.some(function (point) { return point.z < 19.9; }),
  "the undercut ring under the cap should be carved at B90");
nearly(mushroomRough.stats.b.min, 0, 1e-6);
assert.ok(mushroomRough.stats.b.max > 89, "the overhang should tilt B to 90, got " + mushroomRough.stats.b.max);

// Fixture: the chuck under the stock is part of the collision world.
const chuck = { radius: 30, top: 0, bottom: -80, cx: 0, cy: 0 };
const chuckParams = { toolType: "flat", toolDiameter: 6, flute: 10, stickout: 30, holderDiameter: 20, fixtureDiameter: 60, fixtureTop: 0 };
const drilled = cam.fixtureContact([0, 0, -4], [0, 0, 1], chuckParams, chuck);
assert.ok(drilled && drilled.part === "fixture", "a tip below the fixture face should report fixture, got " + JSON.stringify(drilled));
assert.ok(drilled.depth > 0, "fixture contact should carry a depth");
assert.strictEqual(cam.fixtureContact([0, 0, 8], [0, 0, 1], chuckParams, chuck), null, "a pose clear of the fixture face should pass");
assert.strictEqual(cam.fixtureContact([0, 0, -4], [0, 0, 1], chuckParams, null), null, "no fixture modeled means no fixture check");
// Holder sideways over the chuck: a horizontal cutter slightly below the
// fixture face reaches its body into the cylinder footprint.
const leanedOver = cam.fixtureContact([0, 34, -2], [0, -1, 0], chuckParams, chuck);
assert.ok(leanedOver && leanedOver.part === "fixture", "a holder over the chuck face should report fixture, got " + JSON.stringify(leanedOver));

// avoidModel lifts points that would drive the collet into the chuck.
// The pose sits outside the box but inside the fixture footprint, so only
// the fixture can be what blocks it.
const chucked = cam.avoidModel(guardBox, {
  tool: { type: "flat", diameter: 6, flute: 10 },
  stock: { min: [0, -5, 0], max: [30, 15, 10] },
  points: [
    { x: 15, y: 5, z: 10, i: 0, j: 0, k: 1, b: 0, c: 0, rapid: true },
    { x: 15, y: -20, z: -4, i: 0, j: 0, k: 1, b: 0, c: 0, rapid: false }
  ],
  stats: { points: 1, rapids: 1, length: 0 }
}, {
  toolType: "flat", toolDiameter: 6, flute: 10, stickout: 30, holderDiameter: 20,
  retract: 8, clearance: 8, fixtureDiameter: 60, fixtureTop: 0
});
assert.ok(chucked.stats.collisions && chucked.stats.collisions.fixture > 0, "fixture contacts should be counted");
assert.ok(chucked.points.every(function (point) { return point.rapid || point.z >= -0.5; }),
  "the cut point should be lifted clear of the fixture face");
assert.ok(chucked.points.some(function (point) { return point.adjusted > 0; }), "the lifted point should be marked");

// Roughing stops above the fixture: vertical levels never plan the tool
// deeper than one flute above the chuck face.
const chuckedRough = cam.generateRough(guardBox, {
  toolDiameter: 6,
  stepover: 8,
  pointSpacing: 8,
  stepdown: 2,
  flute: 4,
  clearance: 5,
  plunge: 200,
  feed: 800,
  spindle: 6000,
  radialLeave: 0,
  axialLeave: 0,
  stockWidth: 40,
  stockDepth: 40,
  stockHeight: 12,
  stockBelow: 0,
  fixtureDiameter: 80,
  fixtureTop: 8,
  origin: "model-min",
  modelName: "chucked.stl"
});
const chuckedCuts = chuckedRough.points.filter(function (point) { return !point.rapid; });
assert.ok(chuckedCuts.length > 4, "roughing above the fixture should still cut");
chuckedCuts.forEach(function (point) {
  assert.ok(point.z > 8.4 - 4 - 0.1, "roughing cut at Z " + point.z.toFixed(2) + " goes deeper than one flute above the fixture face");
});

// Toolpaths survive the project round trip: a saved project reopens with its
// path, so the G-code and the simulation come back without regenerating.
const savedSpiral = cam.serializeToolpath(spiral);
assert.ok(savedSpiral && savedSpiral.points.length === spiral.points.length);
const clonedSpiral = JSON.parse(JSON.stringify(savedSpiral));
const restoredSpiral = cam.deserializeToolpath(clonedSpiral);
assert.strictEqual(restoredSpiral.points.length, spiral.points.length);
assert.strictEqual(cam.toGcode(restoredSpiral), cam.toGcode(spiral));
assert.strictEqual(restoredSpiral.stats.points, spiral.stats.points);
assert.ok(restoredSpiral.points.every(function (point, index) {
  const source = spiral.points[index];
  return point.rapid === source.rapid &&
    Math.abs(point.i - source.i) < 1e-4 &&
    Math.abs(point.k - source.k) < 1e-4;
}), "axis vectors and rapid flags must round trip");
const adjustedSource = spiral.points.filter(function (point) { return point.adjusted > 0; }).length;
const adjustedRestored = restoredSpiral.points.filter(function (point) { return point.adjusted > 0; }).length;
assert.strictEqual(adjustedRestored, adjustedSource, "collision-adjusted markers must round trip");
const pathProject = cam.makeProject({
  name: "Pathed",
  triangles: [[[0, 0, 0], [10, 0, 0], [0, 10, 0]]],
  operations: [{
    id: "op-1",
    name: "Spiral",
    mode: "spiral",
    setup: {},
    gcode: cam.toGcode(spiral),
    toolpath: savedSpiral
  }]
});
const openedPathed = cam.readProject(JSON.stringify(pathProject));
assert.ok(openedPathed.operations[0].toolpath && openedPathed.operations[0].toolpath.points.length === spiral.points.length,
  "the project file format must carry the toolpath");
const fromFile = cam.deserializeToolpath(openedPathed.operations[0].toolpath);
assert.strictEqual(cam.toGcode(fromFile), cam.toGcode(spiral));


console.log("ok");
console.log(JSON.stringify(path.stats));
