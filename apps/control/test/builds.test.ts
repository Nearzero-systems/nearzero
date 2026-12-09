import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { BUILD_CACHE_COMPONENT, NEARZERO_LABELS, packVolumeText } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { listenWait } from "../src/deploys/listen-check.ts";
import { chooseServicePort, PORT_VARIABLE_NOT_A_PORT } from "../src/deploys/service-port.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { runnerTeardown } from "../src/service-runtime/teardown.ts";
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
 * What a deploy runs and where its traffic goes (30b R2-01, R2-02, R2-09, B2-22), end to end
 * against the fake runner: the service port comes from the image when nobody typed one, Reload
 * starts the running version's image again with the saved settings without fetching or
 * building, Redeploy rebuilds the running commit while Deploy takes the newest, and a deleted
 * service's build caches go with it.
 */

setDefaultTimeout(60_000);

let h: Harness;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;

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
});

const deployWait = { ...listenWait };
beforeAll(() => {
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
  await sql`truncate job, deployment, router_route, project cascade`.execute(h.test.db);
  runner.containers.clear();
  runner.images.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.commands.length = 0;
  runner.exposedPorts.clear();
  runner.builtExposedPorts = [];
  runner.headCommit = "0123456789abcdef0123456789abcdef01234567";
  runner.buildFailure = null;
  runner.listeningAnswer = null;
  h.services.hostnameProviders = new HostnameProviders();
  h.services.hostnameProviders.register("test", async (request) => ({
    routes: [{ host: "web.example.test", path: "/", port: request.port, https: false }],
    notes: [],
  }));
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function app(settings: Record<string, unknown>) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings,
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return { id, appName: created.service.appName as string };
}

async function gitApp(settings: Record<string, unknown> = {}) {
  const service = await app(settings);
  const saved = await owner.put(`/services/${service.id}/source`, {
    type: "git",
    url: "https://git.example.test/acme/web.git",
    branch: "main",
  });
  expect(saved.status).toBe(200);
  return service;
}

async function deployAndRun(serviceId: string, body: Record<string, unknown> = {}) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, body);
  expect(reply.status).toBe(202);
  await runJobs();
  return (await owner.get(`/deployments/${reply.body.deployment.id}`)).body.deployment;
}

async function logOf(id: string): Promise<string> {
  return (await owner.get(`/deployments/${id}/log?lines=all`)).body.text as string;
}

