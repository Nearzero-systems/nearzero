import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { NEARZERO_LABELS } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { listenWait } from "../src/deploys/listen-check.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { makeProject, makeService } from "./support/projects.ts";

/**
 * Cancel can't leave a failed version running (spec 32.29a), end to end against the fake runner:
 * a cancel that lands while a failed start is cleaned up, while the running version is stopped
 * for the new one, or while a database waits to be ready, still removes the new container and
 * starts the previous version again, and the log says so only when it did.
 *
 * Nor does it mark a serving version cancelled: once traffic moved, a cancel lets the deploy
 * finish (stopping the old version, deleting removed volumes, syncing the firewall) and it ends
 * active, for applications and databases alike.
 */

setDefaultTimeout(60_000);

let h: Harness;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;

const deployWait = { ...listenWait };

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
  // The listen check looks every 50 ms here and settles after 200 (32.27b).
  Object.assign(listenWait, { timeoutMs: 2_000, pollMs: 50, settleMs: 200 });
});

afterAll(async () => {
  Object.assign(listenWait, deployWait);
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, router_route, project cascade`.execute(h.test.db);
  runner.containers.clear();
  runner.images.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.crashing.clear();
  runner.commands.length = 0;
  runner.listeningAnswer = null;
  h.services.hostnameProviders = new HostnameProviders();
  h.services.hostnameProviders.register("test", async (request) => ({
    routes: [{ host: "web.example.test", path: "/", port: request.port, https: false }],
    notes: [],
  }));
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

afterEach(() => {
  for (const kind of [
    "container.logs",
    "container.stop",
    "container.exec-capture",
    "volume.remove",
    "firewall.sync",
  ]) {
    runner.extraHandlers.delete(kind);
  }
  remote?.disconnect();
  remote = null;
});

/** The fake runner of a remote server, for the tests that need one (its firewall is synced). */
let remote: FakeRunner | null = null;

const MOVED = "Traffic had already moved to the new version, so the deploy finished.";

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

/** An app that publishes a port, so its running version stops before the new one starts. */
async function publishingApp() {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings: { image: "node:24-alpine" },
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  const ports = await owner.put(`/services/${id}/ports`, {
    ports: [{ containerPort: 3000, publishedPort: 15001, protocol: "tcp" }],
  });
  expect(ports.status).toBe(200);
  return id;
}

/** An app that publishes nothing, so its old version answers until traffic moves. */
async function plainApp(serverId?: string) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    ...(serverId ? { serverId } : {}),
    settings: { image: "node:24-alpine" },
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return { id, appName: created.service.appName as string };
}

async function database(serverId?: string) {
  const { environments } = await makeProject(owner, "Data");
  const created = await makeService(owner, environments.development as string, {
    kind: "postgres",
    name: "db",
    ...(serverId ? { serverId } : {}),
    settings: { password: "pg-pass-2929" },
  });
  return created.service.id as string;
}

/** A remote server with a runner connected (its own fake), whose firewall a deploy syncs. */
async function remoteServer(): Promise<{ serverId: string; runner: FakeRunner }> {
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "k" });
  const key = await owner.post("/ssh-keys", {
    name: "k",
    publicKey: generated.body.publicKey,
    privateKey: generated.body.privateKey,
  });
  const server = await owner.post("/servers", {
    name: "prod-1",
    sshKeyId: key.body.key.id,
    address: "198.51.100.31",
    sshUser: "ubuntu",
  });
  expect(server.status).toBe(201);
  const serverId = server.body.server.id as string;
  remote = await FakeRunner.connect(h.test.db, h.services.runners, serverId);
  return { serverId, runner: remote };
}

async function deployAndRun(serviceId: string) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  await runJobs();
  return (await owner.get(`/deployments/${reply.body.deployment.id}`)).body.deployment as {
    id: string;
    status: string;
    error: string | null;
  };
}

/**
 * Starts a deploy whose `kind` command, the first time the runner gets it for a container of this
 * deploy, cancels the deploy before it answers, as a person clicking Cancel at that moment would.
 */
async function cancelledDuring(
  serviceId: string,
  kind: string,
  answer: (container: { state: string; output: string }) => unknown,
) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  const deploymentId = reply.body.deployment.id as string;
  let cancelled = false;
  runner.extraHandlers.set(kind, async (params, write) => {
    const container = [...runner.containers.values()].find(
      (item) => item.id === params.id || item.name === params.id,
    );
    if (!container) throw Object.assign(new Error("No such container"), { code: "not_found" });
    // What the command does on the server happens first; the answer comes after the cancel.
    const result = answer(container);
    const ours = container.labels[NEARZERO_LABELS.deployment] === deploymentId;
    if ((ours || kind === "container.stop") && !cancelled) {
      cancelled = true;
      const asked = await owner.post(`/deployments/${deploymentId}/cancel`, {});
      expect(asked.body.stopping).toBe(true);
      // The control plane sees the cancel before the runner answers.
      await Bun.sleep(50);
    }
    if (kind === "container.logs") write(container.output);
    return result;
  });
  await runJobs();
  runner.extraHandlers.delete(kind);
  expect(cancelled).toBe(true);
  return (await owner.get(`/deployments/${deploymentId}`)).body.deployment as {
    id: string;
    status: string;
  };
}

/**
 * Starts a deploy, and cancels it the first time `on` gets a `kind` command that `when` picks,
 * before that command answers. `handle` does what the command does on the server.
 */
async function cancelledAt(
  serviceId: string,
  on: FakeRunner,
  kind: string,
  handle: (params: Record<string, unknown>) => unknown,
  when: (params: Record<string, unknown>, deploymentId: string) => boolean = () => true,
) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  const deploymentId = reply.body.deployment.id as string;
  let cancelled = false;
  on.extraHandlers.set(kind, async (params) => {
    const result = handle(params);
    if (!cancelled && when(params, deploymentId)) {
      cancelled = true;
      const asked = await owner.post(`/deployments/${deploymentId}/cancel`, {});
      expect(asked.body.stopping).toBe(true);
      // The control plane sees the cancel before the runner answers.
      await Bun.sleep(50);
    }
    return result;
  });
  await runJobs();
  on.extraHandlers.delete(kind);
  expect(cancelled).toBe(true);
  return (await owner.get(`/deployments/${deploymentId}`)).body.deployment as {
    id: string;
    status: string;
    error: string | null;
  };
}

/** What the fake runner does for `container.stop`. */
function stopping(on: FakeRunner) {
  return (params: Record<string, unknown>) => {
    const container = [...on.containers.values()].find(
      (item) => item.id === params.id || item.name === params.id,
    );
    if (container) container.state = "exited";
    return {};
  };
}

/** Picks a command that comes once the deploy's own container runs: after traffic moved. */
function newVersionRunning(serviceId: string, on: FakeRunner = runner) {
  return (_params: Record<string, unknown>, deploymentId: string) =>
    on
      .serviceContainers(serviceId)
      .some(
        (container) =>
          container.labels[NEARZERO_LABELS.deployment] === deploymentId &&
          container.state === "running",
      );
}

/** The volumes a service's next deploy deletes. */
async function pendingRemovals(serviceId: string): Promise<unknown> {
  const row = await h.test.db
    .selectFrom("service")
    .select("settings")
    .where("id", "=", serviceId)
    .executeTakeFirstOrThrow();
  return (row.settings as { pendingVolumeRemovals?: unknown } | null)?.pendingVolumeRemovals ?? [];
}

/** A firewall sync that allowed `port` for the service. */
function firewallAnswer(serviceId: string, port: number) {
  return {
    state: "changed",
    firewall: "ufw",
    ports: [{ port, protocol: "tcp", services: [serviceId], result: "allowed" }],
    removed: [],
    notRemoved: [],
  };
}

function byDeployment(serviceId: string, on: FakeRunner = runner) {
  return on.serviceContainers(serviceId).map((container) => ({
    deployment: container.labels[NEARZERO_LABELS.deployment],
    state: container.state,
  }));
}

async function logOf(id: string): Promise<string> {
  return (await owner.get(`/deployments/${id}/log?lines=all`)).body.text as string;
}

describe("a cancel during cleanup (32.29a)", () => {
  test("after a failed listen check, the new container is still removed and the old version started again", async () => {
    const id = await publishingApp();
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    // The new version listens only on 127.0.0.1, so its check fails; the cancel lands while its
    // last output is read.
    runner.listeningAnswer = (container) => ({
      readable: true,
      via: "namespace",
      sockets: [
        {
          port: 3000,
          address:
            container.labels[NEARZERO_LABELS.deployment] === first.id ? "0.0.0.0" : "127.0.0.1",
        },
      ],
    });
    const second = await cancelledDuring(id, "container.logs", () => ({}));
    expect(second.status).toBe("cancelled");
    expect(byDeployment(id)).toEqual([{ deployment: first.id, state: "running" }]);
    const text = await logOf(second.id);
    expect(text).toContain("The app listens on 127.0.0.1:3000");
    expect(text).toContain("The previous version was started again.");
  });

  test("after a failed start, too", async () => {
    const id = await publishingApp();
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    // The new version's image crashes right after it starts; the old one's doesn't.
    const changed = await owner.patch(`/services/${id}`, { settings: { image: "node:25-alpine" } });
    expect(changed.status).toBe(200);
    runner.crashing.set("node:25-alpine", "Error: boom\n");
    const second = await cancelledDuring(id, "container.logs", () => ({}));
    expect(second.status).toBe("cancelled");
    expect(byDeployment(id)).toEqual([{ deployment: first.id, state: "running" }]);
    expect(await logOf(second.id)).toContain("The previous version was started again.");
  });

  test("while the running version is stopped for the new one, it is started again", async () => {
    const id = await publishingApp();
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    const second = await cancelledDuring(id, "container.stop", (container) => {
      container.state = "exited";
      return {};
    });
    expect(second.status).toBe("cancelled");
    expect(byDeployment(id)).toEqual([{ deployment: first.id, state: "running" }]);
    expect(await logOf(second.id)).toContain("The previous version was started again.");
  });

  test("a database cancelled while it waits to be ready removes the new container and starts the old one", async () => {
    const id = await database();
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    const second = await cancelledDuring(id, "container.exec-capture", () => ({
      exitCode: 1,
      output: "",
    }));
    expect(second.status).toBe("cancelled");
    expect(byDeployment(id)).toEqual([{ deployment: first.id, state: "running" }]);
    expect(await logOf(second.id)).toContain("The previous version was started again.");
  });

  test("a database cancelled while its running version stops is started again", async () => {
    const id = await database();
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    const second = await cancelledDuring(id, "container.stop", (container) => {
      container.state = "exited";
      return {};
    });
    expect(second.status).toBe("cancelled");
    expect(byDeployment(id)).toEqual([{ deployment: first.id, state: "running" }]);
    expect(await logOf(second.id)).toContain("The previous version was started again.");
  });
});

describe("a cancel after traffic moved (32.29a)", () => {
  test("while the old version is stopped, the deploy finishes and ends active", async () => {
    const { id } = await plainApp();
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    // Without published ports, the old version is stopped only after the routes switched.
    const second = await cancelledAt(
      id,
      runner,
      "container.stop",
      stopping(runner),
      newVersionRunning(id),
    );
    expect(second.status).toBe("active");
    expect(second.error).toBeNull();
    expect(byDeployment(id)).toEqual([{ deployment: second.id, state: "running" }]);
    const text = await logOf(second.id);
    expect(text).toContain("Stopped the previous version.");
    expect(text).toContain("Deployment complete. It's live at: http://web.example.test");
    expect(text).toContain(MOVED);
    expect(text).not.toContain("Cancelled.");
  });

  test("during a removed volume's deletion, the data is deleted and the deploy ends active", async () => {
    const { id, appName } = await plainApp();
    const DATA = { type: "volume", name: "data", containerPath: "/data" };
    expect((await owner.put(`/services/${id}/mounts`, { mounts: [DATA] })).status).toBe(200);
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    const volume = `${appName}-data`;
    expect(runner.volumes.has(volume)).toBe(true);
    const removed = await owner.put(`/services/${id}/mounts`, {
      mounts: [],
      deleteVolumeData: ["data"],
    });
    expect(removed.status).toBe(200);
    expect(await pendingRemovals(id)).toEqual([volume]);
    const second = await cancelledAt(id, runner, "volume.remove", (params) => {
      runner.volumes.delete(String(params.name));
      return {};
    });
    expect(second.status).toBe("active");
    expect(runner.volumes.has(volume)).toBe(false);
    expect(byDeployment(id)).toEqual([{ deployment: second.id, state: "running" }]);
    const text = await logOf(second.id);
    expect(text).toContain(`Deleted the data of the removed volume ${volume}.`);
    expect(text).toContain(MOVED);
    // Nothing is left to delete on the next deploy.
    expect(await pendingRemovals(id)).toEqual([]);
  });

  test("during the published-ports sync, the firewall is synced and the deploy ends active", async () => {
    const server = await remoteServer();
    const { id } = await plainApp(server.serverId);
    const ports = await owner.put(`/services/${id}/ports`, {
      ports: [{ containerPort: 9000, publishedPort: 9000, protocol: "tcp" }],
    });
    expect(ports.status).toBe(200);
    server.runner.extraHandlers.set("firewall.sync", async () => firewallAnswer(id, 9000));
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    const second = await cancelledAt(id, server.runner, "firewall.sync", () =>
      firewallAnswer(id, 9000),
    );
    expect(second.status).toBe("active");
    expect(byDeployment(id, server.runner)).toEqual([{ deployment: second.id, state: "running" }]);
    const text = await logOf(second.id);
    expect(text).toContain("ufw: allowed 9000/tcp");
    expect(text).not.toContain("weren't opened");
    expect(text).toContain(MOVED);
  });

  test("a database whose old container is removed after the new one is ready ends active", async () => {
    const id = await database();
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    // Its old container stopped before the new one started; it is stopped and removed for good
    // once the new one answers. The cancel lands then.
    const second = await cancelledAt(
      id,
      runner,
      "container.stop",
      stopping(runner),
      newVersionRunning(id),
    );
    expect(second.status).toBe("active");
    expect(byDeployment(id)).toEqual([{ deployment: second.id, state: "running" }]);
    const text = await logOf(second.id);
    expect(text).toContain("Deployment complete. Apps on the Nearzero host reach it at");
    expect(text).toContain(MOVED);
    expect(text).not.toContain("The previous version was started again.");
  });

  test("a database cancelled during the published-ports sync ends active, the firewall synced", async () => {
    const server = await remoteServer();
    const id = await database(server.serverId);
    server.runner.extraHandlers.set("firewall.sync", async () => firewallAnswer(id, 20000));
    const first = await deployAndRun(id);
    expect(first.status).toBe("active");
    const second = await cancelledAt(id, server.runner, "firewall.sync", () =>
      firewallAnswer(id, 20000),
    );
    expect(second.status).toBe("active");
    expect(byDeployment(id, server.runner)).toEqual([{ deployment: second.id, state: "running" }]);
    const text = await logOf(second.id);
    expect(text).toContain("ufw: allowed 20000/tcp");
    expect(text).toContain(MOVED);
  });
});
