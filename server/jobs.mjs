// Jobs run one at a time on the one geometry engine, and report progress
// that the browsers on the network poll.

import { generateOperation } from "../engine/core/cam.mjs";
import { bounds } from "../engine/core/mesh.mjs";
import { packToolpath, unpackToolpath } from "./store.mjs";
import { cycleList, attachCycles } from "../engine/core/path.mjs";
import { postOperation, postProgram } from "../engine/core/post.mjs";
import { normalizeMachine } from "../engine/core/machine.mjs";
import { toolShape } from "../engine/core/tool.mjs";
import { deflateSync, inflateSync } from "node:zlib";
import { rm } from "node:fs/promises";

// Stats as plain numbers that survive JSON.
const publicStats = (stats) => {
  const out = { ...stats };
  delete out.work;
  delete out.machine;
  out.work = stats.work ? { min: stats.work.min, max: stats.work.max } : undefined;
  out.machine = stats.machine ? { min: stats.machine.min, max: stats.machine.max } : undefined;
  return JSON.parse(JSON.stringify(out));
};

class CancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.cancelled = true;
  }
}

export class Jobs {
  constructor({ store, backend, onModelChange }) {
    this.store = store;
    this.backend = backend;
    this.onModelChange = onModelChange;
    this.jobs = new Map();
    this.queue = [];
    this.running = null;
    this.loadedProject = null;
    this.counter = 0;
  }

  list() {
    return [...this.jobs.values()].slice(-30).reverse().map((job) => this.view(job));
  }

  view(job) {
    return { id: job.id, type: job.type, state: job.state, progress: job.progress, label: job.label, error: job.error, projectId: job.projectId, started: job.started, finished: job.finished };
  }

  get(id) {
    return this.jobs.get(id);
  }

  enqueue(type, payload) {
    if (type === "generate" && payload.projectId) {
      // Cancel any queued or running generate jobs for this project so the
      // new request takes over immediately instead of piling up behind them.
      const now = Date.now();
      this.queue = this.queue.filter((queued) => {
        if (queued.type === "generate" && queued.projectId === payload.projectId) {
          queued.cancelled = true;
          queued.state = "cancelled";
          queued.label = "Cancelled";
          queued.finished = now;
          return false;
        }
        return true;
      });
      if (this.running && this.running.type === "generate" && this.running.projectId === payload.projectId) {
        this.running.cancelled = true;
      }
    }
    this.counter += 1;
    const job = { id: String(this.counter), type, payload, projectId: payload.projectId, state: "queued", progress: 0, label: "Queued", error: null, started: null, finished: null, cancelled: false };
    this.jobs.set(job.id, job);
    if (this.jobs.size > 60) this.jobs.delete(this.jobs.keys().next().value);
    this.queue.push(job);
    setImmediate(() => this.pump());
    return this.view(job);
  }

  async pump() {
    if (this.running || !this.queue.length) return;
    const job = this.queue.shift();
    this.running = job;
    job.state = "running";
    job.started = Date.now();
    const progress = (fraction, label) => {
      if (job.cancelled) throw new CancelledError();
      job.progress = Math.max(0, Math.min(1, fraction));
      if (label) job.label = label;
    };
    try {
      if (job.cancelled) throw new CancelledError();
      await this[job.type](job, progress);
      if (job.cancelled) throw new CancelledError();
      job.state = "done";
      job.progress = 1;
      job.label = "Done";
    } catch (error) {
      if (error && error.cancelled) {
        job.state = "cancelled";
        job.label = "Cancelled";
      } else {
        job.state = "error";
        job.error = error.message;
        job.label = "Failed";
        console.error(`Job ${job.id} (${job.type}) failed:`, error);
      }
    } finally {
      job.finished = Date.now();
      this.running = null;
      setImmediate(() => this.pump());
    }
  }

  // Brings the project's model into the engine unless it is already there.
  async loadModel(project) {
    if (this.loadedProject === project.id) return this.modelBounds;
    const bytes = await this.store.readBinary(this.store.modelFile(project.id, "positions"));
    if (!bytes) throw new Error("The project has no model.");
    // The triangles stay to hand in work for the strategies that sample the
    // whole surface.
    const positions = new Float32Array(bytes);
    const normalBytes = await this.store.readBinary(this.store.modelFile(project.id, "normals"));
    const normals = normalBytes ? new Float32Array(normalBytes) : null;
    await this.backend.load(positions, normals);
    this.loadedProject = project.id;
    this.model = { positions, normals };
    this.modelBounds = bounds(positions);
    return this.modelBounds;
  }

  forgetModel() {
    this.loadedProject = null;
    this.model = null;
  }

