import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  checkStatusSlug,
  downMs,
  duplicateHostnameMessage,
  overallText,
  overallTone,
  parseAccessLine,
  type RequestEntry,
  STATUS_CAUSES,
  STATUS_PAGE_TEXT,
  statusCheckAgent,
  statusDays,
  uptimePercent,
} from "@nearzero/shared";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { HOST_TARGET } from "../src/runners/hub.ts";
import { SecretBox } from "../src/security/secret-box.ts";
import { defaultObjects } from "../src/services.ts";
import {
  checkAll,
  noAnswerCause,
  type ProbeOutcome,
  probe,
  runnerResult,
  runStatusChecks,
} from "../src/status-page/checks.ts";
import { ownStatusCheck, statusCheckMark } from "../src/status-page/mark.ts";
import { statusRouteKey } from "../src/status-page/page.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * The status page (spec 47): its rules, its settings for owners and admins only, the published
 * page by address name and by its own domain, the checks every minute (two downs in a row start
 * downtime from the first, an up ends it, a minute with no answers from two servers has no
 * data), the notifications once per start and end, and status checks left out of Analytics.
 */

setDefaultTimeout(120_000);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const HOST_IP = "203.0.113.10";

/** DNS that answers nothing, so no test asks the real one. */
const noDns: DnsLookup = {
  async resolve4(name) {
    throw new LookupError("not_found", `${name} doesn't exist`);
  },
  async resolve6() {
    throw new LookupError("no_data", "none");
  },
  async resolveCname() {
    throw new LookupError("no_data", "none");
  },
  async resolveNs() {
    throw new LookupError("no_data", "none");
  },
  async soaSerialAt() {
    throw new LookupError("failed", "no answer");
  },
};

