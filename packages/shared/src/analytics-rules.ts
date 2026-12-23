import { isStatusCheckAgent } from "./status-page-rules.ts";

/**
 * Analytics (spec 13): the router's request log read as entries, and what the page shows of
 * them: the stats (requests, errors with the 4xx/5xx split, median and 95th percentile
 * response times), the zero-filled chart with at most 200 buckets, the busiest hosts and a page
 * of the table. Pure and browser-safe, so it is tested once and the console shares the words.
 */

export const ANALYTICS_RANGES = ["24h", "3d", "7d", "30d", "custom"] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export const ANALYTICS_RANGE_LABELS: Record<AnalyticsRange, string> = {
  "24h": "24 hours",
  "3d": "3 days",
  "7d": "7 days",
  "30d": "30 days",
  custom: "Custom",
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const ANALYTICS_RANGE_MS: Record<Exclude<AnalyticsRange, "custom">, number> = {
  "24h": DAY,
  "3d": 3 * DAY,
  "7d": 7 * DAY,
  "30d": 30 * DAY,
};

export const STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx"] as const;
export type StatusClass = (typeof STATUS_CLASSES)[number];

export const ANALYTICS_PAGE_SIZE = 25;
export const ANALYTICS_MAX_BUCKETS = 200;
export const ANALYTICS_TOP_HOSTS = 5;
/** The "Top countries" card (spec 32.20). */
export const ANALYTICS_TOP_COUNTRIES = 5;

export const ANALYTICS_MESSAGES = {
  recording: "Recording requests",
  off: "Request logging is off",
  turnOn: "Turn on",
  restartWarning:
    "The router restarts to apply this, so sites can be unreachable for a few seconds.",
  deleteWarning: "Every request recorded so far is deleted and can't be brought back.",
  /** How the delete confirm ends, by whether logging is on (G3-16). */
  deleteStaysOn: "Request logging stays on, so new requests show up again right away.",
  deleteStaysOff: "Request logging stays off.",
  /** What turning logging off leaves (G3-16). */
  offKeeps: "Requests already recorded stay until the next cleanup.",
  deleted: "Deleted every recorded request",
  turnedOn: "Request logging is on. The router restarts in the background.",
  turnedOff: "Request logging is off. The router restarts in the background.",
  cleanupSaved: "Log cleanup schedule saved",
  cleanupHint: "Each run keeps the newest 10,000 requests.",
  searchPlaceholder: "Filter by host or path…",
  noRequests: "No requests in this range",
  noRequestsText: "Requests to your apps show here as they arrive.",
  adminsOnly: "Only Nearzero administrators can see Analytics.",
  /** The Service column and filter (spec 32.33). */
  allServices: "All services",
  noService: "No service",
  noServiceTitle:
    "No app has this domain and path, so the router answered the request itself (usually a 404).",
  /** Under the filters (spec 35.1): what the router keeps out of the log. */
  ipBlocked: "Requests to a server's IP address instead of a domain are refused and not recorded.",
  removedService: "Removed service",
  otherService: "Another service",
  unknownService: "That isn't a service the filter knows. Pick one from the list.",
  /** The Server column and filter (spec 37.1). */
  allServers: "All servers",
  hostServer: "Nearzero host",
  otherServer: "Another server",
  unknownServer: "That isn't a server the filter knows. Pick one from the list.",
  refresh: "Refresh",
  runnerAway:
    "The Nearzero host's runner isn't connected, so the request log can't be read right now. On the host, check it with: sudo nearzero status",
  /** No server's runner is connected (spec 37.1). */
  noneConnected:
    "No server's runner is connected, so the request logs can't be read right now. On the Nearzero host, check it with: sudo nearzero status",
} as const;

/**
 * Under the requests table (spec 37.1): the servers whose request logs couldn't be read for
 * this page, by name. Empty when every one was read.
 */
export function unreadServersNote(
  names: readonly string[],
  failedNames: readonly string[] = [],
): string {
  const join = (list: readonly string[]) =>
    list.length === 1
      ? (list[0] as string)
      : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  // Not connected: no runner to ask. Failed: connected, but the read itself didn't work, so it
  // never says "isn't connected" for a server that is.
  const away =
    names.length === 0
      ? ""
      : names.length === 1
        ? `${join(names)} isn't connected, so its newest requests can't be read right now.`
        : `${join(names)} aren't connected, so their newest requests can't be read right now.`;
  const failed =
    failedNames.length === 0
      ? ""
      : failedNames.length === 1
        ? `${join(failedNames)} couldn't be read just now, so its newest requests aren't shown. Try again in a moment.`
        : `${join(failedNames)} couldn't be read just now, so their newest requests aren't shown. Try again in a moment.`;
  return [away, failed].filter(Boolean).join(" ");
}

/** The "Delete all request logs" toast when some servers weren't connected (spec 37.1). */
export function deletedExceptNote(names: readonly string[]): string {
  if (names.length === 0) return ANALYTICS_MESSAGES.deleted;
  const list =
    names.length === 1
      ? (names[0] as string)
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${ANALYTICS_MESSAGES.deleted}. ${list} ${names.length === 1 ? "isn't" : "aren't"} connected, so ${names.length === 1 ? "its" : "their"} requests stay until you delete them again.`;
}

/** The "Delete all request logs?" confirm, which says whether new requests keep coming (G3-16). */
export function deleteLogsWarning(enabled: boolean): string {
  return `${ANALYTICS_MESSAGES.deleteWarning} ${enabled ? ANALYTICS_MESSAGES.deleteStaysOn : ANALYTICS_MESSAGES.deleteStaysOff}`;
}

/** The "Turn off/on request logging?" confirm: the router restart, and what turning off keeps. */
export function loggingSwitchWarning(enabled: boolean): string {
  return enabled
    ? `${ANALYTICS_MESSAGES.restartWarning} ${ANALYTICS_MESSAGES.offKeeps}`
    : ANALYTICS_MESSAGES.restartWarning;
}

/** The service filter's value for requests that reached no service (spec 32.33). */
export const NO_SERVICE = "none";
/** The server filter's value for the Nearzero host's router (spec 37.1). */
export const HOST_SERVER = "host";

const ROUTE_SERVICE =
  /^nz-s-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-[0-9a-f]{8}(?:[-@]|$)/i;

/**
 * The Nearzero service a request went to (spec 32.33), from the names the runner gives a
 * service's routes ("nz-s-<service id>-<hash>", router names add "-https" and the like): the
 * router's service first, then the router (an HTTP-to-HTTPS redirect has only the router). Null
 * when no route of a service matched, so the router answered itself.
 */
export function serviceIdOfRequest(fields: Record<string, unknown>): string | null {
  for (const name of [fields.ServiceName, fields.RouterName]) {
    if (typeof name !== "string") continue;
    const match = ROUTE_SERVICE.exec(name);
    if (match) return (match[1] as string).toLowerCase();
  }
  return null;
}

/** "Last refreshed 13:42:27", and how long ago once it's a minute or more (spec 32.33). */
export function lastRefreshedText(at: Date, now: Date): string {
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return `Last refreshed ${time}`;
  if (minutes < 60) return `Last refreshed ${time} · ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `Last refreshed ${time} · ${hours} ${hours === 1 ? "hour" : "hours"} ago`;
}

/**
 * Log order, for requests logged in the same millisecond: an id is the file's and the line's
 * offset in it ("7-1100"), so two from one file go by offset, as numbers; others by id.
 */
export function logOrder(a: string, b: string): number {
  const cut = (id: string) => {
    const at = id.lastIndexOf("-");
    return { file: id.slice(0, at), offset: at < 0 ? Number.NaN : Number(id.slice(at + 1)) };
  };
  const one = cut(a);
  const two = cut(b);
  if (one.file === two.file && Number.isFinite(one.offset) && Number.isFinite(two.offset)) {
    return one.offset - two.offset;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One request as the router logged it. */
export interface RequestEntry {
  /** Unique within the log: the file and the line's offset in it. */
  id: string;
  at: number;
  method: string;
  host: string;
  path: string;
  status: number;
  durationMs: number;
  client: string;
  /**
   * The client's country as saved when the request was recorded (spec 32.20): a two-letter
   * code, "private" or "unknown"; null for requests recorded before countries were; undefined
   * while it hasn't been looked up.
   */
  country?: string | null;
  /** The service the router sent it to; null when it reached none (spec 32.33). */
  serviceId: string | null;
  /**
   * The server whose router answered (spec 37.1): its id, or null for the Nearzero host. Set by
   * whoever read the log; undefined until then.
   */
  serverId?: string | null;
  /** Every field the router wrote, for the drawer. */
  fields: Record<string, unknown>;
}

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
  // The status page's own checks are never a visit (spec 47.4).
  if (isStatusCheckAgent(text(fields["request_User-Agent"]).trim())) return null;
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
    client: text(fields.ClientHost || fields.ClientAddr),
    serviceId: serviceIdOfRequest(fields),
    fields,
  };
}

export function statusClassOf(status: number): StatusClass | null {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return null;
}

/**
 * The p-quantile (0 to 1) of values sorted ascending, interpolating between the two nearest
 * ranks; null when there are none. The median of 1, 2, 3, 4 is 2.5.
 */
export function quantile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const at = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const low = Math.floor(at);
  const high = Math.ceil(at);
  const a = sorted[low] as number;
  const b = sorted[high] as number;
  return a + (b - a) * (at - low);
}

