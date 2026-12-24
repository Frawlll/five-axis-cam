// The operations list. Every setting is drawn from the strategy's fields
// in the registry, so what the engine checks is what is on screen.

import { api } from "./api.js";
import { app } from "./app.js";
import { h, button, formFor, getPath, setPath, updateAxisVisibility, formatTime, downloadText } from "./dom.js";
import { analyzeMesh, planOperations } from "./wizard.js";
// The engine's own tool maths, served to the page as is.
import { stepoverForScallop } from "/engine/core/tool.mjs";

const STATE_TEXT = { ready: "Up to date", stale: "Out of date: a setting changed since it was made", error: "Failed", running: "Working", new: "Not generated yet" };
const clone = (value) => JSON.parse(JSON.stringify(value));
const round = (value) => Math.round(value * 100) / 100;

// Starting values for a strategy with a tool: a stepover that leaves a
// 0.01 mm scallop on ball tools, half the cutter for the rest, and layers
// proportional to a roughing cutter.
function suggestions(strategy, tool) {
  if (!tool || !(Number(tool.diameter) > 0)) return {};
  const diameter = Number(tool.diameter);
  const ball = ["ball", "bull", "taperball"].includes(tool.type);
  const finish = ball ? Math.min(2, Math.max(0.05, stepoverForScallop(tool, 0.01))) : round(diameter * 0.5);
  if (strategy === "roughing" || strategy === "sideways") return { stepdown: round(diameter * 0.35), stepover: round(diameter * 0.5), pointSpacing: 1 };
  if (strategy === "adaptive") return { stepdown: round(Math.min(diameter, Number(tool.flute) || diameter)), stepover: round(diameter * 0.15), pointSpacing: 1 };
  if (strategy === "spiralrough") return { stepdown: round(diameter * 0.35), stepover: round(diameter * 0.4), pointSpacing: 1 };
  if (strategy === "boring") return { diameter: round(diameter * 1.5), stepover: round(diameter * 0.3), pitch: round(Math.max(0.1, diameter * 0.1)) };
  if (strategy === "facing") return { stepdown: 0.5, stepover: round(diameter * 0.7) };
  if (strategy === "waterline") return { stepdown: round(Math.max(0.1, Math.min(finish * 2, 1))) };
  if (["simultaneous", "parallel", "steep", "spiral", "scallop", "indexed", "flanks"].includes(strategy)) return { stepover: finish };
  return {};
}

const range = (min, max, decimals = 1) => min.map((value, axis) => `${"XYZ"[axis]}${value.toFixed(decimals)}..${max[axis].toFixed(decimals)}`).join("  ");

const showValue = (value) => (typeof value === "number" ? Number.isInteger(value) ? String(value) : value.toFixed(3) : typeof value === "string" || typeof value === "boolean" ? String(value) : JSON.stringify(value));

