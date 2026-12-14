import { z } from "zod";
import { ipv6Groups } from "./addresses.ts";
import { PROXY_RANGES } from "./proxies.ts";

/**
 * The Firewall (Infrastructure → Firewall, spec 37): what each server's firewall is, as Nearzero
 * keeps it (`firewallConfigSchema`: the rules, the address lists and the settings, saved as a
 * draft and published), and what the control plane sends a runner when it is published
 * (`routerFirewallSpecSchema`, the `router-firewall.apply` command). The runner turns the spec
 * into `nearzero-firewall.yml` in its router's folder (runner/src/router/firewall.ts).
 *
 * `router-firewall.*` is a new command kind, so an older runner answers "unsupported". It isn't
 * `firewall.*`, which is the host firewall for published ports (runner-firewall.ts).
 */

export const ROUTER_FIREWALL_FILE = "nearzero-firewall.yml";

const HOSTNAME_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** A domain a rule may name: as a route's hostname (runner-protocol.ts), kept here to avoid a cycle. */
function isRouteHostname(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  return value.split(".").every((label) => HOSTNAME_LABEL.test(label));
}

// ---------- Addresses and ranges

/** An IPv4 or IPv6 network: the first address as a number, and its prefix length. */
export interface Network {
  version: 4 | 6;
  start: bigint;
  bits: number;
}

function ipv4Number(text: string): number | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/**
 * An address or a CIDR range, IPv4 or IPv6, or null when malformed. The range starts at its
 * first address ("192.0.2.9/24" is 192.0.2.0/24). An IPv4 address written as IPv6
 * ("::ffff:192.0.2.10") is that IPv4 address, as the router sees it. Zones are refused.
 */
export function parseNetwork(text: string): Network | null {
  const [address = "", bitsText, extra] = text.trim().split("/");
  if (extra !== undefined || address === "" || address.includes("%")) return null;
  if (bitsText !== undefined && !/^(?:0|[1-9][0-9]{0,2})$/.test(bitsText)) return null;
  const four = ipv4Number(address);
  if (four !== null) {
    const bits = bitsText === undefined ? 32 : Number(bitsText);
    if (bits > 32) return null;
    return { version: 4, start: masked(BigInt(four), bits, 32), bits };
  }
  if (address.startsWith("[") || !/^[0-9A-Fa-f:.]+$/.test(address)) return null;
  const groups = ipv6Groups(address);
  if (!groups) return null;
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  const bits = bitsText === undefined ? 128 : Number(bitsText);
  if (bits > 128) return null;
  // ::ffff:a.b.c.d/96 and narrower is IPv4.
  if (value >> 32n === 0xffffn && bits >= 96) {
    return { version: 4, start: masked(value & 0xffffffffn, bits - 96, 32), bits: bits - 96 };
  }
  return { version: 6, start: masked(value, bits, 128), bits };
}

function masked(value: bigint, bits: number, width: number): bigint {
  const host = BigInt(width - bits);
  return (value >> host) << host;
}

export function isNetwork(text: string): boolean {
  return parseNetwork(text) !== null;
}

function ipv6Text(value: bigint): string {
  const groups: number[] = [];
  for (let index = 7; index >= 0; index--)
    groups.push(Number((value >> BigInt(index * 16)) & 0xffffn));
  // RFC 5952: the longest run of two or more zero groups (the first of equal runs) becomes "::".
  let best = -1;
  let bestLength = 1;
  for (let index = 0; index < 8; ) {
    if (groups[index] !== 0) {
      index++;
      continue;
    }
    let end = index;
    while (end < 8 && groups[end] === 0) end++;
    if (end - index > bestLength) {
      best = index;
      bestLength = end - index;
    }
    index = end;
  }
  const hex = (part: number[]) => part.map((group) => group.toString(16)).join(":");
  if (best < 0) return hex(groups);
  return `${hex(groups.slice(0, best))}::${hex(groups.slice(best + bestLength))}`;
}

