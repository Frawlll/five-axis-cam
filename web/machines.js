// The machine setup wizard: one page, checked as you type. Every number
// here is the machine's own; the default is a BC trunnion, B on the table
// carrying C, with placeholder travels and its pivot 51.35 mm below the jaw tips.

import { api } from "./api.js";
import { app } from "./app.js";
import { h, button, clear } from "./dom.js";
import { UNLIMITED } from "/engine/core/machine.mjs";

const STRUCTURE_TITLES = {
  table: "Rotaries on the table (the part turns)",
  head: "Rotaries on the spindle head (the tool turns)",
  mixed: "One on each",
  "3-axis": "No rotary axes",
};

const LABELS = {
  inverseTime: "G93 inverse time feeds",
  modal: "Leave out unchanged words",
  lineNumbers: "Line numbers",
  cycles: "Drilling cycles",
  safetyBlock: "Safety block at the start",
  returnHome: "Return home at the end",
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const newId = () => `machine-${Date.now().toString(36)}`;

const unlimited = (rotary) => Number(rotary.min) <= -UNLIMITED && Number(rotary.max) >= UNLIMITED;

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const size = (v) => Math.hypot(v[0], v[1], v[2]);

// Which way a positive angle turns, in plain words, from the axis direction:
// the first thing to compare with the control. Table rotaries turn the part,
// and the core counts a positive angle against the right hand about the axis;
// head rotaries turn the tool with the right hand.
function swing(rotary) {
  const length = size(rotary.axis.map(Number));
  if (!(length > 1e-9)) return "";
  const u = rotary.axis.map((value) => Number(value) / length);
  const table = rotary.mount !== "head";
  let motion = table ? cross([0, 0, 1], u) : cross(u, [0, 0, 1]);
  let what = table ? "the top of the chuck" : "the tool tip";
  if (size(motion) < 0.2) {
    // Along the tool: a table one spins the part, a head one only the spindle.
    motion = table ? cross([1, 0, 0], u) : [];
    what = "the part's +X side";
  }
  if (!size(motion)) return "";
  const towards = (v) => ["X", "Y", "Z"].map((name, axis) => (Math.abs(v[axis]) > 0.3 * size(motion) ? `${v[axis] < 0 ? "-" : "+"}${name}` : "")).filter(Boolean).join(" and ");
  const tilt = table && what === "the top of the chuck";
  return `A positive ${rotary.letter || "angle"} moves ${what} towards ${towards(motion)}` + (tilt ? `, so the tool leans over the part towards ${towards(motion.map((value) => -value))}` : "") + ".";
}

// A stored machine with every setting present, so older files fill in.
function complete(machine, defaults) {
  const rotary = { letter: "A", mount: "table", order: 1, axis: [1, 0, 0], min: -120, max: 120, maxRate: 1200 };
  return {
    ...clone(defaults),
    ...clone(machine),
    rotaries: (machine.rotaries || []).map((entry) => ({ ...rotary, ...entry, axis: [...(entry.axis || rotary.axis)] })),
    linear: Object.fromEntries(["X", "Y", "Z"].map((axis) => [axis, { ...defaults.linear[axis], ...(machine.linear && machine.linear[axis]) }])),
    post: { ...defaults.post, ...(machine.post || {}) },
    pivot: [...(machine.pivot || defaults.pivot)],
  };
}

export function renderMachines(panel) {
  const { state } = app;
  const { project } = state;
  const defaults = state.meta.defaultMachine;
  const chosen = () => (project ? state.machines.find((machine) => machine.id === project.machineId) : null) || state.machines[0] || null;
  // The draft is what is edited; Save writes it back into the library.
  let draft = chosen() ? complete(chosen(), defaults) : null;
  let issues = [];
  let timer = null;
  let checkToken = 0;

  const draw = () => {
    clear(panel);
    panel.appendChild(h("h2", {}, "Machine for this project"));
    const select = h("select", { onChange: (event) => choose(event.target.value) }, state.machines.map((machine) => h("option", { value: machine.id, selected: machine.id === (project ? project.machineId : draft?.id) }, machine.name)));
    panel.appendChild(h("div", { class: "row" }, select, button("New machine", () => {
      const machine = complete(defaults, defaults);
      machine.id = newId();
      machine.name = `Machine ${state.machines.length + 1}`;
      machine.notes = "";
      draft = machine;
      draw();
    }, { class: "small" })));
    if (!state.machines.length && !draft) panel.appendChild(h("p", { class: "hint" }, "No machine yet. Add one."));
    if (draft) panel.appendChild(editForm());
  };

  const choose = async (id) => {
    const machine = state.machines.find((item) => item.id === id);
    if (!machine) return;
    draft = complete(machine, defaults);
    if (project && project.machineId !== id) {
      project.machineId = id;
      await app.changed({ invalidateFrom: 0 });
      await app.refreshScene();
    }
    draw();
  };

  const save = async (machine) => {
    // Whether the machine's settings moved: what was generated against the old ones is out of date.
    const before = JSON.stringify(state.machines.find((item) => item.id === machine.id));
    const list = state.machines.some((item) => item.id === machine.id) ? state.machines.map((item) => (item.id === machine.id ? machine : item)) : [...state.machines, machine];
    try {
      await api.saveMachines(list);
      state.machines = list;
      if (project && project.machineId !== machine.id) {
        project.machineId = machine.id;
        await app.changed({ invalidateFrom: 0 });
      } else if (project && before !== JSON.stringify(machine)) {
        await app.changed({ invalidateFrom: 0 });
      }
      await app.refreshScene();
      app.toast(`Saved "${machine.name}"`);
      app.render();
    } catch (error) {
      app.toast(error.message, true);
    }
  };

  const editForm = () => {
    const machine = draft;
    const exists = state.machines.some((item) => item.id === machine.id);
    const checks = h("div", {});

    // Ask the server what is wrong; stale answers are dropped.
    const check = async () => {
      const token = ++checkToken;
      try {
        const [found] = await api.checkMachines([clone(machine)]);
        if (token !== checkToken) return;
        issues = found;
      } catch (error) {
        if (token !== checkToken) return;
        issues = [error.message];
      }
      clear(checks);
      for (const issue of issues) checks.appendChild(h("div", { class: "error" }, issue));
      if (!issues.length) checks.appendChild(h("div", { class: "ok" }, "Everything needed is set."));
      saveButton.disabled = issues.length > 0;
    };
    // Typing only re-checks; structural changes redraw.
    const typed = () => {
      clearTimeout(timer);
      timer = setTimeout(check, 300);
    };

    const field = (label, input, help) => h("label", { class: "field" }, h("span", { class: "field-label" }, label), input, help ? h("div", { class: "hint" }, help) : null);
    const num = (object, key, onChange = typed, step = "any") => h("input", { type: "number", step, value: object[key], onInput: (event) => {
      object[key] = Number(event.target.value);
      onChange();
    } });
    const vector = (object, key, axes = [0, 1, 2]) => h("div", { class: "row" }, axes.map((axis) => h("input", { type: "number", step: "any", "aria-label": `${key} ${"XYZ"[axis]}`, value: object[key][axis], style: { width: "104px" }, onInput: (event) => {
      object[key][axis] = Number(event.target.value);
      typed();
    } })));
    // The pivot's Z is asked for as the machine is measured: how far the
    // centre is below the tips of the chuck jaws.
    const belowJaws = (object) => h("input", { type: "number", step: "0.01", value: -object.pivot[2], onInput: (event) => {
      object.pivot[2] = -Number(event.target.value);
      typed();
    } });
    const checkRow = (key, on, help) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: on === true, onChange: (event) => {
      machine.post[key] = event.target.checked;
      typed();
    } }), h("span", {}, LABELS[key], help ? h("div", { class: "hint" }, help) : null));

    const saveButton = button("Save machine", () => save(clone(machine)), { class: "primary" });
    const copyButton = button("Save as a copy", () => {
      const copy = clone(machine);
      copy.id = newId();
      copy.name = `${machine.name} (copy)`;
      save(copy);
    });
    const deleteButton = button("Delete", async () => {
      if (!exists) return;
      if (!window.confirm(`Delete the machine "${machine.name}" from the library?`)) return;
      const list = state.machines.filter((item) => item.id !== machine.id);
      try {
        await api.saveMachines(list);
      } catch (error) {
        return app.toast(error.message, true);
      }
      state.machines = list;
      draft = chosen() ? complete(chosen(), defaults) : null;
      app.render();
    }, { class: "danger", disabled: !exists });

    // One block per rotary: nine numbers do not fit a table row in a panel
    // this wide.
    const rotaryBlock = (rotary, index) => {
      const way = h("div", { class: "hint" }, swing(rotary));
      const free = unlimited(rotary);
      return h("fieldset", { class: "group rotary" },
        h("legend", {}, `Rotary ${rotary.letter || index + 1}`),
        h("div", { class: "trio" },
          field("Letter", h("input", { type: "text", maxlength: 1, value: rotary.letter, onInput: (event) => {
            rotary.letter = event.target.value.toUpperCase();
            way.textContent = swing(rotary);
            typed();
          } }), "A, B or C"),
          field("Mount", h("select", { onChange: (event) => {
            rotary.mount = event.target.value;
            typed();
            draw();
          } }, [["table", "Table"], ["head", "Head"]].map(([id, title]) => h("option", { value: id, selected: id === rotary.mount }, title))), "table: the part turns; head: the tool turns"),
          field("Order", num(rotary, "order", typed, "1"), "1 is bolted to the machine; 2 is the one it carries"),
        ),
        h("div", { class: "trio" }, ...[0, 1, 2].map((axis) => field(`Axis ${"XYZ"[axis]}`, h("input", { type: "number", step: "any", value: rotary.axis[axis], onInput: (event) => {
          rotary.axis[axis] = Number(event.target.value);
          way.textContent = swing(rotary);
          typed();
        } })))),
        h("div", { class: "hint" }, way, " Compare it with the control at the machine: if it turns the other way, make the axis direction negative."),
        h("div", { class: "trio" },
          ...(free ? [h("div", { class: "field" }, h("span", { class: "field-label" }, "Travel"), h("div", { class: "hint" }, "Unlimited: any angle."))] : [field("Min", num(rotary, "min"), "deg"), field("Max", num(rotary, "max"), "deg")]),
          field("Rate", num(rotary, "maxRate"), "deg/min"),
        ),
        h("label", { class: "check" }, h("input", { type: "checkbox", checked: free, onChange: (event) => {
          if (event.target.checked) {
            rotary.min = -UNLIMITED;
            rotary.max = UNLIMITED;
          } else {
            rotary.min = -120;
            rotary.max = 120;
          }
          draw();
        } }), h("span", {}, "Turns without end", h("div", { class: "hint" }, "No stops, like a C axis with slip rings. Each move then takes the short way; the axis is brought back near zero at a retract once it has wound up as far as is said under 5. Control, standing at the clearance plane where the part turns freely under the tool."))),
        button("Remove this rotary", () => {
          machine.rotaries.splice(index, 1);
          draw();
        }, { class: "small danger" }),
      );
    };

    const form = h("div", {},
      h("h2", {}, exists ? "Edit the machine" : "New machine (not saved yet)"),
      h("fieldset", { class: "group" }, h("legend", {}, "1. Name and layout"),
        field("Name", h("input", { type: "text", value: machine.name, onInput: (event) => {
          machine.name = event.target.value;
          typed();
        } })),
        field("Notes", h("input", { type: "text", value: machine.notes || "", placeholder: "anything worth remembering about this machine", onInput: (event) => {
          machine.notes = event.target.value;
        } })),
        field("Layout", h("select", { onChange: (event) => {
          machine.structure = event.target.value;
          applyStructure(machine);
          draw();
        } }, Object.keys(STRUCTURE_TITLES).map((id) => h("option", { value: id, selected: id === machine.structure }, STRUCTURE_TITLES[id]))), "Which side carries the rotary axes."),
      ),
      h("fieldset", { class: "group" }, h("legend", {}, "2. Rotary axes"),
        h("p", { class: "hint" }, "Order 1 is the rotary bolted to the machine and order 2 the one it carries: on a trunnion with B swinging C, B is 1 and C is 2. Angles are zero as the part is set up under Workpiece, the chuck jaws pointing straight up. The axis is a direction along the machine's axes at zero. Limits are in degrees, the rate in degrees per minute."),
        machine.rotaries.length ? machine.rotaries.map(rotaryBlock) : h("p", { class: "hint" }, "No rotary axes."),
        machine.structure !== "3-axis" && machine.rotaries.length < 2 ? button("Add rotary", () => {
          const head = machine.structure === "head" || (machine.structure === "mixed" && machine.rotaries.length === 1);
          machine.rotaries.push({ letter: "A", mount: head ? "head" : "table", order: head ? 1 : machine.rotaries.length + 1, axis: [1, 0, 0], min: -120, max: 120, maxRate: 1200 });
          draw();
        }, { class: "small" }) : null,
      ),
      h("fieldset", { class: "group" }, h("legend", {}, "3. Pivot"),
        h("p", { class: "hint" }, "The centre the table turns about at zero angles: where its axis stands from the work zero in X and Y, and how far below the tips of the chuck jaws it is. Straight under the chuck it is X0 Y0, and the default is 51.35 mm below the jaw tips. How far the work zero itself sits above the jaw tips is set under Workpiece; the pivot follows it down."),
        machine.rotaries.some((rotary) => rotary.mount === "table") ? [
          field("Pivot X Y", vector(machine, "pivot", [0, 1]), "Where the axis of rotation stands from the work zero: 0 and 0 with the zero on the centre of rotation."),
          field("Pivot below jaw tips", belowJaws(machine), "Millimetres from the tips of the chuck jaws down to the centre the table turns about."),
        ] : null,
        machine.rotaries.some((rotary) => rotary.mount === "head") ? field("Gauge length", num(machine, "gaugeLength"), "From the head's centre of rotation down to the tool tip, in millimetres. Needed without TCP.") : null,
        h("details", {}, h("summary", {}, "How to find the pivot"),
          h("p", { class: "hint" }, "Set the work zero on the jaw tips (0 above them under Workpiece). Put a pin or a ball in the trunnion centre and jog the tool tip onto its top: the distance below the jaw tips is minus the Z on the screen, less the ball's radius again for a ball. Jog onto the centre at C0 and again at C180: if the two points differ, half way between them is the true centre.")),
      ),
      h("fieldset", { class: "group" }, h("legend", {}, "4. Spindle"),
        h("p", { class: "hint" }, "The spindle nose above the collet, for the collision check and the tool drawn in the view. Each tool says how far its tip is from its collet and how tall the collet is (Tools); this says what is above that."),
        field("Collet to spindle", num(machine, "spindleGap", undefined, "0.5"), "Millimetres from the top of the collet nut up to the face of the spindle nose. 0 when the collet sits against the spindle."),
        (() => {
          const input = h("input", { type: "number", step: "0.5", min: 0, value: machine.spindleDiameter ?? "", placeholder: "not checked", onInput: (event) => {
            machine.spindleDiameter = event.target.value === "" ? "" : Number(event.target.value);
            typed();
          } });
          return field("Spindle nose diameter", input, "Millimetres across the spindle nose, the widest part above the collet. Left blank it is not drawn nor checked against the part.");
        })(),
      ),
      h("fieldset", { class: "group" }, h("legend", {}, "5. Travels and feeds"),
        h("table", { class: "list" }, h("tr", {}, ["Axis", "Min", "Max", "Max feed"].map((title) => h("th", {}, title))),
          ...["X", "Y", "Z"].map((axis) => h("tr", {}, h("td", {}, axis), h("td", {}, num(machine.linear[axis], "min")), h("td", {}, num(machine.linear[axis], "max")), h("td", {}, num(machine.linear[axis], "maxFeed"))))),
        h("p", { class: "hint" }, machine.rotaries.some((rotary) => rotary.mount === "head") ? "Measured from the work zero, and checked at the head's centre, which the linear axes carry: the tool hangs below it by the gauge length." : "Measured from the work zero, and checked at the spindle nose, which stands above the tool tip by the tool's length (tip to collet plus the collet's height, Tools tab, plus the collet-to-spindle distance): a long tool needs that much more room above, and reaches that much further below."),
        field("Maximum cutting feed", num(machine, "maxFeed"), "mm/min"),
        field("Rapid feed", num(machine, "rapidFeed"), "mm/min, for the time estimates"),
        field("Maximum spindle speed", num(machine, "spindleMax"), "rpm"),
      ),
      h("fieldset", { class: "group" }, h("legend", {}, "6. Control"),
        h("label", { class: "check" }, h("input", { type: "checkbox", checked: machine.rtcp !== false, onChange: (event) => {
          machine.rtcp = event.target.checked;
          typed();
        } }), h("span", {}, "Has TCP (G43.4)", h("div", { class: "hint" }, "With TCP the program gives the tool tip in work coordinates. Without it, X Y Z are converted to machine coordinates here."))),
        field("Work offset", h("select", { onChange: (event) => {
          machine.post.workOffset = Number(event.target.value);
        } }, [54, 55, 56, 57, 58, 59].map((n) => h("option", { value: n, selected: n === machine.post.workOffset }, `G${n}`)))),
        field("Program number", num(machine.post, "programNumber")),
        field("Decimal places", num(machine.post, "decimals", typed, "1")),
        field("Unwind after", h("input", { type: "number", step: "0.5", min: 0, value: (Number(machine.windup) || 0) / 360, placeholder: "1.5", onInput: (event) => {
          // Left empty is the usual turn and a half; 0 is said on purpose.
          if (event.target.value === "") delete machine.windup;
          else machine.windup = Math.round(Number(event.target.value) * 3600) / 10;
          typed();
        } }), "Turns. A rotary that turns without end is brought back near zero at a retract once it has wound up this far, for cables and coolant lines that cannot keep turning. 0 never brings it back, for an axis with slip rings and nothing trailing. Bringing it back takes as long as the winding did."),
        checkRow("inverseTime", machine.post.inverseTime, "The feed as blocks per minute, for controls that need it when the rotary axes move."),
        checkRow("modal", machine.post.modal, "Leave out words that have not changed since the line before."),
        checkRow("lineNumbers", machine.post.lineNumbers, "N numbers on every line."),
        checkRow("cycles", machine.post.cycles, "Drilling as canned cycles (G81, G83 ...) where the control can run them."),
        checkRow("safetyBlock", machine.post.safetyBlock, "G17 G40 G49 G80 at the start."),
        checkRow("returnHome", machine.post.returnHome, "G28 at the end of the program."),
        field("Coolant", h("select", { onChange: (event) => {
          machine.post.coolant = event.target.value;
        } }, ["off", "flood", "mist", "air"].map((id) => h("option", { value: id, selected: id === machine.post.coolant }, id)))),
      ),
      h("h3", {}, "Checks"),
      checks,
      h("div", { class: "row" }, saveButton, copyButton, deleteButton),
    );
    check();
    return form;
  };

  draw();
}

// A new layout moves the rotaries to the side that carries them.
function applyStructure(machine) {
  if (machine.structure === "3-axis") machine.rotaries = [];
  else if (machine.structure === "table" || machine.structure === "head") {
    machine.rotaries.forEach((rotary) => {
      rotary.mount = machine.structure;
    });
    machine.rotaries.forEach((rotary, index) => {
      rotary.order = index + 1;
    });
  } else {
    machine.rotaries.forEach((rotary, index) => {
      rotary.mount = index === 0 ? "table" : "head";
      rotary.order = 1;
    });
  }
}
