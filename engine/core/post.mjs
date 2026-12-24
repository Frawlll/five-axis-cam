// G-code. The default dialect is the one the earlier program wrote for the
// BC trunnion: explicit words on every line, TCP with G43.4, and it adds
// what that one lacked: machine coordinates when the control has no TCP,
// inverse time feeds, drilling cycles and travel checks.

import { carried, normalizeMachine, rotaryTime, toMachine, travelReport } from "./machine.mjs";
import { inMachine, normalizeTool, toolLength } from "./tool.mjs";
import { MOVE, formatTime } from "./path.mjs";

const COOLANT = { flood: ["M8", "M9"], mist: ["M7", "M9"], air: ["M7", "M9"], off: [null, null] };

function number(value, name) {
  const out = Number(value);
  if (!Number.isFinite(out)) throw new Error(`${name} must be a number.`);
  return out;
}

export function postOptions(machine, operation = {}) {
  const post = machine.post || {};
  const decimals = Math.min(5, Math.max(0, Math.round(number(post.decimals ?? 3, "Post decimals"))));
  return {
    decimals,
    rtcp: machine.rtcp !== false,
    inverseTime: post.inverseTime === true || operation.inverseTime === true,
    modal: post.modal === true,
    lineNumbers: post.lineNumbers === true,
    programNumber: Math.max(1, Math.min(9999, Math.round(number(post.programNumber ?? 1, "Program number")))),
    workOffset: Math.min(59, Math.max(54, Math.round(number(post.workOffset ?? 54, "Work offset")))),
    coolant: ["flood", "mist", "air", "off"].includes(post.coolant) ? post.coolant : "off",
    returnHome: post.returnHome === true,
    cycles: post.cycles !== false,
    safety: post.safetyBlock !== false,
  };
}

const fmt = (value, decimals) => (Math.abs(value) < 0.5 * 10 ** -decimals ? 0 : value).toFixed(decimals);
const nearZero = (value) => Math.abs(value) < 1e-6;

// N numbers on every program line; comments are left alone.
function numberLines(lines) {
  let count = 0;
  return lines.map((line) => (line.startsWith("(") || !line ? line : `N${++count} ${line}`));
}

// A peck cycle as plain moves, for holes the control cannot run as a cycle
// (the part is turned, so TCP is active). `top` is the height feed starts.
function peckMoves(cycle, top, d, feed) {
  const total = top - cycle.z;
  const q = Math.min(cycle.q, total);
  const lines = [];
  let depth = q;
  lines.push(`G1 Z${fmt(top - depth, d)} F${fmt(feed, d)}`);
  const chip = cycle.code === "G73";
  while (depth < total - 1e-6) {
    const next = Math.min(depth + q, total);
    if (chip) {
      lines.push(`G0 Z${fmt(top - depth + 0.3, d)}`);
      lines.push(`G0 Z${fmt(top - depth, d)}`);
    } else {
      lines.push(`G0 Z${fmt(top, d)}`);
      lines.push(`G0 Z${fmt(top - depth + 0.3, d)}`);
    }
    lines.push(`G1 Z${fmt(top - next, d)}`);
    depth = next;
  }
  return lines;
}

