import { durationText } from "@nearzero/shared/browser";

/**
 * Structured log lines (spec 38): an app that logs JSON, one object a line (pino, bunyan,
 * winston, zap, zerolog, logrus, structlog, Serilog, Google Cloud and Elastic's formats), gets
 * each line read into what a person looks for: its level, an HTTP request's method, path, status
 * and time taken, its message, an error's text, and a few short fields. Every field, flattened
 * ("req.id"), stays for the line's detail. A line is only read this way when it is one JSON object
 * with a message, a level or a request in it; anything else stays the text it was.
 */

export type StructuredLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface StructuredHttp {
  method: string | null;
  path: string | null;
  status: number | null;
  /** "761 ms", or the text the app wrote ("1.2ms"). */
  duration: string | null;
}

export interface StructuredField {
  key: string;
  value: string;
}

export interface StructuredLog {
  level: StructuredLevel | null;
  /** The level as the app wrote it ("30", "warning"), for the detail. */
  levelText: string | null;
  message: string | null;
  http: StructuredHttp | null;
  /** "TypeError: x is undefined". */
  error: string | null;
  /** The line's own time, when it has one. */
  at: Date | null;
  /** Up to four short fields that say something, shown on the line. */
  extras: StructuredField[];
  /** Every field, flattened, in the app's order. */
  fields: StructuredField[];
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const MAX_EXTRAS = 4;
const MAX_EXTRA_LENGTH = 80;

/** Fields every line of an app repeats, so they say nothing on the line itself. */
const QUIET = new Set([
  "pid",
  "hostname",
  "host",
  "v",
  "name",
  "service",
  "app",
  "application",
  "env",
  "environment",
  "logger",
  "caller",
  "source",
  "version",
  "@version",
  "msgid",
  "ecs",
  "process",
  "log",
]);

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The value at a path ("req.method"), when every step is an object; a key written with the dot in
 * it (Elastic's `"log.level"`) counts too.
 */
function at(record: JsonObject, path: string): Json | undefined {
  if (Object.hasOwn(record, path)) return record[path];
  let current: Json | undefined = record;
  for (const step of path.split(".")) {
    if (!isObject(current)) return undefined;
    current = current[step];
  }
  return current;
}

function firstString(record: JsonObject, paths: string[]): { path: string; value: string } | null {
  for (const path of paths) {
    const value = at(record, path);
    if (typeof value === "string" && value.trim() !== "") return { path, value };
  }
  return null;
}

const LEVEL_PATHS = ["level", "lvl", "severity", "log.level", "@l", "loglevel"];
const MESSAGE_PATHS = ["msg", "message", "event", "@m", "@mt"];
const TIME_PATHS = ["time", "timestamp", "ts", "@timestamp", "@t", "datetime", "date"];
const METHOD_PATHS = [
  "req.method",
  "request.method",
  "method",
  "http.method",
  "http.request.method",
  "httpRequest.requestMethod",
];
const PATH_PATHS = [
  "req.originalUrl",
  "req.url",
  "request.url",
  "request.path",
  "url.path",
  "url.original",
  "url",
  "path",
  "uri",
  "http.url",
  "http.target",
  "http.path",
  "httpRequest.requestUrl",
];
const STATUS_PATHS = [
  "res.statusCode",
  "res.status",
  "response.statusCode",
  "response.status",
  "statusCode",
  "status_code",
  "status",
  "http.status_code",
  "http.status",
  "http.response.status_code",
  "httpRequest.status",
];
/** Numbers in milliseconds, by name; "duration", "latency" and "elapsed" are taken as such too. */
const DURATION_PATHS = [
  "responseTime",
  "response_time",
  "responseTimeMs",
  "duration_ms",
  "durationMs",
  "elapsed_ms",
  "elapsedMs",
  "latency_ms",
  "latencyMs",
  "took",
  "res.responseTime",
  "duration",
  "latency",
  "elapsed",
  "httpRequest.latency",
];
const ERROR_PATHS = ["err", "error", "exception", "@x"];

/** Whole fields the line's own parts already show, so they aren't repeated as short fields. */
const SHOWN_ROOTS = new Set([
  "req",
  "res",
  "request",
  "response",
  "http",
  "httpRequest",
  "url",
  "err",
  "error",
  "exception",
  "stack",
]);

export function structuredLevel(value: Json | undefined): StructuredLevel | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // pino and bunyan: 10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal.
    if (value <= 10) return "trace";
    if (value <= 20) return "debug";
    if (value <= 30) return "info";
    if (value <= 40) return "warn";
    if (value <= 50) return "error";
    return "fatal";
  }
  if (typeof value !== "string") return null;
  const word = value.trim().toLowerCase();
  if (/^\d+$/.test(word)) return structuredLevel(Number(word));
  if (word === "trace" || word === "verbose" || word === "silly" || word === "finest") {
    return "trace";
  }
  if (word === "debug" || word === "dbg" || word === "fine" || word === "default") return "debug";
  if (["info", "information", "informational", "notice", "log", "http"].includes(word)) {
    return "info";
  }
  if (word === "warn" || word === "warning") return "warn";
  if (["error", "err", "dpanic", "severe"].includes(word)) return "error";
  if (["fatal", "panic", "critical", "crit", "alert", "emerg", "emergency"].includes(word)) {
    return "fatal";
  }
  return null;
}

