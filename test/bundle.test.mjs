// A project as one file: what it holds, and what it refuses.

import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { packBundle, unpackBundle, BUNDLE_VERSION } from "../server/bundle.mjs";

const project = {
  id: "abcd1234",
  name: "Dome",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
  machineId: "bc-trunnion",
  model: { name: "dome.stl", triangles: 2304 },
  setup: { origin: "stock-center-bottom" },
  operations: [{ id: "a", name: "Rough", strategy: "roughing", toolId: "flat10", state: "ready" }],
};
const files = [
  { name: "model-source.bin", data: Buffer.alloc(5000, 0x5a) },
  { name: "model-positions.bin", data: Buffer.from(Float32Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9).buffer) },
  { name: "model-normals.bin", data: Buffer.alloc(0) },
  { name: "op-000-path.bin", data: Buffer.alloc(400, 1) },
  { name: "program.nc", data: Buffer.from("G21 G90\nM30\n") },
];

test("a project file is gzipped, and unpacks to the head and every file as they went in", async () => {
  const file = await packBundle({ project, machine: { id: "bc-trunnion", name: "Trunnion" }, tools: [{ id: "flat10", name: "10 mm flat" }], files });
  assert.ok(file.length > 0);
  // A gzip stream, so anything can look inside it.
  assert.deepEqual([...file.subarray(0, 2)], [0x1f, 0x8b]);
  const bundle = await unpackBundle(file);
  assert.equal(bundle.version, BUNDLE_VERSION);
  assert.ok(Date.parse(bundle.savedAt));
  assert.deepEqual(bundle.project, project);
  assert.equal(bundle.machine.name, "Trunnion");
  assert.equal(bundle.tools[0].id, "flat10");
  assert.deepEqual([...bundle.files.keys()], files.map((item) => item.name));
  for (const { name, data } of files) assert.deepEqual(Buffer.from(bundle.files.get(name)), data);
});

// The file as the layout makes it, around a head of the test's choosing.
function container(head, extra = []) {
  const json = Buffer.from(JSON.stringify({ format: "FACAM", version: BUNDLE_VERSION, project, machine: null, tools: [], ...head }));
  const prefix = Buffer.alloc(9);
  prefix.write("FACAM", 0, "ascii");
  prefix.writeUInt32LE(json.length, 5);
  return gzipSync(Buffer.concat([prefix, json, ...extra]));
}

test("anything that is not a whole project file is refused as such", async () => {
  const refuse = async (buffer, pattern) => {
    await assert.rejects(unpackBundle(buffer), (error) => error.status === 400 && pattern.test(error.message));
  };
  await refuse(Buffer.from("not a project"), /not a project file/);
  await refuse(Buffer.alloc(0), /not a project file/);
  await refuse(gzipSync(Buffer.from("some other gzipped thing")), /not a project file/);
  await refuse(container({ project: { name: "no operations list" } }), /damaged/);
  await refuse(container({ files: [{ name: "project.json", size: 0 }] }), /damaged/);
  await refuse(container({ files: [{ name: "../machines.json", size: 0 }] }), /damaged/);
  await refuse(container({ files: [{ name: ["program.nc"], size: 0 }] }), /damaged/);
  await refuse(container({ files: [{ name: "program.nc", size: -1 }] }), /damaged/);
  await refuse(container({ files: [{ name: "program.nc", size: 8 }] }, [Buffer.alloc(4)]), /damaged/);
  await refuse(container({}, [Buffer.alloc(4)]), /damaged/);

  const file = await packBundle({ project, machine: null, tools: [], files });
  await refuse(file.subarray(0, file.length - 20), /not saved whole/);
  // One byte flipped in the middle fails the stream's own check.
  const changed = Buffer.from(file);
  changed[changed.length >> 1] ^= 0xff;
  await refuse(changed, /not a project file|not saved whole/);
});

test("a file with nothing in it is still a project", async () => {
  const bundle = await unpackBundle(container({ files: [] }));
  assert.equal(bundle.project.name, "Dome");
  assert.equal(bundle.files.size, 0);
  assert.equal(bundle.machine, null);
});
