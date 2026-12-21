// A project as one file, to keep a copy of it somewhere of your own or to
// open it on another computer. The file is the project's folder as it was
// saved (model, toolpaths, stock maps, G-code) behind a short JSON head that
// also carries the machine and the tools the project uses, gzipped:
//
//   5 bytes  FACAM
//   u32      bytes of head
//   ...      head as JSON: format, version, savedAt, project, machine, tools, files
//   ...      each file of files, in order
//
// A file is picked by hand, so nothing in it is trusted: the head is checked
// before it is read and only the files a project folder can hold are taken.

import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { projectFileName } from "./store.mjs";

const zip = promisify(gzip);
const unzip = promisify(gunzip);

const FORMAT = "FACAM";
// Bumped when the files in a project folder change shape. A file saved by
// another version opens with its model and settings, without its toolpaths.
export const BUNDLE_VERSION = 1;
const HEAD = 9;
// More than the largest model unpacks to: no file is allowed to expand further.
const MAX_UNPACKED = 3 * 1024 * 1024 * 1024;

const damaged = (message) => Object.assign(new Error(message), { status: 400 });
const NOT_A_PROJECT = "That is not a project file saved by this program.";

export async function packBundle({ project, machine, tools, files }) {
  const head = Buffer.from(JSON.stringify({
    format: FORMAT,
    version: BUNDLE_VERSION,
    savedAt: new Date().toISOString(),
    project,
    machine: machine || null,
    tools: tools || [],
    files: files.map(({ name, data }) => ({ name, size: data.length })),
  }));
  const prefix = Buffer.alloc(HEAD);
  prefix.write(FORMAT, 0, "ascii");
  prefix.writeUInt32LE(head.length, 5);
  return zip(Buffer.concat([prefix, head, ...files.map((file) => file.data)]));
}

// The head's fields and the files by name, as slices of the unpacked bytes.
export async function unpackBundle(buffer) {
  if (!buffer.length) throw damaged(NOT_A_PROJECT);
  let raw;
  try {
    raw = await unzip(buffer, { maxOutputLength: MAX_UNPACKED });
  } catch (error) {
    if (error.code === "ERR_BUFFER_TOO_LARGE") throw damaged("The project file unpacks to more than this program can open.");
    // A gzip stream cut short says so; anything else is not one of these files.
    if (error.code === "Z_BUF_ERROR") throw damaged("The project file is damaged: it was not saved whole.");
    throw damaged(NOT_A_PROJECT);
  }
  const broken = () => damaged("The project file is damaged: it was not saved whole, or has been changed since.");
  if (raw.length < HEAD || raw.toString("ascii", 0, 5) !== FORMAT) throw damaged(NOT_A_PROJECT);
  const length = raw.readUInt32LE(5);
  if (length > raw.length - HEAD) throw broken();
  let head;
  try {
    head = JSON.parse(raw.toString("utf8", HEAD, HEAD + length));
  } catch {
    throw broken();
  }
  if (!head || head.format !== FORMAT || !Number.isInteger(head.version) || !head.project || typeof head.project !== "object" || !Array.isArray(head.project.operations)) throw broken();
  const files = new Map();
  let at = HEAD + length;
  for (const entry of Array.isArray(head.files) ? head.files : []) {
    if (!entry || typeof entry.name !== "string" || !projectFileName(entry.name) || !Number.isInteger(entry.size) || entry.size < 0 || entry.size > raw.length - at) throw broken();
    files.set(entry.name, raw.subarray(at, at + entry.size));
    at += entry.size;
  }
  if (at !== raw.length) throw broken();
  return { version: head.version, savedAt: head.savedAt, project: head.project, machine: head.machine, tools: head.tools, files };
}
