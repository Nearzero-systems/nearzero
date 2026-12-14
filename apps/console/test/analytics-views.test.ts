import { describe, expect, test } from "bun:test";
import {
  busiestBucket,
  busiestText,
  emptyAnalytics,
  logTime,
  mergeTable,
  percentText,
  projectServiceIds,
  projectTotals,
  scopedAnalytics,
  serverErrorSeries,
  sumAnalytics,
} from "../src/lib/analytics-views.ts";
import type { AnalyticsEntryView, AnalyticsPageView } from "../src/lib/data/index.ts";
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

function entry(id: string, at: number, serviceId = "s1"): AnalyticsEntryView {
  return {
    id,
    at: new Date(at).toISOString(),
    method: "GET",
    host: "shop.example.com",
    path: "/",
    status: 200,
    durationMs: 10,
    client: "203.0.113.1",
    country: null,
    service: service(serviceId, "p1"),
    server: { id: "host", name: "Nearzero host" },
    fields: {},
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

  test("by project, and by project and environment", () => {
    expect(projectServiceIds(all, "p1")).toEqual(["a", "c"]);
    expect(projectServiceIds(all, "p1", "e2")).toEqual(["c"]);
    expect(projectServiceIds(all, "p3")).toEqual([]);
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

describe("summing the answers for several services", () => {
  const one = page({
    stats: {
      requests: 10,
      errors: 3,
      errorRate: 0.3,
      clientErrors: 2,
      serverErrors: 1,
      medianMs: 12,
      p95Ms: 90,
    },
    chart: {
      bucketMs: HOUR,
      label: "Requests per hour",
      buckets: [
        { start: 0, requests: 4, errors: 1 },
        { start: HOUR, requests: 6, errors: 2 },
        { start: 2 * HOUR, requests: 0, errors: 0 },
      ],
    },
    hosts: [{ host: "a.example.com", requests: 10, errors: 3 }],
    countryChoices: [
      { country: "DE", requests: 6, errors: 1 },
      { country: "US", requests: 4, errors: 2 },
    ],
  });
  const two = page({
    stats: {
      requests: 5,
      errors: 1,
      errorRate: 0.2,
      clientErrors: 0,
      serverErrors: 1,
      medianMs: 40,
      p95Ms: 200,
    },
    chart: {
      bucketMs: HOUR,
      label: "Requests per hour",
      buckets: [
        { start: 0, requests: 0, errors: 0 },
        { start: HOUR, requests: 1, errors: 0 },
        { start: 2 * HOUR, requests: 4, errors: 1 },
      ],
    },
    hosts: [{ host: "b.example.com", requests: 5, errors: 1 }],
    countryChoices: [{ country: "US", requests: 5, errors: 1 }],
  });

  test("counts, the chart, hosts and countries add up; percentiles only from one service", () => {
    const { page: sum, percentiles } = sumAnalytics([one, two], "");
    expect(percentiles).toBe(false);
    expect(sum.stats).toEqual({
      requests: 15,
      errors: 4,
      errorRate: 4 / 15,
      clientErrors: 2,
      serverErrors: 2,
      medianMs: null,
      p95Ms: null,
    });
    expect(sum.chart.buckets.map((bucket) => [bucket.requests, bucket.errors])).toEqual([
      [4, 1],
      [7, 2],
      [4, 1],
    ]);
    expect(sum.hosts.map((host) => host.host)).toEqual(["a.example.com", "b.example.com"]);
    expect(sum.countries).toEqual([
      { country: "US", requests: 9, errors: 3 },
      { country: "DE", requests: 6, errors: 1 },
    ]);
    // With a country picked, the top countries are that one alone.
    expect(sumAnalytics([one, two], "DE").page.countries).toEqual([
      { country: "DE", requests: 6, errors: 1 },
    ]);
  });

  test("a service with no requests leaves the other's percentiles whole", () => {
    const { page: sum, percentiles } = sumAnalytics([one, page()], "");
    expect(percentiles).toBe(true);
    expect([sum.stats.medianMs, sum.stats.p95Ms]).toEqual([12, 90]);
  });

  test("nothing in it: zeros on the same points", () => {
    const empty = emptyAnalytics(one);
    expect(empty.stats.requests).toBe(0);
    expect(empty.chart.buckets.map((bucket) => bucket.requests)).toEqual([0, 0, 0]);
    expect(empty.table.total).toBe(0);
  });
});

describe("several services on several servers (spec 37.1)", () => {
  test("the server filter's counts are summed, and a note from any answer is kept", () => {
    const host = { id: "host", name: "Nearzero host" };
    const web = { id: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", name: "web-2" };
    const one = page({
      serverChoices: [
        { value: "host", server: host, requests: 2, errors: 1 },
        { value: web.id, server: web, requests: 1, errors: 0 },
      ],
    });
    const two = page({
      serverChoices: [{ value: web.id, server: web, requests: 4, errors: 2 }],
      note: "web-3 isn't connected, so its newest requests can't be read right now.",
    });
    const { page: sum } = sumAnalytics([one, two], "");
    expect(sum.serverChoices).toEqual([
      { value: web.id, server: web, requests: 5, errors: 2 },
      { value: "host", server: host, requests: 2, errors: 1 },
    ]);
    expect(sum.note).toBe(two.note);
  });
});

describe("one page of the table merged from the services' own pages", () => {
  // Service A has requests at even minutes, B at odd ones: 30 each, newest first.
  const minute = 60_000;
  const of = (name: string, start: number) =>
    Array.from({ length: 30 }, (_, index) =>
      entry(`${name}${index}`, (start + (29 - index) * 2) * minute, name),
    );
  const a = of("a", 0);
  const b = of("b", 1);
  const answer = (entries: AnalyticsEntryView[], number: number) =>
    page({
      table: {
        entries: entries.slice((number - 1) * 25, number * 25),
        page: number,
        pages: 2,
        pageSize: 25,
        total: entries.length,
        rangeText: "",
        sort: "time-desc",
      },
    });

  test("newest first across both, asking for more pages only when needed", async () => {
    const asked: string[] = [];
    const more = async (index: number, number: number) => {
      asked.push(`${index}:${number}`);
      return answer(index === 0 ? a : b, number);
    };
    const first = await mergeTable([answer(a, 1), answer(b, 1)], more, 1, "time-desc");
    expect(first.total).toBe(60);
    expect(first.pages).toBe(3);
    expect(first.entries.map((item) => item.id).slice(0, 4)).toEqual(["b0", "a0", "b1", "a1"]);
    expect(first.entries).toHaveLength(25);
    expect(asked).toEqual([]);
    const third = await mergeTable([answer(a, 1), answer(b, 1)], more, 3, "time-desc");
    expect(third.entries.map((item) => item.id)).toEqual([
      "b25",
      "a25",
      "b26",
      "a26",
      "b27",
      "a27",
      "b28",
      "a28",
      "b29",
      "a29",
    ]);
    expect(third.rangeText).toBe("51–60 of 60");
    expect(asked.sort()).toEqual(["0:2", "1:2"]);
  });

  test("rows repeated by a page that shifted under newer requests show once", async () => {
    // Two new requests reached A between its first and second page: its page 2 now starts
    // with page 1's last two rows.
    const shifted = async (index: number, number: number) =>
      index === 0
        ? page({
            table: {
              entries: a.slice(23, 48),
              page: number,
              pages: 2,
              pageSize: 25,
              total: 30,
              rangeText: "",
              sort: "time-desc",
            },
          })
        : answer(b, number);
    const third = await mergeTable([answer(a, 1), answer(b, 1)], shifted, 3, "time-desc");
    const ids = third.entries.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("a29");
  });

  test("a page past the end shows the last one", async () => {
    const last = await mergeTable([answer(a, 1)], async () => answer(a, 2), 9, "time-desc");
    expect(last.page).toBe(2);
    expect(last.entries.map((item) => item.id)).toEqual(["a25", "a26", "a27", "a28", "a29"]);
  });
});

describe("asking the request log for a project", () => {
  test("no services: nothing; one: its own answer; several: summed", async () => {
    const asked: string[] = [];
    const fetch = async (query: URLSearchParams) => {
      asked.push(query.toString());
      return page({
        stats: { ...page().stats, requests: 2, serverErrors: 1 },
        chart: { ...page().chart, buckets: [{ start: 0, requests: 2, errors: 1 }] },
      });
    };
    const base = page();
    expect(
      (await scopedAnalytics(fetch, base, new URLSearchParams(), [])).page.stats.requests,
    ).toBe(0);
    expect(asked).toEqual([]);
    await scopedAnalytics(fetch, base, new URLSearchParams("range=3d&page=2"), ["s1"]);
    expect(asked).toEqual(["range=3d&page=2&service=s1"]);
    asked.length = 0;
    const sum = await scopedAnalytics(fetch, base, new URLSearchParams("range=3d"), ["s1", "s2"]);
    expect(asked).toEqual(["range=3d&service=s1", "range=3d&service=s2"]);
    expect(sum.page.stats.requests).toBe(4);
  });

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
    expect(await serverErrorSeries(fetch, new URLSearchParams("page=4"), chart, null)).toEqual([
      1, 3, 0,
    ]);
    expect(asked).toEqual(["status=5xx"]);
    expect(
      await serverErrorSeries(fetch, new URLSearchParams("status=2xx"), chart, ["s1"]),
    ).toEqual([0, 0, 0]);
    expect(
      await serverErrorSeries(fetch, new URLSearchParams("status=4xx,5xx"), chart, ["s1", "s2"]),
    ).toEqual([2, 6, 0]);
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
    expect(busiestText(at, HOUR, 25 * HOUR)).toBe("Busiest at 17:00");
    expect(busiestText(at, 3 * HOUR, 72 * HOUR)).toBe("Busiest at Dec 12, 17:00");
    expect(busiestText(at, 24 * HOUR, 30 * 24 * HOUR)).toBe("Busiest on Dec 12");
  });

  test("a request's time in Logs: the time today, with the day before", () => {
    const now = new Date(2026, 11, 13, 18, 40);
    expect(logTime(new Date(2026, 11, 13, 18, 35, 3).toISOString(), now)).toBe("18:35:03");
    expect(logTime(new Date(2026, 11, 12, 9, 5, 0).toISOString(), now)).toBe("Dec 12, 09:05:00");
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
