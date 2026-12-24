// The Program tab: every operation posted into one G-code program.

import { api } from "./api.js";
import { app } from "./app.js";
import { h, button, formatTime } from "./dom.js";

const safeName = (text) => String(text).replace(/[^\w .-]/g, "").trim() || "program";

export async function renderProgram(panel) {
  const { state } = app;
  const { project } = state;
  const machine = state.machines.find((item) => item.id === project.machineId) || null;

  panel.appendChild(h("h2", {}, "Program"));
  panel.appendChild(h("p", { class: "hint" }, "One program with every operation in order, tool changes between tools, and the settings from the Machine tab."));
  panel.appendChild(h("div", { class: "warn" }, "Experimental software: no program from it has been run on a machine. Its toolpaths are checked in simulation only. Prove out any program before the first cut."));

  const ready = project.operations.filter((operation) => operation.state === "ready");
  const missing = project.operations.length - ready.length;
  if (!project.operations.length) panel.appendChild(h("p", { class: "hint" }, "Nothing to post yet: add operations on the Operations tab."));
  else if (missing) panel.appendChild(h("div", { class: "warn" }, `${missing} operation${missing > 1 ? "s are" : " is"} not up to date. Generate ${missing > 1 ? "them" : "it"} first, or post what is ready.`));
  if (machine && !machine.rtcp) panel.appendChild(h("div", { class: "warn" }, "This machine has no TCP: X Y Z in the program are machine coordinates."));

  panel.appendChild(h("div", { class: "row" },
    button("Post program", async () => {
      if (!ready.length) return app.toast("There is no operation to post.", true);
      await app.runJob(() => api.post(project.id));
    }, { class: "primary", disabled: !ready.length }),
    h("a", { class: "button", href: `/api/projects/${project.id}/program`, download: `${safeName(project.name)}.nc` }, "Download .nc"),
    h("a", { class: "button", href: `/api/projects/${project.id}/program`, target: "_blank" }, "Open in a new tab"),
  ));

  let text = null;
  try {
    text = await api.program(project.id);
  } catch {
    text = null;
  }
  if (text === null) {
    panel.appendChild(h("p", { class: "hint" }, "No program has been posted yet."));
  } else {
    const lines = text.split("\n");
    // The posted program belongs to the operations as they were; say so if
    // any has changed since.
    const posted = project.postedAt || null;
    const newer = project.operations.some((operation) => operation.state !== "ready" || (posted && operation.generatedAt > posted));
    if (newer) panel.appendChild(h("div", { class: "warn" }, "An operation has changed since this program was posted. Post it again before it goes to the machine."));
    panel.appendChild(h("div", { class: "kv" },
      h("span", {}, "Lines"), h("span", {}, lines.length.toLocaleString()),
      h("span", {}, "Cycle time"), h("span", {}, formatTime(project.cycleTime ?? 0)),
      posted ? h("span", {}, "Posted") : null, posted ? h("span", {}, new Date(posted).toLocaleString()) : null,
    ));
    if (project.warnings && project.warnings.length) {
      const list = h("div", {});
      for (const warning of project.warnings.slice(0, 30)) list.appendChild(h("div", { class: "warn" }, warning));
      if (project.warnings.length > 30) list.appendChild(h("div", { class: "warn" }, `and ${project.warnings.length - 30} more`));
      panel.appendChild(h("h3", {}, "Warnings"));
      panel.appendChild(list);
    }
    panel.appendChild(h("h3", {}, "Operations in the program"));
    panel.appendChild(h("table", { class: "list" },
      h("tr", {}, ["", "Operation", "Tool", "Time", "G-code"].map((title) => h("th", {}, title))),
      ...project.operations.map((operation, index) => h("tr", {},
        h("td", {}, h("span", { class: `state ${operation.state === "ready" ? "ready" : operation.state === "error" ? "error" : ""}` })),
        h("td", {}, operation.name),
        h("td", {}, (() => {
          const tool = state.tools.find((item) => item.id === operation.toolId);
          return tool ? `T${tool.number} ${tool.name}` : "-";
        })()),
        h("td", { class: "nowrap" }, operation.stats ? formatTime(operation.stats.time) : "-"),
        h("td", { class: "nowrap" }, operation.state === "ready" ? h("a", { href: `/api/projects/${project.id}/operations/${index}/gcode`, download: `${safeName(project.name)} ${index + 1} ${safeName(operation.name)}.nc` }, "this operation") : h("span", { class: "muted" }, "-")),
      )),
    ));
    panel.appendChild(h("h3", {}, "Start of the program"));
    const shown = lines.slice(0, 400).join("\n");
    panel.appendChild(h("pre", { class: "gcode" }, shown + (lines.length > 400 ? `\n... ${lines.length - 400} more lines in the file` : "")));
  }
}
