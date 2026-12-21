import test from "node:test";
import assert from "node:assert/strict";
import { describeSetup, insideFixture, ORIGIN_CHOICES, defaultOrigin } from "../engine/core/setup.mjs";
import { defaultMachine } from "../engine/core/machine.mjs";
import { bounds } from "../engine/core/mesh.mjs";
import { close, closeVector } from "./helpers.mjs";

const model = { min: [0, 0, 0], max: [40, 30, 20] };
const setup = (params) => describeSetup(model, params);

test("with nothing said, the stock is the model's box and zero is its bottom corner", () => {
  const result = setup({});
  closeVector(result.origin, [0, 0, 0]);
  closeVector(result.stock.min, [0, 0, 0]);
  closeVector(result.stock.max, [40, 30, 20]);
  assert.equal(result.stock.shape, "box");
  closeVector(result.stock.center, [20, 15]);
  closeVector(result.model.min, [0, 0, 0]);
  assert.equal(result.fixture, null);
  close(result.radialLeave, 0);
  close(result.axialLeave, 0);
});

test("every work zero choice places X0 Y0 Z0 where it says", () => {
  closeVector(setup({ origin: "stock-min" }).origin, [0, 0, 0]);
  closeVector(setup({ origin: "stock-top-center" }).origin, [20, 15, 20]);
  closeVector(setup({ origin: "stock-center-bottom" }).origin, [20, 15, 0]);
  closeVector(setup({ origin: "model-top-center" }).origin, [20, 15, 20]);
  closeVector(setup({ origin: "model-center-bottom" }).origin, [20, 15, 0]);
  closeVector(setup({ origin: "model-min" }).origin, [0, 0, 0]);
  // A zero nobody named is the model's corner.
  closeVector(setup({ origin: "elsewhere" }).origin, [0, 0, 0]);
  assert.equal(new Set(ORIGIN_CHOICES.map(([id]) => id)).size, ORIGIN_CHOICES.length);
});

test("a new project starts over the centre of a rotary table", () => {
  assert.equal(defaultOrigin(defaultMachine()), "stock-center-bottom");
  assert.equal(defaultOrigin({ ...defaultMachine(), rotaries: [] }), "stock-min");
  assert.equal(defaultOrigin(null), "stock-min");
  const headOnly = { rotaries: [{ mount: "head" }] };
  assert.equal(defaultOrigin(headOnly), "stock-min");
});

test("block stock centred on the model, with the work zero over the table centre", () => {
  const result = setup({ origin: "stock-center-bottom", stockX: 44, stockY: 34, stockZ: 30, stockBelow: 2.5 });
  // The work zero, in placed-model coordinates.
  closeVector(result.origin, [20, 15, -2.5]);
  // Everything else comes back in work coordinates: the stock runs from
  // -22 to +22 either side of zero and stands on Z0.
  closeVector(result.stock.min, [-22, -17, 0]);
  closeVector(result.stock.max, [22, 17, 30]);
  closeVector(result.model.min, [-20, -15, 2.5]);
  closeVector(result.model.max, [20, 15, 22.5]);
  closeVector(result.stock.center, [0, 0]);
});

test("stock that does not hold the model is refused", () => {
  assert.throws(() => setup({ stockX: 30, stockY: 34, stockZ: 30 }), /does not cover/);
  assert.throws(() => setup({ stockX: 44, stockY: 34, stockZ: 10 }), /shorter than the model/);
  assert.throws(() => setup({ stockX: -44, stockY: 34, stockZ: 30 }), /Stock X/);
  assert.throws(() => setup({ stockBelow: -1 }), /zero or a positive/);
});

test("round stock", () => {
  const round = setup({ origin: "stock-center-bottom", stockShape: "cylinder", stockDiameter: 50, stockZ: 25 });
  assert.equal(round.stock.shape, "cylinder");
  close(round.stock.diameter, 50);
  closeVector(round.stock.min, [-25, -25, 0]);
  closeVector(round.stock.max, [25, 25, 25]);
  // The model's farthest corner is 25 from the centre: a hair less does not cover it.
  assert.throws(() => setup({ stockShape: "cylinder", stockDiameter: 49, stockZ: 25 }), /does not cover/);
  assert.throws(() => setup({ stockShape: "cylinder", stockZ: 25 }), /diameter/i);
});

