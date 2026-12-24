// Machine kinematics: rotary chains on the table, on the head, or both.
//
// Table rotaries turn the workpiece. They are listed from the one bolted to
// the machine (order 1) outward to the one carrying the part, and share a
// pivot. A point p of the workpiece stands at machine coordinates
//   pivot + R1(-t1) ... Rn(-tn) (p - pivot)
// so the rotary nearest the machine turns last: on a trunnion the B on the
// table swings the C that sits on it. Head rotaries turn the tool; order 1
// is the one nearest the spindle column, and it turns the ones below it.
// Seen from the workpiece, the tool axis (machine +Z) is therefore
//   Rn(tn) ... R1(t1) H1(h1) ... Hm(hm) z
// with the table rotaries base first and the head rotaries column first. A
// trunnion with B carrying C gives the familiar
//   (sin B cos C, sin B sin C, cos B)
// The inverse problem only depends on that chain.
//
// Every limit comes from the machine record. Nothing here substitutes a
// default for a missing limit: a machine with gaps is reported, not guessed.

import { clamp, cross, deg, dot, normalize, rad, rotate, sub, unit } from "./vec.mjs";

export const STRUCTURES = ["table", "head", "mixed", "3-axis"];
const Z = [0, 0, 1];

// Limits stored for a rotary that can turn without end.
export const UNLIMITED = 99999;

export function defaultMachine() {
  return {
    id: "bc-trunnion",
    name: "BC trunnion",
    notes: "B is on the table and carries C. B swings it 90 degrees either way from zero, where the chuck jaws point straight up; C turns without end. Travels and rates are placeholders: replace them with the machine's.",
    structure: "table",
    rotaries: [
      { letter: "B", mount: "table", order: 1, axis: [0, 1, 0], min: -90, max: 90, maxRate: 1200 },
      { letter: "C", mount: "table", order: 2, axis: [0, 0, 1], min: -UNLIMITED, max: UNLIMITED, maxRate: 3600 },
    ],
    // Centre of the table rotaries in work coordinates at zero angles,
    // measured with the work zero on the jaw tips (pivotIn moves it for a
    // zero above them). The default puts it 51.35 mm below the jaw tips.
    pivot: [0, 0, -51.35],
    gaugeLength: 0,
    linear: {
      X: { min: -300, max: 300, maxFeed: 10000 },
      Y: { min: -200, max: 200, maxFeed: 10000 },
      Z: { min: -100, max: 250, maxFeed: 10000 },
    },
    maxFeed: 10000,
    rapidFeed: 20000,
    spindleMax: 12000,
    // The spindle nose above the collet: how far its face stands above the
    // top of the collet, and how wide it is. Left blank, the nose is not
    // drawn nor checked.
    spindleGap: 0,
    spindleDiameter: "",
    rtcp: true,
    // How far a rotary that turns without end may wind up, in degrees, before
    // the program brings it back near zero at a retract (emit.mjs): for
    // cables and coolant lines that cannot keep turning. 0 never brings it
    // back, for an axis with slip rings and nothing trailing.
    windup: 540,
    post: {
      decimals: 3,
      lineNumbers: false,
      programNumber: 1,
      safetyBlock: true,
      workOffset: 54,
      coolant: "off",
      modal: false,
      inverseTime: false,
      returnHome: false,
      cycles: true,
    },
  };
}

export function defaultMachines() {
  return [defaultMachine()];
}

const finite = (value) => Number.isFinite(Number(value));

function unitAxis(axis, name, issues) {
  const vector = Array.isArray(axis) && axis.length === 3 ? axis.map(Number) : null;
  if (!vector || !vector.every(Number.isFinite)) {
    issues.push(`${name} axis must be three numbers.`);
    return null;
  }
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (length < 1e-9) {
    issues.push(`${name} axis cannot be zero.`);
    return null;
  }
  return vector.map((value) => value / length);
}

