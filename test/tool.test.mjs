import test from "node:test";
import assert from "node:assert/strict";
import { PART, TOOL_TYPES, normalizeTool, toolIssues, defaultTools, toolPrimitives, toolShape, grownTool, scallopHeight, stepoverForScallop, profileRadius, profileClearance, radiusAtFlute, describeTool, contactTip, inMachine, toolLength, SPINDLE_LENGTH } from "../engine/core/tool.mjs";
import { close, closeVector } from "./helpers.mjs";

const ball = (extra = {}) => normalizeTool({ id: "b", name: "6 mm ballnose", type: "ball", diameter: 6, flute: 18, stickout: 30, number: 1, holderDiameter: 12, flutes: 2, ...extra });

test("every type of tool builds, and each default tool is complete", () => {
  for (const tool of defaultTools()) {
    assert.deepEqual(toolIssues(tool), [], tool.name);
    const built = normalizeTool(tool);
    assert.equal(built.radius, built.diameter / 2);
    assert.ok(built.stickout >= built.flute, tool.name);
    assert.ok(built.tipRadius >= 0);
  }
  assert.deepEqual(TOOL_TYPES, ["flat", "ball", "bull", "taperball", "taper", "chamfer", "drill"]);
  assert.equal(new Set(defaultTools().map((tool) => tool.id)).size, defaultTools().length);
  assert.equal(new Set(defaultTools().map((tool) => tool.number)).size, defaultTools().length);
});

test("dimensions left out follow from the ones given", () => {
  const tool = normalizeTool({ type: "ball", diameter: 6, flute: 18 });
  close(tool.stickout, 38, 1e-9, "stickout is the flute plus 20");
  assert.equal(tool.flutes, 2);
  close(tool.shankDiameter, 6, 1e-9);
  close(tool.holderDiameter, 10, 1e-9, "1.3 × the shank");
  close(tool.holderLength, 40, 1e-9);
  assert.equal(tool.number, 0);
  assert.equal(tool.offset, 0);
  assert.equal(tool.name, "6 mm ball");
});

test("a tool that cannot be built says why", () => {
  const why = (input) => toolIssues(input).join(" ");
  assert.match(why({ type: "laser", diameter: 6, flute: 18 }), /Unknown tool type/);
  assert.match(why({ type: "ball", diameter: 0, flute: 18 }), /diameter/);
  assert.match(why({ type: "ball", diameter: 6, flute: -1 }), /Flute length/);
  assert.match(why({ type: "ball", diameter: 6, flute: 4 }), /at least its diameter/);
  assert.match(why({ type: "bull", diameter: 6, flute: 18, cornerRadius: 4 }), /cannot exceed/);
  assert.match(why({ type: "bull", diameter: 6, flute: 18 }), /Corner radius/);
  assert.match(why({ type: "taperball", diameter: 6, flute: 18, taperAngle: 50 }), /under 45/);
  assert.match(why({ type: "taper", diameter: 6, flute: 18, taperAngle: 89.9 }), /under 89.5/);
  assert.match(why({ type: "chamfer", diameter: 10, flute: 8 }), /Taper angle/);
  assert.match(why({ type: "drill", diameter: 6, flute: 30 }), /point angle/i);
  assert.match(why({ type: "flat", diameter: 10, flute: 25, stickout: 20 }), /Tip to collet/);
  // A bullnose whose corner is the whole radius is a ballnose.
  assert.equal(normalizeTool({ type: "bull", diameter: 6, flute: 18, cornerRadius: 3 }).type, "ball");
});

test("tip radii of the pointed types", () => {
  close(normalizeTool({ type: "taperball", diameter: 6, flute: 20, taperAngle: 5, tipDiameter: 1 }).tipRadius, 0.5);
  close(normalizeTool({ type: "taperball", diameter: 6, flute: 20, taperAngle: 5 }).tipRadius, 3, 1e-9, "no tip given: the whole radius");
  close(normalizeTool({ type: "taper", diameter: 6, flute: 20, taperAngle: 5, tipDiameter: 2 }).tipRadius, 1);
  close(normalizeTool({ type: "chamfer", diameter: 10, flute: 8, taperAngle: 45, tipDiameter: 0 }).tipRadius, 0);
  close(normalizeTool({ type: "drill", diameter: 6, flute: 30, taperAngle: 59 }).tipRadius, 0);
  assert.match(describeTool(defaultTools()[2]), /r1/);
});

