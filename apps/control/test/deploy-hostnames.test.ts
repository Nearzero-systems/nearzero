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
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { listenWait } from "../src/deploys/listen-check.ts";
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
 * connected while it waits keeps its route.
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

    runner.listeningAnswer = () => ({ readable: true, via: "namespace", sockets: [] });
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
    runner.listeningAnswer = async () => {
      if (!asked) {
        asked = true;
        const cancelled = await owner.post(`/deployments/${deploymentId}/cancel`, {});
        expect(cancelled.body.stopping).toBe(true);
      }
      return { readable: true, via: "namespace", sockets: [] };
    };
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
    runner.listeningAnswer = () => ({ readable: true, via: "namespace", sockets: [] });
    const failed = await deployAndRun(service.id);
    expect(failed.status).toBe("failed");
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
    runner.listeningAnswer = () => ({ readable: true, via: "namespace", sockets: [] });
    const failed = await deployAndRun(service.id);
    expect(failed.status).toBe("failed");
    expect(await logOf(failed.id)).toContain("Service port 5000: your PORT variable.");
    expect(await settingsOf(service.id)).toEqual(saved);

    // Nor does one whose app listens elsewhere, on more than one port.
    runner.listeningAnswer = () => ({
      readable: true,
      via: "namespace",
      sockets: [
        { port: 8080, address: "0.0.0.0" },
        { port: 9229, address: "0.0.0.0" },
      ],
    });
    expect((await deployAndRun(service.id)).status).toBe("failed");
    expect(await settingsOf(service.id)).toEqual(saved);

    // The port the app listens on is saved once traffic moved there.
    runner.listeningAnswer = () => ({
      readable: true,
      via: "namespace",
      sockets: [{ port: 8080, address: "::" }],
    });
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
