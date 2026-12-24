// Moves between cut passes: lift, slide across and plunge back, or retract
// and come in over the next pass. Every move is checked against the model
// first, the travel between passes included. The model decides which ways a
// link could take, all of them planned together in a handful of engine calls
// (planLink -> probe -> levels -> probe); the stock, as it stands when the
// link is written, picks one of them (chooseWay), and says whether a slide
// may be used. A way through no stock at all is taken where there is one;
// else one whose moves between the passes are clear of stock, a rapid never
// going through stock, rising or sinking through what is over the tool at
// the plunge feed. The stock is asked by the tool's whole volume, column by
// column of the stock's cells (columns.mjs): what stands over a tool held
// sideways, or round its shank, is stock to the tool. A tool that cannot
// rise to the clearance plane backs out along its axis, further and further,
// and goes straight from where that gets it to where the next pass can be
// entered from, when that move is clear; otherwise it rises to the clearance
// plane, where it can always travel.

import { MOVE } from "./path.mjs";
import { interpolatePose } from "./toolaxis.mjs";
import { Asking, belowTip, aboveTip } from "./columns.mjs";

export { belowTip } from "./columns.mjs";

function positive(value, name, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  if (number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

export function normalizeLinkOptions(params = {}, setup) {
  const mode = params.linking === undefined ? "retract" : params.linking;
  if (!["retract", "link", "stay-down"].includes(mode)) throw new Error(`Unknown linking "${params.linking}".`);
  // Above the stock, the model and the chuck or jaws alike.
  const top = setup ? Math.max(setup.stock.max[2], setup.model.max[2], setup.fixture ? setup.fixture.top : -Infinity) : 0;
  return {
    mode,
    clearance: positive(params.clearance, "Clearance", 5),
    linkDistance: positive(params.linkDistance, "Link distance", 10),
    linkHeight: positive(params.linkHeight, "Link height", 1),
    linkFeed: Number(params.linkFeed) > 0 ? Number(params.linkFeed) : null,
    stockClearance: Number.isFinite(Number(params.linkStockClearance)) ? Math.max(0, Number(params.linkStockClearance)) : 0.2,
    top,
  };
}

export const clearanceHeight = (options) => options.top + options.clearance;

const flat = (p) => [p.x, p.y, p.z, p.i, p.j, p.k];

// Whether two poses are the same tool straight above or below the other.
export const samePlace = (a, b) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6 && Math.abs(a.i - b.i) < 1e-6 && Math.abs(a.j - b.j) < 1e-6 && Math.abs(a.k - b.k) < 1e-6;
export const apart = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);

// Poses from a to b every `step` millimetres: a is left out, b is in.
export function along(a, b, step) {
  const length = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  const count = Math.max(1, Math.ceil(length / step));
  const poses = [];
  for (let k = 1; k <= count; k += 1) poses.push(interpolatePose(a, b, k / count));
  return poses;
}

// The pose the tool is in after backing out a little along its axis, far
// enough that rising straight up from there usually clears the surface;
// or straight above the tip when the tool is too flat for that to mean
// anything. The way in from there is at the plunge feed, so it is kept
// short: getting well clear is the rapid's job, and is checked.
export function backedOut(p, clearance) {
  const distance = p.k > 0.25 ? clearance * p.k : null;
  return distance === null
    ? { x: p.x, y: p.y, z: p.z + clearance, i: p.i, j: p.j, k: p.k }
    : { x: p.x + p.i * distance, y: p.y + p.j * distance, z: p.z + p.k * distance, i: p.i, j: p.j, k: p.k };
}

const over = (p, height) => ({ x: p.x, y: p.y, z: height, i: p.i, j: p.j, k: p.k });
const shifted = (p, distance) => ({ x: p.x + p.i * distance, y: p.y + p.j * distance, z: p.z + p.k * distance, i: p.i, j: p.j, k: p.k });

// Stock left above the lowest point of the tool at a pose, as far as the
// stock map can tell. The map gives one height to each column, so by itself
// it cannot tell the space in front of a face from solid stock: the column
// just outside the pose, along the tool axis, is asked as well. Cleared
// there, and the pose is beside a face cut up to.
export function stockLeft(backend, shape, p) {
  if (!backend.stockTop) return -Infinity;
  const here = backend.stockHeightAt(p.x, p.y);
  const outside = backend.stockHeightAt(p.x + p.i * 0.6, p.y + p.j * 0.6);
  if (!Number.isFinite(here) || !Number.isFinite(outside)) return -Infinity;
  return Math.min(here, outside) - (p.z + Math.min(0, belowTip(shape, p.k)));
}

// For the emitter: the height the tip must come down from for the tool to
// reach stock at a pose (null when there is none above its lowest point),
// and whether a pose is in stock at all.
export function stockAbove(backend, shape, options) {
  const margin = options.stockClearance + 0.3;
  const ask = (p) => {
    const dip = Math.min(0, belowTip(shape, p.k));
    const left = stockLeft(backend, shape, p);
    // The tip's height when the lowest point of the tool reaches the stock.
    return left > margin ? p.z + left + margin : null;
  };
  ask.here = (p) => stockLeft(backend, shape, p) > margin;
  return ask;
}

// Whether a move is straight along the tool's own axis, the tool keeping
// its axis.
const onAxis = (a, b) => Math.abs(a.i - b.i) < 1e-9 && Math.abs(a.j - b.j) < 1e-9 && Math.abs(a.k - b.k) < 1e-9 && Math.abs(Math.abs((b.x - a.x) * a.i + (b.y - a.y) * a.j + (b.z - a.z) * a.k) - apart(a, b)) < 1e-6 * Math.max(1, apart(a, b));

// How far apart poses may be sampled along a move that keeps the tool's
// axis: what the tool meets it meets with one of its parts, and the move
// runs through that part for at least its length along the move, so a
// sample falls inside what it meets so long as the samples are closer
// than that. Along the tool's own axis that is its shortest part's
// length; any other way, its narrowest part's width (or its length, if
// that is less). Halved for good measure, and kept between half a
// millimetre and five. A move that turns the tool is sampled finely.
const stepsCache = new WeakMap();
function stepsOf(shape) {
  let steps = stepsCache.get(shape);
  if (steps) return steps;
  let shortest = Infinity;
  let narrowest = Infinity;
  for (const p of shape.primitives) {
    const length = p.h1 - p.h0;
    const width = 2 * (p.kind === 0 ? p.r0 : Math.min(p.r0, p.r1));
    shortest = Math.min(shortest, length);
    narrowest = Math.min(narrowest, length, width);
  }
  const keep = (value) => Math.max(0.5, Math.min(5, 0.5 * value));
  steps = { axial: keep(shortest), across: keep(narrowest) };
  stepsCache.set(shape, steps);
  return steps;
}

// Plans the move from the end of the last cut (`from`, or null at the
// start) to the first cut of the next pass (`to`). Each link holds the
// candidate ways with the poses that have to be free for them.
export function planLink({ shape, from, to, options, reach, backend, lean = false }) {
  const top = clearanceHeight(options);
  const { axial, across } = stepsOf(shape);
  const link = { from, to, options, reach, shape, method: "retract", in: null, out: null, probes: [], entry: null, exit: null, route: null };
  // lean: the stock is kept as cells, which are asked about a way's straight
  // moves (moves) only when the way is wanted. The poses sampled along them
  // are then not kept with the way (found).
  link.lean = lean;
  // At the clearance plane the lowest point of the tool, not its tip, is the
  // clearance above everything: a leaning tool stands that much higher. Both
  // ends of a link stand at one height, so the travel between them is level.
  link.height = top + Math.max(0, -belowTip(shape, to.k), from ? -belowTip(shape, from.k) : 0);
  if (from && options.mode !== "retract" && Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) <= options.linkDistance) {
    const height = options.mode === "stay-down" ? 0.01 : options.linkHeight;
    const viaFrom = shifted(from, height);
    const viaTo = shifted(to, height);
    const poses = [...along(from, viaFrom, 0.5), ...along(viaFrom, viaTo, 0.5), ...along(viaTo, to, 0.5)];
    // The skin the pass itself takes off above its two ends is no reason not
    // to slide through the same of it; deeper stock left in between is.
    const skin = Math.max(0, stockLeft(backend, shape, from), stockLeft(backend, shape, to)) + 1;
    const stock = backend.stockTop && [viaFrom, ...along(viaFrom, viaTo, 0.5)].some((p) => stockLeft(backend, shape, p) > skin);
    link.slide = { viaFrom, viaTo, height };
    if (!stock) link.probes.push({ name: "slide", poses });
    else link.slide = null;
  }
  if (from) {
    const start = backedOut(from, options.clearance);
    link.exit = { start, above: over(start, link.height) };
    // Along the tool's axis all the way when the tool is upright.
    const step = onAxis(from, start) && onAxis(start, link.exit.above) ? axial : 0.5;
    link.probes.push({ name: "out", poses: [...along(from, start, step), ...along(start, link.exit.above, step === axial ? axial : across)] });
  }
  const start = backedOut(to, options.clearance);
  link.entry = { start, above: over(start, link.height) };
  const inStep = onAxis(link.entry.above, start) && onAxis(start, to) ? axial : 0.5;
  link.probes.push({ name: "in", poses: [...along(link.entry.above, start, inStep === axial ? axial : across), ...along(start, to, inStep)] });
  return link;
}

