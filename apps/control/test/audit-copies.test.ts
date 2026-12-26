import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { AUDIT_COPY_LIMIT, AUDIT_COPY_MESSAGES } from "@nearzero/shared";
import { sql } from "kysely";
import { recordAudit } from "../src/audit/audit.ts";
import { finalUpTo, runAuditCopies } from "../src/audit/copies/deliver.ts";
import { copyDelivery, webhookSignature } from "../src/audit/copies/send.ts";
import { AUDIT_COPIES_JOB } from "../src/audit/copies/wake.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { controlSchedules, keepSchedules } from "../src/jobs/schedules.ts";
import { silentLogger } from "../src/log.ts";
import { defaultObjects } from "../src/services.ts";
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
import { addMember } from "./support/projects.ts";

/**
 * Copies of the audit log (spec 52): the signed upload to an S3 compatible bucket and the signed
 * POST to a webhook, against a store and a receiver that check the signatures themselves; what a
 * copy carries, its place, its retries and their one audit event; who may do what; and that no
 * key, secret or header is in an answer, an error or the audit log.
 */

setDefaultTimeout(120_000);

const ACCESS = "nz-test-access";
const SECRET_KEY = "nz-test-secret-key-0123456789";
const HEADER = "Authorization: Splunk 5f1d7c0a-token-0123";

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Uint8Array, value: string) =>
  createHmac("sha256", key).update(value, "utf8").digest();

interface Received {
  method: string;
  host: string;
  path: string;
  headers: Headers;
  body: Uint8Array;
}

/** Checks an AWS Signature Version 4 the way a store does: from the request alone. */
function signatureHolds(request: Received, secret: string): boolean {
  const given =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(
      request.headers.get("authorization") ?? "",
    );
  if (!given) return false;
  const [, , day = "", region = "", signed = "", signature = ""] = given;
  const hash = request.headers.get("x-amz-content-sha256") ?? "";
  if (hash !== sha256(request.body)) return false;
  const canonical = [
    request.method,
    request.path,
    "",
    ...signed.split(";").map((name) => `${name}:${request.headers.get(name) ?? ""}`),
    "",
    signed,
    hash,
  ].join("\n");
  const toSign = [
    "AWS4-HMAC-SHA256",
    request.headers.get("x-amz-date") ?? "",
    `${day}/${region}/s3/aws4_request`,
    sha256(canonical),
  ].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), "s3"), "aws4_request");
  return hmac(key, toSign).toString("hex") === signature;
}

/** An S3 compatible store and a webhook receiver, behind the one address names resolve to. */
class Outside {
  readonly objects = new Map<string, Uint8Array>();
  readonly puts: Received[] = [];
  readonly posts: Received[] = [];
  /** What the receiver answers; a store answers 200 to a request it can check. */
  webhookStatus = 200;
  storeStatus = 200;
  /** Runs when a request arrives, before it is answered: what happens while a copy is sent. */
  before: ((request: Received) => Promise<void>) | null = null;
  /** A store whose error answer never ends, and how much of it was asked for. */
  endless = false;
  pulled = 0;
  cancelled = false;

  readonly handle = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const raw = init?.body;
    const body =
      typeof raw === "string"
        ? new TextEncoder().encode(raw)
        : raw instanceof Uint8Array
          ? raw
          : new Uint8Array();
    const request: Received = {
      method: init?.method ?? "GET",
      host: headers.get("host") ?? url.host,
      path: url.pathname,
      headers,
      body,
    };
    if (init?.redirect !== "manual") throw new Error("A copy must never follow a redirect.");
    await this.before?.(request);
    if (request.method === "PUT") {
      this.puts.push(request);
      if (this.endless) {
        const start = new TextEncoder().encode("<Error><Code>SlowDown</Code>");
        const more = new Uint8Array(64 * 1024).fill(0x20);
        return new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => {
              controller.enqueue(this.pulled++ === 0 ? start : more);
            },
            cancel: () => {
              this.cancelled = true;
            },
          }),
          { status: 503 },
        );
      }
      if (this.storeStatus !== 200) {
        return new Response(
          `<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>${SECRET_KEY}</Message></Error>`,
          { status: this.storeStatus },
        );
      }
      if (!signatureHolds(request, SECRET_KEY)) {
        return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
      }
      // As Amazon S3 does for a bucket that keeps objects with Object Lock: no upload without
      // its checksum, and none whose checksum is of something else.
      const md5 = request.headers.get("content-md5");
      if (!md5) return new Response("<Error><Code>InvalidRequest</Code></Error>", { status: 400 });
      if (md5 !== createHash("md5").update(body).digest("base64")) {
        return new Response("<Error><Code>BadDigest</Code></Error>", { status: 400 });
      }
      this.objects.set(`${request.host}${request.path}`, body);
      return new Response(null, { status: 200 });
    }
    this.posts.push(request);
    if (this.webhookStatus >= 300 && this.webhookStatus < 400) {
      return new Response(null, {
        status: this.webhookStatus,
        headers: { location: "https://elsewhere.example.com/" },
      });
    }
    return new Response(`the receiver's own words ${HEADER}`, { status: this.webhookStatus });
  };

  lines(key: string): Record<string, unknown>[] {
    const body = this.objects.get(key);
    if (!body)
      throw new Error(`No object ${key}; there are ${[...this.objects.keys()].join(", ")}`);
    return gunzipSync(body)
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  }

  posted(request: Received | undefined): Record<string, unknown>[] {
    return new TextDecoder()
      .decode(request?.body)
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
}

const DEFAULTS = { ...copyDelivery };

