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
import {
  DOCKER_CLEANUP_OLD_RUNNER,
  formatBytes,
  KEEP_VERSIONS_REFUSED,
  NEARZERO_LABELS,
  NO_KEPT_VERSIONS_DATABASE,
} from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { deploymentImages, tagsToRemove } from "../src/deploys/kept-versions.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { buildMessage } from "../src/notifications/messages.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { runCleanup } from "../src/server-setup/cleanup.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { readAppSettings } from "../src/service-runtime/app-settings.ts";
import { type FakeCompose, installFakeCompose } from "./support/fake-compose.ts";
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
 * Versions kept for rollback (spec 33.2, 33.2a), against the fake runner: the deploy setting and
 * its bounds, pruning after a deploy for apps and Compose (the current image plus the last N
 * versions', never an image a kept deployment shares), the daily cleanup keeping Nearzero's
 * images (and what an older runner does), and `GET /services/:id/kept-versions`.
 */

setDefaultTimeout(60_000);

let h: Harness;
let runner: FakeRunner;
let compose: FakeCompose;
let worker: JobWorker;
let owner: Browser;
let stopBeats: () => void;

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
  await sql`truncate job, deployment, router_route, project, notification_outbox cascade`.execute(
    h.test.db,
  );
  runner.containers.clear();
  runner.images.clear();
  runner.imageSizes.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.commands.length = 0;
  compose.deploys.length = 0;
  compose.repository.clear();
  h.services.hostnameProviders = new HostnameProviders();
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

afterEach(() => {
  runner.extraHandlers.delete("system.prune");
  runner.extraHandlers.delete("image.list");
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

/** An app from an image: each deploy pulls it under its own tag, nearzero/<app>:<deployment>. */
async function app(keepVersions?: number) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings: { image: "nginx:alpine", servicePort: 80 },
  });
  const id = created.service.id as string;
  const saved = await owner.patch(`/services/${id}/deploy-settings`, {
    stabilitySeconds: 0,
    ...(keepVersions ? { keepVersions } : {}),
  });
  expect(saved.status).toBe(200);
  return { id, appName: created.service.appName as string };
}

/** A Compose stack from a repository with one built service and one pulled. */
async function stack(keepVersions: number) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "compose",
    name: "shop",
    settings: { format: "compose", composeFile: "services:\n  web:\n    image: nginx\n" },
  });
  const id = created.service.id as string;
  await h.test.db
    .updateTable("service")
    .set({
      settings: JSON.stringify({
        format: "compose",
        source: {
          type: "git",
          url: "https://git.example.test/acme/shop.git",
          branch: "main",
          composePath: "./deploy/compose.yml",
        },
      }),
    })
    .where("id", "=", id)
    .execute();
  compose.repository.set(
    "deploy/compose.yml",
    "services:\n  worker:\n    image: busybox\n  frontend:\n    build: ../web\n",
  );
  const saved = await owner.patch(`/services/${id}/deploy-settings`, {
    stabilitySeconds: 0,
    keepVersions,
  });
  expect(saved.status).toBe(200);
  return { id, appName: created.service.appName as string };
}

async function deploy(serviceId: string) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  await runJobs();
  const row = await h.test.db
    .selectFrom("deployment")
    .select(["id", "status", "image", "error"])
    .where("id", "=", reply.body.deployment.id)
    .executeTakeFirstOrThrow();
  expect(row.error).toBeNull();
  expect(row.status).toBe("active");
  return row as { id: string; status: string; image: string };
}

async function reload(serviceId: string) {
  const reply = await owner.post(`/services/${serviceId}/reload`, {});
  expect(reply.status).toBe(200);
  await runJobs();
  return h.test.db
    .selectFrom("deployment")
    .select(["id", "status", "image"])
    .where("id", "=", reply.body.deploymentId)
    .executeTakeFirstOrThrow();
}

function tagsOf(appName: string): string[] {
  return [...runner.images.keys()].filter((tag) => tag.startsWith(`nearzero/${appName}`)).sort();
}