/** Bucket sizes in hours, smallest first; the smallest giving at most 200 buckets wins. */
const BUCKET_HOURS = [1, 2, 3, 4, 6, 8, 12, 24, 48, 72, 168, 336, 720];

export interface BucketPlan {
  bucketMs: number;
  /** "Requests per hour", "Requests per 4 hours", "Requests per day", "Requests per 2 days". */
  label: string;
  /** The first bucket's start (aligned to the bucket size in UTC) and how many there are. */
  start: number;
  count: number;
}

export function planBuckets(from: number, to: number): BucketPlan {
  const span = Math.max(1, to - from);
  let hours = BUCKET_HOURS[BUCKET_HOURS.length - 1] as number;
  for (const candidate of BUCKET_HOURS) {
    const size = candidate * HOUR;
    const start = Math.floor(from / size) * size;
    if (Math.ceil((to - start) / size) <= ANALYTICS_MAX_BUCKETS) {
      hours = candidate;
      break;
    }
  }
  const bucketMs = hours * HOUR;
  const start = Math.floor(from / bucketMs) * bucketMs;
  const count = Math.max(
    1,
    Math.min(ANALYTICS_MAX_BUCKETS, Math.ceil((from + span - start) / bucketMs)),
  );
  const label =
    hours === 1
      ? "Requests per hour"
      : hours < 24
        ? `Requests per ${hours} hours`
        : hours === 24
          ? "Requests per day"
          : `Requests per ${hours / 24} days`;
  return { bucketMs, label, start, count };
}

