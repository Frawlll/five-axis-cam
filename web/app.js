// The page: projects on the left, settings in the middle, the part and its
// toolpaths on the right. Everything is computed on the server; the page
// only sends settings and draws what comes back.

import { api, waitForJob } from "./api.js";
import { h, clear, button, getPath, setPath, downloadBlob, formatTime } from "./dom.js";
import { StockCells, displayCell } from "./stock.js";
import { Viewer } from "./viewer.js";
import { renderModel } from "./model.js";
import { renderMachines } from "./machines.js";
import { renderTools } from "./tools.js";
import { renderOperations } from "./operations.js";
import { renderProgram } from "./program.js";
import { pivotIn } from "/engine/core/machine.mjs";

const $ = (id) => document.getElementById(id);
const TABS = [["model", "Model"], ["workpiece", "Workpiece"], ["machine", "Machine"], ["tools", "Tools"], ["operations", "Operations"], ["program", "Program"]];
// A project file's name: the project's name as the browser can save it.
const fileName = (text) => String(text).replace(/[^\w .-]/g, "").trim() || "project";

// The speeds the simulation can run at, in times the machine's own.
const SPEEDS = [1, 2, 5, 10, 25, 50, 100, 200, 500];
// How the simulation is shown, kept from one visit to the next.
const SIM_KEY = "facam.simulation";
// `hidden` is by project: the toolpaths turned off in the view, each by the
// key pathKey gives its operation.
function simulationPreferences() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(SIM_KEY) || "{}") || {};
  } catch {
    saved = {};
  }
  const object = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
  return { speed: SPEEDS.includes(saved.speed) ? saved.speed : 25, follow: saved.follow === true, rapids: saved.rapids === true, stock: saved.stock !== false, hidden: object(saved.hidden) };
}
const keepSimulation = (prefs) => {
  try {
    localStorage.setItem(SIM_KEY, JSON.stringify(prefs));
  } catch {
    // nothing kept
  }
};
// The key an operation's toolpath is known by: its id, or its name.
const pathKey = (operation) => String(operation.id || operation.name);
// An eye, open and shut, for showing and hiding a toolpath (Feather icons).
const EYE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
// Minutes as on a clock.
const clock = (minutes) => {
  const seconds = Math.floor(minutes * 60);
  const pad = (value) => String(value).padStart(2, "0");
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}` : `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
};
// The engine's cells as they come from the server, decoded.
const decoded = (record) => ({ ...record, cells: Uint8Array.from(atob(record.cells), (char) => char.charCodeAt(0)) });