describe("rules (47.1, 47.2)", () => {
  test("address names", () => {
    expect(checkStatusSlug("acme")).toEqual({ ok: true, slug: "acme" });
    expect(checkStatusSlug(" Acme-2 ")).toEqual({ ok: true, slug: "acme-2" });
    for (const bad of ["ab", "-acme", "acme-", "acme--x", "acme corp", "a".repeat(41)]) {
      expect(checkStatusSlug(bad)).toEqual({ ok: false });
    }
  });

  test("uptime counts only the time that was checked, rounded down", () => {
    const now = Date.UTC(2026, 11, 23, 12);
    expect(uptimePercent({ firstCheckedAt: null, downtimes: [], gaps: [] }, now)).toBeNull();
    const first = now - 10 * DAY;
    const half = uptimePercent(
      {
        firstCheckedAt: first,
        downtimes: [{ from: now - 5 * DAY, to: null, cause: STATUS_CAUSES.timeout }],
        gaps: [],
      },
      now,
    );
    expect(half).toBe(50);
    // 1 minute down in 10 days: 99.993...%, shown as 99.99, never rounded up to 100.
    const minute = uptimePercent(
      {
        firstCheckedAt: first,
        downtimes: [{ from: now - DAY, to: now - DAY + MINUTE, cause: STATUS_CAUSES.timeout }],
        gaps: [],
      },
      now,
    );
    expect(minute).toBe(99.99);
    // A gap with no data counts neither way.
    const gapped = uptimePercent(
      {
        firstCheckedAt: first,
        downtimes: [{ from: now - 2 * DAY, to: now - DAY, cause: STATUS_CAUSES.timeout }],
        gaps: [{ from: now - 6 * DAY, to: now - 2 * DAY }],
      },
      now,
    );
    expect(gapped).toBe(83.33);
  });

  test("days are local days, and downtime across midnight counts on both", () => {
    const now = new Date(2026, 11, 23, 12, 0).getTime();
    const midnight = new Date(2026, 11, 23, 0, 0).getTime();
    const days = statusDays(
      {
        // Checked from the start of Dec 21: Dec 20 has no data.
        firstCheckedAt: new Date(2026, 11, 21, 0, 0).getTime(),
        downtimes: [
          { from: midnight - 10 * MINUTE, to: midnight + 5 * MINUTE, cause: STATUS_CAUSES.timeout },
        ],
        gaps: [],
      },
      now,
      4,
    );
    expect(days.map((day) => day.tone)).toEqual(["nodata", "up", "minor", "minor"]);
    expect(days[2]?.label).toBe("Dec 22: down 10 minutes");
    expect(days[3]?.label).toBe("Dec 23: down 5 minutes");
    expect(days[0]?.label).toBe("Dec 20: no data");
    expect(days[1]?.label).toBe("Dec 21: no downtime");
  });

  test("status checks stay out of Analytics", () => {
    const line = (agent: string) =>
      JSON.stringify({
        ClientHost: "192.0.2.7",
        DownstreamStatus: 200,
        Duration: 3_000_000,
        RequestHost: "shop.example.com",
        RequestMethod: "GET",
        RequestPath: "/",
        StartUTC: new Date().toISOString(),
        "request_User-Agent": agent,
      });
    const services = { secrets: new SecretBox("an install secret for this test") };
    const own = (agent: string) =>
      ownStatusCheck(services)(parseAccessLine(line(agent), "r1") as RequestEntry);
    const mark = statusCheckMark(services, "shop.example.com");
    expect(own(statusCheckAgent("1.4.7", mark))).toBe(true);
    expect(own("Mozilla/5.0")).toBe(false);
    // Only the check knows the host's mark: a visitor can't stay out of Analytics by its name.
    expect(own("Nearzero-Status/1.4.7 (+https://nearzero.dev)")).toBe(false);
    expect(own(statusCheckAgent("1.4.7", statusCheckMark(services, "other.example.com")))).toBe(
      false,
    );
  });

  test("a stretch nobody checked inside downtime isn't downtime", () => {
    const HOUR = 60 * 60_000;
    const now = Date.now();
    const service = {
      firstCheckedAt: now - 10 * HOUR,
      // Down for 5 hours, of which nobody looked for 4.
      downtimes: [{ from: now - 6 * HOUR, to: now - 1 * HOUR, cause: "Answered 502" }],
      gaps: [{ from: now - 5.5 * HOUR, to: now - 1.5 * HOUR }],
    };
    expect(downMs(service, now - 24 * HOUR, now, now)).toBe(1 * HOUR);
    // 6 hours were checked, 1 of them down.
    expect(uptimePercent(service, now)).toBe(83.33);
  });

  test("a day with no checks at all is grey, though a downtime spans it", () => {
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const now = noon.getTime();
    const at = (back: number, hour: number) => {
      const day = new Date(now);
      day.setDate(day.getDate() - back);
      day.setHours(hour, 0, 0, 0);
      return day.getTime();
    };
    const days = statusDays(
      {
        firstCheckedAt: at(3, 0),
        downtimes: [{ from: at(2, 22), to: at(0, 1), cause: "Connection refused" }],
        gaps: [{ from: at(2, 23), to: at(0, 0) }],
      },
      now,
      4,
    );
    expect(days.map((day) => day.tone)).toEqual(["up", "major", "nodata", "major"]);
  });

  test("the overall line never says all is up while some have no data", () => {
    const of = (...states: ("up" | "down" | "nodata")[]) => states.map((state) => ({ state }));
    expect(overallText(of("up", "up"))).toBe("All services are up");
    expect(overallText(of("up", "nodata"))).toBe("No data for 1 service");
    expect(overallText(of("up", "nodata", "nodata"))).toBe("No data for 2 services");
    expect(overallTone(of("up", "nodata"))).toBe("nodata");
    expect(overallText(of("nodata", "down"))).toBe("1 service is down");
    expect(overallText(of("nodata"))).toBe("No data yet");
  });
});

