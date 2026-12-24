import type { FirewallConfig, FirewallRuleConfig, FirewallView } from "@nearzero/shared";
import {
  canonicalNetwork,
  FIREWALL_LIMITS,
  isFirewallDomain,
  isNetwork,
  SCANNER_PATH,
  SCANNER_PATH_HINT,
} from "@nearzero/shared/browser";
import { type IconName, iconSvg } from "./icons.ts";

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
  /** The Addresses tab, for the blocked addresses rule's menu. */
  addressesHref: string;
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

/**
 * The burst the router allows: never below the rate a second (as the runner's spec sends it,
 * router-firewall.ts), so a smaller number typed in would only mislead.
 */
export function burstOf(rule: Pick<FirewallRule, "perSecond" | "burst">): number {
  return Math.max(rule.burst, rule.perSecond);
}

/** The line under a rule's name on the Rules page: its numbers or list, and where it applies. */
export function ruleLine(rule: FirewallRule, blocked: readonly FirewallAddress[]): string {
  const summary = ruleSummary(rule, blocked);
  return NEW_RULE_KINDS.includes(rule.kind) || rule.kind === "scanner-paths"
    ? `${summary}, ${appliesTo(rule)[0]?.toLowerCase() ?? ""}${appliesTo(rule).slice(1)}`
    : summary;
}

/** A rule's settings in a few words. */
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
      return `${rule.perSecond} a second per address, bursts of ${burstOf(rule)}`;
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

/** The status code a rule answers with: what its badge on the Rules page shows. */
export function ruleCode(rule: FirewallRule): number {
  switch (rule.kind) {
    case "allow-only":
      return rule.answer;
    case "scanner-paths":
      return 404;
    case "rate-limit":
    case "at-once":
      return 429;
    default:
      return 403;
  }
}

const CODE_NAMES: Record<number, string> = {
  403: "403 Forbidden",
  404: "404 Not Found",
  429: "429 Too Many Requests",
};

/** "on every domain", "on shop.example.com", "on a.example.com, b.example.com and 2 more". */
function scope(rule: FirewallRule): string {
  if (rule.domains.length === 0 && (rule.hiddenDomains ?? 0) === 0) return "on every domain";
  return `on ${appliesTo(rule)}`;
}

/**
 * What a rule does, in one plain sentence (behind the ⓘ beside each name): who it stops,
 * on which domains, and what they get.
 */
export function ruleSentence(
  rule: FirewallRule,
  blocked: readonly FirewallAddress[],
  serverAddress: string | null,
): string {
  switch (rule.kind) {
    case "blocked-addresses":
      return blocked.length === 0
        ? "Refuses the addresses you block, before any other rule. None are blocked yet."
        : `Refuses ${plural(blocked.length, "blocked address", "blocked addresses")} on every domain, before any other rule.`;
    case "blocked-countries":
      return rule.countries.length === 0
        ? "Refuses visitors from the countries you choose. Not available yet."
        : `Refuses visitors from ${firstFew(rule.countries)}. Not available yet.`;
    case "ip-address":
      return `Refuses requests sent to ${serverAddress ?? "the server's own address"} instead of a domain, and keeps them out of the request log.`;
    case "allow-only": {
      const everyoneElse = `Everyone else gets ${CODE_NAMES[rule.answer] ?? rule.answer}.`;
      if (rule.domains.length === 0 && (rule.hiddenDomains ?? 0) === 0)
        return `Lets only the addresses you list open the domains you pick. ${everyoneElse}`;
      const who =
        rule.addresses.length === 0 ? "No address" : `Only ${addressCount(rule.addresses)}`;
      return `${who} may open ${appliesTo(rule)}. ${everyoneElse}`;
    }
    case "scanner-paths":
      return rule.paths.length === 0
        ? "Answers 404 Not Found to the paths you list, before any app sees them."
        : `Answers 404 Not Found to ${firstFew(rule.paths)} ${scope(rule)}, before any app sees them.`;
    case "rate-limit":
      return `Each address gets ${rule.perSecond} requests a second, in bursts of up to ${burstOf(rule)}, ${scope(rule)}. More get 429 Too Many Requests.`;
    case "at-once":
      return `Each address may have ${rule.atOnce} requests open at once ${scope(rule)}. More get 429 Too Many Requests.`;
  }
}

/**
 * The order the router runs the kinds in (runner/src/router/firewall.ts): blocked addresses and
 * scanner paths are routers above the apps', then each app's own router carries the allow lists,
 * the rate limits and the limits at once, in that order. Requests to the server's address never
 * meet the others (they name no domain).
 */
