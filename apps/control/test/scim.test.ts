import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { readFilter, readPatch, ScimError } from "../src/company-sign-in/scim/resource.ts";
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
import { OidcTestProvider } from "./support/identity-provider.ts";

/** SCIM provisioning (spec 49.6), with the requests Okta and Microsoft Entra send. */

setDefaultTimeout(60_000);

const CONSOLE_URL = "https://console.example.com";
const USER = "urn:ietf:params:scim:schemas:core:2.0:User";

let h: Harness;
let owner: Browser;
let oidc: OidcTestProvider;
let token: string;

beforeAll(async () => {
  h = await createHarness({ consoleUrl: CONSOLE_URL, instanceEmail: INSTANCE_RESEND });
});
afterAll(async () => {
  await h.drop();
});
beforeEach(async () => {
  await h.reset();
  owner = await setUpNamedOwner(h);
  oidc = new OidcTestProvider();
  h.outside.servers.set("id.example.com", oidc.http);
  await saveConnection();
  token = (await owner.post("/workspace/security/scim/token")).body.token;
});

const saveConnection = (more: Record<string, unknown> = {}) =>
  owner.put("/workspace/security/sso", {
    kind: "oidc",
    name: "Okta",
    domains: ["corp.example"],
    issuer: oidc.issuer,
    clientId: oidc.clientId,
    clientSecret: oidc.clientSecret,
    ...more,
  });

interface ScimReply extends Reply {
  json: Reply["body"];
}

async function scim(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ScimReply> {
  const reply = await h
    .browser({ peer: nextPeer() })
    .request(
      method,
      `/scim/v2${path}`,
      body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body)),
      {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/scim+json" }),
        ...headers,
      },
    );
  const { body: raw } = reply;
  const text = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : raw;
  return Object.assign(reply, {
    json: typeof text === "string" && text ? JSON.parse(text) : text,
  });
}

const okta = (email: string, more: Record<string, unknown> = {}) => ({
  schemas: [USER],
  userName: email,
  name: { givenName: "Ana", familyName: "Ruiz" },
  emails: [{ primary: true, value: email, type: "work" }],
  displayName: "Ana Ruiz",
  locale: "en-US",
  externalId: `ext-${email}`,
  groups: [],
  active: true,
  ...more,
});
const patch = (...Operations: unknown[]) => ({
  schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  Operations,
});
const members = async () =>
  (await owner.get("/workspace/members")).body.members.map(
    (item: { person: { email: string } }) => item.person.email,
  );
const summaries = async () =>
  (await owner.get("/audit-events")).body.events.map(
    (event: { summary: string; actor: { name?: string; label?: string } }) => event.summary,
  );

describe("the token", () => {
  test("is shown once, kept hashed, replaced, and only for the server's administrators", async () => {
    expect(token).toMatch(/^nz_scim_[\w-]{43}$/);
    const row = await h.test.db.selectFrom("scim_token").selectAll().executeTakeFirstOrThrow();
    expect(row.token_hash.equals(hashToken(token))).toBe(true);
    const seen = (await owner.get("/workspace/security/sso")).body;
    expect(seen.scimUrl).toBe(`${CONSOLE_URL}/api/v1/scim/v2`);
    expect(seen.connection.scim).toMatchObject({ on: true, lastUsedAt: null, people: 0 });
    expect(JSON.stringify(seen)).not.toContain(token);

    expect((await scim("GET", "/Users")).status).toBe(200);
    expect(
      (await owner.get("/workspace/security/sso")).body.connection.scim.lastUsedAt,
    ).not.toBeNull();
    const old = token;
    token = (await owner.post("/workspace/security/scim/token")).body.token;
    expect((await scim("GET", "/Users")).status).toBe(200);
    token = old;
    const refused = await scim("GET", "/Users");
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect(refused.json).toMatchObject({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
      status: "401",
    });

    const mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
    expect((await mia.post("/workspace/security/scim/token")).status).toBe(403);
    expect((await mia.delete("/workspace/security/scim")).status).toBe(403);
  });

  test("a session is no way in, nor the token a way into the rest of the API", async () => {
    expect((await owner.get("/scim/v2/Users")).status).toBe(401);
    for (const path of ["/me", "/workspace", "/workspace/members"]) {
      const reply = await h
        .browser()
        .request("GET", path, undefined, { authorization: `Bearer ${token}` });
      expect(reply.status).toBe(401);
    }
  });

  test("turning it off keeps everyone and manages nobody", async () => {
    await scim("POST", "/Users", okta("ana@corp.example"));
    expect((await owner.delete("/workspace/security/scim")).status).toBe(200);
    expect((await scim("GET", "/Users")).status).toBe(401);
    expect(await members()).toContain("ana@corp.example");
    expect((await owner.delete("/workspace/security/scim")).status).toBe(404);
    // On again: the same people are found by their address and linked.
    token = (await owner.post("/workspace/security/scim/token")).body.token;
    expect((await scim("GET", "/Users")).json.totalResults).toBe(0);
    expect((await scim("POST", "/Users", okta("ana@corp.example"))).status).toBe(201);
  });

  test("goes with another provider and with the connection", async () => {
    oidc.issuer = "https://id2.example.com";
    h.outside.servers.set("id2.example.com", oidc.http);
    expect((await saveConnection()).status).toBe(200);
    expect((await scim("GET", "/Users")).status).toBe(401);
    token = (await owner.post("/workspace/security/scim/token")).body.token;
    await owner.delete("/workspace/security/sso");
    expect((await scim("GET", "/Users")).status).toBe(401);
    expect((await owner.post("/workspace/security/scim/token")).status).toBe(404);
  });
});