export function renderOperations(panel) {
  const { state } = app;
  const { project, meta } = state;

  // A sensible first tool for a new operation: the biggest end mill for
  // stock removal, a drill for holes, and what the finishing before it used.
  const defaultToolFor = (strategy) => {
    const tools = state.tools;
    const type = (id) => tools.filter((tool) => tool.type === id).sort((a, b) => Number(b.diameter) - Number(a.diameter))[0];
    if (["roughing", "adaptive", "spiralrough", "facing", "sideways", "boring", "threading"].includes(strategy)) return type("flat") || type("bull") || tools.slice().sort((a, b) => Number(b.diameter) - Number(a.diameter))[0];
    if (strategy === "drilling") return type("drill") || tools[0];
    const earlier = [...project.operations].reverse().find((operation) => operation.toolId && !["roughing", "adaptive", "spiralrough", "facing", "sideways", "drilling", "boring", "threading"].includes(operation.strategy));
    if (earlier) return tools.find((tool) => tool.id === earlier.toolId) || null;
    const fine = tools.filter((tool) => ["ball", "taperball", "bull"].includes(tool.type)).sort((a, b) => Number(a.diameter) - Number(b.diameter))[0];
    return fine || tools[0] || null;
  };

  const add = (strategy) => {
    const definition = meta.strategies[strategy];
    const tool = defaultToolFor(strategy);
    const operation = {
      ...clone(definition.defaults),
      ...suggestions(strategy, tool),
      strategy,
      id: `op-${Date.now().toString(36)}`,
      name: definition.title,
      toolId: tool?.id ?? null,
      state: "new",
    };
    project.operations.push(operation);
    state.selected = project.operations.length - 1;
    app.changed({ invalidateFrom: project.operations.length - 1 });
  };

  // One operation, or with null everything that is out of date (from the
  // start when all of it is). An operation cannot be brought up to date on
  // its own while an earlier one is stale: it would be cut into the wrong
  // stock, so the run starts from the first stale one instead.
  const run = async (index, onward = false) => {
    if (!project.model) return app.toast("Load a model first.", true);
    if (!project.operations.length) return app.toast("There are no operations.", true);
    let request = "all";
    if (index === null) {
      const first = project.operations.findIndex((operation) => operation.state !== "ready");
      if (first < 0) {
        // Everything is current: do the lot again.
        request = 0;
        onward = true;
      } else if (first > 0) {
        request = first;
        onward = true;
      }
    } else {
      const first = project.operations.findIndex((operation) => operation.state !== "ready");
      if (first >= 0 && first < index && !onward) {
        app.toast(`"${project.operations[first].name}" is out of date, so everything from there is generated first.`);
        request = first;
        onward = true;
      }
    }
    // Flush any in-progress form edits to the server before starting the job.
    await app.saveProject();
    await app.runJob(() => api.generate(project.id, request, onward));
  };

  // Throws away what was generated; the settings stay as they are.
  const hasResult = (operation) => operation.state !== "new";
  const clearOne = async (index) => {
    const operation = project.operations[index];
    if (!operation || !hasResult(operation)) return;
    const later = project.operations.length - index - 1;
    const note = later ? ` The ${later} operation${later > 1 ? "s" : ""} after it, cut into the stock it left, go${later > 1 ? "" : "es"} out of date.` : "";
    if (!window.confirm(`Clear the toolpath of "${operation.name}"?${note}`)) return;
    await app.runJob(() => api.clear(project.id, index));
  };
  const clearAll = async () => {
    if (!project.operations.some(hasResult)) return;
    if (!window.confirm("Clear every toolpath and the posted program? The operations and their settings stay.")) return;
    await app.runJob(() => api.clear(project.id, null));
  };

  const move = (from, to) => {
    if (to < 0 || to >= project.operations.length) return;
    const [operation] = project.operations.splice(from, 1);
    project.operations.splice(to, 0, operation);
    state.selected = to;
    app.changed({ invalidateFrom: Math.min(from, to) });
    app.refreshScene();
  };

  const card = (operation, index) => {
    const open = index === state.selected;
    const definition = meta.strategies[operation.strategy];
    const tool = state.tools.find((item) => item.id === operation.toolId) || null;
    const stats = operation.stats;
    const box = h("div", { class: `op-card${open ? " selected" : ""}` });

    const select = () => {
      state.selected = open ? -1 : index;
      app.render();
      app.refreshScene();
    };
    const title = h("div", { class: "op-title" },
      h("span", { class: `state ${operation.state === "ready" ? "ready" : operation.state === "error" ? "error" : operation.state === "running" ? "running" : operation.state === "stale" ? "stale" : ""}`, title: STATE_TEXT[operation.state] || STATE_TEXT.new }),
      h("span", { class: "op-name", onClick: select, title: open ? "Collapse" : "Open" }, `${index + 1}. ${operation.name}`),
      h("span", { class: "spacer" }),
      button("↑", () => move(index, index - 1), { class: "small", title: "Move up", disabled: index === 0 }),
      button("↓", () => move(index, index + 1), { class: "small", title: "Move down", disabled: index === project.operations.length - 1 }),
      button("Duplicate", () => {
        const copy = clone(operation);
        copy.id = `op-${Date.now().toString(36)}`;
        copy.name = `${operation.name} copy`;
        delete copy.stats;
        delete copy.info;
        delete copy.warnings;
        delete copy.error;
        copy.state = "new";
        project.operations.splice(index + 1, 0, copy);
        state.selected = index + 1;
        app.changed({ invalidateFrom: index + 1 });
      }, { class: "small" }),
      button("Delete", () => {
        if (!window.confirm(`Delete "${operation.name}"?`)) return;
        project.operations.splice(index, 1);
        state.selected = -1;
        app.changed({ invalidateFrom: index });
        app.refreshScene();
      }, { class: "small danger" }),
    );
    box.appendChild(title);
    box.appendChild(h("div", { class: "op-brief" }, definition ? definition.title : operation.strategy, "  ·  ", tool ? `T${tool.number} ${tool.name}` : h("span", { class: "error" }, "No tool chosen"), stats ? `  ·  about ${formatTime(stats.time)}  ·  ${stats.cutLength.toFixed(0)} mm of cut` : ""));
    if (operation.error) box.appendChild(h("div", { class: "error" }, operation.error));
    if (!open) return box;
    if (!definition) {
      box.appendChild(h("div", { class: "error" }, `Unknown operation type "${operation.strategy}".`));
      return box;
    }

    let saveTimer = null;
    // A setting changed: this operation and the ones after it go out of
    // date. The 3D view is touched only when a toolpath that was drawn went
    // out of date; typing into one not generated yet changes nothing there.
    const edited = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => {
        await app.changed({ invalidateFrom: index, render: false });
        if (app.staleDropped) await app.refreshScene();
      }, 400);
    };
    // A change that draws the form again (a new type or tool).
    const redrawn = async () => {
      await app.changed({ invalidateFrom: index });
      if (app.staleDropped) await app.refreshScene();
    };
    // A change that alters nothing but the record: saved, nothing more.
    const renamed = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => app.changed({ render: false }), 400);
    };

    const head = h("div", { class: "row" },
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Name"), h("input", { type: "text", value: operation.name, onInput: (event) => {
        operation.name = event.target.value;
        title.querySelector(".op-name").textContent = `${index + 1}. ${operation.name || definition.title}`;
        renamed();
      } })),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Type"), h("select", { onChange: (event) => {
        const next = meta.strategies[event.target.value];
        Object.keys(operation).forEach((key) => {
          if (!["id", "name", "toolId", "state"].includes(key)) delete operation[key];
        });
        Object.assign(operation, clone(next.defaults), { strategy: event.target.value });
        redrawn();
      } }, Object.entries(meta.strategies).map(([id, item]) => h("option", { value: id, selected: id === operation.strategy }, item.title)))),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Tool"), h("select", { onChange: (event) => {
        operation.toolId = event.target.value || null;
        // A new tool brings its own stepover and stepdown unless they were set by hand.
        const picked = state.tools.find((item) => item.id === operation.toolId) || null;
        for (const [key, value] of Object.entries(suggestions(operation.strategy, picked))) {
          if (getPath(operation, key) === getPath(definition.defaults, key) || getPath(operation, key) === undefined) setPath(operation, key, value);
        }
        redrawn();
      } }, h("option", { value: "", selected: !tool }, "Choose a tool"), [...state.tools].sort((a, b) => Number(a.number) - Number(b.number)).map((item) => h("option", { value: item.id, selected: item.id === operation.toolId }, `T${item.number}  ${item.name}`)))),
      tool ? button("Fit settings to tool", () => {
        const fitted = suggestions(operation.strategy, tool);
        if (operation.stepoverMode === "percent" && fitted.stepover && Number(tool.diameter) > 0) {
          fitted.stepover = round((fitted.stepover / Number(tool.diameter)) * 100);
        }
        Object.assign(operation, fitted);
        redrawn();
      }, { class: "small", title: "Stepover and stepdown that suit this tool" }) : null,
    );
    box.appendChild(head);
    box.appendChild(h("p", { class: "hint" }, definition.help));

    const isHoleOp = ["drilling", "boring", "threading"].includes(operation.strategy);
    if (isHoleOp) {
      const picking = state.pickingHoles === operation.id;
      const parseList = (value) => Array.isArray(value)
        ? value.map((item) => ({ ...item }))
        : String(value ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
          const parts = line.split(/[\s,]+/).map(Number);
          if (parts.length < 2 || !parts.every(Number.isFinite)) return null;
          if (parts.length === 2) return { x: parts[0], y: parts[1] };
          if (parts.length === 3) return { x: parts[0], y: parts[1], depth: parts[2] };
          return { x: parts[0], y: parts[1], top: parts[2], bottom: parts[3] };
        }).filter(Boolean);
      const holes = parseList(operation.holes);
      const togglePick = () => {
        const next = state.pickingHoles === operation.id ? null : operation.id;
        state.pickingHoles = next;
        app.viewer.setPickMode(Boolean(next), (hole) => {
          if (!hole) return app.toast("Click the inside wall of a round hole on the model.", true);
          const list = parseList(operation.holes);
          const existing = list.findIndex((item) => Math.hypot(Number(item.x) - hole.x, Number(item.y) - hole.y) < 0.5);
          if (existing >= 0) {
            list.splice(existing, 1);
            app.toast(`Removed hole at X${hole.x.toFixed(2)} Y${hole.y.toFixed(2)} (${list.length} selected)`);
          } else {
            const wasEmpty = list.length === 0;
            list.push({ x: Number(hole.x.toFixed(3)), y: Number(hole.y.toFixed(3)), top: Number(hole.top.toFixed(3)), bottom: Number(hole.bottom.toFixed(3)) });
            if (wasEmpty && operation.strategy === "boring") {
              operation.diameter = round(hole.diameter);
              operation.depth = round(hole.depth);
            } else if (wasEmpty && operation.strategy === "drilling" && hole.depth > 0) {
              operation.depth = round(hole.depth);
            }
            app.toast(`Added Ø${hole.diameter.toFixed(2)} mm hole at X${hole.x.toFixed(2)} Y${hole.y.toFixed(2)} (${list.length} selected)`);
          }
          operation.holes = list;
          app.updateHoleHighlights();
          redrawn();
        });
        if (next) app.toast("Click inside holes on the 3D model to select or deselect them.");
        app.render();
      };
      const holeRow = h("div", { class: "row" },
        button(picking ? "Done picking holes" : "Pick holes on model", togglePick, { class: `${picking ? "primary " : ""}small`, title: "Click inside round holes on the 3D model to add or remove them" }),
        holes.length ? button("Clear holes", () => {
          operation.holes = [];
          app.updateHoleHighlights();
          redrawn();
        }, { class: "small" }) : null,
      );
      box.appendChild(holeRow);
      if (holes.length) {
        const listEl = h("div", { class: "hole-list" },
          h("div", { class: "hint" }, `${holes.length} hole${holes.length === 1 ? "" : "s"} selected:`),
          ...holes.map((item, at) => {
            const zText = Number.isFinite(Number(item.top)) && Number.isFinite(Number(item.bottom))
              ? `Z ${Number(item.top).toFixed(1)} to ${Number(item.bottom).toFixed(1)}`
              : Number.isFinite(Number(item.depth)) ? `depth ${Number(item.depth).toFixed(1)}` : "";
            return h("div", { class: "row", style: { alignItems: "center", gap: "6px", marginTop: "2px" } },
              h("span", { class: "hint", style: { flex: "1", margin: 0 } }, `${at + 1}. X ${Number(item.x).toFixed(2)}  Y ${Number(item.y).toFixed(2)}${zText ? `  ·  ${zText}` : ""}`),
              button("×", () => {
                const next = parseList(operation.holes);
                next.splice(at, 1);
                operation.holes = next;
                app.updateHoleHighlights();
                redrawn();
              }, { class: "small", title: "Remove hole" }),
            );
          }),
        );
        box.appendChild(listEl);
      } else {
        box.appendChild(h("p", { class: "hint" }, "No holes selected yet. Click \"Pick holes on model\", then click inside each hole on the 3D part."));
      }
    } else if (state.pickingHoles) {
      state.pickingHoles = null;
      app.viewer.setPickMode(false);
    }

    const visibleFields = isHoleOp ? definition.fields.filter((f) => f.key !== "holes") : definition.fields;
    const form = formFor(visibleFields, operation, (key, value) => {
      const prevMode = key === "stepoverMode" ? operation.stepoverMode : null;
      setPath(operation, key, value);
      if (key === "stepoverMode" && prevMode !== value) {
        if (tool && Number(tool.diameter) > 0 && Number(operation.stepover) > 0) {
          operation.stepover = value === "percent"
            ? round((Number(operation.stepover) / Number(tool.diameter)) * 100)
            : round((Number(operation.stepover) / 100) * Number(tool.diameter));
        }
        redrawn();
        return;
      }
      if (key === "axis.mode") updateAxisVisibility(form, value);
      if (key === "holes" || key === "diameter" || key === "depth") app.updateHoleHighlights();
      edited();
    });
    box.appendChild(form);

    if (stats) {
      // A vertical tool stands at the singular position by design; it is only
      // worth reporting where the tool is meant to be steered.
      const singular = operation.axis && operation.axis.mode !== "vertical" ? stats.singular : 0;
      const rows = [
        ["Cycle time", formatTime(stats.time)],
        ["Cut", `${stats.cutLength.toFixed(0)} mm`],
        ["Rapid", `${stats.rapidLength.toFixed(0)} mm`],
        ["Points", stats.points.toLocaleString()],
        ...Object.entries(stats.angles || {}).map(([letter, limits]) => [letter, `${limits.min.toFixed(1)}° to ${limits.max.toFixed(1)}°`]),
        ["Tip in work", range(stats.work.min, stats.work.max)],
        ["In machine", stats.machine ? range(stats.machine.min, stats.machine.max) : "-"],
        ...Object.entries(operation.info || {}).map(([key, value]) => [key, showValue(value)]),
      ];
      if (stats.lifted || stats.dropped) rows.push(["Lifted / dropped", `${stats.lifted} / ${stats.dropped} points`]);
      if (singular) rows.push(["On the singular", `${singular} points`]);
      if (stats.unreachable) rows.push(["Beyond the rotary limits", `${stats.unreachable} points`]);
      const table = h("div", { class: "stats" });
      for (const [key, value] of rows) table.append(h("span", {}, key), h("b", {}, value));
      box.appendChild(table);
      const notes = [
        stats.dropped ? `${stats.dropped} points could not be reached and were lifted or linked over.` : "",
        stats.unreachable ? `${stats.unreachable} points need more rotary travel than the machine has.` : "",
        singular ? `${singular} points sit where the tool points straight down and C has no direction.` : "",
        ...(Array.isArray(operation.warnings) ? operation.warnings : []),
      ].filter(Boolean);
      if (notes.length) box.appendChild(h("div", { class: "warn" }, notes.join(" ")));
    }

    box.appendChild(h("div", { class: "row" },
      button(operation.state === "ready" ? "Recalculate" : "Generate", () => run(index), { class: "primary" }),
      button("Generate from here down", () => run(index, true), { class: "small" }),
      button("Clear toolpath", () => clearOne(index), { class: "small", disabled: !hasResult(operation) || operation.state === "running" }),
      button("Download G-code", async () => {
        if (operation.state !== "ready") return app.toast("Generate it first.", true);
        try {
          downloadText(`${project.name} ${index + 1} ${operation.name}.nc`.replace(/[^\w .-]/g, ""), await api.gcode(project.id, index));
        } catch (error) {
          app.toast(error.message, true);
        }
      }, { class: "small", disabled: operation.state !== "ready" }),
    ));
    return box;
  };

  panel.appendChild(h("h2", {}, "Operations"));
  panel.appendChild(h("p", { class: "hint" }, "Operations run from the top. Each one starts from the stock the ones above it leave, so a change marks everything after it out of date."));
  const addPick = h("select", { "aria-label": "Type of operation to add" }, [...new Set(Object.values(meta.strategies).map((definition) => definition.group))].map((group) => h("optgroup", { label: group }, Object.entries(meta.strategies).filter(([, definition]) => definition.group === group).map(([id, definition]) => h("option", { value: id }, definition.title)))));
  const pending = project.operations.filter((operation) => operation.state !== "ready").length;
  panel.appendChild(h("div", { class: "row" },
    addPick,
    button("Add operation", () => add(addPick.value), { class: "small" }),
    button(state.wizardOpen ? "Close wizard" : "Auto-plan (Wizard)", () => {
      state.wizardOpen = !state.wizardOpen;
      app.render();
    }, { class: `${state.wizardOpen ? "primary " : ""}small`, disabled: !project.model, title: "Analyze the model and stock and automatically create a full set of operations" }),
    button(pending ? `Generate all (${pending} to do)` : "Recalculate all", () => run(null), { class: "primary", disabled: !project.model || !project.operations.length }),
    button("Clear all", () => clearAll(), { class: "small", disabled: !project.operations.some(hasResult) }),
  ));

  if (state.wizardOpen && project.model) {
    const machine = state.machines.find((m) => m.id === project.machineId) || null;
    const modelKey = `${project.id}:${project.model.triangles}:${project.model.name}`;
    const positions = app.viewer?.modelObject?.geometry?.attributes?.position?.array || null;
    // The analysis scans the whole mesh and takes a moment on detailed
    // parts, so it never runs during the render: the wizard opens at once
    // with "Analyzing…", the scan runs just after, then the page redraws.
    if (!positions || state.wizardKey !== modelKey || !state.wizardAnalysis) {
      panel.appendChild(h("div", { class: "op-card open" },
        h("div", { class: "op-title" }, h("span", { class: "op-name" }, "Auto CAM Wizard")),
        h("p", { class: "hint" }, positions ? "Analyzing the model (holes, slopes and stock)…" : "Loading the model geometry…"),
      ));
      if (!state.wizardTimer) {
        const projectId = project.id;
        state.wizardTimer = setTimeout(() => {
          state.wizardTimer = null;
          const live = app.viewer?.modelObject?.geometry?.attributes?.position?.array || null;
          if (live && state.project?.id === projectId) {
            try {
              state.wizardAnalysis = analyzeMesh(live, app.viewer.originShift || [0, 0, 0]);
            } catch {
              state.wizardAnalysis = { flatArea: 0, wallArea: 0, curvedArea: 0, undercutArea: 0, totalArea: 0, isCurved: false, hasUndercuts: false, holes: [], holeGroups: [] };
            }
            state.wizardKey = modelKey;
          }
          if (state.wizardOpen) app.render();
        }, positions ? 30 : 250);
      }
    } else {
    const analysis = state.wizardAnalysis;
    const prefs = (state.wizardPrefs = state.wizardPrefs || {
      roughing: "adaptive",
      finishing: "auto",
      includeFacing: true,
      includeHoles: true,
      replace: true,
      generateNow: true,
    });
    const isFiveAxis = app.chainOf(machine).length >= 2;
    const holeSummary = analysis.holeGroups.length
      ? `${analysis.holes.length} hole${analysis.holes.length === 1 ? "" : "s"} (${analysis.holeGroups.map((g) => `${g.holes.length}× Ø${g.diameter.toFixed(1)} mm`).join(", ")})`
      : "no round holes detected";
    const shapeSummary = analysis.hasUndercuts ? "3D with undercuts" : analysis.isCurved ? "3D curved / sloped" : "mostly flat / prismatic";
    const topMargin = state.setup?.stock && state.setup?.model ? state.setup.stock.max[2] - state.setup.model.max[2] : (Number(project?.setup?.margin?.top) || 0);

    const selectBox = (label, key, choices) => h("label", { class: "field" },
      h("span", { class: "field-label" }, label),
      h("select", { onChange: (e) => { prefs[key] = e.target.value; } },
        choices.map(([val, text]) => h("option", { value: val, selected: prefs[key] === val }, text)),
      ),
    );
    const checkBox = (label, key) => h("label", { class: "check" },
      h("input", { type: "checkbox", checked: prefs[key] === true, onChange: (e) => { prefs[key] = e.target.checked; } }),
      h("span", {}, label),
    );

    const applyWizard = async () => {
      const planned = planOperations({ project, machine, tools: state.tools, meta, analysis, options: { ...prefs, topMargin }, suggestions });
      if (!planned.length) return app.toast("No operations were selected in the wizard.", true);
      if (prefs.replace) {
        project.operations = planned;
        state.selected = 0;
        await app.changed({ invalidateFrom: 0 });
      } else {
        const startAt = project.operations.length;
        project.operations.push(...planned);
        state.selected = startAt;
        await app.changed({ invalidateFrom: startAt });
      }
      state.wizardOpen = false;
      app.updateHoleHighlights();
      app.render();
      app.toast(`Created ${planned.length} operation${planned.length === 1 ? "" : "s"}. You can tweak any of them below.`);
      if (prefs.generateNow) await run(null);
    };

    const wiz = h("div", { class: "op-card open" },
      h("div", { class: "op-title" }, h("span", { class: "op-name" }, "Auto CAM Wizard")),
      h("p", { class: "hint" }, `Detected: ${shapeSummary} · ${isFiveAxis ? "5-axis" : "3-axis"} machine · top stock margin ${topMargin.toFixed(1)} mm · ${holeSummary}.`),
      h("div", { class: "row" },
        selectBox("Roughing", "roughing", [["adaptive", "Adaptive roughing"], ["roughing", "Roughing (rows)"], ["spiralrough", "Spiral roughing"], ["none", "None"]]),
        selectBox("Finishing", "finishing", [["auto", "Auto (best for part)"], ["scallop", "Constant scallop"], ["parallel", "Parallel finish"], ["waterline", "Waterline finish"], ["simultaneous", "Simultaneous 5-axis"], ["none", "None"]]),
      ),
      h("div", { class: "row" },
        checkBox("Face top if stock margin > 0", "includeFacing"),
        checkBox(`Auto-add detected holes (${analysis.holes.length})`, "includeHoles"),
      ),
      h("div", { class: "row" },
        checkBox("Replace existing operations", "replace"),
        checkBox("Generate toolpaths immediately", "generateNow"),
      ),
      h("div", { class: "row" },
        button("Create & Generate", applyWizard, { class: "primary" }),
        button("Cancel", () => { state.wizardOpen = false; app.render(); }, { class: "small" }),
      ),
    );
    panel.appendChild(wiz);
    }
  }
  if (!project.model) panel.appendChild(h("div", { class: "warn" }, "Load a model on the Model tab before generating."));
  if (!project.operations.length) panel.appendChild(h("p", { class: "hint" }, "No operations yet. A part usually starts with roughing or facing and ends with a finishing operation."));
  project.operations.forEach((operation, index) => panel.appendChild(card(operation, index)));
}
