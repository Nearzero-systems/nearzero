import { iconSvg } from "../lib/icons.ts";

/**
 * A DNS record shown for copying (spec 9.5, 10.3, 10.5, 10.6): name, then type and value, then
 * Copy name and Copy value. On phones the three parts stack as three lines (operations.css).
 */
export function recordRow(record: {
  type: string;
  name: string;
  value: string | null;
}): HTMLElement {
  const row = document.createElement("div");
  row.className = "nz-record-line";
  const name = document.createElement("span");
  name.className = "nz-record-name nz-code";
  name.textContent = record.name;
  const typeValue = document.createElement("span");
  typeValue.className = "nz-record-tv nz-code";
  typeValue.textContent = `${record.type} ${record.value ?? "(server address unknown)"}`;
  const tools = document.createElement("span");
  tools.className = "nz-record-tools";
  for (const [label, text] of [
    ["Copy name", record.name],
    ["Copy value", record.value ?? ""],
  ] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "nz-btn nz-btn--outline";
    button.dataset.copy = text;
    button.disabled = !text;
    button.innerHTML = iconSvg("copy");
    button.append(label);
    tools.append(button);
  }
  row.append(name, typeValue, tools);
  return row;
}

/**
 * A record as three labelled fields, Type, Name and Value, the name and value each with a copy
 * button (spec 32.35); one field under the other on phones (operations.css).
 */
export function recordFields(record: {
  type: string;
  name: string;
  value: string | null;
}): HTMLElement {
  const list = document.createElement("dl");
  list.className = "nz-record-fields";
  const field = (title: string, text: string | null, copyWhat: string | null) => {
    const item = document.createElement("div");
    item.className = "nz-record-field";
    const term = document.createElement("dt");
    term.className = "nz-eyebrow";
    term.textContent = title;
    const value = document.createElement("dd");
    if (text) {
      const shown = document.createElement("span");
      shown.className = "nz-code nz-record-value";
      shown.textContent = text;
      shown.title = text;
      value.append(shown);
      if (copyWhat) {
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "nz-btn nz-btn--icon";
        copy.dataset.copy = text;
        copy.innerHTML = iconSvg("copy");
        copy.setAttribute("aria-label", `Copy ${copyWhat}`);
        copy.title = `Copy ${copyWhat}`;
        value.append(copy);
      }
    } else {
      const unknown = document.createElement("span");
      unknown.className = "nz-dim";
      unknown.textContent = "Unknown";
      value.append(unknown);
    }
    item.append(term, value);
    return item;
  };
  list.append(
    field("Type", record.type, null),
    field("Name", record.name, "record name"),
    field("Value", record.value, "record value"),
  );
  return list;
}
