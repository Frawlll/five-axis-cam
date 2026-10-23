"use strict";

// Toolpath generation off the main thread. The page ships the model as flat
// typed arrays plus the setup parameters; this side rebuilds the mesh, runs
// the strategy, posts the finished toolpath and G-code back.

importScripts("stl.js?v=3", "cam.js?v=6");

self.onmessage = function (event) {
  const request = event.data;
  try {
    const mesh = CamSTL.buildMeshFromArrays(request.mesh);
    const params = request.params;
    let toolpath;
    if (params.mode === "rough") toolpath = FiveAxisCam.generateRough(mesh, params);
    else if (params.mode === "rough5") toolpath = FiveAxisCam.generateSimultaneousRough(mesh, params);
    else if (params.mode === "roughIndex") toolpath = FiveAxisCam.generateIndexed(mesh, Object.assign({}, params, { roughIndex: true }));
    else if (params.mode === "index") toolpath = FiveAxisCam.generateIndexed(mesh, params);
    else if (params.mode === "3axis") toolpath = FiveAxisCam.generateSurface(mesh, params);
    else if (params.mode === "spiral") toolpath = FiveAxisCam.generateSpiral(mesh, params);
    else if (params.mode === "waterline") toolpath = FiveAxisCam.generateWaterline(mesh, params);
    else toolpath = FiveAxisCam.generateSimultaneous(mesh, params);
    const gcode = FiveAxisCam.toGcode(toolpath);
    self.postMessage({
      id: request.id,
      ok: true,
      toolpath: toolpath,
      gcode: gcode
    });
  } catch (error) {
    self.postMessage({
      id: request.id,
      ok: false,
      error: error && error.message ? error.message : "The toolpath could not be built."
    });
  }
};
