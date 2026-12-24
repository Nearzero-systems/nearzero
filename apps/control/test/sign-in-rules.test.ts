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
import { totpCode, totpStep } from "../src/security/totp.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  PASSWORD,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";

/**
 * Settings → Sign-in & security without an identity provider (spec 49.2, 49.3, 49.8): two-factor
 * required for a workspace, its reset, the session list and length, and the access report.
 */

setDefaultTimeout(120_000);

let h: Harness;
let owner: Browser;

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND });
});
afterAll(async () => {
  await h.drop();
});
beforeEach(async () => {
  await h.reset();
  owner = await setUpNamedOwner(h);
});

async function turnOnTwoFactor(browser: Browser): Promise<string> {
  const setup = await browser.post("/me/two-factor/setup", { password: PASSWORD });
  expect(setup.status).toBe(200);
  const enabled = await browser.post("/me/two-factor/enable", {
    code: totpCode(setup.body.secret, totpStep(Date.now())),
  });
  expect(enabled.status).toBe(200);
  return setup.body.secret as string;
}

const require2fa = (browser: Browser, required = true) =>
  browser.put("/workspace/security/two-factor", { required });

describe("two-factor required for a workspace", () => {
  test("whoever turns it on uses it first; then nobody without it gets anything", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const early = await require2fa(owner);
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe(
      "Turn on two-factor for your own account first, in Profile. Then require it for everyone.",
    );
    expect((await mia.get("/workspace")).status).toBe(200);

    await turnOnTwoFactor(owner);
    const on = await require2fa(owner);
    expect(on.status).toBe(200);
    expect(on.body.twoFactor).toMatchObject({ required: true, covered: 1, total: 2 });
    expect(on.body.twoFactor.without).toEqual([
      expect.objectContaining({ name: "Mia Member", email: "mia@example.com", isYou: false }),
    ]);

    // Every workspace endpoint refuses, reads and changes alike.
    for (const [method, path] of [
      ["GET", "/workspace"],
      ["GET", "/projects"],
      ["GET", "/servers"],
      ["GET", "/audit-events"],
      ["GET", "/agent/sessions"],
      ["POST", "/projects"],
    ] as const) {
      const reply = await mia.request(method, path, method === "POST" ? { name: "X" } : undefined);
      expect([path, reply.status]).toEqual([path, 403]);
      expect(reply.body.error).toMatchObject({
        code: "sign_in_step_required",
        message: "Acme Inc. requires two-factor sign-in. Turn it on for your account to continue.",
      });
    }
    // Their own account stays reachable, and says what to do.
    const session = await mia.get("/auth/session");
    expect(session.body.securityStep).toMatchObject({
      kind: "two-factor",
      workspaceName: "Acme Inc.",
    });
    await turnOnTwoFactor(mia);
    expect((await mia.get("/workspace")).status).toBe(200);
    expect((await mia.get("/auth/session")).body.securityStep).toBeNull();

    // It can't be turned off while it's required.
    const off = await mia.post("/me/two-factor/disable", { password: PASSWORD });
    expect(off.status).toBe(409);
    expect(off.body.error.message).toBe(
      "Acme Inc. requires two-factor sign-in, so it can't be turned off.",
    );
    expect((await mia.get("/me")).body.twoFactorRequiredBy).toEqual(["Acme Inc."]);
    await require2fa(owner, false);
    expect((await mia.post("/me/two-factor/disable", { password: PASSWORD })).status).toBe(200);
  });

  test("their other workspace still works, but not the server's controls", async () => {
    const ada = await addMemberThroughInvitation(h, owner, "ada@example.com", {
      role: "admin",
      name: "Ada Admin",
    });
    await turnOnTwoFactor(owner);
    await require2fa(owner);
    // Ada's own workspace asks for nothing.
    const personal = await h.test.db
      .selectFrom("workspace")
      .select("id")
      .where("is_personal", "=", true)
      .where("created_by", "=", await personIdOf(h, "ada@example.com"))
      .executeTakeFirstOrThrow();
    expect((await ada.post(`/workspaces/${personal.id}/switch`)).status).toBe(200);
    const there = await ada.get("/workspace");
    expect(there.status).toBe(200);
    // She administers the install through Acme Inc., whose rule she hasn't met.
    expect(there.body.isInstanceAdmin).toBe(false);
    expect((await ada.post("/workspaces", { name: "Another" })).status).toBe(403);
    await turnOnTwoFactor(ada);
    expect((await ada.get("/workspace")).body.isInstanceAdmin).toBe(true);
  });

  test("only owners and admins see or change it", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    expect((await mia.get("/workspace/security")).status).toBe(403);
    expect((await require2fa(mia)).status).toBe(403);
    expect((await mia.get("/workspace/security/access-report")).status).toBe(403);
    expect((await owner.put("/workspace/security/two-factor", { required: "yes" })).status).toBe(
      400,
    );
  });
});

