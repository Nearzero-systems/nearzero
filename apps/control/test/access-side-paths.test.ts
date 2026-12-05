import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "kysely";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { dispatchNotifications } from "../src/notifications/dispatcher.ts";
import { setNotificationTransport } from "../src/notifications/transport.ts";
import { defaultObjects } from "../src/services.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Spec 32.11, 32.13 and 32.23a on the side paths: nothing Mia wasn't given reaches her in names,
 * counts, errors, logs, notifications or the Agent, on the paths beside the main pages. Every
 * hidden thing sits beside a given one: zuluweb, zulushare and zulustage share the environments
 * and the server (Nolimit) of what Mia was given; Zulusrv is a server she wasn't given, which
 * alphafar, a service she was given, runs on. Olivia is the owner and Ada an admin.
 */

setDefaultTimeout(120_000);

/** Everything Mia wasn't given, in any letter case. */
const HIDDEN = /zulu|198\.51\.100\.42/i;

const noDns: DnsLookup = {
  async resolve4(name) {
    throw new LookupError("not_found", `${name} doesn't exist`);
  },
  async resolve6() {
    throw new LookupError("no_data", "none");
  },
  async resolveCname() {
    throw new LookupError("no_data", "none");
  },
  async resolveNs() {
    throw new LookupError("no_data", "none");
  },
  async soaSerialAt() {
    throw new LookupError("failed", "no answer");
  },
};

let h: Harness;
let jobs: JobWorker;
let runner: FakeRunner;
let owner: Browser;
let mia: Browser;
let ada: Browser;
let keyId = "";
let nolimit = "";
let zulusrv = "";
let dev = "";
let staging = "";
/** What the channels posted, by the host name of the address each was given. */
// biome-ignore lint/suspicious/noExplicitAny: tests read whatever JSON was posted.
const sent: { host: string; body: Record<string, any> }[] = [];
/** Services by name. */
const ids: Record<string, string> = {};
const appNames: Record<string, string> = {};

async function runJobs(): Promise<number> {
  let ran = 0;
  while (await jobs.runOnce()) ran++;
  return ran;
}

async function service(
  environmentId: string,
  name: string,
  kind: "application" | "redis",
  serverId: string,
): Promise<void> {
  const created = await makeService(owner, environmentId, {
    kind,
    name,
    serverId,
    ...(kind === "application" ? { settings: { image: "nginx:alpine", servicePort: 80 } } : {}),
  });
  ids[name] = created.service.id;
  appNames[name] = created.service.appName;
  if (kind === "application") {
    await owner.patch(`/services/${ids[name]}/deploy-settings`, { stabilitySeconds: 0 });
  }
}

beforeAll(async () => {
  h = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects: defaultObjects(),
      domains: {
        platformDomain: "apps.example.com",
        managementHostname: "nearzero.example.com",
        dns: noDns,
        sleep: async () => {},
      },
    },
  });
  jobs = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
  // Every channel's address is public-looking and answers 200; the post is recorded by its name.
  setNotificationTransport(h.services, {
    http: async (input, init) => {
      const url = new URL(String(input));
      const host = new Headers(init?.headers).get("host") ?? url.host;
      sent.push({ host, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response("ok", { status: 200 });
    },
    resolve: async () => ["34.120.0.10"],
    retryDelaysMs: [0, 0, 0],
  });
  owner = await setUpNamedOwner(h);
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "k" });
  keyId = (
    await owner.post("/ssh-keys", {
      name: "Alphakey",
      publicKey: generated.body.publicKey,
      privateKey: generated.body.privateKey,
    })
  ).body.key.id;
  const server = async (name: string, address: string) =>
    (await owner.post("/servers", { name, sshKeyId: keyId, address, sshUser: "root" })).body.server
      .id as string;
  nolimit = await server("Nolimit", "198.51.100.41");
  zulusrv = await server("Zulusrv", "198.51.100.42");
  // Nolimit's runner is connected; Zulusrv's isn't.
  runner = await FakeRunner.connect(h.test.db, h.services.runners, nolimit);
  // One environment only, so no service gets a copy in another.
  const project = await makeProject(owner, "alphaproj");
  dev = project.environments.development as string;
  const other = await makeProject(owner, "stageproj", ["staging"]);
  staging = other.environments.staging as string;
  // In development, on Nolimit: given and hidden side by side.
  await service(dev, "alphaweb", "application", nolimit);
  await service(dev, "zuluweb", "application", nolimit);
  await service(dev, "alphashare", "application", nolimit);
  await service(dev, "zulushare", "application", nolimit);
  // Given, on the server Mia wasn't given.
  await service(dev, "alphafar", "redis", zulusrv);
  // In staging: one given, one hidden (their copies in stageproj's development are nobody's).
  await service(staging, "alphastage", "redis", nolimit);
  await service(staging, "zulustage", "redis", nolimit);
  mia = await addMember(h, owner, "mia@example.com", {
    capabilities: [
      "services.create",
      "services.delete",
      "environments.delete",
      "dns.manage",
      "git.connect-own",
      "notifications.manage",
      "router-files.read",
    ],
    scope: {
      serviceIds: [ids.alphaweb, ids.alphashare, ids.alphafar, ids.alphastage] as string[],
      serverIds: [nolimit],
      sshKeyIds: [keyId],
    },
  });
  ada = await addMember(h, owner, "ada@example.com", { role: "admin" });
}, 300_000);