function routedPort(): number | undefined {
  const route = [...runner.routes.values()][0] as { upstream: { port: number } } | undefined;
  return route?.upstream.port;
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

describe("the service port comes from the image unless one was typed (R2-01)", () => {
  test("Create without Git from nginx:alpine, no port: live on 80 at its hostname", async () => {
    runner.exposedPorts.set("nginx:alpine", ["80/tcp"]);
    const service = await app({ image: "nginx:alpine" });
    expect((await settingsOf(service.id)).servicePortAuto).toBe(true);
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(routedPort()).toBe(80);
    expect(runner.serviceContainers(service.id)[0]?.env.PORT).toBe("80");
    expect(await logOf(done.id)).toContain("Service port 80: the image declares 80/tcp.");
    // Hostnames added later route there too: the settings keep what the deploy found.
    expect(await settingsOf(service.id)).toMatchObject({ servicePort: 80, servicePortAuto: true });
    const view = (await owner.get(`/services/${service.id}`)).body.service;
    expect(view.settings).toMatchObject({ servicePort: 80, servicePortAuto: true });
  });

  test("a Dockerfile app whose image exposes only 8080 is routed to 8080", async () => {
    runner.builtExposedPorts = ["8080/tcp"];
    const service = await gitApp();
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(routedPort()).toBe(8080);
    expect(await logOf(done.id)).toContain("Service port 8080: the image declares 8080/tcp.");
  });

  test("a port the person typed always wins", async () => {
    runner.exposedPorts.set("nginx:alpine", ["80/tcp"]);
    const service = await app({ image: "nginx:alpine", servicePort: 3000 });
    const first = await deployAndRun(service.id);
    expect(routedPort()).toBe(3000);
    expect(await logOf(first.id)).toContain("Service port 3000: the service port set in Settings.");
  });

  test("a port typed later in Settings wins from then on", async () => {
    runner.exposedPorts.set("nginx:alpine", ["80/tcp"]);
    const auto = await app({ image: "nginx:alpine" });
    const typed = await owner.patch(`/services/${auto.id}`, { settings: { servicePort: 8081 } });
    expect(typed.status).toBe(200);
    expect((await settingsOf(auto.id)).servicePortAuto).toBeUndefined();
    await deployAndRun(auto.id);
    expect(routedPort()).toBe(8081);
  });

  test("a port left empty in Settings is worked out again, the PORT variable first (32.27b)", async () => {
    const service = await app({ image: "nginx:alpine", servicePort: 8081 });
    await owner.put(`/services/${service.id}/variables`, { text: "PORT=5000\n" });
    const cleared = await owner.patch(`/services/${service.id}`, {
      settings: { servicePort: null },
    });
    expect(cleared.status).toBe(200);
    expect(await settingsOf(service.id)).toMatchObject({
      servicePort: 8081,
      servicePortAuto: true,
    });
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(routedPort()).toBe(5000);
    // Typed again: Settings win, and the Overview's "from your PORT variable" goes.
    await owner.patch(`/services/${service.id}`, { settings: { servicePort: 5000 } });
    const settings = await settingsOf(service.id);
    expect(settings.servicePortAuto).toBeUndefined();
    expect(settings.servicePortSource).toBeUndefined();
    const refused = await owner.patch(`/services/${service.id}`, { settings: { servicePort: 0 } });
    expect(refused.status).toBe(400);
  });

  test("which declared port, and the fallbacks", () => {
    const base = { typed: null, mappings: [], builder: "dockerfile", previous: 3000 };
    expect(chooseServicePort({ ...base, exposed: ["443/tcp", "8080/tcp", "9000/udp"] })).toEqual({
      port: 8080,
      why: "the image declares 443/tcp, 8080/tcp, and 8080 is the usual web port among them",
      source: "image",
    });
    expect(chooseServicePort({ ...base, exposed: ["9001/tcp", "9000/tcp"] }).port).toBe(9000);
    expect(chooseServicePort({ ...base, exposed: ["53/udp"] }).port).toBe(3000);
    expect(chooseServicePort({ ...base, exposed: [], builder: "static" }).port).toBe(80);
    expect(
      chooseServicePort({
        ...base,
        exposed: ["80/tcp"],
        mappings: [{ containerPort: 9090, publishedPort: 19090, protocol: "tcp", mode: "routed" }],
      }).port,
    ).toBe(9090);
    expect(chooseServicePort({ ...base, exposed: null, previous: 8080 })).toMatchObject({
      port: 8080,
      source: "previous",
    });
    expect(chooseServicePort({ ...base, exposed: [] })).toMatchObject({
      port: 3000,
      source: "default",
    });
  });

  test("the PORT variable comes first after a typed port (32.27b)", () => {
    const base = { typed: null, mappings: [], builder: "dockerfile", previous: 3000 };
    const declared = { ...base, exposed: ["80/tcp"] };
    expect(chooseServicePort({ ...declared, variable: "5000" })).toEqual({
      port: 5000,
      why: "your PORT variable",
      source: "variable",
    });
    // Before published ports, the port found last time (a Reload), and Static's 80.
    expect(
      chooseServicePort({
        ...declared,
        variable: "5000",
        mappings: [{ containerPort: 9090, publishedPort: 19090, protocol: "tcp", mode: "routed" }],
      }).port,
    ).toBe(5000);
    expect(
      chooseServicePort({ ...base, exposed: null, previous: 8080, variable: "5000" }).port,
    ).toBe(5000);
    expect(
      chooseServicePort({ ...base, exposed: [], builder: "static", variable: "8000" }).port,
    ).toBe(8000);
    // Only a whole number from 1 to 65535 counts; anything else is passed over, and said so.
    for (const value of ["0", "65536", "50.5", " 5000", "5000 ", "-1", "abc", "", "0x50", "1e3"]) {
      expect(chooseServicePort({ ...declared, variable: value })).toEqual({
        port: 80,
        why: "the image declares 80/tcp",
        source: "image",
        warning: PORT_VARIABLE_NOT_A_PORT,
      });
    }
    expect(chooseServicePort({ ...declared, variable: "1" }).port).toBe(1);
    expect(chooseServicePort({ ...declared, variable: "65535" }).port).toBe(65535);
    expect(chooseServicePort({ ...declared, variable: "08080" }).port).toBe(8080);
  });

  test("a typed port still wins, with a warning when the PORT variable differs", () => {
    const base = { mappings: [], exposed: ["80/tcp"], builder: "dockerfile", previous: 3000 };
    expect(chooseServicePort({ ...base, typed: 3000, variable: "5000" })).toEqual({
      port: 3000,
      why: "the service port set in Settings",
      source: "typed",
      warning:
        "Settings say port 3000, but your PORT variable is 5000, and the app gets PORT=5000. Traffic goes to 3000.",
    });
    expect(chooseServicePort({ ...base, typed: 5000, variable: "5000" }).warning).toBeUndefined();
    expect(chooseServicePort({ ...base, typed: 5000, variable: "web" }).warning).toBeUndefined();
    expect(chooseServicePort({ ...base, typed: 5000 }).warning).toBeUndefined();
  });
});

describe("traffic goes where the app listens, or the deploy says why not (32.27b)", () => {
  /** The service's running containers (the version serving), by deployment. */
  function running(serviceId: string) {
    return runner
      .serviceContainers(serviceId)
      .filter((container) => container.state === "running")
      .map((container) => container.labels[NEARZERO_LABELS.deployment]);
  }

  function routedTo(): string | undefined {
    const route = [...runner.routes.values()][0] as { upstream: { host: string } } | undefined;
    return route?.upstream.host;
  }

  test("an app with PORT=5000, no EXPOSE and no typed port is live on 5000", async () => {
    const service = await app({ image: "node:24-alpine" });
    await owner.put(`/services/${service.id}/variables`, { text: "PORT=5000\n" });
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(routedPort()).toBe(5000);
    // Nearzero's own PORT is set only when the service has none.
    expect(runner.serviceContainers(service.id)[0]?.env.PORT).toBe("5000");
    const text = await logOf(done.id);
    expect(text).toContain("Service port 5000: your PORT variable.");
    expect(text).toContain("Waiting for the app to listen on port 5000…");
    expect(await settingsOf(service.id)).toMatchObject({
      servicePort: 5000,
      servicePortAuto: true,
      servicePortSource: "variable",
    });
    const view = (await owner.get(`/services/${service.id}`)).body.service;
    expect(view.settings).toMatchObject({ servicePort: 5000, servicePortSource: "variable" });
    // The listen check asked about the new container, before its route was written.
    const kinds = runner.commands.map((command) => command.kind);
    expect(kinds.lastIndexOf("container.listening")).toBeLessThan(
      kinds.lastIndexOf("router.write"),
    );
  });

  test("a typed port the app doesn't listen on fails naming both; the old version keeps serving", async () => {
    const service = await app({ image: "node:24-alpine", servicePort: 3000 });
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    const firstHost = routedTo();
    await owner.put(`/services/${service.id}/variables`, { text: "PORT=5000\n" });
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(
      "web.example.test sends traffic to port 3000, but the app listens on 5000. Change the port in Settings (or that hostname's port on Domains) so they match.",
    );
    const text = await logOf(done.id);
    expect(text).toContain(
      "Settings say port 3000, but your PORT variable is 5000, and the app gets PORT=5000. Traffic goes to 3000.",
    );
    expect(text).toContain("Its last output:");
    expect(running(service.id)).toEqual([first.id]);
    expect(runner.serviceContainers(service.id)).toHaveLength(1);
    expect(routedTo()).toBe(firstHost);
    expect(routedPort()).toBe(3000);

    // Reload checks too, and keeps the version that serves.
    const reloaded = await owner.post(`/services/${service.id}/reload`, {});
    expect(reloaded.status).toBe(200);
    await runJobs();
    const after = (await owner.get(`/deployments/${reloaded.body.deploymentId}`)).body.deployment;
    expect(after).toMatchObject({ status: "failed", trigger: "reload" });
    expect(running(service.id)).toEqual([first.id]);
  });

  test("an app listening only on 127.0.0.1 fails with how to fix it", async () => {
    const service = await app({ image: "node:24-alpine" });
    runner.listeningAnswer = (container) => ({
      readable: true,
      via: "helper",
      sockets: [
        { port: Number(container.env.PORT), address: "::1" },
        { port: Number(container.env.PORT), address: "127.0.0.1" },
      ],
    });
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(
      'The app listens on 127.0.0.1:3000, which only the container itself can reach. Make it listen on 0.0.0.0, for example app.listen(port, "0.0.0.0").',
    );
    expect(runner.serviceContainers(service.id)).toEqual([]);
    expect(runner.routes.size).toBe(0);
  });

  test("an untyped port moves to the one port the app listens on, and is saved", async () => {
    const service = await app({ image: "node:24-alpine" });
    runner.listeningAnswer = () => ({
      readable: true,
      via: "namespace",
      sockets: [
        { port: 8080, address: "::" },
        { port: 9229, address: "127.0.0.1" },
      ],
    });
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(routedPort()).toBe(8080);
    expect(await logOf(done.id)).toContain(
      "The app listens on 8080, not 3000, so traffic goes to 8080.",
    );
    expect(await settingsOf(service.id)).toMatchObject({
      servicePort: 8080,
      servicePortSource: "listening",
    });
  });

  test("several other ports fail, listed", async () => {
    const service = await app({ image: "node:24-alpine" });
    runner.listeningAnswer = () => ({
      readable: true,
      via: "namespace",
      sockets: [
        { port: 9229, address: "0.0.0.0" },
        { port: 8080, address: "0.0.0.0" },
      ],
    });
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(
      "The app listens on 8080 and 9229, not on 3000. Set the service port in Settings to the one that serves web traffic.",
    );
  });

  test("nothing listening after the wait fails when the old version listened, and says so", async () => {
    const service = await app({ image: "node:24-alpine" });
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    runner.listeningAnswer = (container) =>
      container.labels[NEARZERO_LABELS.deployment] === first.id
        ? { readable: true, via: "namespace", sockets: [{ port: 3000, address: "0.0.0.0" }] }
        : { readable: true, via: "namespace", sockets: [] };
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(
      "The new version is running, but nothing accepts connections on port 3000 after 2 seconds, so visitors would get Bad Gateway. Check its logs: it may be stuck before it starts its server, or exit its server on an error.",
    );
    expect(await logOf(done.id)).toContain("listening on 3000");
    expect(running(service.id)).toEqual([first.id]);
  });

  test("a first version that never listens goes live, and the log names the hostname that answers Bad Gateway (32.29a)", async () => {
    const service = await app({ image: "node:24-alpine" });
    runner.listeningAnswer = () => ({ readable: true, via: "namespace", sockets: [] });
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(running(service.id)).toEqual([done.id]);
    expect(routedPort()).toBe(3000);
    expect(await logOf(done.id)).toContain(
      "Nothing in the new version accepts connections on port 3000, so web.example.test answers Bad Gateway. That's expected for a worker or a bot: remove its hostname on Domains so it isn't given one.",
    );
  });

  test("a new version that stops while its sockets are read fails as a failed start (32.29a)", async () => {
    const service = await app({ image: "node:24-alpine" });
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    const firstHost = routedTo();
    // As today's runner answers: it stopped between the pipeline's look and the reading.
    runner.listeningAnswer = (container) => {
      if (container.labels[NEARZERO_LABELS.deployment] === first.id) {
        return { readable: true, via: "namespace", sockets: [{ port: 3000, address: "0.0.0.0" }] };
      }
      container.state = "exited";
      container.exitCode = 1;
      container.output = "Error: lost the database\n";
      return { readable: false, reason: "The container isn't running." };
    };
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("The new version exited with code 1.");
    const text = await logOf(done.id);
    expect(text).toContain("Error: lost the database");
    expect(text).not.toContain("Couldn't check which ports the app listens on.");
    expect(running(service.id)).toEqual([first.id]);
    expect(runner.serviceContainers(service.id)).toHaveLength(1);
    expect(routedTo()).toBe(firstHost);
  });

  test("a port typed while the deploy runs isn't overwritten by the one it found (32.29a)", async () => {
    const service = await app({ image: "node:24-alpine" });
    await owner.put(`/services/${service.id}/variables`, { text: "PORT=5000\n" });
    let typed = false;
    runner.listeningAnswer = async (container) => {
      if (!typed) {
        typed = true;
        const saved = await owner.patch(`/services/${service.id}`, {
          settings: { servicePort: 4000 },
        });
        expect(saved.status).toBe(200);
      }
      return {
        readable: true,
        via: "namespace",
        sockets: [{ port: Number(container.env.PORT), address: "0.0.0.0" }],
      };
    };
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(typed).toBe(true);
    // This deploy's traffic went where it found the app; the typed port stays for the next one.
    expect(routedPort()).toBe(5000);
    const settings = await settingsOf(service.id);
    expect(settings.servicePort).toBe(4000);
    expect(settings.servicePortAuto).toBeUndefined();
    expect(settings.servicePortSource).toBeUndefined();
    expect((await owner.get(`/services/${service.id}`)).body.service.settings).toMatchObject({
      servicePort: 4000,
    });
  });

  test("a port that can't be saved after traffic moved is logged, and the new version keeps serving (32.29a)", async () => {
    const service = await app({ image: "node:24-alpine" });
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    await owner.put(`/services/${service.id}/variables`, { text: "PORT=5000\n" });
    // The database refuses to change the saved port, as a lost connection would.
    await sql`create or replace function nz_test_refuse_port() returns trigger language plpgsql as $$
      begin
        if new.settings -> 'servicePort' is distinct from old.settings -> 'servicePort' then
          raise exception 'the database went away';
        end if;
        return new;
      end $$`.execute(h.test.db);
    await sql`create trigger nz_test_refuse_port before update on service for each row execute function nz_test_refuse_port()`.execute(
      h.test.db,
    );
    let done: { id: string; status: string };
    try {
      done = await deployAndRun(service.id);
    } finally {
      await sql`drop trigger nz_test_refuse_port on service`.execute(h.test.db);
      await sql`drop function nz_test_refuse_port()`.execute(h.test.db);
    }
    expect(done.status).toBe("active");
    expect(running(service.id)).toEqual([done.id]);
    expect(routedPort()).toBe(5000);
    expect(routedTo()).toBe(runner.serviceContainers(service.id)[0]?.name as string);
    expect(await logOf(done.id)).toContain(
      "Traffic goes to port 5000, but it couldn't be saved as the service port: the database went away. The next deploy works it out again.",
    );
    expect(await settingsOf(service.id)).toMatchObject({ servicePort: 3000 });
  });

  test("a runner that can't tell skips the check and says so; an app with no route isn't checked", async () => {
    const service = await app({ image: "node:24-alpine" });
    runner.listeningAnswer = () => {
      throw Object.assign(new Error("This runner doesn't know the command."), {
        code: "unsupported",
      });
    };
    const done = await deployAndRun(service.id);
    expect(done.status).toBe("active");
    expect(await logOf(done.id)).toContain(
      "Couldn't check which ports the app listens on. This server's runner is older than this check.",
    );

    h.services.hostnameProviders = new HostnameProviders();
    runner.commands.length = 0;
    const unrouted = await deployAndRun(service.id);
    expect(unrouted.status).toBe("active");
    expect(runner.commandsOf("container.listening")).toEqual([]);
    expect(await logOf(unrouted.id)).not.toContain("Waiting for the app to listen");
  });
});

describe("Reload applies the saved settings without fetching or building (R2-02)", () => {
  test("a changed variable reaches the app; the commit and image stay", async () => {
    const service = await gitApp({ servicePort: 3000 });
    const first = await deployAndRun(service.id);
    expect(first.status).toBe("active");
    const saved = await owner.put(`/services/${service.id}/variables`, {
      text: "GREETING=hello again\n",
    });
    expect(saved.status).toBe(200);
    runner.commands.length = 0;
    const reloaded = await owner.post(`/services/${service.id}/reload`, {});
    expect(reloaded.status).toBe(200);
    expect(reloaded.body.message).toContain("Reloading with the saved settings");
    await runJobs();
    const after = (await owner.get(`/deployments/${reloaded.body.deploymentId}`)).body.deployment;
    expect(after).toMatchObject({ status: "active", trigger: "reload" });
    expect(after.commit).toBe(first.commit);
    expect(after.image).toBe(first.image);
    expect(runner.commandsOf("source.git")).toEqual([]);
    expect(runner.commandsOf("app.build")).toEqual([]);
    const containers = runner.serviceContainers(service.id);
    expect(containers).toHaveLength(1);
    expect(containers[0]?.env.GREETING).toBe("hello again");
    expect(containers[0]?.image).toBe(first.image);
    const text = await logOf(after.id);
    expect(text).toContain("Nothing is fetched or built.");
    expect(text).not.toContain("Fetching");
    expect((await owner.get(`/deployments/${first.id}`)).body.deployment.status).toBe("previous");
  });

  test("a service that never deployed has nothing to reload", async () => {
    const service = await app({ image: "nginx:alpine" });
    const reply = await owner.post(`/services/${service.id}/reload`, {});
    expect(reply.status).toBe(409);
  });
});

describe("Redeploy rebuilds the running commit; Deploy takes the newest (R2-09)", () => {
  test("with a new commit pushed, Redeploy builds what runs and Deploy builds the new one", async () => {
    const service = await gitApp({ servicePort: 3000 });
    const first = await deployAndRun(service.id);
    expect(first.commit).toBe("0123456789abcdef0123456789abcdef01234567");
    runner.headCommit = "fedcba9876543210fedcba9876543210fedcba98";
    const redeployed = await deployAndRun(service.id, { redeploy: true });
    expect(redeployed).toMatchObject({ status: "active", trigger: "redeploy" });
    expect(redeployed.commit).toBe(first.commit);
    expect(runner.commandsOf("source.git").at(-1)?.params.commit).toBe(first.commit);
    expect(await logOf(redeployed.id)).toContain(
      "Redeploy: rebuilding commit 0123456, which the running version was built from.",
    );
    const deployed = await deployAndRun(service.id);
    expect(deployed.commit).toBe("fedcba9876543210fedcba9876543210fedcba98");
    // The Deployments page's Redeploy does the same.
    const again = await owner.post(`/deployments/${first.id}/redeploy`, {});
    expect(again.status).toBe(202);
    await runJobs();
    const view = (await owner.get(`/deployments/${again.body.deployment.id}`)).body.deployment;
    expect(view.commit).toBe("fedcba9876543210fedcba9876543210fedcba98");
  });

  test("a deploy already waiting is never turned into a rebuild of the old commit", async () => {
    const service = await gitApp({ servicePort: 3000 });
    await deployAndRun(service.id);
    runner.holdBuilds();
    const building = await owner.post(`/services/${service.id}/deployments`, {});
    const worked = worker.runOnce();
    await Bun.sleep(200);
    const waiting = await owner.post(`/services/${service.id}/deployments`, {});
    expect(waiting.body.waiting).toBe(true);
    const redeploy = await owner.post(`/services/${service.id}/deployments`, { redeploy: true });
    expect(redeploy.status).toBe(202);
    expect(redeploy.body.deployment.id).toBe(waiting.body.deployment.id);
    expect(redeploy.body.message).toBe(
      "A deploy is already waiting with newer code; it runs next with the saved settings.",
    );
    expect(redeploy.body.deployment.trigger).toBe("manual");
    runner.releaseBuilds();
    await worked;
    await runJobs();
    expect(
      (await owner.get(`/deployments/${building.body.deployment.id}`)).body.deployment.status,
    ).toBe("previous");
  });
});

describe("a deleted service's build caches go with it (B2-22)", () => {
  test("even when its data volumes are kept", async () => {
    const service = await app({ image: "nginx:alpine", servicePort: 80 });
    await deployAndRun(service.id);
    runner.volumes.set(`nearzero-pack-${service.appName}-build`, {
      [NEARZERO_LABELS.service]: service.id,
      [NEARZERO_LABELS.component]: BUILD_CACHE_COMPONENT,
    });
    runner.volumes.set(`${service.appName}-data`, { [NEARZERO_LABELS.service]: service.id });
    const row = await h.test.db
      .selectFrom("service")
      .selectAll()
      .where("id", "=", service.id)
      .executeTakeFirstOrThrow();
    const done = await runnerTeardown(h.services).remove(
      {
        serviceId: row.id,
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        environmentId: row.environment_id,
        kind: row.kind,
        name: row.name,
        appName: row.app_name,
        serverId: row.server_id,
        status: row.status,
        settings: row.settings ?? {},
      },
      { stopFirst: true, removeVolumes: false, signal: new AbortController().signal },
    );
    expect(done).toEqual({ removed: true });
    expect([...runner.volumes.keys()]).toEqual([`${service.appName}-data`]);
  });

  test("and the launch caches pack named itself for its image, only its own (32.24, 32.28f)", async () => {
    const service = await app({ image: "nginx:alpine", servicePort: 80 });
    await deployAndRun(service.id);
    const ours = (tag: string, kind: string) =>
      `pack-cache-nearzero_${packVolumeText(service.appName)}_${tag}-0123456789ab.${kind}`;
    const inUse = ours("0badf00d", "launch");
    const others = [
      // Another app whose name starts the same, a person's own, and nearzero/<name>:latest.
      `pack-cache-nearzero_${service.appName}x_1a2b3c4d-0123456789ab.launch`,
      "pack-cache-myapp_latest-0123456789ab.launch",
      `pack-cache-nearzero_${service.appName}_latest-0123456789ab.launch`,
      // Nearzero's runners never made build or kaniko caches: such a name isn't its (32.28f).
      ours("deadbeef", "build"),
      ours("deadbeef", "kaniko"),
    ];
    for (const name of [ours("1a2b3c4d", "launch"), inUse, ...others]) {
      runner.volumes.set(name, {});
    }
    runner.containers.set("mine-1", {
      id: "mine-1",
      name: "mine",
      image: "alpine:3.22",
      labels: {},
      env: {},
      state: "exited",
      exitCode: 0,
      startedAt: new Date().toISOString(),
      restartCount: 0,
      output: "",
      ports: [],
      files: [],
      mounts: [{ type: "volume", source: inUse }],
      createdAt: Date.now(),
    });
    const row = await h.test.db
      .selectFrom("service")
      .selectAll()
      .where("id", "=", service.id)
      .executeTakeFirstOrThrow();
    const done = await runnerTeardown(h.services).remove(
      {
        serviceId: row.id,
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        environmentId: row.environment_id,
        kind: row.kind,
        name: row.name,
        appName: row.app_name,
        serverId: row.server_id,
        status: row.status,
        settings: row.settings ?? {},
      },
      { stopFirst: true, removeVolumes: false, signal: new AbortController().signal },
    );
    expect(done).toEqual({
      removed: true,
      notes: [
        `The build cache volume ${inUse} that pack made for it is used by a container that isn't this service's, so it was kept.`,
      ],
    });
    expect([...runner.volumes.keys()].sort()).toEqual([inUse, ...others].sort());
    runner.containers.delete("mine-1");
    for (const name of [inUse, ...others]) runner.volumes.delete(name);
  });
});