// Every probe pose of every link as rows, with the offsets to read the
// answers back.
export function probeRows(links) {
  const rows = [];
  for (const link of links) {
    for (const probe of link.probes) {
      probe.offset = rows.length / 6;
      for (const p of probe.poses) rows.push(...flat(p));
    }
  }
  return Float32Array.from(rows);
}

// Marks each probe of each link free of the model or not.
// `answers`: what the engine's free() says (1 where the tool is clear where
// it stands), or what its clear() says (lift and ok).
function markProbes(links, answers) {
  const clear = answers.ok ? (at) => Boolean(answers.ok[at]) && answers.lift[at] <= 1e-3 : (at) => answers[at] === 1;
  for (const link of links) {
    for (const probe of link.probes) {
      probe.free = true;
      for (let k = 0; k < probe.poses.length && probe.free; k += 1) {
        if (!clear(probe.offset + k)) probe.free = false;
      }
    }
  }
}

const freeProbe = (link, name) => link.probes.some((probe) => probe.name === name && probe.free);
const probePoses = (link, name) => link.probes.find((probe) => probe.name === name)?.poses || [];

// Whether the ends of a link are near enough to be linked rather than
// retracted from, where the operation asks for links. When the tool is
// tilted at either end (5-axis work: the tool along a leaning surface), the
// low way is preferred however far apart the passes are, and whether or not
// the tool turns between them: backing out along the tool axis and moving
// straight across from there avoids swinging the whole machine up to clear
// the top of the stock between every pass. The low way is still only taken
// where it was found clear of the model and of the stock standing; where it
// is not, the way up to the clearance plane is taken instead.
const sameAxis = (a, b) => Boolean(a && b) && Math.abs(a.i - b.i) < 1e-6 && Math.abs(a.j - b.j) < 1e-6 && Math.abs(a.k - b.k) < 1e-6;
const closeEnough = (link) => Boolean(link.from && link.to && (
  (link.options.mode !== "retract" && (
    Math.hypot(link.to.x - link.from.x, link.to.y - link.from.y, link.to.z - link.from.z) <= link.options.linkDistance ||
    !upright(link.from) || !upright(link.to)
  )) ||
  (!upright(link.from) && sameAxis(link.from, link.to))
));

