import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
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
let owner: Browser;
let mia: Browser;
let ada: Browser;
let keyId = "";
let nolimit = "";
let zulusrv = "";
let dev = "";
let staging = "";
/** Services by name. */
const ids: Record<string, string> = {};
const appNames: Record<string, string> = {};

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
  await FakeRunner.connect(h.test.db, h.services.runners, nolimit);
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
