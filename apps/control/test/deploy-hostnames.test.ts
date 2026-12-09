import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { NEARZERO_LABELS } from "@nearzero/shared";
import { sql } from "kysely";
import { healthWatch, watchHealth } from "../src/deploys/health-watch.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { listenWait, PREVIOUS_SILENT } from "../src/deploys/listen-check.ts";
import { registerDomainHostnames } from "../src/domains/hostname-provider.ts";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { defaultObjects } from "../src/services.ts";
import { type FakeContainer, FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { makeProject, makeService } from "./support/projects.ts";

/**
 * A failed port check keeps the app's hostnames (spec 32.28b), end to end against the fake runner
 * and the real domains provider: a deploy changes no hostname, route or DNS record until the new
 * version passes its listen check (32.27b), saves no service port when it fails, and a hostname
 * connected while it waits keeps its route. Workers and bots, which get a hostname too but never
 * listen, deploy, redeploy and reload (32.29a), while a web app whose new version never listens
 * still fails.
 */

setDefaultTimeout(60_000);

const HOST_IP = "203.0.113.10";
const DOMAIN = "apps.example.com";
/** A-record answers by name; nothing else resolves. */
const records = new Map<string, string[]>();
const dns: DnsLookup = {
  async resolve4(name) {
    const found = records.get(name);
    if (found) return found;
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

let h: Harness;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;

const deployWait = { ...listenWait };

beforeAll(async () => {
  h = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects: defaultObjects(),
      hostPublicIPv4: HOST_IP,
      domains: {
        platformDomain: DOMAIN,
        managementHostname: "nearzero.example.com",
        dns,
        sleep: async () => {},
      },
    },
  });
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
  // The listen check looks every 50 ms here and gives up after 2 seconds (32.27b).
  Object.assign(listenWait, { timeoutMs: 2_000, pollMs: 50, settleMs: 200 });
});

