import { describe, expect, test } from "bun:test";
import {
  ANALYTICS_MAX_BUCKETS,
  deletedExceptNote,
  deleteLogsWarning,
  deviceText,
  durationText,
  groupVisits,
  isAddressRequest,
  lastRefreshedText,
  loggingSwitchWarning,
  logOrder,
  NO_SERVICE,
  pageRangeText,
  parseAccessLine,
  planBuckets,
  quantile,
  type RequestEntry,
  rangeWindow,
  serviceIdOfRequest,
  summarize,
  unreadServersNote,
  VISIT_GAP_MS,
  VISIT_REQUESTS_SHOWN,
} from "../src/index.ts";

/** Analytics aggregation (spec 13.2): parsing, stats, chart buckets, busiest hosts. */

const HOUR = 3_600_000;
const T0 = Date.parse("2026-11-25T00:00:00Z");

function entry(
  at: number,
  status: number,
  durationMs: number,
  host = "app.example.com",
  path = "/",
  serviceId: string | null = null,
): RequestEntry {
  return {
    id: `1-${at}-${status}-${durationMs}`,
    at,
    method: "GET",
    host,
    path,
    status,
    durationMs,
    client: "203.0.113.9",
    serviceId,
    fields: {},
  };
}

describe("reading Traefik's JSON access log", () => {
  test("a request line", () => {
    const line = JSON.stringify({
      ClientHost: "203.0.113.9",
      DownstreamStatus: 404,
      Duration: 2_500_000,
      RequestHost: "App.Example.com",
      RequestMethod: "POST",
      RequestPath: "/api?x=1",
      StartUTC: "2026-11-25T10:00:00.123456789Z",
      RouterName: "nz-web-https@file",
    });
    const parsed = parseAccessLine(line, "7-0");
    expect(parsed).toMatchObject({
      id: "7-0",
      method: "POST",
      host: "app.example.com",
      path: "/api?x=1",
      status: 404,
      durationMs: 2.5,
      client: "203.0.113.9",
    });
    expect(parsed?.at).toBe(Date.parse("2026-11-25T10:00:00.123Z"));
    expect(parsed?.fields.RouterName).toBe("nz-web-https@file");
  });
  test("lines that aren't requests are skipped", () => {
    expect(parseAccessLine("", "x")).toBeNull();
    expect(parseAccessLine("not json", "x")).toBeNull();
    expect(parseAccessLine('{"level":"info","msg":"hello"}', "x")).toBeNull();
    expect(parseAccessLine("[1,2]", "x")).toBeNull();
  });
});

describe("median and 95th percentile", () => {
  test("interpolates between the nearest ranks", () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([7], 0.95)).toBe(7);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3], 0.5)).toBe(2);
    const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(quantile(hundred, 0.5)).toBe(50.5);
    expect(quantile(hundred, 0.95)).toBeCloseTo(95.05, 5);
  });
});

describe("chart buckets (at most 200, zero-filled)", () => {
  test("24 hours, 3 days and 7 days are per hour", () => {
    expect(planBuckets(T0, T0 + 24 * HOUR)).toMatchObject({
      bucketMs: HOUR,
      label: "Requests per hour",
      count: 24,
    });
    expect(planBuckets(T0, T0 + 72 * HOUR).count).toBe(72);
    expect(planBuckets(T0, T0 + 168 * HOUR)).toMatchObject({
      label: "Requests per hour",
      count: 168,
    });
  });
  test("30 days is per 4 hours", () => {
    expect(planBuckets(T0, T0 + 720 * HOUR)).toMatchObject({
      bucketMs: 4 * HOUR,
      label: "Requests per 4 hours",
      count: 180,
    });
  });
  test("a long custom range is per day or more, never more than 200 buckets", () => {
    const year = planBuckets(T0, T0 + 365 * 24 * HOUR);
    expect(year.count).toBeLessThanOrEqual(ANALYTICS_MAX_BUCKETS);
    expect(year.label).toBe("Requests per 2 days");
    expect(planBuckets(T0, T0 + 150 * 24 * HOUR).label).toBe("Requests per day");
  });
  test("an unaligned window starts on the hour", () => {
    const plan = planBuckets(T0 + 20 * 60_000, T0 + 24 * HOUR + 20 * 60_000);
    expect(plan.start).toBe(T0);
    expect(plan.count).toBe(25);
  });
});