test("a ballnose is a sphere on a cylinder of the same radius", () => {
  const primitives = toolPrimitives(ball());
  // Sphere from the tip to the equator, cylinder from the equator to the flute, then shank and holder.
  assert.deepEqual(primitives.map((p) => p.part), [PART.TIP, PART.FLUTE, PART.HOLDER, PART.HOLDER]);
  assert.equal(primitives[0].kind, 0);
  close(primitives[0].h0, 3);
  close(primitives[0].r0, 3);
  close(primitives[1].h0, 3, 1e-9, "the cylinder starts at the equator");
  close(primitives[1].h1, 18);
  close(primitives[1].r0, 3);
  // No waist anywhere below the flute.
  for (let h = 3; h <= 18; h += 0.25) close(profileRadius(ball(), h), 3, 1e-9, `radius at ${h}`);
  close(profileRadius(ball(), 0), 0);
  close(profileRadius(ball(), 1.5), Math.sqrt(9 - 2.25));
  // Above the flute: the shank, then the holder.
  close(profileRadius(ball(), 20), 3);
  close(profileRadius(ball(), 50), 6);
});

test("the other shapes as primitives", () => {
  const flat = toolPrimitives(normalizeTool({ type: "flat", diameter: 10, flute: 25 }));
  assert.equal(flat.length, 3);
  close(flat[0].r0, 5);
  close(flat[0].h1, 25);
  const taper = toolPrimitives(normalizeTool({ type: "taper", diameter: 6, flute: 20, taperAngle: 5, tipDiameter: 1 }));
  // The cone is still widening at the top of the flute: 0.5 + 20 tan 5°.
  assert.equal(taper.length, 3);
  close(taper[0].h1, 20);
  close(taper[0].r1, 0.5 + 20 * Math.tan((5 * Math.PI) / 180), 1e-6);
  assert.ok(profileRadius(normalizeTool({ type: "taper", diameter: 6, flute: 20, taperAngle: 5, tipDiameter: 1 }), 19.999) <= taper[0].r1 + 1e-9, "no step where the flute meets the shank");
  // A short flute on a wide taper: the cone fills it and the cylinder follows.
  const wide = toolPrimitives(normalizeTool({ type: "taper", diameter: 12, flute: 20, taperAngle: 30, tipDiameter: 1 }));
  close(wide[0].h1, 5.5 / Math.tan((30 * Math.PI) / 180), 1e-6);
  close(wide[0].r1, 6, 1e-9);
  close(wide[1].h0, wide[0].h1, 1e-6);
  close(wide[1].r1, 6, 1e-9);
  const drill = toolPrimitives(normalizeTool({ type: "drill", diameter: 6, flute: 30, taperAngle: 59 }));
  close(drill[0].h1, 3 / Math.tan((59 * Math.PI) / 180), 1e-6);
  // A bullnose is a ring of small spheres.
  const bull = toolPrimitives(normalizeTool({ type: "bull", diameter: 6, flute: 18, cornerRadius: 1 }));
  assert.ok(bull.filter((p) => p.kind === 0).length >= 8);
});

test("the shape the engines receive", () => {
  const { primitives, info } = toolShape(ball());
  assert.equal(primitives.length, 4);
  // Total length, largest radius, cutting length, cutting radius: tip to
  // collet 30, then the holder's 40 above it.
  closeVector(info, [70, 6, 18, 3], 1e-9);
  // Stickout 45 and a holder of 40 above it; the holder is 14 across.
  closeVector(toolShape(normalizeTool({ type: "flat", diameter: 10, flute: 25 })).info, [85, 7, 25, 5], 1e-9);
  // A tool that says how long its holder is, is that long.
  close(toolShape(ball({ holderLength: 25 })).info[0], 55, 1e-9);
});

test("a tapered ball's taper ends at its shank", () => {
  const tool = normalizeTool({ type: "taperball", diameter: 1, flute: 35, stickout: 50, taperAngle: 4.68, tipDiameter: 1, shankDiameter: 6.35, holderDiameter: 35, holderLength: 35 });
  const angle = (4.68 * Math.PI) / 180;
  close(profileRadius(tool, 20), 0.5 * Math.cos(angle) + (20 - 0.5 * (1 - Math.sin(angle))) * Math.tan(angle), 1e-9, "still tapering at 20 mm");
  close(profileRadius(tool, 33.1), 3.170, 0.001, "nearly the shank");
  close(profileRadius(tool, 33.3), 3.175, 1e-9, "the shank's width");
  close(profileRadius(tool, 35), 3.175, 1e-9, "the shank's width at the top of the flute");
  const parts = toolPrimitives(tool).filter((p) => p.part === PART.FLUTE);
  assert.equal(parts.length, 2, "a cone, then a cylinder");
  close(parts[0].r1, 3.175, 1e-9);
  close(parts[1].r0, 3.175, 1e-9);
  close(parts[1].h0, parts[0].h1, 1e-9);
  assert.ok(parts[0].h1 > 33 && parts[0].h1 < 33.3, `the taper ends at ${parts[0].h1}`);
  // Its tip sphere is on the axis, whatever the tool's largest diameter.
  const wide = normalizeTool({ type: "taperball", diameter: 6, flute: 35, taperAngle: 4.68, tipDiameter: 1 });
  closeVector(contactTip(wide, [0, 0, 1], [0.6, 0, 0.8], [0, 0, 0]), [0.3, 0, -0.1], 1e-9);
});

