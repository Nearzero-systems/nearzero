import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { sql } from "kysely";
import { setNotificationTransport } from "../src/notifications/transport.ts";
import { defaultObjects } from "../src/services.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, giveAccess, makeProject, makeService } from "./support/projects.ts";

/**
 * Spec 32.28f, "Channels and schedules whose person left are visible". A notification channel
 * sends for whoever set where it sends, and a backup schedule of a volume other apps share runs
 * with its person's rights (32.23a). When that person is removed, both stop until someone takes
 * them over: the removal says which, by name, and its audit records them; the channel and the
 * schedule say "Stopped: <name> left the workspace" with Take over for people who may manage
 * them; owners and admins get a bell notice. Take over changes only the person. Neither ever goes
 * on with somebody else's rights by itself.
 */

setDefaultTimeout(120_000);

let h: Harness;
let owner: Browser;
let mia: Browser;
let workspaceId = "";
let ownerId = "";
let miaId = "";
interface Ids {
  offsite: string;
  shop: string;
  env: string;
  web: string;
  worker: string;
  uploads: string;
  cache: string;
  miaChannel: string;
  ownerChannel: string;
  shared: string;
  own: string;
}
const ids = {} as Ids;

// biome-ignore lint/suspicious/noExplicitAny: tests read whatever JSON came back.
type Body = Record<string, any>;

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects: defaultObjects() } });
  // Channel addresses resolve to a public address, with no lookups.
  setNotificationTransport(h.services, {
    http: async () => new Response("ok", { status: 200 }),
    resolve: async () => ["34.120.0.10"],
    retryDelaysMs: [0, 0, 0],
  });
}, 300_000);

afterAll(async () => {
  h.services.runners.stop();
  await h.drop();
}, 300_000);

