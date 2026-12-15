import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defaultFirewallConfig, type FirewallView } from "@nearzero/shared";
import {
  addressMatches,
  appliesTo,
  draftChanges,
  draftChangesText,
  firewallChecks,
  firewallState,
  inList,
  isAddressOrRange,
  NO_COUNTS_NOTE,
  ruleToConfig,
  whatHappens,
} from "../src/lib/firewall.ts";

const read = (path: string) => readFileSync(resolve(import.meta.dir, "../src", path), "utf8");

/** A server's firewall as the API answers before anyone changed it. */
function freshView(overrides: Partial<FirewallView> = {}): FirewallView {
  return {
    target: "web-2",
    canEdit: true,
    published: defaultFirewallConfig(),
    draft: null,
    revision: 0,
    publishedAt: null,
    publishedBy: null,
    draftSavedAt: null,
    draftSavedBy: null,
    strictUntil: null,
    applying: false,
    applyError: null,
    hiddenDomains: {},
    ...overrides,
  };
}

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
    const state = firewallState("web-2", freshView());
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

describe("the Firewall keeps its rules (spec 37.2)", () => {
  test("the pages edit the draft and the bar counts what it changes", () => {
    const draft = defaultFirewallConfig();
    const scanner = draft.rules.find((rule) => rule.kind === "scanner-paths");
    if (scanner) scanner.on = true;
    draft.blocked.push({ value: "203.0.113.9", note: "Scanner" });
    draft.source = { kind: "cloudflare", ranges: [] };
    const view = freshView({ draft });
    const state = firewallState("web-2", view);
    expect(state.draft.find((rule) => rule.kind === "scanner-paths")?.on).toBe(true);
    expect(state.published.find((rule) => rule.kind === "scanner-paths")?.on).toBe(false);
    expect(state.blocked).toEqual([{ value: "203.0.113.9", note: "Scanner" }]);
    const parts = draftChanges(view.published, draft);
    expect(parts).toEqual([
      "Scanner paths was edited",
      "1 address blocked",
      "where addresses come from changed",
    ]);
    expect(draftChangesText(parts)).toEqual({
      count: "3 unpublished changes",
      sentence:
        "Scanner paths was edited, 1 address blocked, and where addresses come from changed.",
    });
    expect(draftChanges(view.published, view.published)).toEqual([]);
  });

  test("a rule's domains someone may not see are counted, not read as every domain (32.23a)", () => {
    const config = defaultFirewallConfig();
    const rate = config.rules.find((rule) => rule.kind === "rate-limit");
    if (rate) rate.domains = ["shop.example.com"];
    const state = firewallState(
      "web-2",
      freshView({ published: config, canEdit: false, hiddenDomains: { "rate-limit": 2 } }),
    );
    const shown = state.draft.find((rule) => rule.kind === "rate-limit");
    expect(shown && appliesTo(shown)).toBe("shop.example.com and 2 other domains");
    const blocked = state.draft.find((rule) => rule.kind === "blocked-addresses");
    expect(blocked && appliesTo(blocked)).toBe("Every domain");
    if (shown) shown.domains = [];
    expect(shown && appliesTo(shown)).toBe("2 other domains");
    // What is saved never carries the count.
    expect(shown && "hiddenDomains" in ruleToConfig(shown)).toBe(false);
  });

  test("Firewall and an app's Previews are in a production build", () => {
    const nav = read("components/shell/nav-items.ts");
    expect(nav).not.toContain("SHOW_UNFINISHED");
    expect(nav).toContain('key: "firewall"');
    expect(read("lib/firewall-page.ts")).not.toContain("SHOW_UNFINISHED");
    const service =
      "pages/[workspace]/dashboard/projects/[project]/[environment]/services/[service]";
    expect(read(`${service}/[...tab].astro`)).not.toContain("SHOW_UNFINISHED");
    expect(read(`${service}/previews/[number].astro`)).not.toContain("SHOW_UNFINISHED");
  });

  test("controls say why they are off: no right to change, or not available (countries)", () => {
    const lib = read("lib/firewall.ts");
    expect(lib).toContain(
      'export const NO_EDIT = "Only people who manage this server can change its firewall.";',
    );
    for (const page of [
      "pages/[workspace]/dashboard/firewall/addresses.astro",
      "pages/[workspace]/dashboard/firewall/settings.astro",
      "pages/[workspace]/dashboard/firewall/rules.astro",
      "components/firewall/FirewallFrame.astro",
      "components/firewall/RuleEditor.astro",
    ]) {
      expect(read(page), page).not.toContain("NOT_AVAILABLE}");
    }
  });
});
