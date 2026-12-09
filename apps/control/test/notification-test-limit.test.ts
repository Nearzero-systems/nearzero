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
import { silentLogger } from "../src/log.ts";
import { dispatchNotifications } from "../src/notifications/dispatcher.ts";
import { setNotificationTransport } from "../src/notifications/transport.ts";
import { defaultObjects } from "../src/services.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, addServer } from "./support/projects.ts";

/**
 * Spec 32.28f, "Test sends are rate limited": each person may send 10 test messages an hour and
 * 50 a day, counted together across channel tests and server alert tests. A test through the
 * workspace's email counts once per address. Over the limit the test answers "You've sent a lot
 * of test messages. Try again in <N> minutes." and nothing is sent.
 */

setDefaultTimeout(120_000);

let h: Harness;
let owner: Browser;
let ownerId = "";
let serverId = "";

/** The hosts the test messages were posted to, in order. */
const posted: string[] = [];

const LIMITED = /^You've sent a lot of test messages\. Try again in (\d+) minutes?\.$/;

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects: defaultObjects() } });
  setNotificationTransport(h.services, {
    http: async (input, init) => {
      posted.push(new Headers(init?.headers).get("host") ?? new URL(String(input)).host);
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
  await sql`truncate notification_outbox, notification_channel, attempt_record, server cascade`.execute(
    h.test.db,
  );
  posted.length = 0;
  owner = await setUpNamedOwner(h);
  ownerId = await personIdOf(h, "owner@example.com");
  serverId = await addServer(h, owner, "Alphasrv");
});

/** A channel test from the dialog, of a custom webhook at `host`. */
function testWebhook(browser: Browser, host = "hooks.example.com") {
  return browser.post("/notification-channels/test", {
    type: "webhook",
    fields: { url: `https://${host}/hook` },
    name: "Ops",
  });
}

async function counted(personId: string): Promise<number> {
  const row = await h.test.db
    .selectFrom("attempt_record")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("bucket", "=", "test-message")
    .where("subject", "=", personId)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

describe("test messages are rate limited per person (spec 32.28f)", () => {
  test("10 channel tests an hour go; the 11th answers when to try again and sends nothing", async () => {
    for (let n = 0; n < 10; n++) {
      expect((await testWebhook(owner)).body).toEqual({
        ok: true,
        message: "Test sent. Check Custom webhook for the message.",
      });
    }
    expect(posted).toHaveLength(10);
    const limited = await testWebhook(owner);
    expect(limited.status).toBe(200);
    expect(limited.body.ok).toBe(false);
    const minutes = Number(LIMITED.exec(limited.body.message)?.[1]);
    expect(minutes).toBeGreaterThanOrEqual(59);
    expect(minutes).toBeLessThanOrEqual(60);
    expect(posted).toHaveLength(10);
    expect(await counted(ownerId)).toBe(10);

    // Another person has a limit of their own.
    const mia = await addMember(h, owner, "mia@example.com", {
      capabilities: ["notifications.manage"],
    });
    expect((await testWebhook(mia)).body.ok).toBe(true);
    expect(posted).toHaveLength(11);
  });

  test("a field problem counts nothing", async () => {
    for (let n = 0; n < 12; n++) {
      const reply = await owner.post("/notification-channels/test", {
        type: "webhook",
        fields: { url: "ftp://nowhere" },
      });
      expect(reply.status).toBe(400);
    }
    expect(await counted(ownerId)).toBe(0);
  });

  test("channel tests and server alert tests count together", async () => {
    await owner.post("/notification-channels", {
      name: "Alerts",
      type: "webhook",
      fields: { url: "https://alerts.example.com/hook" },
      events: ["server.alert"],
    });
    await owner.post("/notification-channels", {
      name: "Pager",
      type: "webhook",
      fields: { url: "https://pager.example.com/hook" },
      events: ["server.alert"],
    });
    for (let n = 0; n < 8; n++) expect((await testWebhook(owner)).body.ok).toBe(true);
    // The alert test goes to both channels: 2 more, 10 in all.
    expect((await owner.post(`/servers/${serverId}/alerts/test`, {})).body).toEqual({
      channels: 2,
      message: "Test alert sent to 2 channels.",
    });
    expect(await counted(ownerId)).toBe(10);
    const events = async () =>
      (await h.test.db.selectFrom("notification_outbox").select("id").execute()).length;
    expect(await events()).toBe(1);
    const limited = (await owner.post(`/servers/${serverId}/alerts/test`, {})).body;
    expect(limited).toMatchObject({ channels: 0, limited: true });
    expect(limited.message).toMatch(LIMITED);
    expect(await events()).toBe(1);
    expect((await testWebhook(owner)).body.message).toMatch(LIMITED);
  });

  test("a test through the workspace's email counts once per address", async () => {
    const saved = await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: "re_workspace_key_5a6b7c8d",
      from: "Acme Ops <ops@acme.test>",
    });
    expect(saved.status).toBe(200);
    h.outside.emails.length = 0;
    const mail = (to: string[]) =>
      owner.post("/notification-channels/test", {
        type: "resend",
        fields: { workspaceEmail: true, to: to.join(", ") },
        name: "Team mail",
      });
    expect((await mail(["a@acme.test", "b@acme.test", "c@acme.test"])).body.ok).toBe(true);
    expect(h.outside.emails.map((email) => email.to).sort()).toEqual([
      "a@acme.test",
      "b@acme.test",
      "c@acme.test",
    ]);
    expect(await counted(ownerId)).toBe(3);
    for (let n = 0; n < 6; n++) expect((await testWebhook(owner)).body.ok).toBe(true);
    // 9 so far: two more addresses would be 11.
    const limited = await mail(["a@acme.test", "b@acme.test"]);
    expect(limited.body.ok).toBe(false);
    expect(limited.body.message).toMatch(LIMITED);
    expect(h.outside.emails).toHaveLength(3);
    // One more message still fits.
    expect((await testWebhook(owner)).body.ok).toBe(true);
    expect(await counted(ownerId)).toBe(10);
  });

  test("a test to more addresses than an hour allows goes when nothing else counts, and then counts in full", async () => {
    await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: "re_workspace_key_5a6b7c8d",
      from: "Acme Ops <ops@acme.test>",
    });
    const to = Array.from({ length: 12 }, (_, n) => `p${n}@acme.test`).join(", ");
    const reply = await owner.post("/notification-channels/test", {
      type: "resend",
      fields: { workspaceEmail: true, to },
    });
    expect(reply.body.ok).toBe(true);
    expect(await counted(ownerId)).toBe(12);
    expect((await testWebhook(owner)).body.message).toMatch(LIMITED);
  });

  test("a single channel test to 50 addresses goes when nothing else counts that day", async () => {
    await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: "re_workspace_key_5a6b7c8d",
      from: "Acme Ops <ops@acme.test>",
    });
    h.outside.emails.length = 0;
    const to = Array.from({ length: 50 }, (_, n) => `p${n}@acme.test`).join(", ");
    const reply = await owner.post("/notification-channels/test", {
      type: "resend",
      fields: { workspaceEmail: true, to },
    });
    expect(reply.body.ok).toBe(true);
    expect(h.outside.emails).toHaveLength(50);
    expect(await counted(ownerId)).toBe(50);
    expect((await testWebhook(owner)).body.message).toMatch(LIMITED);
  });

  test("50 a day: older messages still count for the day, and the answer says when the oldest leaves", async () => {
    // 50 sent two hours ago: the hour is clear, the day isn't. Two hours by the database's
    // clock, which the limit reads: one a little behind the test's would make the wait 22 hours
    // and a second.
    await h.test.db
      .insertInto("attempt_record")
      .values(
        Array.from({ length: 50 }, () => ({
          bucket: "test-message",
          subject: ownerId,
          attempted_at: sql<Date>`now() - interval '2 hours'`,
        })),
      )
      .execute();
    const limited = await testWebhook(owner);
    expect(limited.body.ok).toBe(false);
    const minutes = Number(LIMITED.exec(limited.body.message)?.[1]);
    // 22 hours.
    expect(minutes).toBeGreaterThanOrEqual(22 * 60 - 1);
    expect(minutes).toBeLessThanOrEqual(22 * 60);
    expect(posted).toHaveLength(0);
    // Once they're a day old they no longer count.
    await h.test.db
      .updateTable("attempt_record")
      .set({ attempted_at: new Date(Date.now() - 25 * 3_600_000) })
      .execute();
    expect((await testWebhook(owner)).body.ok).toBe(true);
  });
});

