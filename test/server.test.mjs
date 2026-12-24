// The server as the page uses it: started on its own port with its own
// data folder, driven over HTTP, and stopped at the end.

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { gzipSync, gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { dome, stlOf } from "./helpers.mjs";
import { packBundle } from "../server/bundle.mjs";

const server = fileURLToPath(new URL("../server/server.mjs", import.meta.url));
const context = {};

async function freePort() {
  const probe = net.createServer();
  await new Promise((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

async function call(method, path, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${context.port}${path}`, { method, headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  const type = response.headers.get("Content-Type") || "";
  const data = type.includes("json") ? await response.json() : type.includes("octet-stream") ? Buffer.from(await response.arrayBuffer()) : await response.text();
  return { status: response.status, data, headers: response.headers };
}

const ok = async (method, path, body, headers) => {
  const result = await call(method, path, body, headers);
  assert.ok(result.status < 300, `${method} ${path} answered ${result.status}: ${JSON.stringify(result.data).slice(0, 300)}`);
  return result.data;
};

async function settle(job) {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const state = await ok("GET", `/api/jobs/${job.id}`);
    if (state.state === "done") return state;
    if (state.state === "error") throw new Error(state.error || "The job failed.");
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("The job did not finish.");
}

async function runJob(path, body) {
  const job = await ok("POST", path, body);
  assert.equal(job.state, "queued");
  return settle(job);
}

before(async () => {
  context.port = await freePort();
  context.data = await mkdtemp(join(tmpdir(), "facam-test-"));
  context.child = spawn(process.execPath, [server, "--port", String(context.port), "--data", context.data, "--cpu", "--threads", "2"], { stdio: ["ignore", "pipe", "pipe"] });
  context.log = "";
  context.child.stdout.on("data", (chunk) => {
    context.log += chunk;
  });
  context.child.stderr.on("data", (chunk) => {
    context.log += chunk;
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await ok("GET", "/api/status");
      return;
    } catch {
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  throw new Error(`The server did not start:\n${context.log}`);
}, 30000);

after(async () => {
  context.child?.kill();
  await new Promise((done) => setTimeout(done, 300));
  if (context.data) await rm(context.data, { recursive: true, force: true });
});

test("the server says what it is and where it is", async () => {
  const status = await ok("GET", "/api/status");
  assert.equal(status.engine.kind, "cpu");
  assert.ok(Array.isArray(status.addresses) && status.addresses.length > 0);
  assert.equal(status.port, context.port);
  assert.equal(status.data, context.data);
});

test("the page, its libraries and the engine's pure modules are served", async () => {
  const page = await ok("GET", "/");
  assert.match(page, /Five-Axis CAM/);
  assert.match(page, /app\.js/);
  for (const file of ["/app.js", "/machines.js", "/tools.js", "/operations.js", "/program.js", "/model.js", "/viewer.js", "/dom.js", "/api.js", "/style.css", "/lib/three.min.js", "/lib/OrbitControls.js", "/engine/core/tool.mjs"]) {
    const result = await call("GET", file);
    assert.equal(result.status, 200, file);
  }
  // Nothing outside the page's folders.
  assert.equal((await call("GET", "/../server/server.mjs")).status, 404);
  assert.equal((await call("GET", "/../data/machines.json")).status, 404);
  assert.equal((await call("GET", "/nope.js")).status, 404);
});

test("what the interface needs to draw its forms", async () => {
  const meta = await ok("GET", "/api/meta");
  assert.deepEqual(Object.keys(meta.strategies), ["simultaneous", "parallel", "steep", "waterline", "spiral", "scallop", "pencil", "rotary", "indexed", "flanks", "roughing", "adaptive", "spiralrough", "facing", "sideways", "drilling", "boring", "threading"]);
  assert.equal(meta.strategies.parallel.fields.length > 5, true);
  assert.equal(meta.defaultMachine.pivot[2], -51.35);
  // The trunnion as it is: B on the table carrying C, swung 90 each way from jaws-up, C without stops.
  assert.deepEqual(meta.defaultMachine.rotaries.map((rotary) => [rotary.letter, rotary.order, rotary.min, rotary.max]), [["B", 1, -90, 90], ["C", 2, -99999, 99999]]);
  assert.ok(meta.workpiece.length > 5);
  assert.deepEqual(meta.drillCycles.map(([id]) => id), ["drill", "peck", "chip-break", "ream", "tap"]);
});

test("machines: checked as typed, saved only when sound", async () => {
  const machines = await ok("GET", "/api/machines");
  assert.equal(machines.length, 1);
  assert.deepEqual(await ok("POST", "/api/machines/check", [machines[0]]), [[]]);
  const broken = { ...machines[0], pivot: [0, 0] };
  const checked = await ok("POST", "/api/machines/check", [broken]);
  assert.equal(checked[0].length, 1);
  const refused = await call("PUT", "/api/machines", [broken]);
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /cannot be saved/);
  const second = { ...machines[0], id: "mill-2", name: "Second mill" };
  assert.equal((await ok("PUT", "/api/machines", [machines[0], second])).length, 2);
  assert.equal((await ok("GET", "/api/machines")).length, 2);
  assert.equal((await ok("PUT", "/api/machines", [machines[0]])).length, 1);
});

test("tools: checked as typed, numbers unique", async () => {
  const tools = await ok("GET", "/api/tools");
  assert.ok(tools.length >= 7);
  assert.deepEqual(await ok("POST", "/api/tools/check", tools), tools.map(() => []));
  const twice = tools.map((tool) => ({ ...tool, number: 1 }));
  assert.equal((await call("PUT", "/api/tools", twice)).status, 400);
  const bent = tools.map((tool, index) => (index ? tool : { ...tool, stickout: 2 }));
  assert.match((await call("PUT", "/api/tools", bent)).data.error, /Tip to collet/);
  const shapes = await ok("GET", "/api/tools/shapes");
  assert.equal(Object.keys(shapes).length, tools.length);
  assert.ok(shapes[tools[0].id].primitives.length > 0);
  // Saved, with the change there when read back.
  const renamed = tools.map((tool, index) => (index ? tool : { ...tool, name: "Renamed" }));
  await ok("PUT", "/api/tools", renamed);
  assert.equal((await ok("GET", "/api/tools"))[0].name, "Renamed");
});

test("a project: created, given a model, placed and described", async () => {
  const machines = await ok("GET", "/api/machines");
  const project = await ok("POST", "/api/projects", { name: "Dome", machineId: machines[0].id });
  context.id = project.id;
  // A rotary table puts the work zero over its centre.
  assert.deepEqual(project.setup, { origin: "stock-center-bottom" });
  assert.equal(project.model, null);
  assert.equal((await ok("GET", "/api/projects")).some((item) => item.id === project.id), true);
  // Before any model the setup cannot be described.
  assert.equal((await call("GET", `/api/projects/${project.id}/setup`)).status, 404);
  assert.equal((await call("GET", `/api/projects/${project.id}/model`)).status, 404);

  const uploaded = await ok("POST", `/api/projects/${project.id}/model`, stlOf(dome()), { "Content-Type": "application/octet-stream", "X-File-Name": "dome.stl", "X-Placement": JSON.stringify({ up: "Z", scale: 1 }) });
  assert.equal(uploaded.model.name, "dome.stl");
  assert.equal(uploaded.model.triangles, 2304);
  const [x, y, z] = uploaded.model.size;
  assert.ok(Math.abs(x - 40) < 1e-3 && Math.abs(y - 40) < 1e-3 && Math.abs(z - 20) < 1e-3, `size ${uploaded.model.size}`);
  // Placed again at half size from the kept file.
  const placed = await ok("POST", `/api/projects/${project.id}/place`, { up: "Z", scale: 0.5 });
  assert.ok(Math.abs(placed.model.size[0] - 20) < 1e-3);
  await ok("POST", `/api/projects/${project.id}/place`, { up: "Z", scale: 1 });

  const setup = await ok("GET", `/api/projects/${project.id}/setup`);
  assert.deepEqual(setup.origin, [20, 20, 0]);
  assert.deepEqual(setup.stock.min, [-20, -20, 0]);
  assert.deepEqual(setup.model.max, [20, 20, 20]);
  assert.equal(setup.fixture, null);

  const model = await ok("GET", `/api/projects/${project.id}/model`);
  assert.equal(model.readUInt32LE(0), 2304);
  assert.equal(model.length, 4 + 2304 * 72);
  assert.ok(model.readFloatLE(4) !== 0, "positions follow the count");
});

test("the workpiece as saved", async () => {
  const project = await ok("GET", `/api/projects/${context.id}`);
  project.setup = { origin: "stock-top-center", stockX: 44, stockY: 44, stockZ: 20, fixtureDiameter: 30, fixtureHeight: 40 };
  const saved = await ok("PUT", `/api/projects/${context.id}`, project);
  assert.equal(saved.setup.origin, "stock-top-center");
  const setup = await ok("GET", `/api/projects/${context.id}/setup`);
  close(setup.origin[2], 20);
  close(setup.fixture.radius, 15);
  const refused = await call("PUT", `/api/projects/${context.id}`, { ...project, id: "another" });
  assert.equal(refused.status, 400);
  const bad = await call("GET", "/api/projects/nope-does-not-exist/setup");
  assert.equal(bad.status, 404);
});

test("operations generate in order, each from the stock the last left", async () => {
  const tools = await ok("GET", "/api/tools");
  const toolId = (type) => tools.find((tool) => tool.type === type).id;
  let project = await ok("GET", `/api/projects/${context.id}`);
  project.setup = { origin: "stock-center-bottom", stockX: 44, stockY: 44, stockZ: 20 };
  project.operations = [
    { id: "a", name: "Rough", strategy: "roughing", toolId: toolId("flat"), stepdown: 2, stepover: 6, pointSpacing: 1, feed: 800, plunge: 300, spindle: 8000 },
    { id: "b", name: "Finish", strategy: "parallel", toolId: toolId("ball"), stepover: 1, pointSpacing: 0.5, feed: 600, spindle: 10000, axis: { mode: "normal" } },
    { id: "c", name: "Drill", strategy: "drilling", toolId: toolId("drill"), holes: "0 0 6", cycle: "peck", peck: 2, feed: 100, spindle: 2000 },
  ];
  project = await ok("PUT", `/api/projects/${context.id}`, project);
  // Nothing yet.
  assert.equal((await call("GET", `/api/projects/${context.id}/operations/0/path`)).status, 404);
  assert.equal((await call("GET", `/api/projects/${context.id}/program`)).status, 404);
  const job = await ok("POST", `/api/projects/${context.id}/generate`, { index: "all" });
  const done = await settle(job);
  assert.equal(done.progress, 1);
  project = await ok("GET", `/api/projects/${context.id}`);
  assert.deepEqual(project.operations.map((operation) => operation.state), ["ready", "ready", "ready"]);
  for (const operation of project.operations) {
    // Drilling is four moves a hole.
    assert.ok(operation.stats.points > (operation.strategy === "drilling" ? 3 : 10), `${operation.name} points`);
    assert.ok(operation.generatedAt);
    assert.deepEqual(operation.letters, ["B", "C"]);
    assert.ok(operation.workpiece.stock);
  }
  // Settings come back with their defaults filled in.
  assert.equal(project.operations[0].axis.mode, "vertical");
  close(project.operations[1].plunge, 200);
  // Drilling kept its cycles for the post.
  assert.equal(project.operations[2].cycles.length, 1);
  assert.equal(project.operations[2].cycles[0].code, "G83");
  assert.deepEqual(project.operations[2].holes, [{ x: 0, y: 0, depth: 6 }]);
  // The hole starts at the top of the dome, 20 up, and goes 6 down.
  close(project.operations[2].cycles[0].r, 21);
  close(project.operations[2].cycles[0].z, 14);

  const path = await ok("GET", `/api/projects/${context.id}/operations/1/path`);
  assert.equal(path.length % 40, 0);
  assert.equal(path.length / 40, project.operations[1].stats.points);

  // The stock as cells as the operation left it, for the viewer's simulation.
  const solid = await ok("GET", `/api/projects/${context.id}/operations/1/solid`);
  assert.ok(solid.nx > 1 && solid.ny > 1 && solid.nz > 1, `${solid.nx} x ${solid.ny} x ${solid.nz}`);
  assert.equal(Buffer.from(solid.cells, "base64").length, solid.nx * solid.ny * solid.nz);

  const gcode = await ok("GET", `/api/projects/${context.id}/operations/2/gcode`);
  assert.match(gcode, /G98 G83 X0\.000 Y0\.000 Z14.000 R21.000 Q2.000 F100\.000/);
  assert.match(gcode, /^G80$/m);

  const posted = await runJob(`/api/projects/${context.id}/post`, {});
  assert.equal(posted.state, "done");
  const program = await ok("GET", `/api/projects/${context.id}/program`);
  const lines = program.split("\n");
  assert.match(lines[0], /\(Dome on dome\.stl\)/);
  assert.ok(lines.includes("G43.4 H2"), "roughing with a flat end mill");
  assert.ok(lines.includes("G43.4 H1"), "finishing under TCP");
  assert.ok(lines.includes("G43 H6"), "drilling under plain length compensation");
  assert.ok(lines.includes("G98 G83 X0.000 Y0.000 Z14.000 R21.000 Q2.000 F100.000"));
  assert.ok(lines.includes("M30"));
  project = await ok("GET", `/api/projects/${context.id}`);
  assert.ok(Array.isArray(project.warnings));
  assert.ok(project.postedAt);
  close(program.length, (await ok("GET", `/api/projects/${context.id}/program`)).length);
});

test("one operation on its own, and from there down", async () => {
  let project = await ok("GET", `/api/projects/${context.id}`);
  project.operations[0].stepdown = 3;
  project = await ok("PUT", `/api/projects/${context.id}`, project);
  // Marked out of date by hand, as the page does.
  project.operations[0].state = "stale";
  project.operations[1].state = "stale";
  project.operations[2].state = "stale";
  await ok("PUT", `/api/projects/${context.id}`, project);
  // Generating the last one alone needs the stock the second left.
  const alone = await ok("POST", `/api/projects/${context.id}/generate`, { index: 2 });
  const failed = await settle(alone).catch((error) => error);
  assert.match(failed.message, /Generate "Rough" first/);
  // Refused before anything ran, so nothing changed.
  const state = await ok("GET", `/api/projects/${context.id}`);
  assert.equal(state.operations[2].state, "stale");
  assert.equal(state.operations[2].error, null);
  // From the second down brings the last two up to date.
  await runJob(`/api/projects/${context.id}/generate`, { index: 1, onward: true });
  project = await ok("GET", `/api/projects/${context.id}`);
  assert.deepEqual(project.operations.map((operation) => operation.state), ["stale", "ready", "ready"]);
  assert.equal(project.operations[2].error, null);
  // "all" starts at the first one out of date and leaves the rest.
  await runJob(`/api/projects/${context.id}/generate`, { index: "all" });
  assert.deepEqual((await ok("GET", `/api/projects/${context.id}`)).operations.map((operation) => operation.state), ["ready", "ready", "ready"]);
});

test("a toolpath is cleared, one operation's or every one's", async () => {
  // One operation: its result goes, the ones after it go out of date, the
  // posted program goes with them.
  const missing = await ok("POST", `/api/projects/${context.id}/clear`, { index: 7 });
  assert.match(String(await settle(missing).catch((error) => error)), /No such operation/);
  await runJob(`/api/projects/${context.id}/clear`, { index: 1 });
  let project = await ok("GET", `/api/projects/${context.id}`);
  assert.deepEqual(project.operations.map((operation) => operation.state), ["ready", "new", "stale"]);
  for (const key of ["letters", "stats", "info", "warnings", "workpiece", "cycles", "generatedAt", "error"]) assert.equal(key in project.operations[1], false, key);
  assert.equal(project.postedAt, undefined);
  assert.equal((await call("GET", `/api/projects/${context.id}/operations/1/path`)).status, 404);
  assert.equal((await call("GET", `/api/projects/${context.id}/operations/1/gcode`)).status, 404);
  assert.equal((await call("GET", `/api/projects/${context.id}/program`)).status, 404);
  // Its settings stay.
  assert.equal(project.operations[1].strategy, "parallel");
  assert.equal(project.operations[1].stepover, 1);
  // Everything, and what was cleared comes back the same.
  await runJob(`/api/projects/${context.id}/clear`, {});
  project = await ok("GET", `/api/projects/${context.id}`);
  assert.deepEqual(project.operations.map((operation) => operation.state), ["new", "new", "new"]);
  assert.equal((await call("GET", `/api/projects/${context.id}/operations/0/path`)).status, 404);
  await runJob(`/api/projects/${context.id}/generate`, { index: "all" });
  await runJob(`/api/projects/${context.id}/post`, {});
  assert.deepEqual((await ok("GET", `/api/projects/${context.id}`)).operations.map((operation) => operation.state), ["ready", "ready", "ready"]);
});

test("starting a new generate cancels an in-flight or queued generate for the same project", async () => {
  const first = await ok("POST", `/api/projects/${context.id}/generate`, { index: 0 });
  const second = await ok("POST", `/api/projects/${context.id}/generate`, { index: 0 });
  // Poll until both settle.
  const wait = async (id) => {
    for (let i = 0; i < 1200; i += 1) {
      const job = await ok("GET", `/api/jobs/${id}`);
      if (job.state === "done" || job.state === "cancelled" || job.state === "error") return job;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`job ${id} timed out`);
  };
  const [r1, r2] = await Promise.all([wait(first.id), wait(second.id)]);
  assert.equal(r1.state, "cancelled", `first job should be cancelled, got ${r1.state}`);
  assert.equal(r2.state, "done", `second job should succeed, got ${r2.state}`);
});

test("a project is saved as one file and opened again, whole", async () => {
  const octets = { "Content-Type": "application/octet-stream" };
  const saved = await call("GET", `/api/projects/${context.id}/file`);
  assert.equal(saved.status, 200);
  assert.match(saved.headers.get("content-disposition"), /Dome\.facam/);
  const machines = (await ok("GET", "/api/machines")).length;
  const tools = (await ok("GET", "/api/tools")).length;

  // Not a project file: refused, and nothing left behind.
  const refused = await call("POST", "/api/projects/import", Buffer.from("not a project"), octets);
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /not a project file/);
  assert.equal((await call("GET", "/api/projects/not%20a%20project/file")).status, 400);

  const opened = await ok("POST", "/api/projects/import", saved.data, octets);
  const copy = opened.project;
  assert.notEqual(copy.id, context.id);
  assert.equal(copy.name, "Dome");
  assert.equal(copy.setup.origin, "stock-center-bottom");
  // The machine and the tools were all here already, so nothing was brought.
  assert.deepEqual(opened.notes, []);
  assert.equal((await ok("GET", "/api/machines")).length, machines);
  assert.equal((await ok("GET", "/api/tools")).length, tools);
  // The same model, toolpaths and program as the first, byte for byte.
  assert.deepEqual(copy.operations.map((operation) => [operation.name, operation.state, operation.toolId]), [["Rough", "ready", "flat10"], ["Finish", "ready", "ball6"], ["Drill", "ready", "drill6"]]);
  assert.deepEqual(await ok("GET", `/api/projects/${copy.id}/model`), await ok("GET", `/api/projects/${context.id}/model`));
  for (const at of [0, 1, 2]) assert.deepEqual(await ok("GET", `/api/projects/${copy.id}/operations/${at}/path`), await ok("GET", `/api/projects/${context.id}/operations/${at}/path`));
  assert.equal(await ok("GET", `/api/projects/${copy.id}/program`), await ok("GET", `/api/projects/${context.id}/program`));
  // The copy stands on its own: its toolpaths and its program post again.
  await runJob(`/api/projects/${copy.id}/post`, {});
  assert.equal((await ok("GET", "/api/projects")).filter((item) => item.name === "Dome").length, 2);
  await ok("DELETE", `/api/projects/${copy.id}`);
});

// The saved file with one field of its head changed, packed as before.
function repack(file, change) {
  const raw = gunzipSync(file);
  const length = raw.readUInt32LE(5);
  const head = JSON.parse(raw.toString("utf8", 9, 9 + length));
  change(head);
  const json = Buffer.from(JSON.stringify(head));
  const prefix = Buffer.alloc(9);
  prefix.write("FACAM", 0, "ascii");
  prefix.writeUInt32LE(json.length, 5);
  return gzipSync(Buffer.concat([prefix, json, raw.subarray(9 + length)]));
}

test("a file saved by another version of the program opens without its toolpaths", async () => {
  const file = repack((await call("GET", `/api/projects/${context.id}/file`)).data, (head) => {
    head.version = head.version + 1;
  });
  const { project } = await ok("POST", "/api/projects/import", file, { "Content-Type": "application/octet-stream" });
  assert.equal(project.model.name, "dome.stl");
  assert.deepEqual(project.operations.map((operation) => operation.state), ["stale", "stale", "stale"]);
  assert.equal((await call("GET", `/api/projects/${project.id}/operations/0/path`)).status, 404);
  assert.equal((await call("GET", `/api/projects/${project.id}/program`)).status, 404);
  // Everything it needs is there: they generate again from the model.
  await runJob(`/api/projects/${project.id}/generate`, { index: "all" });
  assert.deepEqual((await ok("GET", `/api/projects/${project.id}`)).operations.map((operation) => operation.state), ["ready", "ready", "ready"]);
  await ok("DELETE", `/api/projects/${project.id}`);
});

test("a project file brings its machine and its tools to a computer without them", async () => {
  const machine = { ...(await ok("GET", "/api/machines"))[0], id: "another-mill", name: "Another mill" };
  const custom = { id: "tool-custom", number: 2, name: "Custom 8 mm", type: "flat", diameter: 8, flute: 20 };
  const fresh = { id: "tool-fresh", number: 31, name: "Fresh 3 mm", type: "ball", diameter: 3, flute: 12 };
  const bent = { id: "tool-bent", number: 32, name: "Bent", type: "ball", diameter: 3, flute: 1 };
  const project = { id: "zzzz9999", name: "From elsewhere", createdAt: "2026-12-01T00:00:00.000Z", machineId: machine.id, model: null, setup: { origin: "stock-center-bottom" }, operations: [] };
  const file = await packBundle({ project, machine, tools: [custom, fresh, bent], files: [] });
  const machines = (await ok("GET", "/api/machines")).length;
  const tools = await ok("GET", "/api/tools");
  const opened = await ok("POST", "/api/projects/import", file, { "Content-Type": "application/octet-stream" });
  assert.equal(opened.project.machineId, "another-mill");
  assert.equal((await ok("GET", "/api/machines")).length, machines + 1);
  const after = await ok("GET", "/api/tools");
  assert.equal(after.length, tools.length + 2);
  // T2 is the 10 mm flat here: the custom tool takes the next free number.
  const brought = after.find((tool) => tool.id === "tool-custom");
  assert.equal(brought.number, Math.max(...tools.map((tool) => Number(tool.number))) + 1);
  assert.equal(after.find((tool) => tool.id === "tool-fresh").number, 31);
  assert.equal(after.some((tool) => tool.id === "tool-bent"), false);
  assert.match(opened.notes.join(" "), /Its machine, Another mill, was added/);
  assert.match(opened.notes.join(" "), /Its tool, Custom 8 mm, is T\d+ here/);
  assert.match(opened.notes.join(" "), /Its tools .* were added/);
  assert.match(opened.notes.join(" "), /Its tool, Bent, could not be brought across/);
  // Put the library back for the tests that follow.
  await ok("PUT", "/api/tools", tools);
  await ok("DELETE", `/api/projects/${opened.project.id}`);
});

test("a setting that cannot be used fails the job with the reason", async () => {
  const project = await ok("GET", `/api/projects/${context.id}`);
  project.operations[1].stepover = 0;
  // The page marks what a change touches.
  project.operations[1].state = "stale";
  await ok("PUT", `/api/projects/${context.id}`, project);
  // "all" runs from the first out of date and stops where the setting fails.
  const job = await ok("POST", `/api/projects/${context.id}/generate`, { index: "all" });
  const failed = await settle(job).catch((error) => error);
  assert.match(failed.message, /cannot be below/);
  const after = await ok("GET", `/api/projects/${context.id}`);
  assert.equal(after.operations[0].state, "ready");
  assert.equal(after.operations[1].state, "error");
  assert.match(after.operations[1].error, /cannot be below/);
  assert.match(context.log, /Job \d+ \(generate\) failed/, "failures reach the console");
});

test("jobs are listed and a queued one can be cancelled", async () => {
  const list = await ok("GET", "/api/jobs");
  assert.ok(list.length >= 4);
  assert.ok(list.some((job) => job.state === "done"));
  const cancelled = await ok("DELETE", `/api/jobs/${list[0].id}`);
  assert.ok(["done", "error"].includes(cancelled.state));
  assert.equal((await call("GET", "/api/jobs/nope")).status, 404);
});

test("requests that make no sense are refused", async () => {
  assert.equal((await call("POST", "/api/machines/check", { no: "list" })).status, 400);
  assert.equal((await call("POST", "/api/projects/nope/generate", {})).status, 404);
  assert.ok([400, 404].includes((await call("GET", "/api/projects/not%20a%20name/setup")).status));
  // A route that reads a body, sent something that is not JSON.
  assert.equal((await call("PUT", `/api/projects/${context.id}`, "not json")).status, 400);
  assert.equal((await call("POST", "/api/nothing", {})).status, 404);
  assert.equal((await call("DELETE", "/app.js")).status, 405);
});

test("a project is deleted with everything in it", async () => {
  assert.deepEqual(await ok("DELETE", `/api/projects/${context.id}`), { ok: true });
  assert.equal((await call("GET", `/api/projects/${context.id}`)).status, 404);
  assert.equal((await ok("GET", "/api/projects")).some((item) => item.id === context.id), false);
});

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-6, `expected ${expected}, got ${actual}`);
}