describe("summarize (spec 13.2 stats, chart, hosts, table)", () => {
  const entries = [
    entry(T0 + 10 * 60_000, 200, 10),
    entry(T0 + 20 * 60_000, 200, 20),
    entry(T0 + 70 * 60_000, 404, 30, "api.example.com", "/missing"),
    entry(T0 + 80 * 60_000, 500, 40, "api.example.com", "/boom"),
    entry(T0 + 5 * HOUR, 301, 50, "www.example.com"),
    entry(T0 - HOUR, 200, 1), // before the window
  ];
  const window = { from: T0, to: T0 + 24 * HOUR };

  test("requests, errors with the 4xx/5xx split, median and p95", () => {
    const { stats } = summarize(entries, window);
    expect(stats).toEqual({
      requests: 5,
      errors: 2,
      errorRate: 0.4,
      clientErrors: 1,
      serverErrors: 1,
      medianMs: 30,
      p95Ms: 48,
    });
  });

  test("the chart is zero-filled, with requests and errors per bucket", () => {
    const { chart } = summarize(entries, window);
    expect(chart.buckets).toHaveLength(24);
    expect(chart.buckets[0]).toEqual({ start: T0, requests: 2, errors: 0 });
    expect(chart.buckets[1]).toEqual({ start: T0 + HOUR, requests: 2, errors: 2 });
    expect(chart.buckets[2]).toEqual({ start: T0 + 2 * HOUR, requests: 0, errors: 0 });
    expect(chart.buckets[5]?.requests).toBe(1);
    expect(chart.buckets.reduce((sum, bucket) => sum + bucket.requests, 0)).toBe(5);
  });

  test("busiest hosts, top 5, most requests first", () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      Array.from({ length: index + 1 }, (_, n) =>
        entry(T0 + n * 1000, 200, 1, `h${index}.example.com`),
      ),
    ).flat();
    const { hosts } = summarize(many, window);
    expect(hosts.map((host) => host.host)).toEqual([
      "h6.example.com",
      "h5.example.com",
      "h4.example.com",
      "h3.example.com",
      "h2.example.com",
    ]);
    expect(hosts[0]?.requests).toBe(7);
  });

  test("status chips and host-or-path search filter everything", () => {
    const errors = summarize(entries, { ...window, statuses: ["4xx", "5xx"] });
    expect(errors.stats.requests).toBe(2);
    const search = summarize(entries, { ...window, search: "API.example.com/m" });
    expect(search.entries.map((item) => item.path)).toEqual(["/missing"]);
    expect(summarize(entries, { ...window, statuses: ["3xx"] }).hosts).toEqual([
      { host: "www.example.com", requests: 1, errors: 0 },
    ]);
  });

  test("entries come newest first; an empty window has nulls, not zeros, for times", () => {
    const { entries: rows } = summarize(entries, window);
    expect(rows[0]?.status).toBe(301);
    const empty = summarize([], window);
    expect(empty.stats).toMatchObject({ requests: 0, errorRate: 0, medianMs: null, p95Ms: null });
    expect(empty.chart.buckets.every((bucket) => bucket.requests === 0)).toBe(true);
  });

  test("100 requests with a status mix (spec 13 acceptance, in miniature)", () => {
    const hundred = Array.from({ length: 100 }, (_, index) =>
      entry(T0 + index * 60_000, index % 10 === 0 ? 500 : index % 5 === 0 ? 404 : 200, index),
    );
    const { stats, hosts } = summarize(hundred, window);
    expect(stats.requests).toBe(100);
    expect(stats.serverErrors).toBe(10);
    expect(stats.clientErrors).toBe(10);
    expect(hosts[0]).toEqual({ host: "app.example.com", requests: 100, errors: 20 });
  });

  test("R3-27: each busiest host carries its 4xx and 5xx count; none shows as 0", () => {
    const ten = [
      ...Array.from({ length: 7 }, (_, n) => entry(T0 + n * 1000, 200, 1, "shop.example.com")),
      entry(T0 + 8000, 404, 1, "shop.example.com"),
      entry(T0 + 9000, 500, 1, "shop.example.com"),
      entry(T0 + 9500, 503, 1, "shop.example.com"),
      entry(T0 + 9600, 200, 1, "calm.example.com"),
    ];
    expect(summarize(ten, window).hosts).toEqual([
      { host: "shop.example.com", requests: 10, errors: 3 },
      { host: "calm.example.com", requests: 1, errors: 0 },
    ]);
  });

  test("R3-26: the console's own hostname is never counted, with or without a port", () => {
    const mixed = [
      ...Array.from({ length: 100 }, (_, n) => entry(T0 + n * 1000, 200, 1, "app.example.com")),
      ...Array.from({ length: 60 }, (_, n) =>
        entry(
          T0 + n * 1000 + 1,
          200,
          1,
          n % 2 ? "nearzero.example.com" : "Nearzero.example.com:443",
        ),
      ),
    ];
    const summary = summarize(mixed, { ...window, excludeHosts: ["nearzero.example.com"] });
    expect(summary.stats.requests).toBe(100);
    expect(summary.hosts.map((host) => host.host)).toEqual(["app.example.com"]);
    expect(summary.entries).toHaveLength(100);
  });

  test("a picked host is matched whole: never a longer name that holds it (spec 37.1)", () => {
    const mixed = [
      entry(T0 + 1000, 200, 1, "shop.example.com", "/checkout"),
      entry(T0 + 2000, 200, 1, "Shop.example.com:443", "/cart"),
      entry(T0 + 3000, 200, 1, "admin.shop.example.com", "/checkout"),
      entry(T0 + 4000, 200, 1, "old-shop.example.com", "/checkout"),
    ];
    const picked = summarize(mixed, { ...window, host: "shop.example.com" });
    expect(picked.stats.requests).toBe(2);
    expect(picked.entries.map((item) => item.path).sort()).toEqual(["/cart", "/checkout"]);
    // With a search too, both must match.
    const searched = summarize(mixed, {
      ...window,
      host: "shop.example.com",
      search: "shop.example.com/check",
    });
    expect(searched.entries.map((item) => item.host)).toEqual(["shop.example.com"]);
  });
});