  async context(projectId) {
    const project = await this.store.project(projectId);
    const machines = await this.store.machines();
    const machine = machines.find((m) => m.id === project.machineId);
    if (!machine) throw new Error("The project has no machine. Pick one under Machine.");
    const tools = await this.store.tools();
    return { project, machine: normalizeMachine(machine), tools, modelBounds: await this.loadModel(project) };
  }

  // Generate one operation (payload.index), that one and every operation
  // after it (payload.onward), or every operation from the first one that is
  // not up to date; in order so each sees the stock the previous one left.
  async generate(job, progress) {
    const { index } = job.payload;
    const onward = job.payload.onward === true;
    let { project, machine, tools, modelBounds } = await this.context(job.projectId);
    if (!project.operations.length) throw new Error("The project has no operations.");
    const letters = machine.chain.map((rotary) => rotary.letter);
    const first = Number.isInteger(index) ? index : project.operations.findIndex((operation) => operation.state !== "ready");
    if (first < 0 || first >= project.operations.length) throw new Error("There is no operation to generate.");
    if (Number.isInteger(index) && !onward && index > 0) {
      // On its own, an operation is cut into the stock the ones before it
      // left, so those have to be current.
      const stale = project.operations.slice(0, index).find((operation) => operation.state !== "ready");
      if (stale) throw new Error(`Generate "${stale.name}" first: this operation needs the stock it leaves.`);
    }
    for (let at = first; at < project.operations.length; at += 1) {
      const operation = project.operations[at];
      const tool = tools.find((t) => t.id === operation.toolId);
      operation.state = "running";
      if (!tool) {
        operation.state = "error";
        operation.error = "The operation's tool is not in the tool library.";
        await this.store.saveProject(project);
        throw operation.error;
      }
      progress(0, `${operation.name}: preparing`);
      const previous = at > 0 ? await this.store.readBinary(this.store.operationFile(project.id, at - 1, "stock")) : null;
      if (at > 0 && !previous) throw new Error(`Generate "${project.operations[at - 1].name}" first: this operation needs the stock it leaves.`);
      // The stock as cells is kept deflated: it is mostly long runs of one value.
      const previousSolid = at > 0 ? await this.store.readBinary(this.store.operationFile(project.id, at - 1, "solid")) : null;
      try {
        const result = await generateOperation({
          backend: this.backend,
          modelBounds,
          model: this.model,
          operation,
          machine,
          tool,
          setupParams: project.setup,
          previousStock: previous ? new Float32Array(previous) : null,
          previousSolid: previousSolid ? new Uint8Array(inflateSync(Buffer.from(previousSolid))) : null,
          replaySolid: previousSolid ? null : async () => {
            // Saved before the stock was kept as cells: the toolpaths cut
            // so far are cut into whole cells again.
            for (let earlier = 0; earlier < at; earlier += 1) {
              const done = project.operations[earlier];
              const rows = await this.store.readBinary(this.store.operationFile(project.id, earlier, "path"));
              const earlierTool = tools.find((item) => item.id === done.toolId);
              if (!rows || !earlierTool) throw new Error(`Generate "${done.name}" first: this operation needs the stock it leaves.`);
              const cut = unpackToolpath({ name: done.name }, new Float32Array(rows), done.letters || []);
              await this.backend.stockCarve(toolShape(earlierTool), cut.cutPoses(), cut.cutStarts());
            }
          },
          onProgress: (fraction, label) => progress(Number.isInteger(index) && !onward ? fraction : (at + fraction) / project.operations.length, `${operation.name}: ${label}`),
        });
        if (job.cancelled) throw new CancelledError();
        await this.store.writeBinary(this.store.operationFile(project.id, at, "path"), packToolpath(result.toolpath, letters));
        if (result.stockAfter) await this.store.writeBinary(this.store.operationFile(project.id, at, "stock"), result.stockAfter);
        if (result.solidAfter) await this.store.writeBinary(this.store.operationFile(project.id, at, "solid"), deflateSync(Buffer.from(result.solidAfter)));
        // Re-read the project from disk before saving so any edits the user
        // made to this or other operations while the job ran are preserved.
        const latest = await this.store.project(job.projectId);
        const target = latest.operations[at];
        if (target && target.id === operation.id) {
          for (const [key, value] of Object.entries(result.operation || {})) {
            if (target[key] === undefined) target[key] = value;
          }
          target.state = "ready";
          target.error = null;
          target.letters = letters;
          target.stats = publicStats(result.stats);
          target.info = result.info || {};
          target.warnings = result.warnings || [];
          target.workpiece = { stock: result.setup.stock, model: result.setup.model, aboveJaws: result.setup.aboveJaws };
          const cycles = cycleList(result.toolpath);
          if (cycles.length) target.cycles = cycles;
          else delete target.cycles;
          target.generatedAt = new Date().toISOString();
        }
        await this.store.saveProject(latest);
        project = latest;
      } catch (error) {
        if (error && error.cancelled) throw error;
        const latest = await this.store.project(job.projectId).catch(() => project);
        const target = latest.operations[at];
        if (target && target.id === operation.id) {
          target.state = "error";
          target.error = error.message;
        }
        await this.store.saveProject(latest);
        throw error;
      }
      if (Number.isInteger(index) && !onward) break;
    }
  }

