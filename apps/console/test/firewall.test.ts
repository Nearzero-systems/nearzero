import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defaultFirewallConfig, type FirewallView } from "@nearzero/shared";
import {
  addressMatches,
  appliesTo,
  canDelete,
  draftChanges,
  draftChangesText,
  firewallChecks,
  firewallState,
  inList,
  isAddressOrRange,
  NO_COUNTS_NOTE,
  ruleCode,
  ruleRowHtml,
  ruleSentence,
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

describe("Traffic, a tab of its own (spec 44.6)", () => {
  const pages = "pages/[workspace]/dashboard/firewall";

  test("Traffic follows Overview in the tabs", () => {
    expect(read("lib/routes.ts")).toContain(
      '{ key: "overview", label: "Overview", path: "" },\n  { key: "traffic", label: "Traffic", path: "traffic" },',
    );
  });

  test("Traffic has the figures, the chart, the range and the tables; Overview keeps the checks", () => {
    const traffic = read(`${pages}/traffic.astro`);
    for (const part of [
      'firewallPage(Astro, "traffic")',
      "Stopped most by",
      "Most stopped addresses",
      "Most refused paths",
      "Stopped on each server",
      'title="No traffic counts yet"',
      'page.href("traffic", { server: keepServer, range:',
    ]) {
      expect(traffic).toContain(part);
    }
    expect(traffic).not.toContain('page.href("overview"');
    const overview = read(`${pages}/index.astro`);
    expect(overview).toContain("How requests are checked");
    expect(overview).toContain('href={page.href("traffic")}>Traffic</a> has them over time.');
    for (const moved of ["Most stopped addresses", "FIREWALL_RANGES", "No traffic counts yet"]) {
      expect(overview).not.toContain(moved);
    }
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

describe("the Rules page reads in plain words (spec 37.2)", () => {
  test("each rule says what it does, on which domains, and the code it answers", () => {
    const config = defaultFirewallConfig();
    const rate = config.rules.find((rule) => rule.kind === "rate-limit");
    if (rate) rate.on = true;
    const state = firewallState("web-2", freshView({ draft: config }));
    const rule = (kind: string) => {
      const found = state.draft.find((item) => item.kind === kind);
      if (!found) throw new Error(`no ${kind} rule`);
      return found;
    };
    expect(ruleSentence(rule("blocked-addresses"), [], null)).toBe(
      "Refuses the addresses you block, before any other rule. None are blocked yet.",
    );
    expect(
      ruleSentence(rule("blocked-addresses"), [{ value: "203.0.113.9", note: "" }], null),
    ).toBe("Refuses 1 blocked address on every domain, before any other rule.");
    expect(ruleSentence(rule("ip-address"), [], "192.0.2.10")).toContain(
      "Refuses requests sent to 192.0.2.10 instead of a domain",
    );
    expect(ruleSentence(rule("ip-address"), [], null)).toContain("the server's own address");
    const limit = rule("rate-limit");
    expect(ruleSentence(limit, [], null)).toBe(
      `Each address gets ${limit.perSecond} requests a second, in bursts of up to ${limit.burst}, on every domain. More get 429 Too Many Requests.`,
    );
    expect(ruleCode(rule("blocked-addresses"))).toBe(403);
    expect(ruleCode(rule("scanner-paths"))).toBe(404);
    expect(ruleCode(limit)).toBe(429);
    // Only the kinds New rule adds can be deleted; one of each other kind is kept.
    expect(canDelete({ kind: "rate-limit" })).toBe(true);
    expect(canDelete({ kind: "allow-only" })).toBe(true);
    expect(canDelete({ kind: "blocked-addresses" })).toBe(false);
    expect(canDelete({ kind: "ip-address" })).toBe(false);
  });

  test("a rule's row has its switch and a menu, with Delete rule apart and in red", () => {
    const state = firewallState("web-2", freshView());
    const limit = state.draft.find((rule) => rule.kind === "rate-limit");
    if (!limit) throw new Error("no rate limit rule");
    const options = { editable: true, blocked: [], serverAddress: null };
    const row = ruleRowHtml(limit, 6, options);
    expect(row).toContain(`data-fw-toggle="${limit.id}"`);
    expect(row).toContain(`data-fw-edit="${limit.id}"`);
    expect(row).toContain(`popovertarget="nz-fw-rule-menu-${limit.id}"`);
    expect(row).toMatch(
      /<hr class="nz-menu-sep" \/><button[^>]*nz-menu-item--danger[^>]*data-fw-delete=/,
    );
    expect(row).toContain('data-code="429"');
    // No counts yet: no column of dashes.
    expect(row).not.toContain("nz-fw-rule-count");
    // Without the right to change it, Delete rule says why it is off.
    expect(ruleRowHtml(limit, 6, { ...options, editable: false })).not.toContain("data-fw-delete");
    // The built in rule has no switch and nothing to edit or delete.
    const ip = state.draft.find((rule) => rule.kind === "ip-address");
    if (!ip) throw new Error("no IP address rule");
    const builtIn = ruleRowHtml(ip, 3, options);
    expect(builtIn).toContain("Always on");
    expect(builtIn).not.toContain("data-fw-toggle");
    expect(builtIn).not.toContain("popovertarget");
  });

  test("the overview's checks say which are on, and link to where each is set", () => {
    const checks = firewallChecks(firewallState("web-2", freshView()));
    expect(checks.map((check) => check.name)).toEqual([
      "Blocked addresses",
      "IP address requests",
      "Allow lists",
      "Scanner paths",
      "Rate limit",
      "Your apps",
    ]);
    expect(checks.map((check) => check.state)).toEqual([
      "on",
      "always",
      "off",
      "off",
      "off",
      "end",
    ]);
    expect(checks.map((check) => check.section)).toEqual([
      "addresses",
      "rules",
      "rules",
      "rules",
      "rules",
      null,
    ]);
  });
});