// Notes a way found for a link, and makes it the link's way if it has none
// yet: that is the model's verdict alone. The stock, as it stands when the
// link is written, picks among the ways found (chooseWay).
function found(link, way) {
  // fresh: not yet judged against the stock as it stood at the start.
  way.fresh = true;
  if (link.lean) way.rise = [];
  link.ways[way.kind].push(way);
  if (!link.route) link.route = way;
}

// Records which of the first candidates came back free: a slide, or the
// simple way straight up and straight down. Every link also keeps the ways
// found for it (`link.ways`): rising to the clearance plane ("plane"), or
// moving between the passes down low ("low"), for the stock to choose from
// when the link is written. Whether a slide may be used is only known then
// too, from the stock as it stands by then.
export function applyProbe(links, clearance) {
  markProbes(links, clearance);
  for (const link of links) {
    link.slideFree = Boolean(link.slide && freeProbe(link, "slide"));
    link.out = !link.from || freeProbe(link, "out") ? "vertical" : null;
    if (link.in !== "none") link.in = freeProbe(link, "in") ? "vertical" : null;
    link.method = link.slideFree ? link.options.mode : "retract";
    link.ways = { plane: [], low: [] };
    link.wanted = closeEnough(link);
    // The rises straight up from the cuts, for the stock, where they are free
    // (the way out of a pass that can rise straight up starts along the tool
    // axis, from the cut to where the rise begins).
    // (With the stock as cells the rises are asked of it by their moves,
    // not pose by pose: none are kept.)
    link.rises = link.lean ? { out: [], in: [] } : { out: link.from && link.out === "vertical" ? probePoses(link, "out") : [], in: link.in === "vertical" ? along(link.entry.above, link.entry.start, 1) : [] };
    // Straight up from the cut and straight down onto the next: found. The
    // last stretch in to the cut is cut at the plunge feed through whatever
    // stands there; before it the way in is a rapid, and is asked about.
    if (link.out === "vertical" && (link.in === "vertical" || link.in === "none")) {
      found(link, { kind: "plane", distance: link.options.clearance, out: null, outHigh: true, in: null, inHigh: link.in === "vertical", way: "plane", rise: [...link.rises.out, ...link.rises.in, ...inLead(link, link.entry && link.entry.start)], transit: [], moves: movesOf(link, link.from && link.exit.start, (link.from && link.exit.above) || null, (link.entry && link.entry.start) || null, link.in === "vertical" ? link.entry.above : null) });
    }
    link.probes = [];
  }
}

// From the end of the pass a link leaves to where its tool takes up out of
// it: along the tool axis to that position, when it is another place.
const outLead = (link, low) => (link.from && low && apart(link.from, low) > 1e-6 ? along(link.from, low, 0.5) : []);
// Where the rapid part of the way in to a cut ends: `low` is where that way
// starts, and the plunge feed takes over link.approachDistance back from the
// cut, along the way in where that is the tool's own axis. (A tool held
// nearly flat comes the last stretch of its simple way in from straight
// above, all of it at the plunge feed.) null where the whole way in is.
const enterEnd = (link, low) => {
  if (!link.approachDistance || !low) return null;
  const run = (low.x - link.to.x) * link.to.i + (low.y - link.to.y) * link.to.j + (low.z - link.to.z) * link.to.k;
  const length = apart(link.to, low);
  if (!(run > 1e-6) || Math.abs(run - length) > 1e-6 * Math.max(1, length) || length <= link.approachDistance + 0.05) return null;
  return shifted(link.to, link.approachDistance);
};
// From where the tool comes in from to where the way in is at the plunge
// feed no longer: the stretch of it that is a rapid.
const inLead = (link, low) => {
  const end = enterEnd(link, low);
  return end && apart(low, end) > 1e-6 ? along(low, end, 0.5) : [];
};

// The straight moves a way makes between the passes, for the stock cells:
// out of the cut it leaves, along the tool axis to `low` and straight up from
// there to `high`; straight down to the next cut's `low`; and in along the
// tool axis as far as the rapid goes before the plunge feed. The rise is
// asked only for what lies over the tool's top when the tool, at `low`, is
// already clear of the stock the pass itself cuts (band): the pass leaves
// no more than link.ahead of it in front of the cut, and the tool has backed
// out from the cut by more than that. Otherwise the tool still stands in that
// stock, and its whole volume is asked about.
const movesOf = (link, outLow, outHigh, inLow, inHigh) => {
  const moves = {};
  const { from, to } = link;
  if (from && outLow && apart(from, outLow) > 1e-6) moves.lead = { a: from, b: outLow };
  if (from && outHigh && outLow && apart(outLow, outHigh) > 1e-6) moves.rise = { a: outLow, b: outHigh };
  if (to && inHigh && inLow && apart(inHigh, inLow) > 1e-6) moves.sink = { a: inHigh, b: inLow };
  return moves;
};

