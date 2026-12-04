import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { checkChannel } from "@nearzero/shared";
import { sql } from "kysely";
import { silentLogger } from "../src/log.ts";
import { dispatchNotifications } from "../src/notifications/dispatcher.ts";
import { emitDeployEvent } from "../src/notifications/emit.ts";
import { setNotificationTransport } from "../src/notifications/transport.ts";
import { defaultObjects } from "../src/services.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, addServer, makeProject, makeService } from "./support/projects.ts";

/**
 * Spec 32.23a, "The Resend card is true" (and 32.7): an email notification channel can send
 * through the workspace's email settings, the same key and From address the Resend card and
 * Members set, and new email channels do unless they're given their own. The install's own
 * email settings are never used for notifications. Beside a given service sits a hidden one, so
 * the mail a member's channel sends through the workspace's key is still only theirs to see.
 */

setDefaultTimeout(120_000);

let h: Harness;
let owner: Browser;
let member: Browser;
let workspaceId = "";
const ids: Record<string, string> = {};

const WORKSPACE_KEY = "re_workspace_key_5a6b7c8d";
const WORKSPACE_FROM = "Acme Ops <ops@acme.test>";
const NO_SETTINGS =
  "this workspace has no email settings of its own; add a Resend key in Settings → API keys, or give this channel its own email settings";

// biome-ignore lint/suspicious/noExplicitAny: tests read whatever JSON was posted.
type Body = Record<string, any>;
/** What channels with their own settings posted through the notification transport. */
const posted: { url: string; auth: string; body: Body }[] = [];

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects: defaultObjects() } });
  setNotificationTransport(h.services, {
    http: async (input, init) => {
      posted.push({
        url: String(input),
        auth: new Headers(init?.headers).get("authorization") ?? "",
        body: JSON.parse(String(init?.body ?? "{}")) as Body,
      });
      return Response.json({ id: "email_1" }, { status: 200 });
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
  await sql`truncate notification_outbox, notification_channel, project, server, deployment cascade`.execute(
    h.test.db,
  );
  posted.length = 0;
  owner = await setUpNamedOwner(h);
  workspaceId = (await owner.get("/workspace")).body.workspace.id;
  ids.server = await addServer(h, owner, "Alphasrv");
  const alpha = await makeProject(owner, "Alphaproj");
  const zulu = await makeProject(owner, "Zuluproj");
  ids.alphaProject = alpha.projectId;
  ids.alphaEnv = alpha.environments.development as string;
  ids.zuluProject = zulu.projectId;
  ids.zuluEnv = zulu.environments.development as string;
  for (const [name, env] of [
    ["alphaweb", ids.alphaEnv],
    ["zuluweb", ids.zuluEnv],
  ] as const) {
    ids[name] = (
      await makeService(owner, env as string, { kind: "redis", name, serverId: ids.server })
    ).service.id;
  }
  // Mia manages channels and was given alphaweb's project, not zuluweb's.
  member = await addMember(h, owner, "mia@example.com", {
    capabilities: ["notifications.manage"],
    scope: { projectIds: [ids.alphaProject], serverIds: [ids.server] },
  });
  h.outside.emails.length = 0;
});

/** The workspace's own email settings, as the Resend card saves them. */
async function workspaceResend(): Promise<void> {
  const saved = await owner.put("/workspace/email", {
    provider: "resend",
    apiKey: WORKSPACE_KEY,
    from: WORKSPACE_FROM,
  });
  expect(saved.status).toBe(200);
  // Saving sends the owner a test email; only what channels send counts below.
  h.outside.emails.length = 0;
}

async function failedDeploy(service: "alphaweb" | "zuluweb"): Promise<void> {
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
      server_id: ids.server as string,
      server_name: "Alphasrv",
      trigger: "manual",
      status: "failed",
      error: `${service}'s container exited with code 1.`,
      finished_at: new Date(),
    } as never)
    .returning("id")
    .executeTakeFirstOrThrow();
  await emitDeployEvent(h.test.db, silentLogger, (row as { id: string }).id);
}

const dispatch = () => dispatchNotifications(h.services, silentLogger);