describe("words", () => {
  test("page ranges and durations", () => {
    expect(pageRangeText(1, 25, 100)).toBe("1–25 of 100");
    expect(pageRangeText(4, 25, 90)).toBe("76–90 of 90");
    expect(pageRangeText(1, 25, 0)).toBe("0 of 0");
    expect(durationText(0.84)).toBe("840 µs");
    expect(durationText(4.26)).toBe("4.3 ms");
    expect(durationText(120)).toBe("120 ms");
    expect(durationText(1420)).toBe("1.4 s");
    expect(durationText(null)).toBe("—");
  });
  test("ranges end now", () => {
    expect(rangeWindow("24h", T0)).toEqual({ from: T0 - 24 * HOUR, to: T0 });
    expect(rangeWindow("custom", T0, { from: 1, to: 2 })).toEqual({ from: 1, to: 2 });
  });
});

describe("the confirm dialogs say what happens next (G3-16, spec 13.1)", () => {
  test("delete all: logging stays on and new requests show again, or stays off", () => {
    expect(deleteLogsWarning(true)).toBe(
      "Every request recorded so far is deleted and can't be brought back. Request logging stays on, so new requests show up again right away.",
    );
    expect(deleteLogsWarning(false)).toBe(
      "Every request recorded so far is deleted and can't be brought back. Request logging stays off.",
    );
    expect(deleteLogsWarning(false)).not.toContain("new requests");
  });

  test("turning logging off keeps what was recorded until the next cleanup", () => {
    expect(loggingSwitchWarning(true)).toBe(
      "The router restarts to apply this, so sites can be unreachable for a few seconds. Requests already recorded stay until the next cleanup.",
    );
    expect(loggingSwitchWarning(false)).toBe(
      "The router restarts to apply this, so sites can be unreachable for a few seconds.",
    );
  });
});

