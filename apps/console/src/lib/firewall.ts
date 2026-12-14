import type { FirewallConfig, FirewallRuleConfig, FirewallView } from "@nearzero/shared";
import { iconSvg } from "./icons.ts";

/**
 * The Firewall pages' data (Infrastructure → Firewall). `firewallState` draws a server's
 * firewall from the API (GET /servers/:id/firewall, spec 37.2): the published rules, and the
 * draft the pages edit (the same as published when there is none). The firewall counts nothing
 * yet, so there are no counts. A development build opened with ?sample loads firewall-sample.ts
 * instead, so the populated pages can be looked at; production builds leave that module out.
 *
 * The rows the Rules and Addresses pages draw are HTML strings from this module, so the server's
 * first paint and the browser's redraws after an edit (client/firewall.ts) are the same markup.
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
  /** Domains it covers that the person may not see (spec 32.23a): named only as a count. */
  hiddenDomains?: number;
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
  /** The API's answer; null in the development sample. */
  view: FirewallView | null;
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
/** Why the controls are off for someone who may see a server but not change it (spec 37.2). */
export const NO_EDIT = "Only people who manage this server can change its firewall.";
/**
 * Why a count is empty. The firewall doesn't count anything yet (spec 37.2), whether or not the
 * server's request logs are on, so the note says that and nothing about the logs' switch.
 */
export const NO_COUNTS_NOTE =
  "The firewall doesn't count requests yet. Counts will come from this server's request logs.";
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

export const DEFAULTS = { perSecond: 20, burst: 50, atOnce: 30 };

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

export interface StateOptions {
  range?: FirewallRange;
  /** The servers on the switcher, for "Stopped on each server". */
  servers?: { id: string }[];
}

/** A rule as the pages draw it, from one as Nearzero keeps it. */
export function ruleFromConfig(rule: FirewallRuleConfig, hiddenDomains = 0): FirewallRule {
  return {
    ...rule,
    builtIn: rule.kind === "ip-address",
    last24h: null,
    tested: null,
    ...(hiddenDomains > 0 ? { hiddenDomains } : {}),
  };
}

/** A rule as Nearzero keeps it: without what the page adds. */
export function ruleToConfig(rule: FirewallRule): FirewallRuleConfig {
  const {
    builtIn: _builtIn,
    last24h: _last24h,
    tested: _tested,
    hiddenDomains: _hidden,
    ...kept
  } = rule;
  return kept;
}

/** One server's firewall for the pages: what it runs, and the draft they edit. */
export function firewallState(serverId: string, view: FirewallView): FirewallState {
  const draft = view.draft ?? view.published;
  return {
    serverId,
    published: view.published.rules.map((rule) =>
      ruleFromConfig(rule, view.hiddenDomains[rule.id]),
    ),
    draft: draft.rules.map((rule) => ruleFromConfig(rule, view.hiddenDomains[rule.id])),
    blocked: draft.blocked,
    allowed: draft.allowed,
    source: { kind: draft.source.kind, header: "X-Forwarded-For", ranges: draft.source.ranges },
    strict: draft.strict,
    defaults: draft.defaults,
    counts: null,
    sample: false,
    view,
  };
}

/**
 * What the draft changes, for the bar above the pages: its rules (as `ruleChanges`), the
 * address lists and the settings. Empty when the draft is what the server runs.
 */
export function draftChanges(published: FirewallConfig, draft: FirewallConfig): string[] {
  const parts = ruleChanges(
    published.rules.map(ruleFromConfig),
    draft.rules.map(ruleFromConfig),
  ).map((item) =>
    item.change === "new"
      ? `${item.name} is new`
      : item.change === "removed"
        ? `${item.name} was removed`
        : `${item.name} was edited`,
  );
  const lists = [
    ["blocked", "blocked", "unblocked"],
    ["allowed", "allowed", "no longer allowed"],
  ] as const;
  for (const [list, added, removed] of lists) {
    const before = new Set(published[list].map((entry) => entry.value.toLowerCase()));
    const after = new Set(draft[list].map((entry) => entry.value.toLowerCase()));
    const plus = [...after].filter((value) => !before.has(value)).length;
    const minus = [...before].filter((value) => !after.has(value)).length;
    if (plus > 0) parts.push(`${plural(plus, "address", "addresses")} ${added}`);
    if (minus > 0) parts.push(`${plural(minus, "address", "addresses")} ${removed}`);
  }
  if (JSON.stringify(published.source) !== JSON.stringify(draft.source)) {
    parts.push("where addresses come from changed");
  }
  if (
    JSON.stringify(published.strict) !== JSON.stringify(draft.strict) ||
    JSON.stringify(published.defaults) !== JSON.stringify(draft.defaults)
  ) {
    parts.push("the limits in Settings changed");
  }
  return parts;
}

