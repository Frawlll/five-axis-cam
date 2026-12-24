// Auto CAM Wizard: inspects the loaded model, stock setup, machine and tool
// library, then proposes a complete sequence of operations the user can
// generate immediately and tweak afterwards.

import { findAllHoles } from "./pick.js";

const clone = (value) => JSON.parse(JSON.stringify(value));
const round = (value) => Math.round(value * 100) / 100;

// Analyze triangle normals on the STL mesh to understand whether the part is
// prismatic (flat + vertical walls), 3D curved/sloped, or has undercuts.
export function analyzeMesh(positions, origin = [0, 0, 0]) {
  if (!positions || positions.length < 9) {
    return { flatArea: 0, wallArea: 0, curvedArea: 0, undercutArea: 0, totalArea: 0, isCurved: false, hasUndercuts: false, holes: [], holeGroups: [] };
  }
  let flatArea = 0;
  let wallArea = 0;
  let curvedArea = 0;
  let undercutArea = 0;
  const count = positions.length / 9;
  for (let t = 0; t < count; t += 1) {
    const o = t * 9;
    const ax = positions[o + 3] - positions[o], ay = positions[o + 4] - positions[o + 1], az = positions[o + 5] - positions[o + 2];
    const bx = positions[o + 6] - positions[o], by = positions[o + 7] - positions[o + 1], bz = positions[o + 8] - positions[o + 2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-9) continue;
    const area = 0.5 * len;
    const uz = nz / len;
    if (uz > 0.96) flatArea += area;
    else if (uz < -0.96) flatArea += area;
    else if (Math.abs(uz) <= 0.15) wallArea += area;
    else if (uz < -0.15) undercutArea += area;
    else curvedArea += area;
  }
  const totalArea = flatArea + wallArea + curvedArea + undercutArea || 1;
  const holes = findAllHoles(positions, origin);
  // Group detected holes by diameter (within 0.35 mm).
  const holeGroups = [];
  for (const hole of holes) {
    const group = holeGroups.find((g) => Math.abs(g.diameter - hole.diameter) <= 0.35);
    if (group) {
      group.holes.push(hole);
      group.diameter = group.holes.reduce((s, h) => s + h.diameter, 0) / group.holes.length;
    } else {
      holeGroups.push({ diameter: hole.diameter, holes: [hole] });
    }
  }
  holeGroups.sort((a, b) => a.diameter - b.diameter);
  return {
    flatArea,
    wallArea,
    curvedArea,
    undercutArea,
    totalArea,
    isCurved: curvedArea / totalArea > 0.12,
    hasUndercuts: undercutArea / totalArea > 0.05,
    holes,
    holeGroups,
  };
}

// Pick the best tool from the library for a given role.
function pickTool(tools, role, targetDiameter = null) {
  const valid = (tools || []).filter((t) => Number(t.diameter) > 0);
  if (!valid.length) return null;
  const byType = (types) => valid.filter((t) => types.includes(t.type));
  if (role === "face" || role === "rough") {
    const flats = byType(["flat", "bull"]).sort((a, b) => Number(b.diameter) - Number(a.diameter));
    return flats[0] || valid.slice().sort((a, b) => Number(b.diameter) - Number(a.diameter))[0];
  }
  if (role === "finish3d") {
    const balls = byType(["ball", "taperball", "bull"]).sort((a, b) => Number(a.diameter) - Number(b.diameter));
    return balls[0] || valid[0];
  }
  if (role === "finishWall") {
    const flats = byType(["flat", "bull"]).sort((a, b) => Number(a.diameter) - Number(b.diameter));
    return flats[0] || valid[0];
  }
  if (role === "drill" && targetDiameter) {
    const drills = byType(["drill"]).filter((t) => Math.abs(Number(t.diameter) - targetDiameter) <= 0.35);
    if (drills.length) return drills.sort((a, b) => Math.abs(Number(a.diameter) - targetDiameter) - Math.abs(Number(b.diameter) - targetDiameter))[0];
    return null;
  }
  if (role === "bore" && targetDiameter) {
    const flats = byType(["flat", "bull"]).filter((t) => Number(t.diameter) < targetDiameter - 0.25 && Number(t.diameter) >= targetDiameter * 0.2);
    if (flats.length) return flats.sort((a, b) => Number(b.diameter) - Number(a.diameter))[0];
    return null;
  }
  return valid[0];
}

