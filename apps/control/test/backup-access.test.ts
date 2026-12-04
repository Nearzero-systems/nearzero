import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { BACKUP_MESSAGES, DESTINATION_MESSAGES } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { registerDestinationObjects } from "../src/backups/destinations.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { BackupRunner } from "./support/backup-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Spec 32.23a's backup lines, each with a hidden thing beside a given one: a destination given
 * to a member that a hidden service's schedule also uses, and a volume a given app shares with a
 * hidden one. Members are compared with an admin and the owner.
 */

setDefaultTimeout(60_000);

const SECRET = "secret-KEY-do-not-show-0123456789";
const ACCESS = "AKIA-TEST-ACCESS-1234";
const OTHERS_USE_IT =
  "Other backups use this destination too, so you can't change where it points or remove it.";

let h: Harness;
let runner: BackupRunner;
let worker: JobWorker;
let owner: Browser;

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  registerDestinationObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await BackupRunner.connect(h.test.db, h.services.runners, null, "Asia/Kolkata");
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
  await sql`truncate job, backup_run, project, notification_outbox cascade`.execute(h.test.db);
  runner.reset();
  await runner.ensureRow(h.test.db);
  owner = await setUpNamedOwner(h);
});

async function runJobs(): Promise<number> {
  let ran = 0;
  while (await worker.runOnce()) ran++;
  return ran;
}

async function addDestination(browser: Browser, name: string, bucket: string) {
  const reply = await browser.post("/backup-destinations", {
    name,
    provider: "minio",
    endpoint: "http://minio.internal:9000",
    bucket,
    region: "us-east-1",
    accessKeyId: ACCESS,
    secretAccessKey: SECRET,
  });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  return reply.body.destination as { id: string; name: string };
}

async function database(name: string) {
  const { environments, projectId } = await makeProject(owner, `Proj ${name}`);
  const created = await makeService(owner, environments.development as string, {
    kind: "postgres",
    name,
  });
  const service = created.service as { id: string; appName: string; name: string };
  return { ...service, projectId, environmentId: environments.development as string };
}

async function schedule(serviceId: string, body: Record<string, unknown>, browser = owner) {
  const reply = await browser.post(`/services/${serviceId}/backup-schedules`, {
    folder: "daily",
    cron: "0 3 * * *",
    keep: null,
    ...body,
  });
  return reply;
}

