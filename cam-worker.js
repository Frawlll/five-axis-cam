"use strict";

// Toolpath generation off the main thread. The page ships the model as flat
// typed arrays plus the setup parameters; this side rebuilds the mesh, runs
// the strategy, posts the finished toolpath and G-code back. The per-point
// collision sweep fans out to a pool of cam-pool.js workers so every core
// can contribute; merged in fixed index order it is identical to the
// single-threaded result.

importScripts("stl.js?v=4", "cam.js?v=10");

const PART_NAMES = ["tip", "shank", "holder", "fixture"];

function buildToolpath(mesh, params) {
  if (params.mode === "rough") return FiveAxisCam.generateRough(mesh, params);
  if (params.mode === "rough5") return FiveAxisCam.generateSimultaneousRough(mesh, params);
  if (params.mode === "roughIndex") return FiveAxisCam.generateIndexed(mesh, Object.assign({}, params, { roughIndex: true }));
  if (params.mode === "index") return FiveAxisCam.generateIndexed(mesh, params);
  if (params.mode === "3axis") return FiveAxisCam.generateSurface(mesh, params);
  if (params.mode === "spiral") return FiveAxisCam.generateSpiral(mesh, params);
  if (params.mode === "waterline") return FiveAxisCam.generateWaterline(mesh, params);
  return FiveAxisCam.generateSimultaneous(mesh, params);
}

// Returns a Promise of merged sweep decisions, or null when pooling is not
// worth it; the caller then falls back to the local sweep.
function poolSweep(mesh, points, params, toolpath) {
  const total = points.length;
  const cores = (self.navigator && self.navigator.hardwareConcurrency) || 2;
  const k = Math.max(1, Math.min(cores - 1, 8, Math.ceil(total / 4000)));
  if (k < 2) return null;
  const context = FiveAxisCam.avoidParams(toolpath, params);
  return new Promise(function (resolve) {
    let settled = false;
    let done = 0;
    let failed = false;
    const results = new Array(k);
    const workers = [];
    const arrays = CamSTL.meshArrays(mesh);
    const size = Math.ceil(total / k);
    function settle(value) {
      if (settled) return;
      settled = true;
      workers.forEach(function (worker) { worker.terminate(); });
      resolve(value);
    }
    for (let slot = 0; slot < k; slot += 1) {
      const start = slot * size;
      const end = Math.min(total, start + size);
      const worker = new Worker("cam-pool.js");
      workers.push(worker);
      worker.onerror = function () {
        failed = true;
        settle(null);
      };
      worker.onmessage = (function (slotId, sStart, sEnd) {
        return function (event) {
          const msg = event.data;
          if (msg.type === "ready") {
            const rows = [];
            for (let i = sStart; i < sEnd; i += 1) {
              const p = points[i];
              rows.push([p.x, p.y, p.z, p.i || 0, p.j || 0, p.k == null ? 1 : p.k]);
            }
            worker.postMessage({
              type: "sweep",
              id: slotId,
              start: sStart,
              points: rows,
              toolParams: context.toolParams,
              fixture: context.fixture
            });
            return;
          }
          if (msg.type === "swept") {
            results[slotId] = msg;
            done += 1;
            if (done === k && !failed) {
              const merged = [];
              for (let i = 0; i < k; i += 1) {
                const chunk = results[i];
                for (let r = 0; r < chunk.rows.length; r += 1) {
                  const row = chunk.rows[r];
                  const original = points[chunk.start + r];
                  if (row[0] === 0) {
                    merged.push({ point: original });
                  } else if (row[0] === 1) {
                    merged.push({ drop: true, part: row[1] >= 0 ? PART_NAMES[row[1]] : null });
                  } else {
                    const lifted = Object.assign({}, original, {
                      x: row[3], y: row[4], z: row[5], adjusted: row[2]
                    });
                    if (row[1] >= 0) lifted.hitPart = PART_NAMES[row[1]];
                    merged.push({ point: lifted, lifted: true, part: row[1] >= 0 ? PART_NAMES[row[1]] : null });
                  }
                }
              }
              settle(merged);
            }
          }
        };
      }(slot, start, end));
      worker.postMessage({ type: "init", id: slot, mesh: arrays });
    }
    // A stalled pool must never hang generation: fall back to the local sweep.
    setTimeout(function () {
      if (!settled) settle(null);
    }, 180000);
  });
}

self.onmessage = function (event) {
  const request = event.data;
  const started = Date.now();
  (function () {
    const mesh = CamSTL.buildMeshFromArrays(request.mesh);
    const params = request.params;
    if ((params.mode === "spiral" || params.mode === "simultaneous") && mesh.triangles.length > 20000) {
      // Pooled sweep: generate without avoidance, sweep on all cores, finish.
      const toolpath = buildToolpath(mesh, Object.assign({}, params, { __skipAvoid: true }));
      return poolSweep(mesh, toolpath.points, params, toolpath).then(function (swept) {
        FiveAxisCam.avoidFinish(mesh, toolpath, params, swept);
        return toolpath;
      });
    }
    return Promise.resolve(buildToolpath(mesh, params));
  })().then(function (toolpath) {
    self.postMessage({
      id: request.id,
      ok: true,
      toolpath: toolpath,
      gcode: FiveAxisCam.toGcode(toolpath),
      ms: Date.now() - started
    });
  }).catch(function (error) {
    self.postMessage({
      id: request.id,
      ok: false,
      error: error && error.message ? error.message : "The toolpath could not be built."
    });
  });
};
