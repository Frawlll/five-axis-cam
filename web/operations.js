// The operations list. Every setting is drawn from the strategy's fields
// in the registry, so what the engine checks is what is on screen.

import { api } from "./api.js";
import { app } from "./app.js";
import { h, button, formFor, getPath, setPath, updateAxisVisibility, formatTime, downloadText } from "./dom.js";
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
  if (strategy === "facing") return { stepdown: 0.5, stepover: round(diameter * 0.7) };
  if (strategy === "waterline") return { stepdown: round(Math.max(0.1, Math.min(finish * 2, 1))) };
  if (["simultaneous", "parallel", "steep", "spiral", "indexed", "flanks"].includes(strategy)) return { stepover: finish };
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
    if (strategy === "roughing" || strategy === "facing" || strategy === "sideways") return type("flat") || type("bull") || tools.slice().sort((a, b) => Number(b.diameter) - Number(a.diameter))[0];
    if (strategy === "drilling") return type("drill") || tools[0];
    const earlier = [...project.operations].reverse().find((operation) => operation.toolId && !["roughing", "facing", "sideways", "drilling"].includes(operation.strategy));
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
    await app.runJob(() => api.generate(project.id, request, onward));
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
    // Any change invalidates this operation and the ones after it.
    const edited = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => {
        await app.changed({ invalidateFrom: index, render: false });
        await app.refreshScene();
      }, 400);
    };

    const head = h("div", { class: "row" },
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Name"), h("input", { type: "text", value: operation.name, onInput: (event) => {
        operation.name = event.target.value;
        title.querySelector(".op-name").textContent = `${index + 1}. ${operation.name || definition.title}`;
        edited();
      } })),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Type"), h("select", { onChange: (event) => {
        const next = meta.strategies[event.target.value];
        Object.keys(operation).forEach((key) => {
          if (!["id", "name", "toolId", "state"].includes(key)) delete operation[key];
        });
        Object.assign(operation, clone(next.defaults), { strategy: event.target.value });
        app.changed({ invalidateFrom: index });
      } }, Object.entries(meta.strategies).map(([id, item]) => h("option", { value: id, selected: id === operation.strategy }, item.title)))),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Tool"), h("select", { onChange: (event) => {
        operation.toolId = event.target.value || null;
        // A new tool brings its own stepover and stepdown unless they were set by hand.
        const picked = state.tools.find((item) => item.id === operation.toolId) || null;
        for (const [key, value] of Object.entries(suggestions(operation.strategy, picked))) {
          if (getPath(operation, key) === getPath(definition.defaults, key) || getPath(operation, key) === undefined) setPath(operation, key, value);
        }
        app.changed({ invalidateFrom: index });
      } }, h("option", { value: "", selected: !tool }, "Choose a tool"), [...state.tools].sort((a, b) => Number(a.number) - Number(b.number)).map((item) => h("option", { value: item.id, selected: item.id === operation.toolId }, `T${item.number}  ${item.name}`)))),
      tool ? button("Fit settings to tool", () => {
        Object.assign(operation, suggestions(operation.strategy, tool));
        app.changed({ invalidateFrom: index });
      }, { class: "small", title: "Stepover and stepdown that suit this tool" }) : null,
    );
    box.appendChild(head);
    box.appendChild(h("p", { class: "hint" }, definition.help));

    const form = formFor(definition.fields, operation, (key, value) => {
      setPath(operation, key, value);
      if (key === "axis.mode") updateAxisVisibility(form, value);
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
      button(operation.state === "ready" ? "Generate again" : "Generate", () => run(index), { class: "primary", disabled: operation.state === "running" }),
      button("Generate from here down", () => run(index, true), { class: "small", disabled: operation.state === "running" }),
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
    button(pending ? `Generate all (${pending} to do)` : "Generate all again", () => run(null), { class: "primary", disabled: !project.model || !project.operations.length }),
  ));
  if (!project.model) panel.appendChild(h("div", { class: "warn" }, "Load a model on the Model tab before generating."));
  if (!project.operations.length) panel.appendChild(h("p", { class: "hint" }, "No operations yet. A part usually starts with roughing or facing and ends with a finishing operation."));
  project.operations.forEach((operation, index) => panel.appendChild(card(operation, index)));
}
