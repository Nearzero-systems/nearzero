import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHmac, sign as cryptoSign, generateKeyPairSync } from "node:crypto";
import { SESSION_COOKIE, SSO_COOKIE, SSO_NOTE_COOKIE } from "@nearzero/shared";
import { sql } from "kysely";
import { readIssuer } from "../src/company-sign-in/sso/oidc.ts";
import { hashToken } from "../src/security/tokens.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  nextPeer,
  personIdOf,
  type Reply,
  setUpNamedOwner,
} from "./support/harness.ts";
import {
  certificateFor,
  OidcTestProvider,
  rsaKeys,
  type SamlOptions,
  SamlTestProvider,
} from "./support/identity-provider.ts";

/** Single sign-on (spec 49.4, 49.5) against providers that answer rightly and wrongly. */

setDefaultTimeout(120_000);

/** Providers only send people back to an https address. */
const CONSOLE_URL = "https://console.example.com";

let h: Harness;
let owner: Browser;
let oidc: OidcTestProvider;
let saml: SamlTestProvider;

beforeAll(async () => {
  h = await createHarness({ consoleUrl: CONSOLE_URL, instanceEmail: INSTANCE_RESEND });
  saml = new SamlTestProvider();
});
afterAll(async () => {
  await h.drop();
});
beforeEach(async () => {
  await h.reset();
  owner = await setUpNamedOwner(h);
  oidc = new OidcTestProvider();
  h.outside.servers.set("id.example.com", oidc.http);
});

const oidcInput = (more: Record<string, unknown> = {}) => ({
  kind: "oidc",
  name: "Okta",
  domains: ["corp.example"],
  issuer: oidc.issuer,
  clientId: oidc.clientId,
  clientSecret: oidc.clientSecret,
  ...more,
});
const samlInput = (more: Record<string, unknown> = {}) => ({
  kind: "saml",
  name: "Entra",
  domains: ["corp.example"],
  metadata: saml.metadata(),
  ...more,
});

async function connect(input: Record<string, unknown>, enabled = true): Promise<string> {
  const saved = await owner.put("/workspace/security/sso", input);
  if (saved.status !== 200) throw new Error(JSON.stringify(saved.body));
  if (enabled) await owner.put("/workspace/security/sso/enabled", { enabled: true });
  return saved.body.connection.id;
}

const at = (reply: Reply) => reply.headers.get("location") ?? "";
const pathOf = (address: string) => {
  const url = new URL(address, CONSOLE_URL);
  return `${url.pathname.replace("/api/v1", "")}${url.search}`;
};
const note = (browser: Browser) => decodeURIComponent(browser.cookies.get(SSO_NOTE_COOKIE) ?? "");
const signedInAs = async (browser: Browser) => (await browser.get("/me")).body.email ?? null;
const newBrowser = () => h.browser({ peer: nextPeer() });

/** The whole way round with OpenID Connect; returns the last answer. */
async function throughOidc(browser: Browser, id: string, next = ""): Promise<Reply> {
  const start = await browser.get(`/sso/start?connection=${id}${next}`);
  expect(start.status).toBe(303);
  return browser.get(oidc.approve(at(start)));
}

async function post(browser: Browser, workspacePath: string, encoded: string): Promise<Reply> {
  // From the provider's page: another site, so the browser sends no cookies with it.
  const bare = h.browser();
  const reply = await bare.request(
    "POST",
    workspacePath,
    new TextEncoder().encode(new URLSearchParams({ SAMLResponse: encoded }).toString()),
    {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://saml.example.com",
      "sec-fetch-site": "cross-site",
    },
  );
  for (const [name, value] of bare.cookies) browser.cookies.set(name, value);
  return reply;
}

async function throughSaml(
  browser: Browser,
  id: string,
  options: SamlOptions = {},
): Promise<Reply> {
  const start = await browser.get(`/sso/start?connection=${id}`);
  expect(start.status).toBe(303);
  const request = saml.request(at(start));
  const posted = await post(browser, pathOf(request.acsUrl), saml.answer(request, options));
  expect(posted.status).toBe(303);
  return at(posted).includes("/saml/finish?") ? browser.get(pathOf(at(posted))) : posted;
}

const problem = async () =>
  (await owner.get("/workspace/security/sso")).body.connection.lastProblem?.message ?? null;

