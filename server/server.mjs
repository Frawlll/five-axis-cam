// The server: everything the browsers on the network need. It holds the
// geometry engine (the CUDA one when the PC has a supported GPU, else the
// CPU), the files, and the job queue, and answers a small JSON API.
//
//   node server/server.mjs [--port 8080] [--data DIR] [--cpu] [--threads N]

import http from "node:http";
import { promises as fs, createReadStream, existsSync } from "node:fs";
import { join, dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import os, { networkInterfaces } from "node:os";
import { inflateSync } from "node:zlib";
import { createBackend, solidLayout } from "../engine/core/backend.mjs";
import { loadModel, orient, placeOnTable, vertexNormals, bounds } from "../engine/core/mesh.mjs";
import { defaultMachine, machineIssues } from "../engine/core/machine.mjs";
import { describeSetup } from "../engine/core/setup.mjs";
import { TOOL_TYPES, normalizeTool, toolIssues, toolShape } from "../engine/core/tool.mjs";
import { STRATEGIES, WORKPIECE_FIELDS } from "../engine/core/strategies/index.mjs";
import { AXIS_MODES } from "../engine/core/toolaxis.mjs";
import { ORIGIN_CHOICES } from "../engine/core/setup.mjs";
import { DRILL_CYCLES } from "../engine/core/strategies/drilling.mjs";
import { Store } from "./store.mjs";
import { Jobs } from "./jobs.mjs";
import { packBundle, unpackBundle, BUNDLE_VERSION } from "./bundle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const VERSION = 2;

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback;
};
const PORT = Math.round(Number(option("--port", process.env.FACAM_PORT)) || 8080);
const DATA = resolve(option("--data", process.env.FACAM_DATA || join(root, "data")));
const CPU = args.includes("--cpu");
const THREADS = Number(option("--threads", 0)) || undefined;
const MAX_UPLOAD = 400 * 1024 * 1024;
// A project saved as a file holds the model two ways over, gzipped.
const MAX_PROJECT_FILE = 1024 * 1024 * 1024;
const MAX_JSON = 8 * 1024 * 1024;

const store = new Store(DATA);
await store.init();
const engineStatus = { kind: null, name: null, error: null };
const backend = await createBackend({
  prefer: CPU ? "cpu" : "gpu",
  threads: THREADS,
  onStatus: (text) => {
    engineStatus.text = text;
  },
});
try {
  const info = await backend.engine.ping();
  engineStatus.kind = backend.kind;
  engineStatus.name = info.name;
  engineStatus.memory = info.vramTotal;
} catch (error) {
  engineStatus.error = error.message;
}
const jobs = new Jobs({ store, backend });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bin": "application/octet-stream",
  ".nc": "text/plain; charset=utf-8",
};

function send(res, status, body, type = "application/json; charset=utf-8") {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": type, "Content-Length": Buffer.byteLength(data), "Cache-Control": "no-store" });
  res.end(data);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "The upload is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const text = (await readBody(req, MAX_JSON)).toString("utf8");
  try {
    return text.trim() ? JSON.parse(text) : {};
  } catch (error) {
    throw new HttpError(400, `The request is not valid JSON: ${error.message}`);
  }
}

// What the interface needs to draw its forms.
function meta() {
  return {
    version: VERSION,
    strategies: Object.fromEntries(Object.entries(STRATEGIES).map(([id, definition]) => [id, {
      title: definition.title,
      group: definition.group,
      help: definition.help,
      defaults: definition.defaults,
      fields: definition.fields,
    }])),
    toolTypes: TOOL_TYPES,
    axisModes: AXIS_MODES,
    origins: ORIGIN_CHOICES,
    drillCycles: DRILL_CYCLES,
    structures: [["table", "Rotaries on the table (the part turns)"], ["head", "Rotaries on the spindle head (the tool turns)"], ["mixed", "One on each"], ["3-axis", "No rotary axes"]],
    workpiece: WORKPIECE_FIELDS,
    defaultMachine: defaultMachine(),
  };
}

// IPv4 addresses the other computers on the network can reach this one on.
// Adapters belonging to virtual machines or host-only networks are listed
// last, so the real network comes first.
const virtualAdapter = (name) => /virtual|vether|vmware|hyper-v|wsl|docker|loopback|bluetooth|tap-|host-only|npcap/i.test(name);
const lanAddresses = () => Object.entries(networkInterfaces())
  .flatMap(([name, items]) => items.filter((item) => item && item.family === "IPv4" && !item.internal).map((item) => ({ name, address: item.address })))
  .sort((a, b) => Number(virtualAdapter(a.name)) - Number(virtualAdapter(b.name)))
  .map((item) => item.address);

