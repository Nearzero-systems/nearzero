import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_ROUTER_FIREWALL,
  ROUTER_FIREWALL_FILE,
  type RouterFirewallSpec,
  type RouteSpec,
  routerFirewallSpecSchema,
  routeSpecSchema,
} from "@nearzero/shared";
import { handlerFor } from "../src/commands.ts";
import type { DockerClient } from "../src/docker/client.ts";
import { silentLog } from "../src/log.ts";
import { type EffectiveCertificate, routeRule } from "../src/router/files.ts";
import {
  BLOCKED_PRIORITY,
  firewallFileContents,
  SCANNER_PRIORITY,
  strictOn,
} from "../src/router/firewall.ts";
import { attachRouterFirewall, RouterFirewallRuntime } from "../src/router/firewall-runtime.ts";
import { Router, routerOptions } from "../src/router/router.ts";

/**
 * The Firewall's rules in the router (spec 37.3): nearzero-firewall.yml. Every shape here was
 * also run on the pinned router (traefik:v3.7.18) before it shipped: blocked addresses answer
 * 403 and allowed ones pass, scanner paths 404 on the domains they cover, allow lists refuse
 * everyone else, rate limits and requests at once count per visitor (behind a proxy, by
 * X-Forwarded-For), strict mode, and the console's route untouched by all of them.
 */

const route = (input: Record<string, unknown>): RouteSpec =>
  routeSpecSchema.parse({ upstream: { host: "web-abc123", port: 3000 }, ...input });

const spec = (input: Partial<RouterFirewallSpec>): RouterFirewallSpec =>
  routerFirewallSpecSchema.parse({ ...EMPTY_ROUTER_FIREWALL, ...input });

const certificates = (hosts: string[], mode: EffectiveCertificate["mode"] = "none") =>
  new Map<string, EffectiveCertificate>(
    hosts.map((host) => [
      host,
      mode === "hold" ? { mode: "hold", reason: "requested" } : ({ mode } as EffectiveCertificate),
    ]),
  );

const app = route({ key: "web", hostnames: ["a.example.com", "b.example.com"] });
const api = route({ key: "api", hostnames: ["a.example.com"], path: "/api/" });
const consoleRoute = route({
  key: "console",
  hostnames: ["console.example.com"],
  accessLog: false,
});
const routes = [
  { route: app, certificates: certificates(app.hostnames, "letsencrypt") },
  { route: api, certificates: certificates(api.hostnames, "letsencrypt") },
  { route: consoleRoute, certificates: certificates(consoleRoute.hostnames, "letsencrypt") },
];

