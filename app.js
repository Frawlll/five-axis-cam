"use strict";

// Five-axis CAM application wiring. The CAM core lives in cam.js, the WebGL
// viewport in viewer.js, and heavy generation runs in cam-worker.js when the
// page is served over http (double-clicked file:// pages fall back to sync).

(function () {
  const canvas = document.getElementById("view");
  const viewer = new CamViewer(canvas);
  let mesh = null;
  let sourceMesh = null;
  let modelName = "";
  let toolpath = null;
  let gcode = "";
  let stockView = null;
  let showStock = true;
  let showModel = true;
  let playing = false;
  let simTick = false;

  function num(id) {
    const el = document.getElementById(id);
    return el ? Number(el.value) : NaN;
  }

  function readParams() {
    return {
      mode: document.getElementById("mode").value,
      toolDiameter: num("toolDiameter"),
      stepover: num("stepover"),
      stepdown: num("stepdown"),
      indexAngle: num("indexAngle"),
      pointSpacing: num("spacing"),
      radialLeave: num("radialLeave"),
      axialLeave: num("axialLeave"),
      stockWidth: num("stockWidth"),
      stockDepth: num("stockDepth"),
      stockHeight: num("stockHeight"),
      stockBelow: num("stockBelow"),
      origin: document.getElementById("origin").value,
      pivotX: num("pivotX"),
      pivotY: num("pivotY"),
      pivotZ: num("pivotZ"),
      clearance: num("clearance"),
      leadDeg: num("lead"),
      tiltDeg: num("tilt"),
      retract: num("retract"),
      stayDown: document.getElementById("stayDown").checked,
      linking: document.getElementById("linking").checked,
      linkDistance: num("linkDistance"),
      linkHeight: num("linkHeight"),
      feed: num("feed"),
      plunge: num("plunge"),
      spindle: num("spindle"),
      zClear: document.getElementById("zClear").checked,
      cutUnder: document.getElementById("cutUnder").checked,
      toolNumber: num("toolNumber"),
      toolType: document.getElementById("toolType").value,
      stickout: num("stickout"),
      flute: num("flute"),
      cornerRadius: num("cornerRadius"),
      taperAngle: num("taperAngle"),
      tipDiameter: num("tipDiameter"),
      holderDiameter: num("holderDiameter") || 0,
      stockShape: document.getElementById("stockShape").value,
      stockDiameter: num("stockDiameter"),
      fixtureDiameter: num("fixtureDiameter") || 0,
      fixtureTop: num("fixtureTop") || 0,
      bMin: num("bMin"),
      bMax: num("bMax"),
      cMin: num("cMin"),
      cMax: num("cMax"),
      xMin: num("xMin"),
      xMax: num("xMax"),
      yMin: num("yMin"),
      yMax: num("yMax"),
      zMin: num("zMin"),
      zMax: num("zMax"),
      modelName: modelName
    };
  }

  // ---------- status + toasts ----------

  const statusPill = document.getElementById("statusPill");

  function setStatus(text, busy) {
    statusPill.textContent = text;
    statusPill.classList.toggle("busy", !!busy);
  }

  function toast(text, kind) {
    const host = document.getElementById("toasts");
    const item = document.createElement("div");
    item.className = "toast" + (kind ? " " + kind : "");
    item.textContent = text;
    host.appendChild(item);
    setTimeout(function () {
      item.classList.add("gone");
      setTimeout(function () { item.remove(); }, 350);
    }, kind === "error" ? 6000 : 3500);
  }

  // The full program stays in memory; the panel shows a preview. Rendering a
  // six-figure-line <pre> layouts itself into a renderer crash.
  function setGcodeView(text) {
    const el = document.getElementById("gcode");
    if (!text || text.indexOf("G0") < 0 && text.indexOf("G1") < 0) {
      el.textContent = text;
      return;
    }
    const lines = text.split("\n");
    if (lines.length <= 1400) {
      el.textContent = text;
      return;
    }
    const head = lines.slice(0, 1200).join("\n");
    const tail = lines.slice(-120).join("\n");
    el.textContent = head + "\n\n( ... " + (lines.length - 1320) + " lines trimmed ... )\n\n" + tail +
      "\n\n( " + lines.length + " lines total. Copy or Export writes the complete program. )";
  }

  function explainError(error) {
    if (error && error.message === "Maximum call stack size exceeded") {
      return "The model is too detailed for this point spacing, so the toolpath builder ran out of room. Increase point spacing and try again.";
    }
    return error && error.message ? error.message : "The toolpath could not be built.";
  }

  function fail(error) {
    setStatus("Ready");
    toast(explainError(error), "error");
  }

  // ---------- generation (worker with sync fallback) ----------

  let worker = null;
  try {
    worker = new Worker("cam-worker.js?v=3");
  } catch (error) {
    worker = null;
  }
  let genToken = 0;

  function buildToolpath(params) {
    if (params.mode === "rough") return FiveAxisCam.generateRough(mesh, params);
    if (params.mode === "rough5") return FiveAxisCam.generateSimultaneousRough(mesh, params);
    if (params.mode === "roughIndex") return FiveAxisCam.generateIndexed(mesh, Object.assign({}, params, { roughIndex: true }));
    if (params.mode === "index") return FiveAxisCam.generateIndexed(mesh, params);
    if (params.mode === "3axis") return FiveAxisCam.generateSurface(mesh, params);
    if (params.mode === "spiral") return FiveAxisCam.generateSpiral(mesh, params);
    if (params.mode === "waterline") return FiveAxisCam.generateWaterline(mesh, params);
    return FiveAxisCam.generateSimultaneous(mesh, params);
  }

  function generateToolpath(params) {
    return new Promise(function (resolve, reject) {
      if (!worker || !window.Worker) {
        // file:// pages cannot start workers; compute in place but let the
        // busy status paint first.
        setTimeout(function () {
          try {
            resolve(buildToolpath(params));
          } catch (error) {
            reject(error);
          }
        }, 30);
        return;
      }
      const id = ++genToken;
      function onMessage(event) {
        if (!event.data || event.data.id !== id) return;
        worker.removeEventListener("message", onMessage);
        if (event.data.ok) resolve(event.data.toolpath);
        else reject(new Error(event.data.error));
      }
      worker.addEventListener("message", onMessage);
      const arrays = CamSTL.meshArrays(mesh);
      worker.postMessage(
        { id: id, mesh: arrays, params: params },
        [arrays.positions.buffer, arrays.normals.buffer]
      );
    });
  }

  // ---------- libraries ----------

  const toolKey = "five-axis-cam-tools";
  const machineKey = "five-axis-cam-machines";
  let tools = loadLibrary(toolKey, FiveAxisCam.defaultTools());
  let toolDraft = false;
  let machines = loadLibrary(machineKey, FiveAxisCam.defaultMachines());

  function loadLibrary(key, fallback) {
    let saved = [];
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "null");
      if (Array.isArray(parsed)) saved = parsed;
    } catch (error) {
      saved = [];
    }
    fallback.forEach(function (item) {
      if (!saved.some(function (existing) { return existing.id === item.id; })) saved.push(item);
    });
    return saved.length ? saved : fallback.slice();
  }

  function showTab(name) {
    document.querySelectorAll(".tabs button").forEach(function (button) {
      button.classList.toggle("active", button.getAttribute("data-tab") === name);
    });
    document.querySelectorAll(".panel").forEach(function (panel) {
      panel.classList.toggle("active", panel.getAttribute("data-panel") === name);
    });
    const scroller = document.querySelector(".panel-scroll");
    if (scroller) scroller.scrollTop = 0;
  }

  function syncToolFields() {
    const type = document.getElementById("toolType").value;
    document.getElementById("diameterText").textContent = type === "taperball" ? "Ball diameter, mm" : "Diameter, mm";
    document.getElementById("cornerLabel").style.display = type === "bull" ? "block" : "none";
    const tapered = type === "taper" || type === "chamfer" || type === "drill" || type === "taperball";
    document.getElementById("taperLabel").style.display = tapered ? "block" : "none";
    document.getElementById("tipLabel").style.display = type === "taper" || type === "chamfer" ? "block" : "none";
    document.getElementById("taperBallNote").hidden = type !== "taperball";
  }

  function syncStockFields() {
    const round = document.getElementById("stockShape").value === "round";
    document.getElementById("squareFields").style.display = round ? "none" : "block";
    document.getElementById("roundFields").style.display = round ? "block" : "none";
    refreshSetup();
    updateGround();
  }

  function fillSelect(select, items, label) {
    select.innerHTML = "";
    items.forEach(function (item) {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = item.name;
      select.appendChild(option);
    });
    if (!items.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = label;
      select.appendChild(option);
    }
  }

  function applyTool(tool) {
    if (!tool) return;
    document.getElementById("toolName").value = tool.name;
    document.getElementById("toolType").value = tool.type;
    document.getElementById("toolDiameter").value = tool.diameter;
    document.getElementById("flute").value = tool.flute;
    document.getElementById("stickout").value = tool.stickout;
    document.getElementById("toolNumber").value = tool.number;
    document.getElementById("cornerRadius").value = tool.cornerRadius || 0;
    document.getElementById("taperAngle").value = tool.taperAngle || 0;
    document.getElementById("tipDiameter").value = tool.tipDiameter || 0;
    document.getElementById("holderDiameter").value = tool.holderDiameter || Math.round(tool.diameter * 1.6 * 10) / 10;
    toolDraft = false;
    syncToolFields();
    updateToolMesh();
  }

  function applyMachine(machine) {
    if (!machine) return;
    document.getElementById("machineName").value = machine.name;
    ["bMin", "bMax", "cMin", "cMax", "xMin", "xMax", "yMin", "yMax", "zMin", "zMax"].forEach(function (id) {
      document.getElementById(id).value = machine[id];
    });
  }

  function selectedTool() {
    return tools.filter(function (tool) { return tool.id === document.getElementById("toolPick").value; })[0];
  }

  function selectedMachine() {
    return machines.filter(function (machine) { return machine.id === document.getElementById("machinePick").value; })[0];
  }

  function refreshLibraries() {
    fillSelect(document.getElementById("toolPick"), tools, "No tools");
    fillSelect(document.getElementById("machinePick"), machines, "No machines");
    applyTool(tools[0]);
    applyMachine(machines[0]);
  }

  // ---------- setup ----------

  let viewSetup = null;

  function fillStock(next) {
    const sizeX = next.bounds.max[0] - next.bounds.min[0];
    const sizeY = next.bounds.max[1] - next.bounds.min[1];
    const sizeZ = next.bounds.max[2] - next.bounds.min[2];
    document.getElementById("stockWidth").value = (sizeX + 4).toFixed(2);
    document.getElementById("stockDepth").value = (sizeY + 4).toFixed(2);
    document.getElementById("stockDiameter").value = (Math.max(sizeX, sizeY) + 4).toFixed(2);
    document.getElementById("stockHeight").value = Math.max(sizeZ + 2, 1).toFixed(2);
    document.getElementById("stockBelow").value = "0";
  }

  function fmtMm(value) {
    return (Math.round(Number(value) * 1000) / 1000).toFixed(3);
  }

  function updatePivotReadout() {
    const note = document.getElementById("pivotReadout");
    const pivot = [num("pivotX") || 0, num("pivotY") || 0, num("pivotZ") || 0];
    const b = num("pivotB") || 0;
    const c = num("pivotC") || 0;
    if (!mesh) {
      note.textContent = "Load a model to calculate model center bottom. The trunnion center is measured from the work origin at B0 C0.";
      return;
    }
    let setup = null;
    try {
      setup = FiveAxisCam.describeSetup(mesh, readParams());
    } catch (error) {
      note.textContent = explainError(error);
      return;
    }
    const bottom = [
      (setup.model.min[0] + setup.model.max[0]) / 2,
      (setup.model.min[1] + setup.model.max[1]) / 2,
      setup.model.min[2]
    ];
    const atCheck = FiveAxisCam.pivotPoint(bottom, pivot, b, c);
    note.textContent =
      "Model center bottom is X" + fmtMm(bottom[0]) + " Y" + fmtMm(bottom[1]) + " Z" + fmtMm(bottom[2]) +
      " in the work coordinates. At B" + fmtMm(b) + " C" + fmtMm(c) +
      " that point is X" + fmtMm(atCheck[0]) + " Y" + fmtMm(atCheck[1]) + " Z" + fmtMm(atCheck[2]) +
      " in the machine frame. Programmed XYZ stays on the part.";
  }

  function refreshSetup() {
    updatePivotReadout();
    if (!mesh) {
      viewSetup = null;
      return;
    }
    try {
      viewSetup = FiveAxisCam.describeSetup(mesh, readParams());
    } catch (error) {
      viewSetup = null;
      toast(explainError(error), "error");
    }
  }

  // ---------- viewer plumbing ----------

  function updateGround() {
    if (!viewSetup || !viewSetup.stock) {
      viewer.setGround(null);
      return;
    }
    const box = viewSetup.stock;
    const span = Math.max(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2], 1);
    viewer.setGround(box.min[2], span);
  }

  function updateFixture() {
    if (!viewSetup || !viewSetup.fixture || !viewSetup.stock) {
      viewer.setFixture(null);
      return;
    }
    const box = viewSetup.stock;
    viewer.setFixture(Object.assign({}, viewSetup.fixture, {
      cx: (box.min[0] + box.max[0]) / 2,
      cy: (box.min[1] + box.max[1]) / 2
    }));
  }

  function frameView() {
    refreshSetup();
    const box = viewSetup && viewSetup.stock;
    viewer.setModel(mesh, box ? viewSetup.origin : [0, 0, 0]);
    updateGround();
    updateFixture();
    updateStock();
    if (box) {
      const bounds = new THREE.Box3(
        new THREE.Vector3(box.min[0], box.min[1], box.min[2]),
        new THREE.Vector3(box.max[0], box.max[1], box.max[2])
      );
      viewer.frame(bounds);
    } else {
      viewer.frame(null);
    }
    refreshPathPanel();
  }

  function toolMeshParams() {
    const selected = selectedOperation();
    const info = (selected && selected.toolpath && selected.toolpath.tool) || {};
    const diameter = Number(info.diameter) || num("toolDiameter") || 6;
    return {
      type: info.type || document.getElementById("toolType").value || "ball",
      diameter: diameter,
      flute: Number(info.flute) > 0 ? Number(info.flute) : (num("flute") || diameter * 3),
      stickout: num("stickout") || 0,
      holderDiameter: num("holderDiameter") || 0
    };
  }

  function updateToolMesh() {
    viewer.setTool(toolMeshParams());
  }

  function stockSweep(op, from, until) {
    const tool = op.toolpath.tool || {};
    const setup = op.setup || {};
    const diameter = Number(tool.diameter) || Number(setup.toolDiameter) || num("toolDiameter") || 6;
    const flute = Number(tool.flute) > 0 ? Number(tool.flute) : (Number(setup.flute) > 0 ? Number(setup.flute) : diameter);
    return {
      points: op.toolpath.points,
      from: from,
      until: until,
      diameter: diameter,
      flute: flute,
      toolType: tool.type || setup.toolType || "flat"
    };
  }

  function resetStockView() {
    stockView = null;
  }

  function remainingStock(until) {
    if (!viewSetup || !viewSetup.stock) return null;
    const box = viewSetup.stock;
    const key = [box.min.join(","), box.max.join(","), box.shape || "", operations.map(function (op) {
      return op.id + ":" + (op.toolpath ? op.toolpath.points.length : 0);
    }).join(","), selectedOperationId || ""].join("|");
    if (!stockView || stockView.key !== key) {
      const base = FiveAxisCam.makeStockGrid(box);
      operations.forEach(function (op) {
        if (!op.toolpath || op.id === selectedOperationId) return;
        FiveAxisCam.carveInto(base, stockSweep(op, 1, op.toolpath.points.length));
      });
      stockView = { key: key, base: base, live: FiveAxisCam.cloneStockGrid(base), applied: 0 };
    }
    const selected = selectedOperation();
    if (!selected || !selected.toolpath) return stockView.base;
    if (until < stockView.applied) {
      stockView.live = FiveAxisCam.cloneStockGrid(stockView.base);
      stockView.applied = 0;
    }
    if (until > stockView.applied) {
      FiveAxisCam.carveInto(stockView.live, stockSweep(selected, stockView.applied + 1, until));
      stockView.applied = until;
    }
    return stockView.live;
  }

  function updateStock() {
    if (!showStock) {
      viewer.setStockGrid(null);
      return;
    }
    const until = toolpath
      ? Math.min(toolpath.points.length - 1, Math.round(Number(document.getElementById("sim").value)))
      : 0;
    viewer.setStockGrid(remainingStock(until));
  }

  function updateSimPose() {
    const pose = toolpath ? FiveAxisCam.poseAt(toolpath, Number(document.getElementById("sim").value)) : null;
    if (pose && !viewer.toolPose) updateToolMesh();
    viewer.setSimPose(pose, document.getElementById("simMotion").value, toolpath ? (toolpath.pivot || [0, 0, 0]) : [0, 0, 0]);
  }

  function updatePaths() {
    viewer.setToolpaths(operations, selectedOperationId);
  }

  function draw() {
    // Kept as the one-call refresh for stock+pose after parameter changes.
    updateStock();
    updateSimPose();
  }

  // ---------- model ----------

  function applyModelTransform(options) {
    if (!sourceMesh) return;
    mesh = CamSTL.transformMesh(sourceMesh, {
      up: document.getElementById("upAxis").value,
      turn: num("turn"),
      scale: num("scale")
    });
    if (!options || !options.opened) {
      commitOperation(selectedOperationId);
      operations.forEach(function (op) {
        op.toolpath = null;
        op.gcode = "";
      });
      toolpath = null;
      gcode = "";
      updatePaths();
    }
    if (!options || !options.keepStock) fillStock(mesh);
    const dx = mesh.bounds.max[0] - mesh.bounds.min[0];
    const dy = mesh.bounds.max[1] - mesh.bounds.min[1];
    const dz = mesh.bounds.max[2] - mesh.bounds.min[2];
    document.getElementById("modelName").textContent =
      modelName + " — " + mesh.triangles.length + " triangles, " +
      dx.toFixed(1) + " × " + dy.toFixed(1) + " × " + dz.toFixed(1) + " mm.";
    document.getElementById("dropHint").hidden = true;
    resetStockView();
    if (!options || !options.opened) {
      if (!operations.length) {
        document.getElementById("gcodeTitle").textContent = "";
        document.getElementById("gcode").textContent = "Model loaded. Add a roughing or finishing operation, then generate it.";
      } else {
        showOperation(selectedOperationId);
      }
    }
    frameView();
  }

  function setMesh(next, name) {
    sourceMesh = next;
    modelName = name;
    document.getElementById("scale").value = "1";
    document.getElementById("upAxis").value = "z";
    document.getElementById("turn").value = "0";
    applyModelTransform();
  }

  function loadBuffer(buffer, name) {
    try {
      setMesh(CamSTL.parseSTL(buffer), name);
      toast("Loaded " + name);
    } catch (error) {
      fail(error);
    }
  }

  document.getElementById("file").addEventListener("change", function (event) {
    const file = event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () { loadBuffer(reader.result, file.name); };
    reader.readAsArrayBuffer(file);
  });

  ["drop", "viewport"].forEach(function (id) {
    const host = document.getElementById(id);
    if (!host) return;
    host.addEventListener("dragover", function (event) { event.preventDefault(); });
    host.addEventListener("drop", function (event) {
      event.preventDefault();
      const file = event.dataTransfer.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function () { loadBuffer(reader.result, file.name); };
      reader.readAsArrayBuffer(file);
    });
  });

  document.getElementById("sample").addEventListener("click", function () {
    const sample = CamSTL.sampleSurface(60, 40, function (x, y) {
      return 6 + 4 * Math.sin(x / 9) * Math.cos(y / 11);
    });
    setMesh(sample, "sample-surface.stl");
  });

  ["upAxis", "turn", "scale"].forEach(function (id) {
    document.getElementById(id).addEventListener("change", applyModelTransform);
  });
  document.getElementById("fitHeight").addEventListener("click", function () {
    if (!sourceMesh) return;
    const preview = CamSTL.transformMesh(sourceMesh, {
      up: document.getElementById("upAxis").value,
      turn: num("turn"),
      scale: 1
    });
    const height = preview.bounds.max[2] - preview.bounds.min[2];
    if (height < 1e-9) return;
    document.getElementById("scale").value = (num("targetHeight") / height).toFixed(4);
    applyModelTransform();
  });

  document.querySelectorAll("[data-tab]").forEach(function (button) {
    button.addEventListener("click", function () { showTab(button.getAttribute("data-tab")); });
  });
  document.querySelectorAll("[data-next]").forEach(function (button) {
    button.addEventListener("click", function () { showTab(button.getAttribute("data-next")); });
  });
  document.getElementById("stockShape").addEventListener("change", syncStockFields);
  document.getElementById("toolType").addEventListener("change", function () {
    syncToolFields();
    updateToolMesh();
  });
  document.getElementById("mode").addEventListener("change", syncRestField);
  ["stockWidth", "stockDepth", "stockDiameter", "stockHeight", "stockBelow", "fixtureDiameter", "fixtureTop", "origin", "pivotX", "pivotY", "pivotZ"].forEach(function (id) {
    document.getElementById(id).addEventListener("change", function () {
      refreshSetup();
      resetStockView();
      updateGround();
      updateFixture();
      updateStock();
      viewer.frame(null);
    });
  });
  ["pivotB", "pivotC"].forEach(function (id) {
    document.getElementById(id).addEventListener("input", updatePivotReadout);
  });

  // ---------- operations ----------

  const lastProjectKey = "five-axis-cam-last-project";
  const formDefaults = {};
  let currentProjectId = null;
  document.querySelectorAll("input, select").forEach(function (el) {
    if (!el.id || el.type === "file") return;
    formDefaults[el.id] = el.type === "checkbox" ? el.checked : el.value;
  });

  const setupFields = [
    ["mode", "mode"],
    ["zClear", "zClear"],
    ["cutUnder", "cutUnder"],
    ["toolDiameter", "toolDiameter"],
    ["stepover", "stepover"],
    ["stepdown", "stepdown"],
    ["indexAngle", "indexAngle"],
    ["pointSpacing", "spacing"],
    ["radialLeave", "radialLeave"],
    ["axialLeave", "axialLeave"],
    ["stockWidth", "stockWidth"],
    ["stockDepth", "stockDepth"],
    ["stockHeight", "stockHeight"],
    ["stockBelow", "stockBelow"],
    ["origin", "origin"],
    ["pivotX", "pivotX"],
    ["pivotY", "pivotY"],
    ["pivotZ", "pivotZ"],
    ["clearance", "clearance"],
    ["leadDeg", "lead"],
    ["tiltDeg", "tilt"],
    ["retract", "retract"],
    ["stayDown", "stayDown"],
    ["linking", "linking"],
    ["linkDistance", "linkDistance"],
    ["linkHeight", "linkHeight"],
    ["feed", "feed"],
    ["plunge", "plunge"],
    ["spindle", "spindle"],
    ["toolNumber", "toolNumber"],
    ["toolType", "toolType"],
    ["stickout", "stickout"],
    ["flute", "flute"],
    ["cornerRadius", "cornerRadius"],
    ["taperAngle", "taperAngle"],
    ["tipDiameter", "tipDiameter"],
    ["holderDiameter", "holderDiameter"],
    ["stockShape", "stockShape"],
    ["stockDiameter", "stockDiameter"],
    ["fixtureDiameter", "fixtureDiameter"],
    ["fixtureTop", "fixtureTop"],
    ["bMin", "bMin"], ["bMax", "bMax"], ["cMin", "cMin"], ["cMax", "cMax"],
    ["xMin", "xMin"], ["xMax", "xMax"], ["yMin", "yMin"], ["yMax", "yMax"],
    ["zMin", "zMin"], ["zMax", "zMax"]
  ];
  const operationFields = setupFields.filter(function (pair) {
    return ["stockWidth", "stockDepth", "stockHeight", "stockBelow", "origin", "pivotX", "pivotY", "pivotZ", "stockShape", "stockDiameter", "fixtureDiameter", "fixtureTop",
      "bMin", "bMax", "cMin", "cMax", "xMin", "xMax", "yMin", "yMax", "zMin", "zMax"].indexOf(pair[0]) < 0;
  });
  let operations = [];
  let selectedOperationId = null;

  function strategyName(mode) {
    const option = document.querySelector("#mode option[value='" + mode + "']");
    return option ? option.textContent : (mode || "Operation");
  }

  function selectedOperation() {
    return operations.filter(function (op) { return op.id === selectedOperationId; })[0] || null;
  }

  function readOperationSetup() {
    const all = readParams();
    const setup = {};
    operationFields.forEach(function (pair) { setup[pair[0]] = all[pair[0]]; });
    return setup;
  }

  function finishingMode(mode) {
    return mode === "simultaneous" || mode === "index" || mode === "3axis" || mode === "spiral" || mode === "waterline";
  }

  function indexingMode(mode) {
    return mode === "index" || mode === "roughIndex";
  }

  function writeFields(setup, fields) {
    fields.forEach(function (pair) {
      const el = document.getElementById(pair[1]);
      if (!el) return;
      if (!setup || setup[pair[0]] == null || setup[pair[0]] === "") {
        if (pair[0] === "zClear") el.checked = true;
        if (pair[0] === "cutUnder") el.checked = false;
        if (pair[0] === "pivotX" || pair[0] === "pivotY" || pair[0] === "pivotZ") el.value = "0";
        return;
      }
      if (el.type === "checkbox") el.checked = setup[pair[0]] === true || setup[pair[0]] === "true";
      else el.value = setup[pair[0]];
    });
  }

  function writeSetup(setup) {
    writeFields(setup, setupFields);
  }

  function attachRest(op, params) {
    if (!op || !op.restFrom || !finishingMode(op.mode)) return params;
    const source = operations.filter(function (item) { return item.id === op.restFrom; })[0];
    if (!source) throw new Error("That rest operation is no longer in this project. Choose full stock or another operation.");
    const setup = source.setup || {};
    if (!(Number(setup.toolDiameter) > 0)) {
      throw new Error("The rest operation has no tool size. Open it and choose a tool, then generate the finish again.");
    }
    params.rest = {
      name: source.name,
      mode: source.mode || setup.mode || "",
      toolType: setup.toolType || "",
      toolDiameter: Number(setup.toolDiameter),
      cornerRadius: Number(setup.cornerRadius),
      stepover: Number(setup.stepover),
      radialLeave: Number(setup.radialLeave),
      axialLeave: Number(setup.axialLeave),
      bMin: params.bMin,
      bMax: params.bMax
    };
    return params;
  }

  function refreshRestList(currentId, keepValue) {
    const select = document.getElementById("restFrom");
    const previous = keepValue == null ? select.value : keepValue;
    select.innerHTML = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "Full stock (no rest)";
    select.appendChild(none);
    operations.forEach(function (op) {
      if (op.id === currentId) return;
      const option = document.createElement("option");
      option.value = op.id;
      option.textContent = op.name;
      select.appendChild(option);
    });
    const keep = previous && Array.prototype.some.call(select.options, function (option) { return option.value === previous; });
    select.value = keep ? previous : "";
  }

  function fillModalRest() {
    const select = document.getElementById("modalRest");
    const previous = select.value;
    select.innerHTML = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "Full stock (no rest)";
    select.appendChild(none);
    operations.forEach(function (op) {
      const option = document.createElement("option");
      option.value = op.id;
      option.textContent = op.name;
      select.appendChild(option);
    });
    const finish = finishingMode(document.getElementById("modalMode").value);
    if (previous && Array.prototype.some.call(select.options, function (option) { return option.value === previous; })) {
      select.value = previous;
    } else if (finish && selectedOperationId) {
      select.value = selectedOperationId;
    } else {
      select.value = "";
    }
  }

  function syncRestField(keepValue) {
    const mode = document.getElementById("mode").value;
    const finish = finishingMode(mode);
    document.getElementById("restLabel").hidden = !finish;
    document.getElementById("restNote").hidden = !finish;
    document.getElementById("indexLabel").hidden = !indexingMode(mode);
    if (!finish) return;
    refreshRestList(selectedOperationId, keepValue);
    const others = operations.filter(function (op) { return op.id !== selectedOperationId; });
    document.getElementById("restNote").textContent = others.length
      ? "Choose the operation that already cut this part. The finish removes only the stock that tool left."
      : "Add the roughing operation first. Until another operation exists, this stays on full stock.";
  }

  function syncModalFields() {
    const modalMode = document.getElementById("modalMode").value;
    const finish = finishingMode(modalMode);
    document.getElementById("modalIndexLabel").hidden = !indexingMode(modalMode);
    document.getElementById("modalRestLabel").hidden = !finish;
    if (finish) fillModalRest();
  }

  function openOperationModal() {
    const tool = document.getElementById("modalTool");
    tool.innerHTML = document.getElementById("toolPick").innerHTML;
    tool.value = document.getElementById("toolPick").value;
    document.getElementById("modalMode").value = document.getElementById("mode").value || "rough";
    document.getElementById("modalName").value = "";
    document.getElementById("modalZClear").checked = document.getElementById("zClear").checked;
    document.getElementById("modalCutUnder").checked = document.getElementById("cutUnder").checked;
    document.getElementById("modalStepover").value = document.getElementById("stepover").value;
    document.getElementById("modalStepdown").value = document.getElementById("stepdown").value;
    document.getElementById("modalSpacing").value = document.getElementById("spacing").value;
    document.getElementById("modalRadial").value = document.getElementById("radialLeave").value;
    document.getElementById("modalAxial").value = document.getElementById("axialLeave").value;
    document.getElementById("modalIndex").value = document.getElementById("indexAngle").value;
    document.getElementById("modalClearance").value = document.getElementById("clearance").value;
    document.getElementById("modalRetract").value = document.getElementById("retract").value;
    document.getElementById("modalStay").checked = document.getElementById("stayDown").checked;
    document.getElementById("modalLink").checked = document.getElementById("linking").checked;
    document.getElementById("modalLinkDistance").value = document.getElementById("linkDistance").value;
    document.getElementById("modalLinkHeight").value = document.getElementById("linkHeight").value;
    document.getElementById("modalLead").value = document.getElementById("lead").value;
    document.getElementById("modalTilt").value = document.getElementById("tilt").value;
    document.getElementById("modalFeed").value = document.getElementById("feed").value;
    document.getElementById("modalPlunge").value = document.getElementById("plunge").value;
    document.getElementById("modalSpindle").value = document.getElementById("spindle").value;
    syncModalFields();
    document.getElementById("opModal").hidden = false;
  }

  function closeOperationModal() {
    document.getElementById("opModal").hidden = true;
  }

  function applyModalToForm() {
    document.getElementById("mode").value = document.getElementById("modalMode").value;
    document.getElementById("zClear").checked = document.getElementById("modalZClear").checked;
    document.getElementById("cutUnder").checked = document.getElementById("modalCutUnder").checked;
    document.getElementById("operationName").value = document.getElementById("modalName").value.trim();
    document.getElementById("toolPick").value = document.getElementById("modalTool").value;
    applyTool(selectedTool());
    document.getElementById("stepover").value = document.getElementById("modalStepover").value;
    document.getElementById("stepdown").value = document.getElementById("modalStepdown").value;
    document.getElementById("spacing").value = document.getElementById("modalSpacing").value;
    document.getElementById("radialLeave").value = document.getElementById("modalRadial").value;
    document.getElementById("axialLeave").value = document.getElementById("modalAxial").value;
    document.getElementById("indexAngle").value = document.getElementById("modalIndex").value;
    document.getElementById("clearance").value = document.getElementById("modalClearance").value;
    document.getElementById("retract").value = document.getElementById("modalRetract").value;
    document.getElementById("stayDown").checked = document.getElementById("modalStay").checked;
    document.getElementById("linking").checked = document.getElementById("modalLink").checked;
    document.getElementById("linkDistance").value = document.getElementById("modalLinkDistance").value;
    document.getElementById("linkHeight").value = document.getElementById("modalLinkHeight").value;
    document.getElementById("lead").value = document.getElementById("modalLead").value;
    document.getElementById("tilt").value = document.getElementById("modalTilt").value;
    document.getElementById("feed").value = document.getElementById("modalFeed").value;
    document.getElementById("plunge").value = document.getElementById("modalPlunge").value;
    document.getElementById("spindle").value = document.getElementById("modalSpindle").value;
    syncRestField();
    syncToolFields();
    updateToolMesh();
  }

  function refreshOperationList() {
    const select = document.getElementById("operationPick");
    select.innerHTML = "";
    if (!operations.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No operations";
      select.appendChild(option);
      refreshRestList(selectedOperationId);
      refreshPathPanel();
      return;
    }
    operations.forEach(function (op, index) {
      const option = document.createElement("option");
      option.value = op.id;
      option.textContent = (index + 1) + ". " + op.name + (op.gcode ? "" : " (not generated)");
      select.appendChild(option);
    });
    if (selectedOperationId) select.value = selectedOperationId;
    refreshRestList(selectedOperationId);
    refreshPathPanel();
  }

  function eyeIcon(open) {
    if (open) {
      return '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M12 5c5 0 9.2 3.1 11 7-1.8 3.9-6 7-11 7S2.8 15.9 1 12c1.8-3.9 6-7 11-7zm0 2.2a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 0 0 0-9.6zm0 2a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6z"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M3.3 2.5 2 3.8l3.2 3.2A13 13 0 0 0 1 12c1.8 3.9 6 7 11 7 2.1 0 4.1-.6 5.8-1.6l3.2 3.2 1.3-1.3L3.3 2.5zM12 17c-3.7 0-7-2.3-8.6-5 .7-1.2 1.7-2.3 2.9-3.1l2 2A2.8 2.8 0 0 0 12 14.8c.4 0 .7 0 1-.1l1.6 1.6A8 8 0 0 1 12 17zm7.4-2.1-1.5-1.5c.8-.8 1.4-1.6 1.7-2.4-1.6-2.7-4.9-5-8.6-5-.8 0-1.6.1-2.3.3L7.2 4.8A12 12 0 0 1 12 4c5 0 9.2 3.1 11 7a12 12 0 0 1-3.6 3.9z"/></svg>';
  }

  function sceneRow(label, shown, title, onToggle) {
    const row = document.createElement("div");
    row.className = "path-row";
    const eye = document.createElement("button");
    eye.type = "button";
    eye.className = "eye" + (shown ? "" : " off");
    eye.title = title;
    eye.innerHTML = eyeIcon(shown);
    eye.addEventListener("click", onToggle);
    const name = document.createElement("button");
    name.type = "button";
    name.className = "path-name";
    name.textContent = label;
    name.addEventListener("click", onToggle);
    row.appendChild(eye);
    row.appendChild(name);
    return row;
  }

  function refreshPathPanel() {
    const list = document.getElementById("pathList");
    list.innerHTML = "";
    const viewTitle = document.createElement("h3");
    viewTitle.textContent = "View";
    list.appendChild(viewTitle);
    const views = document.createElement("div");
    views.className = "view-row";
    const current = viewer.activeStandardView();
    viewer.standardViews().forEach(function (item) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = item.label;
      if (item.id === current) button.className = "on";
      button.addEventListener("click", function () { viewer.setStandardView(item.id); });
      views.appendChild(button);
    });
    list.appendChild(views);
    list.appendChild(sceneRow("Stock", showStock, showStock ? "Hide stock" : "Show stock", function () {
      showStock = !showStock;
      viewer.setShowStock(showStock);
      updateStock();
      refreshPathPanel();
    }));
    list.appendChild(sceneRow("Model", showModel, showModel ? "Hide model" : "Show model", function () {
      showModel = !showModel;
      viewer.setShowModel(showModel);
      refreshPathPanel();
    }));
    const title = document.createElement("h3");
    title.textContent = "Toolpaths";
    list.appendChild(title);
    if (!operations.length) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "Generate a toolpath to list it here.";
      list.appendChild(empty);
      return;
    }
    operations.forEach(function (op, index) {
      const row = document.createElement("div");
      row.className = "path-row" + (op.id === selectedOperationId ? " selected" : "");
      const eye = document.createElement("button");
      eye.type = "button";
      eye.className = "eye" + (op.visible === false ? " off" : "");
      eye.title = op.visible === false ? "Show toolpath" : "Hide toolpath";
      eye.innerHTML = eyeIcon(op.visible !== false);
      eye.addEventListener("click", function () {
        op.visible = op.visible === false;
        updatePaths();
        refreshPathPanel();
      });
      const name = document.createElement("button");
      name.type = "button";
      name.className = "path-name";
      name.textContent = (index + 1) + ". " + op.name + (op.toolpath ? "" : " (not generated)");
      name.addEventListener("click", function () {
        if (op.id === selectedOperationId) return;
        commitOperation(selectedOperationId);
        showOperation(op.id);
      });
      row.appendChild(eye);
      row.appendChild(name);
      list.appendChild(row);
    });
  }

  viewer.onViewChange = function () {
    const views = document.querySelector("#pathList .view-row");
    if (!views) return;
    const current = viewer.activeStandardView();
    Array.prototype.forEach.call(views.children, function (button, index) {
      button.classList.toggle("on", viewer.standardViews()[index].id === current);
    });
  };

  function presentToolpath(path, params) {
    const stats = path.stats;
    const parts = [];
    parts.push(path.strategy + " · " + stats.points + " pts · " + stats.length.toFixed(0) + " mm");
    if (stats.stepdowns) parts.push(stats.stepdowns + " passes");
    if (stats.indexes) parts.push(stats.indexes + " indexes");
    if (stats.rings) parts.push(stats.rings + " rings");
    if (stats.levels) parts.push(stats.levels + " levels");
    if (stats.flute) parts.push("DoC " + Number(stats.depthOfCut).toFixed(1) + " mm");
    if (stats.restFrom) parts.push("rest from " + stats.restFrom);
    parts.push("B " + stats.b.min.toFixed(0) + "…" + stats.b.max.toFixed(0) + "°  C " + stats.c.min.toFixed(0) + "…" + stats.c.max.toFixed(0) + "°");
    if (stats.adjusted || stats.dropped) {
      parts.push("collisions avoided: " + (stats.gougesAvoided || 0) +
        (stats.dropped ? " (" + stats.dropped + " dropped)" : ""));
    }
    if (stats.collisions && stats.collisions.holder) parts.push("holder clears: " + stats.collisions.holder);
    if (stats.collisions && stats.collisions.fixture) parts.push("fixture clears: " + stats.collisions.fixture);
    let travel = "";
    const outside = path.points.filter(function (point) {
      return point.x < params.xMin || point.x > params.xMax ||
        point.y < params.yMin || point.y > params.yMax ||
        point.z < params.zMin || point.z > params.zMax ||
        point.b < params.bMin || point.b > params.bMax;
    }).length;
    if (outside) travel = " · " + outside + " points outside machine travels";
    const bar = document.getElementById("stats");
    bar.textContent = parts.join(" · ") + travel;
    bar.title = parts.join(" · ") + travel;
    document.getElementById("sim").max = String(Math.max(1, path.points.length - 1));
    // Start at the beginning: carving the whole path at once freezes the page
    // on six-figure toolpaths, while playback carves it incrementally.
    document.getElementById("sim").value = "0";
  }

  function showOperation(id) {
    const op = operations.filter(function (item) { return item.id === id; })[0] || null;
    selectedOperationId = op ? op.id : null;
    refreshOperationList();
    if (!op) {
      toolpath = null;
      gcode = "";
      document.getElementById("gcodeTitle").textContent = "";
      document.getElementById("gcode").textContent = "Add a roughing or finishing operation, then generate it. The program stays here until you export.";
      updatePaths();
      draw();
      return;
    }
    document.getElementById("operationName").value = op.name;
    writeFields(op.setup || {}, operationFields);
    syncRestField(op.restFrom || "");
    if (op.toolId) document.getElementById("toolPick").value = op.toolId;
    if (op.toolName) document.getElementById("toolName").value = op.toolName;
    syncToolFields();
    toolpath = op.toolpath || null;
    gcode = op.gcode || "";
    document.getElementById("gcodeTitle").textContent = op.name + (gcode ? "" : " — not generated yet");
    setGcodeView(gcode || "Generate this operation to see its G-code. Nothing is downloaded until you export.");
    if (toolpath) presentToolpath(toolpath, readParams());
    else document.getElementById("stats").textContent = op.name + (gcode ? " has G-code saved with the project. Generate it again to simulate." : " is ready. Generate it to build the toolpath.");
    resetStockView();
    updatePaths();
    updateToolMesh();
    draw();
  }

  function commitOperation(id) {
    const op = operations.filter(function (item) { return item.id === id; })[0];
    if (!op) return;
    const setup = readOperationSetup();
    const name = document.getElementById("operationName").value.trim() || op.name;
    const restFrom = document.getElementById("restFrom").value || "";
    const changed = name !== op.name || restFrom !== (op.restFrom || "") || JSON.stringify(setup) !== JSON.stringify(op.setup);
    op.name = name;
    op.mode = setup.mode;
    op.restFrom = restFrom;
    op.setup = setup;
    op.toolId = document.getElementById("toolPick").value;
    op.toolName = document.getElementById("toolName").value;
    if (changed) {
      op.toolpath = null;
      op.gcode = "";
      if (id === selectedOperationId) {
        toolpath = null;
        gcode = "";
      }
    }
  }

  function addOperation() {
    commitOperation(selectedOperationId);
    const setup = readOperationSetup();
    const current = selectedOperation();
    const typed = document.getElementById("operationName").value.trim();
    const name = !typed || (current && typed === current.name) ? strategyName(setup.mode) : typed;
    const op = {
      id: "op-" + Date.now(),
      name: name,
      mode: setup.mode,
      toolId: document.getElementById("toolPick").value,
      toolName: document.getElementById("toolName").value,
      restFrom: document.getElementById("restFrom").value || "",
      setup: setup,
      visible: true,
      gcode: "",
      toolpath: null
    };
    operations.push(op);
    showOperation(op.id);
    return op;
  }

  document.getElementById("generate").addEventListener("click", function () {
    const button = this;
    if (!mesh) {
      toast("Load an STL model first.", "error");
      return;
    }
    let op = selectedOperation();
    if (!op) op = addOperation();
    const name = document.getElementById("operationName").value.trim() || strategyName(document.getElementById("mode").value);
    op.name = name;
    op.setup = readOperationSetup();
    op.mode = op.setup.mode;
    op.toolId = document.getElementById("toolPick").value;
    op.toolName = document.getElementById("toolName").value;
    op.restFrom = document.getElementById("restFrom").value || "";
    let params;
    try {
      params = attachRest(op, readParams());
    } catch (error) {
      fail(error);
      return;
    }
    button.disabled = true;
    setStatus("Generating " + op.name + "…", true);
    generateToolpath(params).then(function (result) {
      toolpath = result;
      op.toolpath = toolpath;
      gcode = FiveAxisCam.toGcode(toolpath);
      op.gcode = gcode;
      viewSetup = {
        origin: toolpath.origin,
        stock: toolpath.stock,
        model: toolpath.modelBounds,
        fixture: toolpath.fixture
      };
      document.getElementById("gcodeTitle").textContent = op.name;
      setGcodeView(gcode);
      presentToolpath(toolpath, params);
      resetStockView();
      updatePaths();
      updateToolMesh();
      updateGround();
      updateFixture();
      draw();
      refreshOperationList();
      setStatus("Ready");
      toast(op.name + ": " + toolpath.stats.points + " cut points");
      button.disabled = false;
    }).catch(function (error) {
      button.disabled = false;
      fail(error);
    });
  });

  document.getElementById("operationAdd").addEventListener("click", function (event) {
    event.stopPropagation();
    openOperationModal();
  });
  document.getElementById("modalMode").addEventListener("change", syncModalFields);
  document.getElementById("modalCancel").addEventListener("click", closeOperationModal);
  document.getElementById("opModal").addEventListener("pointerdown", function (event) {
    if (event.target === document.getElementById("opModal")) closeOperationModal();
  });
  document.querySelector("#opModal .modal-card").addEventListener("pointerdown", function (event) {
    event.stopPropagation();
  });
  window.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !document.getElementById("opModal").hidden) closeOperationModal();
  });
  document.getElementById("modalOk").addEventListener("click", function () {
    commitOperation(selectedOperationId);
    applyModalToForm();
    const setup = readOperationSetup();
    const typed = document.getElementById("operationName").value.trim();
    const op = {
      id: "op-" + Date.now(),
      name: typed || strategyName(setup.mode),
      mode: setup.mode,
      toolId: document.getElementById("toolPick").value,
      toolName: document.getElementById("toolName").value,
      restFrom: finishingMode(setup.mode) ? (document.getElementById("modalRest").value || "") : "",
      setup: setup,
      visible: true,
      gcode: "",
      toolpath: null
    };
    operations.push(op);
    closeOperationModal();
    showOperation(op.id);
    showTab("program");
  });
  document.getElementById("operationRemove").addEventListener("click", function () {
    const op = selectedOperation();
    if (!op) return;
    if (op.gcode && !window.confirm("Remove " + op.name + "?")) return;
    const index = operations.indexOf(op);
    operations = operations.filter(function (item) { return item.id !== op.id; });
    operations.forEach(function (item) {
      if (item.restFrom !== op.id) return;
      item.restFrom = "";
      item.toolpath = null;
      item.gcode = "";
    });
    const next = operations[Math.max(0, index - 1)] || operations[0];
    showOperation(next ? next.id : null);
  });
  document.getElementById("operationUp").addEventListener("click", function () {
    const op = selectedOperation();
    const index = operations.indexOf(op);
    if (index <= 0) return;
    commitOperation(op.id);
    operations.splice(index - 1, 2, operations[index], operations[index - 1]);
    refreshOperationList();
    updatePaths();
  });
  document.getElementById("operationDown").addEventListener("click", function () {
    const op = selectedOperation();
    const index = operations.indexOf(op);
    if (index < 0 || index >= operations.length - 1) return;
    commitOperation(op.id);
    operations.splice(index, 2, operations[index + 1], operations[index]);
    refreshOperationList();
    updatePaths();
  });
  document.getElementById("operationPick").addEventListener("change", function () {
    const next = this.value;
    if (!next || next === selectedOperationId) return;
    commitOperation(selectedOperationId);
    showOperation(next);
  });

  // ---------- tool + machine libraries ----------

  document.getElementById("toolPick").addEventListener("change", function () { applyTool(selectedTool()); });
  document.getElementById("newTool").addEventListener("click", function () {
    const numbers = tools.map(function (tool) { return Number(tool.number) || 0; });
    const nextNumber = numbers.reduce(function (max, number) { return Math.max(max, number); }, 0) + 1;
    toolDraft = true;
    document.getElementById("toolName").value = "Tapered ball nose";
    document.getElementById("toolType").value = "taperball";
    document.getElementById("toolDiameter").value = 6;
    document.getElementById("cornerRadius").value = 3;
    document.getElementById("taperAngle").value = 5;
    document.getElementById("tipDiameter").value = 6;
    document.getElementById("flute").value = 20;
    document.getElementById("stickout").value = 30;
    document.getElementById("toolNumber").value = nextNumber;
    document.getElementById("holderDiameter").value = 10;
    syncToolFields();
    updateToolMesh();
  });
  document.getElementById("machinePick").addEventListener("change", function () { applyMachine(selectedMachine()); });
  document.getElementById("saveTool").addEventListener("click", function () {
    const current = readParams();
    const name = document.getElementById("toolName").value || "Tool";
    const existing = selectedTool();
    const id = !toolDraft && existing && existing.name === name ? existing.id : "tool-" + Date.now();
    toolDraft = false;
    const tool = {
      id: id,
      name: name,
      type: current.toolType,
      diameter: current.toolDiameter,
      flute: current.flute,
      stickout: current.stickout,
      number: current.toolNumber,
      cornerRadius: current.cornerRadius,
      taperAngle: current.taperAngle,
      tipDiameter: current.tipDiameter,
      holderDiameter: current.holderDiameter
    };
    tools = tools.filter(function (item) { return item.id !== id; });
    tools.push(tool);
    localStorage.setItem(toolKey, JSON.stringify(tools));
    fillSelect(document.getElementById("toolPick"), tools, "No tools");
    document.getElementById("toolPick").value = id;
    toast("Saved " + name);
  });
  document.getElementById("deleteTool").addEventListener("click", function () {
    const id = document.getElementById("toolPick").value;
    tools = tools.filter(function (item) { return item.id !== id; });
    localStorage.setItem(toolKey, JSON.stringify(tools));
    refreshLibraries();
  });
  document.getElementById("saveMachine").addEventListener("click", function () {
    const current = readParams();
    const name = document.getElementById("machineName").value || "Machine";
    const existing = selectedMachine();
    const id = existing && existing.name === name ? existing.id : "machine-" + Date.now();
    const machine = {
      id: id,
      name: name,
      bMin: current.bMin, bMax: current.bMax, cMin: current.cMin, cMax: current.cMax,
      xMin: current.xMin, xMax: current.xMax, yMin: current.yMin, yMax: current.yMax,
      zMin: current.zMin, zMax: current.zMax
    };
    machines = machines.filter(function (item) { return item.id !== id; });
    machines.push(machine);
    localStorage.setItem(machineKey, JSON.stringify(machines));
    fillSelect(document.getElementById("machinePick"), machines, "No machines");
    document.getElementById("machinePick").value = id;
    toast("Saved " + name);
  });
  document.getElementById("deleteMachine").addEventListener("click", function () {
    const id = document.getElementById("machinePick").value;
    machines = machines.filter(function (item) { return item.id !== id; });
    localStorage.setItem(machineKey, JSON.stringify(machines));
    refreshLibraries();
  });

  // ---------- simulation ----------

  const simSlider = document.getElementById("sim");
  simSlider.addEventListener("input", function () {
    draw();
  });
  document.getElementById("simMotion").addEventListener("change", draw);

  document.getElementById("play").addEventListener("click", function () {
    playing = !playing;
    document.getElementById("play").textContent = playing ? "Pause" : "Play";
    if (!playing) return;
    if (Number(simSlider.value) >= Number(simSlider.max)) simSlider.value = "0";
    function loop() {
      if (!playing || !toolpath) return;
      if (!simTick) {
        simTick = true;
        let value = Number(simSlider.value) + num("simSpeed") / 60;
        if (value >= Number(simSlider.max)) value = 0;
        simSlider.value = String(value);
        draw();
        simTick = false;
      }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
  });

  document.getElementById("frame").addEventListener("click", function () { viewer.frame(null); });

  window.addEventListener("keydown", function (event) {
    const tag = event.target && event.target.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (event.key === "f" || event.key === "F") viewer.frame(null);
    if (event.key === " ") {
      event.preventDefault();
      document.getElementById("play").click();
    }
  });

  canvas.addEventListener("pointerdown", function (event) {
    if (event.button !== 0 || event.shiftKey) return;
    const rect = canvas.getBoundingClientRect();
    const face = viewer.gizmoFaceAt(event.clientX - rect.left, event.clientY - rect.top);
    if (face) viewer.setStandardView(face);
  });

  // ---------- projects (IndexedDB + file) ----------

  function projectDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error("This browser cannot keep a project list."));
        return;
      }
      const request = indexedDB.open("five-axis-cam", 1);
      request.onupgradeneeded = function () {
        const db = request.result;
        if (!db.objectStoreNames.contains("projects")) {
          db.createObjectStore("projects", { keyPath: "id" });
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () {
        reject(request.error || new Error("Could not open the project list."));
      };
    });
  }

  function projectRequest(mode, useStore) {
    return projectDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction("projects", mode);
        const request = useStore(tx.objectStore("projects"));
        let value;
        request.onsuccess = function () { value = request.result; };
        tx.oncomplete = function () {
          db.close();
          resolve(value);
        };
        tx.onerror = function () {
          db.close();
          reject(tx.error || new Error("The project list failed."));
        };
      });
    });
  }

  function listProjects() {
    return projectRequest("readonly", function (store) { return store.getAll(); }).then(function (rows) {
      return (rows || []).slice().sort(function (a, b) {
        return String(b.savedAt || "").localeCompare(String(a.savedAt || ""));
      });
    });
  }

  function storeProject(project) {
    return projectRequest("readwrite", function (store) { return store.put(project); }).then(function () {
      return project;
    });
  }

  function loadStoredProject(id) {
    return projectRequest("readonly", function (store) { return store.get(id); });
  }

  function refreshProjectList() {
    const select = document.getElementById("projectPick");
    return listProjects().then(function (rows) {
      select.innerHTML = "";
      if (!rows.length) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "No saved projects";
        select.appendChild(option);
        return rows;
      }
      rows.forEach(function (project) {
        const option = document.createElement("option");
        option.value = project.id;
        option.textContent = project.name;
        select.appendChild(option);
      });
      if (currentProjectId) select.value = currentProjectId;
      return rows;
    });
  }

  function triangleArrays(targetMesh) {
    if (!targetMesh) return [];
    return targetMesh.triangles.map(function (tri) {
      return [tri.a.slice(), tri.b.slice(), tri.c.slice()];
    });
  }

  function showProject(project) {
    writeSetup(project.setup || {});
    document.getElementById("projectName").value = project.name;
    if (project.toolName) document.getElementById("toolName").value = project.toolName;
    if (project.machineName) document.getElementById("machineName").value = project.machineName;
    if (project.toolId) document.getElementById("toolPick").value = project.toolId;
    if (project.machineId) document.getElementById("machinePick").value = project.machineId;
    const orientation = project.orientation || {};
    document.getElementById("upAxis").value = orientation.up || "z";
    document.getElementById("turn").value = String(orientation.turn || 0);
    document.getElementById("scale").value = String(orientation.scale || 1);
    currentProjectId = project.id;
    try { localStorage.setItem(lastProjectKey, project.id); } catch (error) { /* the list still opens it */ }
    operations = (project.operations || []).map(function (op) {
      return {
        id: op.id,
        name: op.name,
        mode: op.mode,
        toolId: op.toolId,
        toolName: op.toolName,
        restFrom: op.restFrom || "",
        setup: op.setup || {},
        visible: op.visible !== false,
        gcode: op.gcode || "",
        toolpath: op.toolpath ? FiveAxisCam.deserializeToolpath(op.toolpath) : null
      };
    });
    selectedOperationId = operations.length ? operations[0].id : null;
    toolpath = null;
    gcode = "";
    if (project.triangles && project.triangles.length) {
      sourceMesh = CamSTL.buildMesh(project.triangles.map(function (tri) {
        return CamSTL.triangle(tri[0], tri[1], tri[2]);
      }));
      modelName = project.modelName || project.name;
      applyModelTransform({ keepStock: true, opened: true });
    } else {
      sourceMesh = null;
      mesh = null;
      modelName = "";
      viewSetup = null;
      document.getElementById("modelName").textContent = "No model loaded.";
      document.getElementById("dropHint").hidden = false;
      viewer.setModel(null);
      viewer.setGround(null);
      viewer.setFixture(null);
      updatePaths();
    }
    syncToolFields();
    syncStockFields();
    if (operations.length) showOperation(operations[0].id);
    else {
      document.getElementById("gcodeTitle").textContent = "";
      document.getElementById("gcode").textContent = "Project opened. Add an operation, then generate it.";
    }
    document.getElementById("projectPick").value = project.id;
    toast("Opened " + project.name);
  }

  function downloadText(text, filename) {
    const blob = new Blob([text], { type: "text/plain" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  function downloadProject(project) {
    const blob = new Blob([JSON.stringify(project)], { type: "application/json" });
    const link = document.createElement("a");
    const safe = project.name.replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "") || "project";
    link.href = URL.createObjectURL(blob);
    link.download = safe + ".cam.json";
    link.click();
    URL.revokeObjectURL(link.href);
  }

  function blankProject() {
    currentProjectId = null;
    try { localStorage.removeItem(lastProjectKey); } catch (error) { /* still clear the screen */ }
    sourceMesh = null;
    mesh = null;
    modelName = "";
    toolpath = null;
    gcode = "";
    operations = [];
    selectedOperationId = null;
    viewSetup = null;
    showStock = true;
    showModel = true;
    viewer.setShowStock(true);
    viewer.setShowModel(true);
    Object.keys(formDefaults).forEach(function (id) {
      if (id === "projectPick") return;
      const el = document.getElementById(id);
      if (!el) return;
      if (el.type === "checkbox") el.checked = formDefaults[id] === true;
      else el.value = formDefaults[id];
    });
    document.getElementById("modelName").textContent = "No model loaded.";
    document.getElementById("gcodeTitle").textContent = "";
    document.getElementById("gcode").textContent = "Add a roughing or finishing operation, then generate it.";
    document.getElementById("stats").textContent = "Drop an STL anywhere on the viewport, or use the Model tab.";
    document.getElementById("dropHint").hidden = false;
    resetStockView();
    viewer.setModel(null);
    viewer.setGround(null);
    viewer.setFixture(null);
    viewer.setSimPose(null, "table", [0, 0, 0]);
    refreshOperationList();
    updatePaths();
    syncToolFields();
    syncStockFields();
    syncRestField();
    showTab("model");
  }

  document.getElementById("projectNew").addEventListener("click", function () {
    if ((sourceMesh || operations.length) && !window.confirm("Start a new project? This screen will be cleared. A project you already saved stays in the list.")) return;
    blankProject();
  });

  document.getElementById("projectSave").addEventListener("click", function () {
    let project;
    try {
      commitOperation(selectedOperationId);
      project = FiveAxisCam.makeProject({
        id: currentProjectId || undefined,
        name: document.getElementById("projectName").value,
        modelName: modelName,
        triangles: triangleArrays(sourceMesh),
        orientation: {
          up: document.getElementById("upAxis").value,
          turn: num("turn"),
          scale: num("scale")
        },
        setup: readParams(),
        toolId: document.getElementById("toolPick").value,
        toolName: document.getElementById("toolName").value,
        machineId: document.getElementById("machinePick").value,
        machineName: document.getElementById("machineName").value,
        operations: operations.map(function (op) {
          return {
            id: op.id,
            name: op.name,
            mode: op.mode,
            toolId: op.toolId,
            toolName: op.toolName,
            restFrom: op.restFrom || "",
            setup: op.setup,
            gcode: op.gcode || "",
            toolpath: op.toolpath ? FiveAxisCam.serializeToolpath(op.toolpath) : null
          };
        })
      });
    } catch (error) {
      fail(error);
      return;
    }
    currentProjectId = project.id;
    downloadProject(project);
    storeProject(project).then(function () {
      try { localStorage.setItem(lastProjectKey, project.id); } catch (error) { /* the file was still downloaded */ }
      return refreshProjectList();
    }).then(function () {
      document.getElementById("projectPick").value = project.id;
      toast("Saved " + project.name);
    }).catch(function (error) {
      toast("Downloaded " + project.name + ", but the browser list could not store it. " + (error && error.message ? error.message : ""), "error");
    });
  });

  document.getElementById("projectOpen").addEventListener("click", function () {
    const id = document.getElementById("projectPick").value;
    if (!id) {
      toast("Save a project first, or open a project file.", "error");
      return;
    }
    if ((sourceMesh || gcode) && id !== currentProjectId && !window.confirm("Open this saved project? The job on screen will be replaced.")) return;
    loadStoredProject(id).then(function (project) {
      if (!project) throw new Error("That project is no longer in the list.");
      showProject(project);
    }).catch(function (error) {
      fail(error);
    });
  });

  document.getElementById("projectFile").addEventListener("change", function (event) {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    if ((sourceMesh || gcode) && !window.confirm("Open this project file? The job on screen will be replaced.")) return;
    const reader = new FileReader();
    reader.onload = function () {
      let project;
      try {
        project = FiveAxisCam.readProject(String(reader.result));
      } catch (error) {
        fail(error);
        return;
      }
      showProject(project);
      storeProject(project).then(refreshProjectList).then(function () {
        document.getElementById("projectPick").value = project.id;
      }).catch(function () { /* the file still opened */ });
    };
    reader.readAsText(file);
  });

  refreshProjectList().then(function () {
    let last = "";
    try { last = localStorage.getItem(lastProjectKey) || ""; } catch (error) { last = ""; }
    if (!last) return null;
    return loadStoredProject(last);
  }).then(function (project) {
    if (!project) return;
    showProject(project);
  }).catch(function (error) {
    toast("Saved projects could not be read. " + (error && error.message ? error.message : ""), "error");
  });

  // ---------- export ----------

  function ncName(label) {
    return (String(label || "toolpath").replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "") || "toolpath") + ".nc";
  }

  document.getElementById("exportOne").addEventListener("click", function () {
    const op = selectedOperation();
    if (!op || !op.gcode) {
      toast("Generate this operation before exporting it.", "error");
      return;
    }
    downloadText(op.gcode, ncName(op.name));
  });

  document.getElementById("exportAll").addEventListener("click", function () {
    commitOperation(selectedOperationId);
    if (!operations.length) {
      toast("Add an operation before exporting.", "error");
      return;
    }
    const missing = operations.filter(function (op) { return !op.gcode; });
    if (missing.length) {
      toast("Generate every operation first. Still needed: " + missing.map(function (op) { return op.name; }).join(", ") + ".", "error");
      return;
    }
    try {
      const program = FiveAxisCam.combinePrograms(operations.map(function (op) { return op.gcode; }), document.getElementById("projectName").value);
      downloadText(program, ncName(document.getElementById("projectName").value || modelName));
    } catch (error) {
      fail(error);
    }
  });

  document.getElementById("copyGcode").addEventListener("click", function () {
    const op = selectedOperation();
    const text = (op && op.gcode) || gcode || "";
    if (!text || text.indexOf("G0") < 0 && text.indexOf("G1") < 0) {
      toast("Generate an operation first.", "error");
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast("G-code copied");
      }, function () {
        toast("Select the text and copy manually.", "error");
      });
    } else {
      toast("Select the text and copy manually.", "error");
    }
  });

  // ---------- boot ----------

  refreshLibraries();
  refreshOperationList();
  syncRestField();
  updateToolMesh();
  refreshPathPanel();
  viewer.setSimPose(null, "table", [0, 0, 0]);
})();