describe("which service each request went to (spec 32.33)", () => {
  const WEB = "0f1d5845-68aa-4c2e-9b1a-2f3c4d5e6f70";
  const API = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

  test("read from the router's names for a service's routes", () => {
    expect(serviceIdOfRequest({ ServiceName: `nz-s-${WEB}-1a2b3c4d@file` })).toBe(WEB);
    // A redirect to HTTPS has the router only.
    expect(serviceIdOfRequest({ RouterName: `nz-s-${WEB}-1a2b3c4d-http@file` })).toBe(WEB);
    expect(
      serviceIdOfRequest({ RouterName: `nz-s-${API.toUpperCase()}-1a2b3c4d-held-https@file` }),
    ).toBe(API);
    // No route of a service matched: the router answered itself.
    expect(serviceIdOfRequest({})).toBeNull();
    expect(serviceIdOfRequest({ RouterName: "nz-web-https@file" })).toBeNull();
    expect(serviceIdOfRequest({ RouterName: "nz-console-https@file" })).toBeNull();
    expect(serviceIdOfRequest({ ServiceName: `nz-s-${WEB}-zz@file` })).toBeNull();
    const parsed = parseAccessLine(
      JSON.stringify({
        DownstreamStatus: 200,
        RequestMethod: "GET",
        RequestHost: "web.example.com",
        StartUTC: "2026-11-25T10:00:00Z",
        RouterName: `nz-s-${WEB}-1a2b3c4d-https@file`,
        ServiceName: `nz-s-${WEB}-1a2b3c4d@file`,
      }),
      "1-0",
    );
    expect(parsed?.serviceId).toBe(WEB);
  });

  test("the service filter, and what it offers with the other filters applied", () => {
    const entries = [
      entry(T0 + 1, 200, 1, "web.example.com", "/", WEB),
      entry(T0 + 2, 500, 1, "web.example.com", "/", WEB),
      entry(T0 + 3, 200, 1, "api.example.com", "/", API),
      entry(T0 + 4, 404, 1, "198.51.100.23", "/", null),
      entry(T0 + 5, 404, 1, "198.51.100.23", "/wp-login.php", null),
      entry(T0 + 6, 404, 1, "198.51.100.23", "/.env", null),
    ];
    const window = { from: T0, to: T0 + HOUR };
    const all = summarize(entries, window);
    expect(all.serviceChoices).toEqual([
      { serviceId: null, requests: 3, errors: 3 },
      { serviceId: WEB, requests: 2, errors: 1 },
      { serviceId: API, requests: 1, errors: 0 },
    ]);
    const web = summarize(entries, { ...window, service: WEB });
    expect(web.stats.requests).toBe(2);
    expect(web.entries.every((item) => item.serviceId === WEB)).toBe(true);
    // The filter still offers every service.
    expect(web.serviceChoices.length).toBe(3);
    const none = summarize(entries, { ...window, service: NO_SERVICE });
    expect(none.stats).toMatchObject({ requests: 3, clientErrors: 3 });
    expect(none.hosts).toEqual([{ host: "198.51.100.23", requests: 3, errors: 3 }]);
    // Other filters narrow the choices: 5xx only leaves the web service.
    const failed = summarize(entries, { ...window, statuses: ["5xx"] });
    expect(failed.serviceChoices).toEqual([{ serviceId: WEB, requests: 1, errors: 1 }]);
  });

  test("a request to the server's address that no route matched isn't one of yours (spec 35.1)", () => {
    const to = (host: string, RouterName?: string) =>
      isAddressRequest({ host, fields: RouterName ? { RouterName } : {} });
    for (const host of ["203.0.113.7", "203.0.113.7:443", "2001:db8::1", "[2001:db8::1]"]) {
      expect(to(host)).toBe(true);
      expect(to(host, "nz-s-1-https@file")).toBe(false);
    }
    for (const host of [
      "shop.example.com",
      "1.2.3.4.example.com",
      "cafe",
      "unknown.test:8080",
      "",
    ]) {
      expect(to(host)).toBe(false);
    }
  });

  test("Last refreshed: the time, then how long ago", () => {
    const at = new Date(2026, 11, 11, 13, 42, 7);
    expect(lastRefreshedText(at, new Date(2026, 11, 11, 13, 42, 50))).toBe(
      "Last refreshed 1:42 PM",
    );
    expect(lastRefreshedText(at, new Date(2026, 11, 11, 13, 45, 8))).toBe(
      "Last refreshed 1:42 PM · 3 min ago",
    );
    expect(lastRefreshedText(at, new Date(2026, 11, 11, 15, 50, 0))).toBe(
      "Last refreshed 1:42 PM · 2 hours ago",
    );
  });
});

