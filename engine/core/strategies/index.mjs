// Every operation the program can make, with the fields that describe its
// settings. The interface draws its forms from these, and nothing reaches
// the engine unchecked: normalizeOperation fills the defaults in and
// rejects what cannot be used.

import { parallel, PARALLEL_DEFAULTS } from "./parallel.mjs";
import { simultaneous, SIMULTANEOUS_DEFAULTS } from "./simultaneous.mjs";
import { waterline, WATERLINE_DEFAULTS } from "./waterline.mjs";
import { roughing, ROUGHING_DEFAULTS } from "./roughing.mjs";
import { sideways, SIDEWAYS_DEFAULTS } from "./sideways.mjs";
import { spiral, SPIRAL_DEFAULTS } from "./spiral.mjs";
import { rotary, ROTARY_DEFAULTS } from "./rotary.mjs";
import { indexed, INDEXED_DEFAULTS } from "./indexed.mjs";
import { flanks, FLANKS_DEFAULTS } from "./flanks.mjs";
import { PASS_DIRECTIONS, PASS_DIRECTIONS_HELP } from "./direction.mjs";
import { steep, STEEP_DEFAULTS } from "./steep.mjs";
import { drilling, DRILLING_DEFAULTS, DRILL_CYCLES } from "./drilling.mjs";
import { clearing, ADAPTIVE_DEFAULTS, SPIRAL_ROUGHING_DEFAULTS } from "./clearing.mjs";
import { scallop, pencil, SCALLOP_DEFAULTS, PENCIL_DEFAULTS } from "./scallop.mjs";
import { boring, BORING_DEFAULTS, THREADING_DEFAULTS } from "./boring.mjs";
import { AXIS_MODES } from "../toolaxis.mjs";
import { ORIGIN_CHOICES } from "../setup.mjs";

const number = (key, label, help, extra = {}) => ({ key, label, type: "number", help, ...extra });
const choice = (key, label, options, help, extra = {}) => ({ key, label, type: "choice", options, help, ...extra });
const flag = (key, label, help, extra = {}) => ({ key, label, type: "check", help, ...extra });
const text = (key, label, help, extra = {}) => ({ key, label, type: "text", help, ...extra });
const group = (label, fields, extra = {}) => ({ type: "group", label, fields, ...extra });

// The spindle speed every new operation starts at, whatever its strategy.
const DEFAULT_SPINDLE = 18000;

const AXIS_DEFAULTS = {
  mode: "normal",
  lead: 0,
  lean: 0,
  tilt: 10,
  tiltDirection: 0,
  fixed: [0, 0, 1],
  point: [0, 0, -51.35],
  line: { point: [0, 0, 0], direction: [0, 0, 1] },
  minTilt: 3,
  hold: 8,
  maxTilt: "",
  smoothing: 0,
  lock: 10,
};

export const WORKPIECE_FIELDS = [
  choice("origin", "Work zero", ORIGIN_CHOICES, "Where the program's X0 Y0 Z0 is."),
  number("originOffset.x", "Work zero X", "Model coordinates of the work zero.", { step: 0.001 }),
  number("originOffset.y", "Work zero Y", "Model coordinates of the work zero.", { step: 0.001 }),
  number("originOffset.z", "Work zero Z", "Model coordinates of the work zero.", { step: 0.001 }),
  choice("stockShape", "Stock shape", [["box", "Block"], ["cylinder", "Cylinder (about Z)"]], "Shape of the raw stock."),
  number("stockX", "Stock X", "Block size along X. Leave empty to use the model size.", { step: 0.1 }),
  number("stockY", "Stock Y", "Block size along Y. Leave empty to use the model size.", { step: 0.1 }),
  number("stockZ", "Stock Z", "Stock length along Z.", { step: 0.1 }),
  number("stockDiameter", "Stock diameter", "Diameter of round stock.", { step: 0.1 }),
  number("stockBelow", "Stock below the model", "Stock reaching under the model's lowest point.", { step: 0.1, min: 0 }),
  number("aboveJaws", "Stock zero above jaw tips", "How far the work zero is above the tips of the chuck jaws. The pivot and the chuck are placed from it; 0 puts Z0 on the jaw tips.", { step: 0.1, min: 0 }),
  number("fixtureDiameter", "Chuck / fixture diameter", "A cylinder on the stock centreline the cutter must avoid: the chuck body and jaws, across. 0 for none.", { step: 0.1, min: 0 }),
  number("fixtureTop", "Fixture top above Z0", "Height of the chuck's top above the work zero. Leave empty to put it on the jaw tips.", { step: 0.1 }),
  number("fixtureHeight", "Fixture height", "How far down the fixture reaches.", { step: 1, min: 0 }),
];