const RUN_ORDER: readonly RuleKind[] = [
  "blocked-addresses",
  "blocked-countries",
  "ip-address",
  "scanner-paths",
  "allow-only",
  "rate-limit",
  "at-once",
];

/** The rules as the Rules page lists them: in the order they run, then as they were added. */
export function inRunOrder<T extends Pick<FirewallRule, "kind">>(rules: readonly T[]): T[] {
  return [...rules].sort((a, b) => RUN_ORDER.indexOf(a.kind) - RUN_ORDER.indexOf(b.kind));
}

/** Rules people add with New rule, which they can also delete (one of each other kind is kept). */
export function canDelete(rule: Pick<FirewallRule, "kind">): boolean {
  return NEW_RULE_KINDS.includes(rule.kind);
}

const regionNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    return null;
  }
})();

/** "NL" → "Netherlands"; the code itself when the name isn't known. */
export function countryName(code: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return code;
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

export interface FirewallCheck {
  step: number;
  name: string;
  sub: string;
  value: number | null;
  verb: string;
  /** On, off, always on (built in), or the end of the path (your apps). */
  state: "on" | "off" | "always" | "end";
  /** The tab where it is set; null for your apps. */
  section: "rules" | "addresses" | null;
}

/**
 * The six checks every request meets, in the order the router runs them (the Overview's path):
 * blocked addresses and scanner paths are routers of their own above the apps', and allow lists
 * and limits ride on each app's own router (runner/src/router/firewall.ts). They describe what
 * the server runs, not the draft. Strict mode counts as a limit while it is on.
 */
export function firewallChecks(state: FirewallState, now = new Date()): FirewallCheck[] {
  const runs = state.view?.published ?? null;
  const rules = state.published;
  const blocked = runs ? runs.blocked : state.blocked;
  const on = (kind: RuleKind) => rules.filter((item) => item.kind === kind && item.on);
  const counts = state.counts?.byCheck;
  const allow = on("allow-only");
  const allowDomains = [...new Set(allow.flatMap((item) => item.domains))];
  // Domains this person can't see still count: the rule guards them all the same.
  const allowHidden = allow.reduce((sum, item) => sum + (item.hiddenDomains ?? 0), 0);
  // What a check is set to, on or off: its state says which.
  const scanner = rules.find((item) => item.kind === "scanner-paths");
  const strictUntil = state.view?.strictUntil ? Date.parse(state.view.strictUntil) : Number.NaN;
  const strict = strictUntil > now.getTime() ? (runs?.strict ?? state.strict) : null;
  const rates = on("rate-limit");
  const onces = on("at-once");
  const reached = state.counts ? state.counts.total - state.counts.stopped : null;
  const onOff = (value: boolean) => (value ? "on" : "off");
  return [
    {
      step: 1,
      name: "Blocked addresses",
      sub:
        blocked.length === 0
          ? "None yet, checked first"
          : `${plural(blocked.length, "address", "addresses")}, checked first`,
      value: counts?.[0] ?? null,
      verb: "refused",
      state: onOff(on("blocked-addresses").length > 0),
      section: "addresses",
    },
    {
      step: 2,
      name: "IP address requests",
      sub: "Requests without a domain",
      value: counts?.[1] ?? null,
      verb: "refused",
      state: "always",
      section: "rules",
    },
    {
      step: 3,
      name: "Scanner paths",
      sub: scanner ? plural(scanner.paths.length, "path", "paths") : "No rule",
      value: counts?.[3] ?? null,
      verb: "answered 404",
      state: onOff(on("scanner-paths").length > 0),
      section: "rules",
    },
    {
      step: 4,
      name: "Allow lists",
      sub:
        allowDomains.length > 0
          ? allowHidden > 0
            ? `${firstFew(allowDomains, 1)} and ${plural(allowHidden, "other domain", "other domains")}`
            : firstFew(allowDomains, 1)
          : allowHidden > 0
            ? plural(allowHidden, "domain", "domains")
            : "No domain guarded",
      value: counts?.[2] ?? null,
      verb: "refused",
      state: onOff(allowDomains.length + allowHidden > 0),
      section: "rules",
    },
    {
      step: 5,
      name: "Rate limit",
      sub: strict
        ? `Strict mode: ${strict.perSecond} a second and ${strict.atOnce} at once per address`
        : limitsText(
            rates,
            onces,
            rules.find((item) => item.kind === "rate-limit"),
          ),
      value: counts?.[4] ?? null,
      verb: "slowed (429)",
      state: onOff(strict !== null || rates.length + onces.length > 0),
      section: "rules",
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
      state: "end",
      section: null,
    },
  ];
}

export interface FirewallProtection {
  key: "ip-address" | "blocked-addresses" | "scanner-paths" | "allow-only" | "rate-limit";
  /** Its name on the Rules tab. */
  name: string;
  /** What it is for, in one plain sentence. */
  what: string;
  /** What it is set to while it is on ("14 addresses"); empty while it is off. */
  detail: string;
  state: "on" | "off" | "always";
  /** What it stopped in the chosen range; null when the server doesn't count. */
  stopped: number | null;
  /** The button that sets it: null for the built in one. */
  action: { label: string; section: "rules" | "addresses"; rule: string | null } | null;
}

/**
 * The Overview's list (spec 50.12): what the server's firewall can do, whether each part is on
 * and where to change it, in words that need no knowledge of routers. An empty block list stops
 * nobody, so it reads as off here, though its rule is on. Blocked countries isn't listed: it
 * isn't available yet.
 */
export function firewallProtections(
  state: FirewallState,
  editable: boolean,
  now = new Date(),
): FirewallProtection[] {
  const checks = new Map(firewallChecks(state, now).map((check) => [check.name, check]));
  const blocked = (state.view?.published?.blocked ?? state.blocked).length;
  const strict = state.view?.strictUntil
    ? Date.parse(state.view.strictUntil) > now.getTime()
    : false;
  // The rule people edit is the draft's; what is on is what the server runs.
  const ruleOf = (kind: RuleKind) => state.draft.find((item) => item.kind === kind)?.id ?? null;
  const isOn = (kind: RuleKind) => state.published.some((item) => item.kind === kind && item.on);
  const setIn = (on: boolean, rule: string | null) => ({
    label: !editable ? "View" : on ? "Edit" : "Set up",
    section: "rules" as const,
    rule,
  });
  const scanner = isOn("scanner-paths");
  const allow = checks.get("Allow lists");
  const limits = isOn("rate-limit") || isOn("at-once");
  const limit = checks.get("Rate limit");
  return [
    {
      key: "ip-address",
      name: "Requests to the IP address",
      what: "Turns away visitors who use the server's IP address instead of a domain. Most of them are bots.",
      detail: "",
      state: "always",
      stopped: checks.get("IP address requests")?.value ?? null,
      action: null,
    },
    {
      key: "blocked-addresses",
      name: "Blocked addresses",
      what: "Turns away the IP addresses on your block list.",
      detail: blocked > 0 ? plural(blocked, "address", "addresses") : "",
      state: blocked > 0 && isOn("blocked-addresses") ? "on" : "off",
      stopped: checks.get("Blocked addresses")?.value ?? null,
      action: {
        label: !editable ? "View" : blocked > 0 ? "Edit" : "Add addresses",
        section: "addresses",
        rule: null,
      },
    },
    {
      key: "scanner-paths",
      name: "Scanner paths",
      what: "Hides the pages bots try when they look for weak spots, such as /.env and /wp-login.php.",
      detail: scanner ? (checks.get("Scanner paths")?.sub ?? "") : "",
      state: scanner ? "on" : "off",
      stopped: checks.get("Scanner paths")?.value ?? null,
      action: setIn(scanner, ruleOf("scanner-paths")),
    },
    {
      key: "allow-only",
      name: "Allow only some addresses",
      what: "Keeps a domain private, such as an admin panel. Only the IP addresses you choose can open it.",
      detail: allow?.state === "on" ? allow.sub : "",
      state: allow?.state === "on" ? "on" : "off",
      stopped: allow?.value ?? null,
      action: setIn(allow?.state === "on", ruleOf("allow-only")),
    },
    {
      key: "rate-limit",
      name: "Rate limit",
      what: "Stops one visitor from sending so many requests that your apps slow down for everyone.",
      detail: limits && !strict ? (limit?.sub ?? "") : "",
      state: limits ? "on" : "off",
      stopped: limit?.value ?? null,
      action: setIn(limits, ruleOf("rate-limit")),
    },
  ];
}

/**
 * The limits that are on, for the Overview: "20 a second per address", "20 a second and 30 at
 * once per address", or "3 limits, the lowest 5 a second". With none on, what the first rate
 * limit is set to.
 */
function limitsText(
  rates: readonly FirewallRule[],
  onces: readonly FirewallRule[],
  first: FirewallRule | undefined,
): string {
  const count = rates.length + onces.length;
  if (count === 0) return first ? `${first.perSecond} a second per address` : "No rule";
  const rate =
    rates.length > 0 ? `${Math.min(...rates.map((item) => item.perSecond))} a second` : "";
  const once = onces.length > 0 ? `${Math.min(...onces.map((item) => item.atOnce))} at once` : "";
  if (rates.length <= 1 && onces.length <= 1) {
    return `${[rate, once].filter(Boolean).join(" and ")} per address`;
  }
  return `${plural(count, "limit", "limits")}, the lowest ${rate || once}`;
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

/**
 * An IPv4 or IPv6 address, or a range of either in CIDR form, as the control plane accepts it
 * (shared firewall-rules.ts): "192.168.001.1" is refused there, so it is here.
 */
export function isAddressOrRange(text: string): boolean {
  const value = text.trim();
  return value.length <= 64 && isNetwork(value);
}

/** One spelling for an address however it was written: "192.0.2.10" and "192.0.2.10/32" match. */
export function addressKey(text: string): string {
  return canonicalNetwork(text.trim()) ?? text.trim().toLowerCase();
}

/** Whether `value` is in `entries` already, however either was written. */
export function hasAddress(entries: readonly FirewallAddress[], value: string): boolean {
  const key = addressKey(value);
  return entries.some((entry) => addressKey(entry.value) === key);
}

/** A domain a rule may name, as the control plane accepts it (no wildcards). */
export function isRuleDomain(text: string): boolean {
  return isFirewallDomain(text);
}

/** A path the scanner rule may answer 404, as the control plane accepts it. */
export function isScannerPath(text: string): boolean {
  return SCANNER_PATH.test(text);
}

export { SCANNER_PATH_HINT };

/**
 * Why a rule can't be saved as it is, in the control plane's terms (router-firewall.ts), or
 * null. `on` is checked as the rule would be: an allow list needs domains and addresses, scanner
 * paths need a path, and every number stays within the limits.
 */
export function ruleProblem(rule: FirewallRule): string | null {
  if (rule.kind === "allow-only" && rule.domains.length === 0 && (rule.hiddenDomains ?? 0) === 0)
    return "Pick at least one domain for this rule.";
  if (rule.kind === "allow-only" && rule.addresses.length === 0)
    return "Add at least one address, or everyone is refused.";
  if (rule.kind === "scanner-paths" && rule.on && rule.paths.length === 0)
    return "Add at least one path.";
  const over = (value: number, max: number) => !Number.isInteger(value) || value < 1 || value > max;
  if (rule.kind === "rate-limit" && over(rule.perSecond, FIREWALL_LIMITS.perSecond))
    return `Requests a second goes from 1 to ${FIREWALL_LIMITS.perSecond.toLocaleString("en-US")}.`;
  if (rule.kind === "rate-limit" && over(rule.burst, FIREWALL_LIMITS.burst))
    return `Burst goes from 1 to ${FIREWALL_LIMITS.burst.toLocaleString("en-US")}.`;
  if (rule.kind === "at-once" && over(rule.atOnce, FIREWALL_LIMITS.atOnce))
    return `Requests at once goes from 1 to ${FIREWALL_LIMITS.atOnce.toLocaleString("en-US")}.`;
  return null;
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

/** InfoTip.astro's markup, for rows drawn as text (the same bubble, the same script). */
function infoTipHtml(label: string, text: string, id: string): string {
  return `<span class="nz-infotip" data-infotip><button type="button" class="nz-infotip-button" aria-label="${escapeHtml(label)}" aria-describedby="${escapeHtml(id)}" aria-expanded="false" data-infotip-button>${iconSvg("info").replace('width="16" height="16"', 'width="12" height="12"')}</button><span class="nz-infotip-bubble" id="${escapeHtml(id)}" role="tooltip" popover="manual" data-infotip-bubble>${escapeHtml(text)}</span></span>`;
}

function warnLabel(text: string): string {
  return `<span class="nz-pill" data-status="warn" data-kind="label">${escapeHtml(text)}</span>`;
}

/** A menu item as components/ui/MenuItem.astro draws one, for rows drawn from strings. */
function menuItemHtml(text: string, icon: IconName, attributes: string, danger = false): string {
  return `<button type="button" class="nz-menu-item${danger ? " nz-menu-item--danger" : ""}" role="menuitem" ${attributes}>${iconSvg(icon)}<span class="nz-truncate">${escapeHtml(text)}</span></button>`;
}

function menuLinkHtml(text: string, icon: IconName, href: string): string {
  return `<a href="${escapeHtml(href)}" class="nz-menu-item" role="menuitem">${iconSvg(icon)}<span class="nz-truncate">${escapeHtml(text)}</span></a>`;
}

export interface RowOptions {
  editable: boolean;
  blocked: readonly FirewallAddress[];
  serverAddress: string | null;
  change?: RuleChange["change"];
  /** The server counts requests: each row says what its rule stopped. */
  counted?: boolean;
  /** Where the blocked addresses are kept (the Addresses tab). */
  addressesHref?: string;
}

/**
 * One rule on the Rules page (spec 37.2): its place in the order, its name (which opens the
 * editor) with Edited or New, what it does in a sentence, the status code it answers with, what
 * it stopped in the last 24 hours when the server counts, its switch, and a ⋯ menu (Edit rule,
 * the blocked addresses, Delete rule for the kinds New rule adds).
 */
export function ruleRowHtml(rule: FirewallRule, order: number, options: RowOptions): string {
  const id = escapeHtml(rule.id);
  const name = escapeHtml(rule.name);
  const label =
    options.change === "edited"
      ? warnLabel("Edited")
      : options.change === "new"
        ? warnLabel("New")
        : "";
  const title = rule.builtIn
    ? `<span class="nz-fw-rule-name">${name}</span>`
    : `<button type="button" class="nz-fw-rule-name nz-fw-link" data-fw-edit="${id}" aria-label="Edit ${name}">${name}</button>`;
  const toggle = rule.builtIn
    ? `<span class="nz-fw-always">Always on</span>`
    : `<input type="checkbox" role="switch" class="nz-switch" data-fw-toggle="${id}" aria-label="${name}"${rule.on ? " checked" : ""}${
        // Blocked countries waits for the router's lists to be measured (spec 37.3).
        rule.kind === "blocked-countries"
          ? ` disabled title="${NOT_AVAILABLE}"`
          : options.editable
            ? ""
            : ` disabled title="${NO_EDIT}"`
      } />`;
  const items: string[] = [];
  if (!rule.builtIn) {
    items.push(
      menuItemHtml(options.editable ? "Edit rule" : "Open rule", "edit", `data-fw-edit="${id}"`),
    );
  }
  if (rule.kind === "blocked-addresses" && options.addressesHref) {
    items.push(menuLinkHtml("Open blocked addresses", "arrow-right", options.addressesHref));
  }
  if (canDelete(rule)) {
    items.push(
      '<hr class="nz-menu-sep" />',
      menuItemHtml(
        "Delete rule",
        "trash",
        options.editable ? `data-fw-delete="${id}"` : `disabled title="${NO_EDIT}"`,
        true,
      ),
    );
  }
  const menuId = `nz-fw-rule-menu-${id}`;
  const menu =
    items.length > 0
      ? `<button type="button" class="nz-btn nz-btn--icon" popovertarget="${menuId}" aria-haspopup="menu" aria-expanded="false" aria-label="More for ${name}" title="More for ${name}">${iconSvg("more")}</button><div id="${menuId}" popover="auto" role="menu" aria-label="${name}" class="nz-pop" data-placement="bottom-end" data-menu>${items.join("")}</div>`
      : "";
  const code = ruleCode(rule);
  const count = !options.counted
    ? ""
    : rule.last24h === null
      ? `<span class="nz-fw-rule-count nz-dim" title="Nothing counted for this rule">—</span>`
      : `<span class="nz-fw-rule-count"><strong>${shortCount(rule.last24h)}</strong> <span class="nz-dim">in 24 h</span></span>`;
  return [
    `<li class="nz-fw-rule${options.counted ? " nz-fw-rule--counted" : ""}" data-fw-rule="${id}" data-on="${rule.on ? "true" : "false"}"${options.change ? ` data-change="${options.change}"` : ""}>`,
    `<span class="nz-fw-rule-order" aria-hidden="true">${order}</span>`,
    `<div class="nz-fw-rule-main"><div class="nz-fw-rule-title">${title}${infoTipHtml(`About ${rule.name}`, ruleSentence(rule, options.blocked, options.serverAddress), `nz-fw-tip-${id}`)}${label}</div>`,
    `<p class="nz-fw-rule-text">${escapeHtml(ruleLine(rule, options.blocked))}</p></div>`,
    `<div class="nz-fw-rule-side">${count}<span class="nz-fw-code" data-code="${code}" title="${escapeHtml(whatHappens(rule))}">${code}</span></div>`,
    `<span class="nz-fw-rule-switch">${toggle}</span>`,
    `<span class="nz-fw-rule-menu">${menu}</span>`,
    "</li>",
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
    `<li class="nz-fw-address" data-search="${escapeHtml(`${entry.value} ${entry.note}`.toLowerCase())}">`,
    `<span class="nz-code nz-fw-address-value">${escapeHtml(entry.value)}</span>`,
    `<span class="nz-fw-address-note nz-dim">${escapeHtml(entry.note)}</span>`,
    remove,
    "</li>",
  ].join("");
}