describe("which server answered each request (spec 37.1)", () => {
  const SERVER = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
  const onServer = (at: number, status: number, serverId: string | null) => ({
    ...entry(at, status, 10),
    serverId,
  });
  const entries = [
    onServer(T0 + 1_000, 200, null),
    onServer(T0 + 2_000, 500, null),
    onServer(T0 + 3_000, 200, SERVER),
    onServer(T0 + 4_000, 404, SERVER),
    onServer(T0 + 5_000, 200, SERVER),
  ];
  const window = { from: T0, to: T0 + HOUR };

  test('the server filter keeps one server\'s requests; the host is "host"', () => {
    expect(summarize(entries, { ...window, server: SERVER }).stats.requests).toBe(3);
    expect(summarize(entries, { ...window, server: "host" }).stats.requests).toBe(2);
    expect(summarize(entries, window).stats.requests).toBe(5);
  });

  test("the server filter offers every server whatever is picked, the busiest first", () => {
    const choices = summarize(entries, { ...window, server: "host" }).serverChoices;
    expect(choices).toEqual([
      { serverId: SERVER, requests: 3, errors: 1 },
      { serverId: null, requests: 2, errors: 1 },
    ]);
    // The other filters narrow it.
    expect(summarize(entries, { ...window, statuses: ["5xx"] }).serverChoices).toEqual([
      { serverId: null, requests: 1, errors: 1 },
    ]);
  });

  test("the note names the servers that couldn't be read, and Delete all the ones it missed", () => {
    expect(unreadServersNote([])).toBe("");
    expect(unreadServersNote(["web-2"])).toBe(
      "web-2 isn't connected, so its newest requests can't be read right now.",
    );
    expect(unreadServersNote(["web-2", "web-3", "db-1"])).toBe(
      "web-2, web-3 and db-1 aren't connected, so their newest requests can't be read right now.",
    );
    // A connected server whose read failed is never called "not connected".
    expect(unreadServersNote([], ["web-2"])).toBe(
      "web-2 couldn't be read just now, so its newest requests aren't shown. Try again in a moment.",
    );
    expect(unreadServersNote(["db-1"], ["web-2", "web-3"])).toBe(
      "db-1 isn't connected, so its newest requests can't be read right now. web-2 and web-3 couldn't be read just now, so their newest requests aren't shown. Try again in a moment.",
    );
    expect(deletedExceptNote([])).toBe("Deleted every recorded request");
    expect(deletedExceptNote(["web-2", "web-3"])).toBe(
      "Deleted every recorded request. web-2 and web-3 aren't connected, so their requests stay until you delete them again.",
    );
  });
});