describe("resetting someone's two-factor", () => {
  test("an administrator turns it off with their own password; the person is signed out and told", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const miaId = await personIdOf(h, "mia@example.com");
    const reset = (browser: Browser, id: string, password?: string) =>
      browser.post(`/workspace/members/${id}/reset-two-factor`, { password });
    expect((await reset(owner, miaId, PASSWORD)).status).toBe(409);
    await turnOnTwoFactor(mia);

    const list = await owner.get("/workspace/members");
    expect(list.body.canResetTwoFactor).toBe(true);
    expect(
      list.body.members.map((item: { person: { email: string }; twoFactor: boolean }) => [
        item.person.email,
        item.twoFactor,
      ]),
    ).toEqual([
      ["owner@example.com", false],
      ["mia@example.com", true],
    ]);

    const missing = await reset(owner, miaId);
    expect(missing.body.error.fields).toEqual({ password: "Enter your password." });
    const wrong = await reset(owner, miaId, "not the password");
    expect(wrong.body.error.fields).toEqual({ password: "Current password is incorrect" });
    expect((await mia.get("/me")).status).toBe(200);

    h.outside.emails.length = 0;
    const done = await reset(owner, miaId, PASSWORD);
    expect(done.status).toBe(200);
    expect(done.body.message).toBe(
      "Two-factor sign-in is off for Mia Member. They were signed out.",
    );
    expect((await mia.get("/me")).status).toBe(401);
    expect((await h.browser().signIn("mia@example.com")).body.status).toBe("signed_in");
    await Bun.sleep(50);
    expect(h.outside.lastEmailTo("mia@example.com")?.subject).toBe(
      "Your Nearzero two-factor sign-in was reset",
    );
  });

  test("not for yourself, the owner, or by someone who doesn't administer the server", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const ada = await addMemberThroughInvitation(h, owner, "ada@example.com", { role: "admin" });
    const eve = await addMemberThroughInvitation(h, owner, "eve@example.com", { role: "admin" });
    const id = (email: string) => personIdOf(h, email);
    const reset = async (browser: Browser, email: string) =>
      (
        await browser.post(`/workspace/members/${await id(email)}/reset-two-factor`, {
          password: PASSWORD,
        })
      ).status;
    await turnOnTwoFactor(eve);
    expect(await reset(owner, "owner@example.com")).toBe(403);
    expect(await reset(ada, "owner@example.com")).toBe(403);
    expect(await reset(ada, "eve@example.com")).toBe(403);
    expect(await reset(mia, "eve@example.com")).toBe(403);
    expect(await reset(owner, "eve@example.com")).toBe(200);
  });
});