export const app = {
  state: {
    status: null,
    meta: null,
    machines: [],
    tools: [],
    projects: [],
    project: null,
    tab: "operations",
    selected: -1,
    setup: null,
    paths: new Map(),
    modelKey: "",
    viewMode: "work",
    showAll: true,
    tool: null,
    // Where each operation's playing stands, by its index.
    cursor: new Map(),
    sim: simulationPreferences(),
  },
  viewer: null,
  // When the open project was last saved on the server.
  savedAt: null,
  getPath,
  setPath,

  // kind: "error" for what went wrong, "warn" for what to know and stay.
  toast(message, kind = "") {
    const toast = $("toast");
    toast.textContent = message;
    const style = kind === true ? "error" : kind;
    toast.className = `toast${style ? ` ${style}` : ""}`;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => toast.classList.add("hidden"), style ? 9000 : 3500);
  },

  // The machine record as the viewer needs it: rotaries in chain order.
  chainOf(machine) {
    if (!machine || !Array.isArray(machine.rotaries)) return [];
    const byOrder = (a, b) => a.order - b.order;
    return [...machine.rotaries.filter((r) => r.mount === "table").sort(byOrder), ...machine.rotaries.filter((r) => r.mount === "head").sort(byOrder)];
  },

  async reloadLists() {
    const [machines, projects] = await Promise.all([api.machines(), api.projects()]);
    Object.assign(this.state, { machines, projects });
    await this.reloadTools();
  },

  // The tool library and the shapes the viewer draws from it.
  async reloadTools() {
    const [tools, shapes] = await Promise.all([api.tools(), api.toolShapes()]);
    this.state.tools = tools;
    this.viewer?.setToolShapes(shapes);
  },

  async refreshProject() {
    if (!this.state.project) return;
    this.state.project = await api.project(this.state.project.id);
  },

  // The project is saved on the server with every change, which would not
  // show otherwise: the side bar says when it last was.
  noteSaved(text = null) {
    const note = $("save-note");
    if (!note) return;
    note.textContent = text || (this.savedAt ? `Saved ${this.savedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "");
    note.classList.toggle("error", Boolean(text));
  },

  async saveProject() {
    try {
      this.state.project = await api.saveProject(this.state.project);
      this.savedAt = new Date();
      this.noteSaved();
      return this.state.project;
    } catch (error) {
      this.noteSaved("Not saved: the server did not take it.");
      throw error;
    }
  },

  // The project as one file on the computer this browser is on: a copy to
  // keep, to open again here or on another computer.
  async saveProjectFile() {
    const { project } = this.state;
    if (await this.jobRunning()) return;
    try {
      await this.saveProject();
      this.showProgress(`Saving ${project.name}: making the file`, 0.02);
      const blob = await api.exportProject(project.id, (fraction) => this.showProgress(`Saving ${project.name}: ${Math.round(fraction * 100)} %`, fraction));
      const name = `${fileName(project.name)}.facam`;
      downloadBlob(name, blob);
      const size = blob.size >= 100 * 1024 * 1024 ? `${Math.round(blob.size / 1048576)} MB` : `${(blob.size / 1048576).toFixed(1)} MB`;
      this.toast(`Saved "${name}" (${size}) with the model, the setup, the operations and their toolpaths. The browser keeps it with its downloads.`);
    } catch (error) {
      this.toast(error.message, true);
    } finally {
      this.hideProgress();
    }
  },

  // A project file picked by hand, opened on the server as a new project.
  pickProjectFile() {
    const input = $("open-project");
    input.onchange = () => {
      if (input.files[0]) this.openProjectFile(input.files[0]);
    };
    input.value = "";
    input.click();
  },

  async openProjectFile(file) {
    if (await this.jobRunning()) return;
    try {
      this.showProgress(`Sending ${file.name}: 0 %`, 0.02);
      const { project, notes } = await api.importProject(file, (fraction) => this.showProgress(`Sending ${file.name}: ${Math.round(fraction * 100)} %`, fraction), () => this.showProgress(`Opening ${file.name}`, 1));
      await this.reloadLists();
      this.go(project.id, project.operations.some((operation) => operation.state === "ready") ? "operations" : "model");
      this.toast([`Loaded "${project.name}".`, ...notes].join(" "), notes.length ? "warn" : "");
    } catch (error) {
      this.toast(error.message, true);
    } finally {
      this.hideProgress();
    }
  },

  // Saving or opening a file while a job runs would catch the project half
  // changed: says so, and true when there is one.
  async jobRunning() {
    const running = (await api.jobs()).some((job) => job.state === "running" || job.state === "queued");
    if (running) this.toast("Wait for the job to finish first.", true);
    return running;
  },

  // The progress bar in the top bar, for a job or a file on its way.
  showProgress(label, fraction) {
    $("jobbar").classList.remove("hidden");
    $("joblabel").textContent = label;
    $("jobfill").style.width = `${Math.round(100 * fraction)}%`;
  },

  hideProgress() {
    $("jobbar").classList.add("hidden");
  },

  // Marks everything after an edit so stale toolpaths are not mistaken for
  // current ones, and saves. render false leaves the form being typed in alone.
  async changed({ invalidateFrom = -1, render = true } = {}) {
    const { project } = this.state;
    // Whether a toolpath that was current went out of date: only then has
    // the 3D view anything to change.
    this.staleDropped = false;
    if (invalidateFrom >= 0) {
      for (let at = invalidateFrom; at < project.operations.length; at += 1) {
        if (project.operations[at].state === "ready") {
          project.operations[at].state = "stale";
          this.staleDropped = true;
        }
      }
    }
    await this.saveProject();
    if (render) this.render();
  },

  // Runs one server job with the progress bar, then reloads the project.
  async runJob(start, after) {
    const seq = (this._jobSeq = (this._jobSeq || 0) + 1);
    this.showProgress("Starting", 0.03);
    try {
      const job = await start();
      const finished = await waitForJob(job.id, (update) => {
        if (seq !== this._jobSeq) return;
        this.showProgress(update.label || "Working", 0.05 + 0.95 * update.progress);
      });
      if (finished.state === "cancelled" || seq !== this._jobSeq) return;
      if (after) await after();
      await this.refreshProject();
      await this.refreshScene();
      this.render();
      this.toast("Done");
    } catch (error) {
      if (seq !== this._jobSeq) return;
      await this.refreshProject().catch(() => {});
      this.render();
      this.toast(error.message, true);
    } finally {
      if (seq === this._jobSeq) this.hideProgress();
    }
  },

  // Model, stock and every toolpath that is ready.
  async refreshScene() {
    const { state } = this;
    const viewer = this.viewer;
    this.simKey = null;
    const project = state.project;
    if (!project || !project.model) {
      viewer.retainToolpaths(new Map());
      state.paths.clear();
      if (viewer.modelObject) viewer.setModel(new Float32Array(27));
      viewer.setOrigin([0, 0, 0]);
      viewer.setStock(null);
      viewer.setSimulation(null);
      viewer.setStockCells(null);
      this.renderStage();
      this.renderPathList();
      return;
    }
    const key = `${project.id}:${project.model.triangles}:${JSON.stringify(project.model.placement)}`;
    const machine = state.machines.find((m) => m.id === project.machineId) || null;
    const chain = this.chainOf(machine);
    const [setup, model] = await Promise.all([api.setup(project.id), key === state.modelKey ? null : api.model(project.id)]);
    state.setup = setup.error ? { error: setup.error } : setup;
    // The table turns about the pivot as this set-up stands it, and the jaws
    // reach to the tips the set-up places. A machine with no table rotary
    // has no pivot to place.
    viewer.machine = machine ? { ...machine, chain, ...(machine.pivot ? { pivot: pivotIn(machine, state.setup) } : {}) } : { chain: [] };
    viewer.jawTips = -(Number(state.setup.aboveJaws) || 0);
    viewer.loadMachineModel(machine ? machine.id : null);
    // The spindle nose above the collet, from the machine's settings.
    viewer.setSpindle(machine ? { gap: Number(machine.spindleGap) || 0, diameter: Number(machine.spindleDiameter) || 0 } : null);
    if (model) {
      const count = new DataView(model).getUint32(0, true);
      const positions = new Float32Array(model, 4, count * 9);
      const normals = new Float32Array(model, 4 + count * 36, count * 9);
      viewer.setModel(positions, normals);
      state.modelKey = key;
      this.frameView();
    }
    viewer.setOrigin(setup.origin || [0, 0, 0]);
    viewer.setStock(setup.stock || null);
    viewer.syncTable();
    await Promise.all(project.operations.map(async (operation, index) => {
      if (operation.state !== "ready") return;
      const stamp = `${operation.generatedAt}`;
      const cached = state.paths.get(index);
      if (cached && cached.stamp === stamp) return;
      const rows = new Float32Array(await api.path(project.id, index));
      state.paths.set(index, { stamp, rows });
    }));
    // What went out of date since it was fetched is not drawn.
    for (const index of [...state.paths.keys()]) {
      if (!project.operations[index] || project.operations[index].state !== "ready") state.paths.delete(index);
    }
    // The selected one is drawn as it is played (setupSimulation); the rest
    // stay as they are drawn unless they or their points changed.
    const wanted = new Map();
    for (const [index, { rows }] of state.paths) {
      if (index !== state.selected) wanted.set(pathKey(project.operations[index]), rows);
    }
    viewer.retainToolpaths(wanted, 0x5b6676);
    // The toolpaths turned off in the view, from the last visit, before any is added.
    viewer.setHiddenToolpaths(state.sim.hidden[project.id] || []);
    viewer.setMode(state.viewMode);
    await this.setupSimulation();
    this.renderStage();
    this.renderPathList();
    this.updateHoleHighlights();
  },

  updateHoleHighlights() {
    const { state, viewer } = this;
    const operation = state.project?.operations?.[state.selected];
    if (!operation || !["drilling", "boring", "threading"].includes(operation.strategy)) {
      viewer.setHoleHighlights([]);
      return;
    }
    const holes = Array.isArray(operation.holes)
      ? operation.holes
      : String(operation.holes ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const parts = line.split(/[\s,]+/).map(Number);
        if (parts.length < 2 || !parts.every(Number.isFinite)) return null;
        if (parts.length === 2) return { x: parts[0], y: parts[1] };
        if (parts.length === 3) return { x: parts[0], y: parts[1], depth: parts[2] };
        return { x: parts[0], y: parts[1], top: parts[2], bottom: parts[3] };
      }).filter(Boolean);
    const tool = state.tools.find((t) => t.id === operation.toolId);
    const diameter = Number(operation.diameter) || Number(tool?.diameter) || 6;
    const top = state.setup?.model?.max?.[2] ?? 0;
    const depth = Number(operation.depth) || 5;
    viewer.setHoleHighlights(holes, { diameter, top, depth });
  },

  // Whether an operation's toolpath is drawn. Those turned off are kept with
  // the simulation's other settings, for the project they belong to.
  pathShown(operation) {
    const hidden = this.state.sim.hidden[this.state.project?.id] || [];
    return !operation || !hidden.includes(pathKey(operation));
  },

  setPathShown(operation, shown) {
    const { state } = this;
    const hidden = state.sim.hidden;
    const keys = new Set(hidden[state.project.id] || []);
    if (shown) keys.delete(pathKey(operation));
    else keys.add(pathKey(operation));
    hidden[state.project.id] = [...keys];
    keepSimulation(state.sim);
    this.viewer.setHiddenToolpaths(hidden[state.project.id]);
    this.renderPathList();
  },

  // The toolpaths in the view, by name, each with an eye that shows or hides
  // it; the one being played is marked. A name plays that toolpath.
  renderPathList() {
    const { state } = this;
    const box = clear($("pathlist"));
    const playing = [...state.paths.keys()].sort((a, b) => a - b);
    box.hidden = !playing.length;
    box.appendChild(h("div", { class: "pathlist-title" }, "Toolpaths"));
    for (const index of playing) {
      const operation = state.project.operations[index];
      if (!operation) continue;
      const shown = this.pathShown(operation);
      const current = index === state.selected;
      const eye = h("button", { type: "button", class: "eye", html: shown ? EYE : EYE_OFF, "aria-pressed": shown ? "true" : "false", "aria-label": `${shown ? "Hide" : "Show"} ${operation.name}`, title: shown ? "Hide this toolpath" : "Show this toolpath", onClick: () => this.setPathShown(operation, !shown) });
      const name = h("button", { type: "button", class: "pathlist-name", title: current ? "Playing now" : `Play ${operation.name}`, disabled: current, onClick: () => this.selectOperation(index) }, operation.name);
      box.appendChild(h("div", { class: `pathlist-row${current ? " current" : ""}${shown ? "" : " off"}` }, eye, name));
    }
  },

  // The selected operation ready to play: its line, its timing, and the
  // stock it starts from as cells, cut away as it goes. Whole at the start
  // of the first operation, as the one before left it at the start of any
  // other; the finished part's skin is left out of the drawing.
  async setupSimulation() {
    const { state } = this;
    const viewer = this.viewer;
    const selected = state.paths.get(state.selected);
    const token = {};
    this.simToken = token;
    if (!selected) {
      viewer.untrack();
      viewer.setSimulation(null);
      viewer.setStockCells(null);
      return;
    }
    const operation = state.project.operations[state.selected];
    const tool = state.tools.find((t) => t.id === operation.toolId) || null;
    // The stock cells are built from the stock the operation before left
    // and the finished part: both as they were, the simulation stays as it is.
    const project = state.project;
    const stamp = (at) => (at >= 0 && project.operations[at] ? project.operations[at].generatedAt : null);
    const lastReady = project.operations.reduce((last, item, at) => (item.state === "ready" ? at : last), -1);
    const key = `${state.selected}|${stamp(lastReady)}|${stamp(state.selected - 1)}|${JSON.stringify(tool)}`;
    if (key === this.simKey && viewer.sim) return;
    this.simKey = key;
    const letters = operation.letters || [];
    viewer.trackToolpath(selected.rows, 0xff7a1a, pathKey(operation));
    viewer.setSimulation(selected.rows, { machine: viewer.machine, letters, tool });
    viewer.seek(state.cursor.get(state.selected) ?? 0);
    viewer.setStockCells(null);
    // The controls come up now; the stock follows when it has loaded.
    this.renderStage();
    const stock = state.setup && state.setup.stock;
    const shape = tool ? viewer.toolShapes[tool.id] : null;
    if (!stock || !shape) return;
    const last = lastReady;
    const cell = displayCell(Math.max(stock.max[0] - stock.min[0], stock.max[1] - stock.min[1], stock.max[2] - stock.min[2]));
    const model = new StockCells(stock, shape, cell);
    const [before, after] = await Promise.all([
      state.selected > 0 ? api.solid(project.id, state.selected - 1).catch(() => null) : null,
      last >= 0 ? api.solid(project.id, last).catch(() => null) : null,
    ]);
    if (this.simToken !== token) return;
    if (before) model.adopt(decoded(before));
    else model.whole();
    if (after) model.conceal(decoded(after));
    model.follow(selected.rows);
    model.seek(viewer.sim.index);
    viewer.setStockCells(model);
    viewer.setStockCellsVisible(state.sim.stock);
  },

  selectOperation(index) {
    this.state.selected = index;
    this.refreshScene();
    this.render();
  },

  // Frame the part as it sits, or in the machine view the whole circle the
  // table can carry it round.
  frameView() {
    const box = this.state.setup?.model;
    if (!box) return;
    const centre = [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2];
    let size = [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
    // The pivot as the set-up stands it, as the viewer turns the part about.
    const pivot = this.viewer.machine && this.viewer.machine.pivot;
    if (this.state.viewMode === "machine" && pivot) {
      let radius = 0;
      for (const x of [box.min[0], box.max[0]]) for (const y of [box.min[1], box.max[1]]) radius = Math.max(radius, Math.hypot(x - pivot[0], y - pivot[1]));
      centre.splice(0, 3, pivot[0], pivot[1], (pivot[2] + box.max[2]) / 2);
      size = [2 * radius, 2 * radius, box.max[2] - pivot[2] + 10];
    }
    this.viewer.frame(centre, size);
  },

  renderStage() {
    const tools = clear($("stagetools"));
    const { state } = this;
    const viewer = this.viewer;
    const selected = state.paths.get(state.selected);
    const setMode = (mode) => {
      state.viewMode = mode;
      this.viewer.setMode(mode);
      this.frameView();
      this.renderStage();
    };
    tools.appendChild(h("label", { class: "row" }, h("input", { type: "radio", name: "viewmode", checked: state.viewMode === "work", onChange: () => setMode("work") }), "Part"));
    tools.appendChild(h("label", { class: "row" }, h("input", { type: "radio", name: "viewmode", checked: state.viewMode === "machine", onChange: () => setMode("machine") }), "Machine"));
    const frame = button("Frame", () => this.frameView(), { class: "small" });
    tools.appendChild(frame);
    if (!selected) {
      tools.appendChild(h("span", {}, state.project?.operations.some((operation) => operation.state === "ready") ? "Select an operation to play it." : ""));
      viewer.lastPoint = null;
      if (viewer.tool) viewer.tool.visible = false;
      return;
    }
    const { rows } = selected;
    const count = rows.length / 10;
    const operation = state.project.operations[state.selected];
    const letters = operation.letters || [];
    const sim = viewer.sim;
    const prefs = state.sim;
    viewer.setSpeed(prefs.speed);
    viewer.followTool = prefs.follow;
    viewer.setRapidsVisible(prefs.rapids);
    viewer.setStockCellsVisible(prefs.stock);
    const play = button(sim.playing ? "Pause" : "Play", () => this.togglePlay(), { class: `${sim.playing ? "primary " : ""}small`, id: "play-button", title: "Space plays and pauses too" });
    tools.appendChild(h("span", { class: "sim-active", title: "Operation currently shown in the simulation" }, `${state.selected + 1}. ${operation.name}`));
    tools.appendChild(play);
    tools.appendChild(button("Start", () => {
      viewer.pause();
      viewer.seek(0);
    }, { class: "small", title: "Back to the start of the operation" }));
    const speeds = h("select", { "aria-label": "Simulation speed", title: "Simulation speed, in times the machine's own", onChange: () => {
      prefs.speed = Number(speeds.value);
      viewer.setSpeed(prefs.speed);
      keepSimulation(prefs);
    } }, ...SPEEDS.map((speed) => h("option", { value: speed, selected: speed === prefs.speed }, `${speed}×`)));
    tools.appendChild(speeds);
    const slider = h("input", { type: "range", min: 0, max: count - 1, value: sim.index, "aria-label": "Point along the operation", onInput: () => {
      viewer.pause();
      viewer.seek(Number(slider.value));
    } });
    tools.appendChild(slider);
    const time = h("span", { class: "readout", title: "Time gone in the operation, and its whole cycle time" });
    const where = h("span", { class: "readout dim" });
    tools.appendChild(time);
    tools.appendChild(where);
    const toggle = (key, label, apply, title) => tools.appendChild(button(label, () => {
      prefs[key] = !prefs[key];
      apply(prefs[key]);
      keepSimulation(prefs);
      this.renderStage();
    }, { class: `small toggle${prefs[key] ? " on" : ""}`, title, "aria-pressed": prefs[key] ? "true" : "false" }));
    toggle("follow", "Follow tool", (on) => { viewer.followTool = on; }, "The view keeps the tool where you are looking");
    toggle("rapids", "Rapids", (on) => viewer.setRapidsVisible(on), "Show the rapid moves");
    toggle("stock", "Stock", (on) => viewer.setStockCellsVisible(on), "Show the stock being cut away");
    // Said as the tool moves on: where it is, and the stock as it stands.
    let lastStock = 0;
    sim.onTick = (index, minutes) => {
      state.cursor.set(state.selected, index);
      if (Number(slider.value) !== index) slider.value = index;
      const at = index * 10;
      const move = rows[at + 9] === 0 ? (rows[at + 8] < 0 ? "lifted cut" : "cut") : rows[at + 9] === 1 ? "lead" : "rapid";
      time.textContent = `${clock(minutes)} / ${formatTime(sim.total)}`;
      where.textContent = `#${index.toLocaleString("en-US")}   X ${rows[at].toFixed(2)}  Y ${rows[at + 1].toFixed(2)}  Z ${rows[at + 2].toFixed(2)}   ${letters.map((letter, column) => `${letter} ${rows[at + 6 + column].toFixed(1)}`).join("  ")}   F ${Math.abs(rows[at + 8]).toFixed(0)} ${move}   cut ${(sim.cut[index] / 1000).toFixed(2)} m`;
      if (!sim.playing && play.textContent !== "Play") {
        play.textContent = "Play";
        play.classList.remove("primary");
      }
      const now = performance.now();
      if (viewer.stockCells && (!sim.playing || now - lastStock > 150)) {
        lastStock = now;
        // Cut as far along the move as the tool is drawn.
        const span = index < sim.count - 1 ? sim.times[index + 1] - sim.times[index] : 0;
        viewer.stockCells.seek(index, span > 0 ? Math.max(0, Math.min(1, (minutes - sim.times[index]) / span)) : 0);
        viewer.updateStockCells();
      }
    };
    sim.onTick(sim.index, sim.time);
  },

  togglePlay() {
    const viewer = this.viewer;
    if (!viewer.sim) return;
    if (viewer.sim.playing) viewer.pause();
    else viewer.play();
    const play = $("play-button");
    if (play) {
      play.textContent = viewer.sim.playing ? "Pause" : "Play";
      play.classList.toggle("primary", viewer.sim.playing);
    }
  },
  renderChrome() {
    const { status } = this.state;
    const engine = $("engine");
    engine.textContent = status.engine.name || "No engine";
    engine.className = `chip ${status.engine.kind || "error"}`;
    engine.title += status.engine.kind === "cpu" ? " (CPU: slower than the GPU, but the same results)" : "";
    const addresses = clear($("addresses"));
    addresses.appendChild(h("span", {}, "Other computers: "));
    // The server lists the real network first.
    for (const address of status.addresses.slice(0, 2)) addresses.appendChild(h("a", { href: `http://${address}:${status.port}`, target: "_blank" }, `http://${address}:${status.port}`));
  },

  route() {
    const parts = location.hash.replace(/^#\/?/, "").split("/");
    return { projectId: parts[0] || null, tab: TABS.some(([id]) => id === parts[1]) ? parts[1] : "operations" };
  },

  go(projectId, tab) {
    location.hash = projectId ? `#/${projectId}/${tab || this.state.tab}` : "#/";
  },

  async navigate() {
    const { projectId, tab } = this.route();
    const { state } = this;
    if (projectId && (!state.project || state.project.id !== projectId)) {
      try {
        state.project = await api.project(projectId);
        state.selected = state.project.operations.findIndex((operation) => operation.state === "ready");
        state.modelKey = "";
        this.savedAt = state.project.updatedAt ? new Date(state.project.updatedAt) : null;
      } catch (error) {
        this.toast(error.message, true);
        state.project = null;
      }
    } else if (!projectId) {
      state.project = null;
    }
    state.tab = tab;
    this.render();
    await this.refreshScene();
  },

  render() {
    const { state } = this;
    const side = clear($("side"));
    // The settings keep their place: the panel is filled again, not jumped
    // back to its top.
    const panel = $("panel");
    const scrollTop = panel.scrollTop;
    clear(panel);
    side.appendChild(h("div", { class: "nav-head" }, "Projects"));
    side.appendChild(button("+ New project", () => this.newProject(), { class: "nav-item" }));
    side.appendChild(button("Load project", () => this.pickProjectFile(), { class: "nav-item", title: "Open a project saved as a file (.facam), from this computer or another." }));
    const project = state.project;
    for (const item of state.projects) {
      const open = state.project && state.project.id === item.id;
      // The open project is the live one; the list was read when the page loaded.
      const shown = open ? project : item;
      side.appendChild(h("button", { class: `nav-item${open ? " active" : ""}`, onClick: () => this.go(item.id) }, item.name, h("span", { class: "sub" }, `${shown.model ? shown.model.name : "no model"} · ${shown.operations.length} operations`)));
    }
    if (!project) {
      this.renderHome(panel);
      return;
    }
    side.appendChild(h("div", { class: "nav-head" }, project.name));
    for (const [id, label] of TABS) side.appendChild(h("button", { class: `nav-item${state.tab === id ? " active" : ""}`, onClick: () => this.go(project.id, id) }, label));
    side.appendChild(button("Save project", () => this.saveProjectFile(), { class: "nav-item", title: "Save the project as one file (.facam): the model, the setup, the operations and their toolpaths. It is also kept on the server as you work." }));
    side.appendChild(h("div", { class: "nav-note", id: "save-note", title: "Projects are saved on the server with every change. Nothing is kept in the browser." }));
    this.noteSaved();
    side.appendChild(button("Delete project", async () => {
      if (!window.confirm(`Delete "${project.name}" and its toolpaths?`)) return;
      await api.deleteProject(project.id);
      await this.reloadLists();
      this.go(null);
    }, { class: "nav-item danger" }));
    panel.appendChild(h("h1", {}, project.name));
    const machine = state.machines.find((m) => m.id === project.machineId);
    panel.appendChild(h("p", { class: "hint" }, project.model ? `${project.model.name}: ${project.model.triangles.toLocaleString()} triangles, ${project.model.size.map((v) => v.toFixed(1)).join(" × ")} mm` : "No model yet.", machine ? ` Machine: ${machine.name}.` : " No machine chosen yet."));
    const renders = { model: renderModel, workpiece: renderModel, machine: renderMachines, tools: renderTools, operations: renderOperations, program: renderProgram };
    renders[state.tab](panel);
    // A new tab starts at its top, not wherever the last one was scrolled to.
    panel.scrollTop = this.lastTab !== state.tab ? 0 : scrollTop;
    this.lastTab = state.tab;
    this.renderStage();
  },

  renderHome(panel) {
    panel.appendChild(h("h1", {}, "Projects"));
    panel.appendChild(h("p", {}, "Each project holds a model, the way it is set up, and its list of operations. Pick a project on the left, or start a new one. Projects are saved on the server with every change."));
    panel.appendChild(h("p", {}, "\"Save project\" keeps one as a single file, to back up or to move; \"Load project\" opens such a file, saved on this computer or on another."));
    panel.appendChild(h("h2", {}, "How it fits together"));
    for (const line of [
      "Machine: a one-time description of the mill: rotary axes, their limits and rates, the pivot, travels and feeds. The default is a BC trunnion with placeholder limits; the pivot is set 51.35 mm below the jaw tips.",
      "Model: load an STL or OBJ, stand it up and scale it to millimetres.",
      "Workpiece: where the work zero is, the stock size and the chuck or fixture to stay clear of.",
      "Operations: roughing (rows, adaptive or spiral), finishing (3-axis or simultaneous 5-axis), waterline, spiral, constant scallop, pencil, rotary, indexed, flank, drilling, helical boring, thread milling. Each shows its settings, and Generate computes it on this computer.",
      "Program: posts every operation into one G-code program with tool changes.",
    ]) panel.appendChild(h("p", {}, line));
    if (!this.state.projects.length) panel.appendChild(button("Start a project", () => this.newProject(), { class: "primary" }));
  },

  async newProject() {
    const name = window.prompt("Project name:", "New part");
    if (name === null) return;
    const machine = this.state.machines[0];
    const project = await api.createProject({ name: name.trim() || "New part", machineId: machine ? machine.id : null });
    await this.reloadLists();
    this.go(project.id, "model");
  },
};

