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
  NEARZERO_LABELS,
  PUSH_DEPLOYS_PAUSED,
  ROLLBACK_COMPOSE_NO_COMMIT,
  ROLLBACK_NO_COMPOSE_FILES,
  rollbackComposeNotGitMessage,
} from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { readComposeFiles } from "../src/compose-runtime/rollback.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { composeWebService } from "../src/domains/hostnames.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { type FakeCompose, installFakeCompose } from "./support/fake-compose.ts";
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
 * Compose rollbacks end to end against the fake runner and its pretend Docker Compose (spec
 * 33.2, 33.2a): a successful deploy keeps the files it ran and its pulled images' digests; going
 * back to it runs that Compose file again with today's settings, on the version's own built
 * images while they are on the server (nothing is built) or built again from its commit, with
 * its pulled services pinned to their digests. A version from before 1.2 fails before anything
 * changes, a failed rollback puts the running version back, pruning keeps what a rollback runs,
 * and push deploys pause as for apps.
 */

setDefaultTimeout(120_000);

let h: Harness;
let runner: FakeRunner;
let compose: FakeCompose;
let stopBeats: () => void = () => {};
let worker: JobWorker;
let owner: Browser;

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const POSTGRES_A = `postgres@sha256:${"1a2b3c4d".repeat(8)}`;
const POSTGRES_B = `postgres@sha256:${"5e6f7a8b".repeat(8)}`;

/** Version A: a built web service and a pulled database. */
const FILE_A = `services:
  web:
    build: .
    expose: ["80"]
    environment:
      VERSION: a
  db:
    image: postgres:17
`;
/** Version B: the same services, changed. */
const FILE_B = FILE_A.replace("VERSION: a", "VERSION: b");

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  compose = installFakeCompose(runner);
  stopBeats = runner.keepAlive();
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
});

