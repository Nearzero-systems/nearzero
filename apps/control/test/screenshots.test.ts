import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { finishDeployment } from "../src/deploys/queue.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import {
  CAPTURE_SCREENSHOT_JOB,
  captureScreenshot,
  screenshotTiming,
} from "../src/screenshots/capture.ts";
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
 * Screenshots of deployed sites (spec 43): the capture a live deploy of an app or a preview
 * queues, what the runner's answer becomes, the endpoint and who may read it, the field on the
 * views, and every way a capture can fail changing nothing.
 */

setDefaultTimeout(60_000);

let h: Harness;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;
const timing = { ...screenshotTiming };

/** The first bytes of a PNG of this size: enough for its header to say what it is. */
function png(width = 640, height = 400, fill = 0): Uint8Array {
  const bytes = new Uint8Array(96).fill(fill);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

/** What the fake runner answers `site.screenshot` with; a function may throw. */
let answer: (params: Record<string, unknown>) => Promise<unknown>;
const shot =
  (bytes: Uint8Array, contentType = "image/png") =>
  async () => ({
    contentType,
    data: Buffer.from(bytes).toString("base64"),
    width: 640,
    height: 400,
  });

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  runner.extraHandlers.set("site.screenshot", (params) => answer(params));
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
});

afterAll(async () => {
  Object.assign(screenshotTiming, timing);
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
  runner.commands.length = 0;
  screenshotTiming.delayMs = 0;
  answer = shot(png());
  owner = await setUpNamedOwner(h);
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function app() {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings: { image: "nginx:alpine", servicePort: 8080 },
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return { id, environmentId: environments.development as string };
}

async function deploy(serviceId: string): Promise<string> {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  return reply.body.deployment.id as string;
}

async function captures() {
  return h.test.db
    .selectFrom("job")
    .select(["payload", "state", "run_at", "attempts", "last_error"])
    .where("kind", "=", CAPTURE_SCREENSHOT_JOB)
    .orderBy("id")
    .execute();
}

async function stored(serviceId: string) {
  return h.test.db
    .selectFrom("service_screenshot")
    .selectAll()
    .where("service_id", "=", serviceId)
    .executeTakeFirst();
}

const shotCommands = () => runner.commands.filter((command) => command.kind === "site.screenshot");

describe("screenshots of deployed sites (spec 43)", () => {
  test("a live deploy of an app queues a capture a few seconds later; the image is stored and shown", async () => {
    screenshotTiming.delayMs = 5_000;
    const service = await app();
    const deploymentId = await deploy(service.id);
    await runJobs();
    const deployment = await h.test.db
      .selectFrom("deployment")
      .select(["status", "container_name"])
      .where("id", "=", deploymentId)
      .executeTakeFirstOrThrow();
    expect(deployment.status).toBe("active");

    // Queued for later: nothing was asked of the runner yet, and the deploy didn't wait for it.
    const [queued, ...more] = await captures();
    expect(more).toEqual([]);
    expect(queued?.payload).toEqual({ serviceId: service.id, deploymentId });
    expect(queued?.state).toBe("queued");
    expect(queued && new Date(queued.run_at).getTime()).toBeGreaterThan(Date.now() + 3_000);
    expect(shotCommands()).toEqual([]);
    expect((await owner.get(`/services/${service.id}`)).body.service.screenshot).toBeNull();

    // Due: the runner opens the deployment's container at the service port.
    await h.test.db
      .updateTable("job")
      .set({ run_at: new Date(0) })
      .execute();
    await runJobs();
    expect(shotCommands().map((command) => command.params)).toEqual([
      { serviceId: service.id, container: deployment.container_name, port: 8080 },
    ]);
    const row = await stored(service.id);
    expect(row).toMatchObject({
      deployment_id: deploymentId,
      content_type: "image/png",
      width: 640,
      height: 400,
    });
    expect([...(row?.bytes ?? [])]).toEqual([...png()]);

    // Every view of the service carries it.
    const expected = {
      takenAt: new Date(row?.taken_at ?? 0).toISOString(),
      width: 640,
      height: 400,
    };
    expect((await owner.get(`/services/${service.id}`)).body.service.screenshot).toEqual(expected);
    const listed = await owner.get(`/environments/${service.environmentId}/services`);
    expect(listed.body.services[0].screenshot).toEqual(expected);
    const patched = await owner.patch(`/services/${service.id}`, { description: "The shop" });
    expect(patched.body.service.screenshot).toEqual(expected);

    // The image: private, revalidated without `v`, kept for good with it, never sniffed.
    const image = await owner.get(`/services/${service.id}/screenshot`);
    expect(image.status).toBe(200);
    expect(new Uint8Array(image.body)).toEqual(png());
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toBe("private, no-cache");
    expect(image.headers.get("x-content-type-options")).toBe("nosniff");
    expect(image.headers.get("content-security-policy")).toBe("default-src 'none'");
    const etag = image.headers.get("etag") as string;
    expect(etag).toMatch(/^"[a-z0-9]+-[a-z0-9]+"$/);
    const again = await owner.request("GET", `/services/${service.id}/screenshot`, undefined, {
      "if-none-match": etag,
    });
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
    const versioned = await owner.get(
      `/services/${service.id}/screenshot?v=${encodeURIComponent(expected.takenAt)}`,
    );
    expect(versioned.status).toBe(200);
    expect(versioned.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");

    // The next deploy's screenshot replaces it: one per service.
    answer = shot(png(640, 400, 7));
    const second = await deploy(service.id);
    await runJobs();
    await h.test.db
      .updateTable("job")
      .set({ run_at: new Date(0) })
      .execute();
    await runJobs();
    expect((await stored(service.id))?.deployment_id).toBe(second);
    expect([...((await stored(service.id))?.bytes ?? [])]).toEqual([...png(640, 400, 7)]);
    const count = await h.test.db
      .selectFrom("service_screenshot")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(1);
    const changed = await owner.get(`/services/${service.id}/screenshot`);
    expect(changed.headers.get("etag")).not.toBe(etag);

    // It goes with its service.
    await h.test.db.deleteFrom("service").where("id", "=", service.id).execute();
    expect(await stored(service.id)).toBeUndefined();
  });

  test("a newer deploy drops the capture still waiting; one that runs late keeps nothing", async () => {
    screenshotTiming.delayMs = 60_000;
    const service = await app();
    const first = await deploy(service.id);
    await runJobs();
    const second = await deploy(service.id);
    await runJobs();
    const waiting = await captures();
    expect(waiting.map((job) => job.payload)).toEqual([
      { serviceId: service.id, deploymentId: second },
    ]);
    // A capture of the first deploy that was already running when the second went live.
    expect(
      await captureScreenshot(
        h.services,
        { serviceId: service.id, deploymentId: first },
        silentLogger,
      ),
    ).toBe("not_live");
    expect(shotCommands()).toEqual([]);
    expect(await stored(service.id)).toBeUndefined();
  });

  test("databases get no capture", async () => {
    const { environments } = await makeProject(owner, "Data");
    const created = await makeService(owner, environments.development as string, {
      kind: "postgres",
      name: "db",
      settings: { password: "a-long-password-1" },
    });
    const id = created.service.id as string;
    await deploy(id);
    await runJobs();
    expect(
      (
        await h.test.db
          .selectFrom("deployment")
          .select("status")
          .where("service_id", "=", id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("active");
    expect(await captures()).toEqual([]);
    expect(shotCommands()).toEqual([]);
    expect((await owner.get(`/services/${id}`)).body.service.screenshot).toBeNull();
    expect((await owner.get(`/services/${id}/screenshot`)).status).toBe(404);
  });

  test("a runner that fails, doesn't know the command or answers nonsense changes nothing", async () => {
    const service = await app();
    await deploy(service.id);
    await runJobs();
    const before = await stored(service.id);
    expect(before?.width).toBe(640);

    const failures: (typeof answer)[] = [
      async () => {
        throw Object.assign(
          new Error("This runner (version 1.4.4) doesn't know the command site.screenshot."),
          { code: "unsupported" },
        );
      },
      async () => {
        throw Object.assign(
          new Error("ghcr.io/nearzero-systems/nearzero-shot couldn't be pulled"),
          {
            code: "failed",
          },
        );
      },
      async () => {
        throw Object.assign(new Error("The screenshot took over 30 seconds."), { code: "timeout" });
      },
      async () => ({}),
      shot(new TextEncoder().encode("<html>not an image</html>")),
      // The runner's word for the type is never taken: the bytes say what they are.
      async () => ({ contentType: "image/png", data: "", width: 1, height: 1 }),
    ];
    await sql`truncate job`.execute(h.test.db);
    for (const failure of failures) {
      answer = failure;
      await h.test.db.updateTable("deployment").set({ status: "building" }).execute();
      const deploymentId = (
        await h.test.db
          .selectFrom("deployment")
          .select("id")
          .where("service_id", "=", service.id)
          .executeTakeFirstOrThrow()
      ).id;
      await finishDeployment(h.test.db, deploymentId, {
        status: "active",
        containerName: "web-1a2b3c4d",
        image: "nginx:alpine",
      });
      await runJobs();
      // The deploy stays live and the job ends quietly: no failed job, no retry, no alert.
      const status = await h.test.db
        .selectFrom("deployment")
        .select("status")
        .where("id", "=", deploymentId)
        .executeTakeFirstOrThrow();
      expect(status.status).toBe("active");
      const jobs = await captures();
      expect(jobs.map((job) => [job.state, job.attempts, job.last_error])).toEqual([
        ["succeeded", 1, null],
      ]);
      expect(await stored(service.id)).toEqual(before);
      await sql`truncate job`.execute(h.test.db);
    }
    expect(shotCommands()).toHaveLength(1 + failures.length);
  });

  test("only people who see the service get its image; another workspace's isn't found", async () => {
    const service = await app();
    await deploy(service.id);
    await runJobs();
    expect((await owner.get(`/services/${service.id}/screenshot`)).status).toBe(200);

    const stranger = await addMember(h, owner, "mia@example.com", { scope: { serviceIds: [] } });
    const hidden = await stranger.get(`/services/${service.id}/screenshot`);
    expect(hidden.status).toBe(404);
    expect(hidden.headers.get("content-type")).toContain("json");
    expect((await stranger.get(`/services/${service.id}`)).status).toBe(404);

    const given = await addMember(h, owner, "max@example.com", {
      scope: { serviceIds: [service.id] },
    });
    const seen = await given.get(`/services/${service.id}/screenshot`);
    expect(seen.status).toBe(200);
    expect(new Uint8Array(seen.body)).toEqual(png());

    // Signed out: nothing.
    expect((await h.browser().get(`/services/${service.id}/screenshot`)).status).toBe(401);

    // The owner, working in another workspace of theirs: not found there.
    const created = await owner.post("/workspaces", { name: "Side projects" });
    expect(created.status).toBe(201);
    await owner.post(`/workspaces/${created.body.workspace.id}/switch`, {});
    expect((await owner.get(`/services/${service.id}/screenshot`)).status).toBe(404);
  });

  test("a preview's deploy is captured too, and whoever sees its app sees its screenshot", async () => {
    const service = await app();
    const appRow = await h.test.db
      .selectFrom("service")
      .selectAll()
      .where("id", "=", service.id)
      .executeTakeFirstOrThrow();
    const preview = await h.test.db
      .insertInto("service")
      .values({
        workspace_id: appRow.workspace_id,
        project_id: appRow.project_id,
        environment_id: appRow.environment_id,
        kind: "application",
        name: "web-pr-7",
        app_name_base: "pr-7-web",
        app_name: "pr-7-web-a1b2c3",
        settings: JSON.stringify(appRow.settings),
        preview_of: appRow.id,
        preview_number: 7,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await h.test.db
      .insertInto("pull_request_preview")
      .values({
        workspace_id: appRow.workspace_id,
        app_id: appRow.id,
        number: 7,
        head_branch: "feature-7",
        base_branch: "main",
        head_commit: "b".repeat(40),
        state: "building",
        service_id: preview.id,
      })
      .execute();
    const deployment = await h.test.db
      .insertInto("deployment")
      .values({
        workspace_id: appRow.workspace_id,
        service_id: preview.id,
        project_id: appRow.project_id,
        environment_id: appRow.environment_id,
        service_kind: "application",
        service_name: "web-pr-7",
        app_name: "pr-7-web-a1b2c3",
        preview_of: appRow.id,
        preview_number: 7,
        project_name: "Shop",
        environment_name: "development",
        server_name: "Nearzero host",
        status: "building",
        trigger: "preview",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await finishDeployment(h.test.db, deployment.id, {
      status: "active",
      containerName: "pr-7-web-a1b2c3-0f0f0f0f",
      image: "nginx:alpine",
    });
    expect((await captures()).map((job) => job.payload)).toEqual([
      { serviceId: preview.id, deploymentId: deployment.id },
    ]);
    await runJobs();
    expect(shotCommands().map((command) => command.params)).toEqual([
      { serviceId: preview.id, container: "pr-7-web-a1b2c3-0f0f0f0f", port: 8080 },
    ]);
    const row = await stored(preview.id);
    expect(row?.deployment_id).toBe(deployment.id);

    // The Previews tab shows it on the preview.
    const tab = await owner.get(`/services/${service.id}/previews`);
    expect(tab.body.open).toEqual([
      expect.objectContaining({
        number: 7,
        serviceId: preview.id,
        screenshot: {
          takenAt: new Date(row?.taken_at ?? 0).toISOString(),
          width: 640,
          height: 400,
        },
      }),
    ]);

    // Seen through its app: given the app, a member sees the preview's image; without, not.
    const given = await addMember(h, owner, "max@example.com", {
      scope: { serviceIds: [service.id] },
    });
    expect((await given.get(`/services/${preview.id}/screenshot`)).status).toBe(200);
    const stranger = await addMember(h, owner, "mia@example.com", { scope: { serviceIds: [] } });
    expect((await stranger.get(`/services/${preview.id}/screenshot`)).status).toBe(404);
  });
});