export interface AnalyticsFilter {
  from: number;
  to: number;
  /** Matches the host and path ("app.example.com/api"), ignoring case. */
  search?: string;
  /** Empty means every status. */
  statuses?: readonly StatusClass[];
  /**
   * Hostnames never counted: the console's own (spec 13.1, R3-26), so only traffic to apps
   * shows, even in lines logged before its routes stopped logging.
   */
  excludeHosts?: readonly string[];
  /** One country ("DE", "private" or "unknown"); empty means every country (spec 32.20). */
  country?: string;
  /** One service's id, or NO_SERVICE; empty means every request (spec 32.33). */
  service?: string;
  /** One server's id, or HOST_SERVER; empty means every server (spec 37.1). */
  server?: string;
  /**
   * One hostname, matched whole and without its port ("shop.example.com" never counts
   * "admin.shop.example.com"); empty means every host. A project's Logs picks one (spec 37.1).
   */
  host?: string;
}

export interface AnalyticsStats {
  requests: number;
  errors: number;
  /** 0 to 1. */
  errorRate: number;
  clientErrors: number;
  serverErrors: number;
  medianMs: number | null;
  p95Ms: number | null;
}

export interface ChartBucket {
  start: number;
  requests: number;
  errors: number;
}

export interface CountryCount {
  country: string;
  requests: number;
  errors: number;
}

export interface ServerCount {
  /** Null: the Nearzero host. */
  serverId: string | null;
  requests: number;
  errors: number;
}

export interface ServiceCount {
  /** Null: requests that reached no service. */
  serviceId: string | null;
  requests: number;
  errors: number;
}