afterAll(async () => {
  h?.services.runners.stop();
  await h?.drop();
}, 60_000);

type Named = { name: string };

/** Gives Mia more, keeping what she has. */
async function widen(more: {
  serviceIds?: string[];
  serverIds?: string[];
  [key: string]: unknown;
}) {
  const personId = await personIdOf(h, "mia@example.com");
  const current = (await owner.get(`/workspace/members/${personId}/access`)).body.direct;
  const scope = { ...current.scope };
  for (const [key, value] of Object.entries(more)) {
    scope[key] = Array.isArray(value) ? [...(scope[key] ?? []), ...value] : value;
  }
  const given = await owner.put(`/workspace/members/${personId}/access`, {
    policyIds: [],
    capabilities: current.capabilities,
    scope,
  });
  if (given.status !== 200) throw new Error(JSON.stringify(given.body));
}

describe("1. a server's removal lists and counts only what the viewer was given", () => {
  test("Mia follows the owner's removal of Nolimit: her services only, counted alone; the owner and Ada see all", async () => {
    // A server of its own, so the others stay: alphaspare is Mia's, zuluspare isn't.
    const spare = (
      await owner.post("/servers", {
        name: "Spare",
        sshKeyId: keyId,
        address: "198.51.100.43",
        sshUser: "root",
      })
    ).body.server.id as string;
    await service(dev, "alphaspare", "redis", spare);
    await service(dev, "zuluspare", "redis", spare);
    await widen({ serviceIds: [ids.alphaspare as string], serverIds: [spare] });

    const started = await owner.delete(`/servers/${spare}?deleteServices=true`);
    expect(started.status).toBe(202);
    const followed = await mia.get(`/servers/${spare}/removal`);
    expect(followed.status).toBe(200);
    const removal = followed.body.removal;
    expect(removal.items.map((item: Named) => item.name)).toEqual(["alphaspare"]);
    expect(removal.counts).toEqual({ waiting: 1, removing: 0, removed: 0, notRemoved: 0 });
    expect(JSON.stringify(followed.body)).not.toMatch(HIDDEN);
    for (const reader of [owner, ada]) {
      const all = (await reader.get(`/servers/${spare}/removal`)).body.removal;
      expect(all.items.map((item: Named) => item.name).sort()).toEqual(["alphaspare", "zuluspare"]);
      expect(all.counts.waiting).toBe(2);
    }
    // As it goes on: zuluspare not removed, alphaspare removed; still only hers, counted alone.
    await h.test.db
      .updateTable("delete_run_item")
      .set((eb) => ({
        state: eb
          .case()
          .when("service_name", "=", "zuluspare")
          .then("not_removed" as const)
          .else("removed" as const)
          .end(),
        reason: eb
          .case()
          .when("service_name", "=", "zuluspare")
          .then("zuluspare is still running")
          .else(null)
          .end(),
      }))
      .where("service_id", "in", [ids.alphaspare, ids.zuluspare] as string[])
      .execute();
    const later = await mia.get(`/servers/${spare}/removal`);
    expect(later.body.removal.items.map((item: Named) => item.name)).toEqual(["alphaspare"]);
    expect(later.body.removal.counts).toEqual({
      waiting: 0,
      removing: 0,
      removed: 1,
      notRemoved: 0,
    });
    expect(JSON.stringify(later.body)).not.toMatch(HIDDEN);
    // Nothing of it runs here: the removal would sign in to the server.
    await h.test.db.deleteFrom("job").where("kind", "=", "servers.remove").execute();
  });
});