/** The address part of a network, as the router writes it. */
export function addressText(network: Network): string {
  if (network.version === 6) return ipv6Text(network.start);
  const value = Number(network.start);
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}

/** A network in its one spelling: "192.0.2.0/24", "2001:db8::/32", "192.0.2.10/32". */
export function networkText(network: Network): string {
  return `${addressText(network)}/${network.bits}`;
}

/** The same text for an address or a range however it was written, or null when malformed. */
export function canonicalNetwork(text: string): string | null {
  const network = parseNetwork(text);
  return network ? networkText(network) : null;
}

function width(network: Network): number {
  return network.version === 4 ? 32 : 128;
}

function contains(outer: Network, inner: Network): boolean {
  if (outer.version !== inner.version || outer.bits > inner.bits) return false;
  return masked(inner.start, outer.bits, width(outer)) === outer.start;
}

/**
 * Every address of `version` outside `removed`, as few ranges as it takes: the router has no
 * deny list, so "everyone but these" is an allow list of the rest.
 */
export function complementOf(removed: readonly Network[], version: 4 | 6): Network[] {
  const size = version === 4 ? 32 : 128;
  let ranges: Network[] = [{ version, start: 0n, bits: 0 }];
  for (const cut of removed) {
    if (cut.version !== version) continue;
    const next: Network[] = [];
    for (const range of ranges) {
      if (contains(cut, range)) continue;
      if (!contains(range, cut)) {
        next.push(range);
        continue;
      }
      // Split the range down to the removed one, keeping each half it isn't in.
      let current = range;
      while (current.bits < cut.bits) {
        const bits = current.bits + 1;
        const high = current.start | (1n << BigInt(size - bits));
        const low: Network = { version, start: current.start, bits };
        const upper: Network = { version, start: high, bits };
        if (contains(low, cut)) {
          next.push(upper);
          current = low;
        } else {
          next.push(low);
          current = upper;
        }
      }
    }
    ranges = next;
  }
  return ranges.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
}

/** The numbers from..to (0 to 255) as one regular expression group. */
function octetRange(from: number, to: number): string {
  if (from === 0 && to === 255) return "[0-9]{1,3}";
  const numbers: string[] = [];
  for (let value = from; value <= to; value++) numbers.push(String(value));
  return numbers.length === 1 ? (numbers[0] as string) : `(?:${numbers.join("|")})`;
}

/**
 * A regular expression (RE2, as the router runs it) for an address inside `network`, written as
 * the router reads it in X-Forwarded-For: IPv4 dotted, IPv6 in its one short spelling. IPv6
 * ranges have no such pattern (an address can be spelled many ways inside one), so they give null.
 */
export function addressPattern(network: Network): string | null {
  if (network.version === 6) {
    if (network.bits !== 128) return null;
    return ipv6Text(network.start).replaceAll(".", "\\.");
  }
  const value = Number(network.start);
  const octets = [24, 16, 8, 0].map((shift) => (value >>> shift) & 255);
  const whole = Math.floor(network.bits / 8);
  const parts: string[] = [];
  for (let index = 0; index < 4; index++) {
    const octet = octets[index] as number;
    if (index < whole) parts.push(String(octet));
    else if (index === whole && network.bits % 8 !== 0) {
      const span = 2 ** (8 - (network.bits % 8));
      parts.push(octetRange(octet, octet + span - 1));
    } else parts.push("[0-9]{1,3}");
  }
  return parts.join("\\.");
}

/** Cloudflare's published IPv6 ranges (https://www.cloudflare.com/ips-v6/, 2026-12-15). */
export const CLOUDFLARE_RANGES_V6 = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
] as const;

/** Every range Cloudflare connects from, IPv4 (proxies.ts) then IPv6. */
export function cloudflareRanges(): string[] {
  const v4 = PROXY_RANGES.find((proxy) => proxy.name === "Cloudflare")?.ranges ?? [];
  return [...v4, ...CLOUDFLARE_RANGES_V6];
}

// ---------- What Nearzero keeps for each server

