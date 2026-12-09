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
  for (const kind of ["container.logs", "container.stop", "container.exec-capture"]) {
    runner.extraHandlers.delete(kind);
  }
});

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

async function database() {
  const { environments } = await makeProject(owner, "Data");
  const created = await makeService(owner, environments.development as string, {
    kind: "postgres",
    name: "db",
    settings: { password: "pg-pass-2929" },
  });
  return created.service.id as string;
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

function byDeployment(serviceId: string) {
  return runner.serviceContainers(serviceId).map((container) => ({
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
