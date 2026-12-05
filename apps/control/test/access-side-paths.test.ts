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