describe("visits (spec 37.4)", () => {
  const CHROME =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const SAFARI_PHONE =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  let next = 0;
  function visitor(at: number, client: string, ua: string, status = 200, path = "/"): RequestEntry {
    next++;
    return {
      id: `v-${next}`,
      at,
      method: "GET",
      host: "shop.example.com",
      path,
      status,
      durationMs: 5,
      client,
      country: "IN",
      serviceId: null,
      fields: { "request_User-Agent": ua },
    };
  }

  test("one address and browser close together is one visit; its newest request leads", () => {
    const visits = groupVisits([
      visitor(T0, "203.0.113.9", CHROME, 307, "/"),
      visitor(T0 + 1_000, "203.0.113.9", CHROME, 200, "/_next/static/a.js"),
      visitor(T0 + 2_000, "203.0.113.9", CHROME, 404, "/missing"),
      visitor(T0 + 9 * 60_000, "203.0.113.9", CHROME, 502, "/api/cart"),
    ]);
    expect(visits).toHaveLength(1);
    const [visit] = visits;
    expect(visit?.requests).toBe(4);
    expect(visit?.clientErrors).toBe(1);
    expect(visit?.serverErrors).toBe(1);
    expect(visit?.first).toBe(T0);
    expect(visit?.last).toBe(T0 + 9 * 60_000);
    expect(visit?.entries.map((item) => item.path)).toEqual([
      "/api/cart",
      "/missing",
      "/_next/static/a.js",
      "/",
    ]);
    expect(visit?.id).toBe(visit?.entries.at(-1)?.id as string);
  });

  test("a gap longer than 30 minutes starts a new visit; exactly 30 minutes doesn't", () => {
    const visits = groupVisits([
      visitor(T0, "203.0.113.9", CHROME),
      visitor(T0 + VISIT_GAP_MS, "203.0.113.9", CHROME),
      visitor(T0 + 2 * VISIT_GAP_MS + 1, "203.0.113.9", CHROME),
    ]);
    expect(visits.map((visit) => visit.requests)).toEqual([1, 2]);
    expect(visits[0]?.first).toBe(T0 + 2 * VISIT_GAP_MS + 1);
  });

  test("another address, or another browser on the same address, is another visitor", () => {
    const visits = groupVisits([
      visitor(T0, "203.0.113.9", CHROME),
      visitor(T0 + 1_000, "198.51.100.4", CHROME),
      visitor(T0 + 2_000, "203.0.113.9", SAFARI_PHONE),
      visitor(T0 + 3_000, "203.0.113.9", CHROME),
    ]);
    expect(visits.map((visit) => [visit.client, visit.requests])).toEqual([
      ["203.0.113.9", 2],
      ["203.0.113.9", 1],
      ["198.51.100.4", 1],
    ]);
    expect(visits.map((visit) => deviceText(visit.userAgent))).toEqual([
      "Chrome on macOS",
      "Safari on iPhone",
      "Chrome on macOS",
    ]);
  });

  test("the newest visit first, or the oldest first; requests in any order", () => {
    const early = visitor(T0, "203.0.113.9", CHROME);
    const late = visitor(T0 + 60_000, "198.51.100.4", CHROME);
    const later = visitor(T0 + 120_000, "203.0.113.9", CHROME);
    const newest = groupVisits([later, late, early]);
    expect(newest.map((visit) => visit.client)).toEqual(["203.0.113.9", "198.51.100.4"]);
    const oldest = groupVisits([later, late, early], { oldestFirst: true });
    expect(oldest.map((visit) => visit.client)).toEqual(["203.0.113.9", "198.51.100.4"]);
    expect(oldest[0]?.first).toBe(T0);
    const flipped = groupVisits(
      [later, late, early].map((item) => ({ ...item })),
      {
        oldestFirst: true,
        gapMs: 30_000,
      },
    );
    expect(flipped.map((visit) => visit.first)).toEqual([T0, T0 + 60_000, T0 + 120_000]);
  });

  test("an opened visit lists its newest requests, at most 50, and counts them all", () => {
    const many = Array.from({ length: 80 }, (_, index) =>
      visitor(T0 + index * 1_000, "203.0.113.9", CHROME, 200, `/${index}`),
    );
    const [visit] = groupVisits(many);
    expect(VISIT_REQUESTS_SHOWN).toBe(50);
    expect(visit?.requests).toBe(80);
    expect(visit?.entries).toHaveLength(50);
    expect(visit?.entries[0]?.path).toBe("/79");
    expect(visit?.entries.at(-1)?.path).toBe("/30");
  });

  test("requests in the same millisecond keep their order in the log", () => {
    const at = T0;
    const make = (id: string, path: string): RequestEntry => ({
      ...visitor(at, "203.0.113.9", CHROME, 200, path),
      id,
    });
    // "1-980" comes before "1-1100" in the file, though not as text.
    const [visit] = groupVisits([make("1-1100", "/second"), make("1-980", "/first")]);
    expect(visit?.entries.map((item) => item.path)).toEqual(["/second", "/first"]);
    expect(logOrder("1-980", "1-1100")).toBeLessThan(0);
    expect(logOrder("srv-2-5", "srv-2-40")).toBeLessThan(0);
    expect(logOrder("2-5", "1-40")).toBeGreaterThan(0);
    // The requests table: newest first, so the later line first.
    const summary = summarize(
      [
        { ...entry(at, 200, 1), id: "1-980", path: "/first" },
        { ...entry(at, 200, 1), id: "1-1100", path: "/second" },
      ],
      { from: T0 - HOUR, to: T0 + HOUR, statuses: [] },
    );
    expect(summary.entries.map((item) => item.path)).toEqual(["/second", "/first"]);
  });

  test("the country is the newest one known", () => {
    const [visit] = groupVisits([
      { ...visitor(T0, "203.0.113.9", CHROME), country: "IN" },
      { ...visitor(T0 + 1_000, "203.0.113.9", CHROME), country: undefined },
    ]);
    expect(visit?.country).toBe("IN");
  });

  test("a browser and its system in words", () => {
    expect(deviceText(CHROME)).toBe("Chrome on macOS");
    expect(deviceText(SAFARI_PHONE)).toBe("Safari on iPhone");
    expect(
      deviceText(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      ),
    ).toBe("Edge on Windows");
    expect(
      deviceText("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"),
    ).toBe("Firefox on Linux");
    expect(
      deviceText(
        "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe("Samsung Internet on Android");
    expect(
      deviceText(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Chrome on iPhone");
    expect(
      deviceText("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"),
    ).toBe("Googlebot");
    expect(deviceText("curl/8.5.0")).toBe("curl");
    expect(deviceText("python-requests/2.31.0")).toBe("python-requests");
    expect(deviceText("")).toBe("");
  });
});
