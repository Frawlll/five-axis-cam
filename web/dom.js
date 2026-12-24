// Small helpers for building the page.

export function h(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") element.className = value;
    else if (key === "text") element.textContent = value;
    else if (key === "html") element.innerHTML = value;
    else if (key === "style" && typeof value === "object") Object.assign(element.style, value);
    else if (key.startsWith("on") && typeof value === "function") element.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === "value") element.value = value;
    else if (key === "checked") element.checked = true;
    else if (key === "disabled") element.disabled = true;
    else if (key === "dataset") Object.assign(element.dataset, value);
    else element.setAttribute(key, value === true ? "" : value);
  }
  append(element, children);
  return element;
}

export function append(element, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    element.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

export const clear = (element) => {
  while (element.firstChild) element.removeChild(element.firstChild);
  return element;
};

export const button = (label, onClick, extra = {}) => {
  const { class: extraClass, ...rest } = extra;
  return h("button", { type: "button", class: ["button", extraClass].filter(Boolean).join(" "), onClick, ...rest }, label);
};

export function getPath(object, key) {
  return key.split(".").reduce((value, part) => (value === undefined || value === null ? undefined : value[part]), object);
}

export function setPath(object, key, value) {
  const parts = key.split(".");
  let at = object;
  parts.slice(0, -1).forEach((part) => {
    if (!at[part] || typeof at[part] !== "object") at[part] = {};
    at = at[part];
  });
  at[parts[parts.length - 1]] = value;
}

// A stored value as the text of a box: the parts of "X Y Z" with spaces, or
// a line each for a list.
const asText = (value, lines = false) => {
  if (value === undefined || value === null) return "";
  if (!Array.isArray(value)) return String(value);
  const items = value.map((item) => {
    if (Array.isArray(item)) return item.join(" ");
    if (item && typeof item === "object") return [item.x, item.y, item.top, item.bottom, item.depth].filter((part) => part !== undefined && part !== null).join(" ");
    return String(item);
  });
  return items.join(lines ? "\n" : " ");
};

const STEERED = ["normal", "tilt", "from-point", "to-point", "from-line", "to-line"];

// Which tool axis settings matter for a mode.
function axisVisible(key, mode) {
  if (key === "axis.mode") return true;
  if (key === "axis.maxTilt") return mode !== "vertical" && mode !== undefined;
  if (!STEERED.includes(mode)) return false;
  if (key === "axis.lead" || key === "axis.lean") return mode === "normal";
  if (key === "axis.tilt" || key === "axis.tiltDirection") return mode === "tilt";
  if (key === "axis.fixed") return mode === "fixed";
  if (key === "axis.point") return mode === "from-point" || mode === "to-point";
  if (key === "axis.linePoint" || key === "axis.lineDirection") return mode === "from-line" || mode === "to-line";
  return true;
}

// One setting as a labelled input. Numbers come back as strings so that an
// empty box stays empty; the engine reads them.
export function fieldInput(field, value, onChange, values = null) {
  const unit = field.key === "stepover" && values?.stepoverMode === "percent" ? "%" : field.unit;
  const label = h("label", { class: "field" }, h("span", { class: "field-label" }, field.label, unit ? h("span", { class: "unit" }, unit) : null));
  let input;
  if (field.type === "number") {
    input = h("input", { type: "number", step: field.step || "any", min: field.min, max: field.max, value: value === "" || value === undefined || value === null ? "" : value, onInput: () => onChange(input.value === "" ? "" : Number(input.value)) });
  } else if (field.type === "choice") {
    input = h("select", { onChange: () => onChange(input.value) }, field.options.map(([id, title]) => h("option", { value: id, selected: id === value }, title)));
  } else if (field.type === "check") {
    return h("label", { class: "check" }, h("input", { type: "checkbox", checked: value === true, onChange: () => onChange(input.checked) }), h("span", {}, field.label), field.help ? h("div", { class: "hint" }, field.help) : null);
  } else if (field.multiline) {
    input = h("textarea", { rows: 4, spellcheck: false, onInput: () => onChange(input.value) });
    input.value = asText(value, true);
  } else {
    input = h("input", { type: "text", value: asText(value), onInput: () => onChange(input.value) });
  }
  const row = h("div", { class: "field-row" }, input, field.help ? h("div", { class: "hint", title: field.help }, field.help) : null);
  label.appendChild(row);
  label.dataset.key = field.key;
  return label;
}

// A whole operation or workpiece form out of the registry's fields.
// onChange(key, value) fires for every edit.
export function formFor(fields, object, onChange) {
  const root = h("div", { class: "form" });
  const top = fields.filter((field) => field.type !== "group");
  const groups = fields.filter((field) => field.type === "group");
  // The two line settings are stored under axis.line once normalised.
  const STORED = { "axis.linePoint": "axis.line.point", "axis.lineDirection": "axis.line.direction" };
  const valueOf = (field) => (STORED[field.key] ? getPath(object, field.key) ?? getPath(object, STORED[field.key]) : getPath(object, field.key));
  const add = (field) => root.appendChild(fieldInput(field, valueOf(field), (value) => onChange(field.key, value), object));
  top.forEach(add);
  for (const group of groups) {
    const set = h("fieldset", { class: "group" }, h("legend", {}, group.label));
    for (const field of group.fields) set.appendChild(fieldInput(field, valueOf(field), (value) => onChange(field.key, value), object));
    root.appendChild(set);
  }
  updateAxisVisibility(root, getPath(object, "axis.mode"));
  return root;
}

export function updateAxisVisibility(root, mode) {
  for (const label of root.querySelectorAll("[data-key]")) {
    const key = label.dataset.key;
    if (!key.startsWith("axis.")) continue;
    label.hidden = !axisVisible(key, mode);
  }
}

export const formatTime = (minutes) => {
  if (!Number.isFinite(minutes)) return "-";
  const seconds = Math.round(minutes * 60);
  const hours = Math.floor(seconds / 3600);
  return hours ? `${hours}h ${Math.floor((seconds % 3600) / 60)}m` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

export const downloadText = (name, text) => {
  const link = h("a", { href: URL.createObjectURL(new Blob([text], { type: "text/plain" })), download: name });
  document.body.appendChild(link);
  link.click();
  link.remove();
};

export const downloadBlob = (name, blob) => {
  const url = URL.createObjectURL(blob);
  const link = h("a", { href: url, download: name });
  document.body.appendChild(link);
  link.click();
  link.remove();
  // The browser keeps its own copy of a large file for a moment; let it.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};
