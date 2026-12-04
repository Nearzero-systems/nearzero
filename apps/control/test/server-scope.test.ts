import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ObjectRegistry } from "../src/access/objects.ts";
import { DeployLog, deployBus } from "../src/deploys/log.ts";
import { deployingLine } from "../src/deploys/pipeline.ts";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { registerSshKeyObjects } from "../src/ssh-keys/keys.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  PASSWORD,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, giveAccess, makeProject, makeService } from "./support/projects.ts";

/**
 * Spec 32.11: members get the servers they're given. A member given only Nolimit sees and uses
 * only Nolimit on every surface (the Servers page, every server picker, Monitoring, the Domains
 * page's server rows, counts and messages); Superblocks answers 404 on every route, like a
 * server that doesn't exist, and is never named. "All servers, including new ones" covers a
 * server added later, the Nearzero host is one of the servers a member can be given, and the
 * owner still sees both. The access dialog lists every server, plus the host when the workspace
 * may use it.
 */

setDefaultTimeout(60_000);

const NOT_FOUND = "This server doesn't exist in this workspace, or you don't have access to it.";
const HIDDEN = "Superblocks";

/** No name resolves: the Automatic hostnames card still lists its rows. */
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
let member: Browser;
let workspaceId = "";
let keyId = "";
let nolimit = "";
let superblocks = "";
let projectId = "";
let apiOnSuperblocks = "";

async function addServer(browser: Browser, name: string, address: string) {
  return browser.post("/servers", { name, sshKeyId: keyId, address, sshUser: "root" });
}

/** Every body the member was sent, to check the hidden server is never named. */
const seenByMember: string[] = [];

async function asMember(
  method: "get" | "post" | "patch" | "put" | "delete",
  path: string,
  body?: object,
) {
  const reply =
    method === "get" || method === "delete"
      ? await member[method](path)
      : await member[method](path, body ?? {});
  seenByMember.push(JSON.stringify(reply.body ?? ""));
  return reply;
}

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  registerSshKeyObjects(objects);
  harness = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects,
      hostPublicIPv4: "203.0.113.10",
      domains: {
        platformDomain: "apps.example.com",
        managementHostname: "nearzero.example.com",
        dns: noDns,
        sleep: async () => {},
      },
    },
  });
  // The owner of the first workspace: an instance administrator, whose workspace may use the host.
  owner = await setUpNamedOwner(harness);
  workspaceId = (await owner.get("/workspace")).body.workspace.id;
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "k" });
  const key = await owner.post("/ssh-keys", {
    name: "deploy",
    publicKey: generated.body.publicKey,
    privateKey: generated.body.privateKey,
  });
  keyId = key.body.key.id;
  nolimit = (await addServer(owner, "Nolimit", "198.51.100.21")).body.server.id;
  superblocks = (await addServer(owner, HIDDEN, "198.51.100.22")).body.server.id;
  const project = await makeProject(owner, "Shop");
  projectId = project.projectId;
  const env = project.environments.development as string;
  await makeService(owner, env, { kind: "redis", name: "web", serverId: nolimit });
  apiOnSuperblocks = (
    await makeService(owner, env, { kind: "redis", name: "api", serverId: superblocks })
  ).service.id;
  member = await addMember(harness, owner, "mia@example.com", {
    capabilities: [
      "servers.manage",
      "services.create",
      "environments.create",
      "certificates.manage",
      "ssh-keys.use",
      "router-files.read",
      "backups.manage-destinations",
    ],
    scope: { allProjects: true, serverIds: [nolimit], sshKeyIds: [keyId] },
  });
}, 120_000);

afterAll(async () => {
  harness?.services.runners.stop();
  await harness?.drop();
}, 60_000);

/** Ids in a stable order: lists show the newest first, the host before servers. */
const ids = (list: { id: string }[]) => {
  const all = list.map((item) => item.id);
  return [...all.filter((id) => id === "host"), ...all.filter((id) => id !== "host").sort()];
};
const sorted = (list: string[]) => [
  ...list.filter((id) => id === "host"),
  ...list.filter((id) => id !== "host").sort(),
];

