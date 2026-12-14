import {
  ANALYTICS_PAGE_SIZE,
  ANALYTICS_RANGE_LABELS,
  ANALYTICS_TOP_COUNTRIES,
  ANALYTICS_TOP_HOSTS,
  type CountryCount,
  pageRangeText,
} from "@nearzero/shared/browser";
import type { AnalyticsEntryView, AnalyticsPageView } from "./data/index.ts";

/**
 * Analytics narrowed to a project, worked out in the console (the request log answers for every
 * service or for one): the services of a project the service filter offers, each asked for on its
 * own and the answers summed. Counts, the chart, hosts and countries add up exactly; one page of
 * the table is merged from the services' own pages, newest first (oldest with `time-asc`), asking
 * for more of a service's pages only as the merge reaches their end. Medians and percentiles
 * don't add up, so they show only when one service had all the requests. Also the "By project"
 * card (the service filter's counts by project), the busiest point of the chart and what the
 * toolbar's time button says.
 */

/** One call of GET /analytics with these filters; null when the person may not see it. */
export type AnalyticsFetch = (query: URLSearchParams) => Promise<AnalyticsPageView | null>;

/**
 * The services the service filter offers that belong to `projectId` (and `environmentId` when
 * given), busiest first.
 */
export function projectServiceIds(
  page: Pick<AnalyticsPageView, "serviceChoices">,
  projectId: string,
  environmentId?: string,
): string[] {
  return page.serviceChoices.flatMap((choice) =>
    choice.service &&
    choice.service.projectId === projectId &&
    (environmentId === undefined || choice.service.environmentId === environmentId)
      ? [choice.value]
      : [],
  );
}

export interface ProjectTotal {
  /** The project's id; null for requests that reached no service or a service of elsewhere. */
  projectId: string | null;
  /** The row of requests that reached no service. */
  noService: boolean;
  name: string;
  requests: number;
  errors: number;
}

/**
 * Requests and their 4xx and 5xx answers per project, busiest first (the "By project" card):
 * the service filter's counts summed by each service's project. Requests that reached no service
 * are one row named `noService`; another workspace's services sum under their own project (two
 * projects of the same name stay apart); removed and hidden services are rows of their own.
 */
export function projectTotals(
  page: Pick<AnalyticsPageView, "serviceChoices">,
  noService: string,
): ProjectTotal[] {
  const totals = new Map<string, ProjectTotal>();
  for (const choice of page.serviceChoices) {
    const service = choice.service;
    const key = !service
      ? "none"
      : service.projectId
        ? `id:${service.projectId}`
        : service.projectKey
          ? `key:${service.projectKey}`
          : service.project
            ? `name:${service.project}`
            : `alone:${service.name}`;
    let total = totals.get(key);
    if (!total) {
      total = {
        projectId: service?.projectId ?? null,
        noService: !service,
        name: service ? (service.project ?? service.name) : noService,
        requests: 0,
        errors: 0,
      };
      totals.set(key, total);
    }
    total.requests += choice.requests;
    total.errors += choice.errors;
  }
  return [...totals.values()].sort(
    (a, b) =>
      b.requests - a.requests ||
      (a.projectId === null ? 1 : 0) - (b.projectId === null ? 1 : 0) ||
      a.name.localeCompare(b.name),
  );
}

/** The chart's busiest point: its start (ms) and count; null when there were no requests. */
export function busiestBucket(
  buckets: readonly { start: number; requests: number }[],
): { start: number; requests: number } | null {
  let best: { start: number; requests: number } | null = null;
  for (const bucket of buckets) {
    if (bucket.requests > 0 && (!best || bucket.requests > best.requests)) best = bucket;
  }
  return best;
}

const DAY_MS = 24 * 3_600_000;

/**
 * When the chart's busiest point was, in this runtime's time zone (the browser redraws it in its
 * own): "Busiest at 17:00" when the chart spans a day or less, "Busiest at Dec 12, 15:00" for a
 * longer one, "Busiest on Dec 12" with a point per day or more.
 */
export function busiestText(start: number, bucketMs: number, spanMs: number): string {
  const date = new Date(start);
  const day = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  if (bucketMs >= DAY_MS) return `Busiest on ${day}`;
  const time = date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return spanMs <= DAY_MS + bucketMs ? `Busiest at ${time}` : `Busiest at ${day}, ${time}`;
}