// Everything wrong with a machine record, as sentences. Empty when usable.
export function machineIssues(input) {
  const machine = input || {};
  const issues = [];
  if (!machine.name || !String(machine.name).trim()) issues.push("The machine needs a name.");
  if (!STRUCTURES.includes(machine.structure)) issues.push(`Structure must be one of ${STRUCTURES.join(", ")}.`);
  const rotaries = Array.isArray(machine.rotaries) ? machine.rotaries : [];
  if (rotaries.length > 2) issues.push("At most two rotaries are supported.");
  const letters = new Set();
  const byMount = { table: [], head: [] };
  rotaries.forEach((raw, index) => {
    const label = raw && raw.letter ? `Rotary ${raw.letter}` : `Rotary ${index + 1}`;
    const letter = raw && String(raw.letter || "").trim().toUpperCase();
    if (!letter) issues.push(`${label} needs a letter (A, B or C).`);
    else if (letters.has(letter)) issues.push(`${label} repeats a letter.`);
    letters.add(letter);
    const axis = unitAxis(raw && raw.axis, label, issues);
    const mount = raw && raw.mount;
    if (mount !== "table" && mount !== "head") issues.push(`${label} must be mounted on the table or the head.`);
    else byMount[mount].push({ axis, letter });
    if (!finite(raw && raw.min) || !finite(raw && raw.max)) issues.push(`${label} needs numeric angle limits.`);
    else if (Number(raw.max) < Number(raw.min)) issues.push(`${label} has a maximum below its minimum.`);
    if (!(Number(raw && raw.maxRate) > 0)) issues.push(`${label} needs a maximum rate in degrees per minute.`);
    if (!(Number(raw && raw.order) >= 1)) issues.push(`${label} needs an order (1 is closest to the machine).`);
  });
  for (const pair of [byMount.table, byMount.head]) {
    if (pair.length === 2 && pair[0].axis && pair[1].axis && Math.abs(dot(pair[0].axis, pair[1].axis)) > 0.999) {
      issues.push(`${pair[0].letter} and ${pair[1].letter} are parallel; two rotaries on one side need different axes.`);
    }
  }
  const wantsTable = machine.structure === "table" || machine.structure === "mixed";
  const wantsHead = machine.structure === "head" || machine.structure === "mixed";
  if (wantsTable && byMount.table.length === 0) issues.push("This structure needs a table rotary.");
  if (wantsHead && byMount.head.length === 0) issues.push("This structure needs a head rotary.");
  if (machine.structure === "table" && byMount.head.length) issues.push("A table machine cannot also have a head rotary.");
  if (machine.structure === "head" && byMount.table.length) issues.push("A head machine cannot also have a table rotary.");
  if (byMount.table.length && !(Array.isArray(machine.pivot) && machine.pivot.length === 3 && machine.pivot.every(Number.isFinite))) {
    issues.push("The table rotaries need a pivot: three numbers in work coordinates.");
  }
  if (byMount.head.length && !(Number(machine.gaugeLength) >= 0)) {
    issues.push("Head rotaries need the gauge length from the head centre to the tool tip.");
  }
  if (machine.windup !== undefined && machine.windup !== "" && !(Number(machine.windup) >= 0)) {
    issues.push("Unwind after must be zero or a positive number of turns.");
  }
  for (const axis of ["X", "Y", "Z"]) {
    const limit = machine.linear && machine.linear[axis];
    if (!limit || !finite(limit.min) || !finite(limit.max) || Number(limit.max) <= Number(limit.min)) {
      issues.push(`${axis} needs valid travel limits.`);
    } else if (!(Number(limit.maxFeed) > 0)) issues.push(`${axis} needs a maximum feed.`);
  }
  if (!(Number(machine.maxFeed) > 0)) issues.push("The machine needs a maximum cutting feed.");
  if (!(Number(machine.rapidFeed) > 0)) issues.push("The machine needs a rapid feed.");
  if (!(Number(machine.spindleMax) > 0)) issues.push("The machine needs a maximum spindle speed.");
  if (machine.spindleGap !== undefined && machine.spindleGap !== null && machine.spindleGap !== "" && !(Number(machine.spindleGap) >= 0)) issues.push("The distance from the collet to the spindle must be zero or a positive number of millimetres.");
  if (machine.spindleDiameter !== undefined && machine.spindleDiameter !== null && machine.spindleDiameter !== "" && !(Number(machine.spindleDiameter) >= 0)) issues.push("The spindle nose diameter must be a positive number of millimetres, or left blank.");
  return issues;
}

// The pivot in work coordinates as a set-up stands it. The machine's is
// measured with the work zero on the jaw tips; a zero standing `aboveJaws`
// above them takes the pivot down with the jaws. A set-up that says nothing
// of the jaws, as one saved before it could, leaves the pivot where it is.
export function pivotIn(machine, setup = null) {
  const pivot = Array.isArray(machine.pivot) ? machine.pivot.map(Number) : [0, 0, 0];
  const above = Number(setup && setup.aboveJaws);
  return setup && Number.isFinite(above) ? [pivot[0], pivot[1], pivot[2] - above] : pivot;
}

