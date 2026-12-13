import { iconSvg } from "./icons.ts";

/**
 * The Firewall pages' data (Infrastructure → Firewall). There is no firewall in the control
 * plane yet, so `firewallState` answers what every server has today: the built-in "Requests to
 * the IP address" rule (always on since 1.4.0) and the other rules present but off and empty,
 * with no counts. Only a development build opened with ?sample gets sample numbers, so the
 * populated pages can be looked at; production never does.
 *
 * The rows the Rules and Addresses pages draw are HTML strings from this module, so the server's
 * first paint and the browser's redraws after an edit (client/firewall.ts) are the same markup.
 * Sample data uses documentation addresses (192.0.2.x, 198.51.100.x, 203.0.113.x) and
 * example.com / acme.dev names only.
 */

export type RuleKind =
  | "blocked-addresses"
  | "blocked-countries"
  | "ip-address"
  | "allow-only"
  | "scanner-paths"
  | "rate-limit"
  | "at-once";

export type RuleAnswer = 403 | 404;

export interface FirewallAddress {
  /** An IPv4 or IPv6 address, or a range in CIDR form. */
  value: string;
  note: string;
}

export interface FirewallRule {
  id: string;
  kind: RuleKind;
  name: string;
  /** The domains it covers; empty means every domain (an allow-only rule needs at least one). */
  domains: string[];
  on: boolean;
  /** Built in and always on: it has no switch and can't be edited. */
  builtIn: boolean;
  /** Allow-only: who gets through. */
  addresses: FirewallAddress[];
  /** Allow-only: what everyone else gets. */
  answer: RuleAnswer;
  /** Blocked countries: two-letter codes. */
  countries: string[];
  /** Scanner paths: path prefixes answered 404. */
  paths: string[];
  /** Rate limit: requests a second per address, and the burst it allows. */
  perSecond: number;
  burst: number;
  /** Requests at once per address. */
  atOnce: number;
  /** Requests it stopped in the last 24 hours; null without request logs. */
  last24h: number | null;
  /** What testing it on the last 24 hours found; null without request logs. */
  tested: { requests: number; addresses: number; fromList: number } | null;
}

export interface StoppedAddress {
  address: string;
  country: string;
  requests: number;
  stoppedBy: string;
  blocked: boolean;
}

export type FirewallRange = "1h" | "24h" | "7d";

export const FIREWALL_RANGES: readonly { value: FirewallRange; label: string }[] = [
  { value: "1h", label: "1 hour" },
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
];

export interface FirewallCounts {
  range: FirewallRange;
  total: number;
  stopped: number;
  /** Stopped by each check, in order: blocked, IP address, allow-only, scanner paths, rate limit. */
  byCheck: [number, number, number, number, number];
  chart: {
    label: string;
    xLabel: "hour" | "day" | "time";
    xs: number[];
    reached: number[];
    stopped: number[];
  };
  addresses: StoppedAddress[];
  paths: { path: string; requests: number }[];
  /** Stopped on each server, by server id; null where nothing reaches it. */
  servers: Record<string, number | null>;
}

export type AddressSource = "connection" | "cloudflare" | "proxy";

export interface FirewallState {
  serverId: string;
  /** The rules as the server runs them. */
  published: FirewallRule[];
  /** The rules with this page's unpublished changes (the same as `published` with none). */
  draft: FirewallRule[];
  blocked: FirewallAddress[];
  allowed: FirewallAddress[];
  source: { kind: AddressSource; header: string; ranges: string[] };
  strict: { perSecond: number; atOnce: number; minutes: number };
  defaults: { perSecond: number; burst: number; atOnce: number };
  counts: FirewallCounts | null;
  sample: boolean;
}

/** What the browser needs to edit the rules in place (embedded as JSON on the Rules page). */
export interface FirewallClientData {
  serverName: string;
  /** Sample mode: Save, Publish and Block change the page. Otherwise they are not available. */
  editable: boolean;
  viewerAddress: string;
  consoleHost: string;
  serverAddress: string | null;
  domains: string[];
  published: FirewallRule[];
  draft: FirewallRule[];
  blocked: FirewallAddress[];
  allowed: FirewallAddress[];
  defaults: FirewallState["defaults"];
  counted: boolean;
}

export const NOT_AVAILABLE = "Not available yet";
export const NO_COUNTS_NOTE = "Counts appear once request logs are on for this server.";
export const STRICT_DURATIONS = [
  { minutes: 15, label: "15 minutes" },
  { minutes: 60, label: "1 hour" },
  { minutes: 360, label: "6 hours" },
  { minutes: 1440, label: "24 hours" },
] as const;