const TOOL_AXIS_FIELDS = [
  choice("axis.mode", "Tool axis", AXIS_MODES, "How the tool is held at each point."),
  number("axis.lead", "Lead angle", "Tilt forward along the feed, in degrees.", { step: 0.5 }),
  number("axis.lean", "Lean angle", "Tilt sideways to the left of the feed, in degrees.", { step: 0.5 }),
  number("axis.tilt", "Tilt from the normal", "Tilt away from the surface normal, in degrees.", { step: 0.5, min: 0 }),
  number("axis.tiltDirection", "Tilt direction", "Where the tilt points: 0 forward along the feed, 90 to its left.", { step: 1 }),
  text("axis.fixed", "Fixed direction", "X Y Z of the tool axis in work coordinates."),
  text("axis.point", "Axis point", "X Y Z the tool points to or away from."),
  text("axis.linePoint", "Axis line point", "X Y Z of a point on the line."),
  text("axis.lineDirection", "Axis line direction", "X Y Z along the line."),
  number("axis.minTilt", "Minimum tilt", "Leaning at least this far off vertical keeps C from wandering where the normal has no direction.", { step: 0.5, min: 0 }),
  number("axis.hold", "Azimuth hold", "Under this surface tilt the tool keeps its azimuth instead of following the normal.", { step: 0.5, min: 0 }),
  number("axis.maxTilt", "Maximum tilt", "Cap the tilt below what the machine reaches. Empty for the machine's limit.", { step: 0.5, min: 0 }),
  number("axis.smoothing", "Axis smoothing", "Length over which the tool axis is averaged along the pass.", { step: 0.5, min: 0, unit: "mm" }),
  number("axis.lock", "Lock the table within", "Where one tool direction serves within this angle over a stretch of a pass, B and C are held still there, as in 3-axis milling, and turn in the links between the stretches. The tool stays swivelling where the surface leans steadily further, or where it would not stand clear held still. 0 to swivel throughout.", { step: 1, min: 0, unit: "°" }),
];

const FEEDS_FIELDS = () => group("Feeds and speeds", [
  number("feed", "Feed", "Cutting feed.", { unit: "mm/min", step: 10, min: 1 }),
  number("plunge", "Plunge feed", "Feed for moves in and out along the tool axis.", { unit: "mm/min", step: 10, min: 1 }),
  number("spindle", "Spindle speed", "", { unit: "rpm", step: 100, min: 1 }),
  choice("spindleDirection", "Spindle direction", [["cw", "Clockwise (M3)"], ["ccw", "Counter-clockwise (M4)"]], ""),
]);

const LINKING_FIELDS = () => group("Linking", [
  choice("linking", "Between passes", [["retract", "Retract to the clearance plane"], ["link", "Lift and slide when close and clear"], ["stay-down", "Stay at cutting height when clear"]], ""),
  number("clearance", "Clearance", "Height above the stock for rapids.", { unit: "mm", step: 0.5, min: 0.1 }),
  number("linkDistance", "Link distance", "Pass ends closer than this slide at the link height. Where the tool is tilted (5-axis work), the tool backs out along its own axis and travels low to the next pass whenever that way is clear, however far apart the passes are, instead of rising to the clearance plane; the plane is still used where no low way is clear.", { unit: "mm", step: 0.5, min: 0.1 }),
  number("linkHeight", "Link height", "Lift used by a link.", { unit: "mm", step: 0.1, min: 0.05 }),
  number("maxAngleStep", "Largest rotary step", "Moves are broken so no block turns more than this.", { unit: "deg", step: 1, min: 0.1 }),
]);

const QUALITY_FIELDS = () => group("Stock and quality", [
  number("stockLeave", "Stock to leave", "Material left on the walls for a later operation.", { unit: "mm", step: 0.05, min: 0 }),
  number("axialLeave", "Axial stock to leave", "Material left on the floors.", { unit: "mm", step: 0.05, min: 0 }),
  number("normalSmoothing", "Normal smoothing", "Radius over which surface normals are averaged before steering the tool.", { unit: "mm", step: 0.25, min: 0 }),
  number("maxLift", "Largest lift", "A point that must come out further than this is dropped and linked over. Empty for one flute length.", { unit: "mm", step: 0.5, min: 0.01 }),
  number("maxStock", "Most stock to enter", "A pass lying under more stock than this, left by the operations before, is left out and reported rather than ploughed through. Empty for twice the tool's diameter.", { unit: "mm", step: 0.5, min: 0, optional: true }),
]);

const COMMON_FIELDS = (axis = true, linking = true) => [
  FEEDS_FIELDS(),
  ...(axis ? [group("Tool axis", TOOL_AXIS_FIELDS)] : []),
  ...(linking ? [LINKING_FIELDS()] : []),
  QUALITY_FIELDS(),
];

const pattern = [
  number("stepover", "Stepover", "Distance between passes.", { unit: "mm", step: 0.05, min: 0.01 }),
  number("pointSpacing", "Point spacing", "Distance between points along a pass.", { unit: "mm", step: 0.1, min: 0.02 }),
];