describe("Versions kept for rollback, the setting (33.2a)", () => {
  test("is 5 until saved, is saved like autodeploy, and is refused outside 1 to 20", async () => {
    const service = await app();
    const fresh = await owner.get(`/services/${service.id}`);
    expect(fresh.body.service.settings.deploy.keepVersions).toBe(5);

    for (const wrong of [0, 21, 2.5, "7", null]) {
      const refused = await owner.patch(`/services/${service.id}/deploy-settings`, {
        keepVersions: wrong,
      });
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toBe(KEEP_VERSIONS_REFUSED);
    }
    const saved = await owner.patch(`/services/${service.id}/deploy-settings`, {
      keepVersions: 12,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.service.settings.deploy).toEqual({
      autodeploy: true,
      cleanCache: false,
      stabilitySeconds: 0,
      keepVersions: 12,
    });
    // Saving another setting keeps it.
    const other = await owner.patch(`/services/${service.id}/deploy-settings`, {
      cleanCache: true,
    });
    expect(other.body.service.settings.deploy.keepVersions).toBe(12);
    for (const edge of [1, 20]) {
      const ok = await owner.patch(`/services/${service.id}/deploy-settings`, {
        keepVersions: edge,
      });
      expect(ok.body.service.settings.deploy.keepVersions).toBe(edge);
    }
  });

  test("Compose services have it too; databases don't", async () => {
    const stackService = await stack(3);
    const row = await h.test.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", stackService.id)
      .executeTakeFirstOrThrow();
    expect((row.settings.deploy as { keepVersions: number }).keepVersions).toBe(3);
    const { environments } = await makeProject(owner, "Data");
    const db = await makeService(owner, environments.development as string, {
      kind: "postgres",
      name: "db",
      settings: { password: "pg-pass-3323" },
    });
    const refused = await owner.patch(`/services/${db.service.id}/deploy-settings`, {
      keepVersions: 3,
    });
    expect(refused.status).toBe(409);
  });

  test("a hand-edited value is read within 1 to 20, and anything else as the default", () => {
    const keep = (value: unknown) =>
      readAppSettings({ deploy: { keepVersions: value } }).deploy.keepVersions;
    expect(keep(99)).toBe(20);
    expect(keep(0)).toBe(1);
    expect(keep(-3)).toBe(1);
    expect(keep(3.4)).toBe(3);
    expect(keep("8")).toBe(5);
    expect(keep(Number.NaN)).toBe(5);
    expect(readAppSettings({}).deploy.keepVersions).toBe(5);
  });
});

describe("pruning after a deploy keeps the current image and the last N versions' (33.2a)", () => {
  test("an app keeps its current image plus the last keepVersions deployments' images", async () => {
    const service = await app(2);
    const made: string[] = [];
    for (let index = 0; index < 5; index++) made.push((await deploy(service.id)).image);
    // The newest deploy plus the two before it; the two oldest are gone.
    expect(tagsOf(service.appName)).toEqual([made[2], made[3], made[4]].sort() as string[]);
    expect(
      runner.commands
        .filter((command) => command.kind === "image.remove")
        .map((command) => command.params.image),
    ).toEqual([made[0], made[1]]);
  });

  test("the default keeps five earlier versions beside the current one", async () => {
    const service = await app();
    const made: string[] = [];
    for (let index = 0; index < 7; index++) made.push((await deploy(service.id)).image);
    expect(tagsOf(service.appName)).toEqual(made.slice(1).sort());
  });

  test("an image a kept deployment shares stays, though the deployment that made it is older", async () => {
    const service = await app(1);
    const first = await deploy(service.id);
    const second = await deploy(service.id);
    // A Reload runs the second's tag again: two deployments, one image.
    const again = await reload(service.id);
    expect(again.status).toBe("active");
    expect(again.image).toBe(second.image);
    const third = await deploy(service.id);
    // Kept: the third (current) and the reload (the last one before it), whose image the second
    // made. The first's image goes.
    expect(tagsOf(service.appName)).toEqual([second.image, third.image].sort());
    expect(runner.images.has(first.image)).toBe(false);
  });

  test("a failed deploy doesn't count as a kept version", async () => {
    const service = await app(1);
    const first = await deploy(service.id);
    const second = await deploy(service.id);
    await h.test.db
      .updateTable("deployment")
      .set({ status: "failed" })
      .where("id", "=", second.id)
      .execute();
    const third = await deploy(service.id);
    // The last version that became active before the third is the first.
    expect(tagsOf(service.appName)).toEqual([first.image, third.image].sort());
  });

  test("a Compose stack keeps its current built images plus the last keepVersions deployments'", async () => {
    const service = await stack(1);
    const made: string[] = [];
    for (let index = 0; index < 3; index++) {
      const done = await deploy(service.id);
      expect(done.image).toBe(`nearzero/${service.appName}-frontend:${done.id.slice(0, 8)}`);
      made.push(done.image);
    }
    expect(tagsOf(service.appName)).toEqual([made[1], made[2]].sort() as string[]);
  });

  test("a Compose deployment that runs an older deployment's built tags keeps them", async () => {
    const service = await stack(1);
    const first = await deploy(service.id);
    const second = await deploy(service.id);
    // As a rollback does (33.2a): the second deployment now runs the first's built image.
    await h.test.db
      .updateTable("deployment")
      .set({ image: first.image })
      .where("id", "=", second.id)
      .execute();
    const third = await deploy(service.id);
    // Kept: the third, and the second with the first's tag it runs (and the tag made for it).
    expect(tagsOf(service.appName)).toEqual([first.image, second.image, third.image].sort());
    const fourth = await deploy(service.id);
    // The second is past the one kept version now, and the tags only it used go.
    expect(tagsOf(service.appName)).toEqual([third.image, fourth.image].sort());
  });

  test("the rule: an image any kept deployment uses keeps all its tags", () => {
    const images = [
      { id: "a", tags: ["nearzero/web:aaaaaaaa"] },
      { id: "b", tags: ["nearzero/web:bbbbbbbb", "nearzero/web:cccccccc"] },
      { id: "d", tags: ["nearzero/web:dddddddd"] },
      { id: "e", tags: ["nearzero/web-api:eeeeeeee"] },
    ];
    expect(
      tagsToRemove(images, [
        { deploymentId: "cccccccc-1111", image: "nearzero/web:cccccccc" },
        // A reload of a's image.
        { deploymentId: "ffffffff-2222", image: "nearzero/web:aaaaaaaa" },
        // Compose: its built tags by the id they carry, though its `image` was cut short.
        { deploymentId: "eeeeeeee-3333", image: "nearzero/web-api:ee" },
      ]),
    ).toEqual(["nearzero/web:dddddddd"]);
    expect(deploymentImages("nearzero/a-web:1, nearzero/a-api:1")).toEqual([
      "nearzero/a-web:1",
      "nearzero/a-api:1",
    ]);
    expect(deploymentImages(null)).toEqual([]);
  });
});

describe("the daily cleanup keeps Nearzero's images (33.2a)", () => {
  test("it sends keepLabel, so kept versions stay while other unused images go", async () => {
    const service = await app(1);
    const first = await deploy(service.id);
    runner.images.set("redis:7", {});
    const result = await runCleanup(h.services, silentLogger, "host", "2026-12-11");
    const sent = runner.commands.find((command) => command.kind === "system.prune");
    expect(sent?.params).toEqual({
      images: "unused",
      buildCache: true,
      keepLabel: NEARZERO_LABELS.service,
    });
    expect(result.keptVersions).toBe(true);
    expect(runner.images.has(first.image)).toBe(true);
    expect(runner.images.has("redis:7")).toBe(false);
    const event = await h.test.db
      .selectFrom("notification_outbox")
      .select("payload")
      .executeTakeFirstOrThrow();
    expect((event.payload as Record<string, unknown>).note).toBeUndefined();
  });

  test("an older runner that drops keepLabel gets the plain prune, and the notification says to update it", async () => {
    // A runner from before 33.2a: the field is dropped, every unused image goes.
    runner.extraHandlers.set("system.prune", async () => ({ reclaimedBytes: 2048 }));
    const result = await runCleanup(h.services, silentLogger, "host", "2026-12-11");
    expect(result).toEqual({ freedBytes: 2048, keptVersions: false });
    const event = await h.test.db
      .selectFrom("notification_outbox")
      .select("payload")
      .executeTakeFirstOrThrow();
    expect((event.payload as Record<string, unknown>).note).toBe(DOCKER_CLEANUP_OLD_RUNNER);
    const message = buildMessage(
      "server.docker-cleanup",
      event.payload as Record<string, unknown>,
      { consoleUrl: null, workspaceSlug: null },
    );
    expect(message.summary).toBe(
      `The daily cleanup on Nearzero host freed ${formatBytes(2048)}. ${DOCKER_CLEANUP_OLD_RUNNER}`,
    );
  });

  test("a runner that refuses keepLabel gets the plain prune again", async () => {
    const seen: Record<string, unknown>[] = [];
    runner.extraHandlers.set("system.prune", async (params) => {
      seen.push(params);
      if (params.keepLabel !== undefined) {
        throw Object.assign(new Error("Unrecognized key: keepLabel"), { code: "invalid" });
      }
      return { reclaimedBytes: 10 };
    });
    const result = await runCleanup(h.services, silentLogger, "host", "2026-12-11");
    expect(seen).toEqual([
      { images: "unused", buildCache: true, keepLabel: NEARZERO_LABELS.service },
      { images: "unused", buildCache: true },
    ]);
    expect(result).toEqual({ freedBytes: 10, keptVersions: false });
    const event = await h.test.db
      .selectFrom("notification_outbox")
      .select("payload")
      .executeTakeFirstOrThrow();
    expect((event.payload as Record<string, unknown>).note).toBe(DOCKER_CLEANUP_OLD_RUNNER);
  });

  test("any other failure fails the cleanup, without a second prune", async () => {
    let calls = 0;
    runner.extraHandlers.set("system.prune", async () => {
      calls++;
      throw Object.assign(new Error("Cannot connect to the Docker daemon"), {
        code: "docker_unavailable",
      });
    });
    await expect(runCleanup(h.services, silentLogger, "host", "2026-12-11")).rejects.toThrow(
      "Cannot connect to the Docker daemon",
    );
    expect(calls).toBe(1);
  });
});

describe("GET /services/:id/kept-versions (33.2a)", () => {
  test("lists the current version and the last keep before it, newest first, with sizes", async () => {
    const service = await app(2);
    const made: { id: string; image: string }[] = [];
    for (let index = 0; index < 4; index++) made.push(await deploy(service.id));
    runner.imageSizes.set(made[3]?.image as string, 300);
    runner.imageSizes.set(made[2]?.image as string, 200);
    // The oldest kept version's image was removed by hand.
    runner.images.delete(made[1]?.image as string);
    const reply = await owner.get(`/services/${service.id}/kept-versions`);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      keep: 2,
      versions: [3, 2, 1].map((index) => {
        const row = made[index] as { id: string; image: string };
        return {
          deploymentId: row.id,
          commit: null,
          title: expect.any(String),
          image: row.image,
          present: index !== 1,
          bytes: index === 3 ? 300 : index === 2 ? 200 : null,
        };
      }),
      totalBytes: 500,
    });
  });

  test("an image several versions share counts once", async () => {
    const service = await app(3);
    const first = await deploy(service.id);
    runner.imageSizes.set(first.image, 1000);
    const again = await reload(service.id);
    const reply = await owner.get(`/services/${service.id}/kept-versions`);
    expect(
      reply.body.versions.map((version: { deploymentId: string }) => version.deploymentId),
    ).toEqual([again.id, first.id]);
    expect(reply.body.versions.map((version: { bytes: number }) => version.bytes)).toEqual([
      1000, 1000,
    ]);
    expect(reply.body.totalBytes).toBe(1000);
  });

  test("a Compose stack's versions are its built images, found by the service label", async () => {
    const service = await stack(4);
    const first = await deploy(service.id);
    const second = await deploy(service.id);
    runner.imageSizes.set(second.image, 70);
    runner.imageSizes.set(first.image, 30);
    const reply = await owner.get(`/services/${service.id}/kept-versions`);
    expect(reply.body.keep).toBe(4);
    expect(
      reply.body.versions.map((version: Record<string, unknown>) => [
        version.deploymentId,
        version.image,
        version.present,
        version.bytes,
      ]),
    ).toEqual([
      [second.id, second.image, true, 70],
      [first.id, first.image, true, 30],
    ]);
    expect(reply.body.totalBytes).toBe(100);
    const listed = runner.commands.filter((command) => command.kind === "image.list").at(-1);
    expect(listed?.params.labels).toEqual([`${NEARZERO_LABELS.service}=${service.id}`]);
  });

  test("nothing deployed yet: no versions and nothing used, without asking the server", async () => {
    const service = await app();
    runner.commands.length = 0;
    const reply = await owner.get(`/services/${service.id}/kept-versions`);
    expect(reply.body).toEqual({ keep: 5, versions: [], totalBytes: 0 });
    expect(runner.commands.some((command) => command.kind === "image.list")).toBe(false);
  });

  test("a server that can't be reached answers unavailable, with why", async () => {
    const service = await app();
    await deploy(service.id);
    runner.disconnect();
    try {
      const reply = await owner.get(`/services/${service.id}/kept-versions`);
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        keep: 5,
        versions: [],
        totalBytes: null,
        unavailable: expect.stringContaining("isn't connected"),
      });
    } finally {
      await runner.reconnect();
    }
    runner.extraHandlers.set("image.list", async () => {
      throw Object.assign(new Error("Cannot connect to the Docker daemon"), {
        code: "docker_unavailable",
      });
    });
    const failed = await owner.get(`/services/${service.id}/kept-versions`);
    expect(failed.body.unavailable).toBe("Cannot connect to the Docker daemon");
    expect(failed.body.totalBytes).toBeNull();
  });

  test("a database answers 409, and someone who can't see the service is refused", async () => {
    const { environments } = await makeProject(owner, "Data");
    const db = await makeService(owner, environments.development as string, {
      kind: "postgres",
      name: "db",
      settings: { password: "pg-pass-3322" },
    });
    const refused = await owner.get(`/services/${db.service.id}/kept-versions`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(NO_KEPT_VERSIONS_DATABASE);

    const service = await app();
    const stranger = await addMember(h, owner, "stranger@example.test");
    const hidden = await stranger.get(`/services/${service.id}/kept-versions`);
    expect([403, 404]).toContain(hidden.status);
  });
});