test("round stock is asked to cover the model's points, not its box's corners, where those are known", () => {
  // The same box, with the farthest point 12 from the centre: a round part
  // in a box whose corners are empty.
  const roundPart = (params) => describeSetup({ min: [0, 0, 0], max: [40, 30, 20], footprint: 12 }, params);
  const result = roundPart({ origin: "stock-center-bottom", stockShape: "cylinder", stockDiameter: 24, stockZ: 25 });
  close(result.stock.diameter, 24);
  // In work coordinates, the zero being the stock's bottom centre.
  closeVector(result.stock.center, [0, 0]);
  assert.throws(() => roundPart({ stockShape: "cylinder", stockDiameter: 23.9, stockZ: 25 }), /does not cover/);
  // A footprint past the box's corners, as a mistake would put it, only asks
  // for more stock, never less.
  assert.throws(() => describeSetup({ min: [0, 0, 0], max: [40, 30, 20], footprint: 40 }, { stockShape: "cylinder", stockDiameter: 60, stockZ: 25 }), /does not cover/);
  // bounds() measures it: a cross of four points 10 from the centre, in a
  // box whose corners are 14 away.
  const cross = bounds(Float32Array.from([0, -10, 0, 0, 10, 0, -10, 0, 0, 10, 0, 0]));
  close(cross.footprint, 10);
  close(describeSetup(cross, { stockShape: "cylinder", stockDiameter: 20, stockZ: 5 }).stock.diameter, 20);
  assert.throws(() => describeSetup(cross, { stockShape: "cylinder", stockDiameter: 19.9, stockZ: 5 }), /does not cover/);
});

test("a custom work zero takes three numbers, as a list or as the form's boxes", () => {
  closeVector(setup({ origin: "custom", originOffset: [10, 5, 2] }).origin, [10, 5, 2]);
  closeVector(setup({ origin: "custom", originOffset: { x: "10", y: 5, z: 2 } }).origin, [10, 5, 2]);
  assert.throws(() => setup({ origin: "custom", originOffset: [10, 5] }), /three numbers/);
  assert.throws(() => setup({ origin: "custom" }), /three numbers/);
});

test("the fixture is a cylinder on the stock centreline", () => {
  const result = setup({ origin: "stock-center-bottom", fixtureDiameter: 60, fixtureTop: 0, fixtureHeight: 40 });
  close(result.fixture.radius, 30);
  close(result.fixture.top, 0);
  close(result.fixture.bottom, -40);
  closeVector(result.fixture.center, [0, 0]);
  // No height given: 80 down.
  close(setup({ fixtureDiameter: 60 }).fixture.height, 80);
  assert.equal(setup({ fixtureDiameter: 0 }).fixture, null);
  assert.equal(setup({ fixtureDiameter: "" }).fixture, null);
  // On the stock centre, not the model's.
  // With the zero at the stock's corner the centre is half a stock away.
  closeVector(setup({ origin: "stock-min", fixtureDiameter: 60, stockX: 50, stockY: 40, stockZ: 25 }).fixture.center, [25, 20]);
});

test("the work zero stands above the jaw tips by what is said, and the chuck's top is on them", () => {
  // Nothing said: on them, as it always was.
  close(setup({}).aboveJaws, 0);
  close(setup({ aboveJaws: "" }).aboveJaws, 0);
  close(setup({ aboveJaws: "5" }).aboveJaws, 5);
  assert.throws(() => setup({ aboveJaws: -1 }), /Stock zero above jaw tips must be zero or a positive number/);
  assert.throws(() => setup({ aboveJaws: "high" }), /Stock zero above jaw tips must be zero or a positive number/);
  // The chuck's top is on the jaw tips unless its height is given.
  close(setup({ fixtureDiameter: 60 }).fixture.top, 0);
  close(setup({ fixtureDiameter: 60, aboveJaws: 5 }).fixture.top, -5);
  close(setup({ fixtureDiameter: 60, aboveJaws: 5, fixtureHeight: 40 }).fixture.bottom, -45);
  close(setup({ fixtureDiameter: 60, aboveJaws: 5, fixtureTop: 12 }).fixture.top, 12);
  close(setup({ fixtureDiameter: 60, aboveJaws: 5, fixtureTop: 0 }).fixture.top, 0, 1e-9, "0 said is 0, not the jaw tips");
});

test("inside the fixture", () => {
  const { fixture } = setup({ origin: "stock-center-bottom", fixtureDiameter: 60, fixtureTop: 0, fixtureHeight: 40 });
  assert.equal(insideFixture(fixture, [0, 0, -10]), true);
  assert.equal(insideFixture(fixture, [29.9, 0, -10]), true);
  assert.equal(insideFixture(fixture, [0, 0, 5]), false, "above its face");
  assert.equal(insideFixture(fixture, [0, 0, -50]), false, "below its base");
  assert.equal(insideFixture(fixture, [40, 0, -10]), false);
  assert.equal(insideFixture(fixture, [40, 0, -10], 15), true, "within a margin");
  assert.equal(insideFixture(null, [0, 0, 0]), false);
});

test("stock to leave is carried through", () => {
  const result = setup({ radialLeave: 0.3, axialLeave: 0.15 });
  close(result.radialLeave, 0.3);
  close(result.axialLeave, 0.15);
  assert.throws(() => setup({ radialLeave: -0.1 }), /zero or a positive/);
});