describe("email channels send with the workspace's email settings (spec 32.23a, 32.7)", () => {
  test("a new email channel with no settings of its own uses the workspace's key and From; its mail is still only what its person sees", async () => {
    await workspaceResend();
    const made = await member.post("/notification-channels", {
      name: "Mail",
      type: "email",
      fields: { to: "mia@example.com, pager@example.com" },
      events: ["deploy.failed"],
    });
    expect(made.status).toBe(201);
    expect(made.body.channel.settings).toEqual({
      workspaceEmail: true,
      to: ["mia@example.com", "pager@example.com"],
    });
    expect(made.body.channel.secrets).toEqual({ password: { saved: false, hint: null } });
    const sealed = await h.test.db
      .selectFrom("notification_channel")
      .select("secrets_sealed")
      .executeTakeFirstOrThrow();
    expect(sealed.secrets_sealed).toBeNull();

    // Test notification goes out the same way, one mail to each address.
    const tested = await member.post("/notification-channels/test", {
      type: "email",
      fields: { workspaceEmail: true, to: "mia@example.com" },
      name: "Mail",
    });
    expect(tested.body).toEqual({
      ok: true,
      message: "Test sent. Check Email (SMTP) for the message.",
    });
    expect(h.outside.emails).toHaveLength(1);
    expect(h.outside.emails[0]).toMatchObject({
      to: "mia@example.com",
      from: WORKSPACE_FROM,
      apiKey: WORKSPACE_KEY,
      via: "resend",
      subject: "Test notification from Nearzero",
    });
    h.outside.emails.length = 0;

    // A hidden service's failed deploy beside a given one's: only the given one is mailed.
    await failedDeploy("zuluweb");
    await failedDeploy("alphaweb");
    expect(await dispatch()).toMatchObject({ fannedOut: 2, sent: 1, failed: 0 });
    expect(h.outside.emails.map((mail) => mail.to).sort()).toEqual([
      "mia@example.com",
      "pager@example.com",
    ]);
    for (const mail of h.outside.emails) {
      expect(mail).toMatchObject({ from: WORKSPACE_FROM, apiKey: WORKSPACE_KEY });
      expect(mail.subject).toContain("alphaweb");
      expect(JSON.stringify(mail)).not.toContain("zuluweb");
    }
    // Nothing went out through the install's key, nor through the channel transport.
    expect(h.outside.emails.some((mail) => mail.apiKey === INSTANCE_RESEND.apiKey)).toBe(false);
    expect(posted).toHaveLength(0);
  });

  test("a Resend channel does the same; one on a workspace that sends through SMTP uses its SMTP server", async () => {
    await workspaceResend();
    const resend = await owner.post("/notification-channels", {
      name: "Resend",
      type: "resend",
      fields: { to: "ops@example.com" },
      events: ["deploy.failed"],
    });
    expect(resend.status).toBe(201);
    expect(resend.body.channel.settings).toEqual({ workspaceEmail: true, to: ["ops@example.com"] });
    expect(resend.body.channel.secrets).toEqual({ apiKey: { saved: false, hint: null } });
    const tested = await owner.post("/notification-channels/test", {
      type: "resend",
      channelId: resend.body.channel.id,
      fields: { to: "ops@example.com" },
    });
    expect(tested.body.ok).toBe(true);
    expect(h.outside.lastEmailTo("ops@example.com")).toMatchObject({
      from: WORKSPACE_FROM,
      apiKey: WORKSPACE_KEY,
    });

    // Members & access switches the workspace to SMTP: the channel follows it.
    const smtp = await owner.put("/workspace/email", {
      provider: "smtp",
      host: "smtp.acme.test",
      port: 587,
      security: "starttls",
      username: "mailer",
      password: "smtp-password-1",
      from: "Acme SMTP <smtp@acme.test>",
    });
    expect(smtp.status).toBe(200);
    h.outside.emails.length = 0;
    await failedDeploy("alphaweb");
    expect(await dispatch()).toMatchObject({ sent: 1, failed: 0 });
    expect(h.outside.emails).toHaveLength(1);
    expect(h.outside.emails[0]).toMatchObject({
      to: "ops@example.com",
      from: "Acme SMTP <smtp@acme.test>",
      via: "smtp",
      smtp: { host: "smtp.acme.test", username: "mailer" },
    });
  });

  test("with no workspace email settings it sends nothing and says why; the install's settings aren't used", async () => {
    const made = await member.post("/notification-channels", {
      name: "Mail",
      type: "email",
      fields: { to: "mia@example.com" },
      events: ["deploy.failed"],
    });
    expect(made.status).toBe(201);
    const tested = await member.post("/notification-channels/test", {
      type: "email",
      channelId: made.body.channel.id,
      fields: { to: "mia@example.com" },
    });
    expect(tested.body).toEqual({ ok: false, message: `Test failed: ${NO_SETTINGS}` });
    await failedDeploy("alphaweb");
    expect(await dispatch()).toMatchObject({ fannedOut: 1, sent: 0, retrying: 1 });
    expect(h.outside.emails).toHaveLength(0);
    const list = await member.get("/notification-channels");
    expect(list.body.channels[0].lastFailure).toBe(`Last delivery failed: ${NO_SETTINGS}`);
  });

  test("a channel given its own settings keeps using them; switching to the workspace's drops them", async () => {
    await workspaceResend();
    const own = await member.post("/notification-channels", {
      name: "Own",
      type: "resend",
      fields: { apiKey: "re_channel_own_key_9999", from: "mia@acme.test", to: "mia@example.com" },
      events: ["deploy.failed"],
    });
    expect(own.status).toBe(201);
    expect(own.body.channel.settings).toEqual({
      workspaceEmail: false,
      from: "mia@acme.test",
      to: ["mia@example.com"],
    });
    expect(own.body.channel.secrets).toEqual({ apiKey: { saved: true, hint: null } });
    await failedDeploy("alphaweb");
    expect(await dispatch()).toMatchObject({ sent: 1 });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.url).toBe("https://api.resend.com/emails");
    expect(posted[0]?.auth).toBe("Bearer re_channel_own_key_9999");
    expect(posted[0]?.body.from).toBe("mia@acme.test");
    expect(h.outside.emails).toHaveLength(0);

    // Turned on, its own key and From are gone.
    const switched = await member.patch(`/notification-channels/${own.body.channel.id}`, {
      fields: { workspaceEmail: true, to: "mia@example.com" },
    });
    expect(switched.status).toBe(200);
    expect(switched.body.channel.settings).toEqual({
      workspaceEmail: true,
      to: ["mia@example.com"],
    });
    expect(switched.body.channel.secrets).toEqual({ apiKey: { saved: false, hint: null } });
    posted.length = 0;
    await failedDeploy("alphaweb");
    expect(await dispatch()).toMatchObject({ sent: 1 });
    expect(posted).toHaveLength(0);
    expect(h.outside.lastEmailTo("mia@example.com")).toMatchObject({ apiKey: WORKSPACE_KEY });

    // Turned off again, it needs its own key.
    const back = await member.patch(`/notification-channels/${own.body.channel.id}`, {
      fields: { workspaceEmail: false, from: "mia@acme.test", to: "mia@example.com" },
    });
    expect(back.status).toBe(400);
    expect(back.body.error.fields["fields.apiKey"]).toBe("API key is required.");
  });

  test("an email channel saved before the choice existed keeps its own settings, also when edited", async () => {
    const id = crypto.randomUUID();
    await h.test.db
      .insertInto("notification_channel")
      .values({
        id,
        workspace_id: workspaceId,
        name: "Old SMTP",
        type: "email",
        settings: JSON.stringify({
          host: "smtp.old.test",
          port: 587,
          username: "",
          from: "old@acme.test",
          to: ["ops@example.com"],
        }),
        secrets_sealed: null,
        events: ["deploy.failed"],
      } as never)
      .execute();
    const listed = (await owner.get("/notification-channels")).body.channels[0];
    expect(listed.settings).toMatchObject({ workspaceEmail: false, host: "smtp.old.test" });
    // An edit through the API that doesn't mention it keeps it as it was.
    const renamed = await owner.patch(`/notification-channels/${id}`, {
      fields: { host: "smtp.old.test", port: 587, from: "old@acme.test", to: "ops@example.com" },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.channel.settings).toMatchObject({
      workspaceEmail: false,
      host: "smtp.old.test",
    });
  });
});