// The rapid part of the way in to a cut, along the tool axis from where
// that way comes in (link.mjs, enterEnd); null where the way in is all at
// the plunge feed. Asked of the stock when the link is written, by the
// stock as it stands then, so it is not kept with the way.
export function enterMove(link, way) {
  if (!link.to || !link.entry) return null;
  const entry = sidePoses(link, "in", way.in);
  const end = enterEnd(link, entry.low);
  return end ? { name: "enter", a: entry.low, b: end } : null;
}

// The poses of the probes the stock is asked about: every one but the
// slides, asked about when the link is written, and the moves along the
// tool's own axis, which cut at the feed or go the way the tool came.
export function stockPoses(links) {
  const poses = [];
  for (const link of links) {
    for (const probe of link.probes) {
      if (probe.name === "slide" || probe.name.endsWith(":axis")) continue;
      poses.push(...probe.poses);
    }
  }
  return poses;
}

// Asks the stock cells about moves, each a path of poses (every pose to the
// next a straight move): per path, the highest material that lies in the
// tool, grown by `pad` millimetres, along it, or -Infinity with none. The
// whole tool counts, shank and holder alike, in every column of the cells it
// covers (columns.mjs). No cells (the height map alone): whether any stock
// stands over the tool at any pose, as far as that map can tell.
export async function stockAlong(backend, columns, shape, paths, { pad = 0, lift = 0, inStock = null } = {}) {
  if (!columns) return paths.map((poses) => (poses.some(inStock.here) ? Infinity : -Infinity));
  const asking = new Asking(backend, columns);
  const places = paths.map((poses) => (poses.length ? asking.path(shape, poses, { pad, lift }) : -1));
  const answers = await asking.end();
  return places.map((at) => (at < 0 ? -Infinity : answers[at]));
}

// The ways found for a link, in the order they are tried against the stock
// when it is written. A link the operation wants made goes across low down
// if it can; anything else rises to the clearance plane, the nearest way
// first.
export function orderWays(link) {
  const plane = [...link.ways.plane].sort((a, b) => a.distance - b.distance);
  return link.wanted ? [...link.ways.low, ...plane] : [...plane, ...link.ways.low];
}

// Picks the way for a link by the stock as it stands when it is written.
// `clear(rise, transit, way, fed)` says of a way whether no stock lies in the
// tool along its moves: 2 where none is met at all, 1 where the moves out of
// the cut meet no more than what the tool already reaches at the cut, true
// where only the height map can tell, 0 or false where more is met. First a
// way through no stock at all, one that touches nothing before one that goes
// on touching what the tool reaches at the cut; failing that, one whose moves
// between the passes are clear, rising or sinking through whatever is over the
// tool at the plunge feed (the emitter knows to). A move between the passes is
// a rapid, so it is never made through stock.
export async function chooseWay(link, clear, further = null) {
  for (;;) {
    // The first way the stock lets by only as far as the tool reaches at the cut, for when no way is found that touches nothing.
    let byTheSkin = null;
    for (const way of orderWays(link)) {
      if (way.tried) continue;
      way.tried = true;
      const grade = way.freeAtStart ? 2 : await clear(way.rise, way.transit, way);
      if (grade === 2 || grade === true) return { ...way, throughStock: false };
      if (grade && !byTheSkin) byTheSkin = way;
    }
    if (byTheSkin) return { ...byTheSkin, throughStock: false };
    // Every way found goes through stock: further out along the tool axis
    // there may be one that does not (further searches on, and says
    // whether it did).
    if (!further || !(await further(link))) break;
  }
  for (const way of orderWays(link)) {
    if (await clear([], way.transit, way, false)) return { ...way, throughStock: true };
  }
  return null;
}

// For a straight move a -> b, where the plunge feed takes over from the
// rapid and where the rapid may go on: fractions of the way. null when the
// whole of it is a rapid. A move straight up or down is judged whole, by
// `top`, the highest material in the tool along it: feeding starts a margin
// before the tool's top reaches it, and the rapid goes on once the tool's
// lowest point is a margin past it. Any other move is judged pose by pose:
// `samples`, whether the tool is in stock at each pose along it, the first
// and the last included; feeding starts from the pose before the first in
// stock, and goes to the end.
export function feedPlan(shape, a, b, { top = -Infinity, samples = null, margin = 0 } = {}) {
  if (samples) {
    const first = samples.findIndex(Boolean);
    if (first < 0) return null;
    return { feed: [first > 0 ? (first - 1) / (samples.length - 1) : 0, 1] };
  }
  if (!(top > -Infinity)) return null;
  const rise = b.z - a.z;
  const low = a.z + belowTip(shape, a.k);
  const high = a.z + aboveTip(shape, a.k);
  if (rise > 0) {
    const from = Math.max(0, Math.min(rise, top - high - margin));
    const to = Math.max(from, Math.min(rise, top + margin - low));
    return { feed: [from / rise, to / rise] };
  }
  const sink = -rise;
  // The shift, up, at which the tool's lowest point is a margin above the stock.
  const at = top + margin - low;
  if (at >= 0) return { feed: [0, 1] };
  if (at <= -sink) return null;
  return { feed: [-at / sink, 1] };
}

// The two positions a side of a link can be got to: `low`, by backing out
// along the tool axis by `distance`, and `high`, by rising straight up from
// there to the clearance plane. With no distance, the simple way: straight up
// from the cut, from just above it.
function sidePoses(link, side, distance) {
  if (distance === null || distance === undefined) return side === "out" ? { low: link.exit.start, high: link.exit.above } : { low: link.entry.start, high: link.entry.above };
  const low = shifted(side === "out" ? link.from : link.to, distance);
  return { low, high: over(low, link.height) };
}