describe("the access dialog lists the servers (spec 4.7, 32.11)", () => {
  test("every server in the workspace, with the Nearzero host first where the workspace may use it", async () => {
    const listed = await owner.get("/workspace/access/servers");
    expect(listed.status).toBe(200);
    expect(listed.body.servers).toEqual([
      { id: "host", name: "Nearzero host", detail: "The machine Nearzero runs on", host: true },
      { id: nolimit, name: "Nolimit", detail: "198.51.100.21", host: false },
      { id: superblocks, name: HIDDEN, detail: "198.51.100.22", host: false },
    ]);
  });

  test("members can't list them; another workspace lists only its own, without the host", async () => {
    const refused = await asMember("get", "/workspace/access/servers");
    expect(refused.status).toBe(403);
    // The same owner, in a second workspace of theirs that may not use the host.
    const second = harness.browser();
    expect((await second.signIn("owner@example.com", PASSWORD)).status).toBe(200);
    const team = await second.post("/workspaces", { name: "Team Two" });
    expect(team.status).toBe(201);
    await second.post(`/workspaces/${team.body.workspace.id}/switch`);
    const elsewhere = await second.get("/workspace/access/servers");
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.body.servers).toEqual([]);
    // Ticking the host where the workspace can't use it grants nothing and stores nothing.
    const policy = await second.post("/workspace/policies", {
      name: "Hosts",
      scope: { serverIds: ["host"] },
    });
    expect(policy.status).toBe(201);
    expect(policy.body.policy.scope.serverIds).toEqual([]);
    // Another workspace's server can't be given here.
    const borrowed = await second.post("/workspace/policies", {
      name: "Borrowed",
      scope: { serverIds: [nolimit] },
    });
    expect(borrowed.status).toBe(409);
  });

  test("ticking servers gives exactly those, the host included; a policy holds them too", async () => {
    const personId = await personIdOf(harness, "mia@example.com");
    const access = await owner.get(`/workspace/members/${personId}/access`);
    expect(access.body.direct.scope).toMatchObject({ allServers: false, serverIds: [nolimit] });
    const policy = await owner.post("/workspace/policies", {
      name: "Edge",
      scope: { serverIds: ["host", superblocks] },
    });
    expect(policy.status).toBe(201);
    expect(policy.body.policy.scope.serverIds.sort()).toEqual(["host", superblocks].sort());
    await owner.delete(`/workspace/policies/${policy.body.policy.id}`);
  });
});