// A checked, sorted copy, its pivot placed for the set-up (pivotIn). Throws
// with every problem listed.
export function normalizeMachine(input, setup = null) {
  const issues = machineIssues(input);
  if (issues.length) {
    throw new Error(`Machine "${input && input.name}" is not set up. ${issues.join(" ")}`);
  }
  const machine = JSON.parse(JSON.stringify(input));
  machine.rotaries = machine.rotaries.map((r) => ({
    ...r,
    letter: String(r.letter).toUpperCase(),
    axis: unitAxis(r.axis, r.letter, []),
    min: Number(r.min),
    max: Number(r.max),
    maxRate: Number(r.maxRate),
    order: Number(r.order),
  }));
  machine.table = machine.rotaries.filter((r) => r.mount === "table").sort((a, b) => a.order - b.order);
  machine.head = machine.rotaries.filter((r) => r.mount === "head").sort((a, b) => a.order - b.order);
  machine.chain = [...machine.table, ...machine.head];
  machine.pivot = machine.pivot ? machine.pivot.map(Number) : [0, 0, 0];
  machine.pivot = pivotIn(machine, setup);
  machine.gaugeLength = Number(machine.gaugeLength) || 0;
  machine.maxFeed = Number(machine.maxFeed);
  machine.rapidFeed = Number(machine.rapidFeed);
  machine.spindleMax = Number(machine.spindleMax);
  machine.spindleGap = Math.max(0, Number(machine.spindleGap) || 0);
  machine.spindleDiameter = Number(machine.spindleDiameter) > 0 ? Number(machine.spindleDiameter) : 0;
  for (const axis of ["X", "Y", "Z"]) machine.linear[axis] = { ...machine.linear[axis], min: Number(machine.linear[axis].min), max: Number(machine.linear[axis].max), maxFeed: Number(machine.linear[axis].maxFeed) };
  machine.rtcp = machine.rtcp !== false;
  // Left unsaid, the usual turn and a half (a blank field is not a zero, which says never).
  machine.windup = machine.windup === undefined || machine.windup === null || machine.windup === "" ? defaultMachine().windup : Number(machine.windup);
  machine.post = { ...defaultMachine().post, ...(machine.post || {}) };
  return machine;
}

// Tool axis in work coordinates for a set of rotary angles keyed by letter.
export function toolAxisAt(machine, angles) {
  const turn = (direction, rotary) => rotate(direction, rotary.axis, rad(angles[rotary.letter] || 0));
  // In the machine: the head rotary nearest the column turns the next one
  // and so the tool, so it is applied last.
  let direction = Z;
  for (let index = machine.head.length - 1; index >= 0; index -= 1) direction = turn(direction, machine.head[index]);
  // Seen from the part, the table rotaries turn it back under the tool, the
  // one nearest the machine first: it has to come round before the one
  // sitting on it can set the direction.
  for (const rotary of machine.table) direction = turn(direction, rotary);
  return unit(direction);
}

// The direction of the tool axis in the machine, set by the head rotaries.
function headDirection(machine, angles) {
  let direction = Z;
  for (let index = machine.head.length - 1; index >= 0; index -= 1) {
    const rotary = machine.head[index];
    direction = rotate(direction, rotary.axis, rad(angles[rotary.letter] || 0));
  }
  return direction;
}

// Workpiece point to machine coordinates. With head rotaries and no RTCP the
// head centre is programmed, which hangs above the tool tip by the gauge.
export function toMachine(machine, point, angles) {
  let q = sub(point, machine.pivot);
  for (let index = machine.table.length - 1; index >= 0; index -= 1) {
    const rotary = machine.table[index];
    q = rotate(q, rotary.axis, rad(-(angles[rotary.letter] || 0)));
  }
  q = [q[0] + machine.pivot[0], q[1] + machine.pivot[1], q[2] + machine.pivot[2]];
  if (machine.head.length && !machine.rtcp) {
    const direction = headDirection(machine, angles);
    q = [q[0] - direction[0] * machine.gaugeLength, q[1] - direction[1] * machine.gaugeLength, q[2] - direction[2] * machine.gaugeLength];
  }
  return q;
}

