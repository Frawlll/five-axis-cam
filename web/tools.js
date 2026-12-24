// The tool library. A tool is its dimensions; what the engine checks against
// (the flutes, the shank and the holder) follows from them. Changes are
// checked on the server and saved when they are valid.

import { api } from "./api.js";
import { app } from "./app.js";
import { h, button, clear } from "./dom.js";
import { HOLDER_LENGTH, normalizeTool, profileRadius } from "/engine/core/tool.mjs";

const TYPES = [
  ["flat", "Flat end mill"],
  ["ball", "Ballnose"],
  ["bull", "Bullnose (corner radius)"],
  ["taperball", "Tapered ballnose"],
  ["taper", "Taper (cone)"],
  ["chamfer", "Chamfer"],
  ["drill", "Drill"],
];

// Which dimensions a type needs. Everything else applies to all tools.
const BY_TYPE = {
  flat: [],
  ball: [],
  bull: ["cornerRadius"],
  taperball: ["tipDiameter", "taperAngle"],
  taper: ["tipDiameter", "taperAngle"],
  chamfer: ["tipDiameter", "taperAngle"],
  drill: ["taperAngle"],
};

// [key, label, hint under the label, step]
const DIMENSIONS = [
  ["diameter", "Diameter", "mm", 0.1],
  ["flute", "Flute length", "mm", 0.5],
  ["cornerRadius", "Corner radius", "mm", 0.1],
  ["tipDiameter", "Tip diameter", "mm", 0.1],
  ["taperAngle", "Taper angle", "deg (half angle)", 1],
  ["flutes", "Cutting flutes", "count", 1],
];

// What is above the cutting end. "stickout" is how far the tip is from the
// collet: the cutter is free up to there, and what is above it (collet nut,
// holder, spindle nose) is checked against the part like the cutter is.
const HELD = [
  ["stickout", "Tip to collet", "mm from the tool tip up to the collet; empty for flute + 20", 1],
  ["shankDiameter", "Shank diameter", "mm, empty to follow the cutter", 0.5],
  ["holderDiameter", "Collet / holder diameter", "mm, empty for the larger of 1.3 × shank and shank + 4", 0.5],
  ["holderLength", "Collet / holder height", `mm, empty for ${HOLDER_LENGTH}`, 5],
];

// The tool as the program has it, from the tip up to the top of the holder,
// with what was left out filled in as the engine fills it in. This is the
// tool the viewer draws and the toolpaths keep clear of the part.
const modelled = (tool) => {
  const number = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
  const flute = number(tool.flute, 0);
  const stickout = number(tool.stickout, flute + 20);
  const holder = number(tool.holderLength, HOLDER_LENGTH);
  return { flute, shank: Math.max(0, stickout - flute), holder, total: stickout + holder };
};

// How far up a tapered ball's cone has widened to the shank.
const taperEnd = (tool) => {
  const angle = (tool.taperAngle * Math.PI) / 180;
  const tangent = tool.tipRadius * (1 - Math.sin(angle));
  return tangent + (tool.shankDiameter / 2 - tool.tipRadius * Math.cos(angle)) / Math.tan(angle);
};

const shape = (tool) => {
  const extra = { bull: ` r${tool.cornerRadius}`, taperball: ` ${tool.tipDiameter} tip ${tool.taperAngle}°`, taper: ` ${tool.tipDiameter} tip ${tool.taperAngle}°`, chamfer: ` ${tool.taperAngle}°`, drill: ` ${2 * tool.taperAngle}° point` }[tool.type] || "";
  return `Ø${tool.diameter}${extra} ${tool.type}`;
};

