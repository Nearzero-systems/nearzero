import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { recordAudit } from "../src/audit/audit.ts";
import {
  AUDIT_AREAS,
  AUDIT_LINES,
  areaActions,
  areaOf,
  auditSummary,
  auditTitle,
} from "../src/audit/events.ts";
import { csvField } from "../src/audit/log.ts";
import { pruneIdentityRecords } from "../src/identity/maintenance.ts";
import { silentLogger } from "../src/log.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  nextPeer,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";

/**
 * The audit log (spec 49.7): a line for every action in the source, who may read it, what each
 * workspace's page holds, its filters, paging and export, and how long events are kept.
 */

setDefaultTimeout(120_000);

const SOURCE = join(import.meta.dir, "../src");

function sourceFiles(directory = SOURCE): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** Every action name written in a call that records an event. */
function recordedActions(): Set<string> {
  const found = new Set<string>();
  for (const path of sourceFiles()) {
    const source = readFileSync(path, "utf8");
    // Each call that records, up to its closing `);`: the names given as its action.
    for (const call of source.matchAll(/\b(?:recordAudit|audit)\(([\s\S]*?)\);/g)) {
      const body = call[1] ?? "";
      const given = /\baction:\s*([^,]+?)\s*[,}]/.exec(body)?.[1] ?? body.split(",")[2] ?? "";
      for (const name of given.matchAll(/"([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+)"/g)) {
        found.add(name[1] as string);
      }
    }
  }
  return found;
}