describe("the connection", () => {
  test("is saved off, without its secret, and only by the server's administrators", async () => {
    const empty = await owner.get("/workspace/security/sso");
    expect(empty.body).toMatchObject({
      canChange: true,
      address: CONSOLE_URL,
      redirectUrl: `${CONSOLE_URL}/api/v1/sso/oidc/callback`,
      connection: null,
    });
    const id = await connect(oidcInput({ domains: [" Corp.Example ", "@corp.example"] }), false);
    const seen = await owner.get("/workspace/security/sso");
    expect(seen.body.connection).toMatchObject({
      id,
      kind: "oidc",
      enabled: false,
      domains: ["corp.example"],
      issuer: oidc.issuer,
      addPeople: true,
      newRole: "member",
    });
    expect(JSON.stringify(seen.body)).not.toContain(oidc.clientSecret);
    const row = await h.test.db
      .selectFrom("sso_connection")
      .select("oidc_secret_sealed")
      .executeTakeFirstOrThrow();
    expect(row.oidc_secret_sealed).not.toContain(oidc.clientSecret);

    // The secret may be left out for the same issuer, never for another.
    expect(
      (await owner.put("/workspace/security/sso", oidcInput({ clientSecret: "" }))).status,
    ).toBe(200);
    oidc.issuer = "https://id2.example.com";
    h.outside.servers.set("id2.example.com", oidc.http);
    const moved = await owner.put("/workspace/security/sso", oidcInput({ clientSecret: "" }));
    expect(moved.body.error.fields).toEqual({ clientSecret: "Enter the client secret." });

    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    expect((await mia.get("/workspace/security/sso")).status).toBe(403);
    expect((await mia.put("/workspace/security/sso", oidcInput())).status).toBe(403);
    // Off, so nothing on the sign-in page and no way to begin.
    expect((await newBrowser().get("/sso/options")).body).toEqual({ choice: "none" });
    const browser = newBrowser();
    expect(at(await browser.get(`/sso/start?connection=${id}`))).toBe("/sign-in");
    expect(note(browser)).toBe("Single sign-on is turned off.");
  });

  test("says what is wrong with what was typed", async () => {
    const save = async (input: Record<string, unknown>) =>
      (await owner.put("/workspace/security/sso", input)).body.error?.fields;
    expect(await save(oidcInput({ domains: [] }))).toEqual({
      domains: "Enter at least one email domain.",
    });
    expect((await save(oidcInput({ domains: ["gmail.com"] }))).domains).toMatch(/Anyone can have/);
    expect((await save(oidcInput({ issuer: "http://id.example.com" }))).issuer).toMatch(/https/);
    expect((await save(oidcInput({ issuer: "https://id.example.com/other" }))).issuer).toMatch(
      /404|calls itself/,
    );
    oidc.metadata = { issuer: "https://evil.example.com" };
    expect((await save(oidcInput())).issuer).toMatch(/calls itself https:\/\/evil\.example\.com/);
    expect((await save(samlInput({ metadata: "<r/>" }))).metadata).toMatch(/identity provider's/);
    expect((await save(samlInput({ metadata: "https://x.example/m" }))).metadata).toMatch(
      /Open it and paste/,
    );
    const bare = { kind: "saml", name: "E", domains: ["corp.example"] };
    expect(await save(bare)).toEqual({
      metadata: "Paste the provider's metadata, or type its three values.",
    });
    expect(await save({ ...bare, signInUrl: "https://x.example" })).toEqual({
      entityId: "Enter the identity provider's entity ID.",
    });
    expect(
      (
        await save({
          kind: "saml",
          name: "E",
          domains: ["corp.example"],
          entityId: "x",
          signInUrl: "https://x.example",
          certificates: "nope",
        })
      ).certificates,
    ).toMatch(/isn't a certificate/);
  });

  test("takes the issuer the way people paste it", async () => {
    const tenant = "7f2c1f0e-4a6b-4c1d-9e2f-0a1b2c3d4e5f";
    const microsoft = `https://login.microsoftonline.com/${tenant}/v2.0`;
    for (const [typed, issuer] of [
      ["  https://id.example.com/ ", "https://id.example.com"],
      ["id.example.com", "https://id.example.com"],
      ["https://id.example.com/.well-known/openid-configuration", "https://id.example.com"],
      ["https://id.example.com/realms/acme/", "https://id.example.com/realms/acme"],
      ["https://acme-admin.okta.com/admin/apps", "https://acme.okta.com"],
      ["https://acme.okta.com/oauth2/default", "https://acme.okta.com/oauth2/default"],
      [tenant, microsoft],
      [tenant.toUpperCase(), microsoft],
      [`https://login.microsoftonline.com/${tenant}`, microsoft],
      [`https://sts.windows.net/${tenant}/`, microsoft],
      ["http://id.example.com", "http://id.example.com"],
      ["Okta", "Okta"],
      ["", ""],
    ] as const) {
      expect(readIssuer(typed)).toBe(issuer);
    }
    const typed = "id.example.com/.well-known/openid-configuration";
    const saved = await owner.put("/workspace/security/sso", oidcInput({ issuer: typed }));
    expect(saved.body.connection.issuer).toBe(oidc.issuer);
  });

  test("an address that names its issuer on the same host becomes that one", async () => {
    oidc.issuer = "https://id.example.com/tenants/7";
    const answer = oidc.http;
    h.outside.servers.set("id.example.com", (input, init) =>
      answer(String(input).replace(/\/(?:tenants\/7|acme)\//, "/"), init),
    );
    const saved = await owner.put(
      "/workspace/security/sso",
      oidcInput({ issuer: "https://id.example.com/acme" }),
    );
    expect(saved.body.connection?.issuer).toBe("https://id.example.com/tenants/7");
  });

  test("a domain belongs to one connection, and two connections ask for the address", async () => {
    await connect(oidcInput());
    expect((await newBrowser().get("/sso/options")).body).toMatchObject({
      choice: "one",
      name: "Okta",
    });
    const second = await owner.post("/workspaces", { name: "Second" });
    await owner.post(`/workspaces/${second.body.workspace?.id ?? second.body.id}/switch`);
    const taken = await owner.put("/workspace/security/sso", samlInput());
    expect(taken.status).toBe(409);
    expect(taken.body.error.fields.domains).toMatch(/already used by another workspace/);
    await connect(samlInput({ domains: ["other.example"] }));
    const browser = newBrowser();
    expect((await browser.get("/sso/options")).body).toEqual({ choice: "by-email" });
    expect((await browser.post("/sso/find", { email: "a@other.example" })).body.url).toStartWith(
      `${CONSOLE_URL}/api/v1/sso/start?connection=`,
    );
    const unknown = await browser.post("/sso/find", { email: "a@nowhere.example" });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toBe("Single sign-on isn't set up for nowhere.example.");
  });

  test("another provider means other people: links go, and it is off until tested", async () => {
    const id = await connect(oidcInput());
    const maya = newBrowser();
    await throughOidc(maya, id);
    const saved = await owner.put("/workspace/security/sso", samlInput());
    expect(saved.body.message).toMatch(/off until you test/);
    expect(saved.body.connection).toMatchObject({ kind: "saml", enabled: false, people: 0 });
  });
});

describe("OpenID Connect", () => {
  test("someone new gets an account without a password, in the workspace", async () => {
    const policy = await owner.post("/workspace/policies", {
      name: "Read only",
      statements: [],
    });
    const id = await connect(
      oidcInput(
        policy.status === 201 ? { policyIds: [policy.body.policy?.id ?? policy.body.id] } : {},
      ),
    );
    const maya = newBrowser();
    const done = await throughOidc(maya, id, "&next=%2Facme-inc%2Fdashboard%2Fprojects");
    expect(done.status).toBe(303);
    expect(at(done)).toBe("/acme-inc/dashboard/projects");
    const cookie = done.setCookies.find((line) => line.startsWith(`${SESSION_COOKIE}=`)) ?? "";
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);

    const me = (await maya.get("/me")).body;
    expect(me).toMatchObject({
      email: "maya@corp.example",
      firstName: "Maya",
      lastName: "Chen",
      hasPassword: false,
      ssoNames: ["Okta"],
      emailVerified: true,
    });
    const workspace = await maya.get("/workspace");
    expect(workspace.body).toMatchObject({ role: "member" });
    expect((await maya.get("/me/sessions")).body.sessions[0].signedInWith).toBe("Okta");
    // No password means no way in with one.
    expect((await newBrowser().signIn("maya@corp.example", "")).status).toBeGreaterThanOrEqual(400);

    // The next time is the same account, also after the address changed there.
    oidc.person = { ...oidc.person, email: "maya.chen@corp.example" };
    const again = newBrowser();
    await throughOidc(again, id);
    expect(await signedInAs(again)).toBe("maya@corp.example");
    const events = (await owner.get("/audit-events")).body.events.map(
      (event: { summary: string }) => event.summary,
    );
    expect(events).toContain("Signed in with Okta");
  });

  test("members are linked, invitations accepted, and others kept out when people aren't added", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@corp.example");
    const invite = async (email: string) => {
      const sent = await owner.post("/workspace/invitations", {
        email,
        role: "admin",
        policyIds: [],
      });
      return new URL(sent.body.delivery.link).searchParams.get("token");
    };
    const invited = await invite("ivy@corp.example");
    const elsewhere = await invite("ivy@other.example");
    const id = await connect(oidcInput({ addPeople: false }));
    // An invitation to one of its addresses offers it on the page the link opens (49.4).
    const signOn = async (token: string | null) =>
      (await newBrowser().post("/invitations/inspect", { token })).body.signOn;
    expect(await signOn(invited)).toEqual({
      name: "Okta",
      url: `${CONSOLE_URL}/api/v1/sso/start?connection=${id}&email=ivy%40corp.example`,
    });
    expect(await signOn(elsewhere)).toBeNull();
    oidc.person = { sub: "mia", email: "MIA@corp.example" };
    const linked = newBrowser();
    await throughOidc(linked, id);
    expect((await linked.get("/me")).body).toMatchObject({
      email: "mia@corp.example",
      hasPassword: true,
      firstName: "Mia",
    });
    expect((await mia.get("/me")).status).toBe(200);

    oidc.person = { sub: "ivy", email: "ivy@corp.example", given_name: "Ivy" };
    const ivy = newBrowser();
    await throughOidc(ivy, id);
    expect((await ivy.get("/workspace")).body.role).toBe("admin");

    oidc.person = { sub: "zed", email: "zed@corp.example" };
    const zed = newBrowser();
    expect(at(await throughOidc(zed, id))).toBe("/sign-in");
    expect(note(zed)).toBe(
      "Your account isn't in Acme Inc. yet. Ask an owner or admin to invite you.",
    );
    expect(await problem()).toMatch(/zed@corp.example isn't in the workspace/);
    expect(
      await h.test.db
        .selectFrom("person")
        .select("id")
        .where("email", "=", "zed@corp.example")
        .execute(),
    ).toEqual([]);
  });

  test("an address belongs to the first account that used it there", async () => {
    const id = await connect(oidcInput());
    await throughOidc(newBrowser(), id);
    oidc.person = { sub: "someone-else", email: "maya@corp.example" };
    const other = newBrowser();
    await throughOidc(other, id);
    expect(await signedInAs(other)).toBeNull();
    expect(note(other)).toMatch(/linked to another account/);
    // Removing the person from the workspace frees the address for the next one.
    const maya = await personIdOf(h, "maya@corp.example");
    await owner.delete(`/workspace/members/${maya}`);
    await throughOidc(other, id);
    expect(await signedInAs(other)).toBe("maya@corp.example");
  });

  test("an account whose address nobody confirmed is handed over without its password", async () => {
    await addMemberThroughInvitation(h, owner, "maya@corp.example");
    await h.test.db
      .updateTable("person")
      .set({ email_verified_at: null })
      .where("email", "=", "maya@corp.example")
      .execute();
    const id = await connect(oidcInput());
    const maya = newBrowser();
    await throughOidc(maya, id);
    expect((await maya.get("/me")).body).toMatchObject({ hasPassword: false });
    expect((await newBrowser().signIn("maya@corp.example")).status).toBe(401);
  });

  test("addresses: another domain, unconfirmed, missing, and Google's organizations", async () => {
    const id = await connect(oidcInput());
    const attempt = async () => {
      const browser = newBrowser();
      await throughOidc(browser, id);
      return [await signedInAs(browser), note(browser)];
    };
    oidc.person = { sub: "1", email: "eve@evil.example" };
    expect(await attempt()).toEqual([null, "Your address isn't at a domain this sign-in accepts."]);
    oidc.person = { sub: "2", email: "a@corp.example", email_verified: false };
    expect((await attempt())[0]).toBeNull();
    expect(await problem()).toMatch(/isn't confirmed/);
    // Missing from the token: read from the provider, about the same person only.
    oidc.person = { sub: "3" };
    oidc.userinfo = { sub: "3", email: "b@corp.example", name: "Bo Li" };
    expect((await attempt())[0]).toBe("b@corp.example");
    oidc.person = { sub: "4" };
    oidc.userinfo = { sub: "5", email: "owner@corp.example" };
    expect((await attempt())[0]).toBeNull();
    expect(await problem()).toMatch(/someone else/);
    oidc.userinfo = { sub: "4", preferred_username: "owner@corp.example" };
    expect((await attempt())[0]).toBeNull();
    expect(await problem()).toMatch(/no email address/);

    oidc.issuer = "https://accounts.google.com";
    h.outside.servers.set("accounts.google.com", oidc.http);
    h.outside.dns.set("accounts.google.com", ["34.120.0.10"]);
    oidc.userinfo = null;
    const google = await connect(oidcInput({ name: "Google" }));
    const withGoogle = async (person: typeof oidc.person) => {
      oidc.person = person;
      const browser = newBrowser();
      await throughOidc(browser, google);
      return signedInAs(browser);
    };
    // A personal Google account can carry any confirmed address.
    expect(
      await withGoogle({ sub: "g1", email: "c@corp.example", email_verified: true }),
    ).toBeNull();
    expect(await withGoogle({ sub: "g2", email: "d@corp.example", hd: "evil.example" })).toBeNull();
    expect(await withGoogle({ sub: "g3", email: "e@corp.example", hd: "corp.example" })).toBe(
      "e@corp.example",
    );
  });

  test("tokens that aren't genuine, ours, current or for this sign-in are refused", async () => {
    const id = await connect(oidcInput());
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const other = rsaKeys();
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, () => void, RegExp][] = [
      [
        "none",
        () => {
          oidc.header = { alg: "none" };
          oidc.signWith = () => Buffer.from("x");
        },
        /signed with none/,
      ],
      [
        "HMAC with the public key",
        () => {
          const key = oidc.keys.publicKey.export({ format: "pem", type: "spki" });
          oidc.header = { alg: "HS256" };
          oidc.signWith = (data) => createHmac("sha256", key).update(data).digest();
        },
        /signed with HS256/,
      ],
      [
        "another key",
        () => {
          oidc.signWith = (data) => cryptoSign("sha256", data, other.privateKey);
        },
        /signature doesn't match/,
      ],
      [
        "another algorithm's key",
        () => {
          oidc.header = { alg: "ES256" };
          oidc.signWith = (data) =>
            cryptoSign("sha256", data, { key: ec.privateKey, dsaEncoding: "ieee-p1363" });
        },
        /signature doesn't match/,
      ],
      [
        "an unknown key",
        () => {
          oidc.header = { kid: "other" };
        },
        /signature doesn't match/,
      ],
      [
        "an extension",
        () => {
          oidc.header = { crit: ["exp"] };
        },
        /unknown extension/,
      ],
      [
        "issuer",
        () => {
          oidc.claims = { iss: "https://evil.example" };
        },
        /comes from https:\/\/evil/,
      ],
      [
        "audience",
        () => {
          oidc.claims = { aud: "another-app" };
        },
        /another application/,
      ],
      [
        "two audiences without azp",
        () => {
          oidc.claims = { aud: [oidc.clientId, "x"] };
        },
        /given to another application/,
      ],
      [
        "azp",
        () => {
          oidc.claims = { azp: "another-app" };
        },
        /given to another application/,
      ],
      [
        "expired",
        () => {
          oidc.claims = { exp: now - 600 };
        },
        /expired/,
      ],
      [
        "issued later",
        () => {
          oidc.claims = { iat: now + 3600 };
        },
        /future/,
      ],
      [
        "nonce",
        () => {
          oidc.claims = { nonce: "replayed" };
        },
        /another sign-in/,
      ],
      [
        "no subject",
        () => {
          oidc.claims = { sub: "" };
        },
        /names nobody/,
      ],
    ];
    for (const [name, change, reason] of cases) {
      oidc.header = {};
      oidc.claims = {};
      oidc.signWith = null;
      change();
      const browser = newBrowser();
      await throughOidc(browser, id);
      expect([name, await signedInAs(browser), await problem()]).toEqual([
        name,
        null,
        expect.stringMatching(reason),
      ]);
      expect(note(browser)).toMatch(/didn't confirm the sign-in/);
    }
  });

  test("the provider's new key is read once a token names it", async () => {
    const id = await connect(oidcInput());
    await throughOidc(newBrowser(), id);
    oidc.keys = rsaKeys();
    oidc.kid = "key-2";
    // Keys are read again at most twice a minute, so the first list is made older.
    const realNow = h.services.now;
    h.services.now = () => realNow() + 31_000;
    try {
      const browser = newBrowser();
      await throughOidc(browser, id);
      expect(await signedInAs(browser)).toBe("maya@corp.example");
    } finally {
      h.services.now = realNow;
    }
  });

  test("a sign-in belongs to one browser, works once and ends after 10 minutes", async () => {
    const id = await connect(oidcInput());
    const maya = newBrowser();
    const start = await maya.get(`/sso/start?connection=${id}`);
    const back = oidc.approve(at(start));
    // Someone else's browser can't finish it, and trying doesn't use it up.
    const other = newBrowser();
    await other.get(back);
    expect(await signedInAs(other)).toBeNull();
    const elsewhere = newBrowser();
    await elsewhere.get(`/sso/start?connection=${id}`);
    await elsewhere.get(back);
    expect(await signedInAs(elsewhere)).toBeNull();
    const browserToken = maya.cookies.get(SSO_COOKIE) as string;
    await maya.get(back);
    expect(await signedInAs(maya)).toBe("maya@corp.example");
    maya.cookies.set(SSO_COOKIE, browserToken);
    await maya.get(back);
    expect(note(maya)).toBe("That sign-in took too long. Try again.");

    const slow = newBrowser();
    const late = oidc.approve(at(await slow.get(`/sso/start?connection=${id}`)));
    await sql`update sso_flow set expires_at = now() - interval '1 second'`.execute(h.test.db);
    await slow.get(late);
    expect(await signedInAs(slow)).toBeNull();
    // Nothing usable is stored.
    const rows = await h.test.db.selectFrom("sso_flow").selectAll().execute();
    expect(JSON.stringify(rows)).not.toContain(browserToken);
    expect(rows.some((row) => row.browser_hash.equals(hashToken(browserToken)))).toBe(true);
  });

  test("a provider that is down, refuses the secret or says no", async () => {
    const id = await connect(oidcInput());
    const browser = newBrowser();
    oidc.down = true;
    expect(at(await browser.get(`/sso/start?connection=${id}`))).toBe("/sign-in");
    expect(note(browser)).toBe("Single sign-on isn't available right now. Try again in a minute.");
    oidc.down = false;
    await owner.put("/workspace/security/sso", oidcInput({ clientSecret: "wrong" }));
    await throughOidc(browser, id);
    expect(await problem()).toMatch(/refused the client ID or secret/);
    const start = await browser.get(`/sso/start?connection=${id}`);
    const state = new URL(at(start)).searchParams.get("state");
    await browser.get(
      `/sso/oidc/callback?state=${state}&error=access_denied&error_description=Not+assigned`,
    );
    expect(await problem()).toBe("The identity provider didn't let the person in: Not assigned");
  });

  test("never sends people to another site, whatever next says", async () => {
    const id = await connect(oidcInput());
    for (const next of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
      const done = await throughOidc(newBrowser(), id, `&next=${encodeURIComponent(next)}`);
      expect(at(done)).toBe("/");
    }
  });
});

describe("a test sign-in", () => {
  test("says what came back and signs nobody in", async () => {
    await connect(oidcInput(), false);
    const run = async () => {
      const begun = await owner.post("/workspace/security/sso/test");
      expect(begun.status).toBe(200);
      const done = await owner.get(oidc.approve(begun.body.url));
      expect(at(done)).toBe("/acme-inc/dashboard/settings/security#single-sign-on");
      return (await owner.get("/workspace/security/sso")).body.connection.lastTest;
    };
    expect(await run()).toMatchObject({ ok: true, message: "Maya Chen, maya@corp.example" });
    expect(await signedInAs(owner)).toBe("owner@example.com");
    expect(await h.test.db.selectFrom("person").select("id").execute()).toHaveLength(1);
    oidc.claims = { aud: "x" };
    expect(await run()).toMatchObject({ ok: false, message: expect.stringMatching(/another app/) });
  });

  test("one that never comes back is known, until an answer or a change", async () => {
    await connect(oidcInput(), false);
    const connection = async () => (await owner.get("/workspace/security/sso")).body.connection;
    expect((await connection()).testStartedAt).toBeNull();
    // The provider shows its own error for a wrong client ID, and sends nobody back.
    await owner.post("/workspace/security/sso/test");
    expect(Date.parse((await connection()).testStartedAt)).toBeGreaterThan(0);
    await owner.put("/workspace/security/sso", oidcInput());
    expect((await connection()).testStartedAt).toBeNull();
    const begun = await owner.post("/workspace/security/sso/test");
    await owner.get(oidc.approve(begun.body.url));
    expect(await connection()).toMatchObject({ testStartedAt: null, lastTest: { ok: true } });
  });

  test("counts for the values it ran with, not for a new client or secret", async () => {
    await connect(oidcInput(), false);
    const begun = await owner.post("/workspace/security/sso/test");
    await owner.get(oidc.approve(begun.body.url));
    const save = async (input: Record<string, unknown>) =>
      (await owner.put("/workspace/security/sso", input)).body.connection.lastTest;
    expect(await save(oidcInput({ clientSecret: "", name: "Okta login" }))).toMatchObject({
      ok: true,
    });
    expect(await save(oidcInput({ clientSecret: "", clientId: "another" }))).toBeNull();
  });
});

describe("SAML", () => {
  test("signs in with a signed assertion or a signed response", async () => {
    const id = await connect(samlInput());
    const maya = newBrowser();
    const done = await throughSaml(maya, id);
    expect(at(done)).toBe("/");
    expect((await maya.get("/me")).body).toMatchObject({
      email: "maya@corp.example",
      firstName: "Maya",
      lastName: "Chen",
      hasPassword: false,
    });
    const again = newBrowser();
    await throughSaml(again, id, { sign: "response" });
    expect(await signedInAs(again)).toBe("maya@corp.example");
    // The address as the name ID, without attributes.
    const bo = newBrowser();
    await throughSaml(bo, id, { subject: "Bo@corp.example", attributes: {} });
    expect(await signedInAs(bo)).toBe("bo@corp.example");
  });

  test("publishes its own metadata", async () => {
    const seen = (await owner.get("/workspace/security/sso")).body;
    const reply = await newBrowser().get(pathOf(seen.entityId));
    const xml = new TextDecoder().decode(reply.body);
    expect(xml).toContain(`entityID="${seen.entityId}"`);
    expect(xml).toContain(`Location="${seen.acsUrl}"`);
  });

  test("answers that aren't genuine, ours, current or complete are refused", async () => {
    const id = await connect(samlInput());
    const forged = new SamlTestProvider();
    const evil = (xml: string) => xml.replace(/maya@corp\.example/g, "owner@corp.example");
    const cases: [string, SamlOptions | (() => SamlOptions), RegExp][] = [
      ["unsigned", { sign: "none" }, /isn't signed/],
      ["changed after signing", { after: evil }, /changed after it was signed/],
      ["changed in a signed response", { sign: "response", after: evil }, /changed after/],
      [
        "another key",
        { sign: "none", after: (xml) => forged.signed(xml, "Assertion") },
        /doesn't match the saved certificate/,
      ],
      [
        "SHA-1 signature",
        { signatureMethod: "http://www.w3.org/2000/09/xmldsig#rsa-sha1" },
        /SHA-1/,
      ],
      ["SHA-1 digest", { digestMethod: "http://www.w3.org/2000/09/xmldsig#sha1" }, /SHA-1/],
      ["issuer", { issuer: "https://evil.example" }, /comes from https:\/\/evil/],
      ["audience", { audience: "https://other.example" }, /is for https:\/\/other/],
      ["recipient", { recipient: "https://other.example/acs" }, /isn't an answer to this sign-in/],
      ["destination", { destination: "https://other.example/acs" }, /addressed to/],
      ["another request", { confirmedRequest: "_other" }, /isn't an answer to this sign-in/],
      ["expired", { notOnOrAfter: -400_000 }, /expired/],
      ["not yet", { notBefore: 400_000 }, /isn't valid yet/],
      ["refused there", { status: "Requester" }, /refused the sign-in: Requester/],
      ["transient", { format: "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" }, /transient/],
      ["no address", { attributes: {} }, /no email address/],
      [
        "encrypted",
        {
          sign: "none",
          before: (xml) =>
            xml.replace(
              /<saml:Assertion [\s\S]*<\/saml:Assertion>/,
              "<saml:EncryptedAssertion></saml:EncryptedAssertion>",
            ),
        },
        /encrypted/,
      ],
    ];
    for (const [name, options, reason] of cases) {
      const browser = newBrowser();
      await throughSaml(browser, id, typeof options === "function" ? options() : options);
      expect([name, await signedInAs(browser), await problem()]).toEqual([
        name,
        null,
        expect.stringMatching(reason),
      ]);
    }
  });

  test("signature wrapping: only what is signed counts", async () => {
    const id = await connect(samlInput());
    const assertionOf = (xml: string) =>
      (/<saml:Assertion [\s\S]*<\/saml:Assertion>/.exec(xml) as RegExpExecArray)[0];
    const fake = (assertion: string) =>
      assertion
        .replace(/<ds:Signature [\s\S]*<\/ds:Signature>/, "")
        .replace(/ ID="[^"]+"/, ' ID="_fake"')
        .replace(/maya@corp\.example/g, "owner@corp.example");
    const wraps: [string, (xml: string) => string][] = [
      ["a second assertion before", (xml) => xml.replace(assertionOf(xml), (a) => fake(a) + a)],
      ["a second assertion after", (xml) => xml.replace(assertionOf(xml), (a) => a + fake(a))],
      [
        "the signed one inside the fake one",
        (xml) =>
          xml.replace(assertionOf(xml), (a) =>
            fake(a).replace("</saml:Assertion>", `<x xmlns="u">${a}</x></saml:Assertion>`),
          ),
      ],
      [
        "the signed one in an extension",
        (xml) =>
          xml.replace(
            assertionOf(xml),
            (a) => `<samlp:Extensions>${a}</samlp:Extensions>${fake(a)}`,
          ),
      ],
      [
        "the signature moved to the fake one",
        (xml) => {
          const a = assertionOf(xml);
          const signature = (/<ds:Signature [\s\S]*<\/ds:Signature>/.exec(a) as RegExpExecArray)[0];
          return xml.replace(
            a,
            () =>
              fake(a).replace("</saml:Issuer>", `</saml:Issuer>${signature}`) +
              `<x xmlns="u">${a.replace(signature, "")}</x>`,
          );
        },
      ],
      [
        "one ID twice",
        (xml) =>
          xml.replace(
            "<samlp:Status>",
            `<x xmlns="u" ID="${/ID="(_[0-9a-f]+)"/.exec(assertionOf(xml))?.[1]}"/><samlp:Status>`,
          ),
      ],
      [
        "a comment inside the address",
        (xml) => xml.replace(">maya@corp.example<", ">maya@corp.example<!-- -->.evil.example<"),
      ],
      ["an entity", (xml) => `<!DOCTYPE r [<!ENTITY x "y">]>${xml}`],
    ];
    for (const [name, after] of wraps) {
      const browser = newBrowser();
      await throughSaml(browser, id, { after });
      expect([name, await signedInAs(browser)]).toEqual([name, null]);
    }
  });

  test("an answer works once, for the browser that asked", async () => {
    const id = await connect(samlInput());
    const maya = newBrowser();
    const start = await maya.get(`/sso/start?connection=${id}`);
    const request = saml.request(at(start));
    const answer = saml.answer(request);
    const posted = await post(newBrowser(), pathOf(request.acsUrl), answer);
    // The post itself signs nobody in; a thief of the ticket needs the browser's cookie too.
    expect(posted.setCookies.some((line) => line.startsWith(SESSION_COOKIE))).toBe(false);
    const thief = newBrowser();
    await thief.get(`/sso/start?connection=${id}`);
    await thief.get(pathOf(at(posted)));
    expect(await signedInAs(thief)).toBeNull();
    await maya.get(pathOf(at(posted)));
    expect(await signedInAs(maya)).toBe("maya@corp.example");
    const replay = await post(newBrowser(), pathOf(request.acsUrl), answer);
    expect(at(replay)).toBe("/sign-in");
  });

  test("a sign-in begun at the provider begins one here, without going round in circles", async () => {
    const id = await connect(samlInput());
    const workspace = (await owner.get("/workspace/security/sso")).body;
    const browser = newBrowser();
    const unasked = { id: "", acsUrl: workspace.acsUrl, issuer: workspace.entityId };
    const posted = await post(
      browser,
      pathOf(workspace.acsUrl),
      saml.answer(unasked, { inResponseTo: null }),
    );
    expect(at(posted)).toBe(`/api/v1/sso/start?connection=${id}&unasked=1`);
    const start = await browser.get(pathOf(at(posted)));
    expect(at(start)).toStartWith(saml.signInUrl);
    // The provider answers our request without naming it.
    const loop = await browser.get(pathOf(at(posted)));
    expect(at(loop)).toBe("/sign-in");
    expect(await problem()).toMatch(/InResponseTo/);
  });

  test("two certificates while the provider changes over, and one that has expired is shown", async () => {
    const next = rsaKeys();
    const old = certificateFor(next, { until: new Date(Date.now() - 1000) });
    const id = await connect(
      samlInput({
        metadata: undefined,
        entityId: saml.entityId,
        signInUrl: saml.signInUrl,
        certificates: `${old.toString()}\n${saml.certificate.toString()}`,
      }),
    );
    const maya = newBrowser();
    await throughSaml(maya, id);
    expect(await signedInAs(maya)).toBe("maya@corp.example");
    // A new name or domain doesn't ask for what the provider gave again.
    const renamed = await owner.put(
      "/workspace/security/sso",
      samlInput({ metadata: undefined, name: "Microsoft" }),
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body.connection).toMatchObject({ name: "Microsoft", enabled: true });
    const { certificates } = (await owner.get("/workspace/security/sso")).body.connection;
    expect(certificates.map((item: { expired: boolean }) => item.expired)).toEqual([true, false]);
  });
});

describe("requiring it", () => {
  test("needs a session through it; then members need one, and the owner never does", async () => {
    const mia = await addMemberThroughInvitation(h, owner, "mia@corp.example");
    const id = await connect(oidcInput());
    const require = (browser: Browser) =>
      browser.put("/workspace/security/sso/required", { required: true });
    const early = await require(owner);
    expect(early.status).toBe(409);
    expect(early.body.error.message).toMatch(/Sign in with Okta yourself first/);

    await h.test.db
      .updateTable("person")
      .set({ email: "owner@corp.example" })
      .where("email", "=", "owner@example.com")
      .execute();
    oidc.person = { sub: "owner", email: "owner@corp.example" };
    await throughOidc(owner, id);
    expect((await require(owner)).status).toBe(200);

    const refused = await mia.get("/workspace");
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({
      code: "sign_in_step_required",
      message: "Acme Inc. requires single sign-on. Sign in with Okta to continue.",
    });
    expect((await mia.get("/auth/session")).body.securityStep).toMatchObject({
      kind: "sso",
      connection: { id, name: "Okta" },
      url: `${CONSOLE_URL}/api/v1/sso/start?connection=${id}`,
    });
    oidc.person = { sub: "mia", email: "mia@corp.example" };
    await throughOidc(mia, id);
    expect((await mia.get("/workspace")).status).toBe(200);
    // The owner still gets in with a password when the provider is broken.
    oidc.down = true;
    const locked = newBrowser();
    await locked.signIn("owner@corp.example");
    expect((await locked.get("/workspace")).status).toBe(200);
    // Turning it off lifts the requirement for everyone.
    const off = await locked.put("/workspace/security/sso/enabled", { enabled: false });
    expect(off.body).toMatchObject({ required: false });
    const password = newBrowser();
    await password.signIn("mia@corp.example");
    expect((await password.get("/workspace")).status).toBe(200);
  });

  test("a session through it counts as two-factor", async () => {
    const id = await connect(oidcInput());
    const maya = newBrowser();
    await throughOidc(maya, id);
    const require = (required: boolean) =>
      h.test.db.updateTable("workspace").set({ require_two_factor: required }).execute();
    await require(true);
    expect((await maya.get("/workspace")).status).toBe(200);
    // Not once the connection is gone: nothing vouches for the session any more.
    await require(false);
    expect((await owner.delete("/workspace/security/sso")).status).toBe(200);
    await require(true);
    expect((await maya.get("/workspace")).status).toBe(403);
  });
});

test("without an https address there is no single sign-on", async () => {
  const plain = await createHarness({ consoleUrl: "http://203.0.113.5:3000" });
  try {
    const admin = await setUpNamedOwner(plain);
    expect((await admin.get("/workspace/security/sso")).body.address).toBeNull();
    const saved = await admin.put("/workspace/security/sso", oidcInput());
    expect(saved.status).toBe(409);
    expect(saved.body.error.message).toMatch(/its own address first/);
  } finally {
    await plain.drop();
  }
});