export function renderTools(panel) {
  const { state } = app;
  const { project } = state;
  let selected = state.toolSelected && state.tools.some((tool) => tool.id === state.toolSelected) ? state.toolSelected : (project.operations.find((operation) => operation.toolId)?.toolId ?? state.tools[0]?.id ?? null);
  let timer = null;
  const status = h("span", { class: "muted" });
  // The library as last saved, to tell which tools really changed.
  let saved = new Map(state.tools.map((tool) => [tool.id, JSON.stringify(tool)]));
  let rowCells = null;

  const usedBy = (toolId) => project.operations.filter((operation) => operation.toolId === toolId);

  const draw = () => {
    clear(panel);
    rowCells = null;
    panel.appendChild(h("h2", {}, "Tool library"));
    panel.appendChild(h("p", { class: "hint" }, "The library is shared by every project. Changing a tool marks the operations that use it as out of date."));

    // Adding: pick a type, get its usual starting size.
    const typePick = h("select", {}, TYPES.map(([id, title]) => h("option", { value: id }, title)));
    panel.appendChild(h("div", { class: "row" }, typePick, button("Add tool", () => {
      const type = typePick.value;
      const tool = {
        id: `tool-${Date.now().toString(36)}`,
        number: Math.max(0, ...state.tools.map((item) => Number(item.number) || 0)) + 1,
        name: "",
        type,
        diameter: type === "chamfer" ? 10 : 6,
        flute: type === "chamfer" ? 8 : 20,
        flutes: type === "chamfer" ? 4 : 2,
        cornerRadius: 1,
        tipDiameter: type === "taperball" ? 1 : type === "chamfer" ? 0 : 1,
        taperAngle: type === "drill" ? 59 : type === "chamfer" ? 45 : 3,
      };
      tool.name = shape(tool);
      state.tools.push(tool);
      selected = tool.id;
      draw();
      save();
    }, { class: "small" })));

    if (!state.tools.length) {
      panel.appendChild(h("p", { class: "hint" }, "No tools yet."));
      return;
    }

    panel.appendChild(h("table", { class: "list" },
      h("tr", {}, ["", "T", "Tool", "Used by"].map((title) => h("th", {}, title))),
      ...[...state.tools].sort((a, b) => Number(a.number) - Number(b.number)).map((tool) => {
        const numberCell = h("td", {}, `T${tool.number}`);
        const nameCell = h("td", {}, `${tool.name} `, h("span", { class: "muted" }, shape(tool)));
        if (tool.id === selected) rowCells = { numberCell, nameCell };
        const users = usedBy(tool.id);
        return h("tr", { class: tool.id === selected ? "selected" : "", onClick: () => {
          selected = tool.id;
          state.toolSelected = tool.id;
          draw();
        } },
          h("td", {}, h("span", { class: `state ${users.some((operation) => operation.state === "ready") ? "ready" : ""}` })),
          numberCell,
          nameCell,
          h("td", { class: "nowrap" }, users.length ? `${users.length} operation${users.length > 1 ? "s" : ""}` : h("span", { class: "muted" }, "-")),
        );
      }),
    ));
    panel.appendChild(editForm(state.tools.find((tool) => tool.id === selected)));
    panel.appendChild(h("div", { class: "row" }, status));
  };

  // Checked on the server, saved when nothing is wrong. Only operations
  // whose tool really changed are marked out of date.
  const save = async () => {
    status.textContent = "Checking";
    const before = saved;
    try {
      const issues = await api.checkTools(state.tools);
      const bad = issues.findIndex((list) => list.length);
      if (bad >= 0) {
        clear(status);
        status.appendChild(h("span", { class: "error" }, `${state.tools[bad].name || "Tool"}: ${issues[bad].join(" ")}`));
        return false;
      }
      await api.saveTools(state.tools);
      saved = new Map(state.tools.map((tool) => [tool.id, JSON.stringify(tool)]));
      status.textContent = "Saved";
      // The open form keeps editing these objects; only the shapes are reloaded.
      app.viewer.setToolShapes(await api.toolShapes());
      status.textContent = "Saved";
      const touched = (id) => before.get(id) !== JSON.stringify(state.tools.find((tool) => tool.id === id));
      if (project.operations.some((operation) => operation.state === "ready" && touched(operation.toolId))) {
        await app.changed({ invalidateFrom: 0, render: false });
        await app.refreshScene();
      }
      return true;
    } catch (error) {
      clear(status);
      status.appendChild(h("span", { class: "error" }, error.message));
      return false;
    }
  };

  const editForm = (tool) => {
    const typed = () => {
      clearTimeout(timer);
      status.textContent = "Unsaved";
      timer = setTimeout(save, 600);
    };
    const num = (object, key, step) => h("input", { type: "number", step, min: 0, value: object[key] ?? "", onInput: (event) => {
      object[key] = event.target.value === "" ? "" : Number(event.target.value);
      refresh();
      typed();
    } });
    const field = (label, input, help) => h("label", { class: "field" }, h("span", { class: "field-label" }, label, help ? h("span", { class: "unit" }, help) : null), input);
    const heading = h("h2", {}, "Tool", h("span", { class: "muted" }, ` T${tool.number}: ${shape(tool)}`));
    // How long the tool is taken to be, the whole of it: follows the typing.
    const lengthNote = h("p", { class: "hint" });
    // The heading and the row in the list follow the typing.
    const refresh = () => {
      clear(heading);
      heading.append("Tool", h("span", { class: "muted" }, ` T${tool.number}: ${shape(tool)}`));
      if (rowCells) {
        clear(rowCells.numberCell).textContent = `T${tool.number}`;
        clear(rowCells.nameCell).append(`${tool.name || "Unnamed"} `, h("span", { class: "muted" }, shape(tool)));
      }
      const { flute, shank, holder, total } = modelled(tool);
      // How the cutting end is shaped, as the engine has it: a taper's width as it goes up.
      let shaped = "";
      try {
        const full = normalizeTool(tool);
        if (full.type === "taperball") {
          shaped = ` The taper runs from Ø${(2 * full.tipRadius).toFixed(2)} at the tip and is as wide as the shank, Ø${full.shankDiameter}, from ${taperEnd(full).toFixed(1)} mm up${flute < taperEnd(full) ? " (beyond the flute length)" : ""}; the flutes above that are the shank's width.`;
        } else if (full.type === "taper" || full.type === "chamfer") {
          shaped = ` \u00d8${(2 * profileRadius(full, flute)).toFixed(2)} at the top of the flute.`;
        }
      } catch {
        shaped = "";
      }
      clear(lengthNote).append("Length in this program: ", h("b", {}, `${total} mm`), " from the tip (", h("span", { class: "muted" }, `flute ${flute} + shank ${shank} + collet/holder ${holder}`), "). That is the tool drawn in the viewer and the tool the toolpaths keep clear of the part; measure it as the tool is set up. Its top is where the holder enters the spindle nose, and the machine's Z travel is checked there, after the collet-to-spindle distance (Machine).", shaped ? h("span", {}, shaped) : "");
    };

    const users = usedBy(tool.id);
    refresh();
    return h("div", {},
      heading,
      h("fieldset", { class: "group" }, h("legend", {}, "Identity"),
        field("Tool number (T)", num(tool, "number", 1)),
        field("Name", h("input", { type: "text", value: tool.name, onInput: (event) => {
          tool.name = event.target.value;
          refresh();
          typed();
        } })),
        field("Type", h("select", { onChange: (event) => {
          tool.type = event.target.value;
          draw();
          save();
        } }, TYPES.map(([id, title]) => h("option", { value: id, selected: id === tool.type }, title)))),
        field("Length offset (H)", num(tool, "offset", 1), "empty for the tool number"),
      ),
      h("fieldset", { class: "group" }, h("legend", {}, "Cutting end"),
        ...DIMENSIONS.filter(([key]) => BY_TYPE[tool.type].includes(key) || !["cornerRadius", "tipDiameter", "taperAngle"].includes(key)).map(([key, label, unit, step]) => {
          const text = tool.type === "drill" && key === "taperAngle" ? "Point half angle" : label;
          const suffix = tool.type === "drill" && key === "taperAngle" ? "deg; 59 for a 118° drill" : unit;
          return field(text, num(tool, key, step), suffix);
        }),
      ),
      h("fieldset", { class: "group" }, h("legend", {}, "Collet and holder"),
        h("p", { class: "hint" }, "Tip to collet is the length of cutter that sticks out of the collet, tip to collet nose. Measure it for each tool as it is set up: it decides where the collet and holder are, and so whether they clear the part when the tool leans."),
        lengthNote,
        ...HELD.map(([key, label, unit, step]) => field(label, num(tool, key, step), unit)),
      ),
      h("div", { class: "row" },
        button(users.length ? `Used by ${users.length} operation${users.length > 1 ? "s" : ""}` : "Delete tool", async () => {
          if (users.length) return app.toast("Change the operations that use this tool before deleting it.", true);
          if (!window.confirm(`Delete "${tool.name}"?`)) return;
          state.tools = state.tools.filter((item) => item.id !== tool.id);
          selected = state.tools[0]?.id ?? null;
          draw();
          await save();
        }, { class: "danger", disabled: users.length > 0 }),
        button("Save now", () => save(), { class: "small" }),
      ),
    );
  };

  draw();
}