describe("2. a port another service publishes names it only to who sees it", () => {
  const conflict = (name: string) =>
    `Port 8080/TCP is already published by "${name}" on this server. Pick another port.`;

  test("saving the port: Mia reads another service; the owner and Ada read zuluweb", async () => {
    const taken = await owner.put(`/services/${ids.zuluweb}/ports`, {
      ports: [{ publishedPort: 8080, containerPort: 80 }],
    });
    expect(taken.status).toBe(200);
    const refused = await mia.put(`/services/${ids.alphaweb}/ports`, {
      ports: [{ publishedPort: 8080, containerPort: 80 }],
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(conflict("another service"));
    expect(refused.body.error.fields.ports).toBe(conflict("another service"));
    expect(JSON.stringify(refused.body)).not.toMatch(HIDDEN);
    for (const reader of [owner, ada]) {
      const told = await reader.put(`/services/${ids.alphaweb}/ports`, {
        ports: [{ publishedPort: 8080, containerPort: 80 }],
      });
      expect(told.status).toBe(409);
      expect(told.body.error.message).toBe(conflict("zuluweb"));
    }
  });

  test("deploying with it: the deployment's error, its log and Mia's channel name nothing hidden", async () => {
    const channel = await mia.post("/notification-channels", {
      name: "Miachan",
      type: "webhook",
      fields: { url: "https://mia.example.com/hook" },
      events: ["deploy.failed"],
    });
    expect(channel.status).toBe(201);
    // Saved before zuluweb took the port: the deploy finds the conflict itself.
    await h.test.db
      .updateTable("service")
      .set({
        settings: sql`settings || ${JSON.stringify({
          ports: [{ publishedPort: 8080, containerPort: 80, protocol: "tcp", mode: "routed" }],
        })}::jsonb`,
      })
      .where("id", "=", ids.alphaweb as string)
      .execute();
    const started = await mia.post(`/services/${ids.alphaweb}/deployments`, {});
    expect(started.status).toBe(202);
    const deploymentId = started.body.deployment.id as string;
    await runJobs();
    const seen = (await mia.get(`/deployments/${deploymentId}`)).body.deployment;
    expect(seen.status).toBe("failed");
    expect(seen.error).toBe(conflict("another service"));
    const listed = (await mia.get(`/services/${ids.alphaweb}/deployments`)).body.deployments;
    expect(listed[0].error).toBe(conflict("another service"));
    const log = (await mia.get(`/deployments/${deploymentId}/log?lines=all`)).body;
    expect(log.text).toContain(conflict("another service"));
    for (const body of [seen, listed, log]) expect(JSON.stringify(body)).not.toMatch(HIDDEN);
    for (const reader of [owner, ada]) {
      expect((await reader.get(`/deployments/${deploymentId}`)).body.deployment.error).toBe(
        conflict("zuluweb"),
      );
      expect((await reader.get(`/deployments/${deploymentId}/log?lines=all`)).body.text).toContain(
        conflict("zuluweb"),
      );
    }
    await dispatchNotifications(h.services, silentLogger);
    const mine = sent.filter((item) => item.host === "mia.example.com").map((item) => item.body);
    expect(mine.map((body) => body.headline)).toEqual(["Deploy failed: alphaweb"]);
    expect(mine[0]?.summary).toBe(conflict("another service"));
    expect(JSON.stringify(mine)).not.toMatch(HIDDEN);
    await h.test.db
      .updateTable("service")
      .set({ settings: sql`settings - 'ports'` })
      .where("id", "in", [ids.alphaweb, ids.zuluweb] as string[])
      .execute();
  });
});

describe("3. a volume shared with an app Mia wasn't given names neither the app nor the volume", () => {
  const LOG_LINE = "A removed volume is also used by another service, so its data was kept.";
  const NOTE = "One of its volumes is also used by another service, so its data was kept.";

  test("removing the mount with its data: the deploy log keeps it and names nothing", async () => {
    // alphashare keeps "uploads"; zulushare mounts it as alphashare's (31b G2-08).
    expect(
      (
        await owner.put(`/services/${ids.alphashare}/mounts`, {
          mounts: [{ type: "volume", name: "uploads", containerPath: "/uploads" }],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await owner.put(`/services/${ids.zulushare}/mounts`, {
          mounts: [{ type: "volume", name: "uploads", of: ids.alphashare, containerPath: "/data" }],
        })
      ).status,
    ).toBe(200);
    const first = await owner.post(`/services/${ids.alphashare}/deployments`, {});
    expect(first.status).toBe(202);
    await runJobs();
    expect(
      (await owner.get(`/deployments/${first.body.deployment.id}`)).body.deployment.status,
    ).toBe("active");
    const volume = `${appNames.alphashare}-uploads`;
    expect(runner.volumes.has(volume)).toBe(true);

    const removed = await mia.put(`/services/${ids.alphashare}/mounts`, {
      mounts: [],
      deleteVolumeData: ["uploads"],
    });
    expect(removed.status).toBe(200);
    const again = await mia.post(`/services/${ids.alphashare}/deployments`, {});
    expect(again.status).toBe(202);
    await runJobs();
    const log = (await mia.get(`/deployments/${again.body.deployment.id}/log?lines=all`)).body
      .text as string;
    expect(log).toContain(LOG_LINE);
    expect(log).not.toMatch(HIDDEN);
    expect(log).not.toContain(volume);
    // The data is still there for zulushare, and the owner reads the same words.
    expect(runner.volumes.has(volume)).toBe(true);
    const told = (await owner.get(`/deployments/${again.body.deployment.id}/log?lines=all`)).body
      .text as string;
    expect(told).toContain(LOG_LINE);
  });

  test("deleting alphashare: its result keeps the volume and names nothing", async () => {
    const started = await mia.post(`/services/${ids.alphashare}/delete`, {
      confirm: "alphashare",
    });
    expect(started.status).toBe(202);
    await runJobs();
    const run = await mia.get(`/delete-runs/${started.body.run.id}`);
    expect(run.status).toBe(200);
    expect(run.body.run.items).toMatchObject([
      { name: "alphashare", state: "removed", reason: NOTE },
    ]);
    expect(JSON.stringify(run.body)).not.toMatch(HIDDEN);
    expect(JSON.stringify(run.body)).not.toContain(`${appNames.alphashare}-uploads`);
    expect(runner.volumes.has(`${appNames.alphashare}-uploads`)).toBe(true);
    const own = await owner.get(`/delete-runs/${started.body.run.id}`);
    expect(own.body.run.items[0].reason).toBe(NOTE);
  });
});

/** The workspace and alphaproj, from a service of theirs. */
async function homeOf(name: string) {
  return h.test.db
    .selectFrom("service")
    .select(["workspace_id", "project_id", "environment_id", "app_name"])
    .where("id", "=", ids[name] as string)
    .executeTakeFirstOrThrow();
}

/** A deployment row for a service, as a finished deploy leaves it. */
async function deployed(name: string, serverId: string, serverName: string): Promise<void> {
  const home = await homeOf(name);
  await h.test.db
    .insertInto("deployment")
    .values({
      workspace_id: home.workspace_id,
      service_id: ids[name] as string,
      project_id: home.project_id,
      environment_id: home.environment_id,
      service_kind: "redis",
      service_name: name,
      app_name: home.app_name,
      project_name: "alphaproj",
      environment_name: "development",
      server_id: serverId,
      server_name: serverName,
      trigger: "manual",
      status: "active",
    })
    .execute();
}

/** A destination, by name; its endpoint and bucket carry the name too. */
async function destination(name: string): Promise<string> {
  const home = await homeOf("alphafar");
  const lower = name.toLowerCase();
  const row = await h.test.db
    .insertInto("backup_destination")
    .values({
      workspace_id: home.workspace_id,
      name,
      provider: "minio",
      endpoint: `https://s3.${lower}-store.example:9000`,
      bucket: `${lower}bucket`,
      keys_sealed: "sealed",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

/** A failed backup run of alphafar's volume, with its log, as the run job writes them. */
async function failedBackup(
  destinationId: string,
  destinationName: string,
  error: string,
  log: string[],
): Promise<string> {
  const home = await homeOf("alphafar");
  const row = await h.test.db
    .insertInto("backup_run")
    .values({
      workspace_id: home.workspace_id,
      schedule_id: null,
      service_id: ids.alphafar as string,
      operation: "backup",
      kind: "volume",
      service_kind: "redis",
      service_name: "alphafar",
      app_name: home.app_name,
      project_name: "alphaproj",
      environment_name: "development",
      server_id: zulusrv,
      destination_id: destinationId,
      destination_name: destinationName,
      database_name: null,
      volume_name: "data",
      file_key: null,
      size_bytes: null,
      status: "failed",
      trigger: "manual",
      error,
      requested_by: null,
      job_id: null,
      started_at: new Date(),
      finished_at: new Date(),
      log_lines: log.length,
      log_bytes: log.join("\n").length + 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await h.test.db
    .insertInto("backup_run_log")
    .values({ run_id: row.id, seq: 1, text: `${log.join("\n")}\n` })
    .execute();
  return row.id;
}

describe("4. a run's error and log name no server Mia wasn't given", () => {
  const OFFLINE = `The runner on "Zulusrv" isn't connected, so Nearzero can't reach that server right now.`;
  const TOLD = `The runner on "another server" isn't connected, so Nearzero can't reach that server right now.`;

  test("deleting alphafar, on Zulusrv: the item's reason", async () => {
    await deployed("alphafar", zulusrv, "Zulusrv");
    const started = await mia.post(`/services/${ids.alphafar}/delete`, { confirm: "alphafar" });
    expect(started.status).toBe(202);
    await runJobs();
    const run = (await mia.get(`/delete-runs/${started.body.run.id}`)).body.run;
    expect(run.items).toMatchObject([{ name: "alphafar", state: "not_removed" }]);
    expect(run.items[0].reason).toContain(TOLD);
    expect(JSON.stringify(run)).not.toMatch(HIDDEN);
    // The owner reads the server's name; alphafar is still there.
    const own = (await owner.get(`/delete-runs/${started.body.run.id}`)).body.run;
    expect(own.items[0].reason).toContain(OFFLINE);
    expect((await mia.get(`/services/${ids.alphafar}`)).status).toBe(200);
  });

  test("a backup of alphafar to her destination: its error, its log and the lists", async () => {
    const alphadest = await destination("Alphadest");
    await widen({ backupDestinationIds: [alphadest] });
    const runId = await failedBackup(alphadest, "Alphadest", OFFLINE, [
      "Destination: Alphadest (bucket alphadestbucket), file alphafar/manual/data.tar.gz",
      `Backup failed: ${OFFLINE}`,
    ]);
    const one = (await mia.get(`/backup-runs/${runId}`)).body.run;
    expect(one.error).toBe(TOLD);
    const listed = (await mia.get(`/services/${ids.alphafar}/backup-runs`)).body.runs;
    expect(listed.find((run: { id: string }) => run.id === runId).error).toBe(TOLD);
    const log = (await mia.get(`/backup-runs/${runId}/log`)).body.text as string;
    expect(log).toContain(`Backup failed: ${TOLD}`);
    // Her own destination is named, as it always was.
    expect(log).toContain("Destination: Alphadest (bucket alphadestbucket)");
    for (const body of [one, listed, log]) expect(JSON.stringify(body)).not.toMatch(HIDDEN);
    expect((await owner.get(`/backup-runs/${runId}`)).body.run.error).toBe(OFFLINE);
    expect((await owner.get(`/backup-runs/${runId}/log`)).body.text).toContain(OFFLINE);
  });

  test("a task in alphafarapp, on Zulusrv: its run's error, the run list and the Agent's review", async () => {
    await service(dev, "alphafarapp", "application", zulusrv);
    await widen({ serviceIds: [ids.alphafarapp as string] });
    const home = await homeOf("alphafarapp");
    const task = await h.test.db
      .insertInto("task")
      .values({
        workspace_id: home.workspace_id,
        name: "nightly",
        place: "container",
        service_id: ids.alphafarapp as string,
        shell: "sh",
        cron: "0 3 * * *",
        time_zone: "UTC",
        script: "echo hi",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const ran = await h.test.db
      .insertInto("task_run")
      .values({
        task_id: task.id,
        trigger: "manual",
        status: "failed",
        error: OFFLINE,
        log: `Starting\n${OFFLINE}\n`,
        log_lines: 2,
        finished_at: new Date(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const runs = await mia.get(`/tasks/${task.id}/runs`);
    expect(runs.status).toBe(200);
    expect(runs.body.runs[0].error).toBe(TOLD);
    const one = (await mia.get(`/task-runs/${ran.id}`)).body.run;
    expect(one.error).toBe(TOLD);
    expect(one.log).toContain(TOLD);
    const review = (await mia.get(`/tasks/${task.id}/review`)).body;
    expect(review.runs[0].error).toBe(TOLD);
    for (const body of [runs.body, one, review]) expect(JSON.stringify(body)).not.toMatch(HIDDEN);
    expect((await owner.get(`/task-runs/${ran.id}`)).body.run.error).toBe(OFFLINE);
  });
});

describe("10. a backup run to a destination Mia wasn't given names none of it", () => {
  test("its name, bucket and endpoint stay out of the run's error and log, path-style or virtual-hosted", async () => {
    const zuludest = await destination("Zuludest");
    const put = "PUT /alphafar/manual/data.tar.gz";
    const runId = await failedBackup(
      zuludest,
      "Zuludest",
      "Uploading alphafar/manual/data.tar.gz failed: dial tcp: lookup s3.zuludest-store.example: no such host",
      [
        "Destination: Zuludest (bucket zuludestbucket), file alphafar/manual/data.tar.gz",
        `ERROR : Attempt 1/3 failed with 1 errors and: RequestError: send request failed caused by: ${put} "https://s3.zuludest-store.example:9000/zuludestbucket/alphafar/manual/data.tar.gz": dial tcp: lookup s3.zuludest-store.example: no such host`,
        `ERROR : Attempt 2/3 failed: ${put} "https://zuludestbucket.s3.zuludest-store.example:9000/alphafar/manual/data.tar.gz": EOF`,
        "Backup failed: Uploading alphafar/manual/data.tar.gz failed (exit code 1).",
      ],
    );
    const one = (await mia.get(`/backup-runs/${runId}`)).body.run;
    expect(one.destination.name).toBe("Another destination");
    expect(one.error).toBe(
      "Uploading alphafar/manual/data.tar.gz failed: dial tcp: lookup another destination: no such host",
    );
    const listed = (await mia.get(`/services/${ids.alphafar}/backup-runs`)).body.runs;
    const log = (await mia.get(`/backup-runs/${runId}/log`)).body.text as string;
    expect(log).toContain("Destination: another destination (bucket another destination)");
    expect(log).toContain(`${put} "another destination/alphafar/manual/data.tar.gz": EOF`);
    for (const body of [one, listed, log]) expect(JSON.stringify(body)).not.toMatch(HIDDEN);
    // The owner reads all of it.
    const told = (await owner.get(`/backup-runs/${runId}/log`)).body.text as string;
    expect(told).toContain("https://zuludestbucket.s3.zuludest-store.example:9000/");
  });
});

describe("11. a service on a server Mia wasn't given carries no id of it", () => {
  test("the service, its environment's list and the delete plans give no server id", async () => {
    const one = (await mia.get(`/services/${ids.alphafar}`)).body.service;
    expect(one.serverId).toBeNull();
    expect(one.onHost).toBe(false);
    const listed = (await mia.get(`/environments/${dev}/services`)).body.services;
    const far = listed.find((item: { id: string }) => item.id === ids.alphafar);
    expect(far.serverId).toBeNull();
    // Her service on Nolimit keeps its server's id.
    const web = listed.find((item: { id: string }) => item.id === ids.alphaweb);
    expect(web.serverId).toBe(nolimit);
    const plan = (await mia.get(`/services/${ids.alphafar}/delete-plan`)).body.plan;
    expect(plan.service.name).toBe("alphafar");
    const many = await mia.post(`/environments/${dev}/services/delete-plan`, {
      serviceIds: [ids.alphafar, ids.alphaweb],
    });
    expect(many.status).toBe(200);
    expect(
      many.body.plan.services.map((item: { name: string; serverId: string | null }) => [
        item.name,
        item.serverId,
      ]),
    ).toEqual([
      ["alphafar", null],
      ["alphaweb", nolimit],
    ]);
    for (const body of [one, listed, plan, many.body]) {
      expect(JSON.stringify(body)).not.toContain(zulusrv);
      expect(JSON.stringify(body)).not.toMatch(HIDDEN);
    }
    // The owner gets the id.
    expect((await owner.get(`/services/${ids.alphafar}`)).body.service.serverId).toBe(zulusrv);
    const own = await owner.post(`/environments/${dev}/services/delete-plan`, {
      serviceIds: [ids.alphafar],
    });
    expect(own.body.plan.services[0].serverId).toBe(zulusrv);
  });
});