/** "3 unpublished changes:" and "Scanner paths was edited, and 2 addresses blocked." */
export function draftChangesText(parts: readonly string[]): { count: string; sentence: string } {
  const sentence =
    parts.length <= 1
      ? `${parts[0] ?? ""}.`
      : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}.`;
  return {
    count: plural(parts.length, "unpublished change", "unpublished changes"),
    sentence: sentence.charAt(0).toUpperCase() + sentence.slice(1),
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
  const hidden = rule.hiddenDomains ?? 0;
  if (hidden > 0) {
    const others = plural(hidden, "other domain", "other domains");
    return rule.domains.length === 0 ? others : `${firstFew(rule.domains, 2)} and ${others}`;
  }
  if (rule.domains.length === 0)
    return rule.kind === "allow-only" ? "No domain chosen" : "Every domain";
  return firstFew(rule.domains, 2);
}

export function whatHappens(rule: FirewallRule): string {
  switch (rule.kind) {
    case "blocked-addresses":
    case "blocked-countries":
      return "403 Forbidden, before any other rule";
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
          ? "None yet, checked first"
          : `${plural(state.blocked.length, "address", "addresses")}, checked first`,
      value: counts?.[0] ?? null,
      verb: "refused",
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

/** For example "Allow only the office was edited, and Requests at once is new." */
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

/**
 * An IPv6 address as a 128-bit number, or null: hex groups of one to four digits in any case,
 * at most one "::" (which stands for at least one group), and an IPv4 address only as the last
 * 32 bits ("::ffff:192.0.2.10"). Zone ids ("fe80::1%eth0") are refused.
 */
function ipv6(text: string): bigint | null {
  let rest = text.toLowerCase();
  if (!rest.includes(":") || !/^[0-9a-f:.]+$/.test(rest)) return null;
  let tailV4: number | null = null;
  if (rest.includes(".")) {
    const cut = rest.lastIndexOf(":");
    tailV4 = ipv4(rest.slice(cut + 1));
    if (tailV4 === null) return null;
    // The IPv4 part takes the place of the last two groups.
    rest = `${rest.slice(0, cut + 1)}0:0`;
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  const all = [...head, ...tail];
  if (!all.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  if (halves.length === 2 ? all.length > 7 : all.length !== 8) return null;
  const filled = [...head, ...Array(8 - all.length).fill("0"), ...tail];
  let value = 0n;
  for (const group of filled) value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  if (tailV4 !== null) value = (value & ~0xffffffffn) | BigInt(tailV4);
  return value;
}

/** IPv4 addresses live at ::ffff:a.b.c.d, so one comparison covers both kinds. */
const MAPPED = 0xffffn << 32n;

/** An address, IPv4 or IPv6, as a 128-bit number with the prefix length it allows. */
function parsed(text: string): { value: bigint; max: number; offset: number } | null {
  const four = ipv4(text);
  if (four !== null) return { value: MAPPED | BigInt(four), max: 32, offset: 96 };
  const six = ipv6(text);
  return six === null ? null : { value: six, max: 128, offset: 0 };
}

/** An address or a range as a 128-bit network and its prefix length, or null when malformed. */
function network(text: string): { value: bigint; bits: number } | null {
  const [base = "", bitsText, extra] = text.trim().split("/");
  if (extra !== undefined) return null;
  const address = parsed(base);
  if (!address) return null;
  if (bitsText === undefined) return { value: address.value, bits: 128 };
  if (!/^\d{1,3}$/.test(bitsText) || Number(bitsText) > address.max) return null;
  return { value: address.value, bits: address.offset + Number(bitsText) };
}

/** An IPv4 or IPv6 address, or a range of either in CIDR form. */
export function isAddressOrRange(text: string): boolean {
  return network(text) !== null;
}

/**
 * Whether `address` is `entry` or inside it. IPv4 and IPv6 ranges both count, letters in any
 * case, and an IPv4 address written as IPv6 ("::ffff:192.0.2.10") is that IPv4 address.
 */
export function addressMatches(address: string, entry: string): boolean {
  const range = network(entry);
  const one = parsed(address.trim());
  if (!range || !one) return false;
  const shift = BigInt(128 - range.bits);
  return one.value >> shift === range.value >> shift;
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
    : `<input type="checkbox" role="switch" class="nz-switch" data-fw-toggle="${escapeHtml(rule.id)}" aria-label="${escapeHtml(rule.name)}"${rule.on ? " checked" : ""}${
        // Blocked countries waits for the router's lists to be measured (spec 37.3).
        rule.kind === "blocked-countries"
          ? ` disabled title="${NOT_AVAILABLE}"`
          : options.editable
            ? ""
            : ` disabled title="${NO_EDIT}"`
      } />`;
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
    : `<button type="button" class="nz-btn nz-btn--icon" disabled aria-label="Remove ${escapeHtml(entry.value)}" title="${NO_EDIT}">${iconSvg("close")}</button>`;
  return [
    `<li class="nz-fw-address">`,
    `<span class="nz-code nz-fw-address-value">${escapeHtml(entry.value)}</span>`,
    `<span class="nz-fw-address-note nz-dim">${escapeHtml(entry.note)}</span>`,
    remove,
    "</li>",
  ].join("");
}
