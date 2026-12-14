import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  defaultFirewallConfig,
  FIREWALL_MESSAGES,
  type FirewallConfig,
  type RouterFirewallSpec,
} from "@nearzero/shared";
import { FakeRunner } from "./support/fake-runner.ts";
import { HIDDEN, type HiddenBeside, hiddenBeside } from "./support/hidden-beside.ts";

/**
 * Infrastructure → Firewall (spec 37.2, 37.3): a server's firewall is kept as what it runs
 * (published) and a draft. Saving checks the revision the page started from; Publish sends the
 * whole published firewall to the server's runner as `router-firewall.apply`, now if it is
 * connected and when it connects otherwise; strict mode applies at once. Mia may see Nolimit
 * but not manage it, so she reads its firewall and changes nothing.
 */

setDefaultTimeout(120_000);

let w: HiddenBeside;
let path: string;

beforeAll(async () => {
  w = await hiddenBeside();
  path = `/servers/${w.nolimit}/firewall`;
}, 180_000);

afterAll(async () => {
  runner?.disconnect();
  w?.harness.services.runners.stop();
  await w?.harness.drop();
}, 60_000);

const withScanner = (): FirewallConfig => {
  const config = defaultFirewallConfig();
  for (const rule of config.rules) if (rule.kind === "scanner-paths") rule.on = true;
  config.blocked.push({ value: "203.0.113.9", note: "Scanner" });
  return config;
};

/** Nolimit's runner, once connected: it keeps every firewall it is sent. */
let runner: FakeRunner | null = null;
const applied: RouterFirewallSpec[] = [];
let answer: () => unknown = () => ({ applied: true, restarting: false });

async function connectNolimit() {
  runner = await FakeRunner.connect(w.harness.test.db, w.harness.services.runners, w.nolimit);
  runner.extraHandlers.set("router-firewall.apply", async (params) => {
    applied.push(params.spec as RouterFirewallSpec);
    return answer();
  });
}

