// Runs one operation: workpiece setup, the strategy's drive points, the
// assembly into a verified toolpath, and the stock update for the
// operations after it.

import { describeSetup } from "./setup.mjs";
import { normalizeMachine } from "./machine.mjs";
import { inMachine, normalizeTool, toolShape } from "./tool.mjs";
import { assemble } from "./assemble.mjs";
import { STRATEGIES, normalizeOperation } from "./strategies/index.mjs";

const STOCK_CELL = 0.5;

// previousStock: the stock map after the operation before this one (a
// Float32Array from stockAfter); without it the stock starts whole.
// previousSolid: the stock as cells after the operation before this one (a
// Uint8Array from solidAfter). replaySolid cuts the toolpaths of the
// operations before this one into whole cells, for a project saved before
// the stock was kept as cells.
// model: { positions, normals }, the placed model's triangles, for the
// strategies that sample the whole surface.
export async function generateOperation({ backend, modelBounds, operation: input, machine: machineInput, tool: toolInput, setupParams, previousStock = null, previousSolid = null, replaySolid = null, model = null, onProgress = () => {} }) {
  const setup = describeSetup(modelBounds, setupParams);
  // The pivot as this set-up stands it: below the jaw tips, which are as far
  // below the work zero as the set-up says.
  const machine = normalizeMachine(machineInput, setup);
  const tool = inMachine(normalizeTool(toolInput), machine);
  const operation = normalizeOperation(input);
  const definition = STRATEGIES[operation.strategy];
  backend.setOrigin(setup.origin);
  // The stock map carries the material removed by every operation before
  // this one, so it is always kept, and starts from what the last one left.
  await backend.stockInit(setup.stock, { cell: operation.stockCell || STOCK_CELL });
  if (previousStock && previousStock.length === backend.stockTop.length) {
    await backend.stockSet(previousStock);
  }
  // The stock as cells likewise: they tell a face under an overhang from
  // solid stock, where the map above sees only the top.
  await backend.solidInit(setup.stock, { cell: operation.stockCell || STOCK_CELL });
  if (previousSolid && previousSolid.length === backend.solidCells) {
    await backend.solidSet(previousSolid);
  } else if (previousStock && previousStock.length === backend.stockTop.length) {
    await backend.solidFromTop(backend.stockTop);
    // Kept before the cells were: what the toolpaths before cut is cut
    // again, for the map above cannot have seen it from the side.
    if (replaySolid) {
      onProgress(0.02, "Rebuilding the stock");
      await replaySolid();
    }
  }
  const effectiveOperation = operation.stepoverMode === "percent" && Number.isFinite(Number(operation.stepover))
    ? { ...operation, stepover: (Number(operation.stepover) / 100) * tool.diameter }
    : operation;
  const context = { backend, tool, setup, params: effectiveOperation, machine, model, onProgress: (fraction, label) => onProgress(0.05 + 0.45 * fraction, label) };
  let result;
  if (definition.direct) {
    result = await definition.run(context);
  } else {
    const { passes, info, warnings } = await definition.run(context);
    result = await assemble({
      backend,
      tool,
      machine,
      setup,
      passes,
      params: effectiveOperation,
      name: operation.name,
      onProgress: (fraction, label) => onProgress(0.5 + 0.48 * fraction, label),
    });
    // What the assembly found out on the way goes in with the strategy's.
    result.info = { ...info, ...result.info };
    // What could not be done, for the page to show beside the statistics:
    // what the assembly ran into, then what the strategy knew of.
    result.warnings = [...(result.warnings || []), ...(warnings || [])];
  }
  result.setup = setup;
  result.operation = operation;
  await backend.stockCarve(toolShape(tool), result.toolpath.cutPoses(), result.toolpath.cutStarts());
  result.stockAfter = await backend.stockGet();
  result.solidAfter = await backend.solidGet();
  onProgress(1, "Done");
  return result;
}