// One operation as G-code lines, without the program header or footer. The
// tool is normalised as the generator normalises it, so what is posted is
// checked against the same tool, holder included.
export function postOperation(toolpath, { machine: machineInput, tool: toolInput, operation, setup }) {
  const machine = normalizeMachine(machineInput, setup);
  const tool = inMachine(normalizeTool(toolInput), machine);
  const options = postOptions(machine, operation);
  const d = options.decimals;
  const lines = [];
  const warnings = [];
  const rotaryLetters = machine.chain.map((rotary) => rotary.letter).sort();
  const comment = (text) => lines.push(`(${text})`);
  comment(toolpath.meta.name || operation.name || "operation");
  comment(`tool ${tool.number}: ${tool.name}, flute ${tool.flute} mm, tip to collet ${tool.stickout} mm`);
  if (setup) {
    comment(`stock to leave radial ${Math.max(setup.radialLeave || 0, Number(operation.stockLeave) || 0).toFixed(3)} axial ${Math.max(setup.axialLeave || 0, Number(operation.axialLeave) || 0).toFixed(3)}`);
    comment(`stock X${setup.stock.min[0].toFixed(3)}..${setup.stock.max[0].toFixed(3)} Y${setup.stock.min[1].toFixed(3)}..${setup.stock.max[1].toFixed(3)} Z${setup.stock.min[2].toFixed(3)}..${setup.stock.max[2].toFixed(3)}`);
  }
  if (machine.table.length) comment(`pivot in work coordinates X${machine.pivot[0].toFixed(3)} Y${machine.pivot[1].toFixed(3)} Z${machine.pivot[2].toFixed(3)}`);
  // The linear travels are checked where the linear axes carry the tool.
  const length = toolLength(tool);
  comment(machine.head.length ? "travels checked at the head centre" : `travels checked at the spindle nose, ${(Number.isFinite(length) ? length : 0).toFixed(1)} mm above the tool tip`);
  // Drilling on an untilted part runs plain cycles, which need ordinary
  // length compensation; the program writes G43 rather than G43.4 for it.
  const plain = toolpath.points.some((point) => point.cycle) && toolpath.points.every((point) => Object.values(point.angles || {}).every(nearZero));
  comment(plain ? "G43: X Y Z are the tool tip in work coordinates at zero angles" : options.rtcp ? "TCP: X Y Z are the tool tip in work coordinates" : "no TCP: X Y Z are machine coordinates of the tool tip");
  comment(options.inverseTime ? "G93 inverse time feeds" : "G94 feeds in mm/min, limited by the rotary rates");
  lines.push(options.inverseTime ? "G93" : "G94");
  lines.push(`F${fmt(operation.feed, d)}`);

  const previous = { X: null, Y: null, Z: null, B: null, C: null, A: null, F: null };
  let time = 0;
  let last = null;
  let lastAngles = null;
  let skipRetract = false;
  let warnedTurned = false;
  const machinePoints = [];
  for (const point of toolpath.points) {
    // After a drilling cycle the control has already brought the tool back out.
    if (skipRetract) {
      skipRetract = false;
      if (point.move === MOVE.RAPID && last && nearZero(point.x - last.x) && nearZero(point.y - last.y)) {
        last = point;
        lastAngles = point.angles;
        continue;
      }
    }
    const tip = [point.x, point.y, point.z];
    const position = options.rtcp ? tip : toMachine(machine, tip, point.angles);
    machinePoints.push(carried(machine, tip, point.angles, length));
    // A drilling hole: a canned cycle when the control can run one, else the
    // same cuts as plain moves (TCP is active, so cycles are not allowed).
    if (point.cycle) {
      const cycle = point.cycle;
      const feed = cycle.feed > 0 ? cycle.feed : point.feed;
      const turned = Object.values(point.angles || {}).some((value) => !nearZero(value));
      const canned = options.cycles && !turned;
      previous.X = position[0];
      previous.Y = position[1];
      if (last) time += (Math.max(0, last.z - cycle.z) / Math.max(1, feed)) + (Math.max(0, cycle.z - cycle.r) / machine.rapidFeed);
      if (turned && !warnedTurned) {
        warnedTurned = true;
        warnings.push("Holes on turned positions are cut with plain moves; a control that cannot peck there needs these holes untilted.");
      }
      if (canned) {
        const words = [`G98 ${cycle.code}`, `X${fmt(position[0], d)}`, `Y${fmt(position[1], d)}`, `Z${fmt(cycle.z, d)}`, `R${fmt(cycle.r, d)}`];
        if (cycle.q > 0) words.push(`Q${fmt(cycle.q, d)}`);
        if (cycle.p > 0) words.push(`P${fmt(cycle.p, 3)}`);
        words.push(`F${fmt(feed, d)}`);
        lines.push(words.join(" "));
        lines.push("G80");
        previous.Z = cycle.r;
        skipRetract = true;
      } else if (cycle.q > 0 && last) {
        lines.push(...peckMoves(cycle, last.z, d, feed));
      } else {
        lines.push(`G1 X${fmt(position[0], d)} Y${fmt(position[1], d)} Z${fmt(position[2], d)} F${fmt(feed, d)}`);
      }
      last = point;
      lastAngles = point.angles;
      continue;
    }
    const wordList = [];
    const push = (letter, value) => {
      if (options.modal && previous[letter] !== null && Math.abs(previous[letter] - value) < 0.5 * 10 ** -d) return;
      wordList.push(`${letter}${fmt(value, d)}`);
      previous[letter] = value;
    };
    push("X", position[0]);
    push("Y", position[1]);
    push("Z", position[2]);
    for (const letter of rotaryLetters) push(letter, point.angles[letter] || 0);
    let feed = point.feed;
    if (last && point.move !== MOVE.RAPID) {
      const length = Math.hypot(point.x - last.x, point.y - last.y, point.z - last.z);
      const turning = rotaryTime(machine, lastAngles, point.angles);
      const minutes = Math.max(length / Math.max(1, point.feed), turning);
      time += minutes;
      if (options.inverseTime) feed = minutes > 0 ? Math.min(99999, 1 / minutes) : point.feed;
    } else if (last) {
      time += Math.hypot(point.x - last.x, point.y - last.y, point.z - last.z) / machine.rapidFeed;
    }
    if (point.move === MOVE.RAPID) {
      lines.push(`G0 ${wordList.join(" ")}`);
    } else {
      if (point.unreachable) warnings.push(`A pose at X${fmt(point.x, 3)} Y${fmt(point.y, 3)} needs ${point.violation.toFixed(2)} degrees more rotary travel than the machine has.`);
      lines.push(`G1 ${wordList.join(" ")} F${fmt(feed, options.inverseTime ? 2 : d)}`);
    }
    last = point;
    lastAngles = point.angles;
  }
  const report = travelReport(machine, machinePoints);
  for (const axis of ["X", "Y", "Z"]) {
    if (report.outside[axis]) warnings.push(`${report.outside[axis]} point${report.outside[axis] === 1 ? " leaves" : "s leave"} the ${axis} travel by up to ${report.worst[axis].toFixed(2)} mm.`);
  }
  if (warnings.length) {
    for (const warning of warnings.slice(0, 20)) comment(`WARNING: ${warning}`);
    if (warnings.length > 20) comment(`WARNING: and ${warnings.length - 20} more`);
  }
  comment(`cycle time about ${formatTime(time)}`);
  return { lines: options.lineNumbers ? numberLines(lines) : lines, time, warnings, report };
}

