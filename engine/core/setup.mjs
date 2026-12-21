// Workpiece setup: where the work zero sits, the stock, the part the cutter
// must stay clear of, and how much material is left for later operations.
// Everything here is in work coordinates unless noted; `origin` is the work
// zero in placed-model coordinates, so model = work + origin.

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

export const ORIGIN_CHOICES = [
  ["stock-center-bottom", "Stock: centre of the bottom face (the usual one on a rotary table)"],
  ["stock-min", "Stock: bottom corner (X0 Y0 at a corner, Z0 at the bottom)"],
  ["stock-top-center", "Stock: top centre"],
  ["model-top-center", "Model: top centre"],
  ["model-center-bottom", "Model: centre of the bottom"],
  ["model-min", "Model: bottom corner"],
  ["custom", "Custom offset"],
];

// The work zero a new project starts with: over the centre of a rotary
// table, or at a corner on a machine without one.
export function defaultOrigin(machine) {
  const table = Boolean(machine && Array.isArray(machine.rotaries) && machine.rotaries.some((rotary) => rotary.mount === "table"));
  return table ? "stock-center-bottom" : "stock-min";
}

// modelBounds: { min, max } of the placed model in millimetres.
// params: { origin, originOffset, stockShape, stockX, stockY, stockZ,
//           stockDiameter, stockBelow, aboveJaws, fixtureDiameter,
//           fixtureTop, fixtureHeight, radialLeave, axialLeave }
export function describeSetup(modelBounds, params = {}) {
  const bounds = modelBounds;
  const radialLeave = params.radialLeave === undefined || params.radialLeave === "" ? 0 : nonNegative(params.radialLeave, "Radial stock to leave");
  const axialLeave = params.axialLeave === undefined || params.axialLeave === "" ? 0 : nonNegative(params.axialLeave, "Axial stock to leave");
  const below = params.stockBelow === undefined || params.stockBelow === "" ? 0 : nonNegative(params.stockBelow, "Stock below the model");
  // How far the work zero stands above the tips of the chuck jaws: the pivot
  // (machine.mjs pivotIn) and the chuck's top are placed from it.
  const aboveJaws = params.aboveJaws === undefined || params.aboveJaws === "" ? 0 : nonNegative(params.aboveJaws, "Stock zero above jaw tips");
  const centerX = (bounds.min[0] + bounds.max[0]) / 2;
  const centerY = (bounds.min[1] + bounds.max[1]) / 2;
  let stockMin;
  let stockMax;
  let shape = "box";
  let diameter = null;
  const hasBox = params.stockX !== undefined && params.stockX !== "" && params.stockY !== undefined && params.stockY !== "" && params.stockZ !== undefined && params.stockZ !== "";
  if (params.stockShape === "cylinder") {
    diameter = positive(params.stockDiameter, "Stock diameter");
    const height = positive(params.stockZ, "Stock length");
    const radius = diameter / 2;
    const halfX = (bounds.max[0] - bounds.min[0]) / 2;
    const halfY = (bounds.max[1] - bounds.min[1]) / 2;
    // How far the model reaches from the stock's centre in X and Y: from its
    // points where they are known (mesh.mjs bounds), else its box's corners.
    const reach = Number.isFinite(bounds.footprint) ? bounds.footprint : Math.hypot(halfX, halfY);
    if (reach > radius + 1e-4) {
      throw new Error("Round stock does not cover the model. Increase the stock diameter.");
    }
    shape = "cylinder";
    stockMin = [centerX - radius, centerY - radius, bounds.min[2] - below];
    stockMax = [centerX + radius, centerY + radius, stockMin[2] + height];
  } else if (hasBox) {
    const width = positive(params.stockX, "Stock X");
    const depth = positive(params.stockY, "Stock Y");
    const height = positive(params.stockZ, "Stock Z");
    stockMin = [centerX - width / 2, centerY - depth / 2, bounds.min[2] - below];
    stockMax = [stockMin[0] + width, stockMin[1] + depth, stockMin[2] + height];
    if (stockMin[0] > bounds.min[0] + 1e-4 || stockMax[0] < bounds.max[0] - 1e-4 || stockMin[1] > bounds.min[1] + 1e-4 || stockMax[1] < bounds.max[1] - 1e-4) {
      throw new Error("The stock does not cover the model in X or Y. Increase the stock size.");
    }
  } else {
    stockMin = bounds.min.slice();
    stockMax = bounds.max.slice();
  }
  if (stockMax[2] < bounds.max[2] - 1e-4) {
    throw new Error("The stock is shorter than the model. Increase the stock length or reduce the stock below the model.");
  }
  const stockCenter = [(stockMin[0] + stockMax[0]) / 2, (stockMin[1] + stockMax[1]) / 2];
  let origin;
  switch (params.origin) {
    case "stock-min":
      origin = stockMin.slice();
      break;
    case "stock-top-center":
      origin = [stockCenter[0], stockCenter[1], stockMax[2]];
      break;
    case "stock-center-bottom":
      origin = [stockCenter[0], stockCenter[1], stockMin[2]];
      break;
    case "model-top-center":
      origin = [centerX, centerY, bounds.max[2]];
      break;
    case "model-center-bottom":
      origin = [centerX, centerY, bounds.min[2]];
      break;
    case "model-min":
      origin = bounds.min.slice();
      break;
    case "custom": {
      // Three numbers, as a list or as the form's three boxes.
      const raw = params.originOffset;
      const offset = Array.isArray(raw) ? raw.map(Number) : raw && typeof raw === "object" ? [Number(raw.x), Number(raw.y), Number(raw.z)] : null;
      if (!offset || offset.length !== 3 || !offset.every(Number.isFinite)) {
        throw new Error("A custom work origin needs three numbers: X, Y and Z of the work zero in model coordinates.");
      }
      origin = offset;
      break;
    }
    default:
      origin = bounds.min.slice();
  }
  const shift = (point) => [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];
  // The chuck, collet closer or jaw body the cutter must stay clear of: a
  // cylinder on the stock centreline. Its top is measured from work Z0; left
  // unsaid, it is the jaw tips, `aboveJaws` below Z0.
  let fixture = null;
  const fixtureDiameter = Number(params.fixtureDiameter);
  if (params.fixtureDiameter !== undefined && params.fixtureDiameter !== "" && fixtureDiameter > 0) {
    const top = params.fixtureTop === undefined || params.fixtureTop === "" ? -aboveJaws : Number(params.fixtureTop) || 0;
    const height = Number(params.fixtureHeight) > 0 ? Number(params.fixtureHeight) : 80;
    fixture = {
      diameter: fixtureDiameter,
      radius: fixtureDiameter / 2,
      top,
      height,
      bottom: top - height,
      center: stockCenter.map((value, index) => value - origin[index]),
    };
  }
  return {
    origin,
    radialLeave,
    axialLeave,
    aboveJaws,
    stock: { min: shift(stockMin), max: shift(stockMax), shape, diameter, center: stockCenter.map((value, index) => value - origin[index]) },
    model: { min: shift(bounds.min), max: shift(bounds.max) },
    fixture,
  };
}

// True when a point (work coordinates) is inside the fixture cylinder.
export function insideFixture(fixture, point, margin = 0) {
  if (!fixture) return false;
  const [cx, cy] = fixture.center;
  if (point[2] > fixture.top + margin || point[2] < fixture.bottom - margin) return false;
  return Math.hypot(point[0] - cx, point[1] - cy) <= fixture.radius + margin;
}
