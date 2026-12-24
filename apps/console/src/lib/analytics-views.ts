import { ANALYTICS_RANGE_LABELS } from "@nearzero/shared/browser";
import type { AnalyticsPageView } from "./data/index.ts";

/**
 * What Analytics and a project's Logs work out in the console: the "By project" card (the service
 * filter's counts by project), the busiest point of the chart, what the toolbar's time button
 * says, a request's time in the lists and the server errors per point of the chart.
 */

/** One call of GET /analytics with these filters; null when the person may not see it. */
export type AnalyticsFetch = (query: URLSearchParams) => Promise<AnalyticsPageView | null>;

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

/**
 * A request's time in the lists: "18:35" on the day it is now, else "Dec 13, 18:35". No seconds
 * (spec 51.1): the whole time is on hover and in the request's details.
 */
export function logTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const time = date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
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
    table: {
      ...base.table,
      entries: [],
      visits: [],
      page: 1,
      pages: 1,
      total: 0,
      rangeText: "0 of 0",
    },
  };
}

/**
 * Server errors (5xx) per point of `chart`, from the request log asked for 5xx answers alone
 * with the same filters. Zero everywhere when the status filter leaves 5xx out.
 */
export async function serverErrorSeries(
  fetch: AnalyticsFetch,
  query: URLSearchParams,
  chart: AnalyticsPageView["chart"],
): Promise<number[]> {
  const statuses = (query.get("status") ?? "").split(",").filter(Boolean);
  if (statuses.length > 0 && !statuses.includes("5xx")) return chart.buckets.map(() => 0);
  const answer = await fetch(
    withParams(query, { status: "5xx", page: null, sort: null, group: null }),
  );
  const counts = new Map(
    (answer?.chart.buckets ?? []).map((bucket) => [bucket.start, bucket.requests]),
  );
  return chart.buckets.map((bucket) => counts.get(bucket.start) ?? 0);
}