export const FIREWALL_RULE_KINDS = [
  "blocked-addresses",
  "blocked-countries",
  "ip-address",
  "allow-only",
  "scanner-paths",
  "rate-limit",
  "at-once",
] as const;
export type FirewallRuleKind = (typeof FIREWALL_RULE_KINDS)[number];

/** Kinds there is exactly one of; the others (allow only, rate limit, at once) can be added. */
export const SINGLE_RULE_KINDS: readonly FirewallRuleKind[] = [
  "blocked-addresses",
  "blocked-countries",
  "ip-address",
  "scanner-paths",
];

export const FIREWALL_LIMITS = {
  rules: 40,
  addresses: 1000,
  domains: 500,
  paths: 100,
  proxyRanges: 100,
  perSecond: 10_000,
  burst: 100_000,
  atOnce: 10_000,
  note: 200,
  name: 80,
} as const;

export const STRICT_MINUTES = [15, 60, 360, 1440] as const;

/**
 * A path the scanner rule answers 404: starts with "/", no spaces, quotes or backticks (the
 * router's rules quote with backticks).
 */
export const SCANNER_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,255}$/;
export const SCANNER_PATH_HINT = "A path starts with / and has no spaces or quotes.";

export const ADDRESS_HINT = "Enter an address or a range, like 192.0.2.10 or 198.51.100.0/24.";

const network = z
  .string()
  .trim()
  .max(64)
  .refine(isNetwork, ADDRESS_HINT)
  .transform((value) => canonicalNetwork(value) as string);

const hostname = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine(isRouteHostname, "That isn't a valid domain.");

const perSecond = z.number().int().min(1).max(FIREWALL_LIMITS.perSecond);
const burst = z.number().int().min(1).max(FIREWALL_LIMITS.burst);
const atOnce = z.number().int().min(1).max(FIREWALL_LIMITS.atOnce);

/** An address in a list, kept as it was written, with a note. */
export const firewallAddressSchema = z.object({
  value: z.string().trim().max(64).refine(isNetwork, ADDRESS_HINT),
  note: z.string().trim().max(FIREWALL_LIMITS.note).default(""),
});

export const firewallRuleSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "A rule id is lowercase letters, numbers and dashes."),
  kind: z.enum(FIREWALL_RULE_KINDS),
  name: z.string().trim().max(FIREWALL_LIMITS.name),
  /** The domains it covers; empty means every domain (allow only needs at least one). */
  domains: z.array(hostname).max(FIREWALL_LIMITS.domains).default([]),
  on: z.boolean(),
  addresses: z.array(firewallAddressSchema).max(FIREWALL_LIMITS.addresses).default([]),
  answer: z.union([z.literal(403), z.literal(404)]).default(403),
  countries: z
    .array(z.string().regex(/^[A-Z]{2}$/))
    .max(250)
    .default([]),
  paths: z
    .array(z.string().regex(SCANNER_PATH, SCANNER_PATH_HINT))
    .max(FIREWALL_LIMITS.paths)
    .default([]),
  perSecond: perSecond.default(20),
  burst: burst.default(50),
  atOnce: atOnce.default(30),
});
export type FirewallRuleConfig = z.output<typeof firewallRuleSchema>;

