// Everything the program keeps: machines, tools, and projects with their
// model, operations, toolpaths and stock maps. Plain files under one data
// folder, so they can be backed up or moved by hand.

import { promises as fs, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { defaultMachines } from "../engine/core/machine.mjs";
import { defaultTools } from "../engine/core/tool.mjs";
import { defaultOrigin } from "../engine/core/setup.mjs";

const idSafe = (value) => /^[a-zA-Z0-9_-]{1,64}$/.test(value || "");

// The files a project folder holds besides its record. Only these are
// written back when a project saved as a file is opened.
export const projectFileName = (name) => /^(model-(source|positions|normals)\.bin|op-\d{3}-(path|stock|solid)\.bin|op-\d{3}-gcode\.nc|program\.nc)$/.test(name);

export class Store {
  constructor(directory) {
    this.root = directory;
    this.machinesFile = join(directory, "machines.json");
    this.toolsFile = join(directory, "tools.json");
    this.projects = join(directory, "projects");
  }

  async init() {
    await fs.mkdir(this.projects, { recursive: true });
    if (!existsSync(this.machinesFile)) await this.writeJson(this.machinesFile, defaultMachines());
    if (!existsSync(this.toolsFile)) await this.writeJson(this.toolsFile, defaultTools());
  }

  async readJson(file, fallback = null) {
    try {
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return fallback;
      throw new Error(`${basename(file)} is not readable: ${error.message}`);
    }
  }

  async writeJson(file, value) {
    const temporary = `${file}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(value, null, 1));
    await fs.rename(temporary, file);
  }

  async readBinary(file) {
    try {
      const buffer = await fs.readFile(file);
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  writeBinary(file, data) {
  // Text, an ArrayBuffer or any typed array all go down as bytes.
  const bytes = typeof data === "string" ? Buffer.from(data) : data instanceof ArrayBuffer ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return fs.writeFile(file, bytes);
  }

  machines() {
    return this.readJson(this.machinesFile, []);
  }

  tools() {
    return this.readJson(this.toolsFile, []);
  }

  saveMachines(list) {
    return this.writeJson(this.machinesFile, list);
  }

  saveTools(list) {
    return this.writeJson(this.toolsFile, list);
  }

  projectDir(id) {
    if (!idSafe(id)) throw Object.assign(new Error("Bad project id."), { status: 400 });
    return join(this.projects, id);
  }

  async listProjects() {
    const names = await fs.readdir(this.projects);
    const out = [];
    for (const name of names) {
      const project = await this.readJson(join(this.projects, name, "project.json"));
      if (project) out.push(project);
    }
    return out.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  async project(id) {
    const project = await this.readJson(join(this.projectDir(id), "project.json"));
    if (!project) throw Object.assign(new Error("No project with that id."), { status: 404 });
    return project;
  }

  async createProject(fields) {
    const id = randomUUID().slice(0, 8);
    const machine = fields.machineId ? (await this.machines()).find((item) => item.id === fields.machineId) : null;
    const project = {
      id,
      name: fields.name || "New project",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      machineId: machine ? machine.id : null,
      model: null,
      setup: fields.setup || { origin: defaultOrigin(machine) },
      operations: [],
    };
    await fs.mkdir(this.projectDir(id), { recursive: true });
    await this.saveProject(project);
    return project;
  }

  async saveProject(project) {
    project.updatedAt = new Date().toISOString();
    await this.writeJson(join(this.projectDir(project.id), "project.json"), project);
    return project;
  }

  async deleteProject(id) {
    await fs.rm(this.projectDir(id), { recursive: true, force: true });
  }

  modelFile(id, part) {
    return join(this.projectDir(id), part === "normals" ? "model-normals.bin" : part === "source" ? "model-source.bin" : "model-positions.bin");
  }

  operationFile(id, index, part) {
    if (!Number.isInteger(index) || index < 0 || index > 999) throw Object.assign(new Error("Bad operation index."), { status: 400 });
    const names = { path: "path", stock: "stock", solid: "solid", gcode: "gcode" };
    if (!names[part]) throw new Error("Unknown operation file.");
    return join(this.projectDir(id), `op-${String(index).padStart(3, "0")}-${names[part]}.${part === "gcode" ? "nc" : "bin"}`);
  }

  programFile(id) {
    return join(this.projectDir(id), "program.nc");
  }

  async projectFiles(id) {
    const dir = this.projectDir(id);
    const files = [];
    for (const name of (await fs.readdir(dir)).sort()) {
      if (name === "project.json" || name.endsWith(".tmp")) continue;
      files.push({ name, data: await fs.readFile(join(dir, name)) });
    }
    return files;
  }

  async writeProjectFiles(id, files) {
    const dir = this.projectDir(id);
    await fs.mkdir(dir, { recursive: true });
    for (const [name, data] of files) {
      if (!projectFileName(name)) throw Object.assign(new Error("Not a file of a project."), { status: 400 });
      await this.writeBinary(join(dir, name), data);
    }
  }
}

// A toolpath as one block of floats, 10 per point: x y z i j k, one angle
// per rotary (two slots, unused ones zero), feed, and the move code.
export const MOVE_CODE = { cut: 0, lead: 1, rapid: 2 };

export function packToolpath(toolpath, letters = []) {
  const points = toolpath.points;
  const rows = new Float32Array(points.length * 10);
  points.forEach((point, index) => {
    const at = index * 10;
    rows.set([point.x, point.y, point.z, point.i, point.j, point.k, point.angles[letters[0]] || 0, point.angles[letters[1]] || 0, point.feed, point.move === "cut" ? 0 : point.move === "rapid" ? 2 : 1], at);
    if (point.lifted > 1e-6) rows[at + 8] = -point.feed;
  });
  return rows;
}

export function unpackToolpath(meta, rows, letters = []) {
  const toolpath = { points: [], meta };
  const code = ["cut", "lead", "rapid"];
  for (let at = 0; at < rows.length; at += 10) {
    const angles = {};
    letters.forEach((letter, index) => {
      angles[letter] = rows[at + 6 + index];
    });
    toolpath.points.push({
      x: rows[at],
      y: rows[at + 1],
      z: rows[at + 2],
      i: rows[at + 3],
      j: rows[at + 4],
      k: rows[at + 5],
      angles,
      feed: Math.abs(rows[at + 8]),
      move: code[rows[at + 9]],
      lifted: rows[at + 8] < 0 ? 0.001 : 0,
    });
  }
  return toolpath;
}