describe("sessions", () => {
  test("Profile lists them and ends any but the current one", async () => {
    const phone = h.browser({
      peer: "203.0.113.77",
      headers: {
        "user-agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      },
    });
    await phone.signIn("owner@example.com");
    const third = h.browser();
    await third.signIn("owner@example.com");

    const list = (await owner.get("/me/sessions")).body.sessions;
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({ current: true, signedInWith: "Password" });
    const onPhone = list.find((item: { device: string }) => item.device === "Safari on iPhone");
    expect(onPhone).toMatchObject({ address: "203.0.113.77", current: false });

    // Someone else's list never holds it, and they can't end it.
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    expect((await mia.get("/me/sessions")).body.sessions).toHaveLength(1);
    await mia.delete(`/me/sessions/${onPhone.id}`);
    expect((await phone.get("/me")).status).toBe(200);

    expect((await owner.delete(`/me/sessions/${list[0].id}`)).status).toBe(409);
    expect((await owner.delete(`/me/sessions/${onPhone.id}`)).status).toBe(200);
    expect((await phone.get("/me")).status).toBe(401);
    expect((await owner.post("/me/sessions/end-others")).body.ended).toBe(1);
    expect((await third.get("/me")).status).toBe(401);
    expect((await owner.get("/me")).status).toBe(200);
  });

  test("a shorter length ends idle sessions at once and shortens the rest", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const idle = h.browser();
    await idle.signIn("mia@example.com");
    const { sessions } = (await mia.get("/me/sessions")).body;
    const other = sessions.find((item: { current: boolean }) => !item.current).id;
    await sql`update person_session set last_used_at = now() - interval '2 days' where id = ${other}`.execute(
      h.test.db,
    );
    const seen = await owner.get("/workspace/security");
    expect(seen.body.sessions).toEqual({ hours: 168, canChange: true });
    expect((await owner.put("/workspace/security/sessions", { hours: 13 })).status).toBe(400);
    const changed = await owner.put("/workspace/security/sessions", { hours: 12 });
    expect(changed.body).toEqual({
      hours: 12,
      ended: 1,
      message: "Saved. 1 session was signed out.",
    });
    expect((await idle.get("/me")).status).toBe(401);
    expect((await mia.get("/me")).status).toBe(200);
    const left = await h.test.db
      .selectFrom("person_session")
      .select(sql<number>`extract(epoch from expires_at - now()) / 3600`.as("hours"))
      .where("person_id", "=", await personIdOf(h, "mia@example.com"))
      .executeTakeFirstOrThrow();
    expect(Number(left.hours)).toBeLessThanOrEqual(12);
    // New sessions and their cookies use it too.
    const fresh = h.browser();
    const reply = await fresh.signIn("mia@example.com");
    expect(reply.setCookies.join()).toContain(`Max-Age=${12 * 3600}`);
  });

  test("only the server's administrators change the length", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    expect((await mia.put("/workspace/security/sessions", { hours: 12 })).status).toBe(403);
  });
});

describe("the access report", () => {
  test("has a row for each member and invitation, safe to open in a spreadsheet", async () => {
    await addMemberThroughInvitation(h, owner, "mia@example.com", { name: "=HYPERLINK(1)" });
    await owner.post("/workspace/invitations", {
      email: "new@example.com",
      role: "admin",
      policyIds: [],
    });
    const reply = await owner.get("/workspace/security/access-report");
    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-disposition")).toMatch(
      /^attachment; filename="access-report-acme-inc-\d{4}-\d\d-\d\d\.csv"$/,
    );
    const lines = new TextDecoder().decode(reply.body).trim().split("\r\n");
    expect(lines[0]).toBe(
      "Name,Email,Status,Role,Access policies,Direct access,Two-factor,Signs in with,Managed by SCIM,Joined or invited,Last active",
    );
    expect(lines).toHaveLength(4);
    expect(lines[1]).toStartWith(
      "Olivia Owner,owner@example.com,Member,Owner,Everything,No,Off,Password,No,20",
    );
    expect(lines[2]).toStartWith("'=HYPERLINK(1),mia@example.com,Member,Member,,No,Off,Password");
    expect(lines[3]).toStartWith(",new@example.com,Invited,Admin,Everything,No,,,No,20");
    const events = await owner.get("/audit-events?area=security");
    expect(events.body.events[0].summary).toBe("Downloaded the access report");
  });
});
