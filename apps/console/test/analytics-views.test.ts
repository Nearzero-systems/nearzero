import { describe, expect, test } from "bun:test";
import {
  busiestBucket,
  busiestText,
  emptyAnalytics,
  logTime,
  percentText,
  projectTotals,
  serverErrorSeries,
} from "../src/lib/analytics-views.ts";
import type { AnalyticsPageView } from "../src/lib/data/index.ts";
import { PROJECT_SECTIONS, projectLogsViews, projectPath } from "../src/lib/routes.ts";

/** Analytics narrowed to a project in the console, the By project card, and project Logs. */

const HOUR = 3_600_000;

function service(id: string, project: string | null, environment = "e1") {
  return {
    id,
    name: id,
    project: project ? project.toUpperCase() : null,
    environment: project ? "production" : null,
    projectId: project,
    environmentId: project ? environment : null,
  };
}

function page(changes: Partial<AnalyticsPageView> = {}): AnalyticsPageView {
  return {
    readAt: "2026-12-14T00:00:00.000Z",
    recording: { enabled: true, message: "Recording requests", runnerOnline: true },
    settings: {
      enabled: true,
      cleanupCron: "0 3 * * *",
      cleanupText: "Every day at 03:00",
      timeZone: "UTC",
      nextCleanupAt: null,
      lastCleanupAt: null,
      lastCleanupError: null,
      appliedAt: null,
      applyError: null,
    },
    window: { range: "24h", from: "", to: "" },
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
      bucketMs: HOUR,
      label: "Requests per hour",
      buckets: [0, 1, 2].map((index) => ({ start: index * HOUR, requests: 0, errors: 0 })),
    },
    hosts: [],
    countries: [],
    countryChoices: [],
    serviceChoices: [],
    selectedService: null,
    serverChoices: [],
    selectedServer: null,
    countryTable: { available: false, builtAt: null, sources: [] },
    table: {
      entries: [],
      page: 1,
      pages: 1,
      pageSize: 25,
      total: 0,
      rangeText: "0 of 0",
      sort: "time-desc",
    },
    source: { sizeBytes: null, limited: false, error: null },
    note: "",
    can: { manage: false },
    ...changes,
  };
}

describe("a project's services, from the service filter's choices", () => {
  const all = page({
    serviceChoices: [
      { value: "a", service: service("a", "p1"), requests: 9, errors: 1 },
      { value: "b", service: service("b", "p2"), requests: 5, errors: 0 },
      { value: "c", service: service("c", "p1", "e2"), requests: 3, errors: 2 },
      { value: "none", service: null, requests: 2, errors: 2 },
      { value: "d", service: { ...service("d", null), project: "Theirs" }, requests: 1, errors: 0 },
    ],
  });
  const crowded = page({
    serviceChoices: [
      { value: "none", service: null, requests: 100, errors: 0 },
      {
        value: "r",
        service: { ...service("r", null), name: "Removed service", project: null },
        requests: 500,
        errors: 0,
      },
      {
        value: "h",
        service: { ...service("h", null), name: "Another service", project: null },
        requests: 50,
        errors: 0,
      },
      {
        value: "w1",
        service: { ...service("w1", null), project: "web", projectKey: "x1" },
        requests: 7,
        errors: 0,
      },
      {
        value: "w2",
        service: { ...service("w2", null), project: "web", projectKey: "x2" },
        requests: 6,
        errors: 0,
      },
    ],
  });

  test("By project sums each project's services, busiest first, no service last", () => {
    expect(projectTotals(all, "No service")).toEqual([
      { projectId: "p1", noService: false, name: "P1", requests: 12, errors: 3 },
      { projectId: "p2", noService: false, name: "P2", requests: 5, errors: 0 },
      { projectId: null, noService: true, name: "No service", requests: 2, errors: 2 },
      { projectId: null, noService: false, name: "Theirs", requests: 1, errors: 0 },
    ]);
  });

  test("no service, removed and hidden services, and same-named projects stay apart", () => {
    expect(projectTotals(crowded, "No service")).toEqual([
      { projectId: null, noService: false, name: "Removed service", requests: 500, errors: 0 },
      { projectId: null, noService: true, name: "No service", requests: 100, errors: 0 },
      { projectId: null, noService: false, name: "Another service", requests: 50, errors: 0 },
      { projectId: null, noService: false, name: "web", requests: 7, errors: 0 },
      { projectId: null, noService: false, name: "web", requests: 6, errors: 0 },
    ]);
  });
});

