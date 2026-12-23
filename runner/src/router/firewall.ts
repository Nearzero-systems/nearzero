import {
  addressPattern,
  complementOf,
  type Network,
  networkText,
  parseNetwork,
  type RouterFirewallSpec,
  type RouteSpec,
} from "@nearzero/shared";
import {
  type EffectiveCertificate,
  REDIRECT_MIDDLEWARE,
  routeRule,
  SERVER_HEADER_MIDDLEWARE,
} from "./files.ts";

/**
 * The Firewall's rules as the router's configuration (spec 37.3): `nearzero-firewall.yml`, one
 * file the runner writes whole, so the router never sees half a change.
 *
 * The router (Traefik v3.7, checked on the pinned version) has no deny list, and its `ClientIP`
 * matcher reads only the connection, so:
 * - **Blocked addresses**: routers at the highest priority, matching the addresses (`ClientIP`)
 *   on the apps' domains, answer 403. Allowed addresses are left out of them.
 * - **Scanner paths**: routers just below, matching the paths on the domains they cover, answer
 *   404.
 * - **Allow only, rate limits, requests at once and strict mode** are middlewares, so they need
 *   the app's own router: for each domain they cover, this file has a copy of the app's routers
 *   ("twins") with the same rule, service and certificate, carrying the middlewares. A twin's
 *   priority is just above its own app router's (Traefik gives a router the length of its rule),
 *   by 1 to 4, so the apps' routers keep their order and a longer router someone wrote in
 *   Settings → Router files still comes first, as it did before. The app's route file is never
 *   touched, and a domain no rule covers keeps only its own routers.
 * - **Allowed addresses** get their own twins, above the others, without the limits.
 * - **A proxy in front**: requests from its ranges get twins of their own, above the others,
 *   whose middlewares read the visitor from X-Forwarded-For (the router believes the header only
 *   from those ranges, router.ts). Blocked addresses behind the proxy are an allow list of every
 *   other address. Everyone else is judged by the connection, as without a proxy.
 *
 * Every router here names Nearzero in the Server header, as the apps' own do (spec 10.11): first
 * in the chain, so a refusal carries it too.
 *
 * The console's own routes (those kept out of the request log) are never filtered, so a mistake
 * can't lock anyone out of Nearzero.
 */

const HEADER = "# Written by the Nearzero runner. Changes here are replaced on the next sync.\n";

/** Above every router of an app or a person (whose priority is its rule's length). */
export const BLOCKED_PRIORITY = 1_000_000_000;
export const SCANNER_PRIORITY = 900_000_000;

const REFUSE = "nearzero-fw-refuse";
const NOT_FOUND = "nearzero-fw-not-found";
const BLOCKED_BEHIND_PROXY = "nearzero-fw-blocked-proxy";

export interface FirewallRoute {
  route: RouteSpec;
  certificates: ReadonlyMap<string, EffectiveCertificate>;
}

/** A YAML string; JSON's quoting is valid YAML. */
function q(value: string): string {
  return JSON.stringify(value);
}

function list(values: readonly string[]): string {
  return `[${values.map(q).join(", ")}]`;
}

function any(clauses: readonly string[]): string {
  return clauses.length === 1 ? (clauses[0] as string) : `(${clauses.join(" || ")})`;
}

function clientIPs(networks: readonly string[]): string {
  return any(networks.map((network) => `ClientIP(\`${network}\`)`));
}

function hosts(hostnames: readonly string[]): string {
  return any(hostnames.map((host) => `Host(\`${host}\`)`));
}

function networks(values: readonly string[]): Network[] {
  return values.flatMap((value) => parseNetwork(value) ?? []);
}

type Variant = "direct" | "allowed" | "proxy" | "allowed-proxy";
/**
 * Added to the app router's priority. For one request every route of a domain has the same
 * variants matching, so the longest route still wins, and among its variants the highest.
 */
const VARIANT_RANK: Record<Variant, number> = {
  direct: 1,
  allowed: 2,
  proxy: 3,
  "allowed-proxy": 4,
};

