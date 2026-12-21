// The Model tab (loading and standing the part up) and the Workpiece tab
// (work zero, stock, fixture).

import { api } from "./api.js";
import { app } from "./app.js";
import { h, button, formFor, getPath, setPath, clear } from "./dom.js";
import { pivotIn } from "/engine/core/machine.mjs";

const UPS = [["Z", "Z is up"], ["Y", "Y is up"], ["X", "X is up"], ["-Z", "Z is down"], ["-Y", "Y is down"], ["-X", "X is down"]];

export function renderModel(panel) {
  if (app.state.tab === "workpiece") renderWorkpiece(panel);
  else renderPart(panel);
}

function renderPart(panel) {
  const { project } = app.state;
  const placement = project.model ? { ...project.model.placement } : { up: "Z", scale: 1 };
  const draft = { ...placement, turn: placement.turn || 0 };
  let file = null;

  const info = h("div", { class: "kv" });
  const drawInfo = () => {
    clear(info);
    if (!project.model) {
      info.appendChild(h("span", {}, "Load a model to start."));
      return;
    }
    const model = project.model;
    const rows = [
      ["File", model.name],
      ["Triangles", model.triangles.toLocaleString()],
      ["Size as modelled", model.rawSize.map((v) => v.toFixed(1)).join(" × ")],
      ["Size in millimetres", model.size.map((v) => v.toFixed(2)).join(" × ")],
      ["Scale", `${model.placement.scale} mm per model unit`],
      ["Up axis", `${model.placement.up || "Z"}, turned ${(model.placement.turn || 0).toFixed(1)}°`],
    ];
    for (const [key, value] of rows) info.append(h("span", {}, key), h("span", {}, value));
  };
  drawInfo();

  const placementBox = h("div", { class: "row" });
  const form = formFor(
    [
      { key: "up", label: "Up axis", type: "choice", options: UPS, help: "The axis the part stands on in the file." },
      { key: "turn", label: "Turn about up", type: "number", unit: "deg", step: 1, help: "Turn the part before placing it." },
      { key: "scale", label: "Scale", type: "number", unit: "mm/unit", step: 0.0001, min: 0.000001, help: "Millimetres per unit of the file." },
    ],
    draft,
    (key, value) => setPath(draft, key, value),
  );
  const apply = button("Apply placement", async () => {
    if (!project.model) return app.toast("Load a model first.", true);
    app.state.project = await api.place(project.id, draft);
    await app.refreshScene();
    drawInfo();
    await app.changed({ invalidateFrom: 0 });
    app.toast("Model placed");
  }, { class: "primary" });
  placementBox.append(form, h("div", { class: "row" }, apply));

  const height = h("input", { type: "number", step: 0.1, min: 0.01, placeholder: "e.g. 80" });
  const setHeight = button("Scale to this height", () => {
    if (!project.model) return app.toast("Load a model first.", true);
    const rawUp = { Z: 2, Y: 1, X: 0, "-Z": 2, "-Y": 1, "-X": 0 }[draft.up] ?? 2;
    const raw = project.model.rawSize[rawUp];
    if (!(Number(height.value) > 0)) return app.toast("Enter a height in millimetres.", true);
    draft.scale = Number(height.value) / raw;
    form.querySelector('[data-key="scale"] input').value = draft.scale;
    apply.click();
  });

  // Loading: the file goes up with the placement, and the server scales and
  // sits it on the table.
  const status = h("span", { class: "muted" });
  const input = h("input", { type: "file", accept: ".stl,.obj", class: "hidden", onChange: () => {
    if (input.files[0]) load(input.files[0]);
  } });
  const load = async (picked) => {
    file = picked;
    status.textContent = `Sending ${picked.name}...`;
    try {
      app.state.project = await api.uploadModel(project.id, picked, draft, (fraction) => {
        status.textContent = `Sending ${picked.name}: ${Math.round(fraction * 100)}%`;
      });
      status.textContent = `Placing ${picked.name}...`;
      await app.refreshScene();
      drawInfo();
      await app.changed({ invalidateFrom: 0 });
      status.textContent = "";
      app.toast(`Loaded ${picked.name}`);
    } catch (error) {
      status.textContent = "";
      app.toast(error.message, true);
    }
  };
  const drop = h("div", { class: "drop" }, "Drop an STL or OBJ here, or", h("div", { class: "row", style: { justifyContent: "center" } }, button("Choose a file", () => input.click()), input), status);
  drop.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.classList.add("over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("over");
    if (event.dataTransfer.files[0]) load(event.dataTransfer.files[0]);
  });

  panel.appendChild(h("h2", {}, "Load the model"));
  panel.appendChild(drop);
  panel.appendChild(info);
  panel.appendChild(h("h2", {}, "Stand it up and scale it"));
  panel.appendChild(h("p", { class: "hint" }, "The part is placed with its lowest corner at the model origin, sitting on the table. The work zero is chosen on the Workpiece tab."));
  panel.appendChild(h("label", { class: "field" }, h("span", { class: "field-label" }, "Height after scaling", h("span", { class: "unit" }, "mm")), h("div", { class: "row" }, height, setHeight)));
  panel.appendChild(placementBox);
  void file;
}