export const KIND_LABELS: Record<RuleKind, string> = {
  "blocked-addresses": "Blocked addresses",
  "blocked-countries": "Blocked countries",
  "ip-address": "Requests to the IP address",
  "allow-only": "Allow only some addresses",
  "scanner-paths": "Scanner paths",
  "rate-limit": "Rate limit",
  "at-once": "Requests at once",
};

/** Kinds a person can add with New rule (one each of the others already exists). */
export const NEW_RULE_KINDS: readonly RuleKind[] = ["allow-only", "rate-limit", "at-once"];

export const DEFAULT_SCANNER_PATHS = [
  "/.env",
  "/.git/",
  "/wp-login.php",
  "/xmlrpc.php",
  "/phpmyadmin/",
  "/.aws/",
  "/server-status",
  "/config.php",
  "/.DS_Store",
];

const DEFAULTS = { perSecond: 20, burst: 50, atOnce: 30 };

export function blankRule(kind: RuleKind, id: string): FirewallRule {
  return {
    id,
    kind,
    name: KIND_LABELS[kind],
    domains: [],
    on: kind === "ip-address",
    builtIn: kind === "ip-address",
    addresses: [],
    answer: 403,
    countries: [],
    paths: kind === "scanner-paths" ? [...DEFAULT_SCANNER_PATHS] : [],
    perSecond: DEFAULTS.perSecond,
    burst: DEFAULTS.burst,
    atOnce: DEFAULTS.atOnce,
    last24h: null,
    tested: null,
  };
}

/** Every server's rules today: the built-in one on, the rest present and off. */
function currentRules(): FirewallRule[] {
  return (
    [
      "blocked-addresses",
      "blocked-countries",
      "ip-address",
      "allow-only",
      "scanner-paths",
      "rate-limit",
    ] as const
  ).map((kind) => blankRule(kind, kind));
}

export interface StateOptions {
  /** Development with ?sample: sample rules, addresses and counts. */
  sample: boolean;
  range?: FirewallRange;
  /** The servers on the switcher, for "Stopped on each server". */
  servers?: { id: string }[];
}

/** The firewall of one server as it is now (see the module comment). */
export function firewallState(serverId: string, options: StateOptions): FirewallState {
  // Production builds drop the sample entirely.
  if (import.meta.env.DEV && options.sample) return sampleState(serverId, options);
  const rules = currentRules();
  return {
    serverId,
    published: rules,
    draft: structuredClone(rules),
    blocked: [],
    allowed: [],
    source: { kind: "connection", header: "X-Forwarded-For", ranges: [] },
    strict: { perSecond: 5, atOnce: 10, minutes: 60 },
    defaults: { ...DEFAULTS },
    counts: null,
    sample: false,
  };
}

// ---------- Words

export function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

/** 36,100 → "36.1K"; under 10,000 in full. */
export function shortCount(value: number | null): string {
  if (value === null) return "—";
  if (value >= 1_000_000) return `${(Math.floor(value / 100_000) / 10).toFixed(1)}M`;
  if (value >= 10_000) return `${(Math.floor(value / 100) / 10).toFixed(1)}K`;
  return value.toLocaleString("en-US");
}

export function fullCount(value: number | null): string {
  return value === null ? "—" : value.toLocaleString("en-US");
}

/** "a, b and c". */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function firstFew(items: readonly string[], shown = 3): string {
  if (items.length <= shown + 1) return listText(items);
  return `${items.slice(0, shown).join(", ")} and ${items.length - shown} more`;
}

function addressCount(entries: readonly FirewallAddress[]): string {
  const ranges = entries.filter((entry) => entry.value.includes("/")).length;
  const single = entries.length - ranges;
  if (entries.length === 0) return "No addresses yet";
  if (single === 0) return plural(ranges, "address range", "address ranges");
  if (ranges === 0) return plural(single, "address", "addresses");
  return `${plural(ranges, "range", "ranges")} and ${plural(single, "address", "addresses")}`;
}

/** The line under a rule's name. */
export function ruleSummary(rule: FirewallRule, blocked: readonly FirewallAddress[]): string {
  switch (rule.kind) {
    case "blocked-addresses":
      return blocked.length === 0 ? "None yet" : plural(blocked.length, "address", "addresses");
    case "blocked-countries":
      return rule.countries.length === 0 ? "None chosen" : firstFew(rule.countries);
    case "ip-address":
      return "Built in";
    case "allow-only":
      return addressCount(rule.addresses);
    case "scanner-paths":
      return rule.paths.length === 0 ? "No paths yet" : firstFew(rule.paths);
    case "rate-limit":
      return `${rule.perSecond} a second per address, bursts of ${rule.burst}`;
    case "at-once":
      return `${rule.atOnce} at once per address`;
  }
}