afterAll(async () => {
  stopBeats();
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, router_route, project cascade`.execute(h.test.db);
  runner.containers.clear();
  runner.images.clear();
  runner.routes.clear();
  runner.digests.clear();
  runner.reportsDigests = true;
  runner.commands.length = 0;
  compose.crashing.clear();
  compose.deploys.length = 0;
  compose.repository.clear();
  h.services.hostnameProviders = new HostnameProviders();
  h.services.hostnameProviders.register("test", async (request) => {
    const row = await h.test.db
      .selectFrom("service")
      .select(["name", "settings"])
      .where("id", "=", request.serviceId)
      .executeTakeFirstOrThrow();
    const web = composeWebService(row.settings ?? {});
    if (!web) return { routes: [], notes: [] };
    return {
      routes: [
        {
          host: `${row.name}.example.test`,
          path: "/",
          port: web.port ?? request.port,
          composeService: web.name,
          https: false,
        },
      ],
      notes: [],
    };
  });
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function stack(deploySettings: Record<string, unknown> = {}) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "compose",
    name: "shop",
    settings: { format: "compose", composeFile: FILE_A },
  });
  const id = created.service.id as string;
  const saved = await owner.patch(`/services/${id}/deploy-settings`, {
    stabilitySeconds: 0,
    ...deploySettings,
  });
  if (saved.status !== 200) throw new Error(JSON.stringify(saved.body));
  return { id, appName: created.service.appName as string };
}

/** The stack from a Git repository, its file at deploy/compose.yml. */
async function repositoryStack() {
  const service = await stack();
  await h.test.db
    .updateTable("service")
    .set({
      settings: sql`settings || ${JSON.stringify({
        source: {
          type: "git",
          url: "https://git.example.test/acme/shop.git",
          branch: "main",
          composePath: "./deploy/compose.yml",
        },
      })}::jsonb`,
    })
    .where("id", "=", service.id)
    .execute();
  return service;
}

async function saveFile(serviceId: string, file: string) {
  const saved = await owner.patch(`/services/${serviceId}`, { settings: { composeFile: file } });
  expect(saved.status).toBe(200);
}

async function deploy(serviceId: string) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  if (reply.status !== 202) throw new Error(JSON.stringify(reply.body));
  await runJobs();
  return deployment(reply.body.deployment.id);
}

async function rollback(deploymentId: string) {
  const reply = await owner.post(`/deployments/${deploymentId}/rollback`, {});
  expect(reply.status).toBe(202);
  await runJobs();
  return deployment(reply.body.deployment.id);
}

async function deployment(id: string) {
  return (await owner.get(`/deployments/${id}`)).body.deployment as {
    id: string;
    status: string;
    error: string | null;
    title: string;
    commit: string | null;
    image: string | null;
    rollbackOf: { id: string } | null;
  };
}

async function logOf(id: string): Promise<string> {
  return (await owner.get(`/deployments/${id}/log?lines=all`)).body.text as string;
}

async function row(id: string) {
  return h.test.db
    .selectFrom("deployment")
    .select(["image", "builds", "commit_hash", "title", "compose_files"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

async function filesOf(id: string) {
  return readComposeFiles((await row(id)).compose_files);
}

/** What the last compose.deploy ran: the person's file, Nearzero's additions, pull and build. */
function lastRun() {
  const sent = compose.deploys.at(-1) as {
    files: { name: string; content: string }[];
    pull: boolean;
    build: boolean;
  };
  return {
    file: sent.files[0]?.content ?? "",
    additions: sent.files[1]?.content ?? "",
    pull: sent.pull,
    build: sent.build,
  };
}

function tag(appName: string, service: string, deploymentId: string) {
  return `nearzero/${appName}-${service}:${deploymentId.slice(0, 8)}`;
}

function containersOf(serviceId: string) {
  return runner.serviceContainers(serviceId).map((container) => ({
    service: container.labels["com.docker.compose.service"],
    image: container.image,
    deployment: container.labels[NEARZERO_LABELS.deployment],
  }));
}

async function pausedOf(serviceId: string) {
  return (await owner.get(`/services/${serviceId}`)).body.service.pushDeploysPaused;
}

/** Version A deployed, then version B: A is the previous version. */
async function pastedAtB(deploySettings: Record<string, unknown> = {}) {
  const service = await stack(deploySettings);
  runner.digests.set("postgres:17", POSTGRES_A);
  const a = await deploy(service.id);
  expect(a.status).toBe("active");
  await saveFile(service.id, FILE_B);
  runner.digests.set("postgres:17", POSTGRES_B);
  const b = await deploy(service.id);
  expect(b.status).toBe("active");
  expect((await deployment(a.id)).status).toBe("previous");
  return { service, a, b };
}

describe("what a Compose deploy keeps (33.2a, 0993)", () => {
  test("its Compose file, Nearzero's additions and its pulled services' digests", async () => {
    const service = await stack();
    runner.digests.set("postgres:17", POSTGRES_A);
    const done = await deploy(service.id);
    expect(done.status).toBe("active");
    const files = await filesOf(done.id);
    expect(files?.composeFile).toBe(FILE_A);
    expect(files?.additionsFile).toBe(lastRun().additions);
    expect(files?.additionsFile).toContain(done.id);
    // The pulled service only: a built image has no digest.
    expect(files?.images).toEqual({ db: POSTGRES_A });
    expect(done.image).toBe(tag(service.appName, "web", done.id));
  });

  test("a runner from before 1.2 reports no digests: none are kept, and the deploy works", async () => {
    const service = await stack();
    runner.reportsDigests = false;
    const done = await deploy(service.id);
    expect(done.status).toBe("active");
    expect((await filesOf(done.id))?.images).toEqual({});
    expect((await filesOf(done.id))?.composeFile).toBe(FILE_A);
  });
});

describe("Redeploy this version of a Compose service (spec 33.2, 33.2a)", () => {
  test("with its images kept, nothing is built: the version's file runs on its own tags", async () => {
    const { service, a, b } = await pastedAtB();
    const tagA = tag(service.appName, "web", a.id);
    expect(runner.images.has(tagA)).toBe(true);

    const done = await rollback(a.id);
    expect(done.status).toBe("active");
    expect(done.title).toMatch(/^Rolled back to the version of \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    expect(done.rollbackOf?.id).toBe(a.id);
    expect((await deployment(b.id)).status).toBe("previous");

    // Version A's file, nothing built, its web service on A's tag and its database pinned.
    const run = lastRun();
    expect(run.file).toBe(FILE_A);
    expect(run.build).toBe(false);
    expect(run.additions).toContain(`image: "${tagA}"`);
    expect(run.additions).toContain(`image: "${POSTGRES_A}"`);
    expect(run.additions).toContain(done.id);
    expect(run.additions).not.toContain(tag(service.appName, "web", done.id));
    expect(new Set(containersOf(service.id))).toEqual(
      new Set([
        { service: "web", image: tagA, deployment: done.id },
        { service: "db", image: POSTGRES_A, deployment: done.id },
      ]),
    );
    const text = await logOf(done.id);
    const version = done.title.replace("Rolled back to ", "");
    expect(text).toContain(`Using the Compose file that ran for ${version}.`);
    expect(text).toContain(`Using the images built for ${version}; nothing is rebuilt.`);
    expect(text).toContain(`db runs the exact image ${version} pulled, by digest.`);
    expect(text).not.toContain("Using the Compose file saved on this service.");

    // It runs A's tag, and records it so pruning keeps it; it never counted as a build.
    const record = await row(done.id);
    expect(record.image).toBe(tagA);
    expect(record.builds).toBe(false);
    expect(await filesOf(done.id)).toMatchObject({
      composeFile: FILE_A,
      images: { db: POSTGRES_A },
    });
    expect(runner.images.has(tagA)).toBe(true);

    // The stack now runs A's file: the saved file (B's) waits for a deploy.
    const stackRow = await h.test.db
      .selectFrom("compose_stack")
      .select(["deployment_id", "compose_file"])
      .where("service_id", "=", service.id)
      .executeTakeFirstOrThrow();
    expect(stackRow).toEqual({ deployment_id: done.id, compose_file: FILE_A });
    const view = (await owner.get(`/services/${service.id}/compose`)).body;
    expect(view.needsDeploy).toBe(true);
  });

  test("with a built image cleaned up, the stack is built again from the version's commit", async () => {
    const service = await repositoryStack();
    runner.headCommit = COMMIT_A;
    compose.repository.set("deploy/compose.yml", FILE_A);
    const a = await deploy(service.id);
    expect(a.status).toBe("active");
    expect(a.commit).toBe(COMMIT_A);
    // B's Compose file moved to the repository's root.
    await h.test.db
      .updateTable("service")
      .set({
        settings: sql`jsonb_set(settings, '{source,composePath}', '"./compose.yml"')`,
      })
      .where("id", "=", service.id)
      .execute();
    runner.headCommit = COMMIT_B;
    compose.repository.set("deploy/compose.yml", FILE_B);
    compose.repository.set("compose.yml", FILE_B);
    const b = await deploy(service.id);
    expect(b.status).toBe("active");
    expect((compose.deploys.at(-1) as { directory: string }).directory).toBe("repo");
    runner.images.delete(tag(service.appName, "web", a.id));

    const done = await rollback(a.id);
    expect(done.status).toBe("active");
    expect(done.title).toBe("Rolled back to aaaaaaa");
    expect(done.commit).toBe(COMMIT_A);
    // Fetched at A's commit with today's connection; A's file runs, though the repository's
    // file reads B's now.
    const fetches = runner.commands.filter((command) => command.kind === "source.git");
    expect(fetches.at(-1)?.params).toMatchObject({ commit: COMMIT_A });
    // From A's own folder of the repository.
    const prepared = runner.commands.filter((command) => command.kind === "compose.prepare");
    expect(prepared.at(-1)?.params.repository).toMatchObject({ composePath: "deploy/compose.yml" });
    expect((compose.deploys.at(-1) as { directory: string }).directory).toBe("repo/deploy");
    const run = lastRun();
    expect(run.file).toBe(FILE_A);
    expect(run.build).toBe(true);
    const own = tag(service.appName, "web", done.id);
    expect(run.additions).toContain(`image: "${own}"`);
    // The database stays pinned to the digest A pulled.
    expect(run.additions).toContain(`image: "${(await filesOf(a.id))?.images.db}"`);
    const record = await row(done.id);
    expect(record.builds).toBe(true);
    expect(record.image).toBe(own);
    expect(runner.images.has(own)).toBe(true);
    const text = await logOf(done.id);
    expect(text).toContain("The image for aaaaaaa was cleaned up, so it is built again.");
    expect(text).toContain("Using the Compose file that ran for aaaaaaa.");
    expect(text).not.toContain("Using ./deploy/compose.yml from the repository.");
  });

  test("a built service that names its own image keeps no version of it: the stack is built again", async () => {
    const service = await stack();
    const own = `${FILE_A}  worker:\n    build: ./worker\n    image: acme/worker:latest\n`;
    await saveFile(service.id, own);
    const a = await deploy(service.id);
    expect(a.status).toBe("active");
    await saveFile(service.id, FILE_B);
    const b = await deploy(service.id);
    expect(b.status).toBe("active");
    // A's web image is still there; the worker's own name was built over since.
    expect(runner.images.has(tag(service.appName, "web", a.id))).toBe(true);
    const done = await rollback(a.id);
    expect(done.status).toBe("active");
    expect(lastRun().build).toBe(true);
    expect(lastRun().file).toBe(own);
    const version = done.title.replace("Rolled back to ", "");
    const text = await logOf(done.id);
    expect(text).toContain(
      `worker names its own image, which each build replaces, so ${version} is built again.`,
    );
    expect(text).not.toContain("nothing is rebuilt");
    expect((await row(done.id)).builds).toBe(true);
    expect((await row(done.id)).image).toBe(tag(service.appName, "web", done.id));
  });

  test("pulled services run the exact images the version pulled, though their tags moved on", async () => {
    const { service, a, b } = await pastedAtB();
    expect((await filesOf(a.id))?.images).toEqual({ db: POSTGRES_A });
    expect((await filesOf(b.id))?.images).toEqual({ db: POSTGRES_B });
    const done = await rollback(a.id);
    expect(done.status).toBe("active");
    const run = lastRun();
    expect(run.pull).toBe(true);
    expect(run.additions).toContain(`image: "${POSTGRES_A}"`);
    expect(run.additions).not.toContain(POSTGRES_B);
    expect(containersOf(service.id).find((item) => item.service === "db")?.image).toBe(POSTGRES_A);
    expect((await filesOf(done.id))?.images).toEqual({ db: POSTGRES_A });
  });

  test("a version deployed by a runner from before 1.2 runs its pulled tags as written, and says so", async () => {
    const service = await stack();
    runner.reportsDigests = false;
    const a = await deploy(service.id);
    expect((await filesOf(a.id))?.images).toEqual({});
    await saveFile(service.id, FILE_B);
    const b = await deploy(service.id);
    expect(b.status).toBe("active");

    const done = await rollback(a.id);
    expect(done.status).toBe("active");
    const run = lastRun();
    expect(run.file).toBe(FILE_A);
    expect(run.build).toBe(false);
    expect(run.additions).not.toContain("@sha256:");
    expect(containersOf(service.id).find((item) => item.service === "db")?.image).toBe(
      "postgres:17",
    );
    expect(await logOf(done.id)).toContain(
      "db isn't pinned: no digest was recorded for it, so it runs postgres:17 as that tag is today.",
    );
    // Still an older runner: nothing is recorded, and nothing fails.
    expect((await filesOf(done.id))?.images).toEqual({});
  });

  test("a version from before 1.2 kept no Compose files: it fails before anything changes", async () => {
    const { service, a, b } = await pastedAtB();
    await h.test.db
      .updateTable("deployment")
      .set({ compose_files: null })
      .where("id", "=", a.id)
      .execute();
    const deploys = compose.deploys.length;
    runner.commands.length = 0;
    const failed = await rollback(a.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(ROLLBACK_NO_COMPOSE_FILES);
    expect(compose.deploys).toHaveLength(deploys);
    expect(runner.commands.some((command) => command.kind.startsWith("compose."))).toBe(false);
    expect((await deployment(b.id)).status).toBe("active");
    expect(new Set(containersOf(service.id).map((item) => item.deployment))).toEqual(
      new Set([b.id]),
    );
    expect(await pausedOf(service.id)).toBeNull();
  });

  test("a repository version, once the service deploys pasted YAML, fails before anything changes", async () => {
    const service = await repositoryStack();
    runner.headCommit = COMMIT_A;
    compose.repository.set("deploy/compose.yml", FILE_A);
    const a = await deploy(service.id);
    await h.test.db
      .updateTable("service")
      .set({
        settings: sql`settings || ${JSON.stringify({ source: { type: "raw", composeFile: FILE_B } })}::jsonb`,
      })
      .where("id", "=", service.id)
      .execute();
    const b = await deploy(service.id);
    expect(b.status).toBe("active");
    const deploys = compose.deploys.length;
    const failed = await rollback(a.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(rollbackComposeNotGitMessage("aaaaaaa"));
    expect(compose.deploys).toHaveLength(deploys);
    expect((await deployment(b.id)).status).toBe("active");
  });

  test("a repository version with no commit recorded fails before anything is fetched", async () => {
    const service = await repositoryStack();
    runner.headCommit = COMMIT_A;
    compose.repository.set("deploy/compose.yml", FILE_A);
    const a = await deploy(service.id);
    await h.test.db
      .updateTable("deployment")
      .set({ commit_hash: null })
      .where("id", "=", a.id)
      .execute();
    runner.headCommit = COMMIT_B;
    const b = await deploy(service.id);
    expect(b.status).toBe("active");
    runner.commands.length = 0;
    const failed = await rollback(a.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(ROLLBACK_COMPOSE_NO_COMMIT);
    // Fetching the branch's newest would bring back the wrong version.
    expect(runner.commands.some((command) => command.kind === "source.git")).toBe(false);
    expect(runner.commands.some((command) => command.kind.startsWith("compose."))).toBe(false);
    expect((await deployment(b.id)).status).toBe("active");
  });

  test("a rollback that fails after up puts the version that was serving back", async () => {
    const { service, a, b } = await pastedAtB();
    const before = await h.test.db
      .selectFrom("compose_stack")
      .select(["deployment_id", "compose_file", "additions_file"])
      .where("service_id", "=", service.id)
      .executeTakeFirstOrThrow();
    expect(before.deployment_id).toBe(b.id);
    compose.crashing.set("web", "Error: version a can't read the new schema\n");
    const failed = await rollback(a.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("web exited with code 1.");
    const text = await logOf(failed.id);
    expect(text).toContain("Starting the previous version again.");
    expect(text).toContain("The previous version is running again.");
    // B's own files ran again, without pulling or building.
    const run = lastRun();
    expect(run.file).toBe(FILE_B);
    expect(run.additions).toBe(before.additions_file as string);
    expect(run.pull).toBe(false);
    expect(run.build).toBe(false);
    compose.crashing.clear();
    expect(new Set(containersOf(service.id).map((item) => item.deployment))).toEqual(
      new Set([b.id]),
    );
    expect((await deployment(b.id)).status).toBe("active");
    const after = await h.test.db
      .selectFrom("compose_stack")
      .select(["deployment_id", "compose_file"])
      .where("service_id", "=", service.id)
      .executeTakeFirstOrThrow();
    expect(after).toEqual({ deployment_id: b.id, compose_file: FILE_B });
    expect((await row(failed.id)).compose_files).toBeNull();
    // A failed rollback pauses nothing.
    expect(await pausedOf(service.id)).toBeNull();
  });
});

describe("kept versions, the queue and push deploys of a Compose rollback (33.2a)", () => {
  test("pruning keeps the tags a rollback runs, and a rollback to that rollback reuses them", async () => {
    const { service, a, b } = await pastedAtB({ keepVersions: 1 });
    const tagA = tag(service.appName, "web", a.id);
    const tagB = tag(service.appName, "web", b.id);
    const back = await rollback(a.id);
    expect(back.status).toBe("active");
    await saveFile(service.id, FILE_B);
    const c = await deploy(service.id);
    expect(c.status).toBe("active");
    const tagC = tag(service.appName, "web", c.id);
    // Kept: C, and the rollback before it, which runs A's tag. B's tag went.
    expect(runner.images.has(tagA)).toBe(true);
    expect(runner.images.has(tagC)).toBe(true);
    expect(runner.images.has(tagB)).toBe(false);

    // Going back to the rollback runs the tags it ran: A's, still kept, so nothing is built.
    const again = await rollback(back.id);
    expect(again.status).toBe("active");
    expect(lastRun().build).toBe(false);
    expect(lastRun().file).toBe(FILE_A);
    expect((await row(again.id)).image).toBe(tagA);
    expect(await logOf(again.id)).toContain("nothing is rebuilt.");
    expect(runner.images.has(tagA)).toBe(true);
    const kept = (await owner.get(`/services/${service.id}/kept-versions`)).body;
    expect(kept.versions.map((item: { deploymentId: string }) => item.deploymentId)).toEqual([
      again.id,
      c.id,
    ]);
    expect(kept.versions.every((item: { present: boolean }) => item.present)).toBe(true);
  });

  test("a Compose rollback waits behind a building deploy, and pushes meanwhile record nothing", async () => {
    const { service, a } = await pastedAtB({ autodeploy: true });
    const created = await owner.post(`/services/${service.id}/webhook`, {});
    const path = new URL(created.body.url).pathname.replace("/api/v1", "");
    // A deploy is building (its job runs after the rollback is asked for).
    const building = await owner.post(`/services/${service.id}/deployments`, {});
    await h.test.db
      .updateTable("deployment")
      .set({ status: "building" })
      .where("id", "=", building.body.deployment.id)
      .execute();
    const queued = await owner.post(`/deployments/${a.id}/rollback`, {});
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({
      waiting: true,
      replaced: false,
      message: "Rollback queued. It starts when the running deploy ends.",
    });
    const ignored = await h.browser().post(path, {});
    expect(ignored.body).toEqual({ deployed: false, message: PUSH_DEPLOYS_PAUSED });
    // The building deploy ends, then the rollback runs and goes live.
    await runJobs();
    expect((await deployment(building.body.deployment.id)).status).toBe("previous");
    const done = await deployment(queued.body.deployment.id);
    expect(done.status).toBe("active");
    expect(lastRun().file).toBe(FILE_A);
    expect((await pausedOf(service.id))?.deploymentId).toBe(done.id);
  });

  test("a Compose rollback pauses push deploys until Resume, as an app's does", async () => {
    const { service, a } = await pastedAtB({ autodeploy: true });
    const created = await owner.post(`/services/${service.id}/webhook`, {});
    expect(created.status).toBe(200);
    const path = new URL(created.body.url).pathname.replace("/api/v1", "");
    const done = await rollback(a.id);
    expect(done.status).toBe("active");
    expect((await pausedOf(service.id))?.deploymentId).toBe(done.id);
    const before = compose.deploys.length;
    const ignored = await h.browser().post(path, {});
    expect(ignored.body).toEqual({ deployed: false, message: PUSH_DEPLOYS_PAUSED });
    await runJobs();
    expect(compose.deploys).toHaveLength(before);
    const resumed = await owner.post(`/services/${service.id}/push-deploys/resume`, {});
    expect(resumed.body.resumed).toBe(true);
    const deployed = await h.browser().post(path, {});
    expect(deployed.status).toBe(202);
    expect(deployed.body.deployed).toBe(true);
  });
});