/** A request's time in a project's Logs: "18:35:03" on the day it is now, else "Dec 13, 18:35:03". */
export function logTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const time = date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  if (date.toDateString() === now.toDateString()) return time;
  return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/**
 * What the Analytics time button says (spec 35.3): "Last 24 hours", "Last 3 days", "Last 7 days"
 * or "Last 30 days"; for a custom range its first and last days in this runtime's time zone (the
 * browser redraws them in its own): "13 Dec – 14 Dec", "13 Dec" for one day, with the years when
 * either day isn't in this year ("28 Dec 2025 – 3 Jan 2026"). "Custom range" when a day can't be
 * read.
 */
export function rangeButtonText(
  range: string,
  from?: string,
  to?: string,
  now: Date = new Date(),
): string {
  if (range !== "custom") {
    const labels: Readonly<Record<string, string>> = ANALYTICS_RANGE_LABELS;
    return `Last ${labels[range] ?? ANALYTICS_RANGE_LABELS["24h"]}`;
  }
  const first = new Date(from ?? "");
  const last = new Date(to ?? "");
  if (Number.isNaN(first.getTime()) || Number.isNaN(last.getTime())) return "Custom range";
  const years =
    first.getFullYear() !== now.getFullYear() || last.getFullYear() !== now.getFullYear();
  const day = (date: Date) =>
    `${date.getDate()} ${MONTHS[date.getMonth()]}${years ? ` ${date.getFullYear()}` : ""}`;
  return day(first) === day(last) ? day(first) : `${day(first)} – ${day(last)}`;
}

/** A share in percent, as short as it reads: "0%", "0.13%", "2.4%", "100%". */
export function percentText(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return "0%";
  const value = (part / whole) * 100;
  const digits = value < 1 ? 2 : value < 10 ? 1 : 0;
  return `${Number(value.toFixed(digits))}%`;
}

function withParams(query: URLSearchParams, changes: Record<string, string | null>) {
  const next = new URLSearchParams(query);
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) next.delete(key);
    else next.set(key, value);
  }
  return next;
}

