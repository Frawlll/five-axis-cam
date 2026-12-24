// The machine's own CAD model for the viewer: a STEP file of the whole
// machine cut into the groups that move together, written as
// data/machine-models/<machine id>.json and .bin.
//
//   npm install --no-save occt-import-js
//   node tools/import-machine.mjs bc-trunnion
//
// data/machine-models/<machine id>.parts.json says which file to read and
// which part goes where: the first rule that matches a part takes it, by
// its top assembly, its name and the centre of its box (millimetres, in the
// STEP's own coordinates). Groups:
//   bed     still: the frame, the gantry
//   x       moves with X only
//   y       moves with X and Y: the table and the trunnion's frame
//   b       turns with the first table rotary as well (the cradle)
//   c       turns with the second too (the chuck, its jaws)
//   spindle moves with the tool, and turns with it
//   zslide  moves with the tool in the machine view only
// Reading a large STEP takes minutes; --cache <file> keeps the tessellation
// so the rules can be changed and the import run again quickly.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args.splice(at, 2)[1] : null;
};
const cache = option("--cache");
const id = args[0];
if (!id) {
  console.error("Usage: node tools/import-machine.mjs <machine id> [--cache tessellation.json]");
  process.exit(1);
}
const folder = join(root, "data", "machine-models");
const config = JSON.parse(readFileSync(join(folder, `${id}.parts.json`), "utf8"));
const GROUPS = ["bed", "x", "y", "b", "c", "spindle", "zslide"];
const COLOURS = { bed: [0.33, 0.36, 0.41], x: [0.45, 0.48, 0.53], y: [0.6, 0.63, 0.68], b: [0.7, 0.72, 0.76], c: [0.78, 0.8, 0.83], spindle: [0.82, 0.84, 0.87], zslide: [0.45, 0.48, 0.53] };

async function tessellate(file) {
  let occt;
  try {
    occt = await (await import("occt-import-js")).default();
  } catch {
    console.error("Reading STEP needs occt-import-js: npm install --no-save occt-import-js");
    process.exit(1);
  }
  console.log(`Reading ${file} ...`);
  const result = occt.ReadStepFile(new Uint8Array(readFileSync(file)), {
    linearUnit: "millimeter",
    linearDeflectionType: "bounding_box_ratio",
    linearDeflection: 0.001,
    angularDeflection: 0.5,
  });
  if (!result.success) throw new Error("The STEP file could not be read.");
  // Each mesh with the top assembly it belongs to: a child of the machine,
  // under any wrappers with only one child.
  let product = result.root;
  while (product.children.length === 1 && !product.meshes.length) product = product.children[0];
  const assembly = [];
  const mark = (node, name) => {
    for (const index of node.meshes) assembly[index] = name;
    for (const child of node.children) mark(child, name);
  };
  for (const index of product.meshes) assembly[index] = product.name;
  for (const child of product.children) mark(child, child.name);
  return result.meshes.map((mesh, index) => ({
    name: mesh.name || "",
    assembly: assembly[index] || "",
    color: mesh.color || null,
    position: Array.from(mesh.attributes.position.array),
    index: Array.from(mesh.index.array),
  }));
}

const box = (position) => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < position.length; k += 3) {
    for (let a = 0; a < 3; a += 1) {
      min[a] = Math.min(min[a], position[k + a]);
      max[a] = Math.max(max[a], position[k + a]);
    }
  }
  return { min, max, centre: min.map((value, a) => (value + max[a]) / 2) };
};

let meshes;
if (cache && existsSync(cache)) meshes = JSON.parse(readFileSync(cache, "utf8"));
else {
  meshes = await tessellate(resolve(root, config.step));
  if (cache) writeFileSync(cache, JSON.stringify(meshes));
}
for (const mesh of meshes) Object.assign(mesh, box(mesh.position));

const named = (pattern) => {
  const found = meshes.filter((mesh) => mesh.name === pattern);
  if (!found.length) throw new Error(`No part named "${pattern}" in the STEP file.`);
  return found;
};
// The pivot: where the first rotary's axis (through its shafts, level with
// the second's) meets the second's (through the chuck).
const shafts = config.pivot.b.flatMap(named);
const chuck = named(config.pivot.c)[0];
const pivot = [chuck.centre[0], chuck.centre[1], shafts.reduce((sum, mesh) => sum + mesh.centre[2], 0) / shafts.length];
// The spindle: on the collet's axis, its nose level with the collet's face.
const collet = typeof config.spindle === "string"
  ? named(config.spindle)[0]
  : meshes.filter((mesh) => new RegExp(config.spindle.assembly).test(mesh.assembly)).sort((a, b) => a.min[2] - b.min[2])[0];
if (!collet) throw new Error("No spindle collet found in the STEP file.");
const spindle = [collet.centre[0], collet.centre[1], collet.min[2]];

const drop = new RegExp(config.drop);
const rules = config.rules.map((rule) => ({ ...rule, assembly: new RegExp(rule.assembly || ""), name: new RegExp(rule.name || "") }));
const inside = (rule, centre) => [0, 1, 2].every((a) => (rule.min?.[a] ?? -Infinity) <= centre[a] && centre[a] <= (rule.max?.[a] ?? Infinity));
const jaws = new RegExp(config.jaws);