describe("one check (47.4)", () => {
  test("an address: below 500 is up, 5xx is down, no answer says why", async () => {
    let status = 200;
    let agent = "";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        agent = request.headers.get("user-agent") ?? "";
        if (status === 0) return new Promise<Response>(() => {});
        return new Response("hi", {
          status,
          headers: status === 301 ? { location: "http://127.0.0.1:1/" } : {},
        });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}/`;
      expect(await probe(url, "m4rk")).toEqual({ answered: true, status: 200 });
      expect(agent).toMatch(/^Nearzero-Status\/\S+ \(\+https:\/\/nearzero\.dev; m4rk\)$/);
      // Redirects aren't followed: a 301 is an answer.
      status = 301;
      expect(await probe(url, "m4rk")).toEqual({ answered: true, status: 301 });
      status = 404;
      expect(await probe(url, "m4rk")).toEqual({ answered: true, status: 404 });
      status = 503;
      const down = await probe(url, "m4rk");
      expect(down).toEqual({ answered: true, status: 503 });
      status = 0;
      expect(await probe(url, "m4rk", 300)).toEqual({
        answered: false,
        cause: STATUS_CAUSES.timeout,
      });
    } finally {
      server.stop(true);
    }
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = closed.port;
    closed.stop(true);
    expect(await probe(`http://127.0.0.1:${port}/`, "m4rk")).toEqual({
      answered: false,
      cause: STATUS_CAUSES.refused,
    });
    // Bun calls a name that doesn't resolve a refused connection; the page says which it was.
    expect(await probe("http://no-such-app.invalid/", "m4rk")).toEqual({
      answered: false,
      cause: STATUS_CAUSES.dns,
    });
  });

  test("a certificate for other names is a certificate problem, though it lists DNS names", () => {
    expect(
      noAnswerCause({
        code: "ERR_TLS_CERT_ALTNAME_INVALID",
        message:
          "Hostname/IP does not match certificate's altnames: Host: a.example.com. is not in the cert's altnames: DNS:b.example.com",
      }),
    ).toBe(STATUS_CAUSES.certificate);
  });

  test("no address: what the runner last reported", () => {
    const container = (state: string, status: string, service = "svc") => ({
      id: "c1",
      name: "c1",
      image: "redis:8",
      state,
      status,
      labels: { "dev.nearzero.service": service },
      createdAt: 0,
    });
    const runners = (online: boolean, containers: ReturnType<typeof container>[] | null) => ({
      isOnline: () => online,
      state: () => (containers ? ({ containers } as never) : null),
    });
    expect(runnerResult(runners(false, []), "svc", "s1")).toEqual({ state: "nodata", cause: null });
    expect(runnerResult(runners(true, null), "svc", "s1")).toEqual({
      state: "nodata",
      cause: null,
    });
    expect(runnerResult(runners(true, [container("running", "Up 2 hours")]), "svc", "s1")).toEqual({
      state: "up",
      cause: null,
    });
    expect(
      runnerResult(runners(true, [container("running", "Up 2 hours (unhealthy)")]), "svc", "s1"),
    ).toEqual({ state: "down", cause: STATUS_CAUSES.unhealthy });
    expect(runnerResult(runners(true, [container("exited", "Exited (1)")]), "svc", "s1")).toEqual({
      state: "down",
      cause: STATUS_CAUSES.notRunning,
    });
    expect(
      runnerResult(
        runners(true, [container("running", "Up"), container("restarting", "Restarting")]),
        "svc",
        "s1",
      ),
    ).toEqual({ state: "down", cause: STATUS_CAUSES.notRunning });
    // A Compose stack with one container that stopped with an error is down; one that ran to its
    // end (a migration) is done. An app's older stopped container means nothing.
    const stack = (status: string) =>
      runners(true, [container("running", "Up 2 hours"), container("exited", status)]);
    expect(runnerResult(stack("Exited (1) 3 minutes ago"), "svc", "s1", "compose")).toEqual({
      state: "down",
      cause: STATUS_CAUSES.notRunning,
    });
    expect(runnerResult(stack("Exited (0) 3 minutes ago"), "svc", "s1", "compose").state).toBe(
      "up",
    );
    expect(runnerResult(stack("Exited (1) 3 minutes ago"), "svc", "s1").state).toBe("up");
    expect(runnerResult(runners(true, [container("running", "Up", "other")]), "svc", "s1")).toEqual(
      { state: "down", cause: STATUS_CAUSES.notRunning },
    );
  });
});

