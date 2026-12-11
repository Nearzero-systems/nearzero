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
  DEPLOYMENTS_KEPT_PER_SERVICE,
  NEARZERO_LABELS,
  PUSH_DEPLOYS_PAUSED,
  ROLLBACK_NO_DATABASES,
  ROLLBACK_NO_DIGEST,
  ROLLBACK_ONLY_PREVIOUS,
  ROLLBACK_UPLOAD_GONE,
} from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { COMPOSE_ROLLBACK_UNAVAILABLE } from "../src/compose-runtime/deploy.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { pruneDeployments } from "../src/deploys/retention.ts";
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
import { addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Rollbacks end to end against the fake runner (spec 33.2, 33.2a): "Redeploy this version" reuses
 * the earlier version's image when it is still on the server and builds nothing; otherwise a Git
 * app builds that commit again, an image app pulls the digest it recorded, and an upload app
 * builds the upload while it is kept. A rollback that becomes active pauses push deploys until a
 * manual deploy or Resume; Redeploy leaves the pause.
 */

setDefaultTimeout(60_000);

let h: Harness;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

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
  runner.routes.clear();
  runner.digests.clear();
  runner.reportsDigests = true;
  runner.buildFailure = null;
  runner.commands.length = 0;
  h.services.hostnameProviders = new HostnameProviders();
  owner = await setUpNamedOwner(h);
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function app(settings: Record<string, unknown> = { servicePort: 3000 }) {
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

/** A Git app deployed at commit A, then at commit B: A is the previous version. */
async function gitAppAtB() {
  const service = await app();
  await owner.put(`/services/${service.id}/source`, {
    type: "git",
    url: "https://git.example.test/acme/web.git",
    branch: "main",
  });
  runner.headCommit = COMMIT_A;
  const a = await deploy(service.id);
  await runJobs();
  runner.headCommit = COMMIT_B;
  const b = await deploy(service.id);
  await runJobs();
  expect((await deployment(a.id)).status).toBe("previous");
  expect((await deployment(b.id)).status).toBe("active");
  return { service, a, b };
}

async function deploy(serviceId: string, browser = owner) {
  const reply = await browser.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  return reply.body.deployment as { id: string; status: string };
}

async function rollback(deploymentId: string, browser = owner) {
  return browser.post(`/deployments/${deploymentId}/rollback`, {});
}

async function deployment(id: string) {
  return (await owner.get(`/deployments/${id}`)).body.deployment;
}

async function logOf(id: string): Promise<string> {
  return (await owner.get(`/deployments/${id}/log?lines=all`)).body.text as string;
}

async function row(id: string) {
  return h.test.db
    .selectFrom("deployment")
    .select(["image", "image_digest", "builds", "commit_hash", "title", "rollback_of", "source"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

async function webhookPath(serviceId: string): Promise<string> {
  const created = await owner.post(`/services/${serviceId}/webhook`, {});
  expect(created.status).toBe(200);
  return new URL(created.body.url).pathname.replace("/api/v1", "");
}

function push(path: string) {
  return h.browser().post(path, { ref: "refs/heads/main", after: "c".repeat(40) });
}

async function pausedOf(serviceId: string) {
  return (await owner.get(`/services/${serviceId}`)).body.service.pushDeploysPaused;
}

describe("Redeploy this version (spec 33.2, 33.2a)", () => {
  test("with the image kept, nothing is built: it goes live and the version it replaced is previous", async () => {
    const { service, a, b } = await gitAppAtB();
    const before = await deployment(a.id);
    expect(before.can.rollback).toBe(true);
    expect((await deployment(b.id)).can.rollback).toBe(false);
    const imageA = (await row(a.id)).image as string;
    const builds = runner.builds;

    const reply = await rollback(a.id);
    expect(reply.status).toBe(202);
    expect(reply.body.message).toBe("Rollback started");
    expect(reply.body.deployment).toMatchObject({
      trigger: "rollback",
      title: "Rolled back to aaaaaaa",
      rollbackOf: { id: a.id, commit: COMMIT_A, title: "Add the home page" },
    });
    const id = reply.body.deployment.id as string;
    await runJobs();

    const done = await deployment(id);
    expect(done.status).toBe("active");
    expect(done.title).toBe("Rolled back to aaaaaaa");
    expect(done.commit).toBe(COMMIT_A);
    expect(done.image).toBe(imageA);
    expect(done.rollbackOf).toEqual({ id: a.id, commit: COMMIT_A, title: "Add the home page" });
    expect((await deployment(b.id)).status).toBe("previous");
    expect((await deployment(a.id)).status).toBe("previous");
    expect(runner.builds).toBe(builds);
    expect(runner.commands.filter((command) => command.kind === "source.git")).toHaveLength(2);
    expect((await row(id)).builds).toBe(false);
    expect(await logOf(id)).toContain("Using the image built for aaaaaaa; nothing is rebuilt.");
    const containers = runner.serviceContainers(service.id);
    expect(containers).toHaveLength(1);
    expect(containers[0]?.image).toBe(imageA);
    expect(containers[0]?.labels[NEARZERO_LABELS.deployment]).toBe(id);
    // The list shows the label and the link back.
    const listed = (await owner.get(`/services/${service.id}/deployments`)).body.deployments;
    expect(listed[0]).toMatchObject({ id, trigger: "rollback", rollbackOf: { id: a.id } });
    // It paused push deploys, and its own page says so.
    expect(await pausedOf(service.id)).toEqual({
      deploymentId: id,
      commit: COMMIT_A,
      at: done.finishedAt,
    });
    expect((await deployment(id)).pushDeploysPaused).toEqual({
      serviceId: service.id,
      canResume: true,
    });
    expect((await deployment(b.id)).pushDeploysPaused).toBeNull();
  });

  test("with the image cleaned up, a Git app builds its target's commit again and says so", async () => {
    const { a } = await gitAppAtB();
    runner.images.delete((await row(a.id)).image as string);
    const builds = runner.builds;
    const reply = await rollback(a.id);
    const id = reply.body.deployment.id as string;
    await runJobs();
    const done = await deployment(id);
    expect(done.status).toBe("active");
    expect(done.commit).toBe(COMMIT_A);
    expect(done.title).toBe("Rolled back to aaaaaaa");
    expect(runner.builds).toBe(builds + 1);
    expect(
      runner.commands.filter((command) => command.kind === "source.git").at(-1)?.params,
    ).toMatchObject({
      commit: COMMIT_A,
    });
    expect((await row(id)).builds).toBe(true);
    const log = await logOf(id);
    expect(log).toContain("The image for aaaaaaa was cleaned up, so it is built again.");
    expect(log).not.toContain("Redeploy: rebuilding");
  });

  test("an image app goes back to the exact image it pulled, by digest, when its tag moved on", async () => {
    const service = await app({ image: "nginx:alpine", servicePort: 80 });
    const first = `nginx@sha256:${"1a2b3c4d".repeat(8)}`;
    const second = `nginx@sha256:${"9".repeat(64)}`;
    runner.digests.set("nginx:alpine", first);
    const a = await deploy(service.id);
    await runJobs();
    expect((await row(a.id)).image_digest).toBe(first);
    runner.digests.set("nginx:alpine", second);
    const b = await deploy(service.id);
    await runJobs();
    expect((await row(b.id)).image_digest).toBe(second);
    runner.images.delete((await row(a.id)).image as string);

    const reply = await rollback(a.id);
    expect(reply.body.deployment.title).toBe("Rolled back to nginx@sha256:1a2b3c4");
    const id = reply.body.deployment.id as string;
    await runJobs();
    expect((await deployment(id)).status).toBe("active");
    const pulls = runner.commands.filter((command) => command.kind === "image.pull");
    expect(pulls.at(-1)?.params.image).toBe(first);
    expect((await row(id)).image_digest).toBe(first);
    expect(await logOf(id)).toContain(
      "The image for nginx@sha256:1a2b3c4 was cleaned up, so it is pulled again by its digest.",
    );
  });

  test("an image deployed by a runner from before 1.2 records no digest; once cleaned up it can't come back", async () => {
    const service = await app({ image: "nginx:alpine", servicePort: 80 });
    runner.reportsDigests = false;
    const a = await deploy(service.id);
    await runJobs();
    expect((await deployment(a.id)).status).toBe("active");
    expect((await row(a.id)).image_digest).toBeNull();
    runner.reportsDigests = true;
    const b = await deploy(service.id);
    await runJobs();
    runner.images.delete((await row(a.id)).image as string);
    const reply = await rollback(a.id);
    expect(reply.body.deployment.title).toMatch(
      /^Rolled back to the version of \d{4}-\d\d-\d\d \d\d:\d\d UTC$/,
    );
    const id = reply.body.deployment.id as string;
    await runJobs();
    const failed = await deployment(id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(ROLLBACK_NO_DIGEST);
    expect((await deployment(b.id)).status).toBe("active");
    expect(runner.serviceContainers(service.id)[0]?.labels[NEARZERO_LABELS.deployment]).toBe(b.id);
    // A failed rollback pauses nothing.
    expect(await pausedOf(service.id)).toBeNull();
  });

  test("an upload app builds the upload while it is kept, and fails once it was replaced", async () => {
    const service = await app();
    const zip = (marker: number) => new Uint8Array([0x50, 0x4b, 3, 4, marker]);
    const upload = (marker: number) =>
      owner.request("POST", `/services/${service.id}/source/upload?fileName=site.zip`, zip(marker));
    expect((await upload(1)).status).toBe(201);
    const a = await deploy(service.id);
    await runJobs();
    const b = await deploy(service.id);
    await runJobs();
    const uploadId = ((await row(a.id)).source as { uploadId: string }).uploadId;
    runner.images.delete((await row(a.id)).image as string);
    const kept = await rollback(a.id);
    expect((await row(kept.body.deployment.id)).source).toMatchObject({ uploadId });
    await runJobs();
    expect((await deployment(kept.body.deployment.id)).status).toBe("active");
    expect(
      runner.commands.filter((command) => command.kind === "source.archive").at(-1)?.params,
    ).toMatchObject({ uploadId });

    // A new upload replaces the archive A and B were built from: once B's image is gone too,
    // it can't be built again.
    expect((await upload(2)).status).toBe(201);
    const gone = await rollback(b.id);
    expect(gone.status).toBe(202);
    runner.images.delete((await row(b.id)).image as string);
    await runJobs();
    const failed = await deployment(gone.body.deployment.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(ROLLBACK_UPLOAD_GONE);
  });

  test("it goes by the version's own source: an upload version of an app now on an image is built, not pulled", async () => {
    const service = await app();
    const zip = new Uint8Array([0x50, 0x4b, 3, 4, 1]);
    expect(
      (await owner.request("POST", `/services/${service.id}/source/upload?fileName=site.zip`, zip))
        .status,
    ).toBe(201);
    const a = await deploy(service.id);
    await runJobs();
    const uploadId = ((await row(a.id)).source as { uploadId: string }).uploadId;
    await owner.put(`/services/${service.id}/source`, { type: "image", image: "nginx:alpine" });
    await deploy(service.id);
    await runJobs();
    runner.images.delete((await row(a.id)).image as string);
    const pulls = runner.commands.filter((command) => command.kind === "image.pull").length;
    const reply = await rollback(a.id);
    await runJobs();
    const done = await deployment(reply.body.deployment.id);
    expect(done.status).toBe("active");
    expect(done.builder).not.toBe("image");
    expect(runner.commands.filter((command) => command.kind === "image.pull")).toHaveLength(pulls);
    expect(
      runner.commands.filter((command) => command.kind === "source.archive").at(-1)?.params,
    ).toMatchObject({ uploadId });
  });

  test("only an earlier successful version of an app or Compose service, for people who may deploy it", async () => {
    const { service, a, b } = await gitAppAtB();
    const active = await rollback(b.id);
    expect(active.status).toBe(409);
    expect(active.body.error.message).toBe(ROLLBACK_ONLY_PREVIOUS);
    await h.test.db
      .updateTable("deployment")
      .set({ status: "failed" })
      .where("id", "=", a.id)
      .execute();
    const failed = await rollback(a.id);
    expect(failed.status).toBe(409);
    expect(failed.body.error.message).toBe(ROLLBACK_ONLY_PREVIOUS);
    expect((await deployment(a.id)).can.rollback).toBe(false);
    await h.test.db
      .updateTable("deployment")
      .set({ status: "previous" })
      .where("id", "=", a.id)
      .execute();

    // A database's deployments have none.
    const { environments } = await makeProject(owner, "Data");
    const database = (
      await makeService(owner, environments.development as string, {
        kind: "postgres",
        name: "db",
        settings: { password: "pg-pass-1234" },
      })
    ).service as { id: string };
    const first = await deploy(database.id);
    await runJobs();
    await deploy(database.id);
    await runJobs();
    expect((await deployment(first.id)).status).toBe("previous");
    expect((await deployment(first.id)).can.rollback).toBe(false);
    const refused = await rollback(first.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(ROLLBACK_NO_DATABASES);

    // Someone without the service doesn't see the deployment; someone with it may roll back.
    const outsider = await addMember(h, owner, "kim@example.com", { scope: { serviceIds: [] } });
    expect((await rollback(a.id, outsider)).status).toBe(404);
    const member = await addMember(h, owner, "max@example.com", {
      scope: { serviceIds: [service.id] },
    });
    expect((await member.get(`/deployments/${a.id}`)).body.deployment.can.rollback).toBe(true);
    expect((await rollback(a.id, member)).status).toBe(202);
    const rows = await h.test.db
      .selectFrom("deployment")
      .select("trigger")
      .where("service_id", "=", database.id)
      .execute();
    expect(rows.every((item) => item.trigger !== "rollback")).toBe(true);
  });

  test("the deploy queue: it waits behind a building deploy and replaces a waiting one, like a manual deploy", async () => {
    const { service, a } = await gitAppAtB();
    // A deploy is building (its job is held aside here).
    const building = await deploy(service.id);
    await h.test.db
      .updateTable("deployment")
      .set({ status: "building" })
      .where("id", "=", building.id)
      .execute();
    const queued = await rollback(a.id);
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({
      waiting: true,
      replaced: false,
      message: "Rollback queued. It starts when the running deploy ends.",
    });
    // A push meanwhile records nothing: it would replace the rollback.
    const path = await webhookPath(service.id);
    const ignored = await push(path);
    expect(ignored.body).toEqual({ deployed: false, message: PUSH_DEPLOYS_PAUSED });
    // A manual deploy replaces the waiting rollback, and is a plain deploy again.
    const manual = await owner.post(`/services/${service.id}/deployments`, {});
    expect(manual.body.replaced).toBe(true);
    expect(manual.body.deployment.id).toBe(queued.body.deployment.id);
    expect(await row(manual.body.deployment.id)).toMatchObject({
      rollback_of: null,
      source: {},
      title: "Manual deployment",
    });
    // And a rollback replaces it back.
    const again = await rollback(a.id);
    expect(again.body).toMatchObject({
      replaced: true,
      message: "A deploy was already waiting; this rollback replaces it.",
    });
    expect(await row(again.body.deployment.id)).toMatchObject({
      rollback_of: a.id,
      title: "Rolled back to aaaaaaa",
      source: { type: "git" },
    });
  });

  test("a Compose service's rollback fails before anything changes, for now", async () => {
    const { environments } = await makeProject(owner, "Stack");
    const stack = (
      await makeService(owner, environments.development as string, {
        kind: "compose",
        name: "stack",
        settings: { format: "compose", composeFile: "services:\n  web:\n    image: nginx\n" },
      })
    ).service as { id: string; appName: string; projectId: string; environmentId: string };
    const workspace = await h.test.db
      .selectFrom("workspace")
      .select("id")
      .executeTakeFirstOrThrow();
    const target = await h.test.db
      .insertInto("deployment")
      .values({
        workspace_id: workspace.id,
        service_id: stack.id,
        project_id: stack.projectId,
        environment_id: stack.environmentId,
        service_kind: "compose",
        service_name: "stack",
        app_name: stack.appName,
        project_name: "Stack",
        environment_name: "development",
        server_name: "Nearzero host",
        status: "previous",
        trigger: "manual",
        finished_at: new Date(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect((await deployment(target.id)).can.rollback).toBe(true);
    const reply = await rollback(target.id);
    expect(reply.status).toBe(202);
    await runJobs();
    const failed = await deployment(reply.body.deployment.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(COMPOSE_ROLLBACK_UNAVAILABLE);
    expect(runner.commands.some((command) => command.kind.startsWith("compose."))).toBe(false);
  });
});

describe("push deploys pause after a rollback (33.2a)", () => {
  async function rolledBack() {
    const setup = await gitAppAtB();
    const path = await webhookPath(setup.service.id);
    const reply = await rollback(setup.a.id);
    await runJobs();
    const id = reply.body.deployment.id as string;
    expect((await deployment(id)).status).toBe("active");
    return { ...setup, path, rollbackId: id };
  }

  async function count(serviceId: string) {
    const rows = await h.test.db
      .selectFrom("deployment")
      .select("id")
      .where("service_id", "=", serviceId)
      .execute();
    return rows.length;
  }

  test("a push deploys nothing until Resume; Resume needs configure rights and is audited", async () => {
    const { service, path } = await rolledBack();
    const before = await count(service.id);
    const ignored = await push(path);
    expect(ignored.status).toBe(200);
    expect(ignored.body).toEqual({ deployed: false, message: PUSH_DEPLOYS_PAUSED });
    expect(await count(service.id)).toBe(before);

    // Deploy rights aren't enough: Resume is a setting.
    const member = await addMember(h, owner, "max@example.com", {
      scope: { serviceIds: [service.id] },
    });
    const refused = await member.post(`/services/${service.id}/push-deploys/resume`, {});
    expect(refused.status).toBe(403);
    const resumed = await owner.post(`/services/${service.id}/push-deploys/resume`, {});
    expect(resumed.status).toBe(200);
    expect(resumed.body).toEqual({
      resumed: true,
      message: "Push deploys resumed. The next push deploys.",
    });
    expect(await pausedOf(service.id)).toBeNull();
    const audit = await h.test.db
      .selectFrom("audit_event")
      .select("action")
      .where("action", "in", ["service.push-deploys-resumed", "service.rollback-requested"])
      .orderBy("id")
      .execute();
    expect(audit.map((item) => item.action)).toEqual([
      "service.rollback-requested",
      "service.push-deploys-resumed",
    ]);
    const again = await owner.post(`/services/${service.id}/push-deploys/resume`, {});
    expect(again.body.resumed).toBe(false);

    const deployed = await push(path);
    expect(deployed.status).toBe(202);
    expect(deployed.body.deployed).toBe(true);
  });

  test("a manual deploy resumes them once it is live; Redeploy leaves the pause", async () => {
    const { service, path, rollbackId } = await rolledBack();
    const redeploy = await owner.post(`/deployments/${rollbackId}/redeploy`, {});
    expect(redeploy.status).toBe(202);
    await runJobs();
    expect((await deployment(redeploy.body.deployment.id)).status).toBe("active");
    // Redeploy rebuilt the rolled-back commit, and pushes stay paused.
    expect((await deployment(redeploy.body.deployment.id)).commit).toBe(COMMIT_A);
    expect((await pausedOf(service.id))?.deploymentId).toBe(rollbackId);
    expect((await push(path)).body.deployed).toBe(false);

    runner.headCommit = COMMIT_B;
    const manual = await deploy(service.id);
    await runJobs();
    expect((await deployment(manual.id)).status).toBe("active");
    expect(await pausedOf(service.id)).toBeNull();
    expect((await push(path)).status).toBe(202);
  });

  test("a later rollback pauses them in its own name", async () => {
    const { service, a, b, rollbackId } = await rolledBack();
    expect((await deployment(b.id)).status).toBe("previous");
    const back = await rollback(b.id);
    await runJobs();
    expect((await deployment(back.body.deployment.id)).status).toBe("active");
    expect((await deployment(rollbackId)).status).toBe("previous");
    expect((await pausedOf(service.id))?.deploymentId).toBe(back.body.deployment.id);
    expect((await pausedOf(service.id))?.commit).toBe(COMMIT_B);
    expect((await deployment(a.id)).status).toBe("previous");
  });

  test("retention keeps the rollback that paused them", async () => {
    const { service, rollbackId } = await rolledBack();
    const workspace = await h.test.db
      .selectFrom("workspace")
      .select("id")
      .executeTakeFirstOrThrow();
    await h.test.db
      .insertInto("deployment")
      .values(
        Array.from({ length: DEPLOYMENTS_KEPT_PER_SERVICE + 2 }, (_, index) => ({
          workspace_id: workspace.id,
          service_id: service.id,
          service_kind: "application" as const,
          service_name: "web",
          app_name: service.appName,
          project_name: "Shop",
          environment_name: "development",
          server_name: "Nearzero host",
          trigger: "redeploy" as const,
          status: "failed" as const,
          created_at: new Date(Date.now() + (index + 1) * 1_000),
        })),
      )
      .execute();
    await pruneDeployments(h.test.db);
    const kept = await h.test.db
      .selectFrom("deployment")
      .select("id")
      .where("id", "=", rollbackId)
      .executeTakeFirst();
    expect(kept?.id).toBe(rollbackId);
    expect((await pausedOf(service.id))?.deploymentId).toBe(rollbackId);
  });
});