async function boot() {
  let status = null;
  let meta = null;
  try {
    [status, meta] = await Promise.all([api.status(), api.meta()]);
  } catch (error) {
    failed(`The server did not answer: ${error.message}`, "Start it with Start Five-Axis CAM.bat on the computer that does the calculations, then reload this page.");
    return;
  }
  try {
    app.state.status = status;
    app.state.meta = meta;
    app.viewer = new Viewer($("viewer"));
    // Space plays and pauses, when not typing or on a control.
    window.addEventListener("keydown", (event) => {
      const tag = document.activeElement ? document.activeElement.tagName : "";
      if (event.code !== "Space" || event.repeat || ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(tag)) return;
      if (!app.viewer.sim) return;
      event.preventDefault();
      app.togglePlay();
    });
    // Handy in the console, and for anything that wants to look at the state.
    window.app = app;
    await app.reloadLists();
    app.renderChrome();
    window.addEventListener("hashchange", () => app.navigate());
    await app.navigate();
  } catch (error) {
    failed(`The page hit an error while starting: ${error.message}`, "Reload the page; if it keeps happening, the detail is in the browser's console (F12).");
    console.error(error);
  }
}

function failed(title, help) {
  const panel = $("panel");
  clear(panel);
  panel.appendChild(h("h1", {}, "Five-Axis CAM"));
  panel.appendChild(h("div", { class: "error" }, title));
  panel.appendChild(h("p", {}, help));
}

boot();