async function handleApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean).slice(1);
  const method = req.method;
  const route = (name) => parts[0] === name;

  if (url.pathname === "/api/meta") return send(res, 200, meta());
  if (url.pathname === "/api/status") {
    return send(res, 200, {
      engine: { kind: engineStatus.kind, name: engineStatus.name, error: engineStatus.error, text: engineStatus.text },
      host: os.hostname(),
      addresses: lanAddresses(),
      port: PORT,
      data: DATA,
      running: jobs.running ? jobs.view(jobs.running) : null,
      queued: jobs.queue.length,
      version: VERSION,
    });
  }
  if (route("machines")) {
    if (method === "GET") return send(res, 200, await store.machines());
    if (method === "POST" && parts[1] === "check") {
      // What is wrong with each machine, for the setup wizard as it types.
      const list = await readJson(req);
      if (!Array.isArray(list)) throw new HttpError(400, "Machines must be a list.");
      return send(res, 200, list.map((machine) => machineIssues(machine)));
    }
    if (method === "PUT") {
      const list = await readJson(req);
      if (!Array.isArray(list)) throw new HttpError(400, "Machines must be a list.");
      for (const machine of list) {
        const issues = machineIssues(machine);
        if (issues.length) throw new HttpError(400, `Machine "${machine.name}" cannot be saved: ${issues.join(" ")}`);
      }
      await store.saveMachines(list);
      jobs.forgetModel();
      return send(res, 200, list);
    }
  }
  if (route("tools")) {
    if (method === "GET" && parts[1] === "shapes") {
      // What the engine checks against, for drawing the tools true to shape.
      const shapes = {};
      for (const tool of await store.tools()) {
        try {
          shapes[tool.id] = toolShape(normalizeTool(tool));
        } catch {
          // A tool that cannot be built is reported when an operation uses it.
        }
      }
      return send(res, 200, shapes);
    }
    if (method === "GET") return send(res, 200, await store.tools());
    if (method === "POST" && parts[1] === "check") {
      const list = await readJson(req);
      if (!Array.isArray(list)) throw new HttpError(400, "Tools must be a list.");
      return send(res, 200, list.map((tool) => toolIssues(tool)));
    }
    if (method === "PUT") {
      const list = await readJson(req);
      if (!Array.isArray(list)) throw new HttpError(400, "Tools must be a list.");
      const ids = new Set();
      const numbers = new Set();
      for (const tool of list) {
        const issues = toolIssues(tool);
        if (issues.length) throw new HttpError(400, `Tool "${tool.name}" cannot be saved: ${issues.join(" ")}`);
        if (ids.has(tool.id)) throw new HttpError(400, `Two tools share the id "${tool.id}".`);
        if (numbers.has(Number(tool.number))) throw new HttpError(400, `Tool numbers must be unique: T${tool.number} is used twice.`);
        ids.add(tool.id);
        numbers.add(Number(tool.number));
      }
      await store.saveTools(list);
      jobs.forgetModel();
      return send(res, 200, list);
    }
  }
  if (route("jobs")) {
    if (parts.length === 1) return send(res, 200, jobs.list());
    const job = jobs.get(parts[1]);
    if (!job) throw new HttpError(404, "No such job.");
    if (method === "DELETE") {
      if (job.state === "queued") {
        job.state = "error";
        job.error = "Cancelled";
        jobs.queue = jobs.queue.filter((item) => item !== job);
      }
      return send(res, 200, jobs.view(job));
    }
    return send(res, 200, jobs.view(job));
  }
  if (route("projects")) {
    if (parts.length === 1) {
      if (method === "GET") return send(res, 200, await store.listProjects());
      if (method === "POST") {
        const body = await readJson(req);
        return send(res, 200, await store.createProject(body));
      }
    }
    const id = parts[1];
    if (parts[1] === "import" && parts.length === 2 && method === "POST") {
      return send(res, 200, await importProject(await readBody(req, MAX_PROJECT_FILE)));
    }
    if (parts.length === 2) {
      if (method === "GET") return send(res, 200, await store.project(id));
      if (method === "DELETE") {
        await store.deleteProject(id);
        jobs.forgetModel();
        return send(res, 200, { ok: true });
      }
      if (method === "PUT") {
        const project = await readJson(req);
        const existing = await store.project(id);
        if (project.id !== id) throw new HttpError(400, "The project id does not match.");
        project.model = existing.model;
        project.createdAt = existing.createdAt;
        await store.saveProject(project);
        return send(res, 200, project);
      }
    }
    if (parts[2] === "model" && method === "POST") {
      const project = await store.project(id);
      const fileName = decodeURIComponent(req.headers["x-file-name"] || "model.stl");
      let placement = {};
      try {
        placement = JSON.parse(req.headers["x-placement"] || "{}");
      } catch {
        placement = {};
      }
      const buffer = await readBody(req, MAX_UPLOAD);
      const prepared = prepareModel(fileName, buffer, placement);
      await store.writeBinary(store.modelFile(id, "source"), buffer);
      await store.writeBinary(store.modelFile(id, "positions"), prepared.positions.buffer);
      await store.writeBinary(store.modelFile(id, "normals"), prepared.normals.buffer);
      project.model = { name: fileName, triangles: prepared.triangles, placement: prepared.placement, size: prepared.size, rawSize: prepared.rawSize };
      for (const operation of project.operations) {
        operation.state = "stale";
      }
      await store.saveProject(project);
      jobs.forgetModel();
      return send(res, 200, project);
    }
    if (parts[2] === "place" && method === "POST") {
      // Same file, stood up or scaled differently.
      const project = await store.project(id);
      if (!project.model) throw new HttpError(400, "The project has no model.");
      const placement = await readJson(req);
      const source = await store.readBinary(store.modelFile(id, "source"));
      const prepared = prepareModel(project.model.name, source ? Buffer.from(source) : Buffer.alloc(0), placement);
      await store.writeBinary(store.modelFile(id, "positions"), prepared.positions.buffer);
      await store.writeBinary(store.modelFile(id, "normals"), prepared.normals.buffer);
      project.model = { ...project.model, placement: prepared.placement, size: prepared.size, triangles: prepared.triangles };
      for (const operation of project.operations) operation.state = "stale";
      await store.saveProject(project);
      jobs.forgetModel();
      return send(res, 200, project);
    }
    if (parts[2] === "setup" && method === "GET") {
      // The workpiece as the engine sees it: work zero, stock, fixture.
      const project = await store.project(id);
      const positions = await store.readBinary(store.modelFile(id, "positions"));
      if (!positions) throw new HttpError(404, "The project has no model.");
      try {
        return send(res, 200, describeSetup(bounds(new Float32Array(positions)), project.setup));
      } catch (error) {
        return send(res, 200, { error: error.message });
      }
    }
    if (parts[2] === "model" && method === "GET") {
      await store.project(id);
      const positions = await store.readBinary(store.modelFile(id, "positions"));
      if (!positions) throw new HttpError(404, "The project has no model.");
      const normals = (await store.readBinary(store.modelFile(id, "normals"))) || new ArrayBuffer(0);
      const head = Buffer.alloc(4);
      head.writeUInt32LE(positions.byteLength / 36, 0);
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": head.length + positions.byteLength + normals.byteLength, "Cache-Control": "no-store" });
      res.write(head);
      res.write(Buffer.from(positions));
      res.end(Buffer.from(normals));
      return undefined;
    }
    if (parts[2] === "generate" && method === "POST") {
      await store.project(id);
      const body = await readJson(req);
      return send(res, 200, jobs.enqueue("generate", { projectId: id, index: body.index === undefined || body.index === "all" ? "all" : Number(body.index), onward: body.onward === true }));
    }
    if (parts[2] === "clear" && method === "POST") {
      await store.project(id);
      const body = await readJson(req);
      // Without an index, every operation.
      return send(res, 200, jobs.enqueue("clear", { projectId: id, index: Number.isInteger(body.index) ? body.index : null }));
    }
    if (parts[2] === "post" && method === "POST") {
      await store.project(id);
      return send(res, 200, jobs.enqueue("post", { projectId: id }));
    }
    if (parts[2] === "program" && method === "GET") {
      await store.project(id);
      const file = store.programFile(id);
      if (!existsSync(file)) throw new HttpError(404, "The program has not been posted yet.");
      const project = await store.project(id);
      res.setHeader("Content-Disposition", `attachment; filename="${project.name.replace(/[^\w -]/g, "").trim() || "program"}.nc"`);
      return send(res, 200, await fs.readFile(file, "utf8"), "text/plain; charset=utf-8");
    }
    if (parts[2] === "file" && method === "GET") {
      const project = await store.project(id);
      // A job may be rewriting the toolpaths: the file would be half of each.
      if (jobs.running && jobs.running.projectId === id) throw new HttpError(409, "A job is running on this project. Wait for it to finish, then save.");
      const file = await projectFile(project);
      res.setHeader("Content-Disposition", `attachment; filename="${project.name.replace(/[^\w -]/g, "").trim() || "project"}.facam"`);
      return send(res, 200, file, "application/octet-stream");
    }
    if (parts[2] === "operations" && parts[4]) {
      const at = Number(parts[3]);
      if (!Number.isInteger(at) || at < 0) throw new HttpError(400, "Bad operation index.");
      if (parts[4] === "path" && method === "GET") {
        const rows = await store.readBinary(store.operationFile(id, at, "path"));
        if (!rows) throw new HttpError(404, "The operation has not been generated.");
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": rows.byteLength, "Cache-Control": "no-store" });
        return res.end(Buffer.from(rows));
      }
      // The stock as cells as the operation left it, for the viewer to show
      // what has been cut away: the layout, and the cells in base64.
      if (parts[4] === "solid" && method === "GET") {
        const operation = (await store.project(id)).operations[at];
        if (!operation || !operation.workpiece) throw new HttpError(404, "The operation has not been generated.");
        const saved = await store.readBinary(store.operationFile(id, at, "solid"));
        if (!saved) throw new HttpError(404, "The operation was generated before the stock was kept as cells. Generate it again.");
        const cells = inflateSync(Buffer.from(saved));
        const { nx, ny, nz } = solidLayout(operation.workpiece.stock, operation.stockCell || 0.5);
        if (cells.length !== nx * ny * nz) throw new HttpError(409, "The saved stock does not fit the stock box. Generate the operation again.");
        return send(res, 200, { ...solidLayout(operation.workpiece.stock, operation.stockCell || 0.5), cells: cells.toString("base64") });
      }
      if (parts[4] === "gcode" && method === "GET") {
        const posted = await jobs.gcode(id, at);
        res.setHeader("Content-Disposition", `attachment; filename="operation-${at + 1}.nc"`);
        return send(res, 200, posted.lines.join("\n") + "\n", "text/plain; charset=utf-8");
      }
    }
  }
  throw new HttpError(404, "No such request.");
}

