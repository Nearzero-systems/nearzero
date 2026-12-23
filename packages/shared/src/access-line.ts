import { type RequestEntry, serviceIdOfRequest } from "./analytics-rules.ts";
import { proxyOf } from "./proxies.ts";

/**
 * One line of the router's request log, read (spec 13.1). Apart from the other Analytics rules,
 * which the console's pages load: the proxies' address ranges have no place in a browser.
 */

function text(value: unknown): string {
  return typeof value === "string"
    ? value
    : value === undefined || value === null
      ? ""
      : String(value);
}

function number(value: unknown): number | null {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The visitor's address: behind a proxy the router trusts, the log holds the whole chain the
 * proxies passed on ("client, proxy"), each adding the address it was called from. What is before
 * that can be made up by the visitor, so it is the last one that isn't a known proxy's.
 */
function clientAddress(value: string): string {
  if (!value.includes(",")) return value;
  const chain = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return chain.findLast((address) => !proxyOf([address])) ?? chain.at(-1) ?? "";
}

/**
 * Reads one line of Traefik's JSON access log. Lines that aren't requests (or aren't JSON) give
 * null. Duration is in nanoseconds; the status is what the client got (DownstreamStatus).
 */
export function parseAccessLine(line: string, id: string): RequestEntry | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let fields: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    fields = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const status = number(fields.DownstreamStatus ?? fields.OriginStatus);
  const method = text(fields.RequestMethod);
  if (status === null || method === "") return null;
  const atText = text(fields.StartUTC ?? fields.time ?? fields.StartLocal);
  const at = Date.parse(atText);
  if (!Number.isFinite(at)) return null;
  const host = text(fields.RequestHost || fields.RequestAddr).toLowerCase();
  const durationNs = number(fields.Duration) ?? 0;
  return {
    id,
    at,
    method,
    host,
    path: text(fields.RequestPath) || "/",
    status,
    durationMs: Math.max(0, Math.round((durationNs / 1e6) * 100) / 100),
    client: clientAddress(text(fields.ClientHost || fields.ClientAddr)),
    serviceId: serviceIdOfRequest(fields),
    fields,
  };
}
