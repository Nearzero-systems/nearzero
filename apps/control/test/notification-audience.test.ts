import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { emitBackupEvent } from "../src/backups/events.ts";
import { accessOfPerson } from "../src/backups/volumes.ts";
import { migrate } from "../src/db/migrate.ts";
import { silentLogger } from "../src/log.ts";
import { PERSON_LEFT_REASON } from "../src/notifications/audience.ts";
import { dispatchNotifications, fanOut } from "../src/notifications/dispatcher.ts";
import { emitDeployEvent, recordStart } from "../src/notifications/emit.ts";
import { recordEvent } from "../src/notifications/outbox.ts";
import { setNotificationTransport } from "../src/notifications/transport.ts";
import { defaultObjects } from "../src/services.ts";
import { whileLocked } from "./support/at-once.ts";
import { createTestDatabase, MIGRATIONS_DIR, type TestDatabase } from "./support/database.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";
import {
  addMember,
  addServer,
  giveAccess,
  makeProject,
  makeService,
  type Scope,
} from "./support/projects.ts";

/**
 * Spec 32.23a, "Notification channels deliver only what their person may see": a channel's
 * person is whoever last set where it sends; an event reaches the channel only when that person
 * may see what it is about, and its text then passes through their redaction. Every case puts a
 * hidden thing beside a given one: a hidden service on a given server, a given service on a
 * hidden server, a given service's backup to a destination not given, a given server beside a
 * hidden one. Owners and admins get everything.
 */

setDefaultTimeout(120_000);

let h: Harness;
let owner: Browser;
let member: Browser;
let workspaceId = "";
let ownerId = "";
let memberId = "";
const ids: Record<string, string> = {};

// biome-ignore lint/suspicious/noExplicitAny: tests read whatever JSON was posted.
type Body = Record<string, any>;
/** What the channels posted, by the host name of the address each was given. */
const sent: { host: string; body: Body }[] = [];

function to(host: string): Body[] {
  return sent.filter((item) => item.host === host).map((item) => item.body);
}

const MEMBER_CAPABILITIES = ["notifications.manage"] as const;
const MEMBER_SCOPE: Scope = {};

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects: defaultObjects() } });
  // Every channel's address is public-looking and answers 200; the post is recorded by its name.
  setNotificationTransport(h.services, {
    http: async (input, init) => {
      const url = new URL(String(input));
      const host = new Headers(init?.headers).get("host") ?? url.host;
      sent.push({ host, body: JSON.parse(String(init?.body ?? "{}")) as Body });
      return new Response("ok", { status: 200 });
    },
    resolve: async () => ["34.120.0.10"],
    retryDelaysMs: [0, 0, 0],
  });
}, 300_000);

afterAll(async () => {
  h.services.runners.stop();
  await h.drop();
}, 300_000);

beforeEach(async () => {
  await h.reset();
  await sql`truncate notification_outbox, notification_channel, control_plane_start, project, server, deployment cascade`.execute(
    h.test.db,
  );
  sent.length = 0;
  owner = await setUpNamedOwner(h);
  workspaceId = (await owner.get("/workspace")).body.workspace.id;
  ownerId = await personIdOf(h, "owner@example.com");
  ids.alphaSrv = await addServer(h, owner, "Alphasrv");
  ids.zuluSrv = await addServer(h, owner, "Zulusrv");
  const alpha = await makeProject(owner, "Alphaproj");
  const zulu = await makeProject(owner, "Zuluproj");
  ids.alphaProject = alpha.projectId;
  ids.alphaEnv = alpha.environments.development as string;
  ids.zuluProject = zulu.projectId;
  ids.zuluEnv = zulu.environments.development as string;
  ids.alphaweb = (
    await makeService(owner, ids.alphaEnv, {
      kind: "redis",
      name: "alphaweb",
      serverId: ids.alphaSrv,
    })
  ).service.id;
  // A service the member isn't given, on the server they are given.
  ids.zuluweb = (
    await makeService(owner, ids.zuluEnv, {
      kind: "redis",
      name: "zuluweb",
      serverId: ids.alphaSrv,
    })
  ).service.id;
  MEMBER_SCOPE.projectIds = [ids.alphaProject];
  MEMBER_SCOPE.serverIds = [ids.alphaSrv];
  member = await addMember(h, owner, "mia@example.com", {
    capabilities: [...MEMBER_CAPABILITIES],
    scope: MEMBER_SCOPE,
  });
  memberId = await personIdOf(h, "mia@example.com");
});