describe("checking an email channel's fields (spec 32.23a)", () => {
  test("new: the workspace's settings unless any of its own is typed; said outright, it wins", () => {
    expect(checkChannel("email", { to: "a@example.com" })).toEqual({
      settings: { workspaceEmail: true, to: ["a@example.com"] },
      secrets: {},
      problems: {},
    });
    expect(checkChannel("resend", { to: "a@example.com" }).settings.workspaceEmail).toBe(true);
    const own = checkChannel("email", { host: "smtp.example.com", to: "a@example.com" });
    expect(own.settings.workspaceEmail).toBe(false);
    expect(own.problems).toEqual({
      port: "Port is required.",
      from: "From address is required.",
    });
    // On the workspace's settings, its own are ignored and never kept.
    expect(
      checkChannel("resend", {
        workspaceEmail: true,
        apiKey: "re_x_1234",
        from: "a@example.com",
        to: "a@example.com",
      }),
    ).toEqual({
      settings: { workspaceEmail: true, to: ["a@example.com"] },
      secrets: {},
      problems: {},
    });
    expect(checkChannel("resend", { workspaceEmail: false, to: "a@example.com" }).problems).toEqual(
      { apiKey: "API key is required.", from: "From address is required." },
    );
    // Still needs somewhere to send.
    expect(checkChannel("email", {}).problems).toEqual({ to: "To addresses is required." });
  });

  test("edit: as saved unless said outright", () => {
    const savedWorkspace = {
      settings: { workspaceEmail: true, to: ["a@example.com"] },
      secrets: {},
    };
    expect(
      checkChannel("email", { host: "h.example.com", to: "a@example.com" }, savedWorkspace)
        .settings,
    ).toEqual({ workspaceEmail: true, to: ["a@example.com"] });
    const savedOwn = {
      settings: { host: "h.example.com", port: 25, from: "a@example.com", to: ["a@example.com"] },
      secrets: {},
    };
    expect(checkChannel("email", { to: "a@example.com" }, savedOwn).problems.host).toBe(
      "SMTP server is required.",
    );
  });
});