// A part of many triangles (ball screws, threads) made lighter: its corners
// gathered to a grid of `cell` millimetres, the triangles that close up dropped.
const CELL = Number(config.cell) || 1;
const HEAVY = Number(config.heavy) || 10000;
function simplify(mesh) {
  const map = new Map();
  const position = [];
  const remap = new Int32Array(mesh.position.length / 3);
  for (let k = 0; k < mesh.position.length; k += 3) {
    const key = `${Math.round(mesh.position[k] / CELL)},${Math.round(mesh.position[k + 1] / CELL)},${Math.round(mesh.position[k + 2] / CELL)}`;
    let at = map.get(key);
    if (at === undefined) {
      at = position.length / 3;
      map.set(key, at);
      position.push(mesh.position[k], mesh.position[k + 1], mesh.position[k + 2]);
    }
    remap[k / 3] = at;
  }
  const index = [];
  for (let k = 0; k < mesh.index.length; k += 3) {
    const [a, b, c] = [remap[mesh.index[k]], remap[mesh.index[k + 1]], remap[mesh.index[k + 2]]];
    if (a !== b && b !== c && a !== c) index.push(a, b, c);
  }
  return { position, index };
}

// Parts by group and colour, each jaw on its own so it can close on the stock.
// Simplified parts are kept apart: their corners are shared across edges, so
// they are drawn flat.
const parts = new Map();
const unplaced = new Set();
for (const mesh of meshes) {
  if (drop.test(mesh.name)) continue;
  const rule = rules.find((item) => item.assembly.test(mesh.assembly) && item.name.test(mesh.name) && inside(item, mesh.centre));
  if (!rule) {
    unplaced.add(`${mesh.assembly} :: ${mesh.name}`);
    continue;
  }
  const group = rule.group;
  if (!GROUPS.includes(group)) throw new Error(`Unknown group "${group}".`);
  const jaw = group === "c" && jaws.test(mesh.name);
  const flat = mesh.index.length / 3 > HEAVY;
  const shape = flat ? simplify(mesh) : mesh;
  const colour = mesh.color || COLOURS[group];
  const key = jaw ? `jaw ${parts.size}` : `${group} ${colour.join(",")}${flat ? " flat" : ""}`;
  if (!parts.has(key)) parts.set(key, { group, name: jaw ? mesh.name : group, colour, flat, position: [], index: [], jaw });
  const part = parts.get(key);
  // Table groups about the pivot; the spindle's about its nose.
  const origin = group === "spindle" || group === "zslide" ? spindle : pivot;
  const base = part.position.length / 3;
  for (let k = 0; k < shape.position.length; k += 3) part.position.push(shape.position[k] - origin[0], shape.position[k + 1] - origin[1], shape.position[k + 2] - origin[2]);
  for (const vertex of shape.index) part.index.push(base + vertex);
}
if (unplaced.size) {
  console.error(`No rule places these parts:\n  ${[...unplaced].join("\n  ")}`);
  process.exit(1);
}

// A jaw closes along the line from the chuck's axis through its middle; it
// grips at its nearest point to the axis.
for (const part of parts.values()) {
  if (!part.jaw) continue;
  let inner = Infinity;
  let x = 0;
  let y = 0;
  const count = part.position.length / 3;
  for (let k = 0; k < part.position.length; k += 3) {
    inner = Math.min(inner, Math.hypot(part.position[k], part.position[k + 1]));
    x += part.position[k] / count;
    y += part.position[k + 1] / count;
  }
  const length = Math.hypot(x, y) || 1;
  part.jaw = { direction: [x / length, y / length], inner };
}

// One buffer: every part's positions (float32) then its indices (uint32).
const list = [...parts.values()];
const bytes = list.reduce((sum, part) => sum + part.position.length * 4 + part.index.length * 4, 0);
const buffer = Buffer.alloc(bytes);
let offset = 0;
const manifest = {
  source: config.step,
  // The STEP's coordinates of the pivot and the spindle's nose; the parts
  // are stored about them.
  pivot,
  spindle,
  parts: [],
};
let triangles = 0;
for (const part of list) {
  const positionOffset = offset;
  for (const value of part.position) offset = buffer.writeFloatLE(value, offset);
  const indexOffset = offset;
  for (const value of part.index) offset = buffer.writeUInt32LE(value, offset);
  triangles += part.index.length / 3;
  manifest.parts.push({
    group: part.group,
    name: part.name,
    colour: part.colour.map((value) => Math.round(value * 1000) / 1000),
    ...(part.flat ? { flat: true } : {}),
    positionOffset,
    vertices: part.position.length / 3,
    indexOffset,
    indices: part.index.length,
    ...(part.jaw ? { jaw: part.jaw } : {}),
  });
}
writeFileSync(join(folder, `${id}.bin`), buffer);
writeFileSync(join(folder, `${id}.json`), JSON.stringify(manifest, null, 1));
const fmt = (point) => point.map((value) => value.toFixed(2)).join(", ");
console.log(`${list.length} parts, ${triangles.toLocaleString("en-US")} triangles, ${(bytes / 1048576).toFixed(1)} MB.`);
console.log(`Pivot at ${fmt(pivot)}; spindle nose at ${fmt(spindle)} in the STEP's coordinates.`);
for (const group of GROUPS) console.log(`  ${group}: ${manifest.parts.filter((part) => part.group === group).reduce((sum, part) => sum + part.indices / 3, 0).toLocaleString("en-US")} triangles`);
