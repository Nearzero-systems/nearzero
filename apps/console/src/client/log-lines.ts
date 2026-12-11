import { type LogSegment, parseLogLine, shortLogTime } from "../lib/log-text.ts";

/**
 * Draws one log line (spec 32.32): a short local time when the line starts with a timestamp (the
 * full one in its tooltip), then its text in the app's own colours, from the console's palette.
 * Everything goes in as text, never as markup.
 */
export function logLineElement(raw: string, className = "nz-log-line"): HTMLElement {
  const line = parseLogLine(raw);
  const row = document.createElement("div");
  row.className = className;
  if (line.level) row.dataset.level = line.level;
  if (line.stamp && line.at) {
    row.classList.add("nz-log-line--timed");
    const time = document.createElement("span");
    time.className = "nz-log-time";
    time.textContent = shortLogTime(line.at);
    time.title = line.stamp;
    const message = document.createElement("span");
    message.className = "nz-log-msg";
    appendSegments(message, line.segments);
    row.append(time, message);
  } else {
    appendSegments(row, line.segments);
  }
  if (!row.textContent) row.append(" ");
  return row;
}

function appendSegments(parent: HTMLElement, segments: LogSegment[]): void {
  for (const segment of segments) {
    const classes: string[] = [];
    if (segment.fg !== null) classes.push(`nz-ansi-fg-${segment.fg}`);
    if (segment.bg !== null) classes.push(`nz-ansi-bg-${segment.bg}`);
    if (segment.bold) classes.push("nz-ansi-bold");
    if (segment.dim) classes.push("nz-ansi-dim");
    if (segment.italic) classes.push("nz-ansi-italic");
    if (segment.underline) classes.push("nz-ansi-underline");
    if (classes.length === 0) {
      parent.append(segment.text);
      continue;
    }
    const span = document.createElement("span");
    span.className = classes.join(" ");
    span.textContent = segment.text;
    parent.append(span);
  }
}