describe("the page, its checks and its notifications", () => {
  let h: Harness;
  let runner: FakeRunner;
  let owner: Browser;
  let workspaceId = "";
  let web = "";
  let api = "";
  let db = "";

  beforeAll(async () => {
    h = await createHarness({
      instanceEmail: INSTANCE_RESEND,
      consoleUrl: "https://console.example.com",
      extra: {
        objects: defaultObjects(),
        hostPublicIPv4: HOST_IP,
        domains: { managementHostname: null, dns: noDns, sleep: async () => {} },
      },
    });
    runner = await FakeRunner.connect(h.test.db, h.services.runners, null);
  }, 300_000);

  afterAll(async () => {
    h.services.runners.stop();
    await h.drop();
  }, 300_000);

  beforeEach(async () => {
    await h.reset();
    if (!h.services.runners.isOnline(HOST_TARGET)) await runner.reconnect();
    runner.routes.clear();
    // Routes aren't the workspace's rows: a reset leaves them.
    await h.test.db.deleteFrom("router_route").execute();
    owner = await setUpNamedOwner(h);
    workspaceId = (await owner.get("/workspace")).body.workspace.id;
    const project = await makeProject(owner, "storefront", ["production"]);
    const environmentId = project.environments.production as string;
    web = (await makeService(owner, environmentId, { kind: "redis", name: "web" })).service.id;
    api = (await makeService(owner, environmentId, { kind: "redis", name: "api" })).service.id;
    db = (await makeService(owner, environmentId, { kind: "redis", name: "cache" })).service.id;
    await h.test.db
      .updateTable("service")
      .set({ status: "running" })
      .where("id", "in", [web, api])
      .execute();
    for (const [service, host] of [
      [web, "web.example.org"],
      [api, "api.example.org"],
    ] as const) {
      await h.test.db
        .insertInto("hostname")
        .values({
          workspace_id: workspaceId,
          host,
          source: "own",
          service_id: service,
          target: HOST_TARGET,
          dns: null as never,
        })
        .execute();
    }
  });

  async function onPage(...ids: string[]) {
    const reply = await owner.put("/status-page/services", {
      services: ids.map((serviceId) => ({ serviceId, label: null })),
    });
    expect(reply.status).toBe(200);
    return reply.body;
  }

  test("owners get a page named for the workspace; members are refused", async () => {
    const reply = await owner.get("/status-page");
    expect(reply.status).toBe(200);
    expect(reply.body.page).toMatchObject({
      title: "Acme Inc.",
      published: false,
      base: "https://console.example.com/status/",
    });
    expect(reply.body.page.slug).toBe("acme-inc");
    expect(reply.body.page.url).toBe(`https://console.example.com/status/${reply.body.page.slug}`);
    expect(reply.body.services).toEqual([]);
    // Every environment's services, each with its project and environment.
    const offered = reply.body.available as { serviceId: string; environmentName: string }[];
    expect(
      offered
        .filter((item) => item.environmentName === "production")
        .map((item) => item.serviceId)
        .sort(),
    ).toEqual([web, api, db].sort());

    const member = await addMember(h, owner, "member@example.com");
    for (const call of [
      member.get("/status-page"),
      member.put("/status-page", { published: true }),
      member.put("/status-page/services", { services: [] }),
      member.put("/status-page/domain", { hostname: "status.example.org" }),
    ]) {
      const refused = await call;
      expect(refused.status).toBe(403);
    }
    const shown = await member.get("/workspace");
    expect(shown.body.can.statusPage).toBe(false);
    expect((await owner.get("/workspace")).body.can.statusPage).toBe(true);
  });

  test("services in order with labels; what each check asks", async () => {
    const view = await onPage(api, web, db);
    expect(view.services.map((item: { name: string }) => item.name)).toEqual([
      "api",
      "web",
      "cache",
    ]);
    expect(view.services.map((item: { checks: string }) => item.checks)).toEqual([
      "Checks https://api.example.org",
      "Checks https://web.example.org",
      "Checked once it's deployed",
    ]);
    // What's on the page isn't offered again.
    const offered = (view.available as { serviceId: string }[]).map((item) => item.serviceId);
    for (const id of [web, api, db]) expect(offered).not.toContain(id);
    const labelled = await owner.put("/status-page/services", {
      services: [
        { serviceId: web, label: "Website" },
        { serviceId: api, label: "  " },
      ],
    });
    expect(labelled.status).toBe(200);
    expect(
      labelled.body.services.map((item: { name: string; label: string | null }) => [
        item.name,
        item.label,
      ]),
    ).toEqual([
      ["web", "Website"],
      ["api", null],
    ]);
    const tooLong = await owner.put("/status-page/services", {
      services: [{ serviceId: web, label: "x".repeat(61) }],
    });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.message).toBe(STATUS_PAGE_TEXT.labelTooLong);
    const unknown = await owner.put("/status-page/services", {
      services: [{ serviceId: "0f1d5845-68aa-4c2e-9b1a-2f3c4d5e6f70", label: null }],
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.message).toBe(STATUS_PAGE_TEXT.unknownService);
  });

  test("published by address name; unpublished is a 404, the same as none", async () => {
    await onPage(web);
    const slug = (await owner.get("/status-page")).body.page.slug as string;
    const visitor = h.browser();
    expect((await visitor.get(`/public/status/${slug}`)).status).toBe(404);
    expect((await visitor.get("/public/status/nobody-here")).status).toBe(404);

    const bad = await owner.put("/status-page", { slug: "Not OK" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.slug).toBe(STATUS_PAGE_TEXT.slugInvalid);
    const empty = await owner.put("/status-page", { title: "  " });
    expect(empty.body.error.fields.title).toBe(STATUS_PAGE_TEXT.titleRequired);

    const published = await owner.put("/status-page", {
      published: true,
      title: "Acme",
      slug: "acme-status",
    });
    expect(published.status).toBe(200);
    expect(published.body.message).toBe(STATUS_PAGE_TEXT.published);
    await owner.put("/status-page/services", { services: [{ serviceId: web, label: "Website" }] });
    const page = await visitor.get("/public/status/acme-status");
    expect(page.status).toBe(200);
    expect(page.body.page).toMatchObject({
      title: "Acme",
      slug: "acme-status",
      services: [{ name: "Website", state: "nodata", downtimes: [], gaps: [] }],
    });
    // Nothing about the workspace beyond what the page shows.
    expect(JSON.stringify(page.body)).not.toContain(web);
    expect(JSON.stringify(page.body)).not.toContain(workspaceId);

    // Another workspace can't take the same address name, or the same domain.
    await owner.put("/status-page/domain", { hostname: "status.example.org" });
    const side = await owner.post("/workspaces", { name: "Side" });
    await owner.post(`/workspaces/${side.body.workspace.id}/switch`);
    const sideSlug = (await owner.get("/status-page")).body.page.slug as string;
    expect(sideSlug).not.toBe("acme-status");
    const sameName = await owner.put("/status-page", { slug: "acme-status" });
    expect(sameName.status).toBe(400);
    expect(sameName.body.error.fields.slug).toBe(STATUS_PAGE_TEXT.slugTaken("acme-status"));
    const sameHost = await owner.put("/status-page/domain", { hostname: "status.example.org" });
    expect(sameHost.status).toBe(409);
    expect(sameHost.body.error.fields.hostname).toBe(
      duplicateHostnameMessage("status.example.org"),
    );
    // Deleting a workspace frees its page's domain.
    await owner.post(`/workspaces/${workspaceId}/switch`);
    await owner.post(`/workspaces/${side.body.workspace.id}/switch`);
    await owner.put("/status-page/domain", { hostname: "side-status.example.org" });
    const sideKey = statusRouteKey(side.body.workspace.id);
    expect(runner.routes.has(sideKey)).toBe(true);
    expect((await owner.delete("/workspace")).status).toBe(200);
    expect(runner.routes.has(sideKey)).toBe(false);
    await owner.post(`/workspaces/${workspaceId}/switch`);

    const off = await owner.put("/status-page", { published: false });
    expect(off.body.message).toBe(STATUS_PAGE_TEXT.unpublished);
    expect((await visitor.get("/public/status/acme-status")).status).toBe(404);
  });

  test("its own domain: refused when taken, routed to the console, then removed", async () => {
    const taken = await owner.put("/status-page/domain", { hostname: "web.example.org" });
    expect(taken.status).toBe(409);
    expect(taken.body.error.fields.hostname).toBe(duplicateHostnameMessage("web.example.org"));
    const console = await owner.put("/status-page/domain", { hostname: "console.example.com" });
    expect(console.status).toBe(409);
    expect(console.body.error.fields.hostname).toBe(STATUS_PAGE_TEXT.consoleHost);

    const saved = await owner.put("/status-page/domain", { hostname: "Status.Example.org" });
    expect(saved.body.error).toBeUndefined();
    expect(saved.status).toBe(200);
    expect(saved.body.message).toBe(STATUS_PAGE_TEXT.domainSaved("status.example.org"));
    expect(saved.body.domain).toMatchObject({
      hostname: "status.example.org",
      state: "dns",
      label: "Waiting for DNS",
      record: { type: "A", name: "status.example.org", value: HOST_IP },
    });
    expect(runner.routes.get(statusRouteKey(workspaceId))).toMatchObject({
      hostnames: ["status.example.org"],
      upstream: { host: "nearzero-control", port: 4321 },
    });

    // An app can't take it now.
    const app = await owner.post("/domains/hostnames", {
      hostname: "status.example.org",
      serverId: HOST_TARGET,
    });
    expect(app.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(app.body.error)).toContain(
      STATUS_PAGE_TEXT.usedByStatusPage("status.example.org"),
    );

    // Unpublished: the host is known as a status domain, and shows nothing.
    const visitor = h.browser();
    const hidden = await visitor.get("/public/status-by-host/status.example.org");
    expect(hidden.status).toBe(404);
    expect(hidden.body.statusDomain).toBe(true);
    expect((await visitor.get("/public/status-by-host/other.example.org")).body.statusDomain).toBe(
      false,
    );
    await owner.put("/status-page", { published: true });
    const shown = await visitor.get("/public/status-by-host/status.example.org");
    expect(shown.status).toBe(200);
    expect(shown.body.statusDomain).toBe(true);

    const removed = await owner.delete("/status-page/domain");
    expect(removed.status).toBe(200);
    expect(removed.body.message).toBe(STATUS_PAGE_TEXT.domainRemoved("status.example.org"));
    expect(runner.routes.has(statusRouteKey(workspaceId))).toBe(false);
    expect((await owner.delete("/status-page/domain")).status).toBe(409);
  });

  test("two downs in a row start downtime from the first; an up ends it; one notice each", async () => {
    await onPage(web);
    await owner.put("/status-page", { published: true, slug: "acme" });
    const start = Date.now() - 10 * MINUTE;
    const at = (minutes: number) => new Date(start + minutes * MINUTE);
    let outcome: ProbeOutcome = { answered: true, status: 200 };
    const run = (minutes: number) =>
      runStatusChecks(h.services, { now: at(minutes), probe: async () => outcome });
    const row = () =>
      h.test.db
        .selectFrom("status_page_service")
        .selectAll()
        .where("service_id", "=", web)
        .executeTakeFirstOrThrow();
    const downtimes = () =>
      h.test.db.selectFrom("status_downtime").selectAll().where("service_id", "=", web).execute();
    const notices = () =>
      h.test.db
        .selectFrom("notification_outbox")
        .selectAll()
        .where("event", "=", "service.downtime")
        .orderBy("created_at")
        .execute();

    expect((await run(0)).checked).toBe(1);
    expect((await row()).state).toBe("up");

    outcome = { answered: true, status: 502 };
    await run(1);
    // One down isn't downtime yet.
    expect((await row()).state).toBe("up");
    expect(await downtimes()).toEqual([]);
    await run(2);
    const [open] = await downtimes();
    expect(open?.started_at.getTime()).toBe(at(1).getTime());
    expect(open?.ended_at).toBeNull();
    expect(open?.cause).toBe("Answered 502");
    expect(await row()).toMatchObject({ state: "down", cause: "Answered 502" });
    await run(3);
    expect(await downtimes()).toHaveLength(1);

    outcome = { answered: true, status: 200 };
    await run(4);
    const [closed] = await downtimes();
    expect(closed?.ended_at?.getTime()).toBe(at(4).getTime());
    expect((await row()).state).toBe("up");

    const sent = await notices();
    expect(sent.map((item) => (item.payload as { state: string }).state)).toEqual(["down", "up"]);
    expect(sent[0]?.payload).toMatchObject({
      state: "down",
      cause: "Answered 502",
      statusPageUrl: "https://console.example.com/status/acme",
    });
    expect(sent[1]?.payload).toMatchObject({ state: "up" });
    // A check run again for the same minute sends nothing new.
    await run(4);
    expect(await notices()).toHaveLength(2);

    const page = await h.browser().get("/public/status/acme");
    expect(page.body.page.services[0].downtimes).toEqual([
      { from: at(1).getTime(), to: at(4).getTime(), cause: "Answered 502" },
    ]);
  });

  test("no answers from two servers is no data; from one server, they're down", async () => {
    await onPage(web, api);
    const nobody: ProbeOutcome = { answered: false, cause: STATUS_CAUSES.timeout };
    const rows = [
      { id: web, kind: "redis", server_id: null, status: "running" },
      { id: api, kind: "redis", server_id: null, status: "running" },
    ];
    const one = await checkAll(h.services, rows, { probe: async () => nobody });
    expect(one.assumedOwnFailure).toBe(false);
    expect(one.results.get(web)).toEqual({ state: "down", cause: STATUS_CAUSES.timeout });

    await h.test.db
      .updateTable("hostname")
      .set({ target: "8a3c1f52-4b8e-4d0a-9f2e-1b7c6d5e4f30" })
      .where("service_id", "=", api)
      .execute();
    const two = await checkAll(h.services, rows, { probe: async () => nobody });
    expect(two.assumedOwnFailure).toBe(true);
    expect(two.results.get(web)).toEqual({ state: "nodata", cause: null });
    expect(two.results.get(api)).toEqual({ state: "nodata", cause: null });

    // One answer means Nearzero's connection works: the others are down.
    const some = await checkAll(h.services, rows, {
      probe: async (url) => (url.includes("web.") ? { answered: true, status: 200 } : nobody),
    });
    expect(some.results.get(web)).toEqual({ state: "up", cause: null });
    expect(some.results.get(api)).toEqual({ state: "down", cause: STATUS_CAUSES.timeout });
  });

  test("a first deploy that runs or failed isn't downtime; a later one's is checked", async () => {
    await onPage(web);
    const row = (status: string) => [{ id: web, kind: "redis", server_id: null, status }];
    const down = { probe: async (): Promise<ProbeOutcome> => ({ answered: true, status: 502 }) };
    for (const status of ["idle", "deploying", "failed"]) {
      const first = await checkAll(h.services, row(status), down);
      expect(first.results.get(web)).toEqual({ state: "nodata", cause: null });
    }
    const service = await h.test.db
      .selectFrom("service")
      .select(["project_id", "environment_id"])
      .where("id", "=", web)
      .executeTakeFirstOrThrow();
    await h.test.db
      .insertInto("deployment")
      .values({
        workspace_id: workspaceId,
        service_id: web,
        project_id: service.project_id,
        environment_id: service.environment_id,
        service_kind: "redis",
        service_name: "web",
        app_name: "web",
        project_name: "storefront",
        environment_name: "production",
        server_name: "Nearzero host",
        status: "not_running",
        trigger: "manual",
      })
      .execute();
    const later = await checkAll(h.services, row("failed"), down);
    expect(later.results.get(web)).toEqual({ state: "down", cause: "Answered 502" });
  });

  test("two downs with no data between them aren't two in a row; downtime keeps its cause", async () => {
    await onPage(web);
    const start = new Date(Date.now() - 60 * MINUTE);
    const at = (minute: number) => new Date(start.getTime() + minute * MINUTE);
    const service = async () => (await owner.get("/status-page")).body.services[0];
    const check = (minute: number, status: number) =>
      runStatusChecks(h.services, {
        now: at(minute),
        probe: async () => ({ answered: true, status }),
      });
    const setStatus = (status: "idle" | "running") =>
      h.test.db.updateTable("service").set({ status }).where("id", "=", web).execute();
    await check(0, 200);
    await check(1, 502);
    // A minute with nothing to check…
    await setStatus("idle");
    await check(2, 502);
    await setStatus("running");
    // …so this is the first down again.
    await check(3, 502);
    expect((await service()).state).not.toBe("down");
    await check(4, 502);
    expect(await service()).toMatchObject({ state: "down", cause: "Answered 502" });
    // Minutes nobody checked start the count over too, and downtime gets its cause back.
    await setStatus("idle");
    await check(5, 502);
    await setStatus("running");
    await check(6, 503);
    expect(await service()).toMatchObject({ state: "down", cause: "Answered 502" });
    await check(7, 200);
    await check(8, 502);
    await check(20, 502);
    expect((await service()).state).toBe("up");
  });

  test("a list from a page opened before someone else's change is refused", async () => {
    await onPage(web, api);
    // Opened when only web was on the page.
    const stale = await owner.put("/status-page/services", {
      services: [{ serviceId: db, label: null }],
      known: [web],
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe(STATUS_PAGE_TEXT.servicesChanged);
    const kept = await owner.get("/status-page");
    expect(kept.body.services.map((item: { name: string }) => item.name)).toEqual(["web", "api"]);
    const fresh = await owner.put("/status-page/services", {
      services: [{ serviceId: api, label: "API" }],
      known: [api, web],
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body.services.map((item: { name: string }) => item.name)).toEqual(["api"]);
  });

  test("the public page never waits on DNS, and names its own domain once that has HTTPS", async () => {
    await onPage(web);
    await owner.put("/status-page", { published: true });
    await owner.put("/status-page/domain", { hostname: "status.example.org" });
    const real = h.services.domains.dns;
    h.services.domains.dns = {
      ...noDns,
      resolve4: () => new Promise(() => {}),
    };
    try {
      const page = await h.browser().get("/public/status/acme-inc");
      expect(page.status).toBe(200);
      expect(page.body.page.url).toBe("https://console.example.com/status/acme-inc");
      const own = await h.browser().get("/public/status-by-host/status.example.org");
      expect(own.body.page.url).toBe("https://status.example.org");
    } finally {
      h.services.domains.dns = real;
    }
  });

  test("deleting a service takes it off the page", async () => {
    await onPage(web, db);
    await h.test.db.deleteFrom("service").where("id", "=", db).execute();
    const view = await owner.get("/status-page");
    expect(view.body.services.map((item: { name: string }) => item.name)).toEqual(["web"]);
  });
});
