/**
 * Log lines made readable (spec 32.32), for every log box in the console: build and deploy logs,
 * runtime logs, server setup logs and backup run logs. Apps write terminal colour codes
 * (`ESC[32m200ESC[0m`), progress bars that redraw with carriage returns, and Docker adds a
 * nanosecond timestamp to each runtime line. Here a line becomes:
 * - coloured pieces: the 16 terminal colours, bold, dim, italic and underline (256-colour and
 *   true-colour codes take the nearest of the 16, so every colour comes from the console's own
 *   palette and stays legible in both tones); every other escape code and control character goes;
 * - the last state of a line a progress bar redrew;
 * - its leading timestamp, if any, apart, so the box can show a short local time;
 * - a level ("error" or "warn") when the line plainly says so, for a quiet marker;
 * - for a JSON line from a structured logger, its fields read out (lib/log-json.ts, spec 38).
 * Copy and Download use `plainLog`: the same text without codes, timestamps kept in full.
 */

import { type StructuredLog, structuredLog } from "./log-json.ts";

export interface LogStyle {
  /** A colour of the 16 (0–7 normal, 8–15 bright), or null for the box's own. */
  fg: number | null;
  bg: number | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
}

export interface LogSegment extends LogStyle {
  text: string;
}

export interface LogLine {
  /** The timestamp the line started with (as written), or null. */
  stamp: string | null;
  /** That timestamp as a time, or null. */
  at: Date | null;
  segments: LogSegment[];
  /** The line's text without codes or its timestamp. */
  plain: string;
  level: "error" | "warn" | null;
  /** The line read as a structured logger's JSON, or null. */
  structured: StructuredLog | null;
}

/** CSI (colours, cursor moves), OSC (titles, links), 8-bit CSI and the short escapes. */
const ESCAPE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape codes are control characters.
  /\u001b\[([0-?]*)[ -/]*([@-~])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u009b([0-?]*)[ -/]*([@-~])|\u001b[@-Z\\-_]?/g;
/** Control characters other than tab, once the escapes are out. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters to remove.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g;
/** An RFC 3339 timestamp at the start of a line, as `docker logs --timestamps` writes it. */
const STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))(?:[ \t]|$)/;

const PLAIN: LogStyle = {
  fg: null,
  bg: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
};

/** The xterm colours, to find the nearest of the 16 for 256-colour and true-colour codes. */
const BASE_RGB: [number, number, number][] = [
  [0, 0, 0],
  [205, 0, 0],
  [0, 205, 0],
  [205, 205, 0],
  [0, 0, 238],
  [205, 0, 205],
  [0, 205, 205],
  [229, 229, 229],
  [127, 127, 127],
  [255, 0, 0],
  [0, 255, 0],
  [255, 255, 0],
  [92, 92, 255],
  [255, 0, 255],
  [0, 255, 255],
  [255, 255, 255],
];

function nearest(r: number, g: number, b: number): number {
  let best = 0;
  let distance = Number.POSITIVE_INFINITY;
  BASE_RGB.forEach(([br, bg, bb], index) => {
    const d = (r - br) ** 2 + (g - bg) ** 2 + (b - bb) ** 2;
    if (d < distance) {
      distance = d;
      best = index;
    }
  });
  return best;
}

function from256(n: number): number | null {
  if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  if (n < 16) return n;
  if (n >= 232) {
    const level = 8 + (n - 232) * 10;
    return nearest(level, level, level);
  }
  const index = n - 16;
  const step = (value: number) => (value === 0 ? 0 : 55 + value * 40);
  return nearest(step(Math.floor(index / 36)), step(Math.floor(index / 6) % 6), step(index % 6));
}

/** Applies one SGR (`ESC[…m`) to the current style. */
function applySgr(style: LogStyle, params: string): LogStyle {
  const codes = params === "" ? [0] : params.split(/[;:]/).map((part) => Number(part || "0"));
  let next = { ...style };
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index] as number;
    if (code === 0) next = { ...PLAIN };
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 22) {
      next.bold = false;
      next.dim = false;
    } else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code >= 30 && code <= 37) next.fg = code - 30;
    else if (code >= 90 && code <= 97) next.fg = code - 90 + 8;
    else if (code === 39) next.fg = null;
    else if (code >= 40 && code <= 47) next.bg = code - 40;
    else if (code >= 100 && code <= 107) next.bg = code - 100 + 8;
    else if (code === 49) next.bg = null;
    else if (code === 38 || code === 48) {
      const mode = codes[index + 1];
      let colour: number | null = null;
      if (mode === 5) {
        colour = from256(codes[index + 2] ?? -1);
        index += 2;
      } else if (mode === 2) {
        const [r = 0, g = 0, b = 0] = codes.slice(index + 2, index + 5);
        colour = nearest(r, g, b);
        index += 4;
      }
      if (code === 38) next.fg = colour;
      else next.bg = colour;
    }
  }
  return next;
}