afterAll(async () => {
  Object.assign(listenWait, deployWait);
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, router_route, hostname, dns_zone, service_hostname_state, environment_hostname_default, project cascade`.execute(
    h.test.db,
  );
  runner.containers.clear();
  runner.images.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.commands.length = 0;
  runner.listeningAnswer = null;
  records.clear();
  h.services.hostnameProviders = new HostnameProviders();
  registerDomainHostnames(h.services);
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function app(settings: Record<string, unknown> = { image: "node:24-alpine" }) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    serverId: "host",
    settings,
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return { id, environmentId: created.service.environmentId as string };
}

async function deployAndRun(serviceId: string) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  await runJobs();
  return (await owner.get(`/deployments/${reply.body.deployment.id}`)).body.deployment;
}

async function logOf(id: string): Promise<string> {
  return (await owner.get(`/deployments/${id}/log?lines=all`)).body.text as string;
}

/** The service's running containers (the version serving), by deployment. */
function running(serviceId: string) {
  return runner
    .serviceContainers(serviceId)
    .filter((container) => container.state === "running")
    .map((container) => container.labels[NEARZERO_LABELS.deployment]);
}

/** Docker's own DNS server, which listens in every container on a user-defined network. */
const RESOLVER = { port: 38409, address: "127.0.0.11" };

/** The containers of deployments other than `serving` answer `answer`; that one listens on PORT. */
function newVersionsAnswer(serving: string, answer: (container: FakeContainer) => unknown) {
  runner.listeningAnswer = (container) =>
    container.labels[NEARZERO_LABELS.deployment] === serving
      ? {
          readable: true,
          via: "namespace",
          sockets: [RESOLVER, { port: Number(container.env.PORT) || 3000, address: "0.0.0.0" }],
        }
      : answer(container);
}

const NOTHING = () => ({ readable: true, via: "namespace", sockets: [RESOLVER] });

/** The container a deployment started. */
function containerOf(serviceId: string, deploymentId: string): string | undefined {
  return runner
    .serviceContainers(serviceId)
    .find((container) => container.labels[NEARZERO_LABELS.deployment] === deploymentId)?.name;
}

/** Every hostname, route and DNS record, as a deploy may change them. */
async function everything() {
  const [hostnames, routes, dnsRecords, state] = await Promise.all([
    h.test.db
      .selectFrom("hostname")
      .select(["host", "zone_id", "port", "route_key", "replace_on_deploy", "target"])
      .orderBy("host")
      .execute(),
    h.test.db.selectFrom("router_route").select(["key", "spec"]).orderBy("key").execute(),
    h.test.db.selectFrom("dns_record").select(["name", "value"]).orderBy("name").execute(),
    h.test.db
      .selectFrom("service_hostname_state")
      .select(["service_id", "automatic_declined"])
      .execute(),
  ]);
  return {
    hostnames,
    routes,
    dnsRecords,
    state,
    // What the server's router has.
    router: [...runner.routes.entries()].sort(([a], [b]) => a.localeCompare(b)),
  };
}

async function settingsOf(serviceId: string) {
  return (
    await h.test.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", serviceId)
      .executeTakeFirstOrThrow()
  ).settings as Record<string, unknown>;
}

/**
 * A deployed app whose automatic hostname waits to be replaced: the environment's default
 * became a DNS zone while the server's runner was away (spec 10.8), so the next deploy moves it.
 */
async function replaceable() {
  const service = await app();
  const first = await deployAndRun(service.id);
  expect(first.status).toBe("active");
  const [old] = await h.test.db
    .selectFrom("hostname")
    .select("host")
    .where("service_id", "=", service.id)
    .execute();
  expect(old?.host).toMatch(/^[a-z][a-z0-9]{7}\.apps\.example\.com$/);
  runner.disconnect();
  const zone = await owner.post("/domains/zones", {
    domain: "example.net",
    adminEmail: "dns@example.net",
  });
  expect(zone.status).toBe(201);
  expect(zone.body).toMatchObject({ moved: 0, pending: 1 });
  await runner.reconnect();
  return { service, first, oldHost: old?.host as string };
}

describe("a failed port check keeps the app's hostnames (32.28b)", () => {
  test("a deploy that would replace an automatic hostname and fails its check changes nothing; the next one replaces it after its check", async () => {
    const { service, first, oldHost } = await replaceable();
    const before = await everything();
    expect(before.hostnames).toMatchObject([{ host: oldHost, replace_on_deploy: true }]);
    expect(before.router).toHaveLength(1);
    const servedBy = (before.router[0]?.[1] as { upstream: { host: string } } | undefined)?.upstream
      .host;
    expect(servedBy).toBeDefined();
    const settingsBefore = await settingsOf(service.id);

    // The old version listens; the new one never does, so it fails (32.29a keeps this).
    newVersionsAnswer(first.id, NOTHING);
    const failed = await deployAndRun(service.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toStartWith("The new version is running, but nothing accepts connections");
    // Every hostname, route and record is as it was: the old version serves at its old name.
    expect(await everything()).toEqual(before);
    expect(running(service.id)).toEqual([first.id]);
    expect(
      (runner.routes.values().next().value as { upstream: { host: string } }).upstream.host,
    ).toBe(servedBy as string);
    const failedLog = await logOf(failed.id);
    expect(failedLog).toContain("Waiting for the app to listen on port 3000…");
    expect(failedLog).not.toContain("was replaced by");
    expect(await settingsOf(service.id)).toEqual(settingsBefore);

    // Once a version passes its check, the hostname is replaced, after the check in the log.
    runner.listeningAnswer = null;
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    const after = await everything();
    expect(after.hostnames).toMatchObject([{ host: "web.example.net", replace_on_deploy: false }]);
    expect(after.dnsRecords).toContainEqual({ name: "web", value: HOST_IP });
    expect(after.router).toHaveLength(1);
    expect(JSON.stringify(after.router)).toContain("web.example.net");
    expect(JSON.stringify(after.router)).not.toContain(oldHost);
    const text = await logOf(done.id);
    const replaced = text.indexOf(`${oldHost} was replaced by web.example.net`);
    expect(replaced).toBeGreaterThan(text.indexOf("Waiting for the app to listen on port 3000…"));
    expect(text).toContain("It's live at: https://web.example.net");
  });

  test("a deploy cancelled during its check changes nothing either", async () => {
    const { service, first } = await replaceable();
    const before = await everything();
    let deploymentId = "";
    let asked = false;
    newVersionsAnswer(first.id, () => {
      if (!asked) {
        asked = true;
        return owner.post(`/deployments/${deploymentId}/cancel`, {}).then((cancelled) => {
          expect(cancelled.body.stopping).toBe(true);
          return NOTHING();
        });
      }
      return NOTHING();
    });
    const reply = await owner.post(`/services/${service.id}/deployments`, {});
    deploymentId = reply.body.deployment.id;
    await runJobs();
    const cancelled = (await owner.get(`/deployments/${deploymentId}`)).body.deployment;
    expect(cancelled.status).toBe("cancelled");
    expect(asked).toBe(true);
    expect(await everything()).toEqual(before);
    expect(running(service.id)).toEqual([first.id]);
    expect(await logOf(deploymentId)).not.toContain("was replaced by");
  });

  test("a first deploy that fails its check gives no hostname; the planned one is checked", async () => {
    const service = await app();
    // Listening only on 127.0.0.1 is always a mistake, so a first deploy fails on it too.
    runner.listeningAnswer = () => ({
      readable: true,
      via: "namespace",
      sockets: [RESOLVER, { port: 3000, address: "127.0.0.1" }],
    });
    const failed = await deployAndRun(service.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toStartWith("The app listens on 127.0.0.1:3000");
    expect(await logOf(failed.id)).toContain("Waiting for the app to listen on port 3000…");
    const after = await everything();
    expect(after.hostnames).toEqual([]);
    expect(after.routes).toEqual([]);
    expect(after.router).toEqual([]);
    // Nothing was declined either: the next deploy that passes gives it its hostname.
    expect(after.state).toEqual([]);
    runner.listeningAnswer = null;
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect((await everything()).hostnames).toMatchObject([
      { host: expect.stringMatching(/^[a-z][a-z0-9]{7}\.apps\.example\.com$/) },
    ]);
  });

  test("a failed deploy saves no service port; a passing one saves where traffic went", async () => {
    const service = await app();
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    const saved = await settingsOf(service.id);
    expect(saved).toMatchObject({ servicePort: 3000, servicePortAuto: true });

    // The PORT variable would move it to 5000, but the new version never listens.
    await owner.put(`/services/${service.id}/variables`, { text: "PORT=5000\n" });
    newVersionsAnswer(first.id, NOTHING);
    const failed = await deployAndRun(service.id);
    expect(failed.status).toBe("failed");
    expect(await logOf(failed.id)).toContain("Service port 5000: your PORT variable.");
    expect(await settingsOf(service.id)).toEqual(saved);

    // Nor does one whose app listens elsewhere, on more than one port.
    newVersionsAnswer(first.id, () => ({
      readable: true,
      via: "namespace",
      sockets: [
        { port: 8080, address: "0.0.0.0" },
        { port: 9229, address: "0.0.0.0" },
      ],
    }));
    expect((await deployAndRun(service.id)).status).toBe("failed");
    expect(await settingsOf(service.id)).toEqual(saved);

    // The port the app listens on is saved once traffic moved there.
    newVersionsAnswer(first.id, () => ({
      readable: true,
      via: "namespace",
      sockets: [{ port: 8080, address: "::" }],
    }));
    const moved = await deployAndRun(service.id);
    expect(moved.status).toBe("active");
    expect(await settingsOf(service.id)).toMatchObject({
      servicePort: 8080,
      servicePortSource: "listening",
    });
    const [route] = [...runner.routes.values()] as { upstream: { port: number } }[];
    expect(route?.upstream.port).toBe(8080);
  });

  test("a hostname connected while the deploy waits keeps its route, sent to the new version", async () => {
    const service = await app();
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    records.set("shop.example.org", [HOST_IP]);
    let connected = false;
    runner.listeningAnswer = async (container: FakeContainer) => {
      if (!connected) {
        connected = true;
        const added = await owner.post("/domains/hostnames", {
          hostname: "shop.example.org",
          connect: { serviceId: service.id },
        });
        expect(added.status).toBe(201);
      }
      return {
        readable: true,
        via: "namespace",
        sockets: [{ port: Number(container.env.PORT), address: "0.0.0.0" }],
      };
    };
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(connected).toBe(true);
    const routes = [...runner.routes.values()] as {
      hostnames: string[];
      upstream: { host: string; port: number };
    }[];
    const name = containerOf(service.id, done.id);
    expect(name).toBeDefined();
    const shop = routes.find((route) => route.hostnames.includes("shop.example.org"));
    expect(shop?.upstream).toMatchObject({ host: name, port: 3000 });
    expect(routes).toHaveLength(2);
    expect(routes.every((route) => route.upstream.host === name)).toBe(true);
  });

  test("a hostname connected after the routes were collected isn't removed as stale", async () => {
    const service = await app();
    expect((await deployAndRun(service.id)).status).toBe("active");
    records.set("late.example.org", [HOST_IP]);
    // A provider asked after the domains one connects a hostname as the routes are collected
    // for real, as a person could at that moment.
    let connected = false;
    h.services.hostnameProviders.register("late", async (request) => {
      if (!request.plan && !connected) {
        connected = true;
        const added = await owner.post("/domains/hostnames", {
          hostname: "late.example.org",
          connect: { serviceId: service.id },
        });
        expect(added.status).toBe(201);
      }
      return { routes: [], notes: [] };
    });
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(connected).toBe(true);
    const routes = [...runner.routes.values()] as {
      hostnames: string[];
      upstream: { host: string; port: number };
    }[];
    const late = routes.find((route) => route.hostnames.includes("late.example.org"));
    expect(late?.upstream).toMatchObject({ host: containerOf(service.id, done.id), port: 3000 });
  });
});

describe("workers and bots deploy again (32.29a)", () => {
  test("a worker that never listens goes live at its hostname, which the log names; its redeploys, Reloads and health replacements aren't checked", async () => {
    const service = await app();
    runner.listeningAnswer = NOTHING;
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    const [row] = await h.test.db
      .selectFrom("hostname")
      .select("host")
      .where("service_id", "=", service.id)
      .execute();
    const host = row?.host as string;
    expect(host).toMatch(/^[a-z][a-z0-9]{7}\.apps\.example\.com$/);
    const text = await logOf(first.id);
    expect(text).toContain("Waiting for the app to listen on port 3000…");
    expect(text).toContain(
      `Nothing in the new version accepts connections on port 3000, so ${host} answers Bad Gateway. That's expected for a worker or a bot: remove its hostname on Domains so it isn't given one.`,
    );
    expect(text).toContain(`It's live at: https://${host}`);
    expect(running(service.id)).toEqual([first.id]);
    const routes = () =>
      [...runner.routes.values()] as { hostnames: string[]; upstream: { host: string } }[];
    expect(routes()).toHaveLength(1);
    expect(routes()[0]?.upstream.host).toBe(containerOf(service.id, first.id) as string);
    expect(await settingsOf(service.id)).toMatchObject({
      servicePort: 3000,
      servicePortSource: "default",
    });

    // Redeploy: the running version accepts no connections, so nothing is checked or waited for.
    const firstContainer = runner.serviceContainers(service.id)[0]?.id as string;
    runner.commands.length = 0;
    const again = await deployAndRun(service.id);
    expect(again.status).toBe("active");
    const againLog = await logOf(again.id);
    expect(againLog.split(PREVIOUS_SILENT).length - 1).toBe(1);
    expect(againLog).not.toContain("Waiting for the app to listen");
    expect(againLog).not.toContain("Bad Gateway");
    // Only the version being replaced was asked: the new one was never read, so never waited for.
    expect(runner.commandsOf("container.listening").map((command) => command.params.id)).toEqual([
      firstContainer,
    ]);
    expect(running(service.id)).toEqual([again.id]);
    expect(routes()[0]?.upstream.host).toBe(containerOf(service.id, again.id) as string);

    // Reload, and the health watch's replacement of an unhealthy container, alike.
    const reloaded = await owner.post(`/services/${service.id}/reload`, {});
    expect(reloaded.status).toBe(200);
    await runJobs();
    const reload = (await owner.get(`/deployments/${reloaded.body.deploymentId}`)).body.deployment;
    expect(reload).toMatchObject({ status: "active", trigger: "reload" });
    expect(await logOf(reload.id)).toContain(PREVIOUS_SILENT);

    const saved = { ...healthWatch };
    healthWatch.graceMs = 100;
    try {
      for (const container of runner.serviceContainers(service.id)) {
        container.statusText = "Up 1 hour (unhealthy)";
      }
      await runner.sendState();
      expect(await watchHealth(h.services)).toEqual({ replaced: [], reported: [] });
      await Bun.sleep(150);
      await runner.sendState();
      expect(await watchHealth(h.services)).toEqual({ replaced: [service.id], reported: [] });
      await runJobs();
      const [fresh] = (await owner.get(`/services/${service.id}/deployments`)).body.deployments as {
        id: string;
        title: string;
      }[];
      expect(fresh?.title).toBe("Health check failing: replaced with a fresh container");
      expect((await owner.get(`/deployments/${fresh?.id}`)).body.deployment.status).toBe("active");
      expect(await logOf(fresh?.id as string)).toContain(PREVIOUS_SILENT);
    } finally {
      Object.assign(healthWatch, saved);
    }
  });

  test("a worker that publishes a port is asked before its running version stops", async () => {
    const service = await app();
    const ports = await owner.put(`/services/${service.id}/ports`, {
      ports: [{ containerPort: 5000, publishedPort: 15000, protocol: "udp" }],
    });
    expect(ports.status).toBe(200);
    runner.listeningAnswer = NOTHING;
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    const firstContainer = runner.serviceContainers(service.id)[0]?.id as string;
    runner.commands.length = 0;
    const again = await deployAndRun(service.id);
    expect(again.status).toBe("active");
    const text = await logOf(again.id);
    expect(text).toContain(PREVIOUS_SILENT);
    expect(text).toContain(
      "This app publishes ports, so the running version stops before the new one starts.",
    );
    const kinds = runner.commands.map((command) => `${command.kind} ${command.params.id ?? ""}`);
    expect(kinds.indexOf(`container.listening ${firstContainer}`)).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf(`container.listening ${firstContainer}`)).toBeLessThan(
      kinds.indexOf(`container.stop ${firstContainer}`),
    );
    expect(running(service.id)).toEqual([again.id]);
  });

  test("a web app whose new version never listens still fails, and the old version keeps serving", async () => {
    const service = await app();
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    newVersionsAnswer(first.id, NOTHING);
    const failed = await deployAndRun(service.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(
      "The new version is running, but nothing accepts connections on port 3000 after 2 seconds, so visitors would get Bad Gateway. Check its logs: it may be stuck before it starts its server, or exit its server on an error.",
    );
    expect(running(service.id)).toEqual([first.id]);
    expect(runner.serviceContainers(service.id)).toHaveLength(1);
  });
});