export const firewallConfigSchema = z
  .object({
    rules: z.array(firewallRuleSchema).max(FIREWALL_LIMITS.rules),
    blocked: z.array(firewallAddressSchema).max(FIREWALL_LIMITS.addresses),
    allowed: z.array(firewallAddressSchema).max(FIREWALL_LIMITS.addresses),
    source: z.object({
      kind: z.enum(["connection", "cloudflare", "proxy"]),
      /** Another proxy's ranges: X-Forwarded-For is believed only on requests from these. */
      ranges: z.array(network).max(FIREWALL_LIMITS.proxyRanges).default([]),
    }),
    strict: z.object({
      perSecond,
      atOnce,
      minutes: z.union(
        STRICT_MINUTES.map((value) => z.literal(value)) as unknown as [
          z.ZodLiteral<15>,
          z.ZodLiteral<60>,
          z.ZodLiteral<360>,
          z.ZodLiteral<1440>,
        ],
      ),
    }),
    defaults: z.object({ perSecond, burst, atOnce }),
  })
  .superRefine((config, context) => {
    const ids = new Set<string>();
    config.rules.forEach((rule, index) => {
      if (ids.has(rule.id)) {
        context.addIssue({
          code: "custom",
          path: ["rules", index, "id"],
          message: "Two rules have the same id.",
        });
      }
      ids.add(rule.id);
      if (rule.kind === "ip-address" && !rule.on) {
        context.addIssue({
          code: "custom",
          path: ["rules", index, "on"],
          message: "Requests to the IP address is built in and always on.",
        });
      }
      if (rule.kind === "blocked-countries" && rule.on) {
        context.addIssue({
          code: "custom",
          path: ["rules", index, "on"],
          message: "Blocked countries isn't available yet.",
        });
      }
      if (rule.kind === "allow-only" && rule.on && rule.domains.length === 0) {
        context.addIssue({
          code: "custom",
          path: ["rules", index, "domains"],
          message: `${rule.name || "Allow only some addresses"}: pick at least one domain.`,
        });
      }
      if (rule.kind === "allow-only" && rule.on && rule.addresses.length === 0) {
        context.addIssue({
          code: "custom",
          path: ["rules", index, "addresses"],
          message: `${rule.name || "Allow only some addresses"}: add at least one address, or everyone is refused.`,
        });
      }
      if (rule.kind === "scanner-paths" && rule.on && rule.paths.length === 0) {
        context.addIssue({
          code: "custom",
          path: ["rules", index, "paths"],
          message: "Scanner paths: add at least one path.",
        });
      }
    });
    for (const kind of SINGLE_RULE_KINDS) {
      if (config.rules.filter((rule) => rule.kind === kind).length > 1) {
        context.addIssue({
          code: "custom",
          path: ["rules"],
          message: `There can be only one ${kind} rule.`,
        });
      }
    }
    for (const list of ["blocked", "allowed"] as const) {
      const seen = new Set<string>();
      config[list].forEach((entry, index) => {
        const key = canonicalNetwork(entry.value) ?? entry.value;
        if (seen.has(key)) {
          context.addIssue({
            code: "custom",
            path: [list, index, "value"],
            message: `${entry.value} is in the list twice.`,
          });
        }
        seen.add(key);
      });
    }
    if (config.source.kind === "proxy" && config.source.ranges.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["source", "ranges"],
        message: "Add the proxy's address ranges, or the header can't be believed from anyone.",
      });
    }
  });
export type FirewallConfig = z.output<typeof firewallConfigSchema>;
export type FirewallConfigInput = z.input<typeof firewallConfigSchema>;