// Machine coordinates back to a workpiece point.
export function toWork(machine, point, angles) {
  let q = point.slice();
  if (machine.head.length && !machine.rtcp) {
    const direction = headDirection(machine, angles);
    q = [q[0] + direction[0] * machine.gaugeLength, q[1] + direction[1] * machine.gaugeLength, q[2] + direction[2] * machine.gaugeLength];
  }
  q = sub(q, machine.pivot);
  for (const rotary of machine.table) {
    q = rotate(q, rotary.axis, rad(angles[rotary.letter] || 0));
  }
  return [q[0] + machine.pivot[0], q[1] + machine.pivot[1], q[2] + machine.pivot[2]];
}

// Where the linear axes carry the tool for a point of the toolpath, in
// machine coordinates: the linear travels apply to this, not to the tool
// tip. With head rotaries it is the head's centre, which they turn about:
// without TCP it is what is programmed, and toMachine has already put it
// there. Otherwise the spindle stands still and the axes carry the spindle
// nose, `length` above the tip: the tool as it is set up, tip to collet and
// the holder above. A long tool reaches that much further below the lowest
// travel, and needs that much more room above the highest.
export function carried(machine, point, angles, length = 0) {
  const at = toMachine(machine, point, angles);
  if (machine.head.length) {
    if (!machine.rtcp) return at;
    const direction = headDirection(machine, angles);
    return [at[0] - direction[0] * machine.gaugeLength, at[1] - direction[1] * machine.gaugeLength, at[2] - direction[2] * machine.gaugeLength];
  }
  return [at[0], at[1], at[2] + Math.max(0, Number(length) || 0)];
}

// Signed angle from d to e about u, for vectors with equal components on u.
// Null when either vector lies along u and the angle is free.
function angleAbout(d, e, u) {
  const du = dot(d, u);
  const eu = dot(e, u);
  const dp = [d[0] - u[0] * du, d[1] - u[1] * du, d[2] - u[2] * du];
  const ep = [e[0] - u[0] * eu, e[1] - u[1] * eu, e[2] - u[2] * eu];
  const lp = Math.hypot(dp[0], dp[1], dp[2]);
  const le = Math.hypot(ep[0], ep[1], ep[2]);
  if (lp < 1e-9 || le < 1e-9) return null;
  const side = cross(dp, ep);
  return Math.atan2(dot(side, u) / (lp * le), dot(dp, ep) / (lp * le));
}

// Angles in degrees for d = R(u1, a1) R(u2, a2) z: [a1, a2] pairs. a1 is
// null when the tool lies along u1 and that rotary is free to stay put.
function solvePair(u1, u2, d) {
  // The u1 component of d is fixed by the second rotary alone.
  const u2z = dot(u2, Z);
  const a = dot(Z, u1) - u2z * dot(u2, u1);
  const b = dot(cross(u2, Z), u1);
  const rhs = dot(d, u1) - u2z * dot(u2, u1);
  const reach = Math.hypot(a, b);
  if (reach < 1e-9) return [];
  const ratio = rhs / reach;
  if (Math.abs(ratio) > 1 + 1e-7) return [];
  const base = Math.atan2(b, a);
  const delta = Math.acos(clamp(ratio, -1, 1));
  const out = [];
  for (const a2 of [base + delta, base - delta]) {
    // d = R(u1, a1) e, so a1 turns e onto d.
    const t1 = angleAbout(rotate(Z, u2, a2), d, u1);
    out.push([t1 === null ? null : deg(t1), deg(a2)]);
  }
  return out;
}

function solveOne(u, d) {
  if (Math.abs(dot(d, u) - dot(Z, u)) > 1e-7) return [];
  const t = angleAbout(Z, d, u);
  return [[t === null ? null : deg(t)]];
}

const wrap = (value) => value - 360 * Math.round(value / 360);

// The representative of a solved angle that the limits allow, nearest the
// previous one; otherwise the clamped value and how far out it is.
function pick(rotary, solved, near) {
  const min = Math.min(rotary.min, rotary.max);
  const max = Math.max(rotary.min, rotary.max);
  if (max - min >= 360 - 1e-9) return { value: near + wrap(solved - near), violation: 0 };
  const shifted = solved + 360 * Math.round((near - solved) / 360);
  if (shifted >= min - 1e-9 && shifted <= max + 1e-9) return { value: shifted, violation: 0 };
  return { value: clamp(shifted, min, max), violation: Math.max(min - shifted, shifted - max, 0) };
}

