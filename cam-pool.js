"use strict";

// Sweep worker for the pool: builds the mesh once, then answers per-range
// collision sweeps so generation can use every core. Results are compact
// rows: keep [0], drop [1, partIndex], lift [2, partIndex, push, x, y, z].

importScripts("stl.js?v=4", "cam.js?v=10");

let poolMesh = null;

self.onmessage = function (event) {
  const msg = event.data;
  if (msg.type === "init") {
    poolMesh = CamSTL.buildMeshFromArrays(msg.mesh);
    postMessage({ type: "ready", id: msg.id });
    return;
  }
  if (msg.type === "sweep") {
    const points = msg.points.map(function (row) {
      return { x: row[0], y: row[1], z: row[2], i: row[3], j: row[4], k: row[5] };
    });
    const swept = FiveAxisCam.sweepRange(poolMesh, points, 0, points.length, msg.toolParams, msg.fixture);
    const out = swept.map(function (decision) {
      if (!decision) return [0];
      if (decision.drop) return [1, decision.part ? PART_INDEX[decision.part] : -1];
      if (decision.lifted) {
        return [2, decision.part ? PART_INDEX[decision.part] : -1,
          decision.point.adjusted, decision.point.x, decision.point.y, decision.point.z];
      }
      return [0];
    });
    postMessage({ type: "swept", id: msg.id, start: msg.start, rows: out });
  }
};

const PART_INDEX = { tip: 0, shank: 1, holder: 2, fixture: 3 };