/** web keeps the volume `uploads`; worker mounts web's volume; both containers use it. */
async function sharedPair() {
  const { environments, projectId } = await makeProject(owner, "Shop");
  const environmentId = environments.development as string;
  const app = async (name: string) =>
    (
      await makeService(owner, environmentId, {
        kind: "application",
        name,
        settings: { image: "nginx:alpine", servicePort: 80 },
      })
    ).service as { id: string; appName: string; name: string };
  const web = await app("web");
  const workerApp = await app("worker");
  expect(
    (
      await owner.put(`/services/${web.id}/mounts`, {
        mounts: [{ type: "volume", name: "uploads", containerPath: "/uploads" }],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await owner.put(`/services/${workerApp.id}/mounts`, {
        mounts: [
          { type: "volume", name: "uploads", of: web.id, containerPath: "/data" },
          // And one of its own, beside the shared one.
          { type: "volume", name: "cache", containerPath: "/cache" },
        ],
      })
    ).status,
  ).toBe(200);
  const volume = `${web.appName}-uploads`;
  const cache = `${workerApp.appName}-cache`;
  runner.addContainer(web.id, [{ name: volume, destination: "/uploads" }]);
  runner.addContainer(workerApp.id, [
    { name: volume, destination: "/data" },
    { name: cache, destination: "/cache" },
  ]);
  runner.volumeData.set(volume, "photo.jpg");
  runner.volumeData.set(cache, "cache.bin");
  return { projectId, environmentId, web, worker: workerApp, volume, cache };
}

/** A member given these services of the pair's project, and the destination. */
function pairAccess(
  pair: Awaited<ReturnType<typeof sharedPair>>,
  serviceIds: string[],
  destinationId: string,
) {
  return {
    capabilities: ["backups.use-destinations" as const, "services.create" as const],
    scope: {
      projectIds: [pair.projectId],
      environmentIds: [pair.environmentId],
      serviceIds,
      backupDestinationIds: [destinationId],
    },
  };
}

async function runNow(scheduleId: string): Promise<string> {
  const reply = await owner.post(`/backup-schedules/${scheduleId}/run`, {});
  expect(reply.status).toBe(202);
  return reply.body.run.id as string;
}

describe("backup destinations can't be turned against other people's backups (spec 32.23a)", () => {
  /**
   * Offsite: the owner's destination, given to Dee, used by her service's schedule and by a
   * hidden service's. Hers: one only her service's schedule uses.
   */
  async function fixture() {
    const orders = await database("orders");
    const billing = await database("billing");
    const offsite = await addDestination(owner, "Offsite", "acme-backups");
    const hers = await addDestination(owner, "Hers", "dee-backups");
    for (const [service, destination] of [
      [orders, offsite],
      [billing, offsite],
      [orders, hers],
    ] as const) {
      const made = await schedule(service.id, {
        destinationId: destination.id,
        folder: destination.name.toLowerCase(),
      });
      expect(made.status).toBe(201);
    }
    const dee = await addMember(h, owner, "dee@example.com", {
      capabilities: ["backups.use-destinations", "backups.manage-destinations"],
      scope: {
        projectIds: [orders.projectId],
        backupDestinationIds: [offsite.id, hers.id],
      },
    });
    return { orders, billing, offsite, hers, dee };
  }

  test("a member given a destination a hidden service also uses may rename it, and nothing else", async () => {
    expect(DESTINATION_MESSAGES.othersUseIt).toBe(OTHERS_USE_IT);
    const { offsite, dee } = await fixture();
    const renamed = await dee.patch(`/backup-destinations/${offsite.id}`, { name: "Offsite 2" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.destination.name).toBe("Offsite 2");

    for (const change of [
      { endpoint: "https://evil.example.com" },
      { bucket: "dee-steals" },
      { region: "eu-west-1" },
      { provider: "aws" },
      { accessKeyId: "AKIA-DEE-OWN-KEY" },
      { secretAccessKey: "dee-own-secret-0000" },
      { name: "Sneaky", bucket: "dee-steals" },
    ]) {
      const refused = await dee.patch(`/backup-destinations/${offsite.id}`, change);
      expect(refused.status).toBe(403);
      expect(refused.body.error.message).toBe(OTHERS_USE_IT);
      // The refusal names nothing: not the hidden service, its project, or how many.
      expect(JSON.stringify(refused.body)).not.toContain("billing");
      expect(JSON.stringify(refused.body)).not.toMatch(/\d schedule/);
    }
    const removed = await dee.delete(`/backup-destinations/${offsite.id}`);
    expect(removed.status).toBe(403);
    expect(removed.body.error.message).toBe(OTHERS_USE_IT);

    // Nothing changed, and the hidden service's schedule is still there.
    const saved = await h.test.db
      .selectFrom("backup_destination")
      .select(["name", "endpoint", "bucket", "region", "provider", "keys_saved_by"])
      .where("id", "=", offsite.id)
      .executeTakeFirstOrThrow();
    expect(saved).toMatchObject({
      name: "Offsite 2",
      endpoint: "http://minio.internal:9000",
      bucket: "acme-backups",
      region: "us-east-1",
      provider: "minio",
    });
    const schedules = await h.test.db
      .selectFrom("backup_schedule")
      .select("id")
      .where("destination_id", "=", offsite.id)
      .execute();
    expect(schedules).toHaveLength(2);

    // Testing its saved keys against another address is pointing it elsewhere too.
    const probe = await dee.post("/backup-destinations/test", {
      destinationId: offsite.id,
      provider: "minio",
      endpoint: "https://evil.example.com",
      bucket: "acme-backups",
      region: "us-east-1",
    });
    expect(probe.status).toBe(403);
    expect(probe.body.error.message).toBe(OTHERS_USE_IT);
    expect(runner.commandsOf("backup.test")).toHaveLength(0);
  });

  test("a destination only her own services' schedules use is hers to repoint and remove", async () => {
    const { hers, dee } = await fixture();
    const moved = await dee.patch(`/backup-destinations/${hers.id}`, {
      endpoint: "https://s3.dee.example.com",
      bucket: "dee-new",
      accessKeyId: "AKIA-DEE-NEW",
      secretAccessKey: "dee-new-secret-0000",
    });
    expect(moved.status).toBe(200);
    expect(moved.body.destination).toMatchObject({
      endpoint: "https://s3.dee.example.com",
      bucket: "dee-new",
    });
    const removed = await dee.delete(`/backup-destinations/${hers.id}`);
    expect(removed.status).toBe(200);
    expect(removed.body.schedulesRemoved).toBe(1);
  });

  test("an admin and the owner may repoint and remove a destination everyone's schedules use", async () => {
    const { offsite } = await fixture();
    const ada = await addMember(h, owner, "ada@example.com", { role: "admin" });
    const moved = await ada.patch(`/backup-destinations/${offsite.id}`, {
      bucket: "acme-backups-2",
    });
    expect(moved.status).toBe(200);
    const removed = await owner.delete(`/backup-destinations/${offsite.id}`);
    expect(removed.status).toBe(200);
    expect(removed.body.schedulesRemoved).toBe(2);
  });

  test("a volume another app shares counts: given only one of the apps, the destination stays put", async () => {
    const pair = await sharedPair();
    const destination = await addDestination(owner, "Volumes", "vol-backups");
    const made = await schedule(pair.web.id, {
      destinationId: destination.id,
      volume: pair.volume,
    });
    expect(made.status).toBe(201);
    const access = (serviceIds: string[]) => ({
      capabilities: ["backups.use-destinations" as const, "backups.manage-destinations" as const],
      scope: {
        projectIds: [pair.projectId],
        environmentIds: [pair.environmentId],
        serviceIds,
        backupDestinationIds: [destination.id],
      },
    });
    // Sam may back up web, whose schedule it is, but not worker, which shares the volume.
    const sam = await addMember(h, owner, "sam@example.com", access([pair.web.id]));
    const refused = await sam.patch(`/backup-destinations/${destination.id}`, {
      endpoint: "https://evil.example.com",
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(OTHERS_USE_IT);
    expect(JSON.stringify(refused.body)).not.toContain("worker");
    expect((await sam.delete(`/backup-destinations/${destination.id}`)).status).toBe(403);
    // The shared volume's next backup still goes where the owner set it.
    const started = await owner.post(`/backup-schedules/${made.body.schedule.id}/run`, {});
    expect(started.status).toBe(202);
    await runJobs();
    expect([...runner.bucket("vol-backups").keys()]).toHaveLength(1);

    // Given both apps, he may.
    const both = await addMember(
      h,
      owner,
      "both@example.com",
      access([pair.web.id, pair.worker.id]),
    );
    const moved = await both.patch(`/backup-destinations/${destination.id}`, {
      endpoint: "https://s3.example.com",
    });
    expect(moved.status).toBe(200);
  });
});

describe("a shared volume shows only to someone who may see every app using it (spec 32.23a)", () => {
  /**
   * web keeps `uploads`, which worker mounts too; worker also has its own `cache`. The owner
   * backs up the shared volume from both apps, and worker's cache into the same folder.
   */
  async function fixture() {
    const pair = await sharedPair();
    const destination = await addDestination(owner, "Volumes", "vol-backups");
    const made = async (serviceId: string, volume: string, folder: string) => {
      const reply = await schedule(serviceId, { destinationId: destination.id, volume, folder });
      expect(reply.status).toBe(201);
      return reply.body.schedule.id as string;
    };
    const webShared = await made(pair.web.id, pair.volume, "web");
    const workerShared = await made(pair.worker.id, pair.volume, "worker");
    const workerCache = await made(pair.worker.id, pair.cache, "worker");
    const sharedRun = await runNow(workerShared);
    const cacheRun = await runNow(workerCache);
    await runJobs();
    const keys = [...runner.bucket("vol-backups").keys()];
    const sharedKey = keys.find((key) => key.includes(`/worker/${pair.volume}-`)) as string;
    const cacheKey = keys.find((key) => key.includes(`/worker/${pair.cache}-`)) as string;
    expect(sharedKey).toBeDefined();
    expect(cacheKey).toBeDefined();
    return {
      pair,
      destination,
      webShared,
      workerShared,
      workerCache,
      sharedRun,
      cacheRun,
      sharedKey,
      cacheKey,
    };
  }

  /** Nothing of web, nor the shared volume's name, in what a worker-only member reads. */
  function nothingOfWeb(body: unknown, pair: Awaited<ReturnType<typeof sharedPair>>) {
    const text = JSON.stringify(body);
    expect(text).not.toContain(pair.web.id);
    expect(text).not.toContain(pair.web.appName);
    expect(text).not.toContain("uploads");
  }

  test("given only worker: not in the service's API, the Backups tab, its runs, run logs or the restore picker", async () => {
    const f = await fixture();
    const { pair } = f;
    const wendy = await addMember(
      h,
      owner,
      "wendy@example.com",
      pairAccess(pair, [pair.worker.id], f.destination.id),
    );

    // The service's API: worker's own volume shows, the mount of web's doesn't.
    const service = await wendy.get(`/services/${pair.worker.id}`);
    expect(service.status).toBe(200);
    expect(service.body.service.settings.mounts).toEqual([
      expect.objectContaining({ type: "volume", name: "cache", containerPath: "/cache" }),
    ]);
    nothingOfWeb(service.body, pair);

    // The Backups tab: its volumes and schedules.
    const panel = await wendy.get(`/services/${pair.worker.id}/backups`);
    expect(panel.status).toBe(200);
    expect(panel.body.volumes.volumes.map((item: { name: string }) => item.name)).toEqual([
      pair.cache,
    ]);
    expect(panel.body.volumes.excluded).toEqual([]);
    expect(panel.body.schedules.map((item: { id: string }) => item.id)).toEqual([f.workerCache]);
    nothingOfWeb(panel.body, pair);

    // Runs and run logs.
    const runs = await wendy.get(`/services/${pair.worker.id}/backup-runs`);
    expect(runs.body.runs.map((run: { id: string }) => run.id)).toEqual([f.cacheRun]);
    nothingOfWeb(runs.body, pair);
    for (const path of [
      `/backup-runs/${f.sharedRun}`,
      `/backup-runs/${f.sharedRun}/log`,
      `/backup-runs/${f.sharedRun}/events`,
    ]) {
      const hidden = await wendy.get(path);
      expect(hidden.status).toBe(404);
      nothingOfWeb(hidden.body, pair);
    }
    expect((await wendy.get(`/backup-runs/${f.cacheRun}/log`)).status).toBe(200);

    // The restore picker lists the cache's backup, not the shared volume's in the same folder.
    const files = await wendy.get(
      `/services/${pair.worker.id}/backup-files?destinationId=${f.destination.id}&folder=worker`,
    );
    expect(files.status).toBe(200);
    expect(files.body.files.map((file: { key: string }) => file.key)).toEqual([f.cacheKey]);
    nothingOfWeb(files.body, pair);

    // Restoring it, or into it, is answered as for a volume worker doesn't mount.
    const restoreFile = await wendy.post(`/services/${pair.worker.id}/restores`, {
      destinationId: f.destination.id,
      key: f.sharedKey,
      confirm: "worker",
      volume: pair.cache,
    });
    expect(restoreFile.status).toBe(400);
    expect(restoreFile.body.error.message).toBe(BACKUP_MESSAGES.wrongFileKind);
    const restoreInto = await wendy.post(`/services/${pair.worker.id}/restores`, {
      destinationId: f.destination.id,
      key: f.cacheKey,
      confirm: "worker",
      volume: pair.volume,
    });
    expect(restoreInto.status).toBe(403);
    expect(restoreInto.body.error.message).toBe(BACKUP_MESSAGES.notMounted);
    nothingOfWeb([restoreFile.body, restoreInto.body], pair);

    // A schedule of it: the same answer as for a volume that doesn't exist.
    for (const volume of [pair.volume, "made-up-volume"]) {
      const refused = await schedule(
        pair.worker.id,
        { destinationId: f.destination.id, volume, folder: "mine" },
        wendy,
      );
      expect(refused.status).toBe(403);
      expect(refused.body.error.message).toBe(BACKUP_MESSAGES.notMounted);
    }
    // The owner's schedule of it doesn't exist to her.
    expect((await wendy.post(`/backup-schedules/${f.workerShared}/run`, {})).status).toBe(404);
    expect(
      (await wendy.patch(`/backup-schedules/${f.workerShared}`, { enabled: false })).status,
    ).toBe(404);
    expect((await wendy.delete(`/backup-schedules/${f.workerShared}`)).status).toBe(404);

    // Saving worker's mounts keeps the one she doesn't see, and its path stays taken.
    const saved = await wendy.put(`/services/${pair.worker.id}/mounts`, {
      mounts: [
        { ...service.body.service.settings.mounts[0] },
        { type: "volume", name: "logs", containerPath: "/logs" },
      ],
    });
    expect(saved.status).toBe(200);
    nothingOfWeb(saved.body, pair);
    const row = await h.test.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", pair.worker.id)
      .executeTakeFirstOrThrow();
    const mounts = (row.settings as { mounts: Record<string, unknown>[] }).mounts;
    expect(mounts).toContainEqual(
      expect.objectContaining({ sharedFrom: pair.web.id, volume: pair.volume, name: "uploads" }),
    );
    expect(mounts.map((mount) => mount.name).sort()).toEqual(["cache", "logs", "uploads"]);
    const clash = await wendy.put(`/services/${pair.worker.id}/mounts`, {
      mounts: [{ type: "volume", name: "other", containerPath: "/data" }],
    });
    expect(clash.status).toBe(400);
    nothingOfWeb(clash.body, pair);
  });

  test("the owner, an admin and a member given both apps see it everywhere", async () => {
    const f = await fixture();
    const { pair } = f;
    const ada = await addMember(h, owner, "ada@example.com", { role: "admin" });
    const both = await addMember(
      h,
      owner,
      "both@example.com",
      pairAccess(pair, [pair.web.id, pair.worker.id], f.destination.id),
    );
    for (const browser of [owner, ada, both]) {
      const service = await browser.get(`/services/${pair.worker.id}`);
      expect(service.body.service.settings.mounts).toContainEqual(
        expect.objectContaining({ name: "uploads", sharedFrom: pair.web.id, volume: pair.volume }),
      );
      const panel = await browser.get(`/services/${pair.worker.id}/backups`);
      expect(panel.body.volumes.volumes.map((item: { name: string }) => item.name).sort()).toEqual(
        [pair.cache, pair.volume].sort(),
      );
      expect(panel.body.schedules).toHaveLength(2);
      const runs = await browser.get(`/services/${pair.worker.id}/backup-runs`);
      expect(runs.body.runs).toHaveLength(2);
      expect((await browser.get(`/backup-runs/${f.sharedRun}/log`)).status).toBe(200);
      const files = await browser.get(
        `/services/${pair.worker.id}/backup-files?destinationId=${f.destination.id}&folder=worker`,
      );
      expect(files.body.files.map((file: { key: string }) => file.key).sort()).toEqual(
        [f.cacheKey, f.sharedKey].sort(),
      );
    }
  });

  test("given only web: web's own mount stays in its settings, but the volume it shares isn't in its backups", async () => {
    const f = await fixture();
    const { pair } = f;
    const sam = await addMember(
      h,
      owner,
      "sam@example.com",
      pairAccess(pair, [pair.web.id], f.destination.id),
    );
    const service = await sam.get(`/services/${pair.web.id}`);
    expect(service.body.service.settings.mounts).toEqual([
      expect.objectContaining({ name: "uploads", containerPath: "/uploads" }),
    ]);
    expect(JSON.stringify(service.body)).not.toContain(pair.worker.id);
    const panel = await sam.get(`/services/${pair.web.id}/backups`);
    expect(panel.body.volumes.volumes).toEqual([]);
    expect(panel.body.volumes.note).toBe(BACKUP_MESSAGES.noVolumes);
    expect(panel.body.schedules).toEqual([]);
    expect(JSON.stringify(panel.body)).not.toContain(pair.worker.id);
    expect(JSON.stringify(panel.body)).not.toContain("worker");
    expect((await sam.post(`/backup-schedules/${f.webShared}/run`, {})).status).toBe(404);
  });
});
