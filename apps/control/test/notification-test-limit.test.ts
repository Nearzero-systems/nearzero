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

  test("50 a day: older messages still count for the day, and the answer says when the oldest leaves", async () => {
    // 50 sent two hours ago: the hour is clear, the day isn't.
    await h.test.db
      .insertInto("attempt_record")
      .values(
        Array.from({ length: 50 }, () => ({
          bucket: "test-message",
          subject: ownerId,
          attempted_at: new Date(Date.now() - 2 * 3_600_000),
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
