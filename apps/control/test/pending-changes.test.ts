import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { pendingChangesText } from "@nearzero/shared";
import { sql } from "kysely";
import { loadGrants, WorkspaceAccess } from "../src/access/grants.ts";
import { ObjectRegistry } from "../src/access/objects.ts";
import { readServiceCapability } from "../src/agent/catalog/service-read.ts";
import {
  applicationApplied,
  canonicalJson,
  comparePending,
  fallbackPending,
  reloadApplied,
} from "../src/deploys/applied.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { readAppSettings } from "../src/service-runtime/app-settings.ts";
import { isInstanceAdmin, resolveActiveWorkspace } from "../src/workspaces/workspaces.ts";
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
 * Saved changes wait for a deploy (spec 32.27c): each successful deploy of an application or a
 * database records fingerprints of what it applied, and a service's detail compares what is saved
 * now with what its running version applied. Deploys run against the fake runner that speaks the
 * real protocol.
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

afterAll(async () => {
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, project cascade`.execute(h.test.db);
  runner.containers.clear();
  runner.images.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.crashing.clear();
  runner.exposedPorts.clear();
  runner.buildFailure = null;
  runner.commands.length = 0;
  h.services.hostnameProviders = new HostnameProviders();
  owner = await setUpNamedOwner(h);
});

/** Runs due jobs until none is left; a queue that never empties fails with what it holds. */
async function runJobs(): Promise<void> {
  for (let ran = 0; await worker.runOnce(); ran++) {
    if (ran > 200) {
      const jobs = await h.test.db.selectFrom("job").select(["kind", "state"]).execute();
      throw new Error(`The job queue never emptied: ${JSON.stringify(jobs)}`);
    }
  }
}

interface Made {
  id: string;
  environmentId: string;
}

async function app(settings: Record<string, unknown> = { image: "nginx:alpine" }): Promise<Made> {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings,
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return { id, environmentId: environments.development as string };
}

async function deployed(serviceId: string, body: Record<string, unknown> = {}): Promise<string> {
  const reply = await owner.post(`/services/${serviceId}/deployments`, body);
  expect(reply.status).toBe(202);
  await runJobs();
  const id = reply.body.deployment.id as string;
  const row = await h.test.db
    .selectFrom("deployment")
    .select(["status", "error"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(row).toEqual({ status: "active", error: null });
  return id;
}

async function reloaded(serviceId: string): Promise<string> {
  const reply = await owner.post(`/services/${serviceId}/reload`, {});
  expect(reply.status).toBe(200);
  await runJobs();
  return reply.body.deploymentId as string;
}

async function pending(serviceId: string) {
  const reply = await owner.get(`/services/${serviceId}`);
  expect(reply.status).toBe(200);
  return reply.body.service.pendingChanges as { groups: string[]; reloadApplies: boolean } | null;
}

async function saveVariables(serviceId: string, text: string) {
  const reply = await owner.put(`/services/${serviceId}/variables`, { text });
  expect(reply.status).toBe(200);
  return reply.body;
}

async function appliedOf(deploymentId: string) {
  const row = await h.test.db
    .selectFrom("deployment")
    .select("applied")
    .where("id", "=", deploymentId)
    .executeTakeFirstOrThrow();
  return row.applied as Record<string, string> | null;
}

const NOTHING = { groups: [], reloadApplies: false };

describe("fingerprints (pure)", () => {
  test("canonical JSON sorts keys at every level and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null }, e: undefined })).toBe(
      '{"a":{"c":null,"d":[2,1]},"b":1}',
    );
  });

  test("what a deploy saves itself never changes them", () => {
    const base = readAppSettings({
      source: {
        type: "upload",
        buildPath: "",
        upload: { id: "a", fileName: "app.zip", sizeBytes: 9, sha256: "f00", uploadedAt: "x" },
      },
      servicePort: 3000,
      servicePortAuto: true,
    });
    const record = (settings: typeof base, runtime: Record<string, string> = { A: "1" }) =>
      applicationApplied({ serviceId: "s1", settings, runtime, build: {}, files: {} });
    // The port a deploy found, the archive's own copy, and a port source a deploy may note.
    const rewritten = readAppSettings({
      source: {
        type: "upload",
        buildPath: "",
        upload: { id: "b", fileName: "app.zip", sizeBytes: 9, sha256: "f00", uploadedAt: "y" },
      },
      servicePort: 8080,
      servicePortAuto: true,
      servicePortSource: "listening",
      pendingVolumeRemovals: ["old-data"],
    });
    expect(record(rewritten)).toEqual(record(base));
    // A typed port is the person's: it counts.
    const typed = { ...base, servicePortAuto: false, servicePort: 5000 };
    expect(comparePending(record(base), record(typed), { reloadable: true })).toEqual({
      groups: ["ports"],
      reloadApplies: true,
    });
    // Variables are compared as names and values, whatever their order.
    expect(record(base, { A: "1", B: "2" })).toEqual(record(base, { B: "2", A: "1" }));
    // Fingerprints are bound to the service and hold no value.
    const other = applicationApplied({
      serviceId: "s2",
      settings: base,
      runtime: { A: "1" },
      build: {},
      files: {},
    });
    expect(other.variables).not.toBe(record(base).variables);
    expect(JSON.stringify(record(base, { TOKEN: "very-secret-value" }))).not.toContain(
      "very-secret-value",
    );
  });

  test("a Reload keeps what it applies and carries the rest over", () => {
    const restarted = {
      variables: "a".repeat(64),
      build: "b".repeat(64),
      buildVariables: "c".repeat(64),
    };
    const now = { variables: "d".repeat(64), build: "e".repeat(64), ports: "f".repeat(64) };
    expect(reloadApplied(now, restarted)).toEqual({
      variables: "d".repeat(64),
      buildVariables: "c".repeat(64),
      build: "b".repeat(64),
      ports: "f".repeat(64),
    });
    expect(reloadApplied(now, null)).toEqual({ variables: "d".repeat(64), ports: "f".repeat(64) });
  });

  test("old deployments: variables saved since count, a build's too", () => {
    expect(fallbackPending({ variablesSavedSince: false, builds: true, reloadable: true })).toEqual(
      NOTHING,
    );
    expect(fallbackPending({ variablesSavedSince: true, builds: false, reloadable: true })).toEqual(
      {
        groups: ["variables"],
        reloadApplies: true,
      },
    );
    expect(fallbackPending({ variablesSavedSince: true, builds: true, reloadable: true })).toEqual({
      groups: ["variables", "buildVariables"],
      reloadApplies: false,
    });
  });

  test("the banner's words name each kind of change once", () => {
    expect(pendingChangesText(["variables"])).toBe(
      "Variables changed since the last deploy. Redeploy to apply them.",
    );
    expect(pendingChangesText(["variables", "buildVariables", "ports"])).toBe(
      "Variables and ports changed since the last deploy. Redeploy to apply them.",
    );
    expect(pendingChangesText(["build", "ports", "mounts"])).toBe(
      "Build settings, ports and mounts changed since the last deploy. Redeploy to apply them.",
    );
    expect(pendingChangesText([])).toBe("");
  });
});

describe("changes waiting on an application (spec 32.27c)", () => {
  test("never deployed: null; equal after a deploy; changed after a save; equal again when reverted", async () => {
    // No port typed: the deploy works it out from the image and saves it, which isn't a change.
    runner.exposedPorts.set("nginx:alpine", ["80/tcp"]);
    const service = await app();
    expect(await pending(service.id)).toBeNull();
    const saved = await saveVariables(service.id, "API_URL=https://one.example.com\n");
    expect(saved.deployed).toBe(false);
    expect(await pending(service.id)).toBeNull();

    const first = await deployed(service.id);
    const settings = await h.test.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", service.id)
      .executeTakeFirstOrThrow();
    expect(settings.settings?.servicePort).toBe(80);
    expect(await pending(service.id)).toEqual(NOTHING);
    // Only fingerprints are kept.
    const record = await appliedOf(first);
    expect(Object.keys(record ?? {}).sort()).toEqual(["build", "mounts", "ports", "variables"]);
    expect(JSON.stringify(record)).not.toContain("one.example.com");

    const changed = await saveVariables(service.id, "API_URL=https://two.example.com\n");
    expect(changed.deployed).toBe(true);
    // An image builds nothing: only runtime variables, which a Reload applies.
    expect(await pending(service.id)).toEqual({ groups: ["variables"], reloadApplies: true });
    await saveVariables(service.id, "API_URL=https://one.example.com\n");
    expect(await pending(service.id)).toEqual(NOTHING);

    // Shared variables count too, after references.
    await owner.put(`/environments/${service.environmentId}/variables`, { text: "REGION=eu\n" });
    expect(await pending(service.id)).toEqual({ groups: ["variables"], reloadApplies: true });
    // A Redeploy applies them.
    await deployed(service.id, { redeploy: true });
    expect(await pending(service.id)).toEqual(NOTHING);
  });

  test("a Reload clears a runtime-only change, and keeps the build's record", async () => {
    const service = await app();
    await owner.put(`/services/${service.id}/source`, {
      type: "git",
      url: "https://git.example.test/acme/web.git",
      branch: "main",
    });
    const first = await deployed(service.id);
    expect(await pending(service.id)).toEqual(NOTHING);
    const built = await appliedOf(first);
    expect(built?.buildVariables).toMatch(/^[0-9a-f]{64}$/);

    // Ports: runtime-applied, so the banner offers Reload.
    const ports = await owner.put(`/services/${service.id}/ports`, {
      ports: [{ containerPort: 8080, publishedPort: 18080 }],
    });
    expect(ports.status).toBe(200);
    expect(await pending(service.id)).toEqual({ groups: ["ports"], reloadApplies: true });
    const reload = await reloaded(service.id);
    expect(await pending(service.id)).toEqual(NOTHING);
    const record = await appliedOf(reload);
    expect(record?.build).toBe(built?.build);
    expect(record?.buildVariables).toBe(built?.buildVariables);

    // A variable reaches the build too: Reload doesn't apply that.
    await saveVariables(service.id, "NEXT_PUBLIC_API=https://api.example.com\n");
    expect(await pending(service.id)).toEqual({
      groups: ["variables", "buildVariables"],
      reloadApplies: false,
    });
    await reloaded(service.id);
    expect(await pending(service.id)).toEqual({ groups: ["buildVariables"], reloadApplies: false });
    await deployed(service.id, { redeploy: true });
    expect(await pending(service.id)).toEqual(NOTHING);

    // Build settings need a rebuild.
    await owner.put(`/services/${service.id}/build`, {
      builder: { type: "automatic" },
      commands: { install: "", build: "npm run build", start: "" },
    });
    expect(await pending(service.id)).toEqual({ groups: ["build"], reloadApplies: false });
  });

  test("a deployment from before 32.27c counts variables saved after it started", async () => {
    const service = await app();
    const first = await deployed(service.id);
    await h.test.db
      .updateTable("deployment")
      .set({ applied: null })
      .where("id", "=", first)
      .execute();
    expect(await pending(service.id)).toEqual(NOTHING);
    await saveVariables(service.id, "A=1\n");
    expect(await pending(service.id)).toEqual({ groups: ["variables"], reloadApplies: true });
    // Saved before the deploy started: nothing waits.
    await h.test.db
      .updateTable("deployment")
      .set({ started_at: sql<Date>`now() + interval '1 minute'` })
      .where("id", "=", first)
      .execute();
    expect(await pending(service.id)).toEqual(NOTHING);
  });

  test("nothing waits while a deploy is queued, or when the variables can't be read", async () => {
    const service = await app();
    await deployed(service.id);
    await saveVariables(service.id, "A=1\n");
    expect((await pending(service.id))?.groups).toEqual(["variables"]);

    // A broken reference: the Variables tab says why, the banner stays away.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a variable reference, as typed.
    await saveVariables(service.id, "A=${{MISSING}}\n");
    expect(await pending(service.id)).toBeNull();
    await saveVariables(service.id, "A=1\n");
    // Saved with another install secret.
    await h.test.db
      .updateTable("variable_set")
      .set({ sealed: "nzs1.unreadable" })
      .where("service_id", "=", service.id)
      .execute();
    expect(await pending(service.id)).toBeNull();
    await h.test.db.deleteFrom("variable_set").where("service_id", "=", service.id).execute();
    expect(await pending(service.id)).toEqual(NOTHING);

    await saveVariables(service.id, "A=2\n");
    const queued = await owner.post(`/services/${service.id}/deployments`, {});
    expect(queued.status).toBe(202);
    expect(await pending(service.id)).toBeNull();
    await runJobs();
    expect(await pending(service.id)).toEqual(NOTHING);
  });

  test("the Agent reports it and changes nothing", async () => {
    const service = await app();
    await deployed(service.id);
    await saveVariables(service.id, "A=1\n");
    const before = await h.test.db.selectFrom("deployment").select("id").execute();
    const read = (await readServiceCapability.run(
      {
        services: h.services,
        actor: await ownerActor(),
        signal: new AbortController().signal,
      } as never,
      { service: "web" } as never,
    )) as { result: { changesWaiting: string | null } };
    expect(read.result.changesWaiting).toBe(
      "Variables changed since the last deploy. Redeploy to apply them. Reload applies them without rebuilding.",
    );
    expect(await h.test.db.selectFrom("deployment").select("id").execute()).toEqual(before);
  });
});

describe("changes waiting on a database (spec 32.27c)", () => {
  test("its variables and image wait for the next deploy; Reload is never offered", async () => {
    const { environments } = await makeProject(owner, "Data");
    const environmentId = environments.development as string;
    const made = await makeService(owner, environmentId, {
      kind: "postgres",
      name: "db",
      settings: { password: "pg-pass-1234" },
    });
    const id = made.service.id as string;
    expect(await pending(id)).toBeNull();
    const first = await deployed(id);
    expect(Object.keys((await appliedOf(first)) ?? {}).sort()).toEqual([
      "database",
      "ports",
      "variables",
    ]);
    expect(await pending(id)).toEqual(NOTHING);

    const shared = await owner.put(`/environments/${environmentId}/variables`, {
      text: "TZ=UTC\n",
    });
    expect(shared.status).toBe(200);
    // Saving shared variables says how many deployed services get them.
    expect(shared.body.deployedServices).toBe(1);
    expect(await pending(id)).toEqual({ groups: ["variables"], reloadApplies: false });

    const image = await owner.patch(`/services/${id}`, { settings: { image: "postgres:17" } });
    expect(image.status).toBe(200);
    expect(await pending(id)).toEqual({ groups: ["variables", "database"], reloadApplies: false });
    await deployed(id, { redeploy: true });
    expect(await pending(id)).toEqual(NOTHING);
  });
});

/** The owner as an Agent capability's actor. */
async function ownerActor() {
  const person = await h.test.db
    .selectFrom("person")
    .select("id")
    .where("email", "=", "owner@example.com")
    .executeTakeFirstOrThrow();
  const workspace = await resolveActiveWorkspace(h.test.db, {
    id: crypto.randomUUID(),
    personId: person.id,
    activeWorkspaceId: null,
  });
  if (!workspace) throw new Error("no workspace");
  const isAdmin = await isInstanceAdmin(h.test.db, person.id);
  return {
    personId: person.id,
    email: "owner@example.com",
    sessionId: "agent",
    clientAddress: "127.0.0.1",
    secure: false,
    userAgent: null,
    workspace,
    role: workspace.role,
    isInstanceAdmin: isAdmin,
    access: new WorkspaceAccess(
      h.test.db,
      h.services.objects,
      await loadGrants(h.test.db, {
        personId: person.id,
        workspaceId: workspace.id,
        role: workspace.role,
        isInstanceAdmin: isAdmin,
      }),
    ),
  };
}
