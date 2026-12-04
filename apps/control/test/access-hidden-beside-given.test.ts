import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES, FLAT_SCOPE_INFO } from "@nearzero/shared";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { defaultObjects } from "../src/services.ts";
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
 * Spec 32.23a, nothing not given reaches a member. Every hidden thing sits beside a given one:
 * Zulusrv beside the given Nolimit, both signing in with the given key; zuluweb, a service of a
 * project not given, on the given Nolimit and with a hostname in the given zone; a destination,
 * channel and zone not given beside given ones. Mia, a member, is given the Alpha things; Ada is
 * an admin and Olivia the owner.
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

let harness: Harness;
let owner: Browser;
let mia: Browser;
let ada: Browser;
let workspaceId = "";
let keyId = "";
let nolimit = "";
let zulusrv = "";
let alphaproj = "";
let alphaDev = "";
let alphaweb = "";
let zuluweb = "";
let alphaZone = "";
const records: Record<string, string> = {};

async function zone(name: string): Promise<string> {
  return (
    await harness.test.db
      .insertInto("dns_zone")
      .values({
        workspace_id: workspaceId,
        name,
        admin_email: `hostmaster@${name}`,
        nameservers: [`ns1.${name}`, `ns2.${name}`],
        health: JSON.stringify({}),
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

/** A hostname of a service in the zone, with the A record Nearzero keeps for it. */
async function zoneHostname(label: string, serviceId: string): Promise<void> {
  const hostname = await harness.test.db
    .insertInto("hostname")
    .values({
      workspace_id: workspaceId,
      host: `${label}.alpha-zone.example.net`,
      source: "zone",
      zone_id: alphaZone,
      service_id: serviceId,
      target: nolimit,
      dns: null as never,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  records[label] = (
    await harness.test.db
      .insertInto("dns_record")
      .values({
        zone_id: alphaZone,
        name: label,
        type: "A",
        value: "198.51.100.41",
        managed: true,
        hostname_id: hostname.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

beforeAll(async () => {
  // Every kind, as the control plane registers them.
  const objects = defaultObjects();
  harness = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects,
      domains: {
        platformDomain: "apps.example.com",
        managementHostname: "nearzero.example.com",
        dns: noDns,
        sleep: async () => {},
      },
    },
  });
  owner = await setUpNamedOwner(harness);
  workspaceId = (await owner.get("/workspace")).body.workspace.id;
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
  const alpha = await makeProject(owner, "alphaproj");
  alphaproj = alpha.projectId;
  alphaDev = alpha.environments.development as string;
  const zulu = await makeProject(owner, "zuluproj");
  alphaweb = (
    await makeService(owner, alphaDev, { kind: "redis", name: "alphaweb", serverId: nolimit })
  ).service.id;
  // A hidden service on the server Mia was given.
  zuluweb = (
    await makeService(owner, zulu.environments.development as string, {
      kind: "redis",
      name: "zuluweb",
      serverId: nolimit,
    })
  ).service.id;
  alphaZone = await zone("alpha-zone.example.net");
  await zone("zulu-zone.example.net");
  await zoneHostname("alpha", alphaweb);
  await zoneHostname("zulu", zuluweb);
  // A record of no service: everyone given the zone sees it.
  await harness.test.db
    .insertInto("dns_record")
    .values({ zone_id: alphaZone, name: "www", type: "A", value: "198.51.100.41" })
    .execute();
  const given: Record<string, string> = {};
  for (const [kind, name] of [
    ["destination", "Alphadest"],
    ["destination", "Zuludest"],
    ["channel", "Alphachan"],
    ["channel", "Zuluchan"],
  ] as const) {
    const reply =
      kind === "destination"
        ? await owner.post("/backup-destinations", {
            name,
            provider: "minio",
            endpoint: "http://minio.internal:9000",
            bucket: name.toLowerCase(),
            region: "us-east-1",
            accessKeyId: "access",
            secretAccessKey: "secret",
          })
        : await owner.post("/notification-channels", {
            name,
            type: "telegram",
            fields: { botToken: "token-123", chatId: "-1001234567890" },
            events: ["deploy.failed"],
          });
    if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
    given[name] = (reply.body.destination ?? reply.body.channel).id;
  }
  mia = await addMember(harness, owner, "mia@example.com", {
    capabilities: [
      "servers.manage",
      "services.create",
      "environments.create",
      "ssh-keys.use",
      "ssh-keys.manage",
      "dns.manage",
      "backups.manage-destinations",
      "notifications.manage",
    ],
    scope: {
      projectIds: [alphaproj],
      serverIds: [nolimit],
      sshKeyIds: [keyId],
      dnsZoneIds: [alphaZone],
      backupDestinationIds: [given.Alphadest as string],
      notificationChannelIds: [given.Alphachan as string],
    },
  });
  ada = await addMember(harness, owner, "ada@example.com", { role: "admin" });
}, 180_000);

afterAll(async () => {
  harness?.services.runners.stop();
  await harness?.drop();
}, 60_000);

describe("a deployment's view never carries a hidden server's id, and its words any case of its name", () => {
  test("Mia's old deployment on Zulusrv: no id, no name, in the view and the list; the owner and Ada see them", async () => {
    const row = await harness.test.db
      .insertInto("deployment")
      .values({
        workspace_id: workspaceId,
        service_id: alphaweb,
        project_id: alphaproj,
        environment_id: alphaDev,
        service_kind: "redis",
        service_name: "alphaweb",
        app_name: "alphaweb-x",
        project_name: "alphaproj",
        environment_name: "development",
        server_id: zulusrv,
        server_name: "Zulusrv",
        trigger: "manual",
        status: "failed",
        error: "zulusrv refused, see Zulusrv and ZULUSRV",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const detail = await mia.get(`/deployments/${row.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.deployment.server).toEqual({ id: null, name: "Another server" });
    expect(detail.body.deployment.error).toBe(
      "another server refused, see another server and another server",
    );
    expect(JSON.stringify(detail.body)).not.toContain(zulusrv);
    expect(JSON.stringify(detail.body)).not.toMatch(/zulusrv/i);
    const listed = (await mia.get("/deployments")).body.deployments.find(
      (item: { id: string }) => item.id === row.id,
    );
    expect(listed.server).toEqual({ id: null, name: "Another server" });
    for (const reader of [owner, ada]) {
      const seen = (await reader.get(`/deployments/${row.id}`)).body.deployment;
      expect(seen.server).toEqual({ id: zulusrv, name: "Zulusrv" });
      expect(seen.error).toBe("zulusrv refused, see Zulusrv and ZULUSRV");
    }
    await harness.test.db.deleteFrom("deployment").where("id", "=", row.id).execute();
  });
});

describe("a DNS zone given shows only its own records", () => {
  test("Mia sees the record of no service and alphaweb's, never zuluweb's, nor a count of it", async () => {
    const listed = await mia.get("/domains/zones");
    expect(listed.status).toBe(200);
    expect(listed.body.zones.map((item: { name: string }) => item.name)).toEqual([
      "alpha-zone.example.net",
    ]);
    // The NS records Nearzero keeps for the zone, if any, belong to no service either.
    const shown = await mia.get(`/domains/zones/${alphaZone}`);
    expect(shown.status).toBe(200);
    const names = shown.body.records.map((record: { name: string }) => record.name);
    expect(names).toContain("alpha");
    expect(names).toContain("www");
    expect(names).not.toContain("zulu");
    expect(shown.body.zone.records).toBe(names.length);
    expect(listed.body.zones[0].records).toBe(names.length);
    expect(JSON.stringify(shown.body)).not.toMatch(HIDDEN);
    expect(JSON.stringify(listed.body)).not.toMatch(HIDDEN);
    for (const reader of [owner, ada]) {
      const all = (await reader.get(`/domains/zones/${alphaZone}`)).body;
      expect(all.records.map((record: { name: string }) => record.name)).toContain("zulu");
      expect(all.zone.records).toBe(names.length + 1);
    }
  });

  test("zuluweb's record can't be changed or deleted by Mia, and is not there for her", async () => {
    const path = `/domains/zones/${alphaZone}/records/${records.zulu}`;
    const edit = await mia.patch(path, { name: "zulu", type: "A", value: "198.51.100.9" });
    expect(edit.status).toBe(404);
    expect(edit.body.error.message).toBe("That record isn't in this zone any more.");
    const removed = await mia.delete(path);
    expect(removed.status).toBe(404);
    // Ada, who sees it, is told it is Nearzero's.
    expect((await ada.patch(path, { name: "zulu", type: "A", value: "198.51.100.9" })).status).toBe(
      403,
    );
  });

  test("a record at zuluweb's name says only that the name is taken; the owner is told whose it is", async () => {
    const input = { name: "zulu", type: "A", value: "198.51.100.9" };
    const taken = await mia.post(`/domains/zones/${alphaZone}/records`, input);
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toBe(ACCESS_MESSAGES.nameTaken);
    expect(JSON.stringify(taken.body)).not.toMatch(HIDDEN);
    const told = await owner.post(`/domains/zones/${alphaZone}/records`, input);
    expect(told.status).toBe(409);
    expect(told.body.error.message).toBe(
      "Nearzero manages the address of zulu.alpha-zone.example.net. Remove that hostname under Domains first, or use another name.",
    );
    // At alphaweb's name, which Mia sees, she is told the same as the owner.
    const own = await mia.post(`/domains/zones/${alphaZone}/records`, { ...input, name: "alpha" });
    expect(own.body.error.message).toBe(
      "Nearzero manages the address of alpha.alpha-zone.example.net. Remove that hostname under Domains first, or use another name.",
    );
  });

  test("removing a zone that holds zuluweb's hostname is refused without naming or counting it", async () => {
    const refused = await mia.delete(`/domains/zones/${alphaZone}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(ACCESS_MESSAGES.zoneHasUngiven);
    expect(refused.body.error.message).not.toMatch(/\d/);
    for (const reader of [owner, ada]) {
      const told = await reader.delete(`/domains/zones/${alphaZone}`);
      expect(told.status).toBe(409);
      expect(told.body.error.message).toBe(
        "Services still use hostnames in alpha-zone.example.net: alpha.alpha-zone.example.net (alphaweb), zulu.alpha-zone.example.net (zuluweb). Remove those hostnames first.",
      );
    }
  });
});

describe("no counts of what isn't given: SSH keys", () => {
  test("the key Mia was given lists Nolimit only, with no sign of Zulusrv, and can't be deleted from under it", async () => {
    const listed = await mia.get("/ssh-keys");
    expect(listed.status).toBe(200);
    const key = listed.body.keys.find((item: { id: string }) => item.id === keyId);
    expect(key.usedBy).toEqual([{ id: nolimit, name: "Nolimit" }]);
    expect(key).not.toHaveProperty("onHiddenServers");
    expect(key).not.toHaveProperty("hiddenGitUsers");
    expect(JSON.stringify(listed.body)).not.toContain(zulusrv);
    expect(JSON.stringify(listed.body)).not.toMatch(HIDDEN);
    const refused = await mia.delete(`/ssh-keys/${keyId}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(ACCESS_MESSAGES.sshKeyUsedByUngiven);
    // The owner sees both servers, and is told which.
    const told = await owner.delete(`/ssh-keys/${keyId}`);
    expect(told.status).toBe(409);
    expect(told.body.error.message).toContain("Nolimit");
    expect(told.body.error.message).toContain("Zulusrv");
  });
});

describe("no counts of what isn't given: removing a server", () => {
  test("Nolimit, which runs zuluweb, can't be removed by Mia, and nothing names or counts zuluweb", async () => {
    for (const path of [`/servers/${nolimit}`, `/servers/${nolimit}?deleteServices=true`]) {
      const refused = await mia.delete(path);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toBe(ACCESS_MESSAGES.serverHasUngiven);
    }
    // The server's own view counts only alphaweb.
    expect((await mia.get(`/servers/${nolimit}`)).body.server.services).toBe(1);
    expect((await owner.get(`/servers/${nolimit}`)).body.server.services).toBe(2);
    // The owner, who sees both, is told as before.
    const told = await owner.delete(`/servers/${nolimit}`);
    expect(told.status).toBe(409);
    expect(told.body.error.message).toBe("Server has active services, please delete them first");
    expect(await harness.test.db.selectFrom("server_removal").select("id").execute()).toEqual([]);
  });
});

describe("a taken name or address names nothing, whatever holds it", () => {
  /** Each attempt, as Mia and as the owner, answers exactly `message`. */
  async function bothRefused(
    path: string,
    body: Record<string, unknown>,
    message: string,
  ): Promise<void> {
    for (const reader of [mia, owner]) {
      const reply = await reader.post(path, body);
      expect(reply.status).toBe(409);
      expect(reply.body.error.message).toBe(message);
      expect(JSON.stringify(reply.body)).not.toMatch(HIDDEN);
    }
  }

  test("a server's name, in another case, and its address", async () => {
    await bothRefused(
      "/servers",
      { name: "zulusrv", sshKeyId: keyId, address: "198.51.100.50", sshUser: "root" },
      ACCESS_MESSAGES.nameTaken,
    );
    await bothRefused(
      "/servers",
      { name: "Mine", sshKeyId: keyId, address: "198.51.100.42", sshUser: "root" },
      ACCESS_MESSAGES.addressTaken,
    );
    // Nolimit, which Mia sees, reads the same.
    await bothRefused(
      "/servers",
      { name: "NOLIMIT", sshKeyId: keyId, address: "198.51.100.51", sshUser: "root" },
      ACCESS_MESSAGES.nameTaken,
    );
  });

  test("a destination's, a channel's and a zone's", async () => {
    await bothRefused(
      "/backup-destinations",
      {
        name: "Zuludest",
        provider: "minio",
        endpoint: "http://minio.internal:9000",
        bucket: "mine",
        region: "us-east-1",
        accessKeyId: "access",
        secretAccessKey: "secret",
      },
      ACCESS_MESSAGES.nameTaken,
    );
    await bothRefused(
      "/notification-channels",
      {
        name: "Zuluchan",
        type: "telegram",
        fields: { botToken: "token-456", chatId: "-1001234567891" },
        events: ["deploy.failed"],
      },
      ACCESS_MESSAGES.nameTaken,
    );
    await bothRefused(
      "/domains/zones",
      { domain: "zulu-zone.example.net", adminEmail: "dns@example.net" },
      ACCESS_MESSAGES.nameTaken,
    );
  });

  test("an environment's, a service's and a hostname's", async () => {
    await bothRefused(
      `/projects/${alphaproj}/environments`,
      { name: "development" },
      ACCESS_MESSAGES.nameTaken,
    );
    await bothRefused(
      `/environments/${alphaDev}/services`,
      { kind: "redis", name: "ALPHAWEB", serverId: nolimit },
      ACCESS_MESSAGES.nameTaken,
    );
    // zuluweb's hostname, in the zone Mia was given.
    await bothRefused(
      "/domains/hostnames",
      { hostname: "zulu.alpha-zone.example.net", connect: { serviceId: alphaweb } },
      ACCESS_MESSAGES.nameTaken,
    );
    const preview = await mia.post("/domains/hostnames/preview", {
      hostname: "zulu.alpha-zone.example.net",
      serviceId: alphaweb,
    });
    expect(preview.body).toMatchObject({ valid: false, message: ACCESS_MESSAGES.nameTaken });
  });
});

describe("the access dialog's sentences are true", () => {
  test("a server given reaches everything on it when managed; a channel or zone needs its capability", () => {
    expect(FLAT_SCOPE_INFO.server.covers).toBe(
      "A server given is theirs to see and deploy to; managing it, with Add and remove servers, includes its terminal and containers, so it reaches everything on it.",
    );
    expect(FLAT_SCOPE_INFO.notification_channel.covers).toBe(
      "A channel given shows to them only with Manage notification channels, which also lets them change it; it gives nothing it reports on.",
    );
    expect(FLAT_SCOPE_INFO.dns_zone.covers).toBe(
      "A DNS zone given can hold their services' hostnames; they also need Manage DNS to see it and change its records, and records of services they weren't given stay hidden.",
    );
  });

  test("so it is: without Manage DNS or Manage notification channels, a given zone or channel doesn't show", async () => {
    const personId = await personIdOf(harness, "mia@example.com");
    const current = (await owner.get(`/workspace/members/${personId}/access`)).body.direct;
    const without = await owner.put(`/workspace/members/${personId}/access`, {
      policyIds: [],
      capabilities: current.capabilities.filter(
        (capability: string) =>
          capability !== "dns.manage" && capability !== "notifications.manage",
      ),
      scope: current.scope,
    });
    expect(without.status).toBe(200);
    expect((await mia.get("/domains/zones")).status).toBe(403);
    expect((await mia.get("/notification-channels")).status).toBe(403);
    const back = await owner.put(`/workspace/members/${personId}/access`, {
      policyIds: [],
      capabilities: current.capabilities,
      scope: current.scope,
    });
    expect(back.status).toBe(200);
  });
});