/** "Newest first" as the request log sorts: later time, then the larger id. */
function newerFirst(a: AnalyticsEntryView, b: AnalyticsEntryView): number {
  return Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** The same answer with nothing in it (a project with no requests in the range). */
export function emptyAnalytics(base: AnalyticsPageView): AnalyticsPageView {
  return {
    ...base,
    stats: {
      requests: 0,
      errors: 0,
      errorRate: 0,
      clientErrors: 0,
      serverErrors: 0,
      medianMs: null,
      p95Ms: null,
    },
    chart: {
      ...base.chart,
      buckets: base.chart.buckets.map((bucket) => ({ ...bucket, requests: 0, errors: 0 })),
    },
    hosts: [],
    countries: [],
    countryChoices: [],
    selectedService: null,
    serverChoices: [],
    table: { ...base.table, entries: [], page: 1, pages: 1, total: 0, rangeText: "0 of 0" },
  };
}

function sumCountries(lists: readonly CountryCount[][]): CountryCount[] {
  const counts = new Map<string, CountryCount>();
  for (const list of lists) {
    for (const item of list) {
      const count = counts.get(item.country) ?? { country: item.country, requests: 0, errors: 0 };
      count.requests += item.requests;
      count.errors += item.errors;
      counts.set(item.country, count);
    }
  }
  return [...counts.values()].sort(
    (a, b) => b.requests - a.requests || a.country.localeCompare(b.country),
  );
}

/** The server filter's counts of several answers, summed (spec 37.1), the busiest first. */
function sumServers(
  lists: readonly AnalyticsPageView["serverChoices"][],
): AnalyticsPageView["serverChoices"] {
  const counts = new Map<string, AnalyticsPageView["serverChoices"][number]>();
  for (const list of lists) {
    for (const item of list ?? []) {
      const count = counts.get(item.value) ?? { ...item, requests: 0, errors: 0 };
      count.requests += item.requests;
      count.errors += item.errors;
      counts.set(item.value, count);
    }
  }
  return [...counts.values()].sort(
    (a, b) =>
      b.requests - a.requests ||
      (a.value === "host" ? 0 : 1) - (b.value === "host" ? 0 : 1) ||
      a.server.name.localeCompare(b.server.name),
  );
}

/**
 * Sums the answers for several services (each asked with the same filters and page 1) into one.
 * `country` is the country filter in use: the top countries are then that one alone, as the
 * request log answers. The table is left as the first answer's; mergeTable fills it.
 */
export function sumAnalytics(
  parts: readonly AnalyticsPageView[],
  country: string,
): { page: AnalyticsPageView; percentiles: boolean } {
  const [first] = parts;
  if (!first) throw new Error("Nothing to sum.");
  let clientErrors = 0;
  let serverErrors = 0;
  let requests = 0;
  let errors = 0;
  for (const part of parts) {
    requests += part.stats.requests;
    errors += part.stats.errors;
    clientErrors += part.stats.clientErrors;
    serverErrors += part.stats.serverErrors;
  }
  // A median or a percentile of several services can't be told from theirs, unless only one
  // of them had requests.
  const busy = parts.filter((part) => part.stats.requests > 0);
  const only = busy.length === 1 ? busy[0] : undefined;
  const percentiles = busy.length <= 1;
  const counts = new Map(first.chart.buckets.map((bucket) => [bucket.start, { ...bucket }]));
  for (const bucket of counts.values()) {
    bucket.requests = 0;
    bucket.errors = 0;
  }
  for (const part of parts) {
    for (const bucket of part.chart.buckets) {
      const into = counts.get(bucket.start);
      if (!into) continue;
      into.requests += bucket.requests;
      into.errors += bucket.errors;
    }
  }
  const hosts = new Map<string, { host: string; requests: number; errors: number }>();
  for (const part of parts) {
    for (const item of part.hosts) {
      const host = hosts.get(item.host) ?? { host: item.host, requests: 0, errors: 0 };
      host.requests += item.requests;
      host.errors += item.errors;
      hosts.set(item.host, host);
    }
  }
  const countryChoices = sumCountries(parts.map((part) => part.countryChoices));
  const countries = (
    country ? countryChoices.filter((item) => item.country === country) : countryChoices
  ).slice(0, ANALYTICS_TOP_COUNTRIES);
  return {
    percentiles,
    page: {
      ...first,
      readAt: parts.map((part) => part.readAt).sort()[parts.length - 1] ?? first.readAt,
      stats: {
        requests,
        errors,
        errorRate: requests === 0 ? 0 : errors / requests,
        clientErrors,
        serverErrors,
        medianMs: only ? only.stats.medianMs : null,
        p95Ms: only ? only.stats.p95Ms : null,
      },
      chart: { ...first.chart, buckets: [...counts.values()] },
      hosts: [...hosts.values()]
        .sort((a, b) => b.requests - a.requests || a.host.localeCompare(b.host))
        .slice(0, ANALYTICS_TOP_HOSTS),
      countries,
      countryChoices,
      selectedService: null,
      serverChoices: sumServers(parts.map((part) => part.serverChoices)),
      source: {
        ...first.source,
        error: parts.find((part) => part.source.error)?.source.error ?? null,
      },
      note: parts.find((part) => part.note)?.note ?? "",
    },
  };
}

/**
 * One page of the table for several services: their own pages merged in time order. `parts`
 * are their first pages; `more(index, page)` asks for another page of service `index`.
 */
export async function mergeTable(
  parts: readonly AnalyticsPageView[],
  more: (index: number, page: number) => Promise<AnalyticsPageView | null>,
  wanted: number,
  sort: "time-desc" | "time-asc",
): Promise<AnalyticsPageView["table"]> {
  const total = parts.reduce((sum, part) => sum + part.table.total, 0);
  const pages = Math.max(1, Math.ceil(total / ANALYTICS_PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.floor(wanted) || 1), pages);
  const order =
    sort === "time-asc"
      ? (a: AnalyticsEntryView, b: AnalyticsEntryView) => newerFirst(b, a)
      : newerFirst;
  // Each service's log is read again while its later pages are fetched, so newer requests can
  // shift a page and repeat rows of the one before: rows already seen are skipped.
  const cursors = parts.map((part) => ({
    held: [...part.table.entries],
    seen: new Set(part.table.entries.map((entry) => entry.id)),
    next: part.table.page + 1,
    pages: part.table.pages,
  }));
  const skip = (page - 1) * ANALYTICS_PAGE_SIZE;
  const entries: AnalyticsEntryView[] = [];
  for (let taken = 0; taken < skip + ANALYTICS_PAGE_SIZE; taken++) {
    // Each service's next entry, asking for its next page when it ran out.
    for (const [index, cursor] of cursors.entries()) {
      while (cursor.held.length === 0 && cursor.next <= cursor.pages) {
        const answer = await more(index, cursor.next);
        cursor.next++;
        if (!answer) break;
        for (const entry of answer.table.entries) {
          if (cursor.seen.has(entry.id)) continue;
          cursor.seen.add(entry.id);
          cursor.held.push(entry);
        }
      }
    }
    let pick = -1;
    for (const [index, cursor] of cursors.entries()) {
      const head = cursor.held[0];
      if (!head) continue;
      const best = cursors[pick]?.held[0];
      if (!best || order(head, best) < 0) pick = index;
    }
    if (pick === -1) break;
    const entry = cursors[pick]?.held.shift();
    if (entry && taken >= skip) entries.push(entry);
  }
  return {
    entries,
    page,
    pages,
    pageSize: ANALYTICS_PAGE_SIZE,
    total,
    rangeText: pageRangeText(page, ANALYTICS_PAGE_SIZE, total),
    sort,
  };
}

export interface ScopedAnalytics {
  page: AnalyticsPageView;
  /** Whether the median and 95th percentile are the scope's own (see sumAnalytics). */
  percentiles: boolean;
}

/**
 * The page for a set of services: `base` is the answer with every service (it names the
 * services); `query` the filters without the service, the page or the sort's page.
 */
export async function scopedAnalytics(
  fetch: AnalyticsFetch,
  base: AnalyticsPageView,
  query: URLSearchParams,
  serviceIds: readonly string[],
): Promise<ScopedAnalytics> {
  const wanted = Number(query.get("page") ?? "1");
  const sort = query.get("sort") === "time-asc" ? "time-asc" : "time-desc";
  if (serviceIds.length === 0) return { page: emptyAnalytics(base), percentiles: true };
  if (serviceIds.length === 1) {
    const one = await fetch(withParams(query, { service: serviceIds[0] as string }));
    return { page: one ?? emptyAnalytics(base), percentiles: true };
  }
  const ask = (id: string, page: number) =>
    fetch(withParams(query, { service: id, page: page > 1 ? String(page) : null }));
  // Each answer stays with its service's id, so a service that couldn't be read doesn't shift
  // the later pages onto the wrong service.
  const answered = (
    await Promise.all(serviceIds.map(async (id) => ({ id, part: await ask(id, 1) })))
  ).filter((item): item is { id: string; part: AnalyticsPageView } => item.part !== null);
  const parts = answered.map((item) => item.part);
  if (parts.length === 0) return { page: emptyAnalytics(base), percentiles: true };
  const summed = sumAnalytics(parts, query.get("country") ?? "");
  const ids = answered.map((item) => item.id);
  const table = await mergeTable(
    parts,
    (index, page) => ask(ids[index] as string, page),
    wanted,
    sort,
  );
  return {
    page: { ...summed.page, serviceChoices: base.serviceChoices, table },
    percentiles: summed.percentiles,
  };
}

/**
 * Server errors (5xx) per point of `chart`, from the request log asked for 5xx answers alone
 * with the same filters: for every request (`serviceIds` null) or summed over the services.
 * Zero everywhere when the status filter leaves 5xx out.
 */
export async function serverErrorSeries(
  fetch: AnalyticsFetch,
  query: URLSearchParams,
  chart: AnalyticsPageView["chart"],
  serviceIds: readonly string[] | null,
): Promise<number[]> {
  const zeros = chart.buckets.map(() => 0);
  const statuses = (query.get("status") ?? "").split(",").filter(Boolean);
  if (statuses.length > 0 && !statuses.includes("5xx")) return zeros;
  const only = withParams(query, { status: "5xx", page: null, sort: null });
  const answers =
    serviceIds === null
      ? [await fetch(only)]
      : await Promise.all(serviceIds.map((id) => fetch(withParams(only, { service: id }))));
  const counts = new Map(chart.buckets.map((bucket) => [bucket.start, 0]));
  for (const answer of answers) {
    for (const bucket of answer?.chart.buckets ?? []) {
      const count = counts.get(bucket.start);
      if (count !== undefined) counts.set(bucket.start, count + bucket.requests);
    }
  }
  return chart.buckets.map((bucket) => counts.get(bucket.start) ?? 0);
}
