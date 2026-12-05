import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Capability } from "@nearzero/shared";
import { readerFor } from "../src/analytics/reader.ts";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { HOST_TARGET } from "../src/runners/hub.ts";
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
 * Spec 32.13, the acceptance matrix: every kind of thing a member can be given (projects with
 * their environments and services, servers, Git accounts, backup destinations, notification
 * channels, DNS zones, SSH keys) on every surface (the API's lists and by-id addresses, pickers,
 * counts and totals, search, the bell, the pages' data and the sidebar's switches). The world
 * has two of each kind: "Alpha…" is given to the member, "Zulu…" is not. For each kind and each
 * surface the member sees and uses exactly the Alpha one, and no answer they're ever sent shows,
 * counts or names a Zulu one. A new member with the same capabilities and nothing given sees
 * nothing; owners and admins see both. The Agent's side is test/agent/every-kind.test.ts.
 */

setDefaultTimeout(120_000);

/** Every hidden thing's name contains this, so one check covers every answer. */
const HIDDEN = /zulu/i;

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

/** What a member can do with each kind; what they see of it comes from what they're given. */
const CAPABILITIES: Capability[] = [
  "projects.create",
  "services.create",
  "environments.create",
  "servers.manage",
  "git.connect-own",
  "ssh-keys.use",
  "ssh-keys.manage",
  "backups.use-destinations",
  "backups.manage-destinations",
  "notifications.manage",
  "dns.manage",
  "certificates.manage",
  "analytics.see",
];

type Kind =
  | "project"
  | "server"
  | "git_account"
  | "backup_destination"
  | "notification_channel"
  | "dns_zone"
  | "ssh_key";

const KINDS: Kind[] = [
  "project",
  "server",
  "git_account",
  "backup_destination",
  "notification_channel",
  "dns_zone",
  "ssh_key",
];

let h: Harness;
let runner: FakeRunner;
let owner: Browser;
let admin: Browser;
/** Given one Alpha thing of every kind. */
let member: Browser;
/** The same capabilities, nothing given. */
let fresh: Browser;
let workspaceId = "";
let ownerId = "";
let requestLog = "";

/** The Alpha (given) and Zulu (not given) id of each kind. */
const given = {} as Record<Kind, string>;
const hidden = {} as Record<Kind, string>;
let alphaEnv = "";
let alphaService = "";
let zuluService = "";
let zuluEnv = "";
let alphaDeployment = "";
let zuluDeployment = "";

/** Every answer the given member was sent. */
const seen: string[] = [];

async function as(browser: Browser, path: string) {
  const reply = await browser.get(path);
  if (browser === member || browser === fresh) seen.push(JSON.stringify(reply.body ?? ""));
  return reply;
}

async function sshKey(browser: Browser, name: string): Promise<string> {
  const generated = await browser.post("/ssh-keys/generate", { type: "ed25519", name });
  const key = await browser.post("/ssh-keys", {
    name,
    publicKey: generated.body.publicKey,
    privateKey: generated.body.privateKey,
  });
  if (key.status !== 201) throw new Error(JSON.stringify(key.body));
  return key.body.key.id;
}

async function server(name: string, address: string, keyId: string): Promise<string> {
  const reply = await owner.post("/servers", { name, sshKeyId: keyId, address, sshUser: "root" });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  return reply.body.server.id;
}