/**
 * Spec 32.29c, "A server alert test reaches only the tester's channels": the test goes only to
 * the channels its sender may see, and counts every message it sends. One test can't send more
 * than the daily limit: when its messages would exceed what's left of the day's 50, it's refused
 * with the limit message.
 */
describe("a server alert test reaches only the tester's channels (spec 32.29c)", () => {
  /** A channel through the workspace's email to `count` addresses, for Server alerts. */
  async function teamMail(name: string, count: number, prefix: string) {
    const to = Array.from({ length: count }, (_, n) => `${prefix}${n}@acme.test`).join(", ");
    const reply = await owner.post("/notification-channels", {
      name,
      type: "resend",
      fields: { workspaceEmail: true, to },
      events: ["server.alert"],
    });
    if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
    return reply.body.channel.id as string;
  }

  async function workspaceEmail() {
    const saved = await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: "re_workspace_key_5a6b7c8d",
      from: "Acme Ops <ops@acme.test>",
    });
    expect(saved.status).toBe(200);
    h.outside.emails.length = 0;
  }

  test("a member's test goes to their own channel only, never to the owner's 5 addresses beside it", async () => {
    await workspaceEmail();
    await teamMail("Team mail", 5, "team");
    const mia = await addMember(h, owner, "mia@example.com", {
      capabilities: ["notifications.manage", "servers.manage"],
      scope: { serverIds: [serverId] },
    });
    const miaId = await personIdOf(h, "mia@example.com");
    const mine = await mia.post("/notification-channels", {
      name: "Mine",
      type: "webhook",
      fields: { url: "https://mia.example.com/hook" },
      events: ["server.alert"],
    });
    expect(mine.status).toBe(201);
    // Mia's invitation.
    h.outside.emails.length = 0;

    expect((await mia.post(`/servers/${serverId}/alerts/test`, {})).body).toEqual({
      channels: 1,
      message: "Test alert sent to 1 channel.",
    });
    expect(await counted(miaId)).toBe(1);
    await dispatchNotifications(h.services, silentLogger);
    expect(posted).toEqual(["mia.example.com"]);
    // The owner's channel, which Mia wasn't given, sent nothing for her test.
    expect(h.outside.emails).toHaveLength(0);

    // The owner sees both: one webhook and one mail per address, all counted.
    posted.length = 0;
    expect((await owner.post(`/servers/${serverId}/alerts/test`, {})).body).toEqual({
      channels: 2,
      message: "Test alert sent to 2 channels.",
    });
    expect(await counted(ownerId)).toBe(6);
    await dispatchNotifications(h.services, silentLogger);
    expect(posted).toEqual(["mia.example.com"]);
    expect(h.outside.emails.map((email) => email.to).sort()).toEqual([
      "team0@acme.test",
      "team1@acme.test",
      "team2@acme.test",
      "team3@acme.test",
      "team4@acme.test",
    ]);
  });

  test("a test whose messages are more than the day's 50 is refused, even as the day's first, and sends nothing", async () => {
    await workspaceEmail();
    await teamMail("Team mail", 30, "team");
    const other = await teamMail("Other mail", 30, "other");
    const limited = (await owner.post(`/servers/${serverId}/alerts/test`, {})).body;
    expect(limited).toMatchObject({ channels: 0, limited: true });
    const minutes = Number(LIMITED.exec(limited.message)?.[1]);
    expect(minutes).toBeGreaterThanOrEqual(24 * 60 - 1);
    expect(minutes).toBeLessThanOrEqual(24 * 60);
    expect(await counted(ownerId)).toBe(0);
    expect(await h.test.db.selectFrom("notification_outbox").select("id").execute()).toHaveLength(
      0,
    );
    await dispatchNotifications(h.services, silentLogger);
    expect(h.outside.emails).toHaveLength(0);

    // 30 fit what's left of the day; 20 more then go; one more doesn't.
    expect((await owner.delete(`/notification-channels/${other}`)).status).toBe(200);
    expect((await owner.post(`/servers/${serverId}/alerts/test`, {})).body).toMatchObject({
      channels: 1,
    });
    expect(await counted(ownerId)).toBe(30);
    // Out of the hour (so only the day counts).
    await h.test.db
      .updateTable("attempt_record")
      .set({ attempted_at: new Date(Date.now() - 2 * 3_600_000) })
      .execute();
    const to = (count: number) =>
      Array.from({ length: count }, (_, n) => `late${n}@acme.test`).join(", ");
    const test = (count: number) =>
      owner.post("/notification-channels/test", {
        type: "resend",
        fields: { workspaceEmail: true, to: to(count) },
      });
    expect((await test(21)).body.message).toMatch(LIMITED);
    expect((await test(20)).body.ok).toBe(true);
    expect(await counted(ownerId)).toBe(50);
  });
});