test("the spindle nose above the collet, from the machine's settings", () => {
  const tool = ball();
  assert.equal(toolLength(tool), 70, "tip to collet plus the collet, without a spindle");
  assert.equal(inMachine(tool).spindle, null, "a machine that says nothing of its spindle adds none");
  const machine = { spindleGap: 10, spindleDiameter: 65 };
  const hung = inMachine(tool, machine);
  close(toolLength(hung), 80, 1e-9, "the nose is a gap above the collet");
  const parts = toolPrimitives(hung);
  const nose = parts[parts.length - 1];
  assert.equal(nose.part, PART.HOLDER);
  close(nose.h0, 80, 1e-9);
  close(nose.h1, 80 + SPINDLE_LENGTH, 1e-9);
  close(nose.r0, 32.5, 1e-9);
  // As a radius at a height: the collet, then the nose.
  close(profileRadius(hung, 75), 6, 1e-9);
  close(profileRadius(hung, 85), 32.5, 1e-9);
  close(toolShape(hung).info[1], 32.5, 1e-9, "the widest part of the whole tool");
  // A machine that says nothing of its spindle changes nothing.
  assert.equal(toolLength(inMachine(tool, { spindleGap: 10 })), 70);
  assert.equal(toolLength(inMachine(tool, null)), 70);
});

test("stock to leave grows the cutting end", () => {
  const grown = grownTool(ball(), 0.3);
  close(grown.diameter, 6.6);
  close(grown.tipRadius, 3.3);
  close(grown.flute, 18, 1e-9, "the flute stays");
  close(grownTool(normalizeTool({ type: "flat", diameter: 10, flute: 25 }), 0.3).diameter, 10.6);
  close(grownTool(normalizeTool({ type: "taperball", diameter: 6, flute: 20, taperAngle: 5, tipDiameter: 1 }), 0.2).tipRadius, 0.7);
  assert.equal(grownTool(ball(), 0).diameter, 6);
});

test("scallop and stepover are each other's inverse", () => {
  for (const tool of [ball(), normalizeTool({ type: "bull", diameter: 6, flute: 18, cornerRadius: 1 })]) {
    for (const stepover of [0.05, 0.2, 0.8, 1.5]) {
      close(stepoverForScallop(tool, scallopHeight(tool, stepover)), stepover, 1e-6, tool.type);
    }
  }
  // A tilted ball leaves a taller ridge on a slope.
  assert.ok(scallopHeight(ball(), 0.5, 30) > scallopHeight(ball(), 0.5, 0));
  // A flat tool leaves nothing on a flat floor and a taper leaves its angle.
  close(scallopHeight(normalizeTool({ type: "flat", diameter: 10, flute: 25 }), 5), 0);
});

test("clearance of a point from the tool", () => {
  const tool = ball();
  const up = [0, 0, 1];
  // On the axis, 2 up from the tip: that far inside the ball's widest part there.
  close(profileClearance(tool, [0, 0, 2], up), -Math.sqrt(9 - 1), 1e-9);
  // A point just inside the cylinder wall.
  close(profileClearance(tool, [2.9, 0, 10], up), -0.1, 1e-9);
  // Outside.
  close(profileClearance(tool, [3.5, 0, 10], up), 0.5, 1e-9);
  // Below the tip the tool is only its tip point: the distance to it.
  close(profileClearance(tool, [0, 0, -2], up), 2, 1e-9);
  close(profileClearance(tool, [0.5, 0, -1], up), Math.hypot(0.5, 1), 1e-9);
  // A taper's radius at the flute follows its angle.
  close(radiusAtFlute(normalizeTool({ type: "taper", diameter: 6, flute: 20, taperAngle: 5, tipDiameter: 1 })), 0.5 + 20 * Math.tan((5 * Math.PI) / 180), 1e-9);
});
