import {
  blankRule,
  DEFAULTS,
  type FirewallAddress,
  type FirewallCounts,
  type FirewallRange,
  type FirewallRule,
  type FirewallState,
  type RuleKind,
  type StateOptions,
} from "./firewall.ts";

/**
 * Sample Firewall data for a development build opened with ?sample, so the populated pages can
 * be looked at. firewall-page.ts imports it only behind import.meta.env.DEV, so production
 * builds leave it out. Documentation addresses (192.0.2.x, 198.51.100.x, 203.0.113.x) and
 * example.com / acme.dev names only.
 */

const SAMPLE_BLOCKED: FirewallAddress[] = [
  { value: "192.0.2.91", note: "Password guessing" },
  { value: "192.0.2.117", note: "Password guessing" },
  { value: "192.0.2.200", note: "Scraper" },
  { value: "198.51.100.140", note: "Scraper" },
  { value: "198.51.100.141", note: "Scraper" },
  { value: "198.51.100.188", note: "Spam signups" },
  { value: "203.0.113.0/27", note: "Hosting range sending scans" },
  { value: "203.0.113.66", note: "Scanner" },
  { value: "203.0.113.67", note: "Scanner" },
  { value: "203.0.113.90", note: "Card testing" },
  { value: "203.0.113.120", note: "Card testing" },
  { value: "203.0.113.151", note: "Floods /search" },
  { value: "203.0.113.199", note: "Floods /search" },
  { value: "2001:db8::7", note: "Scanner" },
];

const SAMPLE_ALLOWED: FirewallAddress[] = [
  { value: "198.51.100.0/24", note: "Office" },
  { value: "192.0.2.44", note: "VPN" },
  { value: "203.0.113.10", note: "Uptime checks" },
];

const SAMPLE_REACHED = [
  1564, 1773, 1877, 1929, 1981, 2034, 1929, 1773, 1564, 1356, 1095, 939, 730, 542, 396, 271, 219,
  240, 292, 490, 782, 1064, 1356, 1616,
];
const SAMPLE_STOPPED = [
  132, 99, 441, 574, 199, 166, 662, 706, 232, 177, 154, 143, 121, 110, 331, 353, 132, 121, 110, 143,
  993, 1151, 706, 287,
];

function sampleCounts(range: FirewallRange, servers: { id: string }[]): FirewallCounts {
  const factor = range === "1h" ? 1 / 24 : range === "7d" ? 7 : 1;
  const scale = (value: number) => Math.round(value * factor);
  const byCheck = [1028, 2914, 312, 812, 3177].map(scale) as FirewallCounts["byCheck"];
  const stopped = byCheck.reduce((sum, value) => sum + value, 0);
  const now = Date.now();
  const hour = 3_600_000;
  const chart: FirewallCounts["chart"] =
    range === "7d"
      ? {
          label: "Requests per day",
          xLabel: "day",
          xs: Array.from({ length: 7 }, (_, index) => now - (6 - index) * 24 * hour),
          reached: [26_100, 27_400, 25_900, 28_800, 27_200, 26_600, 27_857],
          stopped: [6_900, 7_400, 11_800, 8_100, 7_700, 7_600, 8_243],
        }
      : range === "1h"
        ? {
            label: "Requests per 5 minutes",
            xLabel: "time",
            xs: Array.from({ length: 12 }, (_, index) => now - (11 - index) * 300_000),
            reached: [121, 133, 128, 140, 135, 129, 138, 142, 131, 127, 136, 144],
            stopped: [18, 22, 15, 61, 48, 20, 17, 19, 23, 21, 16, 24],
          }
        : {
            label: "Requests per hour",
            xLabel: "hour",
            xs: Array.from(
              { length: 24 },
              (_, index) => Math.floor(now / hour) * hour - (23 - index) * hour,
            ),
            reached: SAMPLE_REACHED,
            stopped: SAMPLE_STOPPED,
          };
  const perServer = [8243, 3940, 1206, null];
  return {
    range,
    total: scale(36_100),
    stopped,
    byCheck,
    chart,
    addresses: [
      {
        address: "198.51.100.73",
        country: "NL",
        requests: scale(2180),
        stoppedBy: "Rate limit",
        blocked: false,
      },
      {
        address: "203.0.113.200",
        country: "US",
        requests: scale(1412),
        stoppedBy: "Scanner paths",
        blocked: false,
      },
      {
        address: "192.0.2.91",
        country: "CN",
        requests: scale(904),
        stoppedBy: "Blocked address",
        blocked: true,
      },
      {
        address: "198.51.100.12",
        country: "RU",
        requests: scale(611),
        stoppedBy: "Scanner paths",
        blocked: false,
      },
      {
        address: "203.0.113.5",
        country: "DE",
        requests: scale(214),
        stoppedBy: "Allow-only",
        blocked: false,
      },
    ],
    paths: [
      { path: "/.env", requests: scale(314) },
      { path: "/wp-login.php", requests: scale(221) },
      { path: "/.git/config", requests: scale(140) },
      { path: "/xmlrpc.php", requests: scale(77) },
      { path: "/phpmyadmin/", requests: scale(60) },
    ],
    servers: Object.fromEntries(
      servers.map((server, index) => {
        const value = perServer[index % perServer.length] ?? null;
        return [server.id, value === null ? null : scale(value)];
      }),
    ),
  };
}

export function sampleState(serverId: string, options: StateOptions): FirewallState {
  const rule = (kind: RuleKind, changes: Partial<FirewallRule>): FirewallRule => ({
    ...blankRule(kind, kind),
    on: true,
    ...changes,
  });
  const published: FirewallRule[] = [
    rule("blocked-addresses", { last24h: 1028 }),
    rule("blocked-countries", { on: false }),
    rule("ip-address", { last24h: 2914 }),
    rule("allow-only", {
      name: "Allow only the office",
      domains: ["console.acme.dev"],
      addresses: [{ value: "198.51.100.0/24", note: "Office" }],
      last24h: 312,
      tested: { requests: 312, addresses: 41, fromList: 0 },
    }),
    rule("scanner-paths", { last24h: 812 }),
    rule("rate-limit", { last24h: 3177 }),
  ];
  const draft = structuredClone(published);
  const allow = draft[3] as FirewallRule;
  allow.name = "Allow only office and VPN";
  allow.addresses.push({ value: "192.0.2.44", note: "VPN" });
  draft.push(rule("at-once", { id: "new-1" }));
  return {
    serverId,
    published,
    draft,
    blocked: structuredClone(SAMPLE_BLOCKED),
    allowed: structuredClone(SAMPLE_ALLOWED),
    source: { kind: "connection", header: "X-Forwarded-For", ranges: [] },
    strict: { perSecond: 5, atOnce: 10, minutes: 60 },
    defaults: { ...DEFAULTS },
    counts: sampleCounts(options.range ?? "24h", options.servers ?? [{ id: serverId }]),
    sample: true,
    view: null,
  };
}

/** The sample's domains for a server with none of its own, by its place on the switcher. */
export function sampleDomains(index: number): string[] {
  return [
    ["console.acme.dev", "docs.acme.dev", "status.acme.dev"],
    ["shop.example.com", "api.shop.example.com"],
    ["acme.dev"],
    [],
  ][index % 4] as string[];
}