// A whole program: header, every operation with its tool change, footer.
export function postProgram({ operations, machine: machineInput, setup, project = {} }) {
  const machine = normalizeMachine(machineInput, setup);
  const options = postOptions(machine, operations[0] ? operations[0].operation : {});
  const lines = [];
  const warnings = [];
  let time = 0;
  lines.push(`(${project.name || "Five-axis program"}${project.modelName ? ` on ${project.modelName}` : ""})`);
  // Second line of every program, where it is read first: nothing from this
  // has been run on a machine.
  lines.push("(EXPERIMENTAL SOFTWARE: not proven on a machine)", "(Checked in simulation only. Prove out before the first cut.)");
  for (const entry of operations) {
    lines.push(`(${entry.operation.name}: ${entry.tool.name}, about ${formatTime(entry.result.stats.time)})`);
  }
  lines.push("G21", "G90");
  if (options.safety) lines.push("G17 G40 G49 G80");
  lines.push(`G${options.workOffset}`);
  const [coolantOn, coolantOff] = COOLANT[options.coolant];
  let currentTool = null;
  let last = null;
  let tcpOn = false;
  for (const entry of operations) {
    const tool = normalizeTool(entry.tool);
    const { operation, toolpath } = entry;
    // A drilling operation on an untilted part runs plain cycles, which need
    // ordinary length compensation rather than TCP.
    const plain = toolpath.points.some((point) => point.cycle) && toolpath.points.every((point) => Object.values(point.angles || {}).every(nearZero));
    const wantTcp = options.rtcp && machine.chain.length > 0 && !plain;
    if (tool.number !== currentTool) {
      if (last) {
        lines.push("G0 Z" + fmt(options.rtcp ? last.z : toMachine(machine, [last.x, last.y, last.z], last.angles)[2], options.decimals));
        lines.push("M5");
      }
      lines.push(`T${tool.number} M6`);
      currentTool = tool.number;
    }
    lines.push(`S${Math.round(Math.min(operation.spindle, machine.spindleMax))} M${operation.spindleDirection === "ccw" ? 4 : 3}`);
    if (coolantOn) lines.push(coolantOn);
    if (tcpOn && !wantTcp) lines.push("G49");
    if (wantTcp) lines.push(`G43.4 H${tool.offset || tool.number}`);
    else lines.push(`G43 H${tool.offset || tool.number}`);
    tcpOn = wantTcp;
    // The record, not the machine above, which already has the set-up's
    // pivot: postOperation places it for the set-up itself.
    const posted = postOperation(toolpath, { machine: machineInput, tool, operation, setup });
    // Not a spread: a whole-surface operation has more lines than fit on the stack at once.
    for (const line of posted.lines) lines.push(line);
    warnings.push(...posted.warnings.map((text) => `${operation.name}: ${text}`));
    time += posted.time;
    last = toolpath.points[toolpath.points.length - 1];
  }
  if (last) lines.push("G0 Z" + fmt(options.rtcp ? last.z : toMachine(machine, [last.x, last.y, last.z], last.angles)[2], options.decimals));
  if (tcpOn) lines.push("G49");
  if (coolantOff) lines.push(coolantOff);
  lines.push("M5");
  if (options.returnHome) lines.push("G28 G91 Z0", "G28 X Y");
  lines.push("M30");
  lines.push(`(total cycle time about ${formatTime(time)})`);
  return { text: (options.lineNumbers ? numberLines(lines) : lines).join("\n") + "\n", lines: lines.length, time, warnings };
}
