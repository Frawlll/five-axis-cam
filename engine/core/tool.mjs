// Cutting tools. A tool is described by its dimensions; the geometry engine
// receives it as spheres and frustums arranged along the tool axis, with
// height 0 at the tip and the holder above.
//
// type       shape
// flat       cylinder
// ball       sphere on a cylinder
// bull       flat with a corner radius
// taperball  sphere on a cone (taperAngle is the half angle from the axis)
// taper      cone from tipDiameter to diameter
// chamfer    cone from tipDiameter to diameter, then a cylinder
// drill      point cone (taperAngle is the half angle) on a cylinder

import { rad } from "./vec.mjs";

export const PART = { TIP: 1, FLUTE: 2, HOLDER: 4 };
export const TOOL_TYPES = ["flat", "ball", "bull", "taperball", "taper", "chamfer", "drill"];
// The collet nut and the holder above the tool, when a tool does not say:
// how far up from the collet the tool is drawn and checked. A tool is so long
// from its tip: tip to collet, then this.
export const HOLDER_LENGTH = 40;
// How much of the spindle nose above the collet is drawn and checked, from
// the machine's settings (inMachine).
export const SPINDLE_LENGTH = 60;
const MAX_PRIMITIVES = 24;

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

function nonNegative(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be zero or a positive number.`);
  return number;
}

// Fills in the derived dimensions and rejects anything that cannot be built.
export function normalizeTool(input = {}) {
  const tool = { ...input };
  if (!TOOL_TYPES.includes(tool.type)) throw new Error(`Unknown tool type "${tool.type}".`);
  tool.diameter = positive(tool.diameter, "Tool diameter");
  tool.flute = positive(tool.flute, "Flute length");
  tool.cornerRadius = nonNegative(tool.cornerRadius || 0, "Corner radius");
  tool.taperAngle = nonNegative(tool.taperAngle || 0, "Taper angle");
  tool.tipDiameter = nonNegative(tool.tipDiameter || 0, "Tip diameter");
  const radius = tool.diameter / 2;
  tool.stickout = Number.isFinite(Number(tool.stickout)) && Number(tool.stickout) > 0 ? Number(tool.stickout) : tool.flute + 20;
  if (tool.stickout + 1e-6 < tool.flute) throw new Error("Tip to collet must be at least the flute length.");
  tool.flutes = Number.isFinite(Number(tool.flutes)) && Number(tool.flutes) > 0 ? Math.round(Number(tool.flutes)) : 2;
  tool.number = Number.isFinite(Number(tool.number)) ? Number(tool.number) : 0;
  tool.offset = Number.isFinite(Number(tool.offset)) && Number(tool.offset) > 0 ? Number(tool.offset) : tool.number;
  if (tool.type === "ball" && tool.flute + 1e-6 < tool.diameter) {
    throw new Error("A ballnose flute length must be at least its diameter.");
  }
  if (tool.type === "bull") {
    tool.cornerRadius = positive(tool.cornerRadius, "Corner radius");
    if (tool.cornerRadius > radius + 1e-6) throw new Error("The corner radius cannot exceed the tool radius.");
    if (tool.cornerRadius >= radius - 1e-6) tool.type = "ball";
  }
  if (tool.type === "taperball") {
    tool.taperAngle = positive(tool.taperAngle, "Taper angle");
    if (tool.taperAngle >= 45) throw new Error("A tapered ball taper angle must be under 45 degrees.");
    tool.tipRadius = Math.min(tool.tipDiameter > 0 ? tool.tipDiameter / 2 : radius, radius);
    if (!(tool.tipRadius > 1e-4)) throw new Error("Tip diameter must be greater than zero.");
  } else if (tool.type === "taper" || tool.type === "chamfer") {
    tool.taperAngle = positive(tool.taperAngle, "Taper angle");
    if (tool.taperAngle >= 89.5) throw new Error("The taper angle must be under 89.5 degrees.");
    tool.tipRadius = Math.min(tool.tipDiameter / 2, radius);
  } else if (tool.type === "drill") {
    tool.taperAngle = positive(tool.taperAngle, "Drill point angle");
    tool.tipRadius = 0;
  } else {
    tool.tipRadius = tool.type === "ball" ? radius : 0;
  }
  tool.radius = radius;
  tool.shankDiameter = Number.isFinite(Number(tool.shankDiameter)) && Number(tool.shankDiameter) > 0
    ? Number(tool.shankDiameter)
    : Math.max(tool.diameter, 2 * radiusAtFlute(tool, radius));
  tool.holderDiameter = Number.isFinite(Number(tool.holderDiameter)) && Number(tool.holderDiameter) > 0
    ? Number(tool.holderDiameter)
    : Math.max(tool.shankDiameter * 1.3, tool.shankDiameter + 4);
  tool.holderLength = Number.isFinite(Number(tool.holderLength)) && Number(tool.holderLength) > 0
    ? Number(tool.holderLength)
    : HOLDER_LENGTH;
  tool.id = tool.id || `tool-${tool.type}-${tool.diameter}`;
  tool.name = tool.name || `${tool.diameter} mm ${tool.type}`;
  return tool;
}

// Everything wrong with a tool record, as sentences. Empty when usable.
export function toolIssues(input) {
  try {
    normalizeTool(input);
    return [];
  } catch (error) {
    return [error.message];
  }
}

// The tool as it hangs in a machine: the spindle nose above the collet, when
// the machine says how wide it is and how far above the collet it stands.
// The nose is checked against the part like the holder is.
export function inMachine(tool, machine = null) {
  const gap = Math.max(0, Number(machine && machine.spindleGap) || 0);
  const diameter = Number(machine && machine.spindleDiameter) || 0;
  return diameter > 0 ? { ...tool, spindle: { gap, diameter } } : { ...tool, spindle: null };
}

// From the tool tip up to the spindle nose: tip to collet, the holder above
// it, and the gap between the collet and the spindle.
export function toolLength(tool) {
  return tool.stickout + tool.holderLength + (tool.spindle ? tool.spindle.gap : 0);
}

// Radius of the cutting profile at height h above the tip.
export function radiusAtFlute(tool, radius = tool.diameter / 2) {
  if (tool.type === "taperball") {
    const angle = rad(Number(tool.taperAngle) || 0);
    const tip = tool.tipRadius || Math.min((Number(tool.tipDiameter) || 0) / 2 || radius, radius);
    return tip * Math.cos(angle) + (tool.flute - tip * (1 - Math.sin(angle))) * Math.tan(angle);
  }
  if (tool.type === "taper" || tool.type === "chamfer") {
    return Math.min(radius, (Number(tool.tipDiameter) || 0) / 2 + tool.flute * Math.tan(rad(Number(tool.taperAngle) || 0)));
  }
  return radius;
}

export function profileRadius(tool, height) {
  const h = height;
  const R = tool.radius;
  const shank = tool.shankDiameter / 2;
  if (h >= tool.flute) {
    if (h <= tool.stickout) return shank;
    return tool.spindle && h >= toolLength(tool) ? tool.spindle.diameter / 2 : tool.holderDiameter / 2;
  }
  switch (tool.type) {
    case "ball": {
      // The sphere up to its equator, the cylinder of the same radius above it.
      const d = h - R;
      return h <= R ? Math.sqrt(Math.max(0, R * R - d * d)) : R;
    }
    case "bull": {
      const rc = tool.cornerRadius;
      if (h >= rc) return R;
      const d = h - rc;
      return R - rc + Math.sqrt(Math.max(0, rc * rc - d * d));
    }
    case "taperball": {
      const rb = tool.tipRadius;
      const angle = rad(tool.taperAngle);
      const tangent = rb * (1 - Math.sin(angle));
      if (h < tangent) {
        const d = h - rb;
        return Math.sqrt(Math.max(0, rb * rb - d * d));
      }
      // The taper ends where it is as wide as the shank; above that the
      // flutes are the shank's width.
      return Math.min(rb * Math.cos(angle) + (h - tangent) * Math.tan(angle), taperTop(tool));
    }
    case "taper":
    case "chamfer":
      return Math.min(R, tool.tipRadius + h * Math.tan(rad(tool.taperAngle)));
    case "drill": {
      const point = R / Math.tan(rad(tool.taperAngle));
      return Math.min(R, Math.max(0.02, (R * h) / point));
    }
    default:
      return R;
  }
}

// Signed clearance of a point from the revolved tool: negative inside.
// `d` is the point relative to the tip, `a` the tool axis toward the holder.
export function profileClearance(tool, d, a) {
  const h = d[0] * a[0] + d[1] * a[1] + d[2] * a[2];
  const rho = Math.sqrt(Math.max(0, d[0] * d[0] + d[1] * d[1] + d[2] * d[2] - h * h));
  if (h < 0) return Math.hypot(h, rho);
  return rho - profileRadius(tool, h);
}

// The radius a tapered ball's cone is cut off at: the shank's.
function taperTop(tool) {
  return Math.max(tool.shankDiameter / 2 || 0, tool.tipRadius * Math.cos(rad(tool.taperAngle)));
}

function frustum(h0, r0, h1, r1, part) {
  return { kind: 1, h0, r0, h1, r1, ring: 0, phase: 0, part };
}

function sphere(h, r, part, ring = 0, phase = 0) {
  return { kind: 0, h0: h, r0: r, h1: h + r, r1: r, ring, phase, part };
}

// The tool as spheres and frustums along its axis for the geometry engines.
export function toolPrimitives(tool) {
  const R = tool.radius;
  const flute = tool.flute;
  const shank = tool.shankDiameter / 2;
  const holder = tool.holderDiameter / 2;
  const list = [];
  if (tool.type === "ball") {
    // The ball is a sphere on a cylinder of the same radius from the equator
    // up: with the cylinder starting higher, the model would have a waist
    // the real tool does not, and could miss the flute touching a wall.
    list.push(sphere(R, R, PART.TIP));
    if (flute > R + 1e-6) list.push(frustum(R, R, flute, R, PART.FLUTE));
  } else if (tool.type === "bull") {
    const rc = tool.cornerRadius;
    const ringRadius = R - rc;
    const count = Math.min(18, Math.max(8, Math.ceil((Math.PI * ringRadius) / (0.25 * rc))));
    const grown = rc / Math.cos(Math.PI / count);
    list.push(frustum(0, Math.max(0, R - rc - 0.02), flute, Math.max(0, R - rc - 0.02), PART.TIP));
    for (let k = 0; k < count; k += 1) {
      list.push(sphere(rc, grown, PART.TIP, Math.max(0, R - grown), (k / count) * Math.PI * 2));
    }
    if (flute > rc + 1e-6) list.push(frustum(rc, R, flute, R, PART.FLUTE));
  } else if (tool.type === "taperball") {
    const rb = tool.tipRadius;
    const angle = rad(tool.taperAngle);
    const tangent = rb * (1 - Math.sin(angle));
    list.push(sphere(rb, rb, PART.TIP));
    const top = taperTop(tool);
    // Where the cone has widened to the shank; from there up it is a cylinder.
    const end = Math.max(tangent, Math.min(flute, tangent + (top - rb * Math.cos(angle)) / Math.tan(angle)));
    list.push(frustum(tangent, rb * Math.cos(angle), end, top, PART.FLUTE));
    if (flute > end + 1e-6) list.push(frustum(end, top, flute, top, PART.FLUTE));
  } else if (tool.type === "taper" || tool.type === "chamfer") {
    const slope = Math.tan(rad(tool.taperAngle));
    const full = (R - tool.tipRadius) / slope;
    if (full < flute - 1e-6) {
      list.push(frustum(0, tool.tipRadius, full, R, PART.TIP));
      list.push(frustum(full, R, flute, R, PART.FLUTE));
    } else {
      // The cone is still widening at the top of the flute.
      const top = Math.min(R, tool.tipRadius + flute * slope);
      list.push(frustum(0, Math.max(tool.tipRadius, 0.01), flute, Math.max(top, 0.01), PART.TIP));
    }
  } else if (tool.type === "drill") {
    const point = Math.min(flute, R / Math.tan(rad(tool.taperAngle)));
    list.push(frustum(0, Math.max(0.02, R * 0.004), point, R, PART.TIP));
    if (flute > point + 1e-6) list.push(frustum(point, R, flute, R, PART.FLUTE));
  } else {
    list.push(frustum(0, R, flute, R, PART.TIP));
  }
  if (tool.stickout > flute + 1e-6) list.push(frustum(flute, shank, tool.stickout, shank, PART.HOLDER));
  list.push(frustum(tool.stickout, holder, tool.stickout + tool.holderLength, holder, PART.HOLDER));
  if (tool.spindle) {
    const base = toolLength(tool);
    list.push(frustum(base, tool.spindle.diameter / 2, base + SPINDLE_LENGTH, tool.spindle.diameter / 2, PART.HOLDER));
  }
  return list;
}

// The same cutting end grown by an allowance: resting this on the surface
// leaves that much stock on the walls. Balls grow at the tip, the rest at
// their largest diameter.
export function grownTool(tool, stock) {
  if (!(stock > 0)) return tool;
  const change = { diameter: tool.diameter + 2 * stock };
  if (tool.type === "bull") change.cornerRadius = tool.cornerRadius + stock;
  if (tool.type === "taperball") change.tipDiameter = 2 * (tool.tipRadius + stock);
  return normalizeTool({ ...tool, ...change });
}

// Where the tip of a tool with a round cutting end goes to touch `point` of
// a surface whose normal there is `normal`, the tool held along `axis`: the
// corner's centre a corner radius up the normal, the tip a corner radius
// down the axis from it, and a bull nose's corner ring its radius off the
// axis. With stock to leave it is the grown cutter that touches and the
// real tip that is placed. Null where the tool has no round end, or where
// the surface does not face the tool.
export function contactTip(tool, axis, normal, point, stock = 0) {
  const corner = tool.type === "ball" ? tool.radius : tool.type === "taperball" ? tool.tipRadius : tool.type === "bull" ? tool.cornerRadius : 0;
  if (!(corner > 0) || !normal) return null;
  const length = Math.hypot(normal[0], normal[1], normal[2]);
  if (!(length > 0)) return null;
  const n = [normal[0] / length, normal[1] / length, normal[2] / length];
  const along = n[0] * axis[0] + n[1] * axis[1] + n[2] * axis[2];
  // The round end has no point whose normal leans more than a right angle from the tool's way.
  if (!(along > 1e-6)) return null;
  // A tapered ball's tip sphere is on the axis; a ballnose's or a bull
  // nose's corner ring is not.
  const ring = tool.type === "taperball" ? 0 : tool.radius - corner;
  let ex = n[0] - along * axis[0];
  let ey = n[1] - along * axis[1];
  let ez = n[2] - along * axis[2];
  const across = Math.hypot(ex, ey, ez);
  if (across > 1e-12) {
    ex = (ring * ex) / across;
    ey = (ring * ey) / across;
    ez = (ring * ez) / across;
  } else {
    ex = 0;
    ey = 0;
    ez = 0;
  }
  return [point[0] + (corner + stock) * n[0] - corner * axis[0] + ex, point[1] + (corner + stock) * n[1] - corner * axis[1] + ey, point[2] + (corner + stock) * n[2] - corner * axis[2] + ez];
}

export function toolShape(tool) {
  const primitives = toolPrimitives(tool);
  if (primitives.length > MAX_PRIMITIVES) throw new Error("The tool has too many parts to check.");
  let total = 0;
  let maxRadius = 0;
  let cutLength = 0;
  let cutRadius = 0;
  for (const p of primitives) {
    total = Math.max(total, p.h1);
    maxRadius = Math.max(maxRadius, p.r0, p.r1, p.r1 + p.ring);
    if (p.part !== PART.HOLDER) {
      cutLength = Math.max(cutLength, p.h1);
      cutRadius = Math.max(cutRadius, p.r1 + p.ring);
    }
  }
  return { primitives, info: [total, maxRadius, cutLength, cutRadius] };
}

// Height of the ridge left between two passes `stepover` apart when the tool
// is tilted `tilt` degrees about the feed direction.
export function scallopHeight(tool, stepover, tilt = 0) {
  if (!(stepover > 0)) return 0;
  const angle = rad(Math.min(Math.max(tilt, 0), 80));
  const R = tool.radius;
  if (tool.type === "ball") {
    const effective = R / Math.max(0.05, Math.cos(angle));
    return (stepover * stepover) / (8 * effective) + (stepover / 2) * Math.tan(angle);
  }
  if (tool.type === "bull" || tool.type === "taperball") {
    const rc = tool.type === "bull" ? tool.cornerRadius : tool.tipRadius;
    const flatPart = Math.max(0, stepover - 2 * rc);
    return (Math.min(stepover, 2 * rc) ** 2) / (8 * rc) + flatPart * Math.tan(angle);
  }
  if (tool.type === "taper" || tool.type === "chamfer" || tool.type === "drill") {
    return stepover * Math.tan(rad(tool.taperAngle));
  }
  return stepover * Math.tan(angle);
}

// Suggested stepover for a scallop height with a ball or bullnose tool.
export function stepoverForScallop(tool, scallop, tilt = 0) {
  if (!(scallop > 0)) return tool.radius;
  let low = 0;
  let high = tool.diameter * 2;
  for (let i = 0; i < 40; i += 1) {
    const mid = (low + high) / 2;
    if (scallopHeight(tool, mid, tilt) < scallop) low = mid;
    else high = mid;
  }
  return low;
}

export function defaultTools() {
  return [
    { id: "ball6", name: "6 mm ballnose", type: "ball", diameter: 6, flute: 18, stickout: 30, number: 1, holderDiameter: 12, flutes: 2 },
    { id: "flat10", name: "10 mm flat", type: "flat", diameter: 10, flute: 25, stickout: 40, number: 2, holderDiameter: 20, flutes: 4 },
    { id: "bull6", name: "6 mm bullnose", type: "bull", diameter: 6, flute: 18, stickout: 30, number: 3, cornerRadius: 1, holderDiameter: 12, flutes: 2 },
    { id: "taper6", name: "6 mm taper", type: "taper", diameter: 6, flute: 20, stickout: 30, number: 4, taperAngle: 5, tipDiameter: 1, holderDiameter: 12 },
    { id: "taperball6", name: "6 mm tapered ball, 5 deg", type: "taperball", diameter: 6, flute: 20, stickout: 30, number: 7, taperAngle: 5, tipDiameter: 6, holderDiameter: 12 },
    { id: "taperball1", name: "1 mm tapered ball, 3 deg", type: "taperball", diameter: 1, flute: 8, stickout: 20, number: 8, taperAngle: 3, tipDiameter: 1, holderDiameter: 10 },
    { id: "chamfer10", name: "10 mm chamfer", type: "chamfer", diameter: 10, flute: 8, stickout: 25, number: 5, taperAngle: 45, tipDiameter: 0, holderDiameter: 20 },
    { id: "drill6", name: "6 mm drill", type: "drill", diameter: 6, flute: 30, stickout: 40, number: 6, taperAngle: 59, holderDiameter: 12 },
  ];
}

export function describeTool(tool) {
  const extra = {
    ball: "",
    flat: "",
    bull: ` r${tool.cornerRadius}`,
    taperball: ` ${tool.taperAngle} deg`,
    taper: ` ${tool.taperAngle} deg`,
    chamfer: ` ${tool.taperAngle} deg`,
    drill: ` ${2 * tool.taperAngle} deg point`,
  }[tool.type];
  return `${tool.diameter}${extra} ${tool.type} flute ${tool.flute}`;
}