/** The lines of one router or middleware in the file, by its name. */
function block(file: string, name: string): string {
  const start = file.indexOf(`    "${name}":`);
  if (start < 0) return "";
  const rest = file.slice(start + 1);
  const end = rest.search(/\n {4}"/);
  return end < 0 ? rest : rest.slice(0, end);
}

describe("the Firewall's file (spec 37.3)", () => {
  test("with nothing on it has comments only: the router refuses an empty http block", () => {
    const file = firewallFileContents(EMPTY_ROUTER_FIREWALL, routes);
    expect(file).toContain("# Written by the Nearzero runner.");
    expect(file.split("\n").filter((line) => line && !line.startsWith("#"))).toEqual([]);
  });

  test("blocked addresses: refused at the highest priority, on apps' domains only, allowed ones left out", () => {
    const file = firewallFileContents(
      spec({ blocked: ["203.0.113.0/24"], allowed: ["203.0.113.7"] }),
      routes,
    );
    const http = block(file, "nearzero-fw-blocked-http");
    expect(http).toContain(
      'rule: "ClientIP(`203.0.113.0/24`) && !ClientIP(`203.0.113.7/32`) && (Host(`a.example.com`) || Host(`b.example.com`))"',
    );
    expect(http).toContain(`priority: ${BLOCKED_PRIORITY}`);
    expect(http).toContain('service: "noop@internal"');
    // A refusal names Nearzero too (spec 10.11).
    expect(http).toContain('middlewares: ["nearzero-server-header", "nearzero-fw-refuse"]');
    expect(block(file, "nearzero-fw-blocked-https")).toContain("tls: {}");
    expect(file).not.toContain("console.example.com");
    // No app router needs a copy: the blocked routers answer before them.
    expect(file).not.toContain('service: "nz-web"');
  });

  test("scanner paths answer 404 on the domains they cover", () => {
    const file = firewallFileContents(
      spec({ scanner: { domains: ["b.example.com"], paths: ["/.env", "/wp-login.php"] } }),
      routes,
    );
    const scanner = block(file, "nearzero-fw-scanner-http");
    expect(scanner).toContain(
      'rule: "(PathPrefix(`/.env`) || PathPrefix(`/wp-login.php`)) && Host(`b.example.com`)"',
    );
    expect(scanner).toContain(`priority: ${SCANNER_PRIORITY}`);
    expect(block(file, "nearzero-fw-not-found")).toContain("rejectStatusCode: 404");
  });

  test("limits copy the app's routers for the domains they cover, keeping certificate, redirect and path order", () => {
    const file = firewallFileContents(
      spec({ rateLimits: [{ domains: ["a.example.com"], perSecond: 5, burst: 10 }] }),
      routes,
    );
    const https = block(file, "nearzero-fw-web-1-direct-https");
    expect(https).toContain('rule: "Host(`a.example.com`)"');
    // Just above the app's own router, which Traefik ranks by its rule's length.
    const webRouter = routeRule(["a.example.com", "b.example.com"], "/").length;
    expect(https).toContain(`priority: ${webRouter + 1}`);
    expect(https).toContain('middlewares: ["nearzero-server-header", "nearzero-fw-rate-1"]');
    expect(https).toContain('service: "nz-web"');
    expect(https).toContain('certResolver: "letsencrypt"');
    expect(block(file, "nearzero-fw-web-1-direct-http")).toContain(
      'middlewares: ["nearzero-server-header", "nearzero-fw-rate-1", "nearzero-redirect-https"]',
    );
    // The apps' routers keep the order Traefik gives them.
    const apiRouter = routeRule(["a.example.com"], "/api/").length;
    expect(block(file, "nearzero-fw-api-1-direct-https")).toContain(`priority: ${apiRouter + 1}`);
    // A router someone wrote in Settings → Router files with a longer rule (by more than 4,
    // which Traefik can't tell apart from a tie) still comes first.
    const theirs = "Host(`a.example.com`) && PathPrefix(`/admin/settings/`)".length;
    expect(theirs).toBeGreaterThan(webRouter + 4);
    for (const line of file.split("\n").filter((text) => text.includes("priority: "))) {
      const priority = Number(line.split("priority: ")[1]);
      if (priority < SCANNER_PRIORITY) expect(priority).toBeLessThan(theirs);
    }
    // b.example.com has no rule: only its own routers serve it.
    expect(file).not.toContain("Host(`b.example.com`)");
    const rate = block(file, "nearzero-fw-rate-1");
    expect(rate).toContain("average: 5");
    expect(rate).toContain("burst: 10");
    expect(rate).toContain("depth: 0");
  });

  test("requests at once count per address: Traefik would group them by host otherwise", () => {
    const file = firewallFileContents(spec({ atOnce: [{ domains: [], atOnce: 7 }] }), routes);
    const once = block(file, "nearzero-fw-once-1");
    expect(once).toContain("amount: 7");
    expect(once).toContain("ipStrategy:");
    expect(once).toContain("depth: 0");
  });

  test("allowed addresses skip the limits but not an allow list", () => {
    const file = firewallFileContents(
      spec({
        allowed: ["198.51.100.4"],
        rateLimits: [{ domains: [], perSecond: 5, burst: 10 }],
        allowOnly: [{ domains: ["b.example.com"], addresses: ["192.0.2.0/24"], answer: 404 }],
      }),
      routes,
    );
    const allowedA = block(file, "nearzero-fw-web-1-allowed-https");
    expect(allowedA).toContain("Host(`a.example.com`) && ClientIP(`198.51.100.4/32`)");
    expect(allowedA).toContain('middlewares: ["nearzero-server-header"]');
    const allowedB = block(file, "nearzero-fw-web-2-allowed-https");
    expect(allowedB).toContain('middlewares: ["nearzero-server-header", "nearzero-fw-allow-1"]');
    expect(block(file, "nearzero-fw-allow-1")).toContain("rejectStatusCode: 404");
  });

  test("behind a proxy, its requests are judged by X-Forwarded-For and everyone else by the connection", () => {
    const file = firewallFileContents(
      spec({
        proxyRanges: ["173.245.48.0/20"],
        blocked: ["203.0.113.128/25"],
        allowed: ["203.0.113.7", "2001:db8::7"],
        rateLimits: [{ domains: [], perSecond: 5, burst: 10 }],
      }),
      routes,
    );
    // The proxy's own connections aren't blocked by address: the visitor they carry is.
    expect(block(file, "nearzero-fw-blocked-http")).toContain("!ClientIP(`173.245.48.0/20`)");
    const viaProxy = block(file, "nearzero-fw-web-1-proxy-https");
    expect(viaProxy).toContain("ClientIP(`173.245.48.0/20`)");
    expect(viaProxy).toContain(
      'middlewares: ["nearzero-server-header", "nearzero-fw-blocked-proxy", "nearzero-fw-rate-1-proxy"]',
    );
    const blocked = block(file, "nearzero-fw-blocked-proxy");
    // Everyone but the blocked range, plus the allowed ones, read from the header.
    expect(blocked).toContain('"203.0.113.0/25"');
    expect(blocked).not.toContain('"203.0.113.128/25"');
    expect(blocked).toContain('"::/0"');
    expect(blocked).toContain('"203.0.113.7/32"');
    expect(blocked).toContain('excludedIPs: ["173.245.48.0/20"]');
    const allowedViaProxy = block(file, "nearzero-fw-web-1-allowed-proxy-https");
    expect(allowedViaProxy).toContain("HeaderRegexp(`X-Forwarded-For`");
    expect(allowedViaProxy).toContain("203\\\\.0\\\\.113\\\\.7|2001:db8::7");
    expect(block(file, "nearzero-fw-rate-1-proxy")).toContain('excludedIPs: ["173.245.48.0/20"]');
  });

  test("strict mode limits every app domain until it ends, and not after", () => {
    const until = new Date(Date.now() + 60_000).toISOString();
    const on = spec({ strict: { until, perSecond: 2, atOnce: 3 } });
    const file = firewallFileContents(on, routes);
    expect(block(file, "nearzero-fw-strict-rate")).toContain("average: 2");
    expect(block(file, "nearzero-fw-strict-once")).toContain("amount: 3");
    expect(file).not.toContain("console.example.com");
    const later = new Date(Date.now() + 120_000);
    expect(strictOn(on, later)).toBe(false);
    expect(firewallFileContents(on, routes, later)).not.toContain("strict");
  });

  test("a proxy's ranges make the router believe X-Forwarded-For from them only", () => {
    const settings = {
      directory: "/x",
      hostDirectory: "/x",
      image: "traefik:v3.7.18",
      acmeEmail: "",
      httpPort: 80,
      httpsPort: 443,
      network: "nearzero-edge",
    };
    const options = routerOptions(settings, {
      accessLog: false,
      http3: false,
      trustedProxies: ["173.245.48.0/20", "2400:cb00::/32"],
    });
    expect(options).toContain(
      "--entrypoints.web.forwardedheaders.trustedips=173.245.48.0/20,2400:cb00::/32",
    );
    expect(options).toContain(
      "--entrypoints.websecure.forwardedheaders.trustedips=173.245.48.0/20,2400:cb00::/32",
    );
    expect(routerOptions(settings, { accessLog: false, http3: false }).join(" ")).not.toContain(
      "forwardedheaders",
    );
  });
});

describe("the router keeps the Firewall's file in step (spec 37.3)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nz-firewall-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const newRouter = () =>
    new Router(
      {} as DockerClient,
      {
        directory: dir,
        hostDirectory: dir,
        image: "traefik:v3.7.18",
        acmeEmail: "",
        httpPort: 80,
        httpsPort: 443,
        network: "nearzero-edge",
      },
      silentLog,
      async () => [],
      async () => [],
    );
  const file = () => readFile(join(dir, ROUTER_FIREWALL_FILE), "utf8").catch(() => null);
  const limited = spec({ rateLimits: [{ domains: [], perSecond: 5, burst: 10 }] });

  test("waits for the routes after a restart, then follows every route change", async () => {
    const router = newRouter();
    await router.setFirewall(limited);
    // Before the control plane gave the routes, an old file is left as it was.
    expect(await file()).toBeNull();
    await router.sync([route({ key: "web", hostnames: ["a.example.com"], certificate: "none" })]);
    expect(await file()).toContain('service: "nz-web"');
    await router.write([route({ key: "two", hostnames: ["c.example.com"], certificate: "none" })]);
    expect(await file()).toContain('service: "nz-two"');
    await router.remove(["two"]);
    expect(await file()).not.toContain("nz-two");
  });

  test("rules sent before the routes are kept, and the command says they wait for them", async () => {
    const router = newRouter();
    const runtime = new RouterFirewallRuntime({ router, log: silentLog, stateDirectory: dir });
    attachRouterFirewall(router, runtime);
    const apply = handlerFor("router-firewall.apply");
    const context = { router, log: silentLog } as unknown as Parameters<typeof apply>[1];
    await expect(apply({ spec: limited }, context)).rejects.toThrow("waiting for its routes");
    expect(await file()).toBeNull();
    await router.sync([route({ key: "web", hostnames: ["a.example.com"], certificate: "none" })]);
    expect(await file()).toContain('service: "nz-web"');
    expect(await apply({ spec: limited }, context)).toEqual({ applied: true, restarting: false });
    runtime.stop();
  });

  test("a changed file is put back by the next check", async () => {
    const router = newRouter();
    await router.setFirewall(limited);
    await router.sync([route({ key: "web", hostnames: ["a.example.com"], certificate: "none" })]);
    const wanted = await file();
    await writeFile(join(dir, ROUTER_FIREWALL_FILE), "# edited by hand\n");
    await router.files.prepare();
    expect(await file()).toBe(wanted);
  });

  test("a proxy is believed before its rules arrive, and its rules go before it stops being believed", async () => {
    const order: string[] = [];
    const fake = {
      trustedProxies: [] as readonly string[],
      async ensure() {
        order.push(`ensure:${fake.trustedProxies.join(",")}`);
      },
      async setFirewall(next: RouterFirewallSpec) {
        order.push(`file:${next.proxyRanges.join(",")}`);
      },
      async refreshFirewall() {},
    };
    const runtime = new RouterFirewallRuntime({
      router: fake as unknown as Router,
      log: silentLog,
      stateDirectory: dir,
    });
    expect(await runtime.apply(spec({ proxyRanges: ["173.245.48.0/20"] }))).toEqual({
      applied: true,
      restarting: true,
    });
    expect(await runtime.apply(spec({ proxyRanges: ["173.245.48.0/20"] }))).toEqual({
      applied: true,
      restarting: false,
    });
    await runtime.apply(spec({}));
    expect(order).toEqual([
      "ensure:173.245.48.0/20",
      "file:173.245.48.0/20",
      "file:173.245.48.0/20",
      "file:",
      "ensure:",
    ]);
    // Saved for a restart, and read back before the router's first check.
    const again = { ...fake, trustedProxies: [] as readonly string[] };
    const reloaded = new RouterFirewallRuntime({
      router: again as unknown as Router,
      log: silentLog,
      stateDirectory: dir,
    });
    await runtime.apply(spec({ proxyRanges: ["173.245.48.0/20"] }));
    await reloaded.load();
    expect(again.trustedProxies).toEqual(["173.245.48.0/20"]);
    runtime.stop();
    reloaded.stop();
  });

  test("a restart that fails leaves the router believing what it did, and the rules unsent", async () => {
    const order: string[] = [];
    const fake = {
      trustedProxies: [] as readonly string[],
      routesSynced: true,
      async ensure() {
        order.push(`ensure:${fake.trustedProxies.join(",")}`);
        throw new Error("Docker isn't answering");
      },
      async setFirewall(next: RouterFirewallSpec) {
        order.push(`file:${next.proxyRanges.join(",")}`);
      },
      async refreshFirewall() {},
    };
    const runtime = new RouterFirewallRuntime({
      router: fake as unknown as Router,
      log: silentLog,
      stateDirectory: dir,
    });
    await expect(runtime.apply(spec({ proxyRanges: ["173.245.48.0/20"] }))).rejects.toThrow(
      "Docker isn't answering",
    );
    expect(order).toEqual(["ensure:173.245.48.0/20"]);
    expect(fake.trustedProxies).toEqual([]);
    // Nothing saved: a restarted runner doesn't believe the proxy either.
    expect(await readFile(join(dir, "router-firewall.json"), "utf8").catch(() => null)).toBeNull();
    runtime.stop();
  });

  test("visitors Docker hands over from its network's gateway (IPv6) aren't limited as one", async () => {
    const containers = new Map<
      string,
      { Config: Record<string, unknown>; State: { Running: boolean } }
    >();
    const docker = {
      findNetwork: async () => ({
        Name: "nearzero-edge",
        IPAM: { Config: [{ Subnet: "172.18.0.0/16", Gateway: "172.18.0.1" }] },
      }),
      findVolume: async () => ({ Name: "certificates" }),
      imageExists: async () => true,
      findContainer: async (name: string) => containers.get(name) ?? null,
      inspectContainer: async (name: string) => containers.get(name),
      createContainer: async (name: string, config: Record<string, unknown>) => {
        containers.set(name, { Config: config, State: { Running: false } });
      },
      startContainer: async (name: string) => {
        const container = containers.get(name);
        if (container) container.State.Running = true;
      },
      stopContainer: async () => {},
      removeContainer: async (name: string) => {
        containers.delete(name);
      },
      waitContainer: async () => ({ StatusCode: 0 }),
      call: async () => {},
    } as unknown as DockerClient;
    const router = new Router(
      docker,
      {
        directory: dir,
        hostDirectory: dir,
        image: "traefik:v3.7.18",
        acmeEmail: "",
        httpPort: 80,
        httpsPort: 443,
        network: "nearzero-edge",
      },
      silentLog,
      async () => [],
      async () => [],
    );
    await router.ensure();
    await router.setFirewall(limited);
    await router.sync([route({ key: "web", hostnames: ["a.example.com"], certificate: "none" })]);
    const written = await file();
    expect(written).toContain("Host(`a.example.com`) && ClientIP(`172.18.0.1/32`)");
    // Its own router names Nearzero in the Server header and has no limit.
    expect(block(written ?? "", "nearzero-fw-web-1-allowed-http")).toContain(
      'middlewares: ["nearzero-server-header"]',
    );
  }, 20_000);
});