/** What a progress bar left: the last piece of a line a carriage return redrew. */
function lastDrawn(line: string): string {
  if (!line.includes("\r")) return line;
  const pieces = line.split("\r");
  for (let index = pieces.length - 1; index >= 0; index -= 1) {
    const piece = pieces[index] as string;
    if (piece.replace(ESCAPE, "").replace(CONTROL, "").trim() !== "") return piece;
  }
  return "";
}

/** The pieces of a line, each with its style. Codes and control characters are left out. */
export function logSegments(line: string): LogSegment[] {
  const segments: LogSegment[] = [];
  let style: LogStyle = { ...PLAIN };
  const push = (raw: string) => {
    const text = raw.replace(CONTROL, "");
    if (!text) return;
    const last = segments.at(-1);
    if (last && sameStyle(last, style)) last.text += text;
    else segments.push({ ...style, text });
  };
  const drawn = lastDrawn(line);
  let at = 0;
  for (const match of drawn.matchAll(ESCAPE)) {
    push(drawn.slice(at, match.index));
    at = (match.index ?? 0) + match[0].length;
    const params = match[1] ?? match[3];
    const final = match[2] ?? match[4];
    if (final === "m" && params !== undefined) style = applySgr(style, params);
  }
  push(drawn.slice(at));
  return segments;
}

function sameStyle(a: LogStyle, b: LogStyle): boolean {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline
  );
}

/** A line's level when it plainly says so: a level word first, in brackets, or as a field. */
export function logLevel(plain: string): "error" | "warn" | null {
  const text = plain.trim();
  if (
    /^[[(<]?(?:error|err|fatal|panic|critical|crit|emerg|alert)\b/i.test(text) ||
    /\[(?:error|err|fatal|panic|critical)\]/i.test(text) ||
    /\blevel[=:]\s*"?(?:error|err|fatal|panic|critical)\b/i.test(text) ||
    /"(?:level|severity)"\s*:\s*"(?:error|err|fatal|panic|critical)"/i.test(text) ||
    /^(?:Uncaught\s+)?[A-Z][A-Za-z]*(?:Error|Exception)\b(?::|\s|$)/.test(text) ||
    /^Traceback \(most recent call last\)/.test(text) ||
    /^⨯\s/.test(text)
  ) {
    return "error";
  }
  if (
    /^[[(<]?(?:warn|warning)\b/i.test(text) ||
    /\[(?:warn|warning)\]/i.test(text) ||
    /\blevel[=:]\s*"?(?:warn|warning)\b/i.test(text) ||
    /"(?:level|severity)"\s*:\s*"(?:warn|warning)"/i.test(text) ||
    /^⚠\s/.test(text)
  ) {
    return "warn";
  }
  return null;
}

/** Reads a timestamp; nanoseconds are cut to milliseconds, which Date understands everywhere. */
function stampTime(stamp: string): Date | null {
  const time = new Date(stamp.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isNaN(time.getTime()) ? null : time;
}

/** One line of a log, ready to draw; see the module's comment. */
export function parseLogLine(raw: string): LogLine {
  let text = raw;
  let stamp: string | null = null;
  let at: Date | null = null;
  const found = STAMP.exec(raw);
  if (found) {
    at = stampTime(found[1] as string);
    if (at) {
      stamp = found[1] as string;
      text = raw.slice(found[0].length);
    }
  }
  const segments = logSegments(text);
  const plain = segments.map((segment) => segment.text).join("");
  const structured = structuredLog(plain);
  if (!structured) return { stamp, at, segments, plain, level: logLevel(plain), structured };
  // A JSON line with no timestamp before it (a build log, a file) takes its own time.
  if (!at && structured.at) {
    at = structured.at;
    stamp = structured.at.toISOString();
  }
  const level =
    structured.level === "error" || structured.level === "fatal"
      ? "error"
      : structured.level === "warn"
        ? "warn"
        : structured.level === null && structured.error
          ? "error"
          : null;
  return { stamp, at, segments, plain, level, structured };
}

/** A log without codes or control characters, for Copy and Download; timestamps stay. */
export function plainLog(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const drawn = lastDrawn(line);
      return drawn.replace(ESCAPE, "").replace(CONTROL, "");
    })
    .join("\n");
}

/**
 * The short time beside a line: "08:12:27" in the browser's time zone, with the day ("Dec 11
 * 08:12:27") when it isn't today. `timeZone` is for tests.
 */
export function shortLogTime(at: Date, now = new Date(), timeZone?: string): string {
  const zone = timeZone ? { timeZone } : {};
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    ...zone,
  }).format(at);
  const day = (date: Date) =>
    new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...zone,
    }).format(date);
  if (day(at) === day(now)) return time;
  const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", ...zone }).format(
    at,
  );
  return `${date} ${time}`;
}