const DEFAULT_SCANNER_PATHS = [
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

export const FIREWALL_DEFAULTS = { perSecond: 20, burst: 50, atOnce: 30 } as const;

const RULE_NAMES: Record<FirewallRuleKind, string> = {
  "blocked-addresses": "Blocked addresses",
  "blocked-countries": "Blocked countries",
  "ip-address": "Requests to the IP address",
  "allow-only": "Allow only some addresses",
  "scanner-paths": "Scanner paths",
  "rate-limit": "Rate limit",
  "at-once": "Requests at once",
};

export function defaultRule(kind: FirewallRuleKind, id: string = kind): FirewallRuleConfig {
  return {
    id,
    kind,
    name: RULE_NAMES[kind],
    domains: [],
    // Blocked addresses does nothing until an address is blocked, so it starts on: blocking an
    // address on the Addresses page then works without a trip to Rules.
    on: kind === "ip-address" || kind === "blocked-addresses",
    addresses: [],
    answer: 403,
    countries: [],
    paths: kind === "scanner-paths" ? [...DEFAULT_SCANNER_PATHS] : [],
    perSecond: FIREWALL_DEFAULTS.perSecond,
    burst: FIREWALL_DEFAULTS.burst,
    atOnce: FIREWALL_DEFAULTS.atOnce,
  };
}

/** A server's firewall before anyone changed it: the built-in rule, blocked addresses on, the rest off. */
export function defaultFirewallConfig(): FirewallConfig {
  return {
    rules: (
      [
        "blocked-addresses",
        "blocked-countries",
        "ip-address",
        "allow-only",
        "scanner-paths",
        "rate-limit",
      ] as const
    ).map((kind) => defaultRule(kind)),
    blocked: [],
    allowed: [],
    source: { kind: "connection", ranges: [] },
    strict: { perSecond: 5, atOnce: 10, minutes: 60 },
    defaults: { ...FIREWALL_DEFAULTS },
  };
}

// ---------- What a runner gets

const specDomains = z.array(hostname).max(FIREWALL_LIMITS.domains);

/**
 * The published firewall as the router applies it. Every list is already checked and in its one
 * spelling; `domains` empty means every app domain on the server. The console's own routes are
 * never filtered, whatever the spec says.
 */
export const routerFirewallSpecSchema = z.object({
  /** Empty: addresses come from the connection. Otherwise X-Forwarded-For, from these only. */
  proxyRanges: z.array(network).max(FIREWALL_LIMITS.proxyRanges),
  blocked: z.array(network).max(FIREWALL_LIMITS.addresses),
  allowed: z.array(network).max(FIREWALL_LIMITS.addresses),
  scanner: z
    .object({
      domains: specDomains,
      paths: z.array(z.string().regex(SCANNER_PATH)).min(1).max(FIREWALL_LIMITS.paths),
    })
    .nullable(),
  allowOnly: z
    .array(
      z.object({
        domains: specDomains.min(1),
        addresses: z.array(network).min(1).max(FIREWALL_LIMITS.addresses),
        answer: z.union([z.literal(403), z.literal(404)]),
      }),
    )
    .max(FIREWALL_LIMITS.rules),
  rateLimits: z
    .array(z.object({ domains: specDomains, perSecond, burst }))
    .max(FIREWALL_LIMITS.rules),
  atOnce: z.array(z.object({ domains: specDomains, atOnce })).max(FIREWALL_LIMITS.rules),
  /** Strict mode: every domain gets these limits until then (spec 37.2). */
  strict: z.object({ until: z.string().datetime(), perSecond, atOnce }).nullable(),
});
export type RouterFirewallSpec = z.output<typeof routerFirewallSpecSchema>;

export const EMPTY_ROUTER_FIREWALL: RouterFirewallSpec = {
  proxyRanges: [],
  blocked: [],
  allowed: [],
  scanner: null,
  allowOnly: [],
  rateLimits: [],
  atOnce: [],
  strict: null,
};

/** The runner spec for a published config, with strict mode on until `strictUntil` (if later than now). */
export function routerFirewallSpec(
  config: FirewallConfig,
  strictUntil: Date | null,
  now = new Date(),
): RouterFirewallSpec {
  const on = (kind: FirewallRuleKind) =>
    config.rules.filter((rule) => rule.kind === kind && rule.on);
  const values = (entries: readonly { value: string }[]) => [
    ...new Set(
      entries.map((entry) => canonicalNetwork(entry.value)).filter((v): v is string => v !== null),
    ),
  ];
  const scanner = on("scanner-paths")[0];
  return {
    proxyRanges:
      config.source.kind === "cloudflare"
        ? cloudflareRanges()
        : config.source.kind === "proxy"
          ? values(config.source.ranges.map((value) => ({ value })))
          : [],
    blocked: on("blocked-addresses").length > 0 ? values(config.blocked) : [],
    allowed: values(config.allowed),
    scanner:
      scanner && scanner.paths.length > 0
        ? { domains: scanner.domains, paths: scanner.paths }
        : null,
    allowOnly: on("allow-only")
      .filter((rule) => rule.domains.length > 0 && rule.addresses.length > 0)
      .map((rule) => ({
        domains: rule.domains,
        addresses: values(rule.addresses),
        answer: rule.answer,
      })),
    rateLimits: on("rate-limit").map((rule) => ({
      domains: rule.domains,
      perSecond: rule.perSecond,
      burst: Math.max(rule.burst, rule.perSecond),
    })),
    atOnce: on("at-once").map((rule) => ({ domains: rule.domains, atOnce: rule.atOnce })),
    strict:
      strictUntil && strictUntil.getTime() > now.getTime()
        ? {
            until: strictUntil.toISOString(),
            perSecond: config.strict.perSecond,
            atOnce: config.strict.atOnce,
          }
        : null,
  };
}

export const routerFirewallCommandSchemas = {
  /** Writes nearzero-firewall.yml for this spec and keeps it; the router may restart (proxy ranges). */
  "router-firewall.apply": z.object({ spec: routerFirewallSpecSchema }),
} as const;

export type RouterFirewallCommandKind = keyof typeof routerFirewallCommandSchemas;

export interface RouterFirewallApplied {
  applied: true;
  /** The router restarts to believe a proxy's X-Forwarded-For (or to stop believing it). */
  restarting: boolean;
}

// ---------- The API (docs/api/firewall.md)

/** A server's firewall as the Firewall pages read it. */
export interface FirewallView {
  /** "host" or the server's id. */
  target: string;
  /** Whether this person may save, publish and turn on strict mode (they manage the server). */
  canEdit: boolean;
  published: FirewallConfig;
  /** The saved draft, shared by everyone who may change it; null when there is none. */
  draft: FirewallConfig | null;
  /** Send it back with a change: a newer one means someone else changed the firewall meanwhile. */
  revision: number;
  publishedAt: string | null;
  publishedBy: string | null;
  draftSavedAt: string | null;
  draftSavedBy: string | null;
  /** Strict mode is on until then; null when it is off. */
  strictUntil: string | null;
  /** Published, and the server's runner hasn't applied it yet. */
  applying: boolean;
  /** Why the runner couldn't apply it, the last time it tried. */
  applyError: string | null;
  /**
   * For someone who may see the server but not every app on it (spec 32.23a): by rule id, how
   * many of the domains a rule covers aren't shown to them. Empty for everyone else.
   */
  hiddenDomains: Record<string, number>;
}

const revision = z.number().int().min(0);

export const firewallDraftRequestSchema = z.object({ revision, config: firewallConfigSchema });
export const firewallRevisionRequestSchema = z.object({ revision });
export const firewallStrictRequestSchema = z.object({
  /** How long strict mode stays on; null turns it off. */
  minutes: z
    .number()
    .int()
    .refine(
      (value) => (STRICT_MINUTES as readonly number[]).includes(value),
      "Choose 15 minutes, 1 hour, 6 hours or 24 hours.",
    )
    .nullable(),
});

export const FIREWALL_MESSAGES = {
  saved: "Saved. Publish to apply it on the server.",
  discarded: "Draft discarded.",
  published: "Published. The server's router has it now.",
  /** Published while the server's runner was away: it gets it when it connects. */
  publishedOffline: "Published. The server is offline: its router gets it when it connects.",
  /** Where addresses come from changed: the router restarts with the proxy's ranges. */
  publishedRestarting:
    "Published. The server's router restarts to apply it, so its apps don't answer for a few seconds.",
  offline: "The server is offline: its router gets these rules when it connects.",
  nothingToPublish: "There's nothing to publish: the draft is the same as what the server runs.",
  stale: "Someone else changed this firewall meanwhile. Reload the page to see their changes.",
  strictOn: "Strict mode is on.",
  strictOff: "Strict mode is off.",
  /** The runner of an older Nearzero answers the command "unsupported". */
  oldRunner:
    "This server's runner is older than this Nearzero, so it can't apply Firewall rules yet. It applies them once it is updated.",
} as const;
