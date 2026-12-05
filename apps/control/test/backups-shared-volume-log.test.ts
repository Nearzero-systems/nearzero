import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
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
 * Spec 32.23a, "No counts of what isn't given", for a volume two apps share (32.15). A run's log
 * is written once, while the volume is shared, and read later by anyone who may then see the run.
 * Once the other app stops using the volume, a member given only the first app sees the run, so
 * its log never says how many containers of the other app were stopped. The hidden app (worker)
 * sits beside the given one (web), on the same volume.
 */

setDefaultTimeout(60_000);

let h: Harness;
let runner: BackupRunner;
let jobs: JobWorker;
let owner: Browser;

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  registerDestinationObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await BackupRunner.connect(h.test.db, h.services.runners, null, "Asia/Kolkata");
  await runner.ensureRow(h.test.db);
  jobs = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
  owner = await setUpNamedOwner(h);
});

afterAll(async () => {
  h.services.runners.stop();
  await h.drop();
});

async function runJobs(): Promise<void> {
  while (await jobs.runOnce()) {}
}

const STOPPED = /\d+ containers? of the other apps/;

describe("a shared volume's run log counts nothing of the other apps (32.23a)", () => {
  test("after the other app stops sharing, a member given only web reads the logs without its count", async () => {
    const destination = (
      await owner.post("/backup-destinations", {
        name: "Offsite",
        provider: "minio",
        endpoint: "http://minio.internal:9000",
        bucket: "acme-backups",
        region: "us-east-1",
        accessKeyId: "AKIA-TEST-ACCESS-1234",
        secretAccessKey: "secret-KEY-do-not-show-0123456789",
      })
    ).body.destination as { id: string };
    const { environments, projectId } = await makeProject(owner, "Shop");
    const environmentId = environments.development as string;
    const app = async (name: string) =>
      (
        await makeService(owner, environmentId, {
          kind: "application",
          name,
          settings: { image: "nginx:alpine", servicePort: 80 },
        })
      ).service as { id: string; appName: string };
    const web = await app("web");
    const worker = await app("worker");
    await owner.put(`/services/${web.id}/mounts`, {
      mounts: [{ type: "volume", name: "uploads", containerPath: "/uploads" }],
    });
    await owner.put(`/services/${worker.id}/mounts`, {
      mounts: [{ type: "volume", name: "uploads", of: web.id, containerPath: "/data" }],
    });
    const volume = `${web.appName}-uploads`;
    runner.addContainer(web.id, [{ name: volume, destination: "/uploads" }]);
    runner.addContainer(worker.id, [{ name: volume, destination: "/data" }]);
    runner.addContainer(worker.id, [{ name: volume, destination: "/data" }]);
    runner.volumeData.set(volume, "photo.jpg");

    const made = await owner.post(`/services/${web.id}/backup-schedules`, {
      folder: "daily",
      cron: "0 3 * * *",
      keep: null,
      destinationId: destination.id,
      volume,
      stopService: true,
    });
    expect(made.status).toBe(201);
    const backup = (await owner.post(`/backup-schedules/${made.body.schedule.id}/run`, {})).body
      .run as { id: string };
    await runJobs();
    const key = [...runner.bucket("acme-backups").keys()][0] as string;
    const restore = await owner.post(`/services/${web.id}/restores`, {
      destinationId: destination.id,
      key,
      confirm: "web",
      volume,
    });
    expect(restore.status).toBe(202);
    await runJobs();
    const runs = [backup.id, restore.body.run.id as string];

    // worker stops using the volume; Sam was given web, never worker.
    await owner.put(`/services/${worker.id}/mounts`, { mounts: [] });
    const sam = await addMember(h, owner, "sam@example.com", {
      capabilities: ["backups.use-destinations"],
      scope: {
        projectIds: [projectId],
        environmentIds: [environmentId],
        serviceIds: [web.id],
        backupDestinationIds: [destination.id],
      },
    });
    const logs: string[] = [];
    for (const id of runs) {
      const read = await sam.get(`/backup-runs/${id}/log`);
      expect(read.status).toBe(200);
      logs.push(read.body.text as string);
    }
    expect(logs[0]).toContain(
      "Stopping 1 container of web, and those of the other apps sharing the volume, while copying.",
    );
    expect(logs[1]).toContain(
      "The other apps sharing the volume are stopped while it is restored, and started again afterwards.",
    );
    for (const text of logs) {
      expect(text).not.toMatch(STOPPED);
      expect(text).not.toContain("worker");
    }
    // The owner, given everything, reads the same words.
    for (const [index, id] of runs.entries()) {
      expect((await owner.get(`/backup-runs/${id}/log`)).body.text).toBe(logs[index]);
    }
  });
});