async function gitAccount(name: string): Promise<string> {
  const row = await h.test.db
    .insertInto("git_provider")
    .values({
      workspace_id: workspaceId,
      owner_person_id: ownerId,
      kind: "gitea",
      name,
      shared: false,
      status: "ready",
      settings: JSON.stringify({ baseUrl: `https://${name.toLowerCase()}.example.com` }) as never,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function destination(name: string): Promise<string> {
  const row = await h.test.db
    .insertInto("backup_destination")
    .values({
      workspace_id: workspaceId,
      name,
      provider: "minio",
      endpoint: `https://${name.toLowerCase()}.example.com`,
      bucket: `${name.toLowerCase()}-bucket`,
      region: "us-east-1",
      keys_sealed: "nzs1.x",
      created_by: ownerId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function channel(name: string): Promise<string> {
  const row = await h.test.db
    .insertInto("notification_channel")
    .values({
      workspace_id: workspaceId,
      name,
      type: "webhook",
      settings: JSON.stringify({ url: `https://${name.toLowerCase()}.example.com/hook` }),
      events: ["deploy.failed"],
      created_by: ownerId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function zone(name: string): Promise<string> {
  const row = await h.test.db
    .insertInto("dns_zone")
    .values({
      workspace_id: workspaceId,
      name,
      admin_email: `hostmaster@${name}`,
      nameservers: [`ns1.${name}`, `ns2.${name}`],
      health: JSON.stringify({}) as never,
      created_by: ownerId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function deployment(
  serviceId: string,
  projectId: string,
  env: string,
  name: string,
  server: { id: string; name: string },
) {
  const row = await h.test.db
    .insertInto("deployment")
    .values({
      workspace_id: workspaceId,
      service_id: serviceId,
      project_id: projectId,
      environment_id: env,
      service_kind: "redis",
      service_name: name,
      app_name: `${name}-x`,
      project_name: name,
      environment_name: "development",
      server_id: server.id,
      server_name: server.name,
      trigger: "manual",
      status: "active",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

function requestLine(host: string, path: string): string {
  return JSON.stringify({
    ClientHost: "192.0.2.7",
    DownstreamStatus: 200,
    Duration: 3_000_000,
    RequestHost: host,
    RequestMethod: "GET",
    RequestPath: path,
    StartUTC: new Date(Date.now() - 60_000).toISOString(),
  });
}

beforeAll(async () => {
  h = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects: defaultObjects(),
      hostPublicIPv4: "203.0.113.10",
      domains: {
        platformDomain: "apps.example.com",
        managementHostname: "nearzero.example.com",
        dns: noDns,
        sleep: async () => {},
      },
    },
  });
  // The host's runner, for Analytics' request log.
  runner = await FakeRunner.connect(h.test.db, h.services.runners, null);
  runner.extraHandlers.set("access-log.configure", async (params) => ({
    enabled: params.enabled === true,
    changed: false,
  }));
  runner.extraHandlers.set("access-log.read", async (params) => {
    const bytes = new TextEncoder().encode(requestLog);
    const asked = params.fromOffset === null ? null : Number(params.fromOffset);
    const from = asked === null || asked > bytes.length ? 0 : asked;
    const slice = bytes.subarray(from, Math.min(bytes.length, from + Number(params.maxBytes)));
    const last = slice.lastIndexOf(10);
    const piece = last < 0 ? slice.subarray(0, 0) : slice.subarray(0, last + 1);
    return {
      exists: true,
      size: bytes.length,
      fileId: "1:1",
      start: from,
      end: from + piece.length,
      data: Buffer.from(piece).toString("base64"),
    };
  });

  owner = await setUpNamedOwner(h);
  const workspace = (await owner.get("/workspace")).body;
  workspaceId = workspace.workspace.id;
  ownerId = await personIdOf(h, "owner@example.com");

  given.ssh_key = await sshKey(owner, "Alphakey");
  hidden.ssh_key = await sshKey(owner, "Zulukey");
  given.server = await server("Alphasrv", "198.51.100.41", given.ssh_key);
  hidden.server = await server("Zulusrv", "198.51.100.42", hidden.ssh_key);
  const alpha = await makeProject(owner, "Alphaproj");
  const zulu = await makeProject(owner, "Zuluproj");
  given.project = alpha.projectId;
  hidden.project = zulu.projectId;
  alphaEnv = alpha.environments.development as string;
  zuluEnv = zulu.environments.development as string;
  alphaService = (
    await makeService(owner, alphaEnv, { kind: "redis", name: "alphaweb", serverId: given.server })
  ).service.id;
  zuluService = (
    await makeService(owner, zuluEnv, { kind: "redis", name: "zuluweb", serverId: hidden.server })
  ).service.id;
  given.git_account = await gitAccount("Alphagit");
  hidden.git_account = await gitAccount("Zulugit");
  given.backup_destination = await destination("Alphadest");
  hidden.backup_destination = await destination("Zuludest");
  given.notification_channel = await channel("Alphachan");
  hidden.notification_channel = await channel("Zuluchan");
  // "alpha" sorts before "zulu", so an environment without a saved choice defaults to Alpha's.
  given.dns_zone = await zone("alpha-zone.example.net");
  hidden.dns_zone = await zone("zulu-zone.example.net");
  alphaDeployment = await deployment(alphaService, given.project, alphaEnv, "alphaweb", {
    id: given.server,
    name: "Alphasrv",
  });
  zuluDeployment = await deployment(zuluService, hidden.project, zuluEnv, "zuluweb", {
    id: hidden.server,
    name: "Zulusrv",
  });
  for (const [service, host] of [
    [alphaService, "alphaweb.example.org"],
    [zuluService, "zuluweb.example.org"],
  ] as const) {
    await h.test.db
      .insertInto("hostname")
      .values({
        workspace_id: workspaceId,
        host,
        source: "own",
        service_id: service,
        target: "host",
        dns: null as never,
      })
      .execute();
  }
  requestLog = `${[
    requestLine("alphaweb.example.org", "/a"),
    requestLine("zuluweb.example.org", "/z"),
    requestLine("zuluweb.example.org", "/z2"),
  ].join("\n")}\n`;
  await h.test.db
    .insertInto("analytics_setting")
    .values({ id: true, enabled: true })
    .onConflict((conflict) => conflict.column("id").doUpdateSet({ enabled: true }))
    .execute();
  readerFor(HOST_TARGET).reset();

  member = await addMember(h, owner, "mia@example.com", {
    capabilities: CAPABILITIES,
    scope: {
      projectIds: [given.project],
      serverIds: [given.server],
      gitAccountIds: [given.git_account],
      backupDestinationIds: [given.backup_destination],
      notificationChannelIds: [given.notification_channel],
      dnsZoneIds: [given.dns_zone],
      sshKeyIds: [given.ssh_key],
    },
  });
  fresh = await addMember(h, owner, "nia@example.com", { capabilities: CAPABILITIES });
  admin = await addMember(h, owner, "ada@example.com", { role: "admin" });
}, 300_000);

afterAll(async () => {
  h?.services.runners.stop();
  await h?.drop();
});

/** One surface: where it is and how to read the ids of one kind out of its answer. */
interface Surface {
  name: string;
  path: () => string;
  // biome-ignore lint/suspicious/noExplicitAny: each answer has its own shape.
  ids: (body: any) => string[];
  /** The answer's own count of them, where it has one. */
  // biome-ignore lint/suspicious/noExplicitAny: each answer has its own shape.
  count?: (body: any) => number;
}

// biome-ignore lint/suspicious/noExplicitAny: each answer has its own shape.
const idsOf = (list: any[] | undefined) => (list ?? []).map((item) => String(item.id));

/** Lists, pickers and pages' data for each kind (the console's pages read these). */
const SURFACES: Record<Kind, Surface[]> = {
  project: [
    {
      name: "GET /projects (Projects page, switcher)",
      path: () => "/projects",
      ids: (body) => idsOf(body.projects),
      count: (body) => body.total ?? body.projects.length,
    },
    {
      name: "GET /projects?q= (search)",
      path: () => "/projects?q=web",
      ids: (body) => idsOf(body.projects),
    },
    {
      name: "GET /deployments (Deployments page)",
      path: () => "/deployments",
      ids: (body) => body.deployments.map((item: { project: { id: string } }) => item.project.id),
      count: (body) => body.total,
    },
    {
      name: "GET /deployments?search= (search)",
      path: () => "/deployments?search=web",
      ids: (body) => body.deployments.map((item: { project: { id: string } }) => item.project.id),
      count: (body) => body.total,
    },
    {
      name: "GET /deployments/recent (the bell)",
      path: () => "/deployments/recent",
      ids: (body) =>
        (body.deployments ?? body.items ?? []).map(
          (item: { projectId?: string; project?: { id: string } }) =>
            item.projectId ?? item.project?.id,
        ),
    },
    {
      name: "GET /domains/hostnames (Domains page)",
      path: () => "/domains/hostnames",
      ids: (body) =>
        body.hostnames.map((item: { service?: { projectId?: string } | null; hostname: string }) =>
          item.hostname.startsWith("alpha") ? given.project : hidden.project,
        ),
    },
    {
      name: "GET /domains/defaults (environment picker)",
      path: () => "/domains/defaults",
      ids: (body) => body.defaults.map((item: { projectId: string }) => item.projectId),
    },
  ],
  server: [
    {
      name: "GET /servers (Servers page, Monitoring)",
      path: () => "/servers",
      ids: (body) => idsOf(body.servers),
      count: (body) => body.total ?? body.servers.length,
    },
    {
      name: "GET /servers/targets (server picker)",
      path: () => "/servers/targets",
      ids: (body) => idsOf(body.targets).filter((id) => id !== "host"),
    },
  ],
  git_account: [
    {
      name: "GET /git-providers (Git page, account picker)",
      path: () => "/git-providers",
      ids: (body) => idsOf(body.providers),
    },
  ],
  backup_destination: [
    {
      name: "GET /backup-destinations (Settings → Backups)",
      path: () => "/backup-destinations",
      ids: (body) => idsOf(body.destinations),
      count: (body) => body.total ?? body.destinations.length,
    },
    {
      name: "GET /services/:id/backups (destination picker)",
      path: () => `/services/${alphaService}/backups`,
      ids: (body) => idsOf(body.destinations),
    },
  ],
  notification_channel: [
    {
      name: "GET /notification-channels (Settings → Channels)",
      path: () => "/notification-channels",
      ids: (body) => idsOf(body.channels),
      count: (body) => body.total,
    },
  ],
  dns_zone: [
    {
      name: "GET /domains/zones (Domains page, DNS zones)",
      path: () => "/domains/zones",
      ids: (body) => idsOf(body.zones),
    },
    {
      name: "GET /domains/defaults (zone picker)",
      path: () => "/domains/defaults",
      ids: (body) =>
        body.options
          .map((option: { value: string }) => option.value)
          .filter((value: string) => value !== "platform" && value !== "none"),
    },
  ],
  ssh_key: [
    {
      name: "GET /ssh-keys (Settings → SSH keys, key picker)",
      path: () => "/ssh-keys",
      ids: (body) => idsOf(body.keys),
    },
  ],
};

/** Each kind's own address, and the words its 404 uses. */
const BY_ID: Record<Kind, { path: (id: string) => string; word: string }> = {
  project: { path: (id) => `/projects/${id}`, word: "project" },
  server: { path: (id) => `/servers/${id}`, word: "server" },
  git_account: { path: (id) => `/git-providers/${id}`, word: "" },
  backup_destination: { path: (id) => `/backup-destinations/${id}`, word: "destination" },
  notification_channel: { path: (id) => `/notification-channels/${id}`, word: "" },
  dns_zone: { path: (id) => `/domains/zones/${id}`, word: "DNS zone" },
  ssh_key: { path: (id) => `/ssh-keys/${id}`, word: "SSH key" },
};

const unique = (ids: string[]) => [...new Set(ids.filter(Boolean))].sort();

describe("a member given one of each kind sees and uses exactly that one (32.13)", () => {
  for (const kind of KINDS) {
    for (const surface of SURFACES[kind]) {
      test(`${kind}: ${surface.name}`, async () => {
        const reply = await as(member, surface.path());
        expect(reply.status).toBe(200);
        const ids = unique(surface.ids(reply.body));
        expect(ids).toEqual([given[kind]]);
        if (surface.count) expect(surface.count(reply.body)).toBe(surface.ids(reply.body).length);
        expect(JSON.stringify(reply.body)).not.toMatch(HIDDEN);
      });
    }

    test(`${kind}: its own address answers for the given one, 404 for the other`, async () => {
      const mine = await as(member, BY_ID[kind].path(given[kind]));
      expect(mine.status).toBe(200);
      const other = await as(member, BY_ID[kind].path(hidden[kind]));
      expect(other.status).toBe(404);
      expect(other.body.error.code).toBe("not_found");
      if (BY_ID[kind].word) {
        expect(other.body.error.message).toBe(
          `This ${BY_ID[kind].word} doesn't exist in this workspace, or you don't have access to it.`,
        );
      }
      expect(JSON.stringify(other.body)).not.toMatch(HIDDEN);
    });
  }
});

describe("a member's deploys, services and environments by address (32.13)", () => {
  test("their service's deploy answers; the other's is 404 and unnamed", async () => {
    expect((await as(member, `/deployments/${alphaDeployment}`)).status).toBe(200);
    const other = await as(member, `/deployments/${zuluDeployment}`);
    expect(other.status).toBe(404);
    expect(JSON.stringify(other.body)).not.toMatch(HIDDEN);
    expect((await as(member, `/services/${alphaService}`)).status).toBe(200);
    expect((await as(member, `/services/${zuluService}`)).status).toBe(404);
    expect((await as(member, `/environments/${zuluEnv}/services`)).status).toBe(404);
  });
});

describe("a new member starts with nothing (32.13)", () => {
  for (const kind of KINDS) {
    for (const surface of SURFACES[kind]) {
      test(`${kind}: ${surface.name} is empty`, async () => {
        const reply = await as(fresh, surface.path());
        if (reply.status === 200) {
          expect(unique(surface.ids(reply.body))).toEqual([]);
          if (surface.count) expect(surface.count(reply.body)).toBe(0);
        } else {
          // A page they have nothing on may refuse instead, never naming anything.
          expect([403, 404]).toContain(reply.status);
        }
        expect(JSON.stringify(reply.body)).not.toMatch(/zulu|alpha/i);
      });
    }

    test(`${kind}: both addresses answer 404`, async () => {
      for (const id of [given[kind], hidden[kind]]) {
        const reply = await as(fresh, BY_ID[kind].path(id));
        expect(reply.status).toBe(404);
        expect(JSON.stringify(reply.body)).not.toMatch(/zulu|alpha/i);
      }
    });
  }

  test("the sidebar hides everything with nothing in it", async () => {
    const can = (await as(fresh, "/workspace")).body.can;
    expect(can).toMatchObject({
      projects: true, // "Create projects": they may add one
      deployments: false,
      analytics: false,
      servers: true, // "Add and remove servers"
      domains: true, // "Manage certificates" and "Manage DNS"
      backups: true, // "Add and remove backup destinations"
      channels: true, // "Manage notification channels"
    });
    const bare = await addMember(h, owner, "ben@example.com", { capabilities: [] });
    expect((await bare.get("/workspace")).body.can).toMatchObject({
      projects: false,
      deployments: false,
      tasks: false,
      analytics: false,
      servers: false,
      domains: false,
      backups: false,
      channels: false,
    });
  });
});

describe("owners and admins see everything (32.13)", () => {
  for (const kind of KINDS) {
    for (const surface of SURFACES[kind]) {
      test(`${kind}: ${surface.name} lists both`, async () => {
        for (const browser of [owner, admin]) {
          const reply = await browser.get(surface.path());
          expect(reply.status).toBe(200);
          expect(unique(surface.ids(reply.body))).toEqual(unique([given[kind], hidden[kind]]));
        }
      });
    }
    test(`${kind}: both addresses answer`, async () => {
      for (const browser of [owner, admin]) {
        for (const id of [given[kind], hidden[kind]]) {
          expect((await browser.get(BY_ID[kind].path(id))).status).toBe(200);
        }
      }
    });
  }

  test("the sidebar shows every item", async () => {
    for (const browser of [owner, admin]) {
      expect((await browser.get("/workspace")).body.can).toMatchObject({
        projects: true,
        deployments: true,
        analytics: true,
        servers: true,
        domains: true,
        backups: true,
        channels: true,
      });
    }
  });
});

describe("what is given keeps working on what wasn't, never named (32.13)", () => {
  test("a server they see that signs in with a key they weren't given", async () => {
    await h.test.db
      .updateTable("server")
      .set({ ssh_key_id: hidden.ssh_key })
      .where("id", "=", given.server)
      .execute();
    try {
      const view = (await as(member, `/servers/${given.server}`)).body.server;
      expect(view.sshKey).toMatchObject({ id: hidden.ssh_key, name: "Another SSH key" });
      // Nothing new is placed on it: a new server can't pick it, and isn't told it exists.
      const refused = await member.post("/servers", {
        name: "Mine",
        sshKeyId: hidden.ssh_key,
        address: "198.51.100.49",
        sshUser: "root",
      });
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).not.toMatch(HIDDEN);
    } finally {
      await h.test.db
        .updateTable("server")
        .set({ ssh_key_id: given.ssh_key })
        .where("id", "=", given.server)
        .execute();
    }
  });

  test("their service's schedule that backs up to a destination they weren't given", async () => {
    // The owner made it; Redis backs up a volume.
    await h.test.db
      .insertInto("backup_schedule")
      .values({
        workspace_id: workspaceId,
        service_id: alphaService,
        destination_id: hidden.backup_destination,
        kind: "volume",
        database_name: null,
        volume_name: "data",
        inner_service: null,
        folder: "nightly",
        cron: "0 3 * * *",
        keep: 7,
        created_by: ownerId,
      })
      .execute();
    try {
      const panel = (await as(member, `/services/${alphaService}/backups`)).body;
      expect(JSON.stringify(panel.schedules)).toContain("Another destination");
      // Their schedule stays listed; choosing that destination for a new one is refused.
      const another = await member.post(`/services/${alphaService}/backup-schedules`, {
        destinationId: hidden.backup_destination,
        folder: "again",
        volume: "data",
        cron: "0 4 * * *",
      });
      expect(another.status).toBe(400);
      expect(another.body.error.fields).toEqual({
        destinationId: "Pick a destination from the list.",
      });
      expect(idsOf(panel.destinations)).toEqual([given.backup_destination]);
      expect(JSON.stringify(panel)).not.toMatch(HIDDEN);
    } finally {
      await h.test.db
        .deleteFrom("backup_schedule")
        .where("service_id", "=", alphaService)
        .execute();
    }
  });

  test("an environment whose saved default zone they weren't given", async () => {
    await owner.put(`/domains/defaults/${alphaEnv}`, { source: hidden.dns_zone, prefix: "" });
    try {
      const defaults = (await as(member, "/domains/defaults")).body.defaults;
      const row = defaults.find(
        (item: { environmentId: string }) => item.environmentId === alphaEnv,
      );
      expect(row.sourceLabel).toBe("Another DNS zone");
    } finally {
      await owner.put(`/domains/defaults/${alphaEnv}`, { source: given.dns_zone, prefix: "" });
    }
  });
});

describe("Analytics counts only their services' requests (32.13)", () => {
  test("the member's totals, top hosts and table hold only Alpha's requests", async () => {
    const page = (await as(member, "/analytics?range=24h")).body;
    expect(page.stats.requests).toBe(1);
    expect(page.hosts.map((item: { host: string }) => item.host)).toEqual(["alphaweb.example.org"]);
    expect(page.can.manage).toBe(false);
    expect(page.source.sizeBytes).toBeNull();
    expect(JSON.stringify(page)).not.toMatch(HIDDEN);
    expect((await as(member, "/analytics/settings")).status).toBe(403);
    expect((await member.post("/analytics/delete-all", {})).status).toBe(403);
  });

  test("an instance administrator sees every request", async () => {
    const page = (await owner.get("/analytics?range=24h")).body;
    expect(page.stats.requests).toBe(3);
    expect(page.can.manage).toBe(true);
  });

  test("with See Analytics and no service there is nothing; without it, no Analytics", async () => {
    const empty = (await as(fresh, "/analytics?range=24h")).body;
    expect(empty.stats.requests).toBe(0);
    expect(empty.hosts).toEqual([]);
    const without = await addMember(h, owner, "cy@example.com", {
      capabilities: ["services.create"],
      scope: { projectIds: [given.project] },
    });
    expect((await without.get("/analytics?range=24h")).status).toBe(403);
    expect((await without.get("/workspace")).body.can.analytics).toBe(false);
  });
});

describe("the sidebar shows what the member was given (32.13)", () => {
  test("every item with something in it is shown", async () => {
    expect((await as(member, "/workspace")).body.can).toMatchObject({
      projects: true,
      deployments: true,
      analytics: true,
      servers: true,
      domains: true,
      backups: true,
      channels: true,
    });
  });
});

describe("GET /workspace/access/things: what the access dialogs list (32.13)", () => {
  const thingIds = (body: Record<string, { id: string }[]>) => ({
    backup_destination: idsOf(body.backupDestinations).sort(),
    notification_channel: idsOf(body.notificationChannels).sort(),
    dns_zone: idsOf(body.dnsZones).sort(),
    ssh_key: idsOf(body.sshKeys).sort(),
  });
  const both = () => ({
    backup_destination: unique([given.backup_destination, hidden.backup_destination]),
    notification_channel: unique([given.notification_channel, hidden.notification_channel]),
    dns_zone: unique([given.dns_zone, hidden.dns_zone]),
    ssh_key: unique([given.ssh_key, hidden.ssh_key]),
  });

  test("owners and admins get every one of each kind, with a detail", async () => {
    for (const browser of [owner, admin]) {
      const reply = await browser.get("/workspace/access/things");
      expect(reply.status).toBe(200);
      expect(thingIds(reply.body)).toEqual(both());
    }
    const body = (await owner.get("/workspace/access/things")).body;
    expect(body.backupDestinations[0]).toEqual({
      id: given.backup_destination,
      name: "Alphadest",
      detail: "MinIO · alphadest-bucket",
    });
    expect(body.sshKeys[0]).toMatchObject({ name: "Alphakey", detail: "Ed25519" });
  });

  test("refused for a member, even one given everything", async () => {
    const reply = await member.get("/workspace/access/things");
    expect(reply.status).toBe(403);
    expect(JSON.stringify(reply.body)).not.toMatch(HIDDEN);
  });

  test("another workspace's things are never listed", async () => {
    const created = await owner.post("/workspaces", { name: "Side" });
    expect(created.status).toBe(201);
    const side = created.body.workspace.id as string;
    await h.test.db
      .insertInto("backup_destination")
      .values({
        workspace_id: side,
        name: "Elsewhere",
        provider: "minio",
        endpoint: "https://elsewhere.example.com",
        bucket: "elsewhere",
        region: "us-east-1",
        keys_sealed: "nzs1.x",
      })
      .execute();
    const reply = await owner.get("/workspace/access/things");
    expect(thingIds(reply.body)).toEqual(both());
    expect(JSON.stringify(reply.body)).not.toContain("Elsewhere");
  });
});

describe("no answer the member was sent names anything they weren't given", () => {
  test("Zulu never appears", () => {
    expect(seen.length).toBeGreaterThan(40);
    for (const body of seen) expect(body).not.toMatch(HIDDEN);
  });
});

/**
 * Spec 32.23a on the side paths: what the member was given sits beside what they weren't, on a
 * server, in a run, behind a destination; text written once for every reader names none of the
 * Zulu things to them, and no id of a Zulu server reaches them. Runs last: it adds to the world.
 */
describe("the side paths name nothing beside what was given (32.23a)", () => {
  const offline = (server: string) =>
    `The runner on "${server}" isn't connected, so Nearzero can't reach that server right now.`;
  /** Alphafar: the member's, on Zulusrv. Zuluport: not theirs, on Alphasrv. Alphaapp: theirs. */
  const extra: Record<string, string> = {};

  beforeAll(async () => {
    const add = async (env: string, name: string, kind: string, serverId: string) =>
      (
        await makeService(owner, env, {
          kind,
          name,
          serverId,
          ...(kind === "application"
            ? { settings: { image: "nginx:alpine", servicePort: 80 } }
            : {}),
        })
      ).service.id as string;
    extra.alphafar = await add(alphaEnv, "alphafar", "redis", hidden.server);
    extra.alphaapp = await add(alphaEnv, "alphaapp", "application", given.server);
    extra.zuluport = await add(zuluEnv, "zuluport", "application", given.server);
  });

  async function backupRun(
    serviceId: string,
    name: string,
    destinationId: string,
    destinationName: string,
    error: string,
    log: string,
  ): Promise<string> {
    const row = await h.test.db
      .insertInto("backup_run")
      .values({
        workspace_id: workspaceId,
        schedule_id: null,
        service_id: serviceId,
        operation: "backup",
        kind: "volume",
        service_kind: "redis",
        service_name: name,
        app_name: `${name}-x`,
        project_name: "Alphaproj",
        environment_name: "development",
        server_id: null,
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
        log_lines: 1,
        log_bytes: log.length,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await h.test.db
      .insertInto("backup_run_log")
      .values({ run_id: row.id, seq: 1, text: log })
      .execute();
    return row.id;
  }

  test("a port another service on their server publishes: saved and deployed", async () => {
    const conflict = (name: string) =>
      `Port 8080/TCP is already published by "${name}" on this server. Pick another port.`;
    expect(
      (
        await owner.put(`/services/${extra.zuluport}/ports`, {
          ports: [{ publishedPort: 8080, containerPort: 80 }],
        })
      ).status,
    ).toBe(200);
    const refused = await member.put(`/services/${extra.alphaapp}/ports`, {
      ports: [{ publishedPort: 8080, containerPort: 80 }],
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(conflict("another service"));
    seen.push(JSON.stringify(refused.body));
    // A deploy that found it stored the name, as every deploy before 32.23a did.
    const failed = await h.test.db
      .insertInto("deployment")
      .values({
        workspace_id: workspaceId,
        service_id: extra.alphaapp as string,
        project_id: given.project,
        environment_id: alphaEnv,
        service_kind: "application",
        service_name: "alphaapp",
        app_name: "alphaapp-x",
        project_name: "Alphaproj",
        environment_name: "development",
        server_id: given.server,
        server_name: "Alphasrv",
        trigger: "manual",
        status: "failed",
        error: conflict("zuluport"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const one = (await as(member, `/deployments/${failed.id}`)).body.deployment;
    expect(one.error).toBe(conflict("another service"));
    const listed = (await as(member, `/services/${extra.alphaapp}/deployments`)).body;
    expect(listed.deployments[0].error).toBe(conflict("another service"));
    for (const body of [one, listed]) expect(JSON.stringify(body)).not.toMatch(HIDDEN);
    expect((await owner.get(`/deployments/${failed.id}`)).body.deployment.error).toBe(
      conflict("zuluport"),
    );
  });

  test("their service on a server they weren't given: no id of it, and runs that don't name it", async () => {
    const service = (await as(member, `/services/${extra.alphafar}`)).body.service;
    expect(service.serverId).toBeNull();
    const list = (await as(member, `/environments/${alphaEnv}/services`)).body.services;
    expect(list.find((item: { id: string }) => item.id === extra.alphafar).serverId).toBeNull();
    const plan = await member.post(`/environments/${alphaEnv}/services/delete-plan`, {
      serviceIds: [extra.alphafar],
    });
    seen.push(JSON.stringify(plan.body));
    expect(plan.body.plan.services[0].serverId).toBeNull();
    for (const body of [service, list, plan.body]) {
      expect(JSON.stringify(body)).not.toContain(hidden.server);
    }

    const backup = await backupRun(
      extra.alphafar as string,
      "alphafar",
      given.backup_destination,
      "Alphadest",
      offline("Zulusrv"),
      `Backup failed: ${offline("Zulusrv")}\n`,
    );
    const run = (await as(member, `/backup-runs/${backup}`)).body.run;
    expect(run.error).toBe(offline("another server"));
    expect((await as(member, `/backup-runs/${backup}/log`)).body.text).toContain(
      offline("another server"),
    );
    await as(member, `/services/${extra.alphafar}/backup-runs`);

    const task = await h.test.db
      .insertInto("task")
      .values({
        workspace_id: workspaceId,
        name: "nightly",
        place: "container",
        service_id: extra.alphaapp as string,
        shell: "sh",
        cron: "0 3 * * *",
        time_zone: "UTC",
        script: "echo hi",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const taskRun = await h.test.db
      .insertInto("task_run")
      .values({
        task_id: task.id,
        trigger: "manual",
        status: "failed",
        error: `A port "zuluport" holds: ${offline("Zulusrv")}`,
        log: `${offline("Zulusrv")}\n`,
        finished_at: new Date(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const read = (await as(member, `/task-runs/${taskRun.id}`)).body.run;
    expect(read.error).toBe(`A port "another service" holds: ${offline("another server")}`);
    await as(member, `/tasks/${task.id}/runs`);
    await as(member, `/tasks/${task.id}/review`);
    for (const body of seen.slice(-8)) expect(body).not.toMatch(HIDDEN);
  });

  test("their service's backup to a destination they weren't given: no name, bucket or endpoint", async () => {
    const backup = await backupRun(
      alphaService,
      "alphaweb",
      hidden.backup_destination,
      "Zuludest",
      'Uploading data.tar.gz failed: Put "https://zuludest.example.com/zuludest-bucket/data.tar.gz": EOF',
      [
        "Destination: Zuludest (bucket zuludest-bucket), file alphaweb/data.tar.gz",
        'ERROR : Put "https://zuludest-bucket.zuludest.example.com/alphaweb/data.tar.gz": dial tcp: lookup zuludest.example.com: no such host',
        "",
      ].join("\n"),
    );
    const run = (await as(member, `/backup-runs/${backup}`)).body.run;
    expect(run.destination.name).toBe("Another destination");
    const log = (await as(member, `/backup-runs/${backup}/log`)).body.text as string;
    expect(log).toContain("lookup another destination: no such host");
    await as(member, `/services/${alphaService}/backup-runs`);
    for (const body of seen.slice(-3)) expect(body).not.toMatch(HIDDEN);
  });

  test("a server's removal they follow lists and counts only their services", async () => {
    // Removing Alphasrv: alphaweb and alphaapp are theirs, zuluport isn't.
    const started = await owner.delete(`/servers/${given.server}?deleteServices=true`);
    expect(started.status).toBe(202);
    const removal = (await as(member, `/servers/${given.server}/removal`)).body.removal;
    expect(removal.items.map((item: { name: string }) => item.name).sort()).toEqual([
      "alphaapp",
      "alphaweb",
    ]);
    expect(removal.counts.waiting).toBe(2);
    expect(JSON.stringify(removal)).not.toMatch(HIDDEN);
    const all = (await owner.get(`/servers/${given.server}/removal`)).body.removal;
    expect(all.counts.waiting).toBe(3);
  });
});