describe("copies of the audit log", () => {
  let h: Harness;
  let outside: Outside;
  let owner: Browser;
  let member: Browser;
  let workspaceId: string;

  /** Where names under example.com resolve in the harness: the address requests are sent to. */
  let publicAddress = "";

  beforeAll(async () => {
    // The real kinds of object, so a member can be given one backup destination.
    h = await createHarness({
      instanceEmail: INSTANCE_RESEND,
      extra: { objects: defaultObjects() },
    });
    [publicAddress = ""] = await h.outside.resolveHost("s3.example.com");
  });
  afterAll(async () => {
    Object.assign(copyDelivery, DEFAULTS);
    await h.drop();
  });
  beforeEach(async () => {
    await h.reset();
    await sql`delete from job where kind = ${AUDIT_COPIES_JOB}`.execute(h.test.db);
    Object.assign(copyDelivery, DEFAULTS);
    outside = new Outside();
    h.outside.servers.clear();
    h.outside.dns.clear();
    h.outside.servers.set(publicAddress, outside.handle);
    owner = await setUpNamedOwner(h);
    member = await addMemberThroughInvitation(h, owner, "lee@example.com", { name: "Lee Park" });
    workspaceId = (await owner.get("/workspace")).body.workspace.id;
  });

  async function destination(name = "Offsite backups", bucket = "acme-audit"): Promise<string> {
    const added = await owner.post("/backup-destinations", {
      name,
      provider: "minio",
      endpoint: "https://s3.example.com",
      bucket,
      region: "us-east-1",
      accessKeyId: ACCESS,
      secretAccessKey: SECRET_KEY,
    });
    expect(added.status).toBe(201);
    return added.body.destination.id as string;
  }

  async function storageCopy(name = "Bucket", folder?: string) {
    const added = await owner.post("/audit-copies", {
      kind: "storage",
      name,
      destinationId: await destination(`${name} destination`, `${name.toLowerCase()}-bucket`),
      ...(folder === undefined ? {} : { folder }),
    });
    expect(added.status).toBe(201);
    return added.body.copy as { id: string; folder: string };
  }

  async function webhookCopy(name = "Splunk", extra: Record<string, unknown> = {}) {
    const added = await owner.post("/audit-copies", {
      kind: "webhook",
      name,
      url: "https://logs.example.com/nearzero?source=audit",
      ...extra,
    });
    expect(added.status).toBe(201);
    return { copy: added.body.copy as { id: string }, secret: added.body.secret as string };
  }

  const list = async (browser = owner) => (await browser.get("/audit-copies")).body;
  const copyOf = async (id: string) =>
    (await list()).copies.find((copy: { id: string }) => copy.id === id);
  const due = (id?: string) =>
    (id
      ? sql`update audit_copy set next_attempt_at = now() where id = ${id}`
      : sql`update audit_copy set next_attempt_at = now()`
    ).execute(h.test.db);
  const failedEvents = async () =>
    (
      await h.test.db
        .selectFrom("audit_event")
        .select(["actor_kind", "details"])
        .where("action", "=", "audit-copy.failed")
        .orderBy("id")
        .execute()
    ).map((row) => ({
      by: row.actor_kind as string,
      ...(row.details as { name?: string; reason?: string }),
    }));

  async function switchToOwnWorkspace(browser: Browser, email: string): Promise<string> {
    const own = await h.test.db
      .selectFrom("membership")
      .select("workspace_id as id")
      .where("person_id", "=", await personIdOf(h, email))
      .where("role", "=", "owner")
      .executeTakeFirstOrThrow();
    expect((await browser.post(`/workspaces/${own.id}/switch`)).status).toBe(200);
    return own.id;
  }

  test("who sees copies and who changes them", async () => {
    const { copy } = await webhookCopy();
    const seen = await list();
    expect(seen.can).toEqual({ change: true });
    expect(seen.limit).toBe(AUDIT_COPY_LIMIT);
    expect(seen.copies.map((item: { name: string }) => item.name)).toEqual(["Splunk"]);

    // A member reads nothing of it.
    expect((await member.get("/audit-copies")).status).toBe(403);
    expect((await h.browser().get("/audit-copies")).status).toBe(401);

    // The owner of another workspace reads their own copies, and changes none.
    await switchToOwnWorkspace(member, "lee@example.com");
    const theirs = await member.get("/audit-copies");
    expect(theirs.status).toBe(200);
    expect(theirs.body).toMatchObject({ copies: [], can: { change: false }, destinations: [] });
    const refusals = [
      await member.post("/audit-copies", { kind: "webhook", name: "Mine", url: "not even a url" }),
      await member.patch(`/audit-copies/${copy.id}`, { name: "Theirs" }),
      await member.post(`/audit-copies/${copy.id}/test`),
      await member.post(`/audit-copies/${copy.id}/secret`),
      await member.delete(`/audit-copies/${copy.id}`),
    ];
    expect(refusals.map((reply) => reply.status)).toEqual([403, 403, 403, 403, 403]);
    expect(refusals[0]?.body.error.message).toBe(
      "Only this server's administrators can change this.",
    );
    expect(outside.posts).toHaveLength(0);
    expect((await copyOf(copy.id)).name).toBe("Splunk");
  });

  test("a storage copy writes the whole history as signed gzip files, then follows the log", async () => {
    const copy = await storageCopy();
    expect(copy.folder).toBe("audit-log");
    expect(await runAuditCopies(h.services)).toMatchObject({ failed: 0, more: false });

    expect(outside.puts).toHaveLength(1);
    const put = outside.puts[0] as Received;
    expect(put.host).toBe("s3.example.com");
    expect(put.headers.get("content-type")).toBe("application/gzip");
    expect(signatureHolds(put, SECRET_KEY)).toBe(true);
    expect(signatureHolds(put, "another secret")).toBe(false);
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "/");
    expect(put.path).toMatch(
      new RegExp(`^/bucket-bucket/audit-log/${day}/000000000001-0000000000\\d\\d\\.jsonl\\.gz$`),
    );

    // The same events, with the same fields, as the page's JSON Lines export.
    const lines = outside.lines(`s3.example.com${put.path}`);
    const exported = new TextDecoder()
      .decode((await owner.get("/audit-events/export?format=jsonl")).body as ArrayBuffer)
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
      .reverse();
    expect(lines.length).toBeGreaterThan(5);
    expect(lines).toEqual(exported.slice(0, lines.length));
    expect(Object.keys(lines[0] as object)).toEqual([
      "id",
      "at",
      "action",
      "title",
      "summary",
      "area",
      "areaLabel",
      "actor",
      "target",
      "address",
      "details",
    ]);
    // The first workspace's copy carries the install's own events too.
    expect(lines.map((line) => line.summary)).toContain(
      "Created the owner's account on the server",
    );

    const state = await copyOf(copy.id);
    expect(state.eventsSent).toBe(lines.length);
    expect(state.error).toBeNull();
    expect(Date.now() - Date.parse(state.lastSentAt)).toBeLessThan(60_000);
    expect(state.where).toBe("Bucket destination, in audit-log");

    // Only what is new is sent next: the export above, and nothing twice.
    expect(await runAuditCopies(h.services)).toMatchObject({ sent: 1, failed: 0 });
    expect(outside.puts).toHaveLength(2);
    const next = outside.lines(`s3.example.com${outside.puts[1]?.path}`);
    expect(next.map((line) => line.action)).toEqual(["audit.exported"]);
    expect(Number(next[0]?.id)).toBe(Number(lines.at(-1)?.id) + 1);
    expect(await runAuditCopies(h.services)).toEqual({ sent: 0, failed: 0, more: false });
    expect(outside.puts).toHaveLength(2);
  });

  test("one file holds one day's events, and a long history is sent in a row", async () => {
    await sql`delete from audit_event`.execute(h.test.db);
    for (const at of [
      "2026-12-24T23:59:58Z",
      "2026-12-24T23:59:59Z",
      "2026-12-25T00:00:00Z",
      "2026-12-25T12:00:00Z",
      "2026-12-25T18:00:00Z",
      "2026-12-26T09:00:00Z",
    ]) {
      await h.test.db
        .insertInto("audit_event")
        .values({
          occurred_at: new Date(at),
          workspace_id: workspaceId,
          actor_kind: "system",
          action: "workspace.renamed",
          details: JSON.stringify({ name: "Acme" }),
        })
        .execute();
    }
    Object.assign(copyDelivery, { storageBatch: 2, batchesPerRun: 2 });
    const added = await owner.post("/audit-copies", {
      kind: "storage",
      name: "Days",
      destinationId: await destination(),
      folder: "/logs/nearzero/",
    });
    expect(added.body.copy.folder).toBe("logs/nearzero");
    const before = (
      await h.test.db.selectFrom("audit_event").select("id").orderBy("id").execute()
    ).map((row) => Number(row.id));

    // Two files a go here: the first go stops with more to send.
    expect(await runAuditCopies(h.services)).toMatchObject({ failed: 0, more: true });
    expect(
      outside.puts.map((put) => put.path.replace(/^\/acme-audit\/logs\/nearzero\//, "")),
    ).toEqual([
      `2026/12/24/${String(before[0]).padStart(12, "0")}-${String(before[1]).padStart(12, "0")}.jsonl.gz`,
      `2026/12/25/${String(before[2]).padStart(12, "0")}-${String(before[3]).padStart(12, "0")}.jsonl.gz`,
    ]);
    while ((await runAuditCopies(h.services)).more);
    const sent = outside.puts.flatMap((put) =>
      outside.lines(`s3.example.com${put.path}`).map((line) => ({
        id: Number(line.id),
        day: String(line.at).slice(0, 10).replaceAll("-", "/"),
        folder: put.path.split("/").slice(4, 7).join("/"),
      })),
    );
    // Every event once, in order, each in the folder of its own day.
    const all = (
      await h.test.db.selectFrom("audit_event").select("id").orderBy("id").execute()
    ).map((row) => Number(row.id));
    expect(sent.map((line) => line.id)).toEqual(all.filter((id) => id <= (sent.at(-1)?.id ?? 0)));
    expect(sent.length).toBeGreaterThanOrEqual(7);
    for (const line of sent) expect(line.folder).toBe(line.day);
  });

  test("a webhook copy posts signed JSON Lines, a few hundred at a time", async () => {
    Object.assign(copyDelivery, { webhookBatch: 4 });
    const { copy, secret } = await webhookCopy("Splunk", { header: HEADER });
    expect(secret).toMatch(/^nzas_[A-Za-z0-9_-]{43}$/);
    const listed = await list();
    expect(listed.copies[0]).toMatchObject({
      kind: "webhook",
      url: "https://logs.example.com/nearzero?source=audit",
      where: "logs.example.com",
      hasHeader: true,
      destination: null,
      folder: null,
    });
    // Neither the secret nor the header is ever read back, and neither is stored as it is.
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(listed)).not.toContain("5f1d7c0a");
    const stored = await h.test.db
      .selectFrom("audit_copy")
      .selectAll()
      .where("id", "=", copy.id)
      .executeTakeFirstOrThrow();
    expect(stored.secret_sealed).toStartWith("nzs1.");
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(JSON.stringify(stored)).not.toContain("5f1d7c0a");

    const run = await runAuditCopies(h.services);
    expect(run.failed).toBe(0);
    expect(outside.posts.length).toBeGreaterThan(1);
    const ids: number[] = [];
    for (const post of outside.posts) {
      expect(post.host).toBe("logs.example.com");
      expect(post.path).toBe("/nearzero");
      expect(post.headers.get("content-type")).toBe("application/x-ndjson");
      expect(post.headers.get("user-agent")).toMatch(/^Nearzero-Audit-Log\/\d/);
      expect(post.headers.get("authorization")).toBe("Splunk 5f1d7c0a-token-0123");
      const body = new TextDecoder().decode(post.body);
      const timestamp = post.headers.get("x-nearzero-timestamp") ?? "";
      expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(60);
      // The signature, worked out here from the documented rule alone.
      expect(post.headers.get("x-nearzero-signature")).toBe(
        `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`,
      );
      expect(webhookSignature("another secret", timestamp, body)).not.toBe(
        post.headers.get("x-nearzero-signature"),
      );
      const lines = outside.posted(post);
      expect(lines.length).toBeLessThanOrEqual(4);
      expect(post.headers.get("x-nearzero-events")).toBe(String(lines.length));
      expect(post.headers.get("x-nearzero-delivery")).toBe(
        `${copy.id}:${lines[0]?.id}-${lines.at(-1)?.id}`,
      );
      ids.push(...lines.map((line) => Number(line.id)));
    }
    expect(ids).toEqual(ids.map((_, index) => index + 1));
    expect((await copyOf(copy.id)).eventsSent).toBe(ids.length);
  });

  test("a failure waits longer each time, is recorded once, and loses nothing", async () => {
    const { copy } = await webhookCopy();
    outside.webhookStatus = 503;
    expect(await runAuditCopies(h.services)).toEqual({ sent: 0, failed: 1, more: false });
    let state = await copyOf(copy.id);
    expect(state.error.message).toBe("logs.example.com answered 503.");
    expect(state.eventsSent).toBe(0);
    expect(state.lastSentAt).toBeNull();
    const since = state.error.since;

    const waits = async () => {
      const row = await sql<{ wait: number; failures: number }>`
        select extract(epoch from next_attempt_at - now())::float8 as wait, failures
        from audit_copy where id = ${copy.id}
      `.execute(h.test.db);
      return row.rows[0] as { wait: number; failures: number };
    };
    // Not due again for five minutes: a go in between sends nothing at all.
    expect(Math.round((await waits()).wait / 60)).toBe(5);
    const asked = outside.posts.length;
    expect(await runAuditCopies(h.services)).toEqual({ sent: 0, failed: 0, more: false });
    expect(outside.posts).toHaveLength(asked);

    for (const minutes of [15, 30, 60, 60]) {
      await due(copy.id);
      expect((await runAuditCopies(h.services)).failed).toBe(1);
      expect(Math.round((await waits()).wait / 60)).toBe(minutes);
    }
    expect((await waits()).failures).toBe(5);
    state = await copyOf(copy.id);
    expect(state.error.since).toBe(since);
    // Five tries, one event, by Nearzero itself, with the reason.
    expect(await failedEvents()).toEqual([
      { by: "system", name: "Splunk", reason: "logs.example.com answered 503." },
    ]);
    const page = await owner.get("/audit-events?area=security");
    expect(page.body.events.map((event: { summary: string }) => event.summary)).toContain(
      "The audit log copy Splunk is failing: logs.example.com answered 503",
    );

    // It works again: everything from the first event arrives, the failure's own event too.
    outside.webhookStatus = 200;
    const failedBefore = outside.posts.length;
    await due(copy.id);
    expect((await runAuditCopies(h.services)).failed).toBe(0);
    const arrived = outside.posts.slice(failedBefore).flatMap((post) => outside.posted(post));
    expect(arrived.map((line) => Number(line.id))).toEqual(arrived.map((_, index) => index + 1));
    expect(arrived.map((line) => line.action)).toContain("audit-copy.failed");
    state = await copyOf(copy.id);
    expect(state.error).toBeNull();
    expect(state.eventsSent).toBe(arrived.length);

    // The next failure after a success is a new one, recorded again.
    outside.webhookStatus = 401;
    await recordAudit(
      h.test.db,
      silentLogger,
      { kind: "system" },
      {
        action: "workspace.renamed",
        workspaceId,
      },
    );
    await due(copy.id);
    expect((await runAuditCopies(h.services)).failed).toBe(1);
    expect((await failedEvents()).map((event) => event.reason)).toEqual([
      "logs.example.com answered 503.",
      "logs.example.com refused the events (401). Check the signing secret and the extra header in your collector.",
    ]);
  });

  test("a redirect, a store's refusal and unreadable keys are failures in plain words", async () => {
    const { copy: hook } = await webhookCopy("Hook", { header: HEADER });
    const bucket = await storageCopy("Bucket");
    outside.webhookStatus = 302;
    outside.storeStatus = 403;
    expect((await runAuditCopies(h.services)).failed).toBe(2);
    expect((await copyOf(hook.id)).error.message).toBe(
      "logs.example.com answered with a redirect (302). Use the final address.",
    );
    // The store's code is quoted; nothing else it said is.
    expect((await copyOf(bucket.id)).error.message).toBe(
      "The bucket bucket-bucket refused the upload (403, AccessDenied). Check that the destination's keys can write to it.",
    );

    await sql`update backup_destination set keys_sealed = 'nzs1.x'`.execute(h.test.db);
    outside.storeStatus = 200;
    await due(bucket.id);
    await runAuditCopies(h.services);
    expect((await copyOf(bucket.id)).error.message).toContain("keys can't be read any more");

    const everything = JSON.stringify([
      await list(),
      (await owner.get("/audit-events")).body,
      await h.test.db.selectFrom("audit_event").select("details").execute(),
    ]);
    for (const hidden of [SECRET_KEY, "5f1d7c0a", "the receiver's own words"]) {
      expect(everything).not.toContain(hidden);
    }
  });

  test("a store whose error answer never ends is read only as far as its code", async () => {
    const bucket = await storageCopy("Bucket");
    outside.endless = true;
    expect((await runAuditCopies(h.services)).failed).toBe(1);
    expect((await copyOf(bucket.id)).error.message).toBe(
      "The bucket bucket-bucket answered 503, SlowDown.",
    );
    // A few thousand characters were asked for, and then the answer was dropped.
    expect(outside.pulled).toBeLessThan(4);
    expect(outside.cancelled).toBe(true);
  });

  test("an event that is still being written holds the sending back, and none is passed over", async () => {
    const { copy } = await webhookCopy();
    expect((await runAuditCopies(h.services)).failed).toBe(0);
    const sentBefore = (await copyOf(copy.id)).eventsSent;
    const asked = outside.posts.length;
    Object.assign(copyDelivery, { lockTries: 3, lockWaitMs: 10 });

    // One change writes its event and stays open; a later one is saved meanwhile.
    let finish: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let written: () => void = () => {};
    const wrote = new Promise<void>((resolve) => {
      written = resolve;
    });
    const open = h.test.db.transaction().execute(async (trx) => {
      await recordAudit(
        trx,
        silentLogger,
        { kind: "system" },
        {
          action: "workspace.renamed",
          workspaceId,
          details: { name: "Saved late" },
        },
      );
      written();
      await held;
    });
    await wrote;
    await recordAudit(
      h.test.db,
      silentLogger,
      { kind: "system" },
      {
        action: "workspace.renamed",
        workspaceId,
        details: { name: "Saved first" },
      },
    );
    expect(await finalUpTo(h.services)).toBeNull();
    // Nothing is sent, not even the event that is already saved: its turn is after the other.
    expect(await runAuditCopies(h.services)).toEqual({ sent: 0, failed: 0, more: false });
    expect(outside.posts).toHaveLength(asked);

    finish();
    await open;
    expect(await runAuditCopies(h.services)).toEqual({ sent: 2, failed: 0, more: false });
    const lines = outside.posted(outside.posts.at(-1));
    expect(lines.map((line) => (line.details as { value: string }[])[0]?.value)).toEqual([
      "Saved late",
      "Saved first",
    ]);
    expect((await copyOf(copy.id)).eventsSent).toBe(sentBefore + 2);
  });

  test("Send a test sends one line now, and says whether it arrived", async () => {
    const bucket = await storageCopy("Bucket", "");
    const stored = await owner.post(`/audit-copies/${bucket.id}/test`);
    expect(stored.status).toBe(200);
    expect(stored.body).toEqual({
      ok: true,
      message: "Sent. Look for nearzero-test.jsonl.gz in the bucket.",
    });
    const [line] = outside.lines("s3.example.com/bucket-bucket/nearzero-test.jsonl.gz");
    expect(line).toMatchObject({
      id: "test",
      action: "audit-copy.tested",
      summary: "Sent a test to the audit log copy Bucket",
      actor: { kind: "person", name: "Olivia Owner", email: "owner@example.com" },
      target: { kind: "audit_copy", id: bucket.id, name: "Bucket" },
    });
    // A test moves no place: the history is still to come.
    expect((await copyOf(bucket.id)).eventsSent).toBe(0);

    const { copy: hook, secret } = await webhookCopy();
    outside.webhookStatus = 500;
    await runAuditCopies(h.services);
    const failing = await owner.post(`/audit-copies/${hook.id}/test`);
    expect(failing.body).toEqual({ ok: false, message: "logs.example.com answered 500." });
    outside.webhookStatus = 200;
    const working = await owner.post(`/audit-copies/${hook.id}/test`);
    expect(working.body).toEqual({ ok: true, message: "Sent. logs.example.com accepted it." });
    const post = outside.posts.at(-1) as Received;
    expect(post.headers.get("x-nearzero-delivery")).toBe(`${hook.id}:test`);
    expect(post.headers.get("x-nearzero-signature")).toBe(
      webhookSignature(
        secret,
        post.headers.get("x-nearzero-timestamp") ?? "",
        new TextDecoder().decode(post.body),
      ),
    );
    // A test that works makes a failing copy try again at once, in a go of its own.
    const waiting = await sql<{ due: boolean }>`
      select next_attempt_at <= now() as due from audit_copy where id = ${hook.id}
    `.execute(h.test.db);
    expect(waiting.rows[0]?.due).toBe(true);
    const page = await owner.get("/audit-events?area=security");
    const said = page.body.events.map((event: { summary: string }) => event.summary);
    expect(said).toContain("Sent a test to the audit log copy Splunk");
    expect(said).toContain("Sent a test to the audit log copy Splunk, and it didn't arrive");
  });

  test("a new secret replaces the old one at once", async () => {
    const { copy, secret } = await webhookCopy();
    const made = await owner.post(`/audit-copies/${copy.id}/secret`);
    expect(made.status).toBe(200);
    expect(made.body.secret).toMatch(/^nzas_/);
    expect(made.body.secret).not.toBe(secret);
    await runAuditCopies(h.services);
    const post = outside.posts[0] as Received;
    const signed = (with_: string) =>
      webhookSignature(
        with_,
        post.headers.get("x-nearzero-timestamp") ?? "",
        new TextDecoder().decode(post.body),
      );
    expect(post.headers.get("x-nearzero-signature")).toBe(signed(made.body.secret));
    expect(post.headers.get("x-nearzero-signature")).not.toBe(signed(secret));
    const bucket = await storageCopy();
    expect((await owner.post(`/audit-copies/${bucket.id}/secret`)).status).toBe(400);
    const events = JSON.stringify((await owner.get("/audit-events")).body);
    expect(events).toContain("Made a new signing secret for the audit log copy Splunk");
    expect(events).not.toContain(made.body.secret);
  });

  test("editing keeps the place, the secret and the header", async () => {
    const { copy, secret } = await webhookCopy("Splunk", { header: HEADER });
    await runAuditCopies(h.services);
    const sentBefore = (await copyOf(copy.id)).eventsSent;
    const edited = await owner.patch(`/audit-copies/${copy.id}`, {
      name: "Datadog",
      url: "https://intake.example.com/logs",
      header: "",
    });
    expect(edited.status).toBe(200);
    expect(edited.body.copy).toMatchObject({
      name: "Datadog",
      where: "intake.example.com",
      hasHeader: true,
      eventsSent: sentBefore,
    });
    const asked = outside.posts.length;
    await runAuditCopies(h.services);
    const post = outside.posts[asked] as Received;
    expect(post.host).toBe("intake.example.com");
    expect(post.headers.get("authorization")).toBe("Splunk 5f1d7c0a-token-0123");
    expect(post.headers.get("x-nearzero-signature")).toBe(
      webhookSignature(
        secret,
        post.headers.get("x-nearzero-timestamp") ?? "",
        new TextDecoder().decode(post.body),
      ),
    );
    // Only what is new went to the new address.
    expect(outside.posted(post).map((line) => line.action)).toEqual(["audit-copy.changed"]);
    expect(outside.posted(post)[0]?.details).toEqual([
      { label: "Name", value: "Datadog" },
      { label: "Changed", value: "name, address" },
    ]);

    // A new header replaces the saved one, and null takes it away.
    await owner.patch(`/audit-copies/${copy.id}`, { header: "DD-API-KEY: 0a1b2c3d" });
    await runAuditCopies(h.services);
    expect(outside.posts.at(-1)?.headers.get("dd-api-key")).toBe("0a1b2c3d");
    expect(outside.posts.at(-1)?.headers.get("authorization")).toBeNull();
    expect(
      (await owner.patch(`/audit-copies/${copy.id}`, { header: null })).body.copy.hasHeader,
    ).toBe(false);

    const bucket = await storageCopy("Bucket");
    const other = await destination("Second", "second-bucket");
    const moved = await owner.patch(`/audit-copies/${bucket.id}`, {
      destinationId: other,
      folder: "security/audit",
    });
    expect(moved.body.copy).toMatchObject({
      folder: "security/audit",
      where: "Second, in security/audit",
      destination: { id: other, name: "Second", bucket: "second-bucket", providerLabel: "MinIO" },
    });
    await runAuditCopies(h.services);
    expect(outside.puts.at(-1)?.path).toStartWith("/second-bucket/security/audit/");

    // What can't be: a taken name, the other kind's fields, a copy that isn't this workspace's.
    const taken = await owner.patch(`/audit-copies/${bucket.id}`, { name: "datadog" });
    expect(taken.status).toBe(409);
    expect(taken.body.error.fields.name).toBe(
      "A copy named datadog already exists. Use another name.",
    );
    expect(
      (await owner.patch(`/audit-copies/${bucket.id}`, { url: "https://a.example.com" })).status,
    ).toBe(400);
    expect((await owner.patch(`/audit-copies/${copy.id}`, { folder: "x" })).status).toBe(400);
    expect((await owner.patch(`/audit-copies/${crypto.randomUUID()}`, { name: "x" })).status).toBe(
      404,
    );
    expect((await owner.patch("/audit-copies/nothing", { name: "x" })).status).toBe(404);
  });

  test("a copy removed while it is being sent gets nothing more, and no failure is recorded", async () => {
    copyDelivery.webhookBatch = 2;
    const { copy } = await webhookCopy();
    let removed = false;
    outside.before = async () => {
      if (removed) return;
      removed = true;
      expect((await owner.delete(`/audit-copies/${copy.id}`)).status).toBe(204);
    };
    // The receiver fails as well: what failed is a copy that isn't there any more.
    outside.webhookStatus = 500;
    const run = await runAuditCopies(h.services);
    expect(run.failed).toBe(0);
    expect(outside.posts).toHaveLength(1);
    expect(await failedEvents()).toEqual([]);

    // The same when the receiver takes the events: the history is several requests long, and
    // only the one that was on its way when the copy was removed is made.
    outside.webhookStatus = 200;
    outside.posts.length = 0;
    const { copy: second } = await webhookCopy("Again");
    removed = false;
    outside.before = async () => {
      if (removed) return;
      removed = true;
      expect((await owner.delete(`/audit-copies/${second.id}`)).status).toBe(204);
    };
    expect((await runAuditCopies(h.services)).failed).toBe(0);
    expect(outside.posts).toHaveLength(1);
    expect(await failedEvents()).toEqual([]);
  });

  test("a copy changed while it is being sent goes on as it is now, from the same place", async () => {
    copyDelivery.webhookBatch = 2;
    const { copy } = await webhookCopy();
    let edited = false;
    outside.before = async () => {
      if (edited) return;
      edited = true;
      const saved = await owner.patch(`/audit-copies/${copy.id}`, {
        url: "https://intake.example.com/logs",
      });
      expect(saved.status).toBe(200);
    };
    const first = await runAuditCopies(h.services);
    // One request was on its way to the old address. Nothing followed it there.
    expect(outside.posts.map((post) => post.host)).toEqual(["logs.example.com"]);
    expect(first).toMatchObject({ failed: 0, more: true });
    expect((await copyOf(copy.id)).eventsSent).toBe(0);

    await runAuditCopies(h.services);
    const later = outside.posts.slice(1);
    expect(later.length).toBeGreaterThan(1);
    expect(later.every((post) => post.host === "intake.example.com")).toBe(true);
    // The new address gets the events of that first request too: none is passed over.
    expect(outside.posted(later[0])[0]?.id).toBe(outside.posted(outside.posts[0])[0]?.id);
    expect(await failedEvents()).toEqual([]);
  });

  test("copies are taken together: one removed before its turn is never sent", async () => {
    const first = await webhookCopy("First");
    const second = await webhookCopy("Second", { url: "https://second.example.com/in" });
    let gone = "";
    outside.before = async (request) => {
      if (gone) return;
      // Whichever is sent first, the other one is removed while it waits.
      const other = request.host === "second.example.com" ? first : second;
      gone = request.host === "second.example.com" ? "logs.example.com" : "second.example.com";
      expect((await owner.delete(`/audit-copies/${other.copy.id}`)).status).toBe(204);
    };
    expect((await runAuditCopies(h.services)).failed).toBe(0);
    expect(outside.posts.length).toBeGreaterThan(0);
    expect(outside.posts.some((post) => post.host === gone)).toBe(false);
    expect(await failedEvents()).toEqual([]);
  });

  test("a copy with nothing new of its own still moves its place on", async () => {
    const { copy } = await webhookCopy();
    await runAuditCopies(h.services);
    const placeOf = async () =>
      (
        await sql<{ place: string; last: string }>`
          select last_event_id::text as place, (select max(id)::text from audit_event) as last
          from audit_copy where id = ${copy.id}
        `.execute(h.test.db)
      ).rows[0];
    // Another workspace is busy; none of it is this copy's.
    const theirs = await switchToOwnWorkspace(member, "lee@example.com");
    for (let index = 0; index < 5; index++) {
      await recordAudit(
        h.test.db,
        silentLogger,
        { kind: "system", personId: null, label: "test" },
        { action: "project.created", workspaceId: theirs, details: { name: `Theirs ${index}` } },
      );
    }
    const before = await placeOf();
    expect(Number(before?.place)).toBeLessThan(Number(before?.last));
    const asked = outside.posts.length;
    await due();
    expect(await runAuditCopies(h.services)).toMatchObject({ sent: 0, failed: 0 });
    expect(outside.posts).toHaveLength(asked);
    const after = await placeOf();
    expect(after?.place).toBe(after?.last);

    // And what is its own after that still arrives.
    await recordAudit(
      h.test.db,
      silentLogger,
      { kind: "system", personId: null, label: "test" },
      { action: "project.created", workspaceId, details: { name: "Ours" } },
    );
    await due();
    expect((await runAuditCopies(h.services)).sent).toBe(1);
    expect(JSON.stringify(outside.posted(outside.posts.at(-1)))).toContain("Ours");
  });

  test("removing a copy stops it and leaves what is stored", async () => {
    const bucket = await storageCopy();
    await runAuditCopies(h.services);
    const stored = outside.objects.size;
    expect(stored).toBe(1);
    expect((await owner.delete(`/audit-copies/${bucket.id}`)).status).toBe(204);
    expect((await list()).copies).toEqual([]);
    expect(await runAuditCopies(h.services)).toEqual({ sent: 0, failed: 0, more: false });
    expect(outside.objects.size).toBe(stored);
    const page = await owner.get("/audit-events?area=security");
    const removed = page.body.events.find(
      (event: { action: string }) => event.action === "audit-copy.removed",
    );
    expect(removed.summary).toBe("Removed the audit log copy Bucket");
    expect((await owner.delete(`/audit-copies/${bucket.id}`)).status).toBe(404);
  });

  test("what is refused when adding", async () => {
    const destinationId = await destination();
    const refused = async (body: unknown) => {
      const reply = await owner.post("/audit-copies", body);
      return [reply.status, reply.body.error?.fields ?? reply.body.error?.message];
    };
    expect(await refused({ kind: "ftp", name: "x" })).toEqual([
      400,
      { kind: "Send kind as storage or webhook." },
    ]);
    expect(await refused({ kind: "webhook", name: " ", url: "https://a.example.com" })).toEqual([
      400,
      { name: "Enter a name for this copy." },
    ]);
    expect(await refused({ kind: "webhook", name: "x", url: "http://a.example.com/in" })).toEqual([
      400,
      { url: "The address starts with https://." },
    ]);
    expect(
      await refused({ kind: "webhook", name: "x", url: "https://user:pass@a.example.com/" }),
    ).toEqual([400, { url: "Put a token in the extra header, not in the address." }]);
    expect(
      await refused({
        kind: "webhook",
        name: "x",
        url: "https://a.example.com/",
        header: "Host: other.example.com",
      }),
    ).toEqual([400, { header: "Nearzero sets Host itself. Use another header." }]);
    expect(
      await refused({
        kind: "webhook",
        name: "x",
        url: "https://a.example.com/",
        header: "no colon here",
      }),
    ).toEqual([
      400,
      { header: "Write the header as Name: value, like Authorization: Bearer abc123." },
    ]);
    // A long dash that came along with a pasted token can't be sent in a header at all.
    expect(
      await refused({
        kind: "webhook",
        name: "x",
        url: "https://a.example.com/",
        header: "Authorization: Bearer abc\u2014def",
      }),
    ).toEqual([
      400,
      { header: "A header can't hold the character \u2014. Check what was pasted." },
    ]);
    // Nothing a database can't keep: these are refusals, not errors.
    expect(
      await refused({ kind: "webhook", name: "a\u0000b", url: "https://a.example.com/" }),
    ).toEqual([400, { name: "Use letters, numbers and punctuation in the name." }]);
    expect(
      await refused({ kind: "webhook", name: "x", url: "https://a.example.com/in\u0000" }),
    ).toEqual([
      400,
      { url: "Enter the address as a full URL, like https://logs.example.com/nearzero." },
    ]);
    expect(await refused({ kind: "storage", name: "x", destinationId, folder: "../etc" })).toEqual([
      400,
      { folder: "Use letters, numbers, dots, dashes and underscores, with / between folders." },
    ]);
    expect(
      await refused({ kind: "storage", name: "x", destinationId: crypto.randomUUID() }),
    ).toEqual([
      400,
      { destinationId: "That destination doesn't exist any more. Pick another one." },
    ]);
    expect((await list()).copies).toEqual([]);

    for (let n = 1; n <= AUDIT_COPY_LIMIT; n++) await webhookCopy(`Copy ${n}`);
    expect(
      await refused({ kind: "webhook", name: "One more", url: "https://a.example.com/" }),
    ).toEqual([409, AUDIT_COPY_MESSAGES.limit]);
    const twice = await owner.post("/audit-copies", {
      kind: "webhook",
      name: "copy 1",
      url: "https://a.example.com/",
    });
    expect(twice.status).toBe(409);
  });

  test("a destination that a copy goes to can't be deleted", async () => {
    const bucket = await storageCopy();
    const { destination: used } = await copyOf(bucket.id);
    const refused = await owner.delete(`/backup-destinations/${used.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(AUDIT_COPY_MESSAGES.destinationInUse);
    await owner.delete(`/audit-copies/${bucket.id}`);
    expect((await owner.delete(`/backup-destinations/${used.id}`)).status).toBe(200);
  });

  test("only who may change a copy can point its destination somewhere else", async () => {
    const bucket = await storageCopy();
    const { destination: used } = await copyOf(bucket.id);
    // Dee may manage that destination, and may not read the audit log.
    const dee = await addMember(h, owner, "dee@example.com", {
      capabilities: ["backups.use-destinations", "backups.manage-destinations"],
      scope: { backupDestinationIds: [used.id] },
    });
    expect((await dee.get("/audit-events")).status).toBe(403);
    // Its name says nothing about where events go.
    const renamed = await dee.patch(`/backup-destinations/${used.id}`, { name: "Offsite 2" });
    expect(renamed.status).toBe(200);
    for (const change of [
      { endpoint: "https://elsewhere.example.com" },
      { bucket: "dee-reads-it" },
      { region: "eu-west-1" },
      { provider: "aws" },
      { accessKeyId: "DEE-OWN-KEY" },
      { secretAccessKey: "dee-own-secret-0000" },
      { name: "Sneaky", bucket: "dee-reads-it" },
    ]) {
      const refused = await dee.patch(`/backup-destinations/${used.id}`, change);
      expect(refused.status).toBe(403);
      expect(refused.body.error.message).toBe(AUDIT_COPY_MESSAGES.destinationPoints);
    }
    // The events go where the administrator put them.
    expect((await runAuditCopies(h.services)).failed).toBe(0);
    const written = [...outside.objects.keys()];
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((key) => key.startsWith("s3.example.com/bucket-bucket/"))).toBe(true);

    // An administrator of the server may, and so may Dee once no copy is stored there.
    const moved = await owner.patch(`/backup-destinations/${used.id}`, { region: "eu-west-1" });
    expect(moved.status).toBe(200);
    expect((await owner.delete(`/audit-copies/${bucket.id}`)).status).toBe(204);
    const hers = await dee.patch(`/backup-destinations/${used.id}`, { bucket: "dee-backups" });
    expect(hers.status).toBe(200);
  });

  test("a private address is reached only where an administrator chose it", async () => {
    h.outside.dns.set("siem.corp.example.com", ["10.0.0.5"]);
    h.outside.dns.set("minio.corp.example.com", ["10.0.0.6"]);
    h.outside.servers.set("10.0.0.5", outside.handle);
    h.outside.servers.set("10.0.0.6", outside.handle);
    const added = await owner.post("/audit-copies", {
      kind: "webhook",
      name: "Inside",
      url: "https://siem.corp.example.com/in",
    });
    expect(added.status).toBe(201);
    expect((await runAuditCopies(h.services)).failed).toBe(0);
    expect(outside.posts.at(-1)?.host).toBe("siem.corp.example.com");

    // The same copy, had someone else been able to save it: refused at the send.
    await sql`update audit_copy set internal_allowed = false`.execute(h.test.db);
    await recordAudit(
      h.test.db,
      silentLogger,
      { kind: "system" },
      {
        action: "workspace.renamed",
        workspaceId,
      },
    );
    const asked = outside.posts.length;
    expect((await runAuditCopies(h.services)).failed).toBe(1);
    expect(outside.posts).toHaveLength(asked);
    expect((await copyOf(added.body.copy.id)).error.message).toBe(
      "siem.corp.example.com is a private or internal address. Only an administrator of this server can send audit events there.",
    );
    await owner.delete(`/audit-copies/${added.body.copy.id}`);

    // A destination pointed at a private address after the copy was saved isn't followed there
    // until the copy is saved again.
    const bucket = await storageCopy();
    const { destination: used } = await copyOf(bucket.id);
    const repointed = await owner.patch(`/backup-destinations/${used.id}`, {
      endpoint: "https://minio.corp.example.com",
    });
    expect(repointed.status).toBe(200);
    expect((await runAuditCopies(h.services)).failed).toBe(1);
    expect(outside.puts).toHaveLength(0);
    expect((await copyOf(bucket.id)).error.message).toStartWith(
      "minio.corp.example.com is a private or internal address.",
    );
    expect((await owner.patch(`/audit-copies/${bucket.id}`, {})).status).toBe(200);
    expect((await runAuditCopies(h.services)).failed).toBe(0);
    expect(outside.puts.at(-1)?.host).toBe("minio.corp.example.com");
  });

  test("another workspace's copy carries that workspace's events only", async () => {
    const theirs = await switchToOwnWorkspace(member, "lee@example.com");
    await h.browser({ peer: nextPeer() }).signIn("lee@example.com", "not the password");
    await h.browser({ peer: nextPeer() }).signIn("owner@example.com", "not the password");
    const id = crypto.randomUUID();
    await h.test.db
      .insertInto("audit_copy")
      .values({
        id,
        workspace_id: theirs,
        kind: "webhook",
        name: "Theirs",
        url: "https://theirs.example.com/in",
        secret_sealed: h.services.secrets.seal(
          "nzas_theirs",
          `workspace:${theirs}:audit-copy:${id}:secret`,
        ),
      })
      .execute();
    expect((await runAuditCopies(h.services)).failed).toBe(0);
    const lines = outside.posts
      .filter((post) => post.host === "theirs.example.com")
      .flatMap((post) => outside.posted(post));
    expect(lines.length).toBeGreaterThan(0);
    const text = JSON.stringify(lines);
    expect(text).not.toContain("owner@example.com");
    expect(text).not.toContain("Invited");
    expect(text).not.toContain("on the server");
    expect(lines.map((line) => line.summary)).toContain("Sign-in failed: wrong email or password");
    // What the page of that workspace shows is exactly what its copy got.
    const page = await member.get("/audit-events");
    expect(lines.map((line) => line.id).reverse()).toEqual(
      page.body.events.map((event: { id: string }) => event.id),
    );
    // And the first workspace's list doesn't show it.
    expect((await list()).copies).toEqual([]);
  });

  test("the job sends, books the next go, and is kept booked", async () => {
    const { copy } = await webhookCopy();
    const jobs = () =>
      h.test.db
        .selectFrom("job")
        .select(["id", "payload", "state"])
        .where("kind", "=", AUDIT_COPIES_JOB)
        .orderBy("id")
        .execute();
    // Adding a copy books a go of its own, at once.
    expect((await jobs()).map((job) => job.payload)).toEqual([{ chain: false }]);
    const job = createJobCatalog(h.services).find((item) => item.kind === AUDIT_COPIES_JOB);
    expect(job?.lane).toBe("work");
    const context = {
      job: { id: 1, kind: AUDIT_COPIES_JOB, payload: {}, attempt: 1, maxAttempts: 2 },
      db: h.test.db,
      log: silentLogger,
      signal: new AbortController().signal,
    };
    await job?.run(job.payload.parse({ chain: false }), context);
    expect((await copyOf(copy.id)).eventsSent).toBeGreaterThan(0);
    // A go of its own books nothing after itself; the chain's go books the next one.
    expect(await jobs()).toHaveLength(1);
    await job?.run(job.payload.parse({}), context);
    expect((await jobs()).map((item) => item.payload)).toEqual([{ chain: false }, { chain: true }]);

    // The keeper books the chain when it has ended, and never twice.
    await sql`delete from job where kind = ${AUDIT_COPIES_JOB}`.execute(h.test.db);
    await owner.patch(`/audit-copies/${copy.id}`, { name: "Renamed" });
    await keepSchedules(h.test.db, silentLogger, controlSchedules());
    await keepSchedules(h.test.db, silentLogger, controlSchedules());
    expect((await jobs()).map((item) => item.payload)).toEqual([{ chain: false }, { chain: true }]);
  });
});