export interface AnalyticsSummary {
  stats: AnalyticsStats;
  chart: { bucketMs: number; label: string; buckets: ChartBucket[] };
  /** The busiest hosts, each with its 4xx and 5xx answers (R3-27). */
  hosts: { host: string; requests: number; errors: number }[];
  /** The top countries, each with its 4xx and 5xx answers (spec 32.20). */
  countries: CountryCount[];
  /**
   * Every country in the range with the other filters applied but not the country one, the
   * busiest first: what the country filter offers.
   */
  countryChoices: CountryCount[];
  /**
   * Every service in the range with the other filters applied but not the service one, the
   * busiest first: what the service filter offers (spec 32.33).
   */
  serviceChoices: ServiceCount[];
  /**
   * Every server in the range with the other filters applied but not the server one, the
   * busiest first: what the server filter offers (spec 37.1).
   */
  serverChoices: ServerCount[];
  /** The filtered entries, newest first. */
  entries: RequestEntry[];
}

/** A request's hostname without a port, lowercase. */
function bareHost(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, "");
}

export function matchesFilter(entry: RequestEntry, filter: AnalyticsFilter): boolean {
  if (entry.at < filter.from || entry.at > filter.to) return false;
  if (filter.excludeHosts?.length && filter.excludeHosts.includes(bareHost(entry.host))) {
    return false;
  }
  if (filter.host && bareHost(entry.host) !== bareHost(filter.host)) return false;
  const statuses = filter.statuses ?? [];
  if (statuses.length > 0) {
    const kind = statusClassOf(entry.status);
    if (!kind || !statuses.includes(kind)) return false;
  }
  const search = filter.search?.trim().toLowerCase();
  if (search) {
    const target = `${entry.host}${entry.path}`.toLowerCase();
    if (!target.includes(search)) return false;
  }
  if (filter.country && entry.country !== filter.country) return false;
  return true;
}

/** Requests and errors per country, the busiest first; records without a country left out. */
function countByCountry(entries: readonly RequestEntry[]): CountryCount[] {
  const counts = new Map<string, CountryCount>();
  for (const entry of entries) {
    if (!entry.country) continue;
    let count = counts.get(entry.country);
    if (!count) {
      count = { country: entry.country, requests: 0, errors: 0 };
      counts.set(entry.country, count);
    }
    count.requests++;
    if (entry.status >= 400 && entry.status < 600) count.errors++;
  }
  return [...counts.values()].sort(
    (a, b) => b.requests - a.requests || a.country.localeCompare(b.country),
  );
}

/** Requests and errors per service, the busiest first (spec 32.33). */
function countByService(entries: readonly RequestEntry[]): ServiceCount[] {
  const counts = new Map<string | null, ServiceCount>();
  for (const entry of entries) {
    const id = entry.serviceId ?? null;
    let count = counts.get(id);
    if (!count) {
      count = { serviceId: id, requests: 0, errors: 0 };
      counts.set(id, count);
    }
    count.requests++;
    if (entry.status >= 400 && entry.status < 600) count.errors++;
  }
  return [...counts.values()].sort(
    (a, b) =>
      b.requests - a.requests ||
      (a.serviceId === null ? 1 : 0) - (b.serviceId === null ? 1 : 0) ||
      (a.serviceId ?? "").localeCompare(b.serviceId ?? ""),
  );
}

/** Requests and errors per server, the busiest first, the host first among equals (37.1). */
function countByServer(entries: readonly RequestEntry[]): ServerCount[] {
  const counts = new Map<string | null, ServerCount>();
  for (const entry of entries) {
    const id = entry.serverId ?? null;
    let count = counts.get(id);
    if (!count) {
      count = { serverId: id, requests: 0, errors: 0 };
      counts.set(id, count);
    }
    count.requests++;
    if (entry.status >= 400 && entry.status < 600) count.errors++;
  }
  return [...counts.values()].sort(
    (a, b) =>
      b.requests - a.requests ||
      (a.serverId === null ? 0 : 1) - (b.serverId === null ? 0 : 1) ||
      (a.serverId ?? "").localeCompare(b.serverId ?? ""),
  );
}

function onServer(entry: RequestEntry, server: string | undefined): boolean {
  if (!server) return true;
  return server === HOST_SERVER ? !entry.serverId : entry.serverId === server;
}

function inService(entry: RequestEntry, service: string | undefined): boolean {
  if (!service) return true;
  return service === NO_SERVICE ? !entry.serviceId : entry.serviceId === service;
}