describe("what events say", () => {
  test("every action in the source has a line, and every line an area", () => {
    const recorded = recordedActions();
    expect(recorded.size).toBeGreaterThan(110);
    const without = [...recorded].filter((action) => !AUDIT_LINES[action]);
    expect(without).toEqual([]);
    for (const action of Object.keys(AUDIT_LINES)) {
      expect(AUDIT_AREAS[areaOf(action)]).toBeString();
      // A missing detail or a name that is gone never breaks the sentence.
      const bare = auditSummary(action, {}, null);
      expect(bare).not.toMatch(/undefined|null|NaN|\[object/);
      expect(bare.length).toBeGreaterThan(5);
    }
  });

  test("an area's search finds the actions the area names, and no others", () => {
    for (const area of Object.keys(AUDIT_AREAS) as (keyof typeof AUDIT_AREAS)[]) {
      const { namespaces, actions, except } = areaActions(area);
      for (const action of Object.keys(AUDIT_LINES)) {
        const matches =
          (namespaces.includes(action.split(".")[0] as string) && !except.includes(action)) ||
          actions.includes(action);
        expect([action, matches]).toEqual([action, areaOf(action) === area]);
      }
    }
  });

  test("sentences", () => {
    expect(auditSummary("member.role-changed", { from: "member", to: "admin" }, "Lee Park")).toBe(
      "Changed Lee Park's role from Member to Admin",
    );
    expect(auditSummary("variables.saved", { names: ["A"] }, "shop")).toBe(
      "Saved 1 variable of shop",
    );
    expect(auditSummary("agent.create-app-from-image", {}, "shop")).toBe(
      "Create app from image (shop), with the Agent",
    );
    expect(auditTitle("agent.create-app-from-image")).toBe("Agent: create app from image");
  });

  test("a thing whose name is gone is still called what it was", () => {
    const bare = (action: string) => auditSummary(action, {}, null);
    expect(bare("project.created")).toBe("Added a project that no longer exists");
    expect(bare("project.deleted")).toBe("Deleted a project");
    expect(bare("service.restart")).toBe("Restarted a service that no longer exists");
    expect(bare("service.source-changed")).toBe(
      "Changed the source of a service that no longer exists",
    );
    expect(bare("server.host-key-trusted")).toBe(
      "Trusted the new host key of a server that no longer exists",
    );
    expect(bare("hostname.removed")).toBe("Removed a hostname");
    expect(bare("host.workspace-allowed")).toBe("Let a workspace use the Nearzero host");
    for (const action of Object.keys(AUDIT_LINES))
      expect([action, bare(action)]).not.toEqual([action, expect.stringContaining("something")]);
  });

  test("a CSV field can't run as a formula or break its row", () => {
    expect(csvField("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvField('a "b", c')).toBe('"a ""b"", c"');
    expect(csvField("@x\ny")).toBe(`"'@x\ny"`);
    expect(csvField(null)).toBe("");
  });
});

describe("the log", () => {
  let h: Harness;
  let owner: Browser;
  let member: Browser;

  beforeAll(async () => {
    h = await createHarness({ instanceEmail: INSTANCE_RESEND });
  });
  afterAll(() => h.drop());
  beforeEach(async () => {
    await h.reset();
    owner = await setUpNamedOwner(h);
    member = await addMemberThroughInvitation(h, owner, "lee@example.com", { name: "Lee Park" });
  });

  const summaries = (body: { events: { summary: string }[] }) => body.events.map((e) => e.summary);

  test("owners and admins read it; members can't", async () => {
    const page = await owner.get("/audit-events");
    expect(page.status).toBe(200);
    expect(summaries(page.body)).toContain("Invited lee@example.com as Member");
    expect(summaries(page.body)).toContain("Joined the workspace as Member");
    expect(page.body.people.map((p: { name: string }) => p.name)).toEqual([
      "Lee Park",
      "Olivia Owner",
    ]);
    for (const path of [
      "/audit-events",
      "/audit-events/export",
      "/audit-events/retention?days=90",
    ]) {
      expect((await member.get(path)).status).toBe(403);
    }
    expect((await member.put("/audit-events/retention", { days: 365 })).status).toBe(403);
    expect((await h.browser().get("/audit-events")).status).toBe(401);
    expect((await owner.get("/workspace")).body.can).toMatchObject({ audit: true, security: true });
    expect((await member.get("/workspace")).body.can).toMatchObject({
      audit: false,
      security: false,
    });
  });

  test("says who did it, when there is no account to name", async () => {
    const workspaceId = (await owner.get("/workspace")).body.workspace.id;
    // Someone single sign-on refused never had an account; a deleted one leaves its id behind.
    for (const personId of [null, crypto.randomUUID()]) {
      await recordAudit(
        h.test.db,
        silentLogger,
        { kind: "person", personId, clientAddress: "203.0.113.9" },
        { action: "auth.sso-refused", workspaceId, details: { connection: "Okta", reason: "x" } },
      );
    }
    const page = await owner.get("/audit-events");
    expect(
      page.body.events.slice(0, 2).map((e: { actor: { name: string } }) => e.actor.name),
    ).toEqual(["Someone who has left", "Someone not signed in"]);
  });

  test("another workspace's admin sees its own events and its people's sign-ins only", async () => {
    const leeId = await personIdOf(h, "lee@example.com");
    // Lee's own workspace, where Lee is the owner, holds nothing of Acme's.
    const own = await h.test.db
      .selectFrom("membership")
      .select("workspace_id as id")
      .where("person_id", "=", leeId)
      .where("role", "=", "owner")
      .executeTakeFirstOrThrow();
    expect((await member.post(`/workspaces/${own.id}/switch`)).status).toBe(200);
    await h.browser({ peer: nextPeer() }).signIn("owner@example.com", "not the password");
    await h.browser({ peer: nextPeer() }).signIn("lee@example.com", "not the password");
    await h.browser({ peer: nextPeer() }).signIn("stranger@example.com", "not the password");
    const page = await member.get("/audit-events");
    expect(page.status).toBe(200);
    const text = JSON.stringify(page.body);
    expect(text).not.toContain("owner@example.com");
    expect(text).not.toContain("stranger@example.com");
    expect(text).not.toContain("Invited");
    expect(summaries(page.body)).toContain("Sign-in failed: wrong email or password");
    expect(
      page.body.events.every((e: { actor: { personId: string | null; email: string | null } }) =>
        e.actor.personId ? e.actor.personId === leeId : e.actor.email === "lee@example.com",
      ),
    ).toBe(true);
    // The install's own owner sees every failed sign-in, whoever it was for.
    const all = await owner.get("/audit-events?area=sign-in&q=stranger");
    expect(all.body.events).toHaveLength(1);
  });

  test("filters: who, area, days and words", async () => {
    const leeId = await personIdOf(h, "lee@example.com");
    const by = await owner.get(`/audit-events?who=${leeId}`);
    expect(by.body.events.length).toBeGreaterThan(0);
    expect(new Set(by.body.events.map((e: { actor: { name: string } }) => e.actor.name))).toEqual(
      new Set(["Lee Park"]),
    );
    const server = await owner.get("/audit-events?who=server");
    expect(summaries(server.body)).toEqual(["Created the owner's account on the server"]);
    const area = await owner.get("/audit-events?area=sign-in");
    expect(new Set(area.body.events.map((e: { area: string }) => e.area))).toEqual(
      new Set(["sign-in"]),
    );
    // By words: a title, a name behind an id, an address with a wildcard in it.
    expect((await owner.get("/audit-events?q=invited")).body.events.length).toBeGreaterThan(0);
    expect((await owner.get("/audit-events?q=lee%20park")).body.events.length).toBeGreaterThan(0);
    expect((await owner.get("/audit-events?q=%25%25")).body.events).toEqual([]);
    const today = new Date().toISOString().slice(0, 10);
    expect(
      (await owner.get(`/audit-events?from=${today}&to=${today}`)).body.events.length,
    ).toBeGreaterThan(0);
    expect((await owner.get("/audit-events?to=2020-01-01")).body.events).toEqual([]);
    for (const bad of [
      "who=me",
      "area=nothing",
      "from=yesterday",
      "from=2026-12-02&to=2026-12-01",
      "before=x",
    ]) {
      expect([bad, (await owner.get(`/audit-events?${bad}`)).status]).toEqual([bad, 400]);
    }
  });

  test("days follow the reader's time zone", async () => {
    const workspaceId = (await owner.get("/workspace")).body.workspace.id;
    await recordAudit(
      h.test.db,
      silentLogger,
      { kind: "system" },
      { action: "task.created", workspaceId, details: { name: "late" } },
    );
    await h.test.db
      .updateTable("audit_event")
      .set({ occurred_at: new Date("2026-06-02T03:00:00Z") })
      .where("action", "=", "task.created")
      .execute();
    // 03:00 UTC on 2 June is still 1 June in New York.
    expect(
      (await owner.get("/audit-events?from=2026-06-01&to=2026-06-01&tz=America%2FNew_York")).body
        .events,
    ).toHaveLength(1);
    expect(
      (await owner.get("/audit-events?from=2026-06-01&to=2026-06-01")).body.events,
    ).toHaveLength(0);
  });

  test("pages forwards and back without losing or repeating an event", async () => {
    const workspaceId = (await owner.get("/workspace")).body.workspace.id;
    for (let i = 0; i < 120; i++) {
      await recordAudit(
        h.test.db,
        silentLogger,
        { kind: "system" },
        { action: "task.created", workspaceId, details: { name: `t${i}` } },
      );
    }
    const ids: string[] = [];
    let query = "";
    let last: { events: { id: string }[]; older: string | null; newer: string | null };
    do {
      last = (await owner.get(`/audit-events?area=tasks${query}`)).body;
      ids.push(...last.events.map((e) => e.id));
      query = `&before=${last.older}`;
    } while (last.older);
    expect(ids).toHaveLength(120);
    expect(new Set(ids).size).toBe(120);
    const back = (await owner.get(`/audit-events?area=tasks&after=${last.newer}`)).body;
    expect(back.events.map((e: { id: string }) => e.id)).toEqual(ids.slice(50, 100));
    expect(back.newer).not.toBeNull();
    const first = (await owner.get(`/audit-events?area=tasks&after=${back.newer}`)).body;
    expect(first.events.map((e: { id: string }) => e.id)).toEqual(ids.slice(0, 50));
    expect(first.newer).toBeNull();
  });

  test("exports what the filters show, records it, and keeps secrets out", async () => {
    const workspaceId = (await owner.get("/workspace")).body.workspace.id;
    await h.test.db
      .insertInto("audit_event")
      .values({
        workspace_id: workspaceId,
        actor_kind: "person",
        actor_label: "=cmd@example.com",
        action: "task.created",
        details: JSON.stringify({ name: 'a "b"', apiKey: "sk-live-1" }),
      })
      .execute();
    const csv = await owner.get("/audit-events/export?area=tasks");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toStartWith("text/csv");
    expect(csv.headers.get("content-disposition")).toMatch(
      /^attachment; filename="audit-log-acme-inc[^"]*\.csv"$/,
    );
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(csv.body);
    expect(text.startsWith("\uFEFFTime,Who,Email,")).toBe(true);
    expect(text.trim().split("\r\n")).toHaveLength(2);
    expect(text).toContain("'=cmd@example.com");
    expect(text).toContain('Added the task a ""b""');
    expect(text).not.toContain("sk-live-1");
    const lines = await owner.get("/audit-events/export?format=jsonl");
    const events = new TextDecoder().decode(lines.body).trim().split("\n");
    expect(events.map((line) => JSON.parse(line).action)).toContain("member.invited");
    expect(lines.headers.get("content-disposition")).toContain(".jsonl");
    expect((await owner.get("/audit-events?q=exported")).body.events).toHaveLength(2);
    expect((await owner.get("/audit-events/export?format=xml")).status).toBe(400);
  });

  test("keeps events for as long as an administrator chose", async () => {
    expect((await owner.get("/audit-events")).body.retention).toEqual({
      days: 90,
      canChange: true,
    });
    const workspaceId = (await owner.get("/workspace")).body.workspace.id;
    const old = async (days: number) => {
      const row = await h.test.db
        .insertInto("audit_event")
        .values({
          workspace_id: workspaceId,
          actor_kind: "system",
          action: "task.created",
          occurred_at: new Date(Date.now() - days * 86_400_000),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return row.id;
    };
    const recent = await old(100);
    const ancient = await old(400);
    expect((await owner.put("/audit-events/retention", { days: 100 })).status).toBe(400);
    expect((await owner.put("/audit-events/retention", { days: 365 })).status).toBe(200);
    expect((await owner.get("/audit-events/retention?days=90")).body.removes).toBe(2);
    // biome-ignore lint/suspicious/noExplicitAny: the job reads only the database and the log.
    await pruneIdentityRecords.run({}, { db: h.test.db, log: silentLogger } as any);
    const left = await h.test.db
      .selectFrom("audit_event")
      .select("id")
      .where("id", "in", [recent, ancient])
      .execute();
    expect(left.map((row) => row.id)).toEqual([recent]);
    expect(summaries((await owner.get("/audit-events?area=security")).body)).toContain(
      "Changed how long audit events are kept to 1 year",
    );
  });
});