export function appliesTo(rule: FirewallRule): string {
  if (rule.kind === "ip-address") return "The server's own address";
  if (rule.domains.length === 0)
    return rule.kind === "allow-only" ? "No domain chosen" : "Every domain";
  return firstFew(rule.domains, 2);
}

export function whatHappens(rule: FirewallRule): string {
  switch (rule.kind) {
    case "blocked-addresses":
    case "blocked-countries":
      return "Dropped by the server's packet filter";
    case "ip-address":
      return "403, and kept out of the request log";
    case "allow-only":
      return `${rule.answer} for every other address`;
    case "scanner-paths":
      return "404 before any app sees it";
    case "rate-limit":
    case "at-once":
      return "429 Too Many Requests";
  }
}

export interface FirewallCheck {
  step: number;
  name: string;
  sub: string;
  value: number | null;
  verb: string;
}

/** The six checks every request meets, in order (the Overview's strip). */
export function firewallChecks(state: FirewallState): FirewallCheck[] {
  const rule = (kind: RuleKind) => state.draft.filter((item) => item.kind === kind && item.on);
  const counts = state.counts?.byCheck;
  const allowDomains = [...new Set(rule("allow-only").flatMap((item) => item.domains))];
  const scanner = rule("scanner-paths")[0];
  const rate = rule("rate-limit")[0];
  const reached = state.counts ? state.counts.total - state.counts.stopped : null;
  return [
    {
      step: 1,
      name: "Blocked addresses",
      sub:
        state.blocked.length === 0
          ? "None, at the packet filter"
          : `${state.blocked.length}, at the packet filter`,
      value: counts?.[0] ?? null,
      verb: "dropped",
    },
    {
      step: 2,
      name: "IP address requests",
      sub: "Built in since 1.4.0",
      value: counts?.[1] ?? null,
      verb: "refused",
    },
    {
      step: 3,
      name: "Allow-only domains",
      sub: allowDomains.length === 0 ? "None chosen" : firstFew(allowDomains, 1),
      value: counts?.[2] ?? null,
      verb: "refused",
    },
    {
      step: 4,
      name: "Scanner paths",
      sub: scanner ? plural(scanner.paths.length, "path", "paths") : "Off",
      value: counts?.[3] ?? null,
      verb: "answered 404",
    },
    {
      step: 5,
      name: "Rate limit",
      sub: rate ? `${rate.perSecond} a second per address` : "Off",
      value: counts?.[4] ?? null,
      verb: "slowed (429)",
    },
    {
      step: 6,
      name: "Your apps",
      sub:
        state.counts && state.counts.total > 0 && reached !== null
          ? `${Math.round((reached / state.counts.total) * 100)}% of requests`
          : "What gets through",
      value: reached,
      verb: "reached them",
    },
  ];
}

// ---------- Unpublished changes

export interface RuleChange {
  id: string;
  name: string;
  change: "edited" | "new" | "removed";
}