// A link with a way up, and with a way across where the operation wants
// links, is settled by the model. It needs no more searching once one of
// its ways is clear of the stock as it stood at the start of the operation:
// stock is only ever cut away, so that way is clear whenever it is made.
// Without such a way it is searched on, for the stock may refuse every way
// found so far.
const settled = (link) => link.ways.plane.length && (!link.wanted || link.ways.low.length);
export const needsWays = (link) => !(settled(link) && [...link.ways.low, ...link.ways.plane].some((way) => way.freeAtStart));

// How far the search goes while the links are planned: further than that is
// looked for one link at a time, when it is written and nothing nearer is
// clear of stock.
const PLANNED_REACH = 8;

// Nothing more can be found for a link whose ends go straight up with the
// tool near enough upright: backing out along the axis is rising, through
// the same column, and the ways across were asked at the first distance.
const upright = (pose) => pose.k > 0.95;
const exhausted = (link, distance, far) => (!far && distance > link.options.clearance * PLANNED_REACH) || (distance > link.options.clearance && (!link.from || (link.out === "vertical" && upright(link.from))) && (link.in === "none" || (link.in === "vertical" && upright(link.to))));

// The position a side is backed out to: `low`, that far along the tool axis
// from the cut, and `high`, risen straight up from there to the clearance
// plane.
const backed = (link, side, distance) => {
  const low = shifted(side === "out" ? link.from : link.to, distance);
  return { low, high: over(low, link.height) };
};

// One round of the search for the links more() says to search: by default
// those still needing ways; later, one at a time, a link whose ways all go
// through stock when it is written. Notes of each link how far it has been
// searched (link.searched). For a side that cannot rise straight up, the way
// to the position backed out this far is asked, and the rise from it. A side
// that can rise straight up may still have stock over it, so the same two
// are asked for it too, for that case.
// far: the search goes past PLANNED_REACH (for one link, when it is written).
export function levelProbes(links, distance, more = needsWays, far = false) {
  for (const link of links) {
    const { axial, across } = link.shape ? stepsOf(link.shape) : { axial: 1, across: 1 };
    if (!more(link) || exhausted(link, distance, far)) continue;
    link.level = { distance, sides: {}, back: {} };
    link.searched = distance;
    for (const side of ["out", "in"]) {
      if (link[side] === "none" || (side === "out" && !link.from)) continue;
      const pose = side === "out" ? link.from : link.to;
      const { low, high } = backed(link, side, distance);
      link.level.back[side] = { low, high };
      if (link[side] !== "vertical") {
        link.probes.push({ name: `${side}:axis`, poses: along(pose, low, axial) }, { name: `${side}:plain`, poses: along(low, high, across) });
      } else if (!upright(pose)) {
        link.probes.push({ name: `${side}:back`, poses: [...along(pose, low, axial), ...along(low, high, across)] });
      } else {
        // Rising straight up is the same column as backing out along the axis.
        link.level.back[side] = null;
      }
    }
  }
  return probeRows(links);
}