async function channel(browser: Browser, name: string, host: string, events: string[]) {
  const reply = await browser.post("/notification-channels", {
    name,
    type: "webhook",
    fields: { url: `https://${host}/hook` },
    events,
  });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  return reply.body.channel.id as string;
}

/** A failed deploy of a service, on a server, with the engine's failure line. */
async function failedDeploy(
  service: "alphaweb" | "zuluweb",
  server: "alphaSrv" | "zuluSrv",
  error: string,
): Promise<void> {
  const alpha = service === "alphaweb";
  const row = await h.test.db
    .insertInto("deployment")
    .values({
      workspace_id: workspaceId,
      service_id: ids[service] as string,
      project_id: alpha ? ids.alphaProject : ids.zuluProject,
      environment_id: alpha ? ids.alphaEnv : ids.zuluEnv,
      service_kind: "redis",
      service_name: service,
      app_name: `${service}-x1`,
      project_name: alpha ? "Alphaproj" : "Zuluproj",
      environment_name: "development",
      server_id: ids[server] as string,
      server_name: server === "alphaSrv" ? "Alphasrv" : "Zulusrv",
      trigger: "manual",
      status: "failed",
      error,
      finished_at: new Date(),
    } as never)
    .returning("id")
    .executeTakeFirstOrThrow();
  await emitDeployEvent(h.test.db, silentLogger, (row as { id: string }).id);
}

const dispatch = () => dispatchNotifications(h.services, silentLogger);