/** Everything the page shows about the entries that match the filter. */
export function summarize(
  entries: readonly RequestEntry[],
  filter: AnalyticsFilter,
): AnalyticsSummary {
  const { country, service, server, ...others } = filter;
  const unfiltered = entries.filter((entry) => matchesFilter(entry, others));
  // Each filter offers what the others leave (the country list ignores the country picked).
  const ofCountryAny = country
    ? unfiltered.filter((entry) => entry.country === country)
    : unfiltered;
  const ofServer = unfiltered.filter((entry) => onServer(entry, server));
  const ofService = ofServer.filter((entry) => inService(entry, service));
  const ofCountry = country ? ofServer.filter((entry) => entry.country === country) : ofServer;
  const matching = country
    ? ofService.filter((entry) => entry.country === country)
    : [...ofService];
  matching.sort((a, b) => b.at - a.at || logOrder(b.id, a.id));
  let clientErrors = 0;
  let serverErrors = 0;
  const durations: number[] = [];
  const hostCounts = new Map<string, { requests: number; errors: number }>();
  const plan = planBuckets(filter.from, filter.to);
  const buckets: ChartBucket[] = Array.from({ length: plan.count }, (_, index) => ({
    start: plan.start + index * plan.bucketMs,
    requests: 0,
    errors: 0,
  }));
  for (const entry of matching) {
    const error = entry.status >= 400 && entry.status < 600;
    if (entry.status >= 400 && entry.status < 500) clientErrors++;
    if (entry.status >= 500 && entry.status < 600) serverErrors++;
    durations.push(entry.durationMs);
    if (entry.host) {
      const count = hostCounts.get(entry.host) ?? { requests: 0, errors: 0 };
      count.requests++;
      if (error) count.errors++;
      hostCounts.set(entry.host, count);
    }
    const index = Math.floor((entry.at - plan.start) / plan.bucketMs);
    const bucket = buckets[index];
    if (bucket) {
      bucket.requests++;
      if (error) bucket.errors++;
    }
  }
  durations.sort((a, b) => a - b);
  const requests = matching.length;
  const errors = clientErrors + serverErrors;
  const round = (value: number | null) => (value === null ? null : Math.round(value * 100) / 100);
  const hosts = [...hostCounts]
    .map(([host, count]) => ({ host, requests: count.requests, errors: count.errors }))
    .sort((a, b) => b.requests - a.requests || a.host.localeCompare(b.host))
    .slice(0, ANALYTICS_TOP_HOSTS);
  return {
    stats: {
      requests,
      errors,
      errorRate: requests === 0 ? 0 : errors / requests,
      clientErrors,
      serverErrors,
      medianMs: round(quantile(durations, 0.5)),
      p95Ms: round(quantile(durations, 0.95)),
    },
    chart: { bucketMs: plan.bucketMs, label: plan.label, buckets },
    hosts,
    countries: countByCountry(matching).slice(0, ANALYTICS_TOP_COUNTRIES),
    countryChoices: countByCountry(ofService),
    serviceChoices: countByService(ofCountry),
    serverChoices: countByServer(ofCountryAny.filter((entry) => inService(entry, service))),
    entries: matching,
  };
}

/**
 * A visit (spec 37.4): one visitor's requests close together, which a project's Logs show as one
 * row. A visitor is an address and a browser (its user agent); a gap longer than this starts a
 * new visit.
 */
export const VISIT_GAP_MS = 30 * 60_000;
/** The requests an opened visit lists, newest first. */
export const VISIT_REQUESTS_SHOWN = 50;

export interface RequestVisit {
  /** Its first request's id: a request belongs to one visit only. */
  id: string;
  client: string;
  /** The browser's user agent as the router logged it; empty when it sent none. */
  userAgent: string;
  /** Its newest request's country, or the newest one known. */
  country: string | null | undefined;
  /** When its first and newest requests came. */
  first: number;
  last: number;
  requests: number;
  clientErrors: number;
  serverErrors: number;
  /** Its newest requests, newest first: at most VISIT_REQUESTS_SHOWN. */
  entries: RequestEntry[];
}