describe("a log with nothing in it", () => {
  test("zeros on the same points", () => {
    const base = page({
      stats: { ...page().stats, requests: 10, serverErrors: 1 },
      chart: {
        ...page().chart,
        buckets: [0, 1, 2].map((index) => ({ start: index * HOUR, requests: 4, errors: 1 })),
      },
    });
    const empty = emptyAnalytics(base);
    expect(empty.stats.requests).toBe(0);
    expect(empty.chart.buckets.map((bucket) => bucket.requests)).toEqual([0, 0, 0]);
    expect(empty.table.total).toBe(0);
  });
});

describe("the server errors on the chart", () => {
  test("server errors per point: 5xx alone, zero when the status filter leaves it out", async () => {
    const asked: string[] = [];
    const fetch = async (query: URLSearchParams) => {
      asked.push(query.toString());
      return page({
        chart: {
          ...page().chart,
          buckets: [
            { start: 0, requests: 1, errors: 1 },
            { start: HOUR, requests: 3, errors: 3 },
            { start: 2 * HOUR, requests: 0, errors: 0 },
          ],
        },
      });
    };
    const chart = page().chart;
    expect(
      await serverErrorSeries(fetch, new URLSearchParams("page=4&group=visits"), chart),
    ).toEqual([1, 3, 0]);
    expect(asked).toEqual(["status=5xx"]);
    expect(await serverErrorSeries(fetch, new URLSearchParams("status=2xx"), chart)).toEqual([
      0, 0, 0,
    ]);
    expect(await serverErrorSeries(fetch, new URLSearchParams("status=4xx,5xx"), chart)).toEqual([
      1, 3, 0,
    ]);
  });
});

describe("small words", () => {
  test("percentages read short", () => {
    expect(percentText(0, 0)).toBe("0%");
    expect(percentText(0, 10)).toBe("0%");
    expect(percentText(226, 176_000)).toBe("0.13%");
    expect(percentText(24, 1000)).toBe("2.4%");
    expect(percentText(1, 1)).toBe("100%");
  });

  test("the busiest point", () => {
    expect(busiestBucket([{ start: 0, requests: 0 }])).toBeNull();
    expect(
      busiestBucket([
        { start: 1, requests: 3 },
        { start: 2, requests: 5 },
        { start: 3, requests: 5 },
      ]),
    ).toEqual({ start: 2, requests: 5 });
    const at = new Date(2026, 11, 12, 17, 0).getTime();
    expect(busiestText(at, HOUR, 25 * HOUR)).toBe("Busiest at 5:00 PM");
    expect(busiestText(at, 3 * HOUR, 72 * HOUR)).toBe("Busiest at Dec 12, 5:00 PM");
    expect(busiestText(at, 24 * HOUR, 30 * 24 * HOUR)).toBe("Busiest on Dec 12");
  });

  test("a request's time in the lists: the time today, with the day before, never the seconds", () => {
    const now = new Date(2026, 11, 13, 18, 40);
    expect(logTime(new Date(2026, 11, 13, 18, 35, 3).toISOString(), now)).toBe("18:35");
    expect(logTime(new Date(2026, 11, 12, 9, 5, 0).toISOString(), now)).toBe("Dec 12, 09:05");
  });
});

describe("a project's Logs section", () => {
  test("sits after Services, with its own address", () => {
    expect(PROJECT_SECTIONS.indexOf("logs")).toBe(PROJECT_SECTIONS.indexOf("services") + 1);
    expect(projectPath("acme", "p1", "e1", "logs")).toBe("/acme/dashboard/projects/p1/e1/logs");
  });

  test("requests only with Analytics; the services' output for everyone who sees them", () => {
    expect(projectLogsViews({ can: { analytics: true } })).toEqual({
      requests: true,
      output: true,
    });
    expect(projectLogsViews({ can: { analytics: false } })).toEqual({
      requests: false,
      output: true,
    });
  });
});