function sameRule(a: FirewallRule, b: FirewallRule): boolean {
  const strip = ({ last24h: _l, tested: _t, ...rest }: FirewallRule) => rest;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

export function ruleChanges(
  published: readonly FirewallRule[],
  draft: readonly FirewallRule[],
): RuleChange[] {
  const changes: RuleChange[] = [];
  for (const rule of draft) {
    const before = published.find((item) => item.id === rule.id);
    if (!before) changes.push({ id: rule.id, name: rule.name, change: "new" });
    else if (!sameRule(before, rule))
      changes.push({ id: rule.id, name: rule.name, change: "edited" });
  }
  for (const rule of published) {
    if (!draft.some((item) => item.id === rule.id))
      changes.push({ id: rule.id, name: rule.name, change: "removed" });
  }
  return changes;
}

export function changesCount(changes: readonly RuleChange[]): string {
  return plural(changes.length, "unpublished change", "unpublished changes");
}

/** "Allow only office and VPN was edited, and Requests at once is new." */
export function changesSentence(changes: readonly RuleChange[]): string {
  const parts = changes.map((item) =>
    item.change === "new"
      ? `${item.name} is new`
      : item.change === "removed"
        ? `${item.name} was removed`
        : `${item.name} was edited`,
  );
  if (parts.length <= 1) return `${parts[0] ?? ""}.`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}.`;
}

// ---------- Addresses

function ipv4(text: string): number | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/** An IPv4 or IPv6 address, or a range of either in CIDR form. */
export function isAddressOrRange(text: string): boolean {
  const [base = "", bits, extra] = text.trim().split("/");
  if (extra !== undefined) return false;
  if (ipv4(base) !== null)
    return bits === undefined || (/^\d{1,2}$/.test(bits) && Number(bits) <= 32);
  if (/^[0-9a-f:]+$/i.test(base) && base.includes(":") && base.length <= 39) {
    return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= 128);
  }
  return false;
}

/** Whether `address` is `entry` or inside it (IPv4 ranges; IPv6 by exact address). */
export function addressMatches(address: string, entry: string): boolean {
  const [base = "", bitsText] = entry.trim().split("/");
  if (address === base && bitsText === undefined) return true;
  const a = ipv4(address);
  const b = ipv4(base);
  if (a === null || b === null) return false;
  const bits = bitsText === undefined ? 32 : Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const size = 2 ** (32 - bits);
  return Math.floor(a / size) === Math.floor(b / size);
}

export function inList(address: string, entries: readonly FirewallAddress[]): boolean {
  return entries.some((entry) => addressMatches(address, entry.value));
}

// ---------- Markup shared by the server and the browser

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function warnLabel(text: string): string {
  return `<span class="nz-pill" data-status="warn" data-kind="label">${escapeHtml(text)}</span>`;
}

export interface RowOptions {
  editable: boolean;
  blocked: readonly FirewallAddress[];
  serverAddress: string | null;
  change?: RuleChange["change"];
}

/** One row of the Rules table. */
export function ruleRowHtml(rule: FirewallRule, order: number, options: RowOptions): string {
  const label =
    options.change === "edited"
      ? warnLabel("Edited")
      : options.change === "new"
        ? warnLabel("New")
        : "";
  const name = rule.builtIn
    ? `<span class="nz-fw-rule-name">${escapeHtml(rule.name)}</span>`
    : `<button type="button" class="nz-fw-rule-name nz-fw-link" data-fw-edit="${escapeHtml(rule.id)}" aria-label="Edit ${escapeHtml(rule.name)}">${escapeHtml(rule.name)}</button>`;
  const applies =
    rule.kind === "ip-address" && options.serverAddress
      ? `${escapeHtml(appliesTo(rule))}<span class="nz-fw-sub nz-code">${escapeHtml(options.serverAddress)}</span>`
      : escapeHtml(appliesTo(rule));
  const toggle = rule.builtIn
    ? `<span class="nz-dim">Always on</span>`
    : `<input type="checkbox" role="switch" class="nz-switch" data-fw-toggle="${escapeHtml(rule.id)}" aria-label="${escapeHtml(rule.name)}"${rule.on ? " checked" : ""}${options.editable ? "" : ` disabled title="${NOT_AVAILABLE}"`} />`;
  return [
    `<tr data-fw-rule="${escapeHtml(rule.id)}"${options.change ? ` data-change="${options.change}"` : ""}>`,
    `<td class="nz-fw-order">${order}</td>`,
    `<td class="nz-fw-rule-cell">${name}<span class="nz-fw-sub">${escapeHtml(ruleSummary(rule, options.blocked))}${label ? ` ${label}` : ""}</span></td>`,
    `<td class="nz-fw-wrap">${applies}</td>`,
    `<td class="nz-fw-wrap nz-dim">${escapeHtml(whatHappens(rule))}</td>`,
    `<td class="nz-fw-num">${fullCount(rule.last24h)}</td>`,
    `<td class="nz-fw-on">${toggle}</td>`,
    "</tr>",
  ].join("");
}

/** One row of an address list (Addresses page, and the rule editor's allowed addresses). */
export function addressRowHtml(
  entry: FirewallAddress,
  options: { list: string; editable: boolean; index: number },
): string {
  const remove = options.editable
    ? `<button type="button" class="nz-btn nz-btn--icon" data-fw-remove="${escapeHtml(options.list)}" data-index="${options.index}" aria-label="Remove ${escapeHtml(entry.value)}" title="Remove">${iconSvg("close")}</button>`
    : `<button type="button" class="nz-btn nz-btn--icon" disabled aria-label="Remove ${escapeHtml(entry.value)}" title="${NOT_AVAILABLE}">${iconSvg("close")}</button>`;
  return [
    `<li class="nz-fw-address">`,
    `<span class="nz-code nz-fw-address-value">${escapeHtml(entry.value)}</span>`,
    `<span class="nz-fw-address-note nz-dim">${escapeHtml(entry.note)}</span>`,
    remove,
    "</li>",
  ].join("");
}

// ---------- Sample data (development, ?sample only)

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

function sampleState(serverId: string, options: StateOptions): FirewallState {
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