// Notes which positions this round reached, and asks for the straight moves
// between them: the lowest way first, since it is the shortest. force: ways
// across are looked for even if the link has one already. Two families: the
// simple ways, where a side that can rise straight up does so from the cut,
// and (where some side can) the ways with every side backed out first, for
// stock over a side that the model lets rise.
export function applyLevel(links, clearance, force = false) {
  for (const link of links) {
    if (!link.level) continue;
    if (link.probes.length) markProbes([link], clearance);
    const distance = link.level.distance;
    const { sides, back } = link.level;
    // The rises asked about this round; a side that rises straight up keeps the ones found for it at the start.
    const rises = { out: link.out === "vertical" && link.from ? link.rises.out : probePoses(link, "out:plain"), in: link.in === "vertical" ? link.rises.in : probePoses(link, "in:plain") };
    const backRises = { out: probePoses(link, "out:back"), in: probePoses(link, "in:back") };
    // From the end of one cut to where its side of the way takes up (along
    // the tool axis, when that is another place), and the rapid part of the
    // way in to the next cut: asked of the stock along with the rises.
    const leads = {
      simple: [outLead(link, link.from && link.out === "vertical" ? link.exit.start : back.out && back.out.low), inLead(link, link.in === "vertical" ? link.entry.start : back.in && back.in.low)],
      backed: [outLead(link, back.out && back.out.low), inLead(link, back.in && back.in.low)],
    };
    link.level.leads = leads;
    for (const side of ["out", "in"]) {
      if (link[side] === "vertical") sides[side] = { low: true, high: true };
      else if (link[side] !== "none") {
        const low = freeProbe(link, `${side}:axis`);
        sides[side] = { low, high: low && freeProbe(link, `${side}:plain`) };
      }
      if (back[side]) back[side].free = link[side] === "vertical" ? freeProbe(link, `${side}:back`) : Boolean(sides[side].high);
    }
    link.probes = [];
    const out = link.from ? sides.out : null;
    const into = sides.in;
    // The sides that were asked about backed out: none for a side blocked, which always is, nor for one that can rise straight up with the tool upright.
    const bOut = link.from && link.out === "vertical" && back.out ? back.out : null;
    const bIn = link.in === "vertical" && back.in ? back.in : null;
    const both = link.out === "vertical" && (link.in === "vertical" || link.in === "none");
    const at = {
      simple: [link.out === "vertical" ? link.exit && link.exit.start : back.out && back.out.low, link.out === "vertical" ? link.exit && link.exit.above : back.out && back.out.high, link.in === "vertical" ? link.entry.start : back.in && back.in.low, link.in === "vertical" ? link.entry.above : back.in && back.in.high],
      backed: [back.out && back.out.low, back.out && back.out.high, back.in && back.in.low, back.in && back.in.high],
    };
    link.level.at = at;
    const plane = (outHigh, inHigh) => ({ kind: "plane", distance, out: link.out === "vertical" || !link.from ? null : distance, outHigh, in: link.in === "vertical" ? null : distance, inHigh, way: "plane", moves: movesOf(link, at.simple[0], outHigh ? at.simple[1] : null, at.simple[2], inHigh ? at.simple[3] : null), rise: [...leads.simple[0], ...(outHigh ? rises.out : []), ...(inHigh ? rises.in : []), ...leads.simple[1]], transit: [] });
    const riseOf = (side) => (link[side] === "vertical" ? backRises : rises)[side];
    const backedPlane = (outHigh, inHigh) => ({ kind: "plane", distance, out: link.from ? distance : null, outHigh, in: link.in === "none" ? null : distance, inHigh, way: "plane", moves: movesOf(link, at.backed[0], outHigh ? at.backed[1] : null, at.backed[2], inHigh ? at.backed[3] : null), rise: [...leads.backed[0], ...(outHigh && bOut ? riseOf("out") : []), ...(inHigh && bIn ? riseOf("in") : []), ...leads.backed[1]], transit: [] });
    // The retract at the end only has to reach the plane. Where it cannot
    // yet, its round is left open, to be stuck at the farthest distance.
    if (!into) {
      if (!out || !out.high) continue;
      found(link, plane(true, false));
      if (bOut && bOut.free) found(link, backedPlane(true, false));
      delete link.level;
      continue;
    }
    // The first move of the program has nothing to come from: the tool
    // starts wherever the first pass is entered from.
    if (!out) {
      link.level.plane = into.high ? plane(false, true) : null;
      link.level.backPlane = bIn && bIn.free ? backedPlane(false, true) : null;
      link.level.moves = into.low ? [{ name: "low", outHigh: false, inHigh: false, clear: true }] : [];
      link.level.backMoves = bIn && bIn.free ? [{ name: "low", outHigh: false, inHigh: false, clear: true }] : [];
      continue;
    }
    // Noted as found once the ways across have been looked at: lowest first.
    link.level.plane = out.high && into.high && !both ? plane(true, true) : null;
    link.level.backPlane = bOut && bIn && bOut.free && bIn.free ? backedPlane(true, true) : null;
    // One side backed out along its axis to where the model lets it rise,
    // where no way with both sides backed out is to be had; the other side as
    // in the simple ways. The stock over a leaning tool may refuse it the rise
    // straight up from the cut; a tool held flat cannot come in from straight
    // above, nor always rise where it stands.
    link.level.halves = [];
    const whole = Boolean(bOut && bIn && bOut.free && bIn.free);
    const half = (side) => {
      const b = side === "out" ? bOut : bIn;
      // The other side: nothing to come from, straight up or down, or backed out as far.
      const rest = (name) => (link[name] === "vertical" || link[name] === "none" ? null : distance);
      const up = (name, free) => link[name] === "vertical" || free;
      return side === "out"
        ? { kind: "plane", distance, out: distance, outHigh: true, in: rest("in"), inHigh: link.in === "none" ? null : up("in", into.high), way: "plane", moves: movesOf(link, b.low, b.high, at.simple[2], link.in !== "none" && up("in", into.high) ? at.simple[3] : null), rise: [...leads.backed[0], ...riseOf("out"), ...leads.simple[1], ...(link.in !== "none" && up("in", into.high) ? rises.in : [])], transit: [] }
        : { kind: "plane", distance, out: rest("out"), outHigh: up("out", out.high), in: distance, inHigh: true, way: "plane", moves: movesOf(link, at.simple[0], up("out", out.high) ? at.simple[1] : null, b.low, b.high), rise: [...leads.simple[0], ...(up("out", out.high) ? rises.out : []), ...riseOf("in"), ...leads.backed[1]], transit: [] };
    };
    // Only where each side can then do its part: one rise from where it is
    // backed out to, the other come straight down to where it is backed out to.
    const outRises = link.out === "vertical" || Boolean(out.high);
    const inDescends = link.in === "none" || link.in === "vertical" || Boolean(into.high);
    if (bOut && bOut.free && !whole && inDescends) link.level.halves.push(half("out"));
    if (bIn && bIn.free && !whole && outRises) link.level.halves.push(half("in"));
    // Ways across are looked for only while the link has none, or when forced.
    link.level.moves = [];
    link.level.backMoves = [];
    if (link.ways.low.length && !force) continue;
    const simple = (side) => (link[side] === "vertical" ? (side === "out" ? link.exit : link.entry).start : back[side].low);
    if (out.low && into.low) link.level.moves.push({ name: "low", outHigh: false, inHigh: false, from: simple("out"), to: simple("in") });
    if (out.high && into.low) link.level.moves.push({ name: "down", outHigh: true, inHigh: false, from: over(simple("out"), link.height), to: simple("in") });
    if (out.low && into.high) link.level.moves.push({ name: "up", outHigh: false, inHigh: true, from: simple("out"), to: over(simple("in"), link.height) });
    if (bOut && bIn && bOut.free && bIn.free) {
      for (const [name, outHigh, inHigh] of [["low", false, false], ["down", true, false], ["up", false, true]]) {
        link.level.backMoves.push({ name, outHigh, inHigh, from: outHigh ? back.out.high : back.out.low, to: inHigh ? back.in.high : back.in.low });
      }
    }
    // A move across with the tool's axis as it is from end to end is
    // sampled by the tool's narrowest part (stepsOf); one that turns the
    // tool from the axis it leaves to the axis it comes to, finely.
    const steady = link.from && link.to && Math.abs(link.from.i - link.to.i) < 1e-9 && Math.abs(link.from.j - link.to.j) < 1e-9 && Math.abs(link.from.k - link.to.k) < 1e-9;
    const acrossMove = steady && link.shape ? stepsOf(link.shape).across : 0.5;
    for (const move of link.level.moves) {
      if (!move.clear) link.probes.push({ name: `move:${move.name}`, poses: along(move.from, move.to, acrossMove) });
    }
    for (const move of link.level.backMoves) {
      if (!move.clear) link.probes.push({ name: `back:move:${move.name}`, poses: along(move.from, move.to, acrossMove) });
    }
    link.level.rises = rises;
    link.level.backRises = backRises;
  }
}