export const STRATEGIES = {
  simultaneous: {
    title: "Simultaneous 5-axis",
    group: "Finishing",
    help: "The whole surface in one operation: every face the machine can reach, in rings around the part from the top down, with the tool held along the surface so all five axes move together.",
    defaults: { ...SIMULTANEOUS_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "link", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", restMaterial: 0, normalSmoothing: "", axis: AXIS_DEFAULTS },
    fields: [
      ...pattern,
      text("center", "Centre", "X Y of the centre the rings are laid around, in work coordinates. Empty for the middle of the model."),
      number("stepdown", "Depth per pass", "Cut down to the surface in passes this deep, measured back along the surface. Empty for one pass straight to the surface, as after roughing.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("crossoverAngle", "Crossover angle", "Faces steeper than this from flat are cut as contours at each height; gentler ones as rings round the centre.", { unit: "deg", step: 1, min: 5, max: 89 }),
      number("reachUnder", "Reach under overhangs", "Faces leaning past what the machine can lean on are cut all the same, with the tool tilted from the surface by up to this: a ball tip touches the surface at its point however it is held, and every point is checked for clearance. Empty for 30° with a ball, bull nose or tapered ball; none with a flat tool.", { unit: "deg", step: 1, min: 0, max: 80, optional: true }),
      number("restMaterial", "Machine only where stock remains", "Cuts only where the stock map still has more than this above the surface. 0 to finish the whole surface.", { unit: "mm", step: 0.05, min: 0 }),
      ...COMMON_FIELDS(),
    ],
    usesStock: (operation) => Number(operation.restMaterial) > 0,
    run: simultaneous,
  },
  parallel: {
    title: "Parallel finish",
    group: "Finishing",
    help: "Straight passes across the part at one stepover, vertical (3-axis) or steered along the surface (5-axis).",
    defaults: { ...PARALLEL_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", restMaterial: 0, skipSteeperThan: "", skipShallowerThan: "", normalSmoothing: "", axis: AXIS_DEFAULTS },
    fields: [
      ...pattern,
      number("angle", "Pass angle", "Direction of the passes in the XY plane; 0 runs along X.", { unit: "deg", step: 1 }),
      choice("direction", "Pass direction", PASS_DIRECTIONS, PASS_DIRECTIONS_HELP),
      number("extension", "Pass extension", "How far passes carry on past the edge of the part. Empty for the tool radius.", { unit: "mm", step: 0.5, min: 0 }),
      number("skipSteeperThan", "Skip surfaces steeper than", "Leaves steeper slopes to another operation. Empty for none.", { unit: "deg", step: 1, min: 0 }),
      number("skipShallowerThan", "Skip surfaces shallower than", "Leaves gentler slopes to another operation. Empty for none.", { unit: "deg", step: 1, min: 0 }),
      number("restMaterial", "Machine only where stock remains", "Cuts only where the stock map still has more than this above the surface.", { unit: "mm", step: 0.05, min: 0 }),
      ...COMMON_FIELDS(),
    ],
    run: parallel,
    usesStock: (operation) => Number(operation.restMaterial) > 0,
  },
  steep: {
    title: "Steep and shallow",
    group: "Finishing",
    help: "Gentle slopes get passes one way and steep slopes passes across them, so walls are not climbed by a single pattern.",
    defaults: { ...STEEP_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "link", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", normalSmoothing: "", axis: AXIS_DEFAULTS },
    fields: [
      ...pattern,
      number("angle", "Pass angle", "Direction of the passes over the gentle slopes.", { unit: "deg", step: 1 }),
      choice("direction", "Pass direction", PASS_DIRECTIONS, PASS_DIRECTIONS_HELP),
      number("crossoverAngle", "Crossover angle", "Steeper than this counts as steep.", { unit: "deg", step: 1, min: 1, max: 89 }),
      number("restMaterial", "Machine only where stock remains", "", { unit: "mm", step: 0.05, min: 0 }),
      ...COMMON_FIELDS(),
    ],
    run: steep,
    usesStock: (operation) => Number(operation.restMaterial) > 0,
  },
  waterline: {
    title: "Waterline finish",
    group: "Finishing",
    help: "The outline of the part at a series of heights: even cusp on steep walls. By default the tool faces the Z axis through the work zero, which suits a trunnion; steer it along the wall or keep it vertical under Tool axis.",
    defaults: { ...WATERLINE_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", normalSmoothing: "", axis: { ...AXIS_DEFAULTS, mode: "to-line", smoothing: 1 } },
    fields: [
      number("stepdown", "Stepdown", "Drop between heights.", { unit: "mm", step: 0.05, min: 0.01 }),
      number("pointSpacing", "Point spacing", "Distance between points along a contour.", { unit: "mm", step: 0.1, min: 0.02 }),
      number("onlySteeperThan", "Only surfaces steeper than", "Contours are cut only where the wall leans more than this from flat. 0 for all.", { unit: "deg", step: 1, min: 0 }),
      number("contourSmoothing", "Contour smoothing", "Passes of smoothing over the traced contours.", { step: 1, min: 0 }),
      flag("fromStockTop", "Start at the stock top", "Begin the first height at the stock instead of the model."),
      flag("climb", "Climb mill", "Keep the uncut material on the tool's right with a clockwise spindle, on its left with a counter-clockwise one. Off for conventional milling."),
      ...COMMON_FIELDS(),
    ],
    run: waterline,
  },
  spiral: {
    title: "Spiral, circular and radial",
    group: "Finishing",
    help: "One continuous spiral, rings, or rays out of a centre.",
    defaults: { ...SPIRAL_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "link", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", normalSmoothing: "", axis: AXIS_DEFAULTS, center: "" },
    fields: [
      choice("mode", "Pattern", [["spiral", "Spiral"], ["circular", "Concentric rings"], ["radial", "Rays from the centre"]], ""),
      ...pattern,
      choice("direction", "Order", [["outward", "From the centre out"], ["inward", "From the outside in"]], ""),
      text("center", "Centre", "X Y of the centre in work coordinates. Empty for the middle of the model."),
      number("restMaterial", "Machine only where stock remains", "", { unit: "mm", step: 0.05, min: 0 }),
      ...COMMON_FIELDS(),
    ],
    run: spiral,
    usesStock: (operation) => Number(operation.restMaterial) > 0,
  },
  scallop: {
    title: "Constant scallop",
    group: "Finishing",
    help: "Passes that follow the edge of the surface inwards, the same distance apart along the surface whatever its slope, so the ridges between them are even. From above, the tool upright. Walls steeper than the limit are left for Waterline finish.",
    defaults: { ...SCALLOP_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "link", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", restMaterial: 0, normalSmoothing: "" },
    fields: [
      number("stepover", "Stepover", "Distance between passes, measured along the surface.", { unit: "mm", step: 0.05, min: 0.03 }),
      number("scallop", "Scallop height", "Height of the ridges to leave; it sets the stepover from the tool. Empty to use the stepover above.", { unit: "mm", step: 0.001, min: 0.0005, optional: true }),
      number("pointSpacing", "Point spacing", "Distance between points along a pass.", { unit: "mm", step: 0.1, min: 0.05 }),
      number("steepest", "Steepest surface", "Surfaces steeper than this from flat are left out.", { unit: "deg", step: 1, min: 5, max: 82 }),
      choice("order", "Order", [["inward", "From the edge in"], ["outward", "From the middle out"]], ""),
      choice("direction", "Milling direction", [["climb", "Climb"], ["conventional", "Conventional"]], "Climb keeps the uncut material on the tool's right with a clockwise spindle."),
      number("restMaterial", "Machine only where stock remains", "Cuts only where the stock map still has more than this above the surface. 0 to finish the whole surface.", { unit: "mm", step: 0.05, min: 0 }),
      ...COMMON_FIELDS(false),
    ],
    usesStock: (operation) => Number(operation.restMaterial) > 0,
    run: scallop,
  },
  pencil: {
    title: "Pencil finish",
    group: "Finishing",
    help: "One pass along every inside corner, where the tool touches both faces at once: cleans out what a larger tool, or passes across the corner, left there. From above, the tool upright. Use a ball or bull nose no smaller than the corner's own radius.",
    defaults: { ...PENCIL_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "link", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", normalSmoothing: "" },
    fields: [
      number("pointSpacing", "Point spacing", "Distance between points along a pass.", { unit: "mm", step: 0.1, min: 0.05 }),
      number("cornerAngle", "Least corner angle", "Corners where the two faces turn less than this are left alone.", { unit: "deg", step: 1, min: 3, max: 85 }),
      number("shortest", "Shortest pass", "Corners shorter than this are left out.", { unit: "mm", step: 0.5, min: 0 }),
      number("sidePasses", "Passes to each side", "Extra passes beside the corner, cut before it. 0 for the corner alone.", { step: 1, min: 0, max: 20 }),
      number("stepover", "Side stepover", "Distance between the extra passes.", { unit: "mm", step: 0.05, min: 0.01 }),
      ...COMMON_FIELDS(false),
    ],
    run: pencil,
  },
  rotary: {
    title: "Rotary",
    group: "Finishing",
    help: "For a part held on the rotary axis: a helix around Z while the part turns. The tool faces the axis; the lead angle turns it into the feed.",
    defaults: { ...ROTARY_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", normalSmoothing: "", center: "" },
    fields: [
      number("pitch", "Feed per revolution", "Drop of the helix per turn of the part.", { unit: "mm", step: 0.05, min: 0.01 }),
      number("pointSpacing", "Point spacing", "", { unit: "mm", step: 0.1, min: 0.02 }),
      number("leadAngle", "Lead angle", "Tool axis turned from facing the axis towards the feed.", { unit: "deg", step: 0.5 }),
      choice("direction", "Direction", [["climb", "Climb"], ["conventional", "Conventional"]], ""),
      flag("fromStockTop", "Start at the stock top", ""),
      text("center", "Axis", "X Y of the rotary axis in work coordinates. Empty for the middle of the model."),
      FEEDS_FIELDS(),
      LINKING_FIELDS(),
      QUALITY_FIELDS(),
    ],
    run: rotary,
  },
  indexed: {
    title: "Indexed 3+2",
    group: "Finishing",
    help: "The part is finished from a list of fixed directions: the table indexes to each, and the surfaces that face it are cut in straight passes with the rotaries standing still. A surface that faces several directions is cut from the nearest. For a turned part, a ring of directions round it makes an indexed finish in place of turning it.",
    defaults: { ...INDEXED_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", normalSmoothing: "" },
    fields: [
      text("directions", "Directions", "One tool direction per line as X Y Z in work coordinates, top first.", { multiline: true }),
      number("coneAngle", "Cone angle", "A surface belongs to a direction when its normal is within this of it.", { unit: "deg", step: 1, min: 1, max: 89 }),
      ...pattern,
      number("angle", "Pass angle", "Direction of the passes in the plane across the tool: 0 round the part, 90 along it.", { unit: "deg", step: 1 }),
      choice("direction", "Pass direction", PASS_DIRECTIONS, PASS_DIRECTIONS_HELP),
      choice("overlap", "Where directions overlap", [["nearest", "Cut from the nearest direction"], ["all", "Cut from every direction within the cone"]], "A surface that faces several directions: cut once, from the one it faces most squarely, or from each of them."),
      group("Limits", [
        number("zMin", "From height", "Cut the surface from this height up, in work coordinates. Leave empty for the model's bottom.", { unit: "mm", step: 0.5, optional: true }),
        number("zMax", "To height", "Cut the surface up to this height. Leave empty for the model's top.", { unit: "mm", step: 0.5, optional: true }),
      ]),
      FEEDS_FIELDS(),
      LINKING_FIELDS(),
      QUALITY_FIELDS(),
    ],
    run: indexed,
  },
  flanks: {
    title: "Flank finish",
    group: "Finishing",
    help: "The part is sliced by a level plane in the middle of the height band, and round that outline a pass runs along Z at every sample, with the ball leaning against the wall from the side it faces. For grooves, slots and splines too narrow for the tool to stand over: each is cut along its length, with the table still while the tool travels. For walls that stand straight along Z through the band; holes in the slice are left alone.",
    defaults: { ...FLANKS_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "link", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, stockLeave: 0, axialLeave: 0, maxLift: "", normalSmoothing: "" },
    fields: [
      ...pattern,
      number("tilt", "Lean of the tool", "How far the tool leans from vertical towards each wall, over the space in front of it. A groove needs enough lean for the shank to clear the wall across it.", { unit: "deg", step: 5, min: 1, max: 85 }),
      number("outward", "Swing to the outside", "How far the lean swings from straight at the wall towards the outside of the part, so that over a groove the shank passes the wall across rather than into it. 0 to lean straight at the wall.", { unit: "deg", step: 5, min: 0, max: 80 }),
      number("onlySteeperThan", "Only surfaces steeper than", "The outline is cut only where the wall leans more than this from flat. 0 for all.", { unit: "deg", step: 1, min: 0 }),
      number("contourSmoothing", "Contour smoothing", "Passes of smoothing over the traced outline.", { step: 1, min: 0 }),
      choice("direction", "Pass direction", [["zigzag", "Both ways: down one, up the next"], ["one-way", "One way: up each"]], "The passes run along the wall with the feed square to it, where climb and conventional milling do not apply."),
      group("Limits", [
        number("zMin", "From height", "Run the passes from this height up, in work coordinates. Leave empty for the model's bottom.", { unit: "mm", step: 0.5, optional: true }),
        number("zMax", "To height", "Run the passes up to this height. Leave empty for the model's top.", { unit: "mm", step: 0.5, optional: true }),
      ]),
      FEEDS_FIELDS(),
      LINKING_FIELDS(),
      QUALITY_FIELDS(),
    ],
    run: flanks,
  },
  roughing: {
    title: "Roughing",
    group: "Roughing",
    help: "Stock comes off one layer at a time, from above. What that leaves beside tall walls and under overhangs is then cut with the part turned to the positions that reach the most of it, layers square to the tool: the positions are found by measuring what each would take off.",
    defaults: { ...ROUGHING_DEFAULTS, feed: 800, plunge: 300, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, maxLift: "", normalSmoothing: "" },
    fields: [
      number("stepdown", "Stepdown", "Depth removed per layer, from above and from every other position alike.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("stepover", "Stepover", "", { unit: "mm", step: 0.1, min: 0.05 }),
      number("pointSpacing", "Point spacing", "", { unit: "mm", step: 0.1, min: 0.05 }),
      number("angle", "Pass angle", "", { unit: "deg", step: 1 }),
      choice("direction", "Pass direction", PASS_DIRECTIONS, PASS_DIRECTIONS_HELP),
      QUALITY_FIELDS(),
      number("rampLength", "Ramp length", "A pass that starts in material ramps in over this distance. 0 to plunge.", { unit: "mm", step: 0.5, min: 0 }),
      number("rampFeed", "Ramp feed", "Percent of the cutting feed on ramps.", { unit: "%", step: 5, min: 1, max: 100 }),
      flag("fromStockTop", "Start at the stock top", "Layers start at the stock instead of the model top."),
      group("Indexing", [
        choice("indexing", "Index the part", [["auto", "Where from above cannot reach"], ["none", "From above only"]], "After the layers from above, the table is turned to the positions that reach the most of what they left, and layers square to the tool are cut from each. For every position tried, what it would take off is measured first; a position is used only if that is worth a retract and a turn."),
        number("indexLimit", "Most index positions", "How many times the table may be turned for one roughing. 0 for as many as take off stock worth a turn.", { step: 1, min: 0 }),
        number("indexLeast", "Least stock for one position", "A position that would take off less than this is not used. Empty for what 10 mm of a full-width pass, one layer deep, takes off.", { unit: "cm³", step: 0.1, min: 0, optional: true }),
      ]),
      FEEDS_FIELDS(),
      LINKING_FIELDS(),
    ],
    run: roughing,
    needsStock: true,
  },
  adaptive: {
    title: "Adaptive roughing",
    group: "Roughing",
    help: "Stock comes off in deep layers with a narrow, steady bite: the way is steered so the cutter never takes more than the width of cut, not even in corners. It starts from the open side of the stock, or down a helix where there is none. From above only; follow it with Roughing for what is under overhangs.",
    defaults: { ...ADAPTIVE_DEFAULTS, feed: 800, plunge: 300, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "link", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, maxLift: "", normalSmoothing: "" },
    fields: [
      number("stepdown", "Stepdown", "Depth removed per layer. With a narrow cut this can be deep, up to the flute length.", { unit: "mm", step: 0.5, min: 0.05 }),
      number("stepover", "Width of cut", "The most the cutter bites off sideways, held to within a quarter. At most half the tool's diameter.", { unit: "mm", step: 0.1, min: 0.05 }),
      number("pointSpacing", "Point spacing", "", { unit: "mm", step: 0.1, min: 0.05 }),
      choice("direction", "Milling direction", [["climb", "Climb"], ["conventional", "Conventional"]], "Climb keeps the uncut material on the tool's right with a clockwise spindle."),
      QUALITY_FIELDS(),
      number("helixAngle", "Helix angle", "How steeply the tool goes down where it has to start in solid stock.", { unit: "deg", step: 0.5, min: 0.5, max: 20 }),
      number("rampFeed", "Helix feed", "Percent of the cutting feed on the way down.", { unit: "%", step: 5, min: 1, max: 100 }),
      flag("fromStockTop", "Start at the stock top", "Layers start at the stock instead of the model top."),
      FEEDS_FIELDS(),
      LINKING_FIELDS(),
    ],
    run: clearing,
    needsStock: true,
  },
  spiralrough: {
    title: "Spiral roughing",
    group: "Roughing",
    help: "Every layer is one spiral from outside the stock in to its middle, without the turns of straight rows. Best on round stock and parts; where the model stands in the way the spiral is broken and picked up again beyond it. From above only.",
    defaults: { ...SPIRAL_ROUGHING_DEFAULTS, feed: 800, plunge: 300, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "link", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, maxLift: "", normalSmoothing: "" },
    fields: [
      number("stepdown", "Stepdown", "Depth removed per layer.", { unit: "mm", step: 0.1, min: 0.05 }),
      number("stepover", "Stepover", "How much nearer the middle each turn is.", { unit: "mm", step: 0.1, min: 0.05 }),
      number("pointSpacing", "Point spacing", "", { unit: "mm", step: 0.1, min: 0.05 }),
      choice("direction", "Milling direction", [["climb", "Climb"], ["conventional", "Conventional"]], "Climb keeps the uncut material on the tool's right with a clockwise spindle."),
      QUALITY_FIELDS(),
      number("rampLength", "Ramp length", "A piece that starts in material ramps in over this distance. 0 to plunge.", { unit: "mm", step: 0.5, min: 0 }),
      number("rampFeed", "Ramp feed", "Percent of the cutting feed on ramps.", { unit: "%", step: 5, min: 1, max: 100 }),
      flag("fromStockTop", "Start at the stock top", "Layers start at the stock instead of the model top."),
      FEEDS_FIELDS(),
      LINKING_FIELDS(),
    ],
    run: clearing,
    needsStock: true,
  },
  facing: {
    title: "Facing",
    group: "Roughing",
    help: "Squaring the top of the stock down to the model, layer by layer.",
    // Facing always starts at the stock top and never indexes the part.
    defaults: (() => {
      const { fromStockTop, indexing, indexLimit, indexLeast, ...rest } = ROUGHING_DEFAULTS;
      void fromStockTop;
      void indexing;
      void indexLimit;
      void indexLeast;
      return { ...rest, strategy: "facing", stepdown: 0.5, stepover: 6, pointSpacing: 1, feed: 800, plunge: 300, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, maxLift: "", stockLeave: 0, axialLeave: 0.2, rampLength: 0 };
    })(),
    fields: [
      number("stepdown", "Stepdown", "Depth removed per layer.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("stepover", "Stepover", "", { unit: "mm", step: 0.5, min: 0.05 }),
      number("pointSpacing", "Point spacing", "", { unit: "mm", step: 0.5, min: 0.05 }),
      number("angle", "Pass angle", "", { unit: "deg", step: 1 }),
      choice("direction", "Pass direction", PASS_DIRECTIONS, PASS_DIRECTIONS_HELP),
      number("axialLeave", "Stock to leave", "Material left above the model.", { unit: "mm", step: 0.05, min: 0 }),
      number("stockLeave", "Stock to leave on the walls", "How far the cutter keeps off the model's sides.", { unit: "mm", step: 0.05, min: 0 }),
      number("rampLength", "Ramp length", "A pass that starts in material ramps in over this distance. 0 to plunge.", { unit: "mm", step: 0.5, min: 0 }),
      number("rampFeed", "Ramp feed", "Percent of the cutting feed on ramps.", { unit: "%", step: 5, min: 1, max: 100 }),
      number("maxLift", "Largest lift", "A point that must come out further than this is dropped and linked over. Empty for one flute length.", { unit: "mm", step: 0.5, min: 0.01 }),
      FEEDS_FIELDS(),
      LINKING_FIELDS(),
    ],
    run: roughing,
    needsStock: true,
  },
  sideways: {
    title: "Roughing from the sides",
    group: "Roughing",
    help: "What roughing from above leaves beside steep faces and under overhangs, taken off with the tool turned to come in from a face of the stock: in layers from that face inward, as far as the cutter can go before the model stops it. Roughing with indexing on does this by itself, from the positions it measures to be best; this one is for cutting a face of the stock in particular, with settings of its own.",
    defaults: { ...SIDEWAYS_DEFAULTS, feed: 800, plunge: 300, spindle: DEFAULT_SPINDLE, spindleDirection: "cw", linking: "retract", clearance: 5, linkDistance: 10, linkHeight: 1, maxAngleStep: 5, maxLift: "", normalSmoothing: "" },
    fields: [
      choice("sides", "Sides", [["all", "All four"], ["-x", "-X face"], ["+x", "+X face"], ["-y", "-Y face"], ["+y", "+Y face"]], "The faces of the stock the cutter comes in from. The table turns the part to face each one."),
      number("stepdown", "Stepdown", "Depth removed per layer, in from the face.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("stepover", "Stepover", "", { unit: "mm", step: 0.1, min: 0.05 }),
      number("pointSpacing", "Point spacing", "", { unit: "mm", step: 0.1, min: 0.05 }),
      QUALITY_FIELDS(),
      number("rampLength", "Ramp length", "A pass that starts in material ramps in over this distance. 0 to plunge.", { unit: "mm", step: 0.5, min: 0 }),
      number("rampFeed", "Ramp feed", "Percent of the cutting feed on ramps.", { unit: "%", step: 5, min: 1, max: 100 }),
      FEEDS_FIELDS(),
      LINKING_FIELDS(),
    ],
    run: sideways,
    needsStock: true,
  },
  drilling: {
    title: "Drilling",
    group: "Other",
    help: "Holes from a list as canned cycles.",
    defaults: { ...DRILLING_DEFAULTS, feed: 100, spindle: DEFAULT_SPINDLE, spindleDirection: "cw" },
    fields: [
      text("holes", "Holes", "One hole per line: X Y, or X Y depth, or X Y top bottom.", { multiline: true }),
      choice("cycle", "Cycle", DRILL_CYCLES, ""),
      number("depth", "Depth", "Depth of every hole that does not give its own.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("peck", "Peck", "Depth of each peck.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("dwell", "Dwell", "Seconds at the bottom.", { unit: "s", step: 0.1, min: 0 }),
      number("clearance", "Clearance above the hole", "", { unit: "mm", step: 0.5, min: 0.1 }),
      number("rapidHeight", "Rapid height", "Height above the hole where the feed begins.", { unit: "mm", step: 0.1, min: 0.1 }),
      number("pitch", "Tap pitch", "Thread pitch for a tap cycle.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("feed", "Feed", "", { unit: "mm/min", step: 10, min: 1 }),
      number("spindle", "Spindle speed", "", { unit: "rpm", step: 100, min: 1 }),
      choice("spindleDirection", "Spindle direction", [["cw", "Clockwise (M3)"], ["ccw", "Counter-clockwise (M4)"]], ""),
    ],
    run: drilling,
    direct: true,
  },
  boring: {
    title: "Helical boring",
    group: "Other",
    help: "Holes larger than the tool, cut by circling down inside them and once round on the floor. No hole needs drilling first. The hole must be in the model.",
    defaults: { ...BORING_DEFAULTS, feed: 500, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw" },
    fields: [
      text("holes", "Holes", "One hole per line: X Y, or X Y depth, or X Y top bottom.", { multiline: true }),
      number("diameter", "Hole diameter", "Finished diameter.", { unit: "mm", step: 0.1, min: 0.1 }),
      number("depth", "Depth", "Depth of every hole that does not give its own.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("pitch", "Drop per turn", "How far down each turn goes.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("stepover", "Stepover", "Between one circle and the next, in a hole too wide to cut in one.", { unit: "mm", step: 0.1, min: 0.01 }),
      number("stockLeave", "Stock to leave", "Material left on the wall.", { unit: "mm", step: 0.05, min: 0 }),
      number("clearance", "Clearance", "Height above the stock for rapids.", { unit: "mm", step: 0.5, min: 0.1 }),
      number("rapidHeight", "Rapid height", "Height above the hole where the feed begins.", { unit: "mm", step: 0.1, min: 0.1 }),
      number("feed", "Feed", "Feed of the cutting edge along the wall; the tool's centre goes slower.", { unit: "mm/min", step: 10, min: 1 }),
      number("plunge", "Plunge feed", "", { unit: "mm/min", step: 10, min: 1 }),
      number("spindle", "Spindle speed", "", { unit: "rpm", step: 100, min: 1 }),
      choice("spindleDirection", "Spindle direction", [["cw", "Clockwise (M3)"], ["ccw", "Counter-clockwise (M4)"]], ""),
    ],
    run: boring,
    direct: true,
  },
  threading: {
    title: "Thread milling",
    group: "Other",
    help: "Internal 60° threads (metric, UN) milled in a hole that is already there. Enter the thread mill as a flat tool: its cutting diameter, the height of its teeth as flute length, and its neck as shank diameter. The depth is where the tool's tip goes; the last half turn at each end is the way in and out.",
    defaults: { ...THREADING_DEFAULTS, feed: 200, plunge: 200, spindle: DEFAULT_SPINDLE, spindleDirection: "cw" },
    fields: [
      text("holes", "Holes", "One hole per line: X Y, or X Y depth, or X Y top bottom.", { multiline: true }),
      number("diameter", "Thread diameter", "Nominal (major) diameter: 8 for M8. Adjust it to fit the gauge.", { unit: "mm", step: 0.01, min: 0.5 }),
      number("pitch", "Thread pitch", "", { unit: "mm", step: 0.05, min: 0.1 }),
      number("depth", "Depth", "How deep the tip goes in every hole that does not give its own.", { unit: "mm", step: 0.1, min: 0.01 }),
      choice("hand", "Thread hand", [["right", "Right-hand"], ["left", "Left-hand"]], ""),
      number("rows", "Rows of teeth", "How many pitches the cutter makes at once. 1 for a single-point thread mill.", { step: 1, min: 1, max: 60 }),
      number("radialPasses", "Passes", "How many times round before the thread is at full depth.", { step: 1, min: 1, max: 10 }),
      number("clearance", "Clearance", "Height above the stock for rapids.", { unit: "mm", step: 0.5, min: 0.1 }),
      number("rapidHeight", "Rapid height", "Height above the hole where the feed begins.", { unit: "mm", step: 0.1, min: 0.1 }),
      number("feed", "Feed", "Feed of the cutting edge along the thread; the tool's centre goes slower.", { unit: "mm/min", step: 10, min: 1 }),
      number("plunge", "Plunge feed", "", { unit: "mm/min", step: 10, min: 1 }),
      number("spindle", "Spindle speed", "", { unit: "rpm", step: 100, min: 1 }),
      choice("spindleDirection", "Spindle direction", [["cw", "Clockwise (M3)"], ["ccw", "Counter-clockwise (M4)"]], ""),
    ],
    run: boring,
    direct: true,
    needsStock: true,
  },
};

const STEPOVER_MODE_FIELD = choice("stepoverMode", "Stepover as", [["mm", "Distance (mm)"], ["percent", "% of tool diameter"]], "Set stepover in millimetres or as a percentage of the tool's diameter.");
for (const definition of Object.values(STRATEGIES)) {
  const index = definition.fields.findIndex((field) => field.key === "stepover");
  if (index >= 0) {
    definition.defaults.stepoverMode = "mm";
    definition.fields.splice(index + 1, 0, STEPOVER_MODE_FIELD);
  }
}

// A text field holding numbers ("X Y" or "X Y Z") becomes an array.
function parseNumbers(value, count, label) {
  if (Array.isArray(value)) return value.map(Number);
  const parts = String(value ?? "").trim().split(/[\s,]+/).filter(Boolean);
  if (!parts.length) return null;
  const out = parts.map(Number);
  if (out.length !== count || !out.every(Number.isFinite)) throw new Error(`${label} needs ${count} numbers.`);
  return out;
}

function parseHoles(value) {
  if (Array.isArray(value)) return value;
  return String(value ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const parts = line.split(/[\s,]+/).map(Number);
    if (parts.length < 2 || !parts.every(Number.isFinite)) throw new Error(`A hole line "${line}" needs two to four numbers: X Y [depth] or X Y top bottom.`);
    if (parts.length === 2) return { x: parts[0], y: parts[1] };
    if (parts.length === 3) return { x: parts[0], y: parts[1], depth: parts[2] };
    return { x: parts[0], y: parts[1], top: parts[2], bottom: parts[3] };
  });
}

const get = (object, key) => key.split(".").reduce((value, part) => (value === undefined || value === null ? undefined : value[part]), object);
const set = (object, key, value) => {
  const parts = key.split(".");
  let at = object;
  parts.slice(0, -1).forEach((part) => {
    if (!at[part] || typeof at[part] !== "object") at[part] = {};
    at = at[part];
  });
  at[parts[parts.length - 1]] = value;
  return object;
};

export const fieldList = (definition) => definition.fields.flatMap((field) => (field.type === "group" ? field.fields : [field]));

// What a finished run leaves on the operation record.
const RESULTS = new Set(["state", "error", "letters", "stats", "info", "warnings", "workpiece", "generatedAt", "cycles", "updatedAt"]);

// The operation with every default filled in and every number checked.
// Throws with a sentence naming the first setting that cannot be used.
export function normalizeOperation(input = {}) {
  const definition = STRATEGIES[input.strategy];
  if (!definition) throw new Error(`Unknown operation type "${input.strategy}".`);
  // Operations without tool axis settings hold the tool vertically.
  const operation = { ...definition.defaults, axis: { mode: "vertical", ...(definition.defaults.axis || {}) } };
  for (const [key, value] of Object.entries(input)) {
    // Results of the last run are the server's to keep, not settings.
    if (value === undefined || RESULTS.has(key)) continue;
    if (key === "axis" && value && typeof value === "object" && !Array.isArray(value)) operation.axis = { ...operation.axis, ...value };
    else operation[key] = value;
  }
  operation.strategy = input.strategy;
  operation.name = String(operation.name || definition.title).trim() || definition.title;
  for (const field of fieldList(definition)) {
    const value = get(operation, field.key);
    if (field.type === "number") {
      if (value === "" || value === undefined || value === null) {
        // Left empty: the default when it is a number, otherwise nothing.
        const fallback = get(definition.defaults, field.key);
        if (typeof fallback === "number") set(operation, field.key, fallback);
        else if (!(field.optional === true || fallback === "")) throw new Error(`${field.label} is needed.`);
        continue;
      }
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw new Error(`${field.label} must be a number.`);
      if (field.min !== undefined && parsed < field.min) throw new Error(`${field.label} cannot be below ${field.min}.`);
      if (field.max !== undefined && parsed > field.max) throw new Error(`${field.label} cannot be above ${field.max}.`);
      set(operation, field.key, parsed);
    } else if (field.type === "choice") {
      if (!field.options.some(([id]) => id === value)) throw new Error(`${field.label} must be one of: ${field.options.map(([, label]) => label).join(", ")}.`);
    } else if (field.type === "check") {
      set(operation, field.key, value === true || value === "true" || value === 1);
    }
  }
  if (operation.axis.mode === "fixed") operation.axis.fixed = parseNumbers(operation.axis.fixed, 3, "Fixed direction") || AXIS_DEFAULTS.fixed;
  if (["from-point", "to-point"].includes(operation.axis.mode)) {
    operation.axis.point = parseNumbers(operation.axis.point, 3, "Axis point");
    if (!operation.axis.point) throw new Error("The tool axis point needs three numbers: X Y Z.");
  }
  if (["from-line", "to-line"].includes(operation.axis.mode)) {
    const point = parseNumbers(operation.axis.linePoint ?? (operation.axis.line && operation.axis.line.point), 3, "Axis line point");
    const direction = parseNumbers(operation.axis.lineDirection ?? (operation.axis.line && operation.axis.line.direction), 3, "Axis line direction");
    if (!point || !direction) throw new Error("The tool axis line needs a point and a direction, three numbers each.");
    if (Math.hypot(...direction) < 1e-9) throw new Error("The tool axis line direction cannot be zero.");
    operation.axis.line = { point, direction };
  }
  if (operation.center !== undefined && operation.center !== "") {
    const center = parseNumbers(operation.center, 2, "Centre");
    if (!center) throw new Error("The centre needs two numbers: X Y.");
    operation.center = center;
  }
  if (operation.strategy === "indexed") {
    const text = Array.isArray(operation.directions) ? operation.directions.map((d) => d.join(" ")).join("\n") : String(operation.directions ?? "");
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const directions = lines.map((line) => {
      const parts = line.split(/[\s,]+/).map(Number);
      if (parts.length !== 3 || !parts.every(Number.isFinite)) throw new Error(`An indexed direction "${line}" needs three numbers: X Y Z.`);
      return parts;
    });
    if (!directions.length) throw new Error("Indexed machining needs at least one direction.");
    operation.directions = directions;
  }
  if (["drilling", "boring", "threading"].includes(operation.strategy)) operation.holes = parseHoles(operation.holes);
  return operation;
}

// Everything wrong with an operation, for the interface. Empty when usable.
export function operationIssues(input) {
  try {
    normalizeOperation(input);
    return [];
  } catch (error) {
    return [error.message];
  }
}

// Operation as plain data for saving, with the defaults left out where
// they were never set is unnecessary: the whole thing is small.
export function serializeOperation(operation) {
  return JSON.parse(JSON.stringify(operation));
}