/** The user agent the router logged for a request; empty when it sent none. */
export function userAgentOf(entry: Pick<RequestEntry, "fields">): string {
  const value = entry.fields["request_User-Agent"];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Requests grouped into visits (spec 37.4), the newest visit first (by its newest request), or
 * the oldest first (by its first request) with `oldestFirst`. Each request belongs to one visit:
 * the same address and user agent, no more than `gapMs` after that visitor's previous request.
 */
export function groupVisits(
  entries: readonly RequestEntry[],
  options: { gapMs?: number; shown?: number; oldestFirst?: boolean } = {},
): RequestVisit[] {
  const gapMs = options.gapMs ?? VISIT_GAP_MS;
  const shown = Math.max(1, options.shown ?? VISIT_REQUESTS_SHOWN);
  const oldest = [...entries].sort((a, b) => a.at - b.at || logOrder(a.id, b.id));
  interface Open {
    visit: RequestVisit;
    all: RequestEntry[];
  }
  const open = new Map<string, Open>();
  const visits: Open[] = [];
  for (const entry of oldest) {
    const userAgent = userAgentOf(entry);
    const key = `${entry.client}\u0000${userAgent}`;
    let current = open.get(key);
    if (!current || entry.at - current.visit.last > gapMs) {
      current = {
        visit: {
          id: entry.id,
          client: entry.client,
          userAgent,
          country: entry.country,
          first: entry.at,
          last: entry.at,
          requests: 0,
          clientErrors: 0,
          serverErrors: 0,
          entries: [],
        },
        all: [],
      };
      open.set(key, current);
      visits.push(current);
    }
    const { visit } = current;
    visit.last = entry.at;
    visit.requests++;
    if (entry.status >= 400 && entry.status < 500) visit.clientErrors++;
    if (entry.status >= 500) visit.serverErrors++;
    if (entry.country !== undefined && entry.country !== null) visit.country = entry.country;
    current.all.push(entry);
  }
  for (const { visit, all } of visits) visit.entries = all.slice(-shown).reverse();
  const order = options.oldestFirst
    ? (a: RequestVisit, b: RequestVisit) => a.first - b.first
    : (a: RequestVisit, b: RequestVisit) => b.last - a.last;
  return visits.map((item) => item.visit).sort((a, b) => order(a, b) || logOrder(a.id, b.id));
}

/**
 * A browser and its system in words, from a user agent: "Chrome on macOS", "Safari on iPhone",
 * "Googlebot", "curl". Empty when it can't be told.
 */
export function deviceText(userAgent: string): string {
  const ua = userAgent.trim();
  if (!ua) return "";
  const bot = /\b([A-Za-z][\w-]*(?:bot|crawler|spider))\b/i.exec(ua);
  if (bot?.[1]) return bot[1];
  if (!/^Mozilla\//.test(ua) && !/^Opera\//.test(ua)) {
    // A tool: "curl/8.5.0", "python-requests/2.31", "Go-http-client/1.1".
    const tool = /^([A-Za-z][\w.-]*)/.exec(ua);
    return tool?.[1] ?? "";
  }
  const system = /iPhone|iPod/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /CrOS/.test(ua)
          ? "ChromeOS"
          : /Windows/.test(ua)
            ? "Windows"
            : /Mac OS X|Macintosh/.test(ua)
              ? "macOS"
              : /Linux/.test(ua)
                ? "Linux"
                : "";
  const browser = /Edg(?:e|A|iOS)?\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /SamsungBrowser\//.test(ua)
        ? "Samsung Internet"
        : /Firefox\/|FxiOS\//.test(ua)
          ? "Firefox"
          : /Chrome\/|CriOS\/|Chromium\//.test(ua)
            ? "Chrome"
            : /Safari\//.test(ua) && /Version\//.test(ua)
              ? "Safari"
              : "";
  if (browser && system) return `${browser} on ${system}`;
  return browser || (system ? `A browser on ${system}` : "");
}

/** "1–25 of 100". */
export function pageRangeText(page: number, pageSize: number, total: number): string {
  if (total === 0) return "0 of 0";
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(total, page * pageSize);
  return `${first}–${last} of ${total}`;
}

/** A response time in words: "840 µs", "12 ms", "1.4 s". */
export function durationText(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1) return `${Math.round(ms * 1000)} µs`;
  if (ms < 1000) return `${ms < 10 ? Math.round(ms * 10) / 10 : Math.round(ms)} ms`;
  return `${Math.round(ms / 100) / 10} s`;
}

/** The window a range covers, ending now (custom ranges give their own). */
export function rangeWindow(
  range: AnalyticsRange,
  now: number,
  custom?: { from: number; to: number },
): { from: number; to: number } {
  if (range === "custom" && custom && custom.to > custom.from) return custom;
  const span = range === "custom" ? DAY : ANALYTICS_RANGE_MS[range];
  return { from: now - span, to: now };
}