/** Whether the strict mode in the spec is on at `now`. */
export function strictOn(spec: RouterFirewallSpec, now: Date): boolean {
  return spec.strict !== null && Date.parse(spec.strict.until) > now.getTime();
}

/** When strict mode ends, for a timer; null when it is off. */
export function strictEndsAt(spec: RouterFirewallSpec, now: Date): Date | null {
  return strictOn(spec, now) && spec.strict ? new Date(spec.strict.until) : null;
}

/** Whether the spec asks anything of the router (an empty one leaves a file with nothing in it). */
export function firewallIsEmpty(spec: RouterFirewallSpec, now: Date): boolean {
  return (
    spec.blocked.length === 0 &&
    spec.scanner === null &&
    spec.allowOnly.length === 0 &&
    spec.rateLimits.length === 0 &&
    spec.atOnce.length === 0 &&
    !strictOn(spec, now)
  );
}

export function firewallFileContents(
  spec: RouterFirewallSpec,
  routes: readonly FirewallRoute[],
  now = new Date(),
): string {
  const apps = routes
    .filter((entry) => entry.route.accessLog !== false)
    .sort((a, b) => a.route.key.localeCompare(b.route.key));
  const appHosts = [...new Set(apps.flatMap((entry) => entry.route.hostnames))].sort();
  const covers = (domains: readonly string[], host: string) =>
    domains.length === 0 || domains.includes(host);
  const proxy = spec.proxyRanges.length > 0;
  const strict = strictOn(spec, now) ? spec.strict : null;

  const routers: string[] = [];
  const middlewares: string[] = [];
  const used = new Set<string>();
  const router = (name: string, lines: string[]) => routers.push(`    ${q(name)}:`, ...lines);
  const middleware = (name: string, lines: string[]) => {
    if (used.has(name)) return;
    used.add(name);
    middlewares.push(`    ${q(name)}:`, ...lines);
  };
  const excluded = proxy
    ? ["        ipStrategy:", `          excludedIPs: ${list(spec.proxyRanges)}`]
    : [];
  // Per visitor: behind a proxy its X-Forwarded-For; otherwise the connection. Traefik groups
  // requests at once by host unless told otherwise, so the address is always named.
  const perVisitor = (viaProxy: boolean) => [
    "        sourceCriterion:",
    "          ipStrategy:",
    ...(viaProxy
      ? [`            excludedIPs: ${list(spec.proxyRanges)}`]
      : ["            depth: 0"]),
  ];

  // The answers. No client ever connects from 0.0.0.0, so these refuse everyone they see.
  const refuse = (name: string, status: 403 | 404) =>
    middleware(name, [
      "      ipAllowList:",
      `        sourceRange: ${list(["0.0.0.0/32"])}`,
      ...(status === 404 ? ["        rejectStatusCode: 404"] : []),
    ]);

  const entryRouters = (name: string, rule: string, priority: number, middlewareName: string) => {
    for (const [suffix, entryPoint, tls] of [
      ["http", "web", []],
      ["https", "websecure", ["      tls: {}"]],
    ] as const) {
      router(`${name}-${suffix}`, [
        `      rule: ${q(rule)}`,
        `      entryPoints: [${q(entryPoint)}]`,
        `      priority: ${priority}`,
        `      middlewares: ${list([SERVER_HEADER_MIDDLEWARE, middlewareName])}`,
        `      service: ${q("noop@internal")}`,
        ...tls,
      ]);
    }
  };

  // ---- Blocked addresses: refused before anything else, on the apps' domains.
  if (spec.blocked.length > 0 && appHosts.length > 0) {
    refuse(REFUSE, 403);
    const clauses = [clientIPs(spec.blocked)];
    if (spec.allowed.length > 0) clauses.push(`!${clientIPs(spec.allowed)}`);
    // Behind a proxy, the proxy's own connections are judged by the visitor they carry (below).
    if (proxy) clauses.push(`!${clientIPs(spec.proxyRanges)}`);
    clauses.push(hosts(appHosts));
    entryRouters("nearzero-fw-blocked", clauses.join(" && "), BLOCKED_PRIORITY, REFUSE);
  }

  // ---- Scanner paths: 404 before any app sees them.
  const scanned = spec.scanner
    ? appHosts.filter((host) => covers(spec.scanner?.domains ?? [], host))
    : [];
  if (spec.scanner && scanned.length > 0) {
    refuse(NOT_FOUND, 404);
    const paths = any(spec.scanner.paths.map((path) => `PathPrefix(\`${path}\`)`));
    entryRouters(
      "nearzero-fw-scanner",
      `${paths} && ${hosts(scanned)}`,
      SCANNER_PRIORITY,
      NOT_FOUND,
    );
  }

  // ---- The middlewares each domain gets, by who is asking.
  const allowPatterns = networks(spec.allowed)
    .map(addressPattern)
    .filter((pattern): pattern is string => pattern !== null);
  if (proxy && spec.blocked.length > 0) {
    const blocked = networks(spec.blocked);
    const sourceRange = [
      ...complementOf(blocked, 4).map(networkText),
      ...complementOf(blocked, 6).map(networkText),
      ...spec.allowed,
    ];
    middleware(BLOCKED_BEHIND_PROXY, [
      "      ipAllowList:",
      `        sourceRange: ${list(sourceRange.length > 0 ? sourceRange : ["0.0.0.0/32"])}`,
      ...excluded,
    ]);
  }
  const chainFor = (host: string, variant: Variant): string[] => {
    const viaProxy = variant === "proxy" || variant === "allowed-proxy";
    const limited = variant === "direct" || variant === "proxy";
    const tag = viaProxy ? "-proxy" : "";
    const chain: string[] = [];
    if (variant === "proxy" && spec.blocked.length > 0) chain.push(BLOCKED_BEHIND_PROXY);
    spec.allowOnly.forEach((rule, index) => {
      if (!covers(rule.domains, host)) return;
      const name = `nearzero-fw-allow-${index + 1}${tag}`;
      middleware(name, [
        "      ipAllowList:",
        `        sourceRange: ${list(rule.addresses)}`,
        ...(rule.answer === 404 ? ["        rejectStatusCode: 404"] : []),
        ...(viaProxy ? excluded : []),
      ]);
      chain.push(name);
    });
    if (!limited) return chain;
    spec.rateLimits.forEach((rule, index) => {
      if (!covers(rule.domains, host)) return;
      const name = `nearzero-fw-rate-${index + 1}${tag}`;
      middleware(name, [
        "      rateLimit:",
        `        average: ${rule.perSecond}`,
        `        burst: ${rule.burst}`,
        "        period: 1s",
        ...perVisitor(viaProxy),
      ]);
      chain.push(name);
    });
    spec.atOnce.forEach((rule, index) => {
      if (!covers(rule.domains, host)) return;
      const name = `nearzero-fw-once-${index + 1}${tag}`;
      middleware(name, [
        "      inFlightReq:",
        `        amount: ${rule.atOnce}`,
        ...perVisitor(viaProxy),
      ]);
      chain.push(name);
    });
    if (strict) {
      const rate = `nearzero-fw-strict-rate${tag}`;
      const once = `nearzero-fw-strict-once${tag}`;
      middleware(rate, [
        "      rateLimit:",
        `        average: ${strict.perSecond}`,
        `        burst: ${strict.perSecond}`,
        "        period: 1s",
        ...perVisitor(viaProxy),
      ]);
      middleware(once, [
        "      inFlightReq:",
        `        amount: ${strict.atOnce}`,
        ...perVisitor(viaProxy),
      ]);
      chain.push(rate, once);
    }
    return chain;
  };

  // ---- Twins of the apps' routers for the domains with something to do.
  for (const { route, certificates } of apps) {
    const groups = new Map<
      string,
      { mode: EffectiveCertificate["mode"]; hosts: string[]; chains: Map<Variant, string[]> }
    >();
    for (const host of route.hostnames) {
      const mode = certificates.get(host)?.mode ?? "none";
      const chains = new Map<Variant, string[]>();
      const direct = chainFor(host, "direct");
      if (direct.length > 0) {
        chains.set("direct", direct);
        const allowed = chainFor(host, "allowed");
        if (spec.allowed.length > 0 && allowed.join() !== direct.join())
          chains.set("allowed", allowed);
      }
      if (proxy) {
        const viaProxy = chainFor(host, "proxy");
        if (viaProxy.length > 0) {
          chains.set("proxy", viaProxy);
          const allowed = chainFor(host, "allowed-proxy");
          if (allowPatterns.length > 0 && allowed.join() !== viaProxy.join())
            chains.set("allowed-proxy", allowed);
        }
      }
      if (chains.size === 0) continue;
      const key = `${mode}|${[...chains].map(([variant, chain]) => `${variant}:${chain.join(",")}`).join(";")}`;
      const group = groups.get(key);
      if (group) group.hosts.push(host);
      else groups.set(key, { mode, hosts: [host], chains });
    }
    let number = 0;
    for (const group of groups.values()) {
      number++;
      const base = routeRule(group.hosts, route.path);
      // The app's router for these hosts names every host of the route with the same
      // certificate (files.ts), and Traefik ranks it by that rule's length.
      const own = routeRule(
        route.hostnames.filter((host) => (certificates.get(host)?.mode ?? "none") === group.mode),
        route.path,
      ).length;
      for (const [variant, chain] of group.chains) {
        const extra =
          variant === "allowed"
            ? ` && ${clientIPs(spec.allowed)}`
            : variant === "proxy"
              ? ` && ${clientIPs(spec.proxyRanges)}`
              : variant === "allowed-proxy"
                ? ` && ${clientIPs(spec.proxyRanges)} && HeaderRegexp(\`X-Forwarded-For\`, \`(?i)(?:^|,)\\s*(?:${allowPatterns.join("|")})\\s*$\`)`
                : "";
        // routeRule already brackets several hosts, so more clauses join with && as they are.
        const rule = `${base}${extra}`;
        const priority = own + VARIANT_RANK[variant];
        const name = `nearzero-fw-${route.key}-${number}-${variant}`;
        const twin = (
          suffix: string,
          entryPoint: string,
          extraMiddlewares: string[],
          tls: string[],
        ) => {
          const all = [SERVER_HEADER_MIDDLEWARE, ...chain, ...extraMiddlewares];
          router(`${name}-${suffix}`, [
            `      rule: ${q(rule)}`,
            `      entryPoints: [${q(entryPoint)}]`,
            `      priority: ${priority}`,
            `      middlewares: ${list(all)}`,
            `      service: ${q(`nz-${route.key}`)}`,
            ...tls,
          ]);
        };
        if (group.mode === "letsencrypt") {
          twin(
            "https",
            "websecure",
            [],
            ["      tls:", `        certResolver: ${q("letsencrypt")}`],
          );
          twin("http", "web", [REDIRECT_MIDDLEWARE], []);
        } else if (group.mode === "custom") {
          twin("https", "websecure", [], ["      tls: {}"]);
          twin("http", "web", [REDIRECT_MIDDLEWARE], []);
        } else if (group.mode === "hold") {
          twin("https", "websecure", [], ["      tls: {}"]);
          twin("http", "web", [], []);
        } else {
          twin("http", "web", [], []);
        }
      }
    }
  }

  const lines = [HEADER.trimEnd(), "# The Firewall's published rules (Infrastructure → Firewall)."];
  if (routers.length === 0 && middlewares.length === 0) {
    // Comments only: the router refuses an empty "http:" and, with it, every file in the folder.
    lines.push("# Nothing to apply: no rule is on for a domain on this server.");
  } else {
    lines.push("http:");
    if (routers.length > 0) lines.push("  routers:", ...routers);
    if (middlewares.length > 0) lines.push("  middlewares:", ...middlewares);
  }
  return `${lines.join("\n")}\n`;
}