  // The toolpath of one operation, read back from disk.
  async toolpath(projectId, at) {
    const project = await this.store.project(projectId);
    const operation = project.operations[at];
    if (!operation) throw Object.assign(new Error("No such operation."), { status: 404 });
    const rows = await this.store.readBinary(this.store.operationFile(projectId, at, "path"));
    if (!rows) throw Object.assign(new Error("The operation has not been generated."), { status: 404 });
    const toolpath = unpackToolpath({ name: operation.name }, new Float32Array(rows), operation.letters || []);
    attachCycles(toolpath, operation.cycles);
    return { project, operation, toolpath };
  }

  async gcode(projectId, at) {
    const { project, operation, toolpath } = await this.toolpath(projectId, at);
    const machine = normalizeMachine((await this.store.machines()).find((m) => m.id === project.machineId));
    const tool = (await this.store.tools()).find((t) => t.id === operation.toolId);
    if (!tool) throw new Error("The operation's tool is not in the tool library.");
    const setup = operation.workpiece ? { ...operation.workpiece, radialLeave: Number(operation.stockLeave) || 0, axialLeave: Number(operation.axialLeave) || 0 } : { radialLeave: 0, axialLeave: 0, stock: { min: [0, 0, 0], max: [0, 0, 0] }, model: { min: [0, 0, 0], max: [0, 0, 0] } };
    return postOperation(toolpath, { machine, tool, operation, setup });
  }

  // Throws away what was generated: every operation's (no index in the
  // job) or one operation's, settings untouched. The operations after a
  // cleared one were cut into the stock it left, so they go out of date;
  // the posted program goes with the toolpaths.
  async clear(job, progress) {
    const project = await this.store.project(job.projectId);
    const all = !Number.isInteger(job.payload.index);
    const first = all ? 0 : job.payload.index;
    if (!all && !project.operations[first]) throw Object.assign(new Error("No such operation."), { status: 404 });
    for (const [at, operation] of project.operations.entries()) {
      if (at < first) continue;
      if (all || at === first) {
        for (const part of ["path", "stock", "solid", "gcode"]) await rm(this.store.operationFile(project.id, at, part), { force: true });
        for (const key of ["letters", "stats", "info", "warnings", "workpiece", "cycles", "generatedAt", "error"]) delete operation[key];
        operation.state = "new";
      } else if (operation.state === "ready") {
        operation.state = "stale";
      }
    }
    await rm(this.store.programFile(project.id), { force: true });
    for (const key of ["postedAt", "cycleTime", "warnings"]) delete project[key];
    await this.store.saveProject(project);
    progress(1, "Cleared");
  }

  // The whole program: every operation in order, with tool changes.
  async post(job, progress) {
    const { project, machine, tools } = await this.context(job.projectId);
    const operations = [];
    for (const [at, operation] of project.operations.entries()) {
      progress(at / project.operations.length, `${operation.name}: posting`);
      const rows = await this.store.readBinary(this.store.operationFile(project.id, at, "path"));
      if (!rows) throw new Error(`Generate "${operation.name}" first.`);
      const tool = tools.find((t) => t.id === operation.toolId);
      if (!tool) throw new Error(`The tool for "${operation.name}" is not in the tool library.`);
      operations.push({ toolpath: attachCycles(unpackToolpath({ name: operation.name }, new Float32Array(rows), operation.letters || []), operation.cycles), tool, operation, result: operation });
    }
    const box = operations.find((entry) => entry.result.workpiece)?.result.workpiece;
    const setup = { radialLeave: 0, axialLeave: 0, ...(box || { stock: { min: [0, 0, 0], max: [0, 0, 0] }, model: { min: [0, 0, 0], max: [0, 0, 0] } }) };
    const program = postProgram({ operations, machine, setup, project: { name: project.name, modelName: project.model ? project.model.name : "" } });
    await this.store.writeBinary(this.store.programFile(project.id), program.text);
    project.warnings = program.warnings;
    project.postedAt = new Date().toISOString();
    project.cycleTime = program.time;
    await this.store.saveProject(project);
    progress(1, "Posted");
  }
}
