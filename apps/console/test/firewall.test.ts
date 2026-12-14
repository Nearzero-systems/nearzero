import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  addressMatches,
  firewallChecks,
  firewallState,
  inList,
  isAddressOrRange,
  NO_COUNTS_NOTE,
  whatHappens,
} from "../src/lib/firewall.ts";

const read = (path: string) => readFileSync(resolve(import.meta.dir, "../src", path), "utf8");

describe("addresses and ranges on the Firewall pages (spec 37.2)", () => {
  test("IPv4 addresses and ranges", () => {
    for (const good of ["192.0.2.10", "198.51.100.0/24", "203.0.113.7/32", "0.0.0.0/0"]) {
      expect(isAddressOrRange(good), good).toBe(true);
    }
    for (const bad of [
      "192.0.2",
      "192.0.2.256",
      "198.51.100.0/33",
      "198.51.100.0/24/1",
      "a.b.c.d",
    ]) {
      expect(isAddressOrRange(bad), bad).toBe(false);
    }
    expect(addressMatches("198.51.100.24", "198.51.100.0/24")).toBe(true);
    expect(addressMatches("203.0.113.24", "198.51.100.0/24")).toBe(false);
    expect(addressMatches("192.0.2.10", "192.0.2.10")).toBe(true);
    expect(addressMatches("192.0.2.11", "192.0.2.10")).toBe(false);
  });

  test("IPv6 addresses and ranges, in any case", () => {
    for (const good of [
      "2001:db8::5",
      "2001:DB8::/32",
      "::1",
      "::",
      "fe80::/10",
      "2001:db8:0:0:0:0:0:1",
      "1:2:3:4:5:6:7::",
      "::ffff:192.0.2.10",
      "::ffff:198.51.100.0/120",
    ]) {
      expect(isAddressOrRange(good), good).toBe(true);
    }
    for (const bad of [
      "1::2::3",
      ":::1",
      "2001:db8::/129",
      "2001:db8:0:0:0:0:0:0:1",
      "2001:db8:0:0:0:0:1",
      "12345::1",
      "fe80::1%eth0",
      "::ffff:192.0.2.256",
      "192.0.2.10::",
    ]) {
      expect(isAddressOrRange(bad), bad).toBe(false);
    }
    expect(addressMatches("2001:db8::5", "2001:db8::/32")).toBe(true);
    expect(addressMatches("2001:db8::5", "2001:DB8::/32")).toBe(true);
    expect(addressMatches("2001:DB8::5", "2001:db8::5")).toBe(true);
    expect(addressMatches("2001:db9::5", "2001:db8::/32")).toBe(false);
    expect(addressMatches("2001:db8:0:0:0:0:0:5", "2001:db8::5")).toBe(true);
    expect(addressMatches("2001:db8::6", "2001:db8::5")).toBe(false);
  });

  test("an IPv4 address written as IPv6 is that IPv4 address", () => {
    expect(addressMatches("::ffff:198.51.100.24", "198.51.100.0/24")).toBe(true);
    expect(addressMatches("198.51.100.24", "::ffff:198.51.100.0/120")).toBe(true);
    expect(addressMatches("::FFFF:192.0.2.10", "192.0.2.10")).toBe(true);
    // An IPv4 range never takes in a plain IPv6 address.
    expect(addressMatches("2001:db8::5", "0.0.0.0/0")).toBe(false);
  });

  test("malformed entries match nothing", () => {
    expect(addressMatches("2001:db8::5", "1::2::3")).toBe(false);
    expect(addressMatches("192.0.2.10", "192.0.2.10/40")).toBe(false);
    expect(inList("2001:db8::5", [{ value: "2001:db8::/32", note: "Office" }])).toBe(true);
    expect(inList("", [{ value: "0.0.0.0/0", note: "" }])).toBe(false);
  });
});

describe("what the Firewall pages say (spec 37.2, 37.3)", () => {
  test("blocked addresses are refused by the router with 403, not dropped by a packet filter", () => {
    const state = firewallState("web-2");
    const blocked = state.draft.find((rule) => rule.kind === "blocked-addresses");
    expect(blocked && whatHappens(blocked)).toBe("403 Forbidden, before any other rule");
    expect(firewallChecks(state)[0]).toMatchObject({
      name: "Blocked addresses",
      sub: "None yet, checked first",
      verb: "refused",
    });
    const pages = [
      read("lib/firewall.ts"),
      read("pages/[workspace]/dashboard/firewall/addresses.astro"),
      read("pages/[workspace]/dashboard/firewall/rules.astro"),
      read("components/firewall/RuleEditor.astro"),
    ].join("\n");
    expect(pages).not.toContain("packet filter");
  });

  test("the counts note doesn't tell people to turn on request logs that may be on", () => {
    expect(NO_COUNTS_NOTE).not.toContain("once request logs are on");
    expect(read("pages/[workspace]/dashboard/firewall/rules.astro")).not.toContain(
      "once request logs are on",
    );
  });

  test("no rule is said to shut anyone out of the console, which is never filtered", () => {
    const client = read("client/firewall.ts");
    expect(client).not.toContain("shuts you out of the console");
    expect(client).toContain("You keep access to the console");
  });

  test("on the Nearzero host the domains are named as this workspace's", () => {
    expect(read("lib/firewall-page.ts")).toContain("domainsInWorkspace: server?.host === true");
    expect(read("pages/[workspace]/dashboard/firewall/index.astro")).toContain(
      '" in this workspace"',
    );
  });
});