describe("a server's Firewall (spec 37.2, 37.3)", () => {
  test("starts as the default, which everyone who sees the server may read", async () => {
    const owner = await w.owner.get(path);
    expect(owner.status).toBe(200);
    expect(owner.body.firewall).toMatchObject({
      target: w.nolimit,
      canEdit: true,
      draft: null,
      revision: 0,
      publishedAt: null,
      strictUntil: null,
      applying: false,
    });
    expect(owner.body.firewall.published).toEqual(defaultFirewallConfig());
    const mia = await w.mia.get(path);
    expect(mia.status).toBe(200);
    expect(mia.body.firewall.canEdit).toBe(false);
  });

  test("only people who manage the server change it", async () => {
    for (const [method, url, body] of [
      ["PUT", `${path}/draft`, { revision: 0, config: withScanner() }],
      ["DELETE", `${path}/draft`, { revision: 0 }],
      ["POST", `${path}/publish`, { revision: 0 }],
      ["POST", `${path}/strict`, { minutes: 15 }],
    ] as const) {
      const reply = await w.mia.request(method, url, body);
      expect(reply.status, `${method} ${url}`).toBe(403);
    }
    expect((await w.owner.get(path)).body.firewall.revision).toBe(0);
  });

  test("a draft is saved against the revision it started from, and checked", async () => {
    const saved = await w.owner.put(`${path}/draft`, { revision: 0, config: withScanner() });
    expect(saved.status).toBe(200);
    expect(saved.body.message).toBe(FIREWALL_MESSAGES.saved);
    expect(saved.body.firewall.revision).toBe(1);
    expect(saved.body.firewall.draft).toEqual(withScanner());
    expect(saved.body.firewall.draftSavedBy).toBeTruthy();
    // Someone saving from the page they had before this one is told to reload.
    const stale = await w.ada.put(`${path}/draft`, {
      revision: 0,
      config: defaultFirewallConfig(),
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe(FIREWALL_MESSAGES.stale);
    // What the router can't do is refused.
    const bad = withScanner();
    for (const rule of bad.rules) if (rule.kind === "ip-address") rule.on = false;
    const refused = await w.owner.put(`${path}/draft`, { revision: 1, config: bad });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("built in and always on");
    // A draft saved back to what is published is no draft.
    const back = await w.owner.put(`${path}/draft`, {
      revision: 1,
      config: defaultFirewallConfig(),
    });
    expect(back.body.firewall.draft).toBeNull();
    const again = await w.owner.put(`${path}/draft`, { revision: 2, config: withScanner() });
    expect(again.body.firewall.revision).toBe(3);
  });

  test("published while the server is offline, it reaches the runner when it connects", async () => {
    const published = await w.owner.post(`${path}/publish`, { revision: 3 });
    expect(published.status).toBe(200);
    expect(published.body.message).toBe(FIREWALL_MESSAGES.publishedOffline);
    expect(published.body.firewall).toMatchObject({
      draft: null,
      applying: true,
      applyError: FIREWALL_MESSAGES.offline,
    });
    expect(published.body.firewall.published).toEqual(withScanner());
    expect(published.body.firewall.publishedBy).toBeTruthy();
    const audit = await w.harness.test.db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", "firewall.published")
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(audit.details)).toContain("203.0.113.9");

    await connectNolimit();
    {
      const deadline = Date.now() + 10_000;
      while (applied.length === 0 && Date.now() < deadline) await Bun.sleep(25);
      expect(applied).toHaveLength(1);
      expect(applied[0]?.blocked).toEqual(["203.0.113.9/32"]);
      expect(applied[0]?.scanner?.paths).toContain("/.env");
      expect(applied[0]?.strict).toBeNull();
      // Settled: nothing is waiting.
      let view = (await w.owner.get(path)).body.firewall;
      while (view.applying && Date.now() < deadline) {
        await Bun.sleep(25);
        view = (await w.owner.get(path)).body.firewall;
      }
      expect(view).toMatchObject({ applying: false, applyError: null });

      // Nothing to publish is said so.
      const nothing = await w.owner.post(`${path}/publish`, { revision: view.revision });
      expect(nothing.status).toBe(400);
      expect(nothing.body.error.message).toBe(FIREWALL_MESSAGES.nothingToPublish);
    }
  });

  test("published to a connected runner, and strict mode at once, on and off", async () => {
    {
      applied.length = 0;
      const revision = (await w.owner.get(path)).body.firewall.revision as number;
      const behindCloudflare = withScanner();
      behindCloudflare.source = { kind: "cloudflare", ranges: [] };
      await w.owner.put(`${path}/draft`, { revision, config: behindCloudflare });
      const published = await w.owner.post(`${path}/publish`, { revision: revision + 1 });
      // A new proxy restarts the router, which may carry this very request: the answer
      // doesn't wait for it.
      expect(published.body.message).toBe(FIREWALL_MESSAGES.publishedRestarting);
      expect(published.body.restarting).toBe(true);
      const deadline = Date.now() + 10_000;
      let view = (await w.owner.get(path)).body.firewall;
      while (view.applying && Date.now() < deadline) {
        await Bun.sleep(25);
        view = (await w.owner.get(path)).body.firewall;
      }
      expect(view).toMatchObject({ applying: false, applyError: null });
      expect(applied.at(-1)?.proxyRanges).toContain("173.245.48.0/20");
      expect(applied.at(-1)?.proxyRanges).toContain("2606:4700::/32");

      const on = await w.owner.post(`${path}/strict`, { minutes: 15 });
      expect(on.status).toBe(200);
      expect(on.body.message).toBe(FIREWALL_MESSAGES.strictOn);
      const until = Date.parse(on.body.firewall.strictUntil);
      expect(until - Date.now()).toBeGreaterThan(14 * 60_000);
      expect(applied.at(-1)?.strict).toMatchObject({ perSecond: 5, atOnce: 10 });
      // Strict mode doesn't need Publish and leaves a draft alone.
      expect(on.body.firewall.draft).toBeNull();
      const off = await w.owner.post(`${path}/strict`, { minutes: null });
      expect(off.body.message).toBe(FIREWALL_MESSAGES.strictOff);
      expect(off.body.firewall.strictUntil).toBeNull();
      expect(applied.at(-1)?.strict).toBeNull();
      expect((await w.owner.post(`${path}/strict`, { minutes: 7 })).status).toBe(400);
    }
  });

  test("a runner from before the Firewall says why its rules wait", async () => {
    answer = () => {
      throw Object.assign(new Error("Unknown command router-firewall.apply"), {
        code: "unsupported",
      });
    };
    try {
      const current = (await w.owner.get(path)).body.firewall;
      // Still behind Cloudflare, so nothing restarts and Publish waits for the runner's answer.
      const config = structuredClone(current.published) as FirewallConfig;
      config.allowed.push({ value: "198.51.100.4", note: "Office" });
      await w.owner.put(`${path}/draft`, { revision: current.revision, config });
      const published = await w.owner.post(`${path}/publish`, {
        revision: current.revision + 1,
      });
      expect(published.status).toBe(200);
      expect(published.body.restarting).toBe(false);
      expect(published.body.firewall.applyError).toBe(FIREWALL_MESSAGES.oldRunner);
      expect(published.body.message).toContain(FIREWALL_MESSAGES.oldRunner);
    } finally {
      answer = () => ({ applied: true, restarting: false });
    }
  });

  test("someone who sees the server but not every app on it sees only their apps' domains (32.23a)", async () => {
    for (const [label, service] of [
      ["alphaweb", w.alphaweb],
      ["zuluweb", w.zuluweb],
    ] as const) {
      await w.harness.test.db
        .insertInto("hostname")
        .values({
          workspace_id: w.workspaceId,
          host: `${label}.example.net`,
          source: "own",
          service_id: service,
          target: w.nolimit,
          dns: null as never,
        })
        .execute();
    }
    const limited = defaultFirewallConfig();
    for (const rule of limited.rules) {
      if (rule.kind === "rate-limit") {
        rule.on = true;
        rule.domains = ["alphaweb.example.net", "zuluweb.example.net"];
      }
    }
    const revision = (await w.owner.get(path)).body.firewall.revision as number;
    await w.owner.put(`${path}/draft`, { revision, config: limited });
    await w.owner.post(`${path}/publish`, { revision: revision + 1 });

    const owner = (await w.owner.get(path)).body.firewall;
    const ownerRate = owner.published.rules.find(
      (rule: { kind: string }) => rule.kind === "rate-limit",
    );
    expect(ownerRate.domains).toEqual(["alphaweb.example.net", "zuluweb.example.net"]);
    const mia = await w.mia.get(path);
    expect(JSON.stringify(mia.body)).not.toMatch(HIDDEN);
    const miaRate = mia.body.firewall.published.rules.find(
      (rule: { kind: string }) => rule.kind === "rate-limit",
    );
    expect(miaRate.domains).toEqual(["alphaweb.example.net"]);
    // The rule's other domain is counted, so it doesn't read as every domain.
    expect(mia.body.firewall.hiddenDomains).toEqual({ [miaRate.id]: 1 });
    expect(owner.hiddenDomains).toEqual({});

    // Nor does the router's copy of the rules show her the others.
    runner?.extraHandlers.set("router.files", async () => ({
      files: [
        { name: "nearzero-middlewares.yml", contents: "http:\n  middlewares: {}\n" },
        { name: "nearzero-firewall.yml", contents: "# Host(`zuluweb.example.net`)\n" },
      ],
      mainSettings: null,
    }));
    const files = await w.mia.get(`/servers/${w.nolimit}/router-files`);
    expect(files.status).toBe(200);
    expect(files.body.files.map((file: { name: string }) => file.name)).toEqual([
      "nearzero-middlewares.yml",
    ]);
    const all = await w.owner.get(`/servers/${w.nolimit}/router-files`);
    expect(all.body.files.map((file: { name: string }) => file.name)).toContain(
      "nearzero-firewall.yml",
    );
  });

  test("a draft is discarded whole", async () => {
    const revision = (await w.owner.get(path)).body.firewall.revision as number;
    await w.owner.put(`${path}/draft`, { revision, config: defaultFirewallConfig() });
    const before = (await w.owner.get(path)).body.firewall;
    expect(before.draft).not.toBeNull();
    const discarded = await w.owner.request("DELETE", `${path}/draft`, {
      revision: before.revision,
    });
    expect(discarded.status).toBe(200);
    expect(discarded.body.message).toBe(FIREWALL_MESSAGES.discarded);
    expect(discarded.body.firewall.draft).toBeNull();
  });
});