async function schedule(serviceId: string, volume: string, folder: string, runsFor: string) {
  return (
    await h.test.db
      .insertInto("backup_schedule")
      .values({
        workspace_id: workspaceId,
        service_id: serviceId,
        destination_id: ids.offsite as string,
        kind: "volume",
        volume_name: volume,
        folder,
        cron: "0 3 * * *",
        keep: 7,
        enabled: true,
        created_by: runsFor,
        runs_for: runsFor,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

beforeEach(async () => {
  await h.reset();
  await sql`truncate notification_channel, backup_schedule, backup_destination, project cascade`.execute(
    h.test.db,
  );
  owner = await setUpNamedOwner(h);
  workspaceId = (await owner.get("/workspace")).body.workspace.id;
  ownerId = await personIdOf(h, "owner@example.com");
  ids.offsite = (
    await h.test.db
      .insertInto("backup_destination")
      .values({
        workspace_id: workspaceId,
        name: "Offsite",
        provider: "minio",
        endpoint: "https://s3.example.com",
        bucket: "acme-backups",
        region: "us-east-1",
        keys_sealed: "nzs1.x",
        created_by: ownerId,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
  const shop = await makeProject(owner, "Shop");
  ids.shop = shop.projectId;
  ids.env = shop.environments.development as string;
  const app = async (name: string) =>
    (
      await makeService(owner, shop.environments.development as string, {
        kind: "application",
        name,
        settings: { image: "nginx:alpine", servicePort: 80 },
      })
    ).service as { id: string; appName: string };
  const web = await app("web");
  const worker = await app("worker");
  ids.web = web.id;
  ids.worker = worker.id;
  // web's uploads volume is shared with worker; worker's cache is its own.
  await owner.put(`/services/${web.id}/mounts`, {
    mounts: [{ type: "volume", name: "uploads", containerPath: "/uploads" }],
  });
  await owner.put(`/services/${worker.id}/mounts`, {
    mounts: [
      { type: "volume", name: "uploads", of: web.id, containerPath: "/data" },
      { type: "volume", name: "cache", containerPath: "/cache" },
    ],
  });
  ids.uploads = `${web.appName}-uploads`;
  ids.cache = `${worker.appName}-cache`;
  mia = await addMember(h, owner, "mia@example.com", {
    capabilities: ["notifications.manage", "backups.use-destinations"],
    scope: { projectIds: [shop.projectId], backupDestinationIds: [ids.offsite] },
  });
  miaId = await personIdOf(h, "mia@example.com");
  ids.miaChannel = (
    await mia.post("/notification-channels", {
      name: "Mia alerts",
      type: "webhook",
      fields: { url: "https://mia.example.com/hook" },
      events: ["deploy.failed"],
    })
  ).body.channel.id;
  ids.ownerChannel = (
    await owner.post("/notification-channels", {
      name: "Ops",
      type: "webhook",
      fields: { url: "https://ops.example.com/hook" },
      events: ["deploy.failed"],
    })
  ).body.channel.id;
  // Mia set up both schedules; only the shared volume's depends on her rights.
  ids.shared = await schedule(web.id, ids.uploads, "daily", miaId);
  ids.own = await schedule(worker.id, ids.cache, "daily", miaId);
});

const sharedName = () => `Backups of ${ids.uploads} (web)`;

describe("removing a member says what stops (spec 32.28f)", () => {
  test("the member list, the removal's answer and its audit name the channel and the shared volume's schedule", async () => {
    const members = (await owner.get("/workspace/members")).body.members as Body[];
    const row = members.find((member) => member.person.id === miaId);
    expect(row?.stops).toEqual([
      { kind: "channel", id: ids.miaChannel, name: "Mia alerts", serviceId: null },
      { kind: "schedule", id: ids.shared, name: sharedName(), serviceId: ids.web },
    ]);
    expect(members.find((member) => member.person.id === ownerId)?.stops).toEqual([]);

    const removed = await owner.delete(`/workspace/members/${miaId}`);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ removed: true, stopped: row?.stops });
    const audit = await h.test.db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "member.removed")
      .executeTakeFirstOrThrow();
    expect((audit.details as Body).stopped).toEqual([
      { kind: "channel", id: ids.miaChannel, name: "Mia alerts" },
      { kind: "schedule", id: ids.shared, name: sharedName() },
    ]);
  });

  test("someone with nothing running for them stops nothing", async () => {
    await addMember(h, owner, "sam@example.com", { capabilities: [] });
    const samId = await personIdOf(h, "sam@example.com");
    expect((await owner.delete(`/workspace/members/${samId}`)).body).toEqual({
      removed: true,
      stopped: [],
    });
  });
});

describe("what stopped shows, with Take over (spec 32.28f)", () => {
  beforeEach(async () => {
    expect((await owner.delete(`/workspace/members/${miaId}`)).status).toBe(200);
  });

  test("the channel and the schedule say whose person left; owners and admins get bell notices", async () => {
    const channels = (await owner.get("/notification-channels")).body.channels as Body[];
    expect(channels.find((item) => item.id === ids.miaChannel)).toMatchObject({
      sendsFor: { you: false, name: "Mia Member", left: true },
      canTakeOver: true,
    });
    expect(channels.find((item) => item.id === ids.ownerChannel)).toMatchObject({
      sendsFor: { you: true, name: "Olivia Owner", left: false },
      canTakeOver: false,
    });
    const web = (await owner.get(`/services/${ids.web}/backups`)).body;
    expect(web.schedules[0]).toMatchObject({
      id: ids.shared,
      stopped: { name: "Mia Member" },
      canTakeOver: true,
    });
    // worker's own volume doesn't depend on Mia's rights: it keeps running.
    const worker = (await owner.get(`/services/${ids.worker}/backups`)).body;
    expect(worker.schedules.find((item: Body) => item.id === ids.own)).toMatchObject({
      stopped: null,
      canTakeOver: false,
    });

    const notices = [
      {
        kind: "channel",
        id: ids.miaChannel,
        name: "Mia alerts",
        serviceId: null,
        personName: "Mia Member",
        place: null,
      },
      {
        kind: "schedule",
        id: ids.shared,
        name: sharedName(),
        serviceId: ids.web,
        personName: "Mia Member",
        place: { projectId: ids.shop, environmentId: ids.env },
      },
    ];
    expect((await owner.get("/workspace/stopped")).body).toEqual({ stopped: notices });
    const ada = await addMember(h, owner, "ada@example.com", { role: "admin" });
    expect((await ada.get("/workspace/stopped")).body).toEqual({ stopped: notices });
    // A member gets none, even one who may manage that channel.
    const sam = await addMember(h, owner, "sam@example.com", {
      capabilities: ["notifications.manage"],
      scope: { notificationChannelIds: [ids.miaChannel] },
    });
    expect((await sam.get("/workspace/stopped")).body).toEqual({ stopped: [] });
  });

  test("Take over makes the confirmer the channel's person and changes nothing else", async () => {
    const before = await h.test.db
      .selectFrom("notification_channel")
      .selectAll()
      .where("id", "=", ids.miaChannel)
      .executeTakeFirstOrThrow();
    const taken = await owner.post(`/notification-channels/${ids.miaChannel}/take-over`, {});
    expect(taken.status).toBe(200);
    const after = await h.test.db
      .selectFrom("notification_channel")
      .selectAll()
      .where("id", "=", ids.miaChannel)
      .executeTakeFirstOrThrow();
    const { sends_for: _was, updated_at: _a, ...kept } = before;
    const { sends_for: now, updated_at: _b, ...still } = after;
    expect(now).toBe(ownerId);
    expect(still).toEqual(kept);
    expect(
      ((await owner.get("/workspace/stopped")).body.stopped as Body[]).map((item) => item.id),
    ).toEqual([ids.shared]);
  });

  test("Take over makes the confirmer the schedule's person and changes nothing else", async () => {
    const before = await h.test.db
      .selectFrom("backup_schedule")
      .selectAll()
      .where("id", "=", ids.shared)
      .executeTakeFirstOrThrow();
    const taken = await owner.post(`/backup-schedules/${ids.shared}/take-over`, {});
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({
      message: "Backup schedule taken over",
      schedule: { id: ids.shared, stopped: null, canTakeOver: false },
    });
    const after = await h.test.db
      .selectFrom("backup_schedule")
      .selectAll()
      .where("id", "=", ids.shared)
      .executeTakeFirstOrThrow();
    const { runs_for: _was, updated_at: _a, ...kept } = before;
    const { runs_for: now, updated_at: _b, ...still } = after;
    expect(now).toBe(ownerId);
    expect(still).toEqual(kept);
    const audit = await h.test.db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "backup-schedule.taken-over")
      .executeTakeFirstOrThrow();
    expect(audit.details).toMatchObject({ serviceId: ids.web, from: "Mia Member" });
    // Taken over once, there's nothing left to take over; nor on a schedule whose person is here.
    expect((await owner.post(`/backup-schedules/${ids.shared}/take-over`, {})).status).toBe(409);
    expect((await owner.post(`/backup-schedules/${ids.own}/take-over`, {})).status).toBe(409);
  });

  test("only people who may manage it see Take over, and only they may take it over", async () => {
    // Sam may manage the channel, and sees both apps, but may not back up to the destination.
    const sam = await addMember(h, owner, "sam@example.com", {
      capabilities: ["notifications.manage"],
      scope: { projectIds: [ids.shop as string], notificationChannelIds: [ids.miaChannel] },
    });
    const channel = (await sam.get(`/notification-channels/${ids.miaChannel}`)).body.channel;
    expect(channel).toMatchObject({ sendsFor: { left: true }, canTakeOver: true });
    // Without the right to back up to destinations the schedule isn't theirs to manage, so
    // they're not told whose it was.
    const schedules = (await sam.get(`/services/${ids.web}/backups`)).body.schedules as Body[];
    expect(schedules[0]).toMatchObject({ stopped: null, canTakeOver: false });
    expect((await sam.post(`/backup-schedules/${ids.shared}/take-over`, {})).status).toBe(403);
    // Given the destination too, they may.
    await giveAccess(h, owner, "sam@example.com", {
      capabilities: ["notifications.manage", "backups.use-destinations"],
      scope: {
        projectIds: [ids.shop as string],
        notificationChannelIds: [ids.miaChannel],
        backupDestinationIds: [ids.offsite as string],
      },
    });
    const now = (await sam.get(`/services/${ids.web}/backups`)).body.schedules as Body[];
    expect(now[0]).toMatchObject({ stopped: { name: "Mia Member" }, canTakeOver: true });
    expect((await sam.post(`/backup-schedules/${ids.shared}/take-over`, {})).status).toBe(200);
    // Someone who may not manage the channel can't take it over: to them it doesn't exist.
    const kim = await addMember(h, owner, "kim@example.com", {
      capabilities: ["notifications.manage"],
    });
    expect((await kim.post(`/notification-channels/${ids.miaChannel}/take-over`, {})).status).toBe(
      404,
    );
  });

  test("a schedule whose person left still fails until it's taken over (32.23a)", async () => {
    const row = await h.test.db
      .selectFrom("backup_schedule")
      .select("runs_for")
      .where("id", "=", ids.shared)
      .executeTakeFirstOrThrow();
    // Nothing moved it onto anyone else.
    expect(row.runs_for).toBe(miaId);
    const channel = await h.test.db
      .selectFrom("notification_channel")
      .select("sends_for")
      .where("id", "=", ids.miaChannel)
      .executeTakeFirstOrThrow();
    expect(channel.sends_for).toBe(miaId);
  });
});

/**
 * Sends `requests` while the row is locked, and lets them go only once `waiting` of them wait
 * for it: each has read the row as it was before any of them writes, as when two people click at
 * the same moment.
 */
async function atOnce<T>(
  table: "notification_channel" | "backup_schedule",
  id: string,
  requests: () => Promise<T>[],
  waiting = 2,
): Promise<T[]> {
  let all: Promise<T[]> = Promise.resolve([]);
  await h.test.db.transaction().execute(async (trx) => {
    await sql`select id from ${sql.table(table)} where id = ${id} for update`.execute(trx);
    all = Promise.all(requests());
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = await sql<{ n: string }>`
        select count(*) as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`.execute(h.test.db);
      if (Number(found.rows[0]?.n ?? 0) >= waiting) break;
      if (Date.now() > deadline) throw new Error("The requests never waited for the row.");
      await Bun.sleep(20);
    }
  });
  return all;
}

describe("Take over answers the truth (spec 32.29c)", () => {
  let ada: Browser;
  let adaId = "";

  beforeEach(async () => {
    expect((await owner.delete(`/workspace/members/${miaId}`)).status).toBe(200);
    ada = await addMemberThroughInvitation(h, owner, "ada@example.com", {
      role: "admin",
      name: "Ada Admin",
    });
    adaId = await personIdOf(h, "ada@example.com");
  });

  const auditsOf = (action: string) =>
    h.test.db.selectFrom("audit_event").select("details").where("action", "=", action).execute();

  test("two managers taking a channel over at once: one does; the other is told who, and nothing is recorded for them", async () => {
    const path = `/notification-channels/${ids.miaChannel}/take-over`;
    const [first, second] = await atOnce("notification_channel", ids.miaChannel, () => [
      owner.post(path, {}),
      ada.post(path, {}),
    ]);
    const row = await h.test.db
      .selectFrom("notification_channel")
      .select("sends_for")
      .where("id", "=", ids.miaChannel)
      .executeTakeFirstOrThrow();
    expect([ownerId, adaId]).toContain(row.sends_for as string);
    const ownerWon = row.sends_for === ownerId;
    const [won, lost] = ownerWon ? [first, second] : [second, first];
    expect(won?.status).toBe(200);
    expect(lost?.status).toBe(409);
    expect(lost?.body.error.message).toBe(
      `${ownerWon ? "Olivia Owner" : "Ada Admin"} already took this over.`,
    );
    expect(await auditsOf("notification-channel.taken-over")).toHaveLength(1);
  });

  test("one manager's two clicks at once: it's theirs either way, recorded once", async () => {
    const path = `/notification-channels/${ids.miaChannel}/take-over`;
    const replies = await atOnce("notification_channel", ids.miaChannel, () => [
      owner.post(path, {}),
      owner.post(path, {}),
    ]);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
    expect(replies[1]?.body.channel.sendsFor).toMatchObject({ you: true, left: false });
    expect(await auditsOf("notification-channel.taken-over")).toHaveLength(1);
  });

  test("two managers taking a schedule over at once: one does; the other is told who, and nothing is recorded for them", async () => {
    const path = `/backup-schedules/${ids.shared}/take-over`;
    const [first, second] = await atOnce("backup_schedule", ids.shared, () => [
      owner.post(path, {}),
      ada.post(path, {}),
    ]);
    const row = await h.test.db
      .selectFrom("backup_schedule")
      .select("runs_for")
      .where("id", "=", ids.shared)
      .executeTakeFirstOrThrow();
    expect([ownerId, adaId]).toContain(row.runs_for as string);
    const ownerWon = row.runs_for === ownerId;
    const [won, lost] = ownerWon ? [first, second] : [second, first];
    expect(won?.status).toBe(200);
    expect(lost?.status).toBe(409);
    expect(lost?.body.error.message).toBe(
      `${ownerWon ? "Olivia Owner" : "Ada Admin"} already took this over.`,
    );
    expect(await auditsOf("backup-schedule.taken-over")).toHaveLength(1);
  });
});