describe("discovery", () => {
  test("says what is supported", async () => {
    const config = await scim("GET", "/ServiceProviderConfig");
    expect(config.headers.get("content-type")).toStartWith("application/scim+json");
    expect(config.json).toMatchObject({ patch: { supported: true }, bulk: { supported: false } });
    const types = (await scim("GET", "/ResourceTypes")).json;
    expect(types.Resources.map((item: { id: string }) => item.id)).toEqual(["User"]);
    expect((await scim("GET", `/Schemas/${USER}`)).json.id).toBe(USER);
    expect((await scim("GET", "/Schemas")).json.totalResults).toBe(1);
    expect((await scim("GET", "/Groups")).json.totalResults).toBe(0);
    expect((await scim("POST", "/Groups", { displayName: "Ops" })).status).toBe(501);
    const nowhere = await scim("GET", "/Nothing");
    expect([nowhere.status, nowhere.json.status]).toEqual([404, "404"]);
  });
});

describe("people", () => {
  test("Okta: looked for, created, found, renamed, turned off and on", async () => {
    const find = () =>
      scim("GET", `/Users?filter=${encodeURIComponent('userName eq "Ana@corp.example"')}`);
    expect((await find()).json).toMatchObject({ totalResults: 0, Resources: [] });
    const made = await scim("POST", "/Users", okta("ana@corp.example"));
    expect(made.status).toBe(201);
    const { id } = made.json;
    expect(made.headers.get("location")).toBe(`${CONSOLE_URL}/api/v1/scim/v2/Users/${id}`);
    expect(made.json).toMatchObject({
      userName: "ana@corp.example",
      externalId: "ext-ana@corp.example",
      name: { givenName: "Ana", familyName: "Ruiz" },
      emails: [{ value: "ana@corp.example", primary: true }],
      active: true,
    });
    expect((await find()).json.Resources[0].id).toBe(id);
    expect(await members()).toContain("ana@corp.example");
    const again = await scim("POST", "/Users", okta("ana@corp.example"));
    expect([again.status, again.json.scimType]).toEqual([409, "uniqueness"]);

    const replaced = await scim(
      "PUT",
      `/Users/${id}`,
      okta("ana.ruiz@corp.example", { name: { givenName: "Anna", familyName: "Ruiz" } }),
    );
    expect(replaced.status).toBe(200);
    expect(replaced.json).toMatchObject({
      userName: "ana.ruiz@corp.example",
      name: { givenName: "Anna" },
      emails: [{ value: "ana.ruiz@corp.example" }],
    });

    const off = await scim(
      "PATCH",
      `/Users/${id}`,
      patch({ op: "replace", value: { active: false } }),
    );
    expect(off.json.active).toBe(false);
    expect(await members()).not.toContain("ana.ruiz@corp.example");
    expect((await scim("GET", `/Users/${id}`)).json.active).toBe(false);
    const on = await scim(
      "PATCH",
      `/Users/${id}`,
      patch({ op: "replace", value: { active: true } }),
    );
    expect(on.json.active).toBe(true);
    expect(await members()).toContain("ana.ruiz@corp.example");

    const said = await summaries();
    for (const part of [/^Added .* as member/i, /^Updated /, /^Took .* out/, /^Put .* back/]) {
      expect(said.some((summary: string) => part.test(summary))).toBe(true);
    }
    const { events } = (await owner.get("/audit-events")).body;
    expect(JSON.stringify(events)).toContain("SCIM, Okta");
  });

  test("Entra: capital letters, texts for booleans, filtered paths and dotted names", async () => {
    const made = await scim("POST", "/Users", {
      schemas: [USER, "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"],
      userName: "bo@corp.example",
      displayName: "Bo Li",
      active: "True",
      emails: [{ type: "work", value: "bo@corp.example" }],
      "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": { department: "Ops" },
    });
    expect(made.status).toBe(201);
    expect(made.json.name).toMatchObject({ givenName: "Bo", familyName: "Li" });
    const { id } = made.json;
    const changed = await scim(
      "PATCH",
      `/Users/${id}`,
      patch(
        { op: "Replace", path: 'emails[type eq "work"].value', value: "bo.li@corp.example" },
        { op: "Add", path: "name.givenName", value: "Robert" },
        { op: "Replace", path: `${USER}:externalId`, value: "entra-7" },
        {
          op: "Replace",
          path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department",
          value: "Sales",
        },
      ),
    );
    expect(changed.json).toMatchObject({
      emails: [{ value: "bo.li@corp.example" }],
      name: { givenName: "Robert", familyName: "Li" },
      externalId: "entra-7",
    });
    const off = await scim(
      "PATCH",
      `/Users/${id}`,
      patch({ op: "Replace", path: "active", value: "False" }),
    );
    expect(off.json.active).toBe(false);
    const byExternal = await scim("GET", `/Users?filter=externalId+eq+%22entra-7%22`);
    expect(byExternal.json.totalResults).toBe(1);
  });

  test("being turned off ends every session at once, and signing in again is refused", async () => {
    await owner.put("/workspace/security/sso/enabled", { enabled: true });
    const { id } = (await scim("POST", "/Users", okta("maya@corp.example"))).json;
    const { id: connection } = (await owner.get("/workspace/security/sso")).body.connection;
    const signIn = async () => {
      const browser = h.browser({ peer: nextPeer() });
      const start = await browser.get(`/sso/start?connection=${connection}`);
      await browser.get(oidc.approve(start.headers.get("location") as string));
      return browser;
    };
    const maya = await signIn();
    expect((await maya.get("/workspace")).status).toBe(200);
    await scim("PATCH", `/Users/${id}`, patch({ op: "replace", path: "active", value: false }));
    expect((await maya.get("/me")).status).toBe(401);
    expect((await (await signIn()).get("/me")).status).toBe(401);
    expect(
      (await owner.get("/workspace/security/sso")).body.connection.lastProblem.message,
    ).toMatch(/turned off in SCIM/);
    await scim("PATCH", `/Users/${id}`, patch({ op: "replace", path: "active", value: true }));
    expect((await (await signIn()).get("/workspace")).status).toBe(200);

    // Deleted: gone from the list and the workspace; the account itself stays.
    expect((await scim("DELETE", `/Users/${id}`)).status).toBe(204);
    expect((await scim("GET", `/Users/${id}`)).status).toBe(404);
    expect((await scim("DELETE", `/Users/${id}`)).status).toBe(404);
    expect(await members()).not.toContain("maya@corp.example");
    expect(await personIdOf(h, "maya@corp.example")).toBeTruthy();
  });

  test("members are linked with the role they have, and the owner can't be removed", async () => {
    await addMemberThroughInvitation(h, owner, "mia@corp.example", { role: "admin" });
    const mia = await scim("POST", "/Users", okta("mia@corp.example"));
    expect(mia.status).toBe(201);
    expect(mia.json.name.givenName).toBe("Mia");

    await h.test.db
      .updateTable("person")
      .set({ email: "owner@corp.example" })
      .where("email", "=", "owner@example.com")
      .execute();
    const { json } = await scim("POST", "/Users", okta("owner@corp.example"));
    for (const reply of [
      await scim("DELETE", `/Users/${json.id}`),
      await scim("PATCH", `/Users/${json.id}`, patch({ op: "replace", value: { active: false } })),
      await scim("PUT", `/Users/${json.id}`, okta("owner@corp.example", { active: false })),
    ]) {
      expect(reply.status).toBe(403);
      expect(reply.json.detail).toMatch(/owner can't be removed/);
    }
    expect((await owner.get("/workspace")).status).toBe(200);
  });

  test("a new user who is already turned off never gets in", async () => {
    const made = await scim("POST", "/Users", okta("ana@corp.example", { active: false }));
    expect([made.status, made.json.active]).toEqual([201, false]);
    expect(await members()).not.toContain("ana@corp.example");
  });

  test("addresses: only the connection's domains, and free ones", async () => {
    const outside = await scim("POST", "/Users", okta("eve@evil.example"));
    expect([outside.status, outside.json.scimType]).toEqual([400, "invalidValue"]);
    const { id } = (await scim("POST", "/Users", okta("ana@corp.example"))).json;
    await scim("POST", "/Users", okta("bo@corp.example"));
    const to = (value: string) =>
      scim("PATCH", `/Users/${id}`, patch({ op: "replace", path: "emails", value: [{ value }] }));
    expect((await to("ana@evil.example")).status).toBe(400);
    expect((await to("bo@corp.example")).status).toBe(409);
    // An address outside the domains is somebody's own; the provider can't take it over.
    await h.test.db
      .updateTable("person")
      .set({ email: "ana@home.example" })
      .where("email", "=", "ana@corp.example")
      .execute();
    expect((await to("ana2@corp.example")).status).toBe(403);
    // A userName that isn't an address needs one in emails.
    const named = await scim("POST", "/Users", {
      userName: "cruz",
      emails: [{ value: "cruz@corp.example" }],
    });
    expect(named.json).toMatchObject({
      userName: "cruz",
      emails: [{ value: "cruz@corp.example" }],
    });
    expect((await scim("POST", "/Users", { userName: "dan" })).status).toBe(400);
  });

  test("one connection never sees or changes another's people", async () => {
    const { id } = (await scim("POST", "/Users", okta("ana@corp.example"))).json;
    const second = await owner.post("/workspaces", { name: "Second" });
    await owner.post(`/workspaces/${second.body.workspace?.id ?? second.body.id}/switch`);
    await saveConnection({ domains: ["other.example"] });
    token = (await owner.post("/workspace/security/scim/token")).body.token;
    expect((await scim("GET", "/Users")).json.totalResults).toBe(0);
    for (const reply of [
      await scim("GET", `/Users/${id}`),
      await scim("PATCH", `/Users/${id}`, patch({ op: "replace", value: { active: false } })),
      await scim("DELETE", `/Users/${id}`),
    ]) {
      expect(reply.status).toBe(404);
    }
  });

  test("lists in pages", async () => {
    for (const name of ["a", "b", "c"]) await scim("POST", "/Users", okta(`${name}@corp.example`));
    const page = (await scim("GET", "/Users?startIndex=2&count=1")).json;
    expect(page).toMatchObject({ totalResults: 3, startIndex: 2, itemsPerPage: 1 });
    expect(page.Resources[0].userName).toBe("b@corp.example");
    expect((await scim("GET", "/Users?count=0")).json).toMatchObject({
      totalResults: 3,
      itemsPerPage: 0,
    });
    expect((await scim("GET", "/Users?startIndex=9")).json.Resources).toEqual([]);
  });

  test("bodies that aren't JSON or SCIM get SCIM errors", async () => {
    const form = await scim("POST", "/Users", okta("a@corp.example"), {
      "content-type": "text/plain",
    });
    expect([form.status, form.json.status]).toEqual([415, "415"]);
    expect((await scim("POST", "/Users", [])).json.scimType).toBe("invalidSyntax");
    expect((await scim("POST", "/Users", { active: true })).json.scimType).toBe("invalidValue");
  });
});

describe("reading requests", () => {
  test("filters", () => {
    expect(readFilter(undefined)).toBeNull();
    expect(readFilter('userName eq "a\\"b"')).toEqual({ by: "userName", value: 'a"b' });
    expect(readFilter('emails[type eq "work"].value eq "a@b.c"')).toEqual({
      by: "email",
      value: "a@b.c",
    });
    expect(readFilter('emails[value eq "a@b.c"]')).toEqual({ by: "email", value: "a@b.c" });
    expect(readFilter(`${USER}:userName EQ "a"`)).toEqual({ by: "userName", value: "a" });
    for (const text of [
      'userName co "a"',
      "userName eq a",
      'userName eq "a" or active eq true',
      'title eq "x"',
      "userName pr",
    ]) {
      expect(() => readFilter(text)).toThrow(ScimError);
    }
  });

  test("patches", () => {
    expect(
      readPatch(patch({ op: "remove", path: "externalId" }, { op: "remove", path: "emails" })),
    ).toEqual({ externalId: null });
    expect(
      readPatch(patch({ op: "replace", value: { "name.givenName": "Ana", active: "false" } })),
    ).toEqual({ firstName: "Ana", active: false });
    for (const body of [
      null,
      {},
      patch(),
      patch({ op: "move", path: "a", value: 1 }),
      patch({ op: "remove" }),
      patch({ op: "replace", value: "x" }),
      patch({ op: "replace", path: "active", value: "maybe" }),
    ]) {
      expect(() => readPatch(body)).toThrow(ScimError);
    }
  });
});