describe("a channel sends only what its person may see (spec 32.23a)", () => {
  test("a member's own channel gets their service's failed deploy only, with the hidden server unnamed; the owner's and an admin's get both", async () => {
    await channel(owner, "Ops", "ops.example.com", ["deploy.failed"]);
    await channel(member, "Mine", "mia.example.com", ["deploy.failed"]);
    const admin = await addMember(h, owner, "ada@example.com", { role: "admin" });
    await channel(admin, "Admins", "admins.example.com", ["deploy.failed"]);
    // Hidden: zuluweb, on the server the member was given.
    await failedDeploy("zuluweb", "alphaSrv", "zuluweb's container exited with code 1.");
    // Given: alphaweb, on a server they weren't given; the failure line names it.
    await failedDeploy("alphaweb", "zuluSrv", 'The runner on "Zulusrv" isn\'t connected.');
    expect(await dispatch()).toMatchObject({ fannedOut: 2, sent: 5, failed: 0 });

    const mine = to("mia.example.com");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      event: "deploy.failed",
      headline: "Deploy failed: alphaweb",
      summary: 'The runner on "another server" isn\'t connected.',
      data: { service: { name: "alphaweb" } },
    });
    expect(JSON.stringify(mine)).not.toContain("Zulusrv");
    expect(JSON.stringify(mine)).not.toContain("zuluweb");
    expect(JSON.stringify(mine)).not.toContain(ids.zuluweb);

    for (const host of ["ops.example.com", "admins.example.com"]) {
      const all = to(host);
      expect(all.map((body) => body.headline).sort()).toEqual([
        "Deploy failed: alphaweb",
        "Deploy failed: zuluweb",
      ]);
      expect(JSON.stringify(all)).toContain("Zulusrv");
    }
  });

  test("repointing a channel someone else set narrows it to the new person; renaming it doesn't", async () => {
    const team = await channel(owner, "Team", "team.example.com", ["deploy.failed"]);
    await giveAccess(h, owner, "mia@example.com", {
      capabilities: [...MEMBER_CAPABILITIES],
      scope: { ...MEMBER_SCOPE, notificationChannelIds: [team] },
    });
    // Its name: still the owner's channel, which gets everything.
    expect((await member.patch(`/notification-channels/${team}`, { name: "Team 2" })).status).toBe(
      200,
    );
    await failedDeploy("zuluweb", "alphaSrv", "boom");
    await dispatch();
    expect(to("team.example.com")).toHaveLength(1);

    // Where it sends: now the member's, so only what they may see.
    const moved = await member.patch(`/notification-channels/${team}`, {
      fields: { url: "https://mia-owned.example.com/hook" },
    });
    expect(moved.status).toBe(200);
    const row = await h.test.db
      .selectFrom("notification_channel")
      .select(["sends_for", "created_by"])
      .where("id", "=", team)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ sends_for: memberId, created_by: ownerId });
    await failedDeploy("zuluweb", "alphaSrv", "boom again");
    await failedDeploy("alphaweb", "alphaSrv", "alphaweb's container exited with code 1.");
    await dispatch();
    expect(to("mia-owned.example.com").map((body) => body.headline)).toEqual([
      "Deploy failed: alphaweb",
    ]);

    // The owner pointing it back makes it theirs again.
    await owner.patch(`/notification-channels/${team}`, {
      fields: { url: "https://team.example.com/hook" },
    });
    await failedDeploy("zuluweb", "alphaSrv", "boom a third time");
    await dispatch();
    expect(to("team.example.com")).toHaveLength(2);
  });

  test("changing a channel's events never changes its person, whoever does it: the owner's channel keeps sending what the owner may see (32.28f)", async () => {
    // The owner's ntfy channel, for successful deploys; its topic shows to whoever is given it.
    const alerts = (
      await owner.post("/notification-channels", {
        name: "Alerts",
        type: "ntfy",
        fields: { serverUrl: "https://ntfy.example.com", topic: "ops-alerts" },
        events: ["deploy.succeeded"],
      })
    ).body.channel.id as string;
    await giveAccess(h, owner, "mia@example.com", {
      capabilities: [...MEMBER_CAPABILITIES],
      scope: { ...MEMBER_SCOPE, notificationChannelIds: [alerts] },
    });
    const shown = await member.get(`/notification-channels/${alerts}`);
    expect(shown.body.channel.settings.topic).toBe("ops-alerts");
    expect(shown.body.channel.sendsFor).toEqual({ you: false, name: "Olivia Owner", left: false });

    // Mia widens its events, as the console saves them: its name, its fields as they are, and
    // the events.
    const widened = await member.patch(`/notification-channels/${alerts}`, {
      name: "Alerts",
      fields: { serverUrl: "https://ntfy.example.com", topic: "ops-alerts", priority: 3 },
      events: ["deploy.succeeded", "deploy.failed"],
    });
    expect(widened.status).toBe(200);
    expect(widened.body.channel.events).toEqual(["deploy.succeeded", "deploy.failed"]);
    expect(widened.body.channel.sendsFor).toEqual({
      you: false,
      name: "Olivia Owner",
      left: false,
    });
    const row = await h.test.db
      .selectFrom("notification_channel")
      .select(["sends_for", "created_by"])
      .where("id", "=", alerts)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ sends_for: ownerId, created_by: ownerId });

    // Still the owner's topic, so it gets what the owner may see: the hidden service too. Mia
    // gets nothing of it through Nearzero: the topic is the owner's.
    await failedDeploy("zuluweb", "alphaSrv", "zuluweb's container exited with code 1.");
    await failedDeploy("alphaweb", "alphaSrv", "alphaweb's container exited with code 1.");
    await dispatch();
    expect(to("ntfy.example.com").map((body) => body.title)).toEqual([
      "Deploy failed: zuluweb",
      "Deploy failed: alphaweb",
    ]);
    const seen = await member.get(`/notification-channels/${alerts}`);
    expect(JSON.stringify(seen.body)).not.toMatch(/zulu/i);

    // Pointing it at another topic is what makes it Mia's.
    const moved = await member.patch(`/notification-channels/${alerts}`, {
      fields: { serverUrl: "https://ntfy.example.com", topic: "mia-alerts" },
    });
    expect(moved.body.channel.sendsFor).toEqual({ you: true, name: "Mia Member", left: false });
    await failedDeploy("zuluweb", "alphaSrv", "zuluweb failed again");
    await failedDeploy("alphaweb", "alphaSrv", "alphaweb failed again");
    await dispatch();
    expect(to("ntfy.example.com").map((body) => body.title)).toEqual([
      "Deploy failed: zuluweb",
      "Deploy failed: alphaweb",
      "Deploy failed: alphaweb",
    ]);
  });

  test("only a real change of where it sends repoints a channel: the same secret typed again keeps its person, its internal-address setting and its last failure (32.28f)", async () => {
    const team = (
      await owner.post("/notification-channels", {
        name: "Team",
        type: "slack",
        fields: { webhookUrl: "https://hooks.slack.example/services/T1/B1/owner", channel: "" },
        events: ["deploy.failed"],
      })
    ).body.channel.id as string;
    await giveAccess(h, owner, "mia@example.com", {
      capabilities: [...MEMBER_CAPABILITIES],
      scope: { ...MEMBER_SCOPE, notificationChannelIds: [team] },
    });
    // An instance administrator set it, so it may reach internal addresses; it failed lately.
    await h.test.db
      .updateTable("notification_channel")
      .set({
        internal_allowed: true,
        last_failure: "Slack answered 500",
        last_failure_at: new Date(),
      })
      .where("id", "=", team)
      .execute();
    const state = () =>
      h.test.db
        .selectFrom("notification_channel")
        .select(["sends_for", "internal_allowed", "last_failure", "name", "events"])
        .where("id", "=", team)
        .executeTakeFirstOrThrow();

    // Mia saves it with the same webhook URL typed again, a new name and other events.
    const same = await member.patch(`/notification-channels/${team}`, {
      name: "Team alerts",
      fields: { webhookUrl: "https://hooks.slack.example/services/T1/B1/owner", channel: "" },
      events: ["deploy.failed", "deploy.succeeded"],
    });
    expect(same.status).toBe(200);
    expect(same.body.channel.lastFailure).toBe("Last delivery failed: Slack answered 500");
    expect(await state()).toEqual({
      sends_for: ownerId,
      internal_allowed: true,
      last_failure: "Slack answered 500",
      name: "Team alerts",
      events: ["deploy.failed", "deploy.succeeded"],
    });
    // Leaving the secret blank is the same.
    await member.patch(`/notification-channels/${team}`, {
      fields: { webhookUrl: "", channel: "" },
    });
    expect((await state()).sends_for).toBe(ownerId);

    // Another webhook URL repoints it: Mia's now, a clean slate, and no internal addresses.
    const moved = await member.patch(`/notification-channels/${team}`, {
      fields: { webhookUrl: "https://hooks.slack.example/services/T1/B1/mia", channel: "" },
    });
    expect(moved.status).toBe(200);
    expect(await state()).toMatchObject({
      sends_for: memberId,
      internal_allowed: false,
      last_failure: null,
    });
    // Its channel is where it sends too.
    await owner.patch(`/notification-channels/${team}`, {
      fields: { webhookUrl: "", channel: "#ops" },
    });
    expect((await state()).sends_for).toBe(ownerId);
  });

  test("two saves at once can't mix a repoint with old settings: the one that lands second is refused (32.29c)", async () => {
    const mine = await channel(member, "Mine", "mia.example.com", ["deploy.failed"]);
    const path = `/notification-channels/${mine}`;
    // Mia points it elsewhere while the owner, from the dialog opened before, renames it: the
    // dialog sends every field as it was read.
    const [repoint, rename] = await whileLocked(h.test.db, "notification_channel", mine, () => [
      member.patch(path, {
        name: "Mine",
        fields: { url: "https://mia-new.example.com/hook" },
        events: ["deploy.failed"],
      }),
      owner.patch(path, {
        name: "Mine, renamed",
        fields: { url: "https://mia.example.com/hook" },
        events: ["deploy.failed"],
      }),
    ]);
    expect([repoint?.status, rename?.status].sort()).toEqual([200, 409]);
    const lost = repoint?.status === 409 ? repoint : rename;
    expect(lost?.body.error.message).toBe(
      "This channel changed while you were editing it. Reopen it and try again.",
    );
    const audits = await h.test.db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "notification-channel.updated")
      .execute();
    expect(audits).toHaveLength(1);
    // Whichever landed, the channel is all of it: where it sends, its name and its person.
    const row = await h.test.db
      .selectFrom("notification_channel")
      .select(["name", "sends_for"])
      .where("id", "=", mine)
      .executeTakeFirstOrThrow();
    expect(row.sends_for).toBe(memberId);
    await failedDeploy("alphaweb", "alphaSrv", "boom");
    await dispatch();
    if (repoint?.status === 200) {
      expect(row.name).toBe("Mine");
      expect(to("mia-new.example.com")).toHaveLength(1);
      expect(to("mia.example.com")).toHaveLength(0);
    } else {
      expect(row.name).toBe("Mine, renamed");
      expect(to("mia.example.com")).toHaveLength(1);
      expect(to("mia-new.example.com")).toHaveLength(0);
    }
    // Reopened, the save goes.
    expect((await owner.patch(path, { name: "Mine, again" })).status).toBe(200);
  });

  test("an owner or admin changing a member's channel's events doesn't take it over, so it still sends only what the member may see", async () => {
    const mine = await channel(member, "Mine", "mia.example.com", ["deploy.succeeded"]);
    const admin = await addMember(h, owner, "ada@example.com", { role: "admin" });
    for (const [editor, events] of [
      [owner, ["deploy.failed"]],
      [admin, ["deploy.failed", "deploy.succeeded"]],
    ] as const) {
      const changed = await editor.patch(`/notification-channels/${mine}`, { events });
      expect(changed.status).toBe(200);
    }
    const row = await h.test.db
      .selectFrom("notification_channel")
      .select("sends_for")
      .where("id", "=", mine)
      .executeTakeFirstOrThrow();
    expect(row.sends_for).toBe(memberId);
    await failedDeploy("zuluweb", "alphaSrv", "zuluweb's container exited with code 1.");
    await failedDeploy("alphaweb", "alphaSrv", "alphaweb's container exited with code 1.");
    await dispatch();
    expect(to("mia.example.com").map((body) => body.headline)).toEqual(["Deploy failed: alphaweb"]);
  });

  test("backups: only their services' backups, and a destination they weren't given isn't named", async () => {
    const destination = async (name: string) =>
      (
        await h.test.db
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
          .executeTakeFirstOrThrow()
      ).id;
    const zuludest = await destination("Zuludest");
    const alphadest = await destination("Alphadest");
    const run = async (service: "alphaweb" | "zuluweb", destinationId: string, name: string) => {
      const row = await h.test.db
        .insertInto("backup_run")
        .values({
          workspace_id: workspaceId,
          service_id: ids[service] as string,
          operation: "backup",
          kind: "volume",
          service_kind: "redis",
          service_name: service,
          app_name: `${service}-x1`,
          project_name: service === "alphaweb" ? "Alphaproj" : "Zuluproj",
          environment_name: "development",
          server_id: ids.alphaSrv as string,
          destination_id: destinationId,
          destination_name: name,
          volume_name: `${service}-x1-data`,
          status: "failed",
          trigger: "schedule",
          error: "Zulusrv didn't answer.",
          finished_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await emitBackupEvent(h.test.db, silentLogger, row);
    };
    await channel(owner, "Ops", "ops.example.com", ["backup.volume"]);
    await channel(member, "Mine", "mia.example.com", ["backup.volume"]);
    await run("alphaweb", zuludest, "Zuludest");
    await run("zuluweb", alphadest, "Alphadest");
    await dispatch();

    const mine = to("mia.example.com");
    expect(mine).toHaveLength(1);
    expect(mine[0]?.applicationName).toBe("alphaweb");
    expect(mine[0]?.data).toMatchObject({
      destination: "Another destination",
      error: "another server didn't answer.",
    });
    const text = JSON.stringify(mine);
    for (const hidden of ["Zuludest", "zuluweb", "Zulusrv"]) expect(text).not.toContain(hidden);
    const all = to("ops.example.com");
    expect(all.map((body) => body.applicationName).sort()).toEqual(["alphaweb", "zuluweb"]);
    expect(JSON.stringify(all)).toContain("Zuludest");
  });

  test("backups: a destination they weren't given is named nowhere, by its name, bucket or endpoint, path-style or virtual-hosted (32.28f)", async () => {
    const zuludest = (
      await h.test.db
        .insertInto("backup_destination")
        .values({
          workspace_id: workspaceId,
          name: "Zuludest",
          provider: "minio",
          endpoint: "https://s3.zuludest-store.example:9000",
          bucket: "zuludestbucket",
          region: "us-east-1",
          keys_sealed: "nzs1.x",
          created_by: ownerId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const error = [
      'PUT "https://zuludestbucket.s3.zuludest-store.example:9000/alphaweb-x1/daily/data.tar.gz": EOF;',
      'then "https://s3.zuludest-store.example:9000/zuludestbucket/alphaweb-x1/daily/data.tar.gz":',
      "lookup s3.zuludest-store.example: no such host (bucket zuludestbucket, ZULUDESTBUCKET)",
    ].join(" ");
    const row = await h.test.db
      .insertInto("backup_run")
      .values({
        workspace_id: workspaceId,
        service_id: ids.alphaweb as string,
        operation: "backup",
        kind: "volume",
        service_kind: "redis",
        service_name: "alphaweb",
        app_name: "alphaweb-x1",
        project_name: "Alphaproj",
        environment_name: "development",
        server_id: ids.alphaSrv as string,
        destination_id: zuludest,
        destination_name: "Zuludest",
        volume_name: "alphaweb-x1-data",
        status: "failed",
        trigger: "schedule",
        error,
        file_key: "alphaweb-x1/daily/data.tar.gz",
        finished_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await emitBackupEvent(h.test.db, silentLogger, row);
    await channel(owner, "Ops", "ops.example.com", ["backup.volume"]);
    await channel(member, "Mine", "mia.example.com", ["backup.volume"]);
    await dispatch();

    const mine = to("mia.example.com");
    expect(mine).toHaveLength(1);
    const told =
      'PUT "another destination/alphaweb-x1/daily/data.tar.gz": EOF; then "another destination/alphaweb-x1/daily/data.tar.gz": lookup another destination: no such host (bucket another destination, another destination)';
    expect(mine[0]).toMatchObject({
      summary: told,
      errorMessage: told,
      data: { destination: "Another destination", error: told, runId: row.id },
    });
    expect(JSON.stringify(mine)).not.toMatch(/zuludest/i);
    // The owner's channel names it all.
    const all = to("ops.example.com");
    expect(all[0]?.data.error).toBe(error);
    expect(JSON.stringify(all)).toContain("zuludestbucket.s3.zuludest-store.example:9000");

    // A chat shared with the workspace takes them out for Mia too, alone and in addresses.
    const access = await accessOfPerson(h.services, workspaceId, memberId);
    const redact = (await access?.unseen())?.redact ?? ((text: string) => text);
    expect(
      redact(
        "Backups go to zuludestbucket on s3.zuludest-store.example: https://zuludestbucket.s3.zuludest-store.example:9000/x and https://s3.zuludest-store.example:9000/zuludestbucket/x",
      ),
    ).toBe(
      "Backups go to another destination on another destination: another destination/x and another destination/x",
    );
  });

  test("a shared chat hides a hidden destination's bucket in a regional virtual-hosted address too (32.29c)", async () => {
    await h.test.db
      .insertInto("backup_destination")
      .values({
        workspace_id: workspaceId,
        name: "Zuludest",
        provider: "aws",
        endpoint: "https://s3.us-east-1.amazonaws.com",
        bucket: "zulu-backups",
        region: "us-east-1",
        keys_sealed: "nzs1.x",
        created_by: ownerId,
      })
      .execute();
    const access = await accessOfPerson(h.services, workspaceId, memberId);
    const redact = (await access?.unseen())?.redact ?? ((text: string) => text);
    // AWS answers PermanentRedirect with the bucket in front of its own region's host.
    const said =
      "PermanentRedirect: use zulu-backups.s3.us-west-2.amazonaws.com, as in https://zulu-backups.s3.us-west-2.amazonaws.com/alphaweb-x1/data.tar.gz (ZULU-BACKUPS.S3.US-WEST-2.AMAZONAWS.COM)";
    expect(redact(said)).toBe(
      "PermanentRedirect: use another destination.s3.us-west-2.amazonaws.com, as in https://another destination.s3.us-west-2.amazonaws.com/alphaweb-x1/data.tar.gz (another destination.S3.US-WEST-2.AMAZONAWS.COM)",
    );
    // The forms the endpoint names read as before.
    expect(
      redact(
        "zulu-backups on s3.us-east-1.amazonaws.com: https://zulu-backups.s3.us-east-1.amazonaws.com/x and https://s3.us-east-1.amazonaws.com/zulu-backups/x",
      ),
    ).toBe(
      "another destination on another destination: another destination/x and another destination/x",
    );
    // The owner sees it, so it stays for them.
    const owners = await accessOfPerson(h.services, workspaceId, ownerId);
    const kept = (await owners?.unseen())?.redact ?? ((text: string) => text);
    expect(kept(said)).toBe(said);
  });

  test("server alerts and cleanups: only their servers'; the Nearzero host's are the instance administrators'", async () => {
    const events = ["server.alert", "server.docker-cleanup"];
    await channel(owner, "Ops", "ops.example.com", events);
    await channel(member, "Mine", "mia.example.com", events);
    for (const target of [ids.alphaSrv, ids.zuluSrv, "host"]) {
      expect(
        (
          await owner.put(`/servers/${target}/alerts`, {
            cpuThreshold: 80,
            memoryThreshold: null,
          })
        ).status,
      ).toBe(200);
      expect((await owner.post(`/servers/${target}/alerts/test`, {})).status).toBe(200);
      const name = target === ids.alphaSrv ? "Alphasrv" : target === ids.zuluSrv ? "Zulusrv" : "";
      await recordEvent(h.test.db, silentLogger, {
        workspaceId,
        event: "server.docker-cleanup",
        dedupeKey: `docker-cleanup:${target}:test`,
        payload: {
          server: { id: target, name: name || "Nearzero host" },
          freedBytes: 1024,
          freedText: "1 KB",
          localDate: "2026-12-05",
          ranAt: new Date().toISOString(),
        },
      });
    }
    await dispatch();
    const mine = to("mia.example.com");
    expect(mine.map((body) => body.headline).sort()).toEqual([
      "Docker cleanup on Alphasrv",
      "Test alert: Alphasrv",
    ]);
    expect(to("ops.example.com")).toHaveLength(6);
  });

  test("Nearzero restart reaches only the instance administrators' channels", async () => {
    await channel(owner, "Ops", "ops.example.com", ["nearzero.restart"]);
    await channel(member, "Mine", "mia.example.com", ["nearzero.restart"]);
    await recordStart(h.test.db, silentLogger);
    await recordStart(h.test.db, silentLogger);
    await dispatch();
    expect(to("ops.example.com")).toHaveLength(1);
    expect(to("mia.example.com")).toHaveLength(0);
  });

  test("no known person sends for the owners; a person who left sends nothing until someone takes it over (32.28f)", async () => {
    // A channel from before 0985 whose creator's account is gone.
    await h.test.db
      .insertInto("notification_channel")
      .values({
        workspace_id: workspaceId,
        name: "Old",
        type: "webhook",
        settings: JSON.stringify({ url: "https://old.example.com/hook" }),
        events: ["deploy.failed"],
        created_by: null,
        sends_for: null,
      })
      .execute();
    const mine = await channel(member, "Mine", "mia.example.com", ["deploy.failed"]);
    // Still here: there's nothing to take over.
    expect((await owner.post(`/notification-channels/${mine}/take-over`, {})).status).toBe(409);
    expect((await owner.delete(`/workspace/members/${memberId}`)).status).toBe(200);
    await failedDeploy("alphaweb", "alphaSrv", "boom");
    await dispatch();
    expect(to("old.example.com")).toHaveLength(1);
    expect(to("mia.example.com")).toHaveLength(0);
    const listed = (await owner.get("/notification-channels")).body.channels as Body[];
    expect(listed.find((item) => item.name === "Old")).toMatchObject({
      sendsFor: { you: true, name: "Olivia Owner", left: false },
      canTakeOver: false,
    });
    const row = (await owner.get(`/notification-channels/${mine}`)).body.channel;
    // It says it stopped; that's no delivery failure.
    expect(row).toMatchObject({
      sendsFor: { you: false, name: "Mia Member", left: true },
      canTakeOver: true,
      lastFailure: null,
    });
    // Saving it unchanged doesn't hand the departed person's address the owner's sight.
    expect(
      (
        await owner.patch(`/notification-channels/${mine}`, {
          name: "Mine, kept",
          fields: { url: "https://mia.example.com/hook" },
        })
      ).status,
    ).toBe(200);
    await failedDeploy("zuluweb", "alphaSrv", "boom");
    await dispatch();
    expect(to("mia.example.com")).toHaveLength(0);

    // Take over: the owner's now, sending what the owner may see to where Mia set it. Nothing
    // else changes.
    const before = await h.test.db
      .selectFrom("notification_channel")
      .selectAll()
      .where("id", "=", mine)
      .executeTakeFirstOrThrow();
    const taken = await owner.post(`/notification-channels/${mine}/take-over`, {});
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({
      message: "Channel taken over",
      channel: { sendsFor: { you: true, name: "Olivia Owner", left: false }, canTakeOver: false },
    });
    const after = await h.test.db
      .selectFrom("notification_channel")
      .selectAll()
      .where("id", "=", mine)
      .executeTakeFirstOrThrow();
    const { sends_for: was, updated_at: _a, ...kept } = before;
    const { sends_for: now, updated_at: _b, ...still } = after;
    expect(was).toBe(memberId);
    expect(now).toBe(ownerId);
    expect(still).toEqual(kept);
    const audit = await h.test.db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", "notification-channel.taken-over")
      .executeTakeFirstOrThrow();
    expect(audit.details).toMatchObject({ name: "Mine, kept", from: "Mia Member" });
    await failedDeploy("zuluweb", "alphaSrv", "boom again");
    await dispatch();
    expect(to("mia.example.com").map((body) => body.headline)).toEqual(["Deploy failed: zuluweb"]);
    // Once is enough.
    expect((await owner.post(`/notification-channels/${mine}/take-over`, {})).status).toBe(409);
  });

  test("a 1.1.0 channel whose stored failure says its person left shows no failure, and Take over clears it", async () => {
    const mine = await channel(member, "Mine", "mia.example.com", ["deploy.failed"]);
    await h.test.db
      .updateTable("notification_channel")
      .set({ last_failure: PERSON_LEFT_REASON, last_failure_at: new Date() })
      .where("id", "=", mine)
      .execute();
    expect((await owner.delete(`/workspace/members/${memberId}`)).status).toBe(200);
    expect((await owner.get(`/notification-channels/${mine}`)).body.channel.lastFailure).toBeNull();
    await owner.post(`/notification-channels/${mine}/take-over`, {});
    const row = await h.test.db
      .selectFrom("notification_channel")
      .select(["last_failure", "last_failure_at"])
      .where("id", "=", mine)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ last_failure: null, last_failure_at: null });
  });

  test("a delivery waiting when its person loses sight of the service is never sent", async () => {
    await channel(member, "Mine", "mia.example.com", ["deploy.failed"]);
    await failedDeploy("alphaweb", "alphaSrv", "boom");
    expect(await fanOut(h.services)).toBe(1);
    expect(
      await h.test.db
        .selectFrom("notification_delivery")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow(),
    ).toEqual({ n: 1 });
    // The project is taken away before the delivery goes out.
    await giveAccess(h, owner, "mia@example.com", {
      capabilities: [...MEMBER_CAPABILITIES],
      scope: { serverIds: [ids.alphaSrv as string] },
    });
    expect(await dispatch()).toMatchObject({ sent: 0, dropped: 1 });
    expect(to("mia.example.com")).toHaveLength(0);
  });
});

describe("Monitoring's alert card counts only the channels the person sees (spec 32.23a)", () => {
  test("a member counts their own channel, not the owner's beside it; the owner and an admin count all", async () => {
    const events = ["server.alert"];
    await channel(owner, "Ops", "ops.example.com", events);
    await channel(owner, "Pager", "pager.example.com", events);
    await channel(owner, "Deploys only", "deploys.example.com", ["deploy.failed"]);
    await giveAccess(h, owner, "mia@example.com", {
      capabilities: [...MEMBER_CAPABILITIES, "servers.manage"],
      scope: MEMBER_SCOPE,
    });
    const alerts = (browser: Browser) => browser.get(`/servers/${ids.alphaSrv}/alerts`);
    // Nothing of theirs yet: the owner's two aren't counted, and the test says there's none.
    expect((await alerts(member)).body.alerts.channels).toBe(0);
    expect((await member.post(`/servers/${ids.alphaSrv}/alerts/test`, {})).body).toEqual({
      channels: 0,
      message:
        "No notification channel subscribes to Server alerts yet. Add one in Settings → Channels.",
    });
    await channel(member, "Mine", "mia.example.com", events);
    expect((await alerts(member)).body.alerts.channels).toBe(1);
    expect((await member.post(`/servers/${ids.alphaSrv}/alerts/test`, {})).body).toEqual({
      channels: 1,
      message: "Test alert sent to 1 channel.",
    });
    const admin = await addMember(h, owner, "ada@example.com", { role: "admin" });
    for (const browser of [owner, admin]) {
      expect((await alerts(browser)).body.alerts.channels).toBe(3);
    }
    expect((await owner.post(`/servers/${ids.alphaSrv}/alerts/test`, {})).body).toEqual({
      channels: 3,
      message: "Test alert sent to 3 channels.",
    });
  });
});

describe("0985: existing channels and schedules (spec 32.23a)", () => {
  let current: TestDatabase;
  let folder = "";

  beforeAll(async () => {
    current = await createTestDatabase();
    folder = await mkdtemp(join(tmpdir(), "nearzero-0985-"));
    for (const name of await readdir(MIGRATIONS_DIR)) {
      if (name.endsWith(".sql") && Number(name.slice(0, 4)) < 985)
        await copyFile(join(MIGRATIONS_DIR, name), join(folder, name));
    }
    await migrate(current.db, { directory: folder });
  });

  afterAll(async () => {
    await current?.drop();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  test("a channel counts as set by whoever created it, or by the owners; a schedule runs for who added it", async () => {
    const db = current.db;
    const person = async (email: string) =>
      (
        await sql<{
          id: string;
        }>`insert into person (email) values (${email}) returning id`.execute(db)
      ).rows[0]?.id as string;
    const creator = await person("maker@example.com");
    const ws = (
      await sql<{
        id: string;
      }>`insert into workspace (name, slug, created_by) values ('Acme', 'acme', ${creator}) returning id`.execute(
        db,
      )
    ).rows[0]?.id as string;
    await sql`insert into notification_channel (workspace_id, name, type, settings, events, created_by)
      values (${ws}, 'Made', 'webhook', '{}', '{}', ${creator}),
             (${ws}, 'Unknown', 'webhook', '{}', '{}', null)`.execute(db);

    await migrate(db, { directory: MIGRATIONS_DIR });

    const channels = await sql<{
      name: string;
      sends_for: string | null;
    }>`select name, sends_for from notification_channel order by name`.execute(db);
    expect(channels.rows).toEqual([
      { name: "Made", sends_for: creator },
      { name: "Unknown", sends_for: null },
    ]);
    const columns = await sql<{
      column_name: string;
    }>`select column_name from information_schema.columns where table_name = 'backup_schedule' and column_name = 'runs_for'`.execute(
      db,
    );
    expect(columns.rows).toHaveLength(1);
  });
});
