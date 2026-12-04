import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { resendEndpoint } from "../src/email/resend.ts";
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
 * Round U2 (spec 32.6, 32.7) through the API, the way the console uses it:
 * - Add user's policies: several existing ones and one made inline with "New policy". Making the
 *   policy is its own call to the Access policies tab's route, with its rules; the invitation
 *   (or the account with a password) comes second, and a policy made for an invitation that
 *   then fails stays.
 * - API keys' Resend card: the same stored setting as Members' invitation emails, through the
 *   same routes and the same rule for who may change it, showing only the key's last 4.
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
  h.services.instanceEmail = INSTANCE_RESEND;
  h.services.instanceEmailProblem = null;
  owner = await setUpNamedOwner(h);
});

async function policy(by: Browser, name: string, capabilities: string[] = []) {
  return by.post("/workspace/policies", { name, capabilities });
}

describe("Add user with policies, and New policy in the same dialog (spec 32.6)", () => {
  test("an invitation with two existing policies and one made inline gives all three", async () => {
    const developers = await owner.post("/workspace/policies", {
      name: "Developers",
      description: "Builds and deploys the team's apps.",
      capabilities: ["projects.create", "services.create"],
      scope: { allServers: true },
    });
    const support = await policy(owner, "Support", ["ssh-keys.use"]);
    expect(developers.status).toBe(201);
    expect(support.status).toBe(201);
    // "New policy" in Add user: a name and capabilities, saved with the Access policies route.
    const inline = await policy(owner, "Release managers", ["projects.delete", "services.delete"]);
    expect(inline.status).toBe(201);
    expect(inline.body.policy).toMatchObject({
      name: "Release managers",
      description: "",
      capabilities: ["projects.delete", "services.delete"],
      scope: { allProjects: false, projectIds: [], allServers: false, allGitAccounts: false },
      holders: [],
    });

    const ids = [developers.body.policy.id, support.body.policy.id, inline.body.policy.id];
    const invited = await owner.post("/workspace/invitations", {
      email: "dev@example.com",
      role: "member",
      policyIds: ids,
    });
    expect(invited.status).toBe(201);
    expect(invited.body.invitation.policies.map((item: { name: string }) => item.name)).toEqual([
      "Developers",
      "Release managers",
      "Support",
    ]);

    // Accepting gives the member all three.
    const dev = await addMemberThroughInvitation(h, owner, "dev2@example.com", {
      policyIds: ids,
      name: "Dee Veloper",
    });
    expect((await dev.get("/workspace")).body.role).toBe("member");
    const access = await owner.get(
      `/workspace/members/${await personIdOf(h, "dev2@example.com")}/access`,
    );
    expect(access.body.policies.map((item: { name: string }) => item.name).sort()).toEqual([
      "Developers",
      "Release managers",
      "Support",
    ]);
    const listed = (await owner.get("/workspace/policies")).body.policies as {
      name: string;
      holders: { email: string }[];
    }[];
    expect(listed.find((item) => item.name === "Release managers")?.holders).toEqual([
      expect.objectContaining({ email: "dev2@example.com" }),
    ]);
  });

  test("a new policy follows the Access policies tab's rules", async () => {
    await policy(owner, "QA");
    const duplicate = await policy(owner, "qa");
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.fields.name).toBe('There is already a policy called "qa".');
    const unnamed = await policy(owner, "   ");
    expect(unnamed.status).toBe(400);
    expect(unnamed.body.error.fields.name).toBe("Enter a name for the policy.");
    const long = await policy(owner, "x".repeat(61));
    expect(long.status).toBe(400);
    expect(long.body.error.fields.name).toBe("Use at most 60 characters.");
    const unknown = await policy(owner, "Rockets", ["rockets.launch"]);
    expect(unknown.status).toBe(400);
    expect((await owner.get("/workspace/policies")).body.count).toBe(1);
  });

  test("when the invitation then fails, the new policy stays", async () => {
    await addMemberThroughInvitation(h, owner, "mia@example.com");
    const made = await policy(owner, "Testers", ["services.create"]);
    expect(made.status).toBe(201);
    const failed = await owner.post("/workspace/invitations", {
      email: "mia@example.com",
      role: "member",
      policyIds: [made.body.policy.id],
    });
    expect(failed.status).toBe(409);
    expect(failed.body.error.fields.email).toBe("User is already a member of this workspace");
    const kept = (await owner.get("/workspace/policies")).body.policies as { name: string }[];
    expect(kept.map((item) => item.name)).toEqual(["Testers"]);
    // An admin can't hold policies, so asking for one is refused without creating anything.
    const admin = await owner.post("/workspace/invitations", {
      email: "ada@example.com",
      role: "admin",
      policyIds: [made.body.policy.id],
    });
    expect(admin.status).toBe(400);
    expect(admin.body.error.fields.policyIds).toBe("Access policies are for members only.");
    expect((await owner.get("/workspace/invitations")).body.invitations).toEqual([]);
  });

  test("set a password with a new policy: the account starts with it", async () => {
    const made = await policy(owner, "Night shift", ["notifications.manage"]);
    const added = await owner.post("/workspace/members", {
      email: "nora@example.com",
      role: "member",
      policyIds: [made.body.policy.id],
      password: "nora's long password",
    });
    expect(added.status).toBe(201);
    expect(added.body.member.access.policies).toEqual([
      { id: made.body.policy.id, name: "Night shift" },
    ]);
    const nora = h.browser({ peer: "203.0.113.200" });
    expect((await nora.signIn("nora@example.com", "nora's long password")).status).toBe(200);
    expect((await nora.get("/workspace")).body.capabilities).toEqual(["notifications.manage"]);
  });

  test("people who may not manage policies can't create one, or invite with one", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    const refused = await policy(mia, "Mine");
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toStartWith("Only owners and admins can");
    expect((await mia.get("/workspace")).body.can.managePolicies).toBe(false);
    expect((await owner.get("/workspace")).body.can.managePolicies).toBe(true);
    expect((await owner.get("/workspace/policies")).body.count).toBe(0);
  });
});