function statusOf(value: Json | undefined): number | null {
  const number = typeof value === "string" && /^\d{3}$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number >= 100 && number <= 599
    ? number
    : null;
}

function durationOf(record: JsonObject): { path: string; text: string } | null {
  for (const path of DURATION_PATHS) {
    const value = at(record, path);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return { path, text: durationText(value) };
    }
    // "1.234ms", "2.5s", "350µs" (zap, Go's time.Duration): shown as the app wrote it.
    if (typeof value === "string" && /^\d+(\.\d+)?\s*(ns|µs|us|ms|s|m)$/.test(value.trim())) {
      return { path, text: value.trim() };
    }
  }
  return null;
}

/** A time from an ISO string, epoch milliseconds (pino) or epoch seconds (zap). */
function timeOf(value: Json | undefined): Date | null {
  let time: Date | null = null;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e12) time = new Date(value);
    else if (value > 1e9) time = new Date(value * 1000);
  } else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) {
    time = new Date(value.replace(/(\.\d{3})\d+/, "$1"));
  }
  return time && !Number.isNaN(time.getTime()) ? time : null;
}

function errorOf(record: JsonObject): string | null {
  for (const path of ERROR_PATHS) {
    const value = at(record, path);
    if (typeof value === "string" && value.trim() !== "") {
      return value.split("\n")[0]?.trim() ?? null;
    }
    if (isObject(value)) {
      const message = typeof value.message === "string" ? value.message : null;
      const kind =
        typeof value.type === "string"
          ? value.type
          : typeof value.name === "string"
            ? value.name
            : null;
      if (message && kind && !message.startsWith(kind)) return `${kind}: ${message}`;
      if (message) return message;
      if (kind) return kind;
    }
  }
  return null;
}

function scalarText(value: Json): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/** Every field as "a.b.c" and its value; arrays stay JSON. */
function flatten(record: JsonObject, prefix = "", into: StructuredField[] = []): StructuredField[] {
  for (const [key, value] of Object.entries(record)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isObject(value) && Object.keys(value).length > 0) flatten(value, path, into);
    else into.push({ key: path, value: scalarText(value) });
  }
  return into;
}

/**
 * Reads one line's text (codes and timestamp already taken off) as a structured log line, or
 * returns null when it isn't one.
 */
export function structuredLog(text: string): StructuredLog | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  let parsed: Json;
  try {
    parsed = JSON.parse(trimmed) as Json;
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const record = parsed;

  const used = new Set<string>();
  const levelFound = LEVEL_PATHS.map((path) => ({ path, value: at(record, path) })).find(
    ({ value }) => structuredLevel(value) !== null,
  );
  const level = levelFound ? structuredLevel(levelFound.value) : null;
  if (levelFound) used.add(levelFound.path);

  const messageFound = firstString(record, MESSAGE_PATHS);
  if (messageFound) used.add(messageFound.path);

  const method = firstString(record, METHOD_PATHS);
  const path = firstString(record, PATH_PATHS);
  const statusPath = STATUS_PATHS.find((candidate) => statusOf(at(record, candidate)) !== null);
  const status = statusPath ? statusOf(at(record, statusPath)) : null;
  const duration = durationOf(record);
  const looksLikeRequest =
    (method !== null && path !== null) || (status !== null && (method !== null || path !== null));
  const http: StructuredHttp | null = looksLikeRequest
    ? {
        method: method ? method.value.toUpperCase() : null,
        path: path?.value ?? null,
        status,
        duration: duration?.text ?? null,
      }
    : null;
  if (http) {
    for (const found of [method, path, duration]) if (found) used.add(found.path);
    if (statusPath) used.add(statusPath);
  }

  const error = errorOf(record);
  if (!messageFound && level === null && !http && !error) return null;

  const timePath = TIME_PATHS.find((candidate) => timeOf(at(record, candidate)) !== null);
  if (timePath) used.add(timePath);

  const extras: StructuredField[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (extras.length >= MAX_EXTRAS) break;
    const root = key.split(".")[0] ?? key;
    if (used.has(key) || QUIET.has(root) || SHOWN_ROOTS.has(root)) continue;
    if (http && /^(req|request|trace|span)_?id$/i.test(key)) continue;
    if (value === null || typeof value === "object") continue;
    const shown = scalarText(value);
    if (shown === "") continue;
    extras.push({
      key,
      value: shown.length > MAX_EXTRA_LENGTH ? `${shown.slice(0, MAX_EXTRA_LENGTH - 1)}…` : shown,
    });
  }

  const levelValue = levelFound?.value;
  return {
    level,
    levelText: levelValue === undefined || levelValue === null ? null : scalarText(levelValue),
    message: messageFound?.value ?? null,
    http,
    error: error && error !== messageFound?.value ? error : null,
    at: timePath ? timeOf(at(record, timePath)) : null,
    extras,
    fields: flatten(record),
  };
}
