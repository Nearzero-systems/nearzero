import { statusClassOf } from "@nearzero/shared/browser";
import type { StructuredLog } from "../lib/log-json.ts";
import { type LogLine, type LogSegment, parseLogLine, shortLogTime } from "../lib/log-text.ts";

/**
 * Draws one log line (spec 32.32): a short local time when the line starts with a timestamp (the
 * full one in its tooltip), then its text in the app's own colours, from the console's palette.
 * A structured logger's JSON line (spec 38) is drawn as its level, request, message and short
 * fields instead, and opens to show every field. Everything goes in as text, never as markup.
 */
export function logLineElement(raw: string, className = "nz-log-line"): HTMLElement {
  const line = parseLogLine(raw);
  if (line.structured) return structuredLineElement(line, line.structured, className);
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
    // The space is no gap in the time's column; it is one where a phone runs the line on.
    row.append(time, " ", message);
  } else {
    appendSegments(row, line.segments);
  }
  if (!row.textContent) row.append(" ");
  return row;
}

const LEVEL_LABELS = {
  trace: "TRACE",
  debug: "DEBUG",
  info: "INFO",
  warn: "WARN",
  error: "ERROR",
  fatal: "FATAL",
} as const;

function span(className: string, text: string): HTMLSpanElement {
  const piece = document.createElement("span");
  piece.className = className;
  piece.textContent = text;
  return piece;
}

/**
 * One structured line: a <details> whose summary is the row (time, level, method, path, status,
 * time taken, message, error, short fields) and whose body lists every field.
 */
function structuredLineElement(
  line: LogLine,
  entry: StructuredLog,
  className: string,
): HTMLElement {
  const details = document.createElement("details");
  details.className = `${className} nz-log-entry`;
  if (line.level) details.dataset.level = line.level;
  // Columns: the time, the level, then the rest; the fields line up under the rest.
  const summary = document.createElement("summary");
  summary.className = "nz-log-entry-row";
  if (line.stamp && line.at) {
    summary.classList.add("nz-log-entry-row--timed");
    const time = span("nz-log-time", shortLogTime(line.at));
    time.title = line.stamp;
    summary.append(time, " ");
    details.style.setProperty("--nz-log-time-ch", String(time.textContent?.length ?? 0));
  }
  const levelCell = span("nz-log-lvl", entry.level ? LEVEL_LABELS[entry.level] : "");
  if (entry.level) levelCell.dataset.lvl = entry.level;
  summary.append(levelCell);
  if (entry.level) summary.append(" ");
  const message = document.createElement("span");
  message.className = "nz-log-msg nz-log-entry-msg";
  summary.append(message);
  const pieces: HTMLElement[] = [];
  const http = entry.http;
  if (http) {
    if (http.method) pieces.push(span("nz-log-method", http.method));
    if (http.path) pieces.push(span("nz-log-path", http.path));
    if (http.status !== null) {
      const status = span("nz-log-status", String(http.status));
      const kind = statusClassOf(http.status);
      if (kind) status.dataset.statusClass = kind;
      pieces.push(status);
    }
    if (http.duration) pieces.push(span("nz-log-dur", http.duration));
  }
  if (entry.message) {
    pieces.push(span(http ? "nz-log-text nz-log-text--quiet" : "nz-log-text", entry.message));
  }
  if (entry.error) pieces.push(span("nz-log-error", entry.error));
  for (const extra of entry.extras) {
    const field = span("nz-log-kv", "");
    field.append(span("nz-log-k", `${extra.key}=`), extra.value);
    pieces.push(field);
  }
  // Real spaces between the pieces, so a selected line copies as words.
  pieces.forEach((piece, index) => {
    if (index > 0) message.append(" ");
    message.append(piece);
  });
  if (!message.textContent) message.append(line.plain);

  const fields = document.createElement("dl");
  fields.className = "nz-log-fields";
  for (const field of entry.fields) {
    const term = document.createElement("dt");
    term.textContent = field.key;
    const value = document.createElement("dd");
    value.textContent = field.value;
    fields.append(term, value);
  }
  details.append(summary, fields);
  return details;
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
