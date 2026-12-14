import { describe, expect, test } from "bun:test";
import {
  addressPattern,
  canonicalNetwork,
  cloudflareRanges,
  complementOf,
  defaultFirewallConfig,
  defaultRule,
  type FirewallConfig,
  firewallConfigSchema,
  type Network,
  networkText,
  parseNetwork,
  routerFirewallSpec,
} from "../src/index.ts";

/** The Firewall's addresses and rules (spec 37.2, 37.3). */

const net = (text: string) => parseNetwork(text) as Network;

/** Changes the rules of one kind. */
function setRule(
  config: FirewallConfig,
  kind: string,
  change: (rule: FirewallConfig["rules"][number]) => void,
) {
  for (const rule of config.rules) if (rule.kind === kind) change(rule);
}

function inside(address: string, network: Network): boolean {
  const one = net(address);
  if (one.version !== network.version) return false;
  const width = network.version === 4 ? 32 : 128;
  const shift = BigInt(width - network.bits);
  return one.start >> shift === network.start >> shift;
}

describe("addresses and ranges", () => {
  test("one spelling for each, IPv4 inside IPv6 as IPv4, zones and junk refused", () => {
    expect(canonicalNetwork("192.0.2.9/24")).toBe("192.0.2.0/24");
    expect(canonicalNetwork("192.0.2.9")).toBe("192.0.2.9/32");
    expect(canonicalNetwork("::ffff:192.0.2.10")).toBe("192.0.2.10/32");
    expect(canonicalNetwork("2001:DB8:0:0:1:0:0:1")).toBe("2001:db8::1:0:0:1/128");
    expect(canonicalNetwork("2001:db8::/32")).toBe("2001:db8::/32");
    for (const bad of [
      "fe80::1%eth0",
      "1.2.3",
      "192.0.2.0/33",
      "192.0.02.1",
      "[::1]",
      "",
      "a/b/c",
    ]) {
      expect(parseNetwork(bad), bad).toBeNull();
    }
  });

  test("everyone but some ranges is exactly every other address", () => {
    const removed = [net("203.0.113.128/25"), net("198.51.100.7"), net("2001:db8::/48")];
    const v4 = complementOf(removed, 4);
    const v6 = complementOf(removed, 6);
    const covered = (address: string) =>
      [...v4, ...v6].filter((range) => inside(address, range)).length;
    for (const address of ["203.0.113.128", "203.0.113.255", "198.51.100.7", "2001:db8::5"]) {
      expect(covered(address), address).toBe(0);
    }
    for (const address of [
      "203.0.113.0",
      "203.0.113.127",
      "198.51.100.6",
      "198.51.100.8",
      "0.0.0.0",
      "255.255.255.255",
      "2001:db8:1::1",
      "::1",
    ]) {
      expect(covered(address), address).toBe(1);
    }
    expect(complementOf([], 4).map(networkText)).toEqual(["0.0.0.0/0"]);
    expect(complementOf([net("0.0.0.0/0")], 4)).toEqual([]);
  });

  test("the pattern an allowed address has in X-Forwarded-For", () => {
    const range = new RegExp(`^${addressPattern(net("198.51.100.0/25"))}$`);
    expect(range.test("198.51.100.100")).toBe(true);
    expect(range.test("198.51.100.200")).toBe(false);
    expect(range.test("192.0.2.1")).toBe(false);
    expect(addressPattern(net("2001:db8::7"))).toBe("2001:db8::7");
    expect(addressPattern(net("2001:db8::/32"))).toBeNull();
  });

  test("Cloudflare's ranges, both kinds", () => {
    const ranges = cloudflareRanges();
    expect(ranges).toContain("173.245.48.0/20");
    expect(ranges).toContain("2606:4700::/32");
    expect(ranges.every((range) => parseNetwork(range) !== null)).toBe(true);
  });
});

describe("a server's firewall as Nearzero keeps it", () => {
  const withRule = (change: (config: FirewallConfig) => void) => {
    const config = defaultFirewallConfig();
    change(config);
    return firewallConfigSchema.safeParse(config);
  };

  test("the default is valid: the built in rule and blocked addresses on, the rest off", () => {
    const config = defaultFirewallConfig();
    expect(firewallConfigSchema.safeParse(config).success).toBe(true);
    expect(config.rules.filter((rule) => rule.on).map((rule) => rule.kind)).toEqual([
      "blocked-addresses",
      "ip-address",
    ]);
  });

  test("refuses what the router can't do or would lock everyone out", () => {
    const messages = (result: ReturnType<typeof withRule>) =>
      result.success ? [] : result.error.issues.map((issue) => issue.message);
    expect(
      messages(
        withRule((c) =>
          setRule(c, "ip-address", (rule) => {
            rule.on = false;
          }),
        ),
      ),
    ).toContain("Requests to the IP address is built in and always on.");
    expect(
      messages(
        withRule((c) =>
          setRule(c, "blocked-countries", (rule) => {
            rule.on = true;
          }),
        ),
      ),
    ).toContain("Blocked countries isn't available yet.");
    expect(
      messages(
        withRule((c) =>
          setRule(c, "allow-only", (rule) => {
            rule.on = true;
          }),
        ),
      ),
    ).toEqual([
      "Allow only some addresses: pick at least one domain.",
      "Allow only some addresses: add at least one address, or everyone is refused.",
    ]);
    expect(
      messages(withRule((c) => c.rules.push(defaultRule("scanner-paths", "second")))),
    ).toContain("There can be only one scanner-paths rule.");
    expect(
      messages(
        withRule((c) =>
          c.blocked.push({ value: "192.0.2.1", note: "" }, { value: "192.0.2.1/32", note: "" }),
        ),
      ),
    ).toContain("192.0.2.1/32 is in the list twice.");
    expect(messages(withRule((c) => (c.source = { kind: "proxy", ranges: [] })))).toContain(
      "Add the proxy's address ranges, or the header can't be believed from anyone.",
    );
    expect(
      messages(
        withRule((c) =>
          setRule(c, "scanner-paths", (rule) => {
            rule.paths = ["/a`b"];
          }),
        ),
      ),
    ).toContain("A path starts with / and has no spaces or quotes.");
  });

  test("what a runner gets: only rules that are on, lists in one spelling, strict mode until it ends", () => {
    const config = defaultFirewallConfig();
    config.blocked.push({ value: "192.0.2.9", note: "" });
    config.allowed.push({ value: "::ffff:198.51.100.4", note: "Office" });
    config.source = { kind: "cloudflare", ranges: [] };
    const scanner = config.rules.find((rule) => rule.kind === "scanner-paths");
    if (scanner) scanner.on = true;
    const now = new Date("2026-12-15T10:00:00Z");
    const spec = routerFirewallSpec(config, new Date("2026-12-15T11:00:00Z"), now);
    expect(spec.blocked).toEqual(["192.0.2.9/32"]);
    expect(spec.allowed).toEqual(["198.51.100.4/32"]);
    expect(spec.proxyRanges).toEqual(cloudflareRanges());
    expect(spec.scanner?.paths).toContain("/.env");
    expect(spec.rateLimits).toEqual([]);
    expect(spec.strict).toEqual({ until: "2026-12-15T11:00:00.000Z", perSecond: 5, atOnce: 10 });
    expect(routerFirewallSpec(config, new Date("2026-12-15T09:00:00Z"), now).strict).toBeNull();
    // Blocked addresses switched off: the list stays, the router gets none.
    setRule(config, "blocked-addresses", (rule) => {
      rule.on = false;
    });
    expect(routerFirewallSpec(config, null, now).blocked).toEqual([]);
  });
});