// Rotary angles that put the tool along `axis` (work coordinates).
// `previous` is an earlier result, used to unwrap and to choose between the
// two solutions of a two-rotary machine. Points that no solution reaches
// come back with reachable false and the shortfall in violation (degrees).
export function solveRotaries(machine, axis, previous = null) {
  const d = normalize(axis);
  if (!d) throw new Error("Tool axis must be a non-zero vector.");
  const prior = previous && previous.angles ? previous.angles : {};
  const chain = machine.chain;
  let candidates;
  if (chain.length === 2) {
    // d = Rn(tn) R1(t1) z for two table rotaries, the carried one on the
    // left; with a head rotary, or two of them, the first in the chain is.
    const [first, second] = machine.table.length === 2 ? [chain[1], chain[0]] : chain;
    candidates = solvePair(first.axis, second.axis, d).map(([a, b]) => (first === chain[1] ? [b, a] : [a, b]));
  } else if (chain.length === 1) candidates = solveOne(chain[0].axis, d);
  else candidates = dot(d, Z) > 1 - 1e-9 ? [[]] : [];

  let best = null;
  let bestViolation = Infinity;
  let bestTime = Infinity;
  for (const candidate of candidates) {
    const angles = {};
    let violation = 0;
    let time = 0;
    let singular = false;
    chain.forEach((rotary, index) => {
      const solved = candidate[index];
      if (solved === null) {
        angles[rotary.letter] = prior[rotary.letter] || 0;
        singular = true;
        return;
      }
      const taken = pick(rotary, solved, prior[rotary.letter] || 0);
      angles[rotary.letter] = taken.value;
      violation = Math.max(violation, taken.violation);
      time += Math.abs(taken.value - (prior[rotary.letter] || 0)) / rotary.maxRate;
    });
    if (violation < bestViolation - 1e-9 || (Math.abs(violation - bestViolation) <= 1e-9 && time < bestTime)) {
      best = angles;
      bestViolation = violation;
      bestTime = time;
      best.singular = singular;
    }
  }
  if (!best) {
    return { angles: null, singular: false, reachable: false, violation: Infinity, solutions: 0 };
  }
  const singular = best.singular;
  delete best.singular;
  return { angles: best, singular, reachable: bestViolation <= 1e-9, violation: bestViolation, solutions: candidates.length };
}

// Minutes the rotaries need to travel between two angle sets.
export function rotaryTime(machine, from, to) {
  let worst = 0;
  for (const rotary of machine.chain) {
    worst = Math.max(worst, Math.abs((to[rotary.letter] || 0) - (from[rotary.letter] || 0)) / rotary.maxRate);
  }
  return worst;
}

// Tilts from vertical the rotaries can reach with some azimuth: [least, most]
// in degrees. Found by sampling, so it holds for any axis arrangement.
export function tiltRange(machine) {
  const chain = machine.chain;
  if (chain.length === 0) return [0, 0];
  const range = (rotary) => (rotary.max - rotary.min >= 360 ? [-180, 180] : [Math.min(rotary.min, rotary.max), Math.max(rotary.min, rotary.max)]);
  let least = Infinity;
  let most = 0;
  const sample = (a1, a2) => {
    let direction = Z;
    if (a2 !== null) direction = rotate(direction, chain[1].axis, rad(a2));
    direction = rotate(direction, chain[0].axis, rad(a1));
    const tilt = deg(Math.acos(clamp(dot(direction, Z), -1, 1)));
    least = Math.min(least, tilt);
    most = Math.max(most, tilt);
  };
  const first = range(chain[0]);
  if (chain.length === 1) {
    for (let a1 = first[0]; a1 <= first[1] + 1e-9; a1 += 0.5) sample(a1, null);
  } else {
    const second = range(chain[1]);
    for (let a2 = second[0]; a2 <= second[1] + 1e-9; a2 += 0.5) {
      for (let a1 = first[0]; a1 <= first[1] + 1e-9; a1 += 3) sample(a1, a2);
    }
  }
  return [least, most];
}

// Linear travels outside their limits among machine-coordinate points.
export function travelReport(machine, points) {
  const outside = { X: 0, Y: 0, Z: 0 };
  const worst = { X: 0, Y: 0, Z: 0 };
  for (const point of points) {
    ["X", "Y", "Z"].forEach((name, index) => {
      const limit = machine.linear[name];
      const value = point[index];
      const over = Math.max(limit.min - value, value - limit.max, 0);
      if (over > 1e-6) {
        outside[name] += 1;
        worst[name] = Math.max(worst[name], over);
      }
    });
  }
  return { outside, worst };
}