// Workpiece settings are saved after a pause in typing; a change moves the
// part under every operation, so all of them are marked stale.
let saveTimer = null;
export function renderWorkpiece(panel) {
  const { project, meta } = app.state;
  panel.appendChild(h("h2", {}, "Work zero, stock and fixture"));
  panel.appendChild(h("p", { class: "hint" }, "The work zero is where the program's X0 Y0 Z0 is. With a trunnion, X0 Y0 are usually the centre of rotation, and Z0 is set from the jaw tips: say how far above them it is."));
  const form = formFor(meta.workpiece, project.setup, (key, value) => {
    setPath(project.setup, key, value);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      await app.changed({ invalidateFrom: 0, render: false });
      await app.refreshScene();
      draw();
    }, 500);
  });
  updateOriginFields(form, project.setup.origin, project.setup.stockShape);
  form.addEventListener("change", () => updateOriginFields(form, project.setup.origin, project.setup.stockShape));
  panel.appendChild(form);
  panel.appendChild(h("h2", {}, "As the engine sees it"));
  const box = h("div", { class: "kv" });
  panel.appendChild(box);
  const note = h("div");
  panel.appendChild(note);
  // Read afresh each time: the page can open on this tab before the engine's
  // view of the set-up has come in with the scene.
  const draw = () => {
    const setup = app.state.setup;
    clear(box);
    clear(note);
    if (!setup) return;
    if (setup.error) {
      box.appendChild(h("div", { class: "error" }, setup.error));
      return;
    }
    const f = (values) => values.map((v) => v.toFixed(3)).join(", ");
    for (const [key, value] of [
      ["Work zero (model coordinates)", f(setup.origin)],
      ["Stock (work coordinates)", `${f(setup.stock.min)} to ${f(setup.stock.max)}`],
      ["Model (work coordinates)", `${f(setup.model.min)} to ${f(setup.model.max)}`],
      ["Fixture", setup.fixture ? `Ø${setup.fixture.diameter} from Z${setup.fixture.bottom.toFixed(2)} to Z${setup.fixture.top.toFixed(2)}` : "none"],
    ]) box.append(h("span", {}, key), h("span", {}, value));
    // On a machine whose table turns: where the jaw tips are from this work
    // zero, where the table turns about from it, and how far the stock sits
    // from that axis. The pivot's X Y are given in work coordinates, so a
    // zero moved to a corner moves the pivot with it unless the pivot is
    // moved too; its Z follows the jaw tips.
    const machine = app.state.machines.find((item) => item.id === app.state.project?.machineId);
    const turns = machine && Array.isArray(machine.rotaries) && machine.rotaries.some((rotary) => rotary.mount === "table");
    if (turns && Array.isArray(machine.pivot) && machine.pivot.length === 3 && machine.pivot.every(Number.isFinite)) {
      const [x, y, z] = pivotIn(machine, setup);
      box.append(h("span", {}, "Jaw tips (work coordinates)"), h("span", {}, `Z${(-setup.aboveJaws).toFixed(3)}`));
      box.append(h("span", {}, "Table turns about (work coordinates)"), h("span", {}, f([x, y, z])));
      const off = Math.hypot((setup.stock.min[0] + setup.stock.max[0]) / 2 - x, (setup.stock.min[1] + setup.stock.max[1]) / 2 - y);
      if (off > 1) {
        note.appendChild(h("div", { class: "warn" }, `The stock's centre is ${off.toFixed(1)} mm off the axis the table turns about. Held that far off centre the part swings in a wide arc: see that the machine has the travel and the room for it, or set the work zero over the centre of rotation, or move the pivot (Machine tab) to where it stands from this zero.`));
      }
    }
  };
  draw();
  // Opened before the engine's view of the set-up has come in with the
  // scene: look again until it has.
  for (let looks = 0; !app.state.setup && looks < 40; looks += 1) {
    setTimeout(() => {
      if (panel.isConnected) draw();
    }, 250 * (looks + 1));
  }
  const refresh = button("Refresh", async () => {
    await app.refreshScene();
    draw();
  }, { class: "small" });
  panel.appendChild(h("div", { class: "row" }, refresh));
}

// The custom offset only matters for a custom work zero, and the block
// size only for block stock.
function updateOriginFields(form, origin, shape) {
  for (const label of form.querySelectorAll("[data-key]")) {
    const key = label.dataset.key;
    if (key.startsWith("originOffset.")) label.hidden = origin !== "custom";
    if (["stockX", "stockY"].includes(key)) label.hidden = shape === "cylinder";
    if (key === "stockDiameter") label.hidden = shape !== "cylinder";
  }
}