describe("Resend in the keys section is the workspace's email setting (spec 32.7)", () => {
  const KEY = "re_card_key_1a2b3c9876";

  test("saved from the card, it shows in Members; only the last 4 characters are shown", async () => {
    // What the card sends: the key and the From address, as Members' dialog does.
    const saved = await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: KEY,
      from: "Acme <team@acme.test>",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.message).toBe(
      "Saved. A test email was sent to owner@example.com. Check that it arrived.",
    );
    const view = await owner.get("/workspace/email");
    expect(view.body).toMatchObject({
      on: true,
      source: "workspace",
      detail: "Sent from Acme <team@acme.test> with your Resend key re_…9876.",
      canManage: true,
      workspace: {
        provider: "resend",
        sender: "Acme <team@acme.test>",
        secretReadable: true,
        resendKey: { lastFour: "9876", addedBy: { name: "Olivia Owner" } },
      },
    });
    expect(Date.parse(view.body.workspace.resendKey.addedAt)).toBeGreaterThan(Date.now() - 60_000);
    // The key itself never comes back.
    expect(JSON.stringify(view.body)).not.toContain("1a2b3c");
    expect(JSON.stringify(saved.body)).not.toContain("1a2b3c");
    // Invitations now go out with it.
    await owner.post("/workspace/invitations", { email: "dev@example.com", role: "member" });
    expect(h.outside.lastEmailTo("dev@example.com")).toMatchObject({
      from: "Acme <team@acme.test>",
      apiKey: KEY,
    });
  });

  test("changed in Members, the card shows it: a new From keeps the key, Replace changes it", async () => {
    await owner.put("/workspace/email", { provider: "resend", apiKey: KEY, from: "a@acme.test" });
    const first = (await owner.get("/workspace/email")).body.workspace.resendKey;
    // Members' dialog with the key left empty keeps the saved one.
    const sender = await owner.put("/workspace/email", { provider: "resend", from: "b@acme.test" });
    expect(sender.status).toBe(200);
    const kept = (await owner.get("/workspace/email")).body.workspace;
    expect(kept.sender).toBe("b@acme.test");
    expect(kept.resendKey).toEqual(first);
    // Replace on the card.
    const replaced = await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: "re_second_key_0000aaaa",
      from: "b@acme.test",
    });
    expect(replaced.status).toBe(200);
    expect((await owner.get("/workspace/email")).body.workspace.resendKey.lastFour).toBe("aaaa");
  });

  test("the key is checked the same way in both places", async () => {
    const short = await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: "re_12",
      from: "team@acme.test",
    });
    expect(short.status).toBe(400);
    expect(short.body.error.fields.apiKey).toBe("Paste the whole key.");
    const wrong = await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: "sk_live_12345678",
      from: "team@acme.test",
    });
    expect(wrong.body.error.fields.apiKey).toBe(
      "That doesn't look like a Resend API key. Resend keys start with re_.",
    );
    const sender = await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: KEY,
      from: "not an address",
    });
    expect(sender.status).toBe(400);
    expect(sender.body.error.fields.from).toBe(
      "Enter the sender as team@yourdomain.com or Your Team <team@yourdomain.com>.",
    );
    expect((await owner.get("/workspace/email")).body.workspace).toBeNull();
  });

  test("Remove on the card turns Members' invitation emails off too", async () => {
    await owner.put("/workspace/email", { provider: "resend", apiKey: KEY, from: "a@acme.test" });
    const removed = await owner.delete("/workspace/email");
    expect(removed.status).toBe(200);
    expect(removed.body.settings).toMatchObject({ source: "instance", workspace: null });
    expect(
      await h.test.db
        .selectFrom("workspace_secret")
        .select("kind")
        .where("kind", "=", "email-resend-key")
        .execute(),
    ).toEqual([]);
  });

  test("a workspace on SMTP shows no Resend key; adding one on the card switches it", async () => {
    await owner.put("/workspace/email", {
      provider: "smtp",
      host: "smtp.acme.test",
      port: 587,
      security: "starttls",
      username: "mailer",
      password: "smtp password",
      from: "team@acme.test",
    });
    expect((await owner.get("/workspace/email")).body.workspace).toMatchObject({
      provider: "smtp",
      resendKey: null,
    });
    await owner.put("/workspace/email", {
      provider: "resend",
      apiKey: KEY,
      from: "team@acme.test",
    });
    const after = (await owner.get("/workspace/email")).body.workspace;
    expect(after).toMatchObject({
      provider: "resend",
      smtp: null,
      resendKey: { lastFour: "9876" },
    });
    expect(
      (await h.test.db.selectFrom("workspace_secret").select("kind").execute()).map(
        (row) => row.kind,
      ),
    ).toEqual(["email-resend-key"]);
  });

  test("who may change it follows the Members rule: owners and admins, not members", async () => {
    const ada = await addMemberThroughInvitation(h, owner, "ada@example.com", { role: "admin" });
    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    expect((await ada.get("/workspace/email")).body.canManage).toBe(true);
    expect(
      (await ada.put("/workspace/email", { provider: "resend", apiKey: KEY, from: "a@acme.test" }))
        .status,
    ).toBe(200);
    expect((await ada.get("/workspace")).body.can).toMatchObject({
      manageEmail: true,
      manageApiKeys: true,
    });
    for (const reply of [
      await mia.get("/workspace/email"),
      await mia.put("/workspace/email", { provider: "resend", apiKey: KEY, from: "m@acme.test" }),
      await mia.delete("/workspace/email"),
    ]) {
      expect(reply.status).toBe(403);
    }
    expect((await mia.get("/workspace")).body.can.manageEmail).toBe(false);
  });

  test("mail that proves an address still goes only through the install's settings (spec 31)", async () => {
    await owner.put("/workspace/email", { provider: "resend", apiKey: KEY, from: "a@acme.test" });
    h.outside.emails.length = 0;
    const asked = await owner.post("/me/email", {
      email: "olivia@new.example",
      currentPassword: PASSWORD,
    });
    expect(asked.status).toBe(200);
    let mail = h.outside.lastEmailTo("olivia@new.example");
    for (let i = 0; i < 100 && !mail; i++) {
      await Bun.sleep(20);
      mail = h.outside.lastEmailTo("olivia@new.example");
    }
    expect(mail?.subject).toBe("Confirm your new Nearzero email address");
    expect(mail?.apiKey).toBe(INSTANCE_RESEND.apiKey);
    expect(h.outside.emails.some((email) => email.apiKey === KEY)).toBe(false);
  });
});

describe("Resend's address (test installs)", () => {
  test("NEARZERO_RESEND_API_URL points sending at a test install's own, else Resend's API", () => {
    expect(resendEndpoint({})).toBe("https://api.resend.com/emails");
    expect(resendEndpoint({ NEARZERO_RESEND_API_URL: " http://127.0.0.1:5999/ " })).toBe(
      "http://127.0.0.1:5999/emails",
    );
    expect(resendEndpoint({ NEARZERO_RESEND_API_URL: "" })).toBe("https://api.resend.com/emails");
  });
});
