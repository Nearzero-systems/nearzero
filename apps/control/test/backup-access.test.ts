import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { DESTINATION_MESSAGES } from "@nearzero/shared";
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
        mounts: [{ type: "volume", name: "uploads", of: web.id, containerPath: "/data" }],
      })
    ).status,
  ).toBe(200);
  const volume = `${web.appName}-uploads`;
  runner.addContainer(web.id, [{ name: volume, destination: "/uploads" }]);
  runner.addContainer(workerApp.id, [{ name: volume, destination: "/data" }]);
  runner.volumeData.set(volume, "photo.jpg");
  return { projectId, environmentId, web, worker: workerApp, volume };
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