// Notes every move between the positions that came back clear as a way
// across for the link, the first simple one as its way by the model alone.
// The travel at the clearance plane itself is not asked: it is above
// everything. A link with no way at all by the farthest distance is stuck.
export function applyRoutes(links, clearance) {
  markProbes(links, clearance);
  for (const link of links) {
    if (!link.level) continue;
    const free = (moves, prefix) => (moves || []).filter((move) => move.clear || freeProbe(link, `${prefix}${move.name}`));
    const simple = free(link.level.moves, "move:");
    const back = free(link.level.backMoves, "back:move:");
    const poses = (moves, prefix) => moves.map((move) => probePoses(link, `${prefix}${move.name}`));
    const simplePoses = poses(simple, "move:");
    const backPoses = poses(back, "back:move:");
    const rises = link.level.rises || { out: [], in: [] };
    const backRises = link.level.backRises || { out: [], in: [] };
    const distance = link.level.distance;
    link.probes = [];
    const leads = link.level.leads || { simple: [[], []], backed: [[], []] };
    const across = (move, transit, low, outAt, inAt, lead, at) => {
      const rise = [...lead[0], ...(move.outHigh ? low.out : []), ...(move.inHigh ? low.in : []), ...lead[1]];
      // The way across as the poses probed along it; lean, as its two ends
      // (none, where the tool has nowhere to come from).
      const kept = link.lean ? (move.from && move.to ? [move.from, move.to] : []) : transit;
      found(link, { kind: "low", distance, out: outAt, in: inAt, outHigh: move.outHigh, inHigh: move.inHigh, way: move.name, rise, transit: kept, moves: { ...movesOf(link, at[0], move.outHigh ? at[1] : null, at[2], move.inHigh ? at[3] : null), transit: kept } });
    };
    simple.forEach((move, at) => across(move, simplePoses[at], rises, link.out === "vertical" ? null : distance, link.in === "vertical" ? null : distance, leads.simple, link.level.at.simple));
    if (link.level.plane) found(link, link.level.plane);
    if (link.level.backPlane) found(link, link.level.backPlane);
    for (const half of link.level.halves || []) found(link, half);
    back.forEach((move, at) => across(move, backPoses[at], backRises, distance, distance, leads.backed, link.level.at.backed));
    if (!simple.length && !back.length && !link.level.plane && !link.level.backPlane && distance >= link.reach && !link.route) link.stuck = true;
    delete link.level;
  }
}

// One straight move of a link, a to b: a rapid, but for the stretch in which
// the tool meets stock left by the operations before, which is cut at the
// link's rate; and where the tool itself, not grown by a cell's skin, meets
// stock (plan.plunge), at the plunge feed. `plan` says which stretch
// (feedPlan). Without one, and with the height map alone (inStock), a sinking
// or rising move is cut from the top of the stock as that map has it, an
// upright tool excepted: it rises along its own axis, by the way it came in.
function straight(emitter, a, b, { plan = null, kind = "free", inStock = null, plunge, link, rapid, maxStep }) {
  const { RAPID, LEAD } = MOVE;
  if (plan) {
    const [from, to] = plan.feed;
    const at = (t) => interpolatePose(a, b, t);
    if (from > 1e-6) emitter.moveTo(at(from), RAPID, rapid, maxStep);
    const [deepFrom, deepTo] = plan.plunge || [from, to];
    if (deepFrom > from + 1e-6) emitter.moveTo(at(deepFrom), LEAD, link, maxStep);
    emitter.moveTo(at(Math.max(deepFrom, deepTo)), LEAD, plunge, maxStep);
    if (deepTo < to - 1e-6) emitter.moveTo(at(to), LEAD, link, maxStep);
    if (to < 1 - 1e-6) emitter.moveTo(b, RAPID, rapid, maxStep);
    return;
  }
  let cut = null;
  if (inStock && kind !== "free") {
    if (kind === "sink" || b.i * b.i + b.j * b.j > 1e-12) cut = inStock(b);
  }
  if (cut === null) emitter.moveTo(b, RAPID, rapid, maxStep);
  else if (kind === "rise") {
    emitter.moveTo(over(b, cut), LEAD, plunge, maxStep);
    emitter.moveTo(b, RAPID, rapid, maxStep);
  } else {
    emitter.moveTo(over(b, cut), RAPID, rapid, maxStep);
    emitter.moveTo(b, LEAD, plunge, maxStep);
  }
}