// Turns an uploaded STL or OBJ into the placed model the engine and the
// viewer share: scaled, sitting on the table, with welded vertex normals.
function prepareModel(fileName, buffer, placement) {
  const source = loadModel(fileName, buffer);
  const placed = placeOnTable(orient(source.positions, placement));
  const size = bounds(placed.positions);
  return { positions: placed.positions, normals: vertexNormals(placed.positions), triangles: placed.positions.length / 9, placement, size: size.size, rawSize: bounds(source.positions).size };
}

// A project as one file: its folder as it stands, with the machine and the
// tools it uses, so it opens on a computer that has neither.
async function projectFile(project) {
  const machine = project.machineId ? (await store.machines()).find((item) => item.id === project.machineId) || null : null;
  const used = new Set(project.operations.map((operation) => operation.toolId));
  const tools = (await store.tools()).filter((tool) => used.has(tool.id));
  return packBundle({ project, machine, tools, files: await store.projectFiles(project.id) });
}

// A project file opened as a new project. Its machine and its tools are added
// to this computer's when they are missing here; what was brought, and what
// could not be, comes back as notes for the page.
async function importProject(buffer) {
  const bundle = await unpackBundle(buffer);
  const saved = bundle.project;
  if (saved.operations.some((operation) => !operation || typeof operation !== "object")) throw Object.assign(new Error("The project file is damaged: an operation is not an operation."), { status: 400 });
  // Toolpaths from another version of the program are made again, not trusted.
  const written = new Map([...bundle.files].filter(([name]) => bundle.version === BUNDLE_VERSION || name.startsWith("model-")));
  const now = new Date().toISOString();
  const id = randomUUID().slice(0, 8);
  const notes = [];
  try {
    await store.writeProjectFiles(id, written);
  } catch (error) {
    await fs.rm(store.projectDir(id), { recursive: true, force: true });
    throw error;
  }
  const file = (index, part) => `op-${String(index).padStart(3, "0")}-${part}`;
  const project = {
    ...saved,
    id,
    createdAt: typeof saved.createdAt === "string" ? saved.createdAt : now,
    updatedAt: now,
    setup: saved.setup && typeof saved.setup === "object" ? saved.setup : {},
    // The model as far as its file came along, and toolpaths likewise: an
    // operation is ready only with its toolpath and the stock it left.
    model: saved.model && typeof saved.model === "object" && written.has("model-positions.bin") ? saved.model : null,
    operations: saved.operations.map((operation, index) => ({
      ...operation,
      state: operation.state === "ready" && written.has(file(index, "path.bin")) && written.has(file(index, "stock.bin")) ? "ready" : operation.state === "error" ? "error" : "stale",
    })),
  };

  // The machine by its id: this computer's own record of it wins when it has
  // one, as the tools' do.
  let machineId = typeof saved.machineId === "string" ? saved.machineId : null;
  const machine = bundle.machine;
  if (machineId && machine && typeof machine === "object") {
    const machines = await store.machines();
    if (!machines.some((item) => item.id === machineId)) {
      const issues = machineIssues({ ...machine, id: machineId });
      if (issues.length) {
        notes.push(`Its machine, ${machine.name || machineId}, could not be brought across: ${issues.join(" ")}`);
        machineId = null;
      } else {
        machines.push({ ...machine, id: machineId });
        await store.saveMachines(machines);
        notes.push(`Its machine, ${machine.name}, was added to the Machine tab.`);
      }
    }
  }

  const tools = await store.tools();
  const known = new Set(tools.map((tool) => tool.id));
  const taken = tools.map((tool) => Number(tool.number)).filter(Number.isFinite);
  const brought = [];
  for (const tool of Array.isArray(bundle.tools) ? bundle.tools : []) {
    if (!tool || typeof tool !== "object" || typeof tool.id !== "string" || !tool.id || known.has(tool.id)) continue;
    const issues = toolIssues(tool);
    if (issues.length) {
      notes.push(`Its tool, ${tool.name || tool.id}, could not be brought across: ${issues.join(" ")}`);
      continue;
    }
    // Tool numbers are unique in a library: one whose number is taken here
    // takes the next free one.
    if (taken.includes(Number(tool.number))) {
      tool.number = Math.max(0, ...taken) + 1;
      notes.push(`Its tool, ${tool.name}, is T${tool.number} here: its number was taken.`);
    }
    taken.push(Number(tool.number));
    known.add(tool.id);
    tools.push(tool);
    brought.push(tool.name);
  }
  if (brought.length) {
    await store.saveTools(tools);
    notes.push(`Its tools ${brought.join(", ")} were added to the tool library.`);
  }

  await store.saveProject(project);
  return { project, notes };
}