describe("a member given only Nolimit sees and uses only Nolimit (32.11)", () => {
  test("the Servers page: the list, its search and its filter", async () => {
    expect(ids((await asMember("get", "/servers")).body.servers)).toEqual([nolimit]);
    expect((await asMember("get", "/servers?q=Super")).body.servers).toEqual([]);
    expect((await asMember("get", "/servers?q=198.51.100.22")).body.servers).toEqual([]);
    expect((await asMember("get", "/servers?status=setup_needed")).body.servers).toHaveLength(1);
    // The owner still sees both.
    expect(ids((await owner.get("/servers")).body.servers)).toEqual(sorted([nolimit, superblocks]));
  });

  test("Superblocks' address and every API route under it answer 404, like an unknown server", async () => {
    const routes: [Parameters<typeof asMember>[0], string, object?][] = [
      ["get", `/servers/${superblocks}`],
      ["patch", `/servers/${superblocks}`, { name: "mine" }],
      ["delete", `/servers/${superblocks}`],
      ["post", `/servers/${superblocks}/join-command`],
      ["post", `/servers/${superblocks}/runner/revoke`],
      ["get", `/servers/${superblocks}/runner`],
      ["get", `/servers/${superblocks}/metrics`],
      ["get", `/servers/${superblocks}/containers`],
      ["get", `/servers/${superblocks}/terminal`],
      ["get", `/servers/${superblocks}/router-files`],
      ["get", `/servers/${superblocks}/setup`],
      ["post", `/servers/${superblocks}/setup`],
      ["get", `/servers/${superblocks}/setup/log`],
      ["get", `/servers/${superblocks}/validation`],
      ["get", `/servers/${superblocks}/security-audit`],
      ["get", `/servers/${superblocks}/docker-cleanup`],
      ["put", `/servers/${superblocks}/docker-cleanup`, { enabled: false }],
      ["get", `/servers/${superblocks}/removal`],
      ["get", `/servers/${superblocks}/alerts`],
      ["put", `/servers/${superblocks}/alerts`, { cpuThreshold: 90, memoryThreshold: null }],
      ["post", `/servers/${superblocks}/alerts/test`],
      ["get", `/servers/${superblocks}/dns-card`],
      ["post", `/domains/targets/${superblocks}/check`],
      ["post", `/domains/targets/${superblocks}/give-hostnames`],
    ];
    for (const [method, path, body] of routes) {
      const reply = await asMember(method, path, body);
      expect({ path, status: reply.status }).toEqual({ path, status: 404 });
    }
    // The same routes on Nolimit are theirs.
    expect((await asMember("get", `/servers/${nolimit}`)).status).toBe(200);
    expect((await asMember("get", `/servers/${nolimit}/alerts`)).status).toBe(200);
    // The answer is the one an id that never existed gets.
    const unknown = await asMember("get", "/servers/00000000-0000-4000-8000-000000000000");
    const hidden = await asMember("get", `/servers/${superblocks}`);
    expect(hidden.body.error.message).toBe(unknown.body.error.message);
    expect(hidden.body.error.message).toBe(NOT_FOUND);
  });

  test("every server picker: new service, deploy target, tasks and backups", async () => {
    // Deploy targets (new application, database and Compose dialogs, Domains wizards).
    expect(ids((await asMember("get", "/servers/targets")).body.targets)).toEqual([nolimit]);
    expect(ids((await owner.get("/servers/targets")).body.targets)).toEqual(
      sorted(["host", nolimit, superblocks]),
    );
    // New service: only Nolimit takes it; Superblocks isn't theirs, and the host takes nothing
    // new from anyone (spec 32.21).
    const env = (await owner.get(`/projects/${projectId}/environments`)).body.environments[0].id;
    const there = await asMember("post", `/environments/${env}/services`, {
      kind: "redis",
      name: "cache",
      serverId: nolimit,
    });
    expect(there.status).toBe(201);
    const refused = await asMember("post", `/environments/${env}/services`, {
      kind: "redis",
      name: "cache-2",
      serverId: superblocks,
    });
    expect(refused.status).toBe(404);
    expect(refused.body.error.message).toBe(NOT_FOUND);
    const onHost = await asMember("post", `/environments/${env}/services`, {
      kind: "redis",
      name: "cache-2",
      serverId: "host",
    });
    expect(onHost.status).toBe(400);
    expect(onHost.body.error.message).toBe(
      "Nearzero's own machine isn't a place to deploy. Choose one of your servers.",
    );
    // Tasks.
    const places = (await asMember("get", "/tasks/places")).body.places;
    expect(ids(places.servers)).toEqual([nolimit]);
    expect(places.host).toBe(false);
    const task = await asMember("post", "/tasks", {
      place: "server",
      serverId: superblocks,
      name: "clean",
      cron: "0 3 * * *",
      script: "echo hi",
    });
    expect(task.status).toBe(404);
    // Backups: testing a destination from Superblocks.
    const tested = await asMember("post", "/backup-destinations/test", {
      provider: "minio",
      endpoint: "https://minio.example.com",
      bucket: "fresh-bucket",
      accessKeyId: "typed-access",
      secretAccessKey: "typed-secret",
      serverId: superblocks,
    });
    expect(tested.status).toBe(404);
  });

  test("Monitoring and the Domains page's server rows", async () => {
    expect((await asMember("get", `/servers/${superblocks}/metrics`)).status).toBe(404);
    const rowIds = (card: { rows: { target: { id: string } }[] }) =>
      ids(card.rows.map((row) => row.target));
    expect(rowIds((await asMember("get", "/domains/automatic")).body.card)).toEqual([nolimit]);
    expect(rowIds((await owner.get("/domains/automatic")).body.card)).toEqual(
      sorted(["host", nolimit, superblocks]),
    );
  });

  test("Analytics is for instance administrators only (spec 13)", async () => {
    expect((await asMember("get", "/analytics")).status).toBe(403);
  });

  test("counts, names and messages never include Superblocks", async () => {
    // SSH keys: the key's servers, without the other one's name or a count of it.
    const key = (await asMember("get", "/ssh-keys")).body.keys[0];
    expect(key.usedBy).toEqual([{ id: nolimit, name: "Nolimit" }]);
    // Nor a sign that other servers use it (32.23a).
    expect(key).not.toHaveProperty("onHiddenServers");

    // Uploaded certificates on Superblocks: not listed, not counted, not found by id.
    const upload = await harness.test.db
      .insertInto("uploaded_certificate")
      .values({
        workspace_id: workspaceId,
        name: "wildcard",
        target: superblocks,
        certificate_pem: "-----BEGIN CERTIFICATE-----",
        key_sealed: "nzs1.x",
        names: ["*.example.com"],
        not_before: new Date(),
        not_after: new Date(Date.now() + 86_400_000),
        issuer: "Test CA",
        fingerprint: "AA",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect((await asMember("get", "/domains/certificates")).body.certificates).toEqual([]);
    const tabs = (await asMember("get", "/domains")).body.tabs;
    expect(tabs.find((tab: { id: string }) => tab.id === "uploaded-certificates").count).toBe(0);
    expect(
      (await asMember("patch", `/domains/certificates/${upload.id}`, { name: "x" })).status,
    ).toBe(404);
    expect((await asMember("delete", `/domains/certificates/${upload.id}`)).status).toBe(404);
    const ownerTabs = (await owner.get("/domains")).body.tabs;
    expect(ownerTabs.find((tab: { id: string }) => tab.id === "uploaded-certificates").count).toBe(
      1,
    );

    // A deployment of their service on Superblocks: listed, its server unnamed, and not found by
    // Superblocks' name.
    const deployment = await harness.test.db
      .insertInto("deployment")
      .values({
        workspace_id: workspaceId,
        service_id: apiOnSuperblocks,
        project_id: projectId,
        environment_id: (await owner.get(`/projects/${projectId}/environments`)).body
          .environments[0].id,
        service_kind: "redis",
        service_name: "api",
        app_name: "api-x",
        project_name: "Shop",
        environment_name: "development",
        server_id: superblocks,
        server_name: HIDDEN,
        trigger: "manual",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const listed = (await asMember("get", "/deployments")).body.deployments;
    const theirs = listed.find((item: { id: string }) => item.id === deployment.id);
    // Not even its id (32.23a).
    expect(theirs.server).toEqual({ id: null, name: "Another server" });
    expect((await asMember("get", "/deployments?search=Superblocks")).body.total).toBe(0);
    expect((await asMember("get", "/deployments?search=api")).body.total).toBe(1);
    expect((await owner.get("/deployments?search=Superblocks")).body.total).toBe(1);
    const recent = (await asMember("get", "/deployments/recent")).body.deployments;
    expect(recent[0].server.name).toBe("Another server");

    // A hostname of their service on Superblocks: listed, its server unnamed.
    await harness.test.db
      .insertInto("hostname")
      .values({
        workspace_id: workspaceId,
        host: "api.example.org",
        source: "own",
        service_id: apiOnSuperblocks,
        target: superblocks,
        dns: null as never,
      })
      .execute();
    const hostnames = (await asMember("get", "/domains/hostnames")).body.hostnames;
    const named = hostnames.find(
      (item: { hostname: string }) => item.hostname === "api.example.org",
    );
    expect(named.target.name).toBe("Another server");
    expect((await asMember("get", "/domains/hostnames?q=Superblocks")).body.hostnames).toEqual([]);

    // A server task on Superblocks: not listed, not found.
    const task = await harness.test.db
      .insertInto("task")
      .values({
        workspace_id: workspaceId,
        name: "nightly",
        place: "server",
        server_id: superblocks,
        cron: "0 3 * * *",
        script: "echo hi",
        shell: "bash",
        time_zone: "UTC",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect((await asMember("get", "/tasks")).body.tasks).toEqual([]);
    expect((await asMember("get", `/tasks/${task.id}`)).status).toBe(404);
    expect((await owner.get("/tasks")).body.total).toBe(1);

    // Adding a server at Superblocks' address: refused without naming it.
    const twice = await asMember("post", "/servers", {
      name: "Mine",
      sshKeyId: keyId,
      address: "198.51.100.22",
      sshUser: "root",
    });
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe(
      "Another server in this workspace already uses 198.51.100.22:22. Ask an owner or admin about it instead of adding the same machine twice.",
    );

    // A new environment copies the project's services, but never onto Superblocks.
    const staging = await asMember("post", `/projects/${projectId}/environments`, {
      name: "staging",
    });
    expect(staging.status).toBe(201);
    expect(staging.body.notCopied).toContainEqual({
      name: "api",
      reason:
        "api runs on a server you don't have access to, so it wasn't copied. Create it in this environment on one of your servers.",
    });
    const copies = await harness.test.db
      .selectFrom("service")
      .select(["name", "server_id"])
      .where("environment_id", "=", staging.body.environment.id)
      .execute();
    expect(copies.every((row) => row.server_id === nolimit)).toBe(true);

    // The service itself is theirs (its project was given), but its server isn't named.
    const service = await asMember("get", `/services/${apiOnSuperblocks}`);
    expect(service.status).toBe(200);
  });

  test("a deploy log of their service on Superblocks never names it: stored, live, its error, and runtime errors", async () => {
    const environmentId = (await owner.get(`/projects/${projectId}/environments`)).body
      .environments[0].id;
    const offline = `The runner on "${HIDDEN}" isn't connected, so Nearzero can't reach that server right now.`;
    const row = await harness.test.db
      .insertInto("deployment")
      .values({
        workspace_id: workspaceId,
        service_id: apiOnSuperblocks,
        project_id: projectId,
        environment_id: environmentId,
        service_kind: "redis",
        service_name: "api",
        app_name: "api-x",
        project_name: "Shop",
        environment_name: "development",
        server_id: superblocks,
        server_name: HIDDEN,
        trigger: "manual",
        status: "building",
        started_at: new Date(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    // Written the way the pipeline writes it, as every log before 32.11 was.
    const log = await DeployLog.open(harness.test.db, row.id);
    log.line(
      deployingLine(
        { name: "api", kind: "redis" },
        {
          project_name: "Shop",
          environment_name: "development",
          server_name: HIDDEN,
          trigger: "manual",
        },
      ),
    );
    log.line(
      `Queued: this deploy builds, and ${HIDDEN} builds one app at a time. It starts when the build running there ends.`,
    );
    await log.flush();

    // The stored log.
    const stored = await asMember("get", `/deployments/${row.id}/log?lines=all`);
    expect(stored.status).toBe(200);
    expect(stored.body.text).toContain(
      "Deploying api (Redis) in Shop / development on another server, started by manual.",
    );
    expect(stored.body.text).toContain("and another server builds one app at a time");
    expect(stored.body.text).not.toContain(HIDDEN);
    const ownLog = await owner.get(`/deployments/${row.id}/log?lines=all`);
    expect(ownLog.body.text).toContain(`on ${HIDDEN}, started by manual.`);

    // The live log: what was stored, then a line written while they watch, then the end.
    const cookie = [...member.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await harness.app.request(`/api/v1/deployments/${row.id}/events`, {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let live = "";
    const readUntil = async (marker: string) => {
      const deadline = Date.now() + 10_000;
      while (!live.includes(marker)) {
        if (Date.now() > deadline) throw new Error(`no "${marker}" in the live log: ${live}`);
        const { value, done } = await reader.read();
        if (done) break;
        live += decoder.decode(value, { stream: true });
      }
    };
    await readUntil("started by manual.");
    log.line(offline);
    await log.flush();
    await readUntil("isn't connected");
    const error = `Deployment failed: ${offline}`;
    await harness.test.db
      .updateTable("deployment")
      .set({ status: "failed", error, finished_at: new Date() })
      .where("id", "=", row.id)
      .execute();
    deployBus.emit(row.id, { type: "status", status: "failed", error, finished: true });
    await readUntil("event: end");
    await reader.cancel().catch(() => {});
    seenByMember.push(live);
    expect(live).toContain("on another server, started by manual.");
    expect(live).toContain('The runner on \\"another server\\" isn');
    expect(live).not.toContain(HIDDEN);

    // The deployment's error, in its view and its list row.
    const detail = await asMember("get", `/deployments/${row.id}`);
    expect(detail.body.deployment.error).toBe(
      "Deployment failed: The runner on \"another server\" isn't connected, so Nearzero can't reach that server right now.",
    );
    expect((await owner.get(`/deployments/${row.id}`)).body.deployment.error).toBe(error);
    await asMember("get", "/deployments");

    // A runtime log of the service while Superblocks' runner is away: the refusal doesn't name it.
    const runtime = await asMember("get", `/services/${apiOnSuperblocks}/logs`);
    expect(runtime.status).toBeGreaterThanOrEqual(400);
    expect(runtime.body.error.message).not.toContain(HIDDEN);
    const ownRuntime = await owner.get(`/services/${apiOnSuperblocks}/logs`);
    expect(ownRuntime.body.error.message).toBe(
      runtime.body.error.message.replaceAll("another server", HIDDEN),
    );

    await harness.test.db.deleteFrom("deployment").where("id", "=", row.id).execute();
  });

  test("nothing the member was sent names Superblocks", () => {
    expect(seenByMember.length).toBeGreaterThan(40);
    for (const body of seenByMember) expect(body).not.toContain(HIDDEN);
  });

  test("the Nearzero host is a server like the others: given, it is theirs; otherwise 404", async () => {
    expect((await asMember("get", "/host")).status).toBe(404);
    expect((await asMember("get", "/host")).body.error.message).toBe(NOT_FOUND);
    await giveAccess(harness, owner, "mia@example.com", {
      capabilities: ["servers.manage", "services.create"],
      scope: { allProjects: true, serverIds: [nolimit, "host"], sshKeyIds: [keyId] },
    });
    expect((await member.get("/host")).status).toBe(200);
    expect(ids((await member.get("/servers/targets")).body.targets)).toEqual(["host", nolimit]);
    // Reading the host's containers, logs and metrics stays with instance administrators.
    expect((await member.get("/servers/host/metrics")).status).toBe(403);
    await giveAccess(harness, owner, "mia@example.com", {
      capabilities: ["servers.manage", "services.create"],
      scope: { allProjects: true, serverIds: [nolimit], sshKeyIds: [keyId] },
    });
    expect((await member.get("/host")).status).toBe(404);
  });
});

describe('"All servers, including new ones" (32.11)', () => {
  test("covers servers added later and the host; ticking specific ones doesn't", async () => {
    const everything = await addMember(harness, owner, "ann@example.com", {
      scope: { allServers: true },
    });
    expect(ids((await everything.get("/servers")).body.servers)).toEqual(
      sorted([nolimit, superblocks]),
    );
    const gamma = (await addServer(owner, "Gamma", "198.51.100.23")).body.server.id;
    expect(ids((await everything.get("/servers")).body.servers)).toEqual(
      sorted([gamma, nolimit, superblocks]),
    );
    expect(ids((await everything.get("/servers/targets")).body.targets)).toEqual(
      sorted(["host", gamma, nolimit, superblocks]),
    );
    expect((await everything.get(`/servers/${gamma}`)).status).toBe(200);
    // The member given only Nolimit doesn't get the new one.
    expect(ids((await member.get("/servers")).body.servers)).toEqual([nolimit]);
    expect((await member.get(`/servers/${gamma}`)).status).toBe(404);
  });
});