// Build a complete, ordered list of operation objects for the project.
export function planOperations({ project, machine, tools, meta, analysis, options, suggestions }) {
  const { roughing = "adaptive", finishing = "auto", includeFacing = true, includeHoles = true } = options || {};
  // A raw machine record keeps its rotaries; the viewer's carries the chain.
  const rotaries = machine && Array.isArray(machine.chain) && machine.chain.length ? machine.chain : (machine && machine.rotaries) || [];
  const isFiveAxis = rotaries.length >= 2;
  const ops = [];
  let seq = 0;

  const makeOp = (strategy, name, tool, overrides = {}) => {
    const def = meta.strategies[strategy];
    if (!def) return null;
    seq += 1;
    return {
      ...clone(def.defaults),
      ...(suggestions ? suggestions(strategy, tool) : {}),
      ...overrides,
      strategy,
      id: `op-${Date.now().toString(36)}-${seq}`,
      name,
      toolId: tool ? tool.id : null,
      state: "new",
    };
  };

  // 1. Facing if there is stock above the top of the part. The caller passes
  // the measured stock-minus-model top margin (options.topMargin); the
  // project's own saved margin is the fallback.
  const topMargin = Number(options?.topMargin) || Number(project?.setup?.margin?.top) || 0;
  if (includeFacing && topMargin > 0.1 && meta.strategies.facing) {
    const faceTool = pickTool(tools, "face");
    const op = makeOp("facing", "Face top", faceTool);
    if (op) ops.push(op);
  }

  // 2. Roughing.
  if (roughing && roughing !== "none" && meta.strategies[roughing]) {
    const roughTool = pickTool(tools, "rough");
    const leave = finishing && finishing !== "none" ? { stockLeave: 0.3, axialLeave: 0.2 } : { stockLeave: 0, axialLeave: 0 };
    const op = makeOp(roughing, meta.strategies[roughing].title, roughTool, leave);
    if (op) ops.push(op);
  }

  // 3. Finishing.
  let finishStrategy = finishing;
  if (finishStrategy === "auto") {
    if (isFiveAxis && (analysis.hasUndercuts || analysis.isCurved)) finishStrategy = "simultaneous";
    else if (analysis.isCurved) finishStrategy = "scallop";
    else finishStrategy = "waterline";
  }
  if (finishStrategy && finishStrategy !== "none" && meta.strategies[finishStrategy]) {
    const finishTool = finishStrategy === "waterline" ? pickTool(tools, "finishWall") : pickTool(tools, "finish3d");
    const op = makeOp(finishStrategy, meta.strategies[finishStrategy].title, finishTool, { stockLeave: 0, axialLeave: 0 });
    if (op) ops.push(op);
  }

  // 4. Auto-detected holes (drilling if matching drill exists, else helical boring).
  if (includeHoles && analysis.holeGroups.length) {
    for (const group of analysis.holeGroups) {
      const holeList = group.holes.map((h) => ({
        x: Number(h.x.toFixed(3)),
        y: Number(h.y.toFixed(3)),
        top: Number(h.top.toFixed(3)),
        bottom: Number(h.bottom.toFixed(3)),
      }));
      const maxDepth = round(Math.max(...group.holes.map((h) => h.depth)));
      const drill = pickTool(tools, "drill", group.diameter);
      if (drill && meta.strategies.drilling) {
        const op = makeOp("drilling", `Drill Ø${group.diameter.toFixed(1)} mm (${holeList.length})`, drill, {
          holes: holeList,
          depth: maxDepth > 0 ? maxDepth : 10,
        });
        if (op) ops.push(op);
      } else if (meta.strategies.boring) {
        const boreTool = pickTool(tools, "bore", group.diameter);
        const op = makeOp("boring", `Bore Ø${group.diameter.toFixed(1)} mm (${holeList.length})`, boreTool, {
          holes: holeList,
          diameter: round(group.diameter),
          depth: maxDepth > 0 ? maxDepth : 10,
        });
        if (op) ops.push(op);
      }
    }
  }

  return ops;
}