// The page and its libraries, the engine's pure modules (tools and
// kinematics) so the browser can use the same code for suggestions, and the
// machines' CAD models (tools/import-machine.mjs) for the viewer.
async function serveStatic(req, res, url) {
  let file = decodeURIComponent(url.pathname);
  if (file === "/") file = "/index.html";
  const models = "/machine-models/";
  if (file.startsWith(models)) file = `/${file.slice(models.length)}`;
  const base = url.pathname.startsWith(models) ? join(DATA, "machine-models") : file.startsWith("/lib/") || file.startsWith("/engine/") ? root : join(root, "web");
  const target = resolve(base, `.${file}`);
  if (!target.startsWith(base + sep)) throw new HttpError(403, "Forbidden.");
  if (!existsSync(target) || (await fs.stat(target)).isDirectory()) throw new HttpError(404, "Not found.");
  const type = types[extname(target).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
  createReadStream(target).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) await handleApi(req, res, url);
    else if (req.method === "GET") await serveStatic(req, res, url);
    else throw new HttpError(405, "Method not allowed.");
  } catch (error) {
    const status = error.status || 500;
    if (status === 500) console.error(error);
    if (!res.headersSent) send(res, status, { error: error.message });
    else res.end();
  }
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") console.error(`Port ${PORT} is already in use. The server is probably running already; open http://localhost:${PORT} in a browser, or start this one with --port.`);
  else console.error(error.message);
  process.exit(1);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("");
  console.log("  Five-Axis CAM server");
  console.log(`  Engine: ${engineStatus.name || "not available"}${engineStatus.error ? ` (${engineStatus.error})` : ""}`);
  console.log(`  Data:   ${DATA}`);
  console.log("");
  console.log("  Open the page from any computer on the network:");
  for (const address of lanAddresses()) console.log(`      http://${address}:${PORT}`);
  console.log(`      http://localhost:${PORT}`);
  console.log("");
  console.log("  Keep this window open while you work. Close it to stop the server.");
});

async function shutdown() {
  server.close();
  await backend.close().catch(() => {});
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