// Writes one planned link. The first point of the pass arrives as a lead.
// `through`: for a way that goes through stock, where each of its straight
// moves is cut, and where at the plunge feed rather than the link's rate
// (feedPlans), by the stock cells.
export function emitLink(link, emitter, { feed, plunge, rapid, maxStep, inStock = null, through = null, enter = null }) {
  const { options } = link;
  if (link.method !== "retract" && link.slide) {
    const rate = options.linkFeed || feed;
    if (link.slide.height > 1e-3) emitter.moveTo(link.slide.viaFrom, MOVE.LEAD, rate, maxStep);
    emitter.moveTo(link.slide.viaTo, MOVE.LEAD, rate, maxStep);
    // The last little way down onto the cut: at the plunge feed, or, where
    // no more than a skin of stock lies before the cut, at the link's own
    // rate (enter).
    emitter.moveTo(link.to, MOVE.LEAD, enter || plunge, maxStep);
    return;
  }
  const rate = options.linkFeed || feed;
  const move = (a, b, plan, kind) => straight(emitter, a, b, { plan, kind, inStock, plunge, link: rate, rapid, maxStep });
  // Wherever the tool comes to stand at the clearance plane, the part can
  // turn under it: a rotary that has wound up comes back, turning on the spot.
  const unwind = (at) => {
    if (emitter.recenter()) emitter.moveTo(at, MOVE.RAPID, rapid, maxStep);
  };
  const { from, to, route } = link;
  if (from) {
    const side = sidePoses(link, "out", route.out);
    move(from, side.low, through && through.out, "free");
    if (route.outHigh) {
      move(side.low, side.high, through && through.outHigh, "rise");
      unwind(side.high);
    }
  }
  const entry = sidePoses(link, "in", route.in);
  emitter.moveTo(route.inHigh ? entry.high : entry.low, MOVE.RAPID, rapid, maxStep);
  if (route.inHigh) {
    unwind(entry.high);
    move(entry.high, entry.low, through && through.in, "sink");
  }
  // The way in along the axis, down to the cut: the last of it at the plunge
  // feed, and any stock the pass itself has to come through; the rest, through
  // nothing, a rapid. (A tool held nearly flat comes in from straight above
  // instead, and the whole of that at the plunge feed.)
  // The rapid goes no further than link.approachDistance back from the cut:
  // the stock cells were asked about the way in only up to there. Where stock
  // is met before that (the way's feed plan), from there in at the link's
  // rate, and where the tool itself meets it, at the plunge feed.
  const left = apart(entry.low, to);
  const end = enterEnd(link, entry.low);
  const near = end ? apart(end, to) : 0;
  const asFar = near > 1e-6 && left > near + 0.05 ? 1 - near / left : 0;
  const plan = end && through && through.inLow ? through.inLow : null;
  if (plan) {
    // Fractions of the move the plan was made for, the way in as far as the rapid goes.
    const at = (t) => interpolatePose(entry.low, to, (near / left) * t);
    const from = plan.feed[0];
    if (from > 1e-6) emitter.moveTo(at(from), MOVE.RAPID, rapid, maxStep);
    const deep = plan.plunge ? plan.plunge[0] : 1;
    if (deep > from + 1e-6) emitter.moveTo(at(Math.min(deep, 1)), MOVE.LEAD, rate, maxStep);
  } else if (asFar > 1e-6) emitter.moveTo(interpolatePose(entry.low, to, asFar), MOVE.RAPID, rapid, maxStep);
  emitter.moveTo(to, MOVE.LEAD, plunge, maxStep);
}

// The moves of a way through stock that the tool makes between the passes,
// each from one pose to another: out of the pass it leaves and up to the
// clearance plane, down and into the pass it comes to. For the cells to be
// asked about, with where feeding starts on each (feedPlans).
export function throughMoves(link) {
  const { from, to, route } = link;
  const moves = [];
  if (from) {
    const out = sidePoses(link, "out", route.out);
    moves.push({ name: "out", a: from, b: out.low });
    if (route.outHigh) moves.push({ name: "outHigh", a: out.low, b: out.high });
  }
  if (!to) return moves;
  const entry = sidePoses(link, "in", route.in);
  if (route.inHigh) moves.push({ name: "in", a: entry.high, b: entry.low });
  // The way in along the tool axis only as far as the rapid goes: from there the plunge feed is used whatever stands there.
  const end = enterEnd(link, entry.low);
  if (to && apart(entry.low, end || to) > 1e-6) moves.push({ name: "inLow", a: entry.low, b: end || to });
  return moves;
}

// Retract at the end of the program, planned like the links. `riseTo`: the
// height to rise to, where it is not the usual one for the pose (a link's two
// ends stand at one height, which may be higher).
export function planFinal(from, options, reach, shape, lean = false, riseTo = null) {
  const start = backedOut(from, options.clearance);
  const height = riseTo === null ? clearanceHeight(options) + Math.max(0, -belowTip(shape, from.k)) : riseTo;
  const above = over(start, height);
  const link = { from, to: null, options, reach, shape, method: "retract", in: "none", out: null, probes: [], entry: null, exit: { start, above }, height, route: null, lean };
  link.probes.push({ name: "out", poses: [...along(from, start, 0.5), ...along(start, above, 1)] });
  return link;
}

export function emitFinal(link, emitter, { rapid, maxStep, plunge, feed, inStock = null, through = null }) {
  const side = sidePoses(link, "out", link.route.out);
  const rate = link.options.linkFeed || feed;
  straight(emitter, link.from, side.low, { plan: through && through.out, kind: "free", inStock, plunge, link: rate, rapid, maxStep });
  straight(emitter, side.low, side.high, { plan: through && through.outHigh, kind: "rise", inStock, plunge, link: rate, rapid, maxStep });
}
