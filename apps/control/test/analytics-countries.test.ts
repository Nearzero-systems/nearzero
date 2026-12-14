import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  buildCountryTable,
  COUNTRY_MESSAGES,
  type CountryTable,
  parseRegistryFile,
  REGISTRY_SOURCES,
} from "@nearzero/shared";
import { sql } from "kysely";
import { runCleanup } from "../src/analytics/area.ts";
import {
  COUNTRIES_JOB,
  countriesJob,
  countryTablePath,
  lineKey,
  loadCountryTable,
  pruneCountries,
  recordCountries,
  useCountryTable,
} from "../src/analytics/countries.ts";
import { readerFor } from "../src/analytics/reader.ts";
import { controlSchedules, keepSchedules } from "../src/jobs/schedules.ts";
import { silentLogger } from "../src/log.ts";
import { HOST_TARGET } from "../src/runners/hub.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";

/**
 * Countries for request traffic (spec 32.20) against the database and a fake host runner whose
 * request log is a string: the country is worked out when a request is recorded and saved with
 * it, so a newer table never changes it; requests from before the change have none ("—");
 * Private and Unknown; the page records what the recorder hasn't reached; cleanups and "Delete
 * all" keep the recorder in step; a checkout without a table says Unknown; and GET /analytics
 * with its country filter shows a person only the requests they may see (32.13).
 */

setDefaultTimeout(120_000);

const FIXTURES = resolve(import.meta.dir, "../../../packages/shared/test/fixtures/country-table");

let h: Harness;
let runner: FakeRunner;
let owner: Browser;
let log = "";
let fileId = "1:1";
let table: CountryTable;

async function fixtureTable(edit: (text: string, id: string) => string = (text) => text) {
  const files = await Promise.all(
    REGISTRY_SOURCES.map(async (source) => ({
      source,
      parsed: parseRegistryFile(
        edit(
          await readFile(join(FIXTURES, `delegated-${source.id}-extended-latest`), "utf8"),
          source.id,
        ),
      ),
    })),
  );
  return buildCountryTable(files, "2026-12-04T00:00:00.000Z");
}

// Ten minutes ago, so every request falls inside the page's 24 hours.
const START = Date.now() - 10 * 60_000;

function line(client: string, offsetSeconds: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ClientHost: client,
    DownstreamStatus: 200,
    Duration: 3_000_000,
    RequestHost: "shop.example.com",
    RequestMethod: "GET",
    RequestPath: `/p/${offsetSeconds}`,
    StartUTC: new Date(START + offsetSeconds * 1000).toISOString(),
    ...extra,
  });
}

function append(...lines: string[]): void {
  log += `${lines.join("\n")}\n`;
}

async function saved(): Promise<Map<string, string>> {
  const rows = await h.test.db
    .selectFrom("request_country")
    .select(["line_key", "country"])
    .execute();
  return new Map(rows.map((row) => [Buffer.from(row.line_key).toString("hex"), row.country]));
}

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND });
  table = await fixtureTable();
  useCountryTable(table);
  runner = await FakeRunner.connect(h.test.db, h.services.runners, null);
  runner.extraHandlers.set("access-log.configure", async (params) => ({
    enabled: params.enabled === true,
    changed: false,
  }));
  runner.extraHandlers.set("access-log.read", async (params) => {
    const bytes = new TextEncoder().encode(log);
    const asked = params.fromOffset === null ? null : Number(params.fromOffset);
    const from = asked === null || asked > bytes.length ? 0 : asked;
    const slice = bytes.subarray(from, Math.min(bytes.length, from + Number(params.maxBytes)));
    const last = slice.lastIndexOf(10);
    const piece = last < 0 ? slice.subarray(0, 0) : slice.subarray(0, last + 1);
    return {
      exists: true,
      size: bytes.length,
      fileId,
      start: from,
      end: from + piece.length,
      data: Buffer.from(piece).toString("base64"),
    };
  });
  runner.extraHandlers.set("access-log.trim", async (params) => {
    const lines = log.split("\n").filter(Boolean);
    const keep = Number(params.keepLines);
    const cut = lines.slice(0, Math.max(0, lines.length - keep));
    const removedBytes = new TextEncoder().encode(cut.map((item) => `${item}\n`).join("")).length;
    log = lines
      .slice(cut.length)
      .map((item) => `${item}\n`)
      .join("");
    return { kept: lines.length - cut.length, removedBytes };
  });
  runner.extraHandlers.set("access-log.clear", async () => {
    log = "";
    return { cleared: true };
  });
}, 300_000);

afterAll(async () => {
  useCountryTable(undefined);
  h.services.runners.stop();
  await h.drop();
}, 300_000);

beforeEach(async () => {
  await h.reset();
  await sql`truncate request_country, request_log_source, job`.execute(h.test.db);
  // This change happened a minute before the test's requests. (Truncating person empties the
  // settings row too, which refers to who changed it.)
  const settings = { countries_since: new Date(START - 60_000) };
  await h.test.db
    .insertInto("analytics_setting")
    .values({ id: true, enabled: true, ...settings })
    .onConflict((conflict) => conflict.column("id").doUpdateSet(settings))
    .execute();
  log = "";
  fileId = "1:1";
  useCountryTable(table);
  readerFor(HOST_TARGET).reset();
  if (!h.services.runners.isOnline(HOST_TARGET)) await runner.reconnect();
  owner = await setUpNamedOwner(h);
});

async function page(query = "") {
  const reply = await owner.get(`/analytics?range=24h${query}`);
  expect(reply.status).toBe(200);
  return reply.body;
}

describe("saved when the request is recorded (spec 32.20)", () => {
  test("the recorder saves each new request's country; Private and Unknown; older requests get none", async () => {
    const lines = [
      line("8.8.8.8", 0),
      line("10.0.0.7", 1),
      line("[2001:4860::1]:443", 2),
      line("9.9.9.9", 3),
      line("::1", 4),
      line("1.1.1.1", -3600), // an hour before this change
    ];
    append(...lines);
    const result = await recordCountries(h.services);
    expect(result).toEqual({ lines: 6, saved: 5 });
    const rows = await saved();
    expect(rows.size).toBe(5);
    expect(rows.get(lineKey(lines[0] as string))).toBe("US");
    expect(rows.get(lineKey(lines[1] as string))).toBe("private");
    expect(rows.get(lineKey(lines[2] as string))).toBe("US");
    expect(rows.get(lineKey(lines[3] as string))).toBe("unknown");
    expect(rows.get(lineKey(lines[4] as string))).toBe("private");
    expect(rows.has(lineKey(lines[5] as string))).toBe(false);
    // Only the country is kept, never the address.
    const columns = await sql<{ column_name: string }>`
      select column_name from information_schema.columns where table_name = 'request_country'
    `.execute(h.test.db);
    expect(columns.rows.map((row) => row.column_name).sort()).toEqual([
      "at",
      "country",
      "line_key",
      "saved_at",
    ]);
    // The page shows them; the older request shows "—" (null).
    const body = await page();
    const byClient = Object.fromEntries(
      body.table.entries.map((entry: { client: string; country: string | null }) => [
        entry.client,
        entry.country,
      ]),
    );
    expect(byClient).toEqual({
      "8.8.8.8": "US",
      "10.0.0.7": "private",
      "[2001:4860::1]:443": "US",
      "9.9.9.9": "unknown",
      "::1": "private",
      "1.1.1.1": null,
    });
  });

  test("a newer table never changes a saved country; new requests use the new one", async () => {
    const first = line("8.8.8.8", 0);
    append(first);
    await recordCountries(h.services);
    // A release later, the registries say 8.8.8.0/24 is Canada's.
    useCountryTable(
      await fixtureTable((text, id) =>
        id === "arin" ? text.replace("arin|US|ipv4|8.8.8.0", "arin|CA|ipv4|8.8.8.0") : text,
      ),
    );
    const second = line("8.8.8.8", 10);
    append(second);
    await recordCountries(h.services);
    const rows = await saved();
    expect(rows.get(lineKey(first))).toBe("US");
    expect(rows.get(lineKey(second))).toBe("CA");
    const body = await page();
    expect(body.table.entries.map((entry: { country: string }) => entry.country)).toEqual([
      "CA",
      "US",
    ]);
  });

  test("the page records lines the recorder hasn't reached yet, with the same table", async () => {
    const lines = [line("193.0.0.1", 0), line("200.160.0.9", 1)];
    append(...lines);
    const body = await page();
    expect(body.table.entries.map((entry: { country: string }) => entry.country)).toEqual([
      "BR",
      "NL",
    ]);
    const rows = await saved();
    expect(rows.get(lineKey(lines[0] as string))).toBe("NL");
    // The recorder finds them saved and leaves them.
    expect((await recordCountries(h.services)).lines).toBe(2);
    expect((await saved()).size).toBe(2);
  });

  test("the recorder carries on from where it stopped, and reads a replaced file's end", async () => {
    append(line("8.8.8.8", 0), line("1.1.1.1", 1));
    expect((await recordCountries(h.services)).lines).toBe(2);
    const state = await h.test.db
      .selectFrom("request_log_source")
      .select(["country_file_id", "country_offset"])
      .where("target", "=", "host")
      .executeTakeFirstOrThrow();
    expect(state).toEqual({ country_file_id: "1:1", country_offset: log.length });
    expect((await recordCountries(h.services)).lines).toBe(0);
    append(line("133.0.0.1", 2));
    expect(await recordCountries(h.services)).toEqual({ lines: 1, saved: 1 });
    // The router started a new file.
    fileId = "1:2";
    log = "";
    append(line("41.32.0.1", 3));
    expect(await recordCountries(h.services)).toEqual({ lines: 1, saved: 1 });
    expect([...(await saved()).values()].sort()).toEqual(["AU", "EG", "JP", "US"]);
  });

  test("a cleanup moves the recorder's place with the cut; Delete all forgets the countries", async () => {
    append(line("8.8.8.8", 0), line("1.1.1.1", 1), line("133.0.0.1", 2));
    await recordCountries(h.services);
    const due = new Date(Date.now() + 60_000);
    await h.test.db.updateTable("analytics_setting").set({ next_cleanup_at: due }).execute();
    const keepTwo = runner.extraHandlers.get("access-log.trim");
    runner.extraHandlers.set("access-log.trim", async (params) =>
      keepTwo?.({ ...params, keepLines: 1 }, () => {}),
    );
    append(line("200.160.0.1", 3));
    await runCleanup(h.services, silentLogger, due.toISOString());
    runner.extraHandlers.set("access-log.trim", keepTwo as never);
    // The recorder read the new line before the cut, and now sits at the end of what's left.
    const state = await h.test.db
      .selectFrom("request_log_source")
      .select("country_offset")
      .where("target", "=", "host")
      .executeTakeFirstOrThrow();
    expect(state.country_offset).toBe(log.length);
    expect((await recordCountries(h.services)).lines).toBe(0);
    append(line("193.0.0.1", 4));
    expect(await recordCountries(h.services)).toEqual({ lines: 1, saved: 1 });
    expect((await saved()).size).toBe(5);

    const deleted = await owner.post("/analytics/delete-all");
    expect(deleted.status).toBe(200);
    expect((await saved()).size).toBe(0);
    append(line("8.8.8.8", 5));
    expect(await recordCountries(h.services)).toEqual({ lines: 1, saved: 1 });
  });

  test("only the newest saved countries are kept", async () => {
    append(line("8.8.8.8", 0), line("1.1.1.1", 1), line("133.0.0.1", 2));
    await recordCountries(h.services);
    await pruneCountries(h.test.db, 2);
    expect([...(await saved()).values()].sort()).toEqual(["AU", "JP"]);
  });

  test("the recorder runs every minute on the schedule lane, booked by the schedule keeper", async () => {
    await keepSchedules(h.test.db, silentLogger, controlSchedules());
    const booked = await h.test.db
      .selectFrom("job")
      .select("kind")
      .where("kind", "=", COUNTRIES_JOB)
      .execute();
    expect(booked).toHaveLength(1);
    append(line("8.8.8.8", 0));
    const definition = countriesJob(h.services);
    expect(definition.lane).toBe("schedule");
    await sql`truncate job`.execute(h.test.db);
    await definition.run({}, {
      db: h.test.db,
      log: silentLogger,
      job: { id: 1, kind: COUNTRIES_JOB, payload: {}, attempt: 1, maxAttempts: 2 },
      signal: new AbortController().signal,
    } as never);
    expect((await saved()).size).toBe(1);
    const next = await h.test.db
      .selectFrom("job")
      .select("run_at")
      .where("kind", "=", COUNTRIES_JOB)
      .executeTakeFirstOrThrow();
    expect(new Date(next.run_at).getTime()).toBeGreaterThan(Date.now() + 50_000);
  });
});

describe("without a country table (a checkout that hasn't built one)", () => {
  test("public addresses are Unknown, private ones Private, and nothing crashes", async () => {
    expect(countryTablePath({ NEARZERO_APP_DIR: "/nowhere" })).toSatisfy(
      (path) => path === null || path.endsWith("scripts/country-table/out/countries.bin"),
    );
    expect(loadCountryTable(null)).toMatchObject({ table: null });
    expect(loadCountryTable("/nowhere/countries.bin").problem).toContain("can't be read");
    useCountryTable(null);
    append(line("8.8.8.8", 0), line("192.168.1.4", 1));
    const body = await page();
    expect(body.countryTable).toEqual({ available: false, builtAt: null, sources: [] });
    expect(body.table.entries.map((entry: { country: string }) => entry.country)).toEqual([
      "private",
      "unknown",
    ]);
  });
});

describe("GET /analytics with countries (docs/api/analytics.md)", () => {
  beforeEach(() => {
    append(
      line("8.8.8.8", 0),
      line("8.8.4.4", 1, { DownstreamStatus: 502 }),
      line("1.1.1.1", 2, { DownstreamStatus: 404 }),
      line("10.0.0.1", 3),
      line("9.9.9.9", 4),
      line("2.0.0.1", -3600),
    );
  });

  test("the Top countries card, what the filter offers, and the table's dates", async () => {
    const body = await page();
    expect(body.countries).toEqual([
      { country: "US", requests: 2, errors: 1 },
      { country: "AU", requests: 1, errors: 1 },
      { country: "private", requests: 1, errors: 0 },
      { country: "unknown", requests: 1, errors: 0 },
    ]);
    expect(body.countryChoices).toEqual(body.countries);
    expect(body.countryTable.available).toBe(true);
    expect(body.countryTable.sources).toContainEqual({
      registry: "ripencc",
      name: "RIPE NCC",
      date: "2026-12-03",
    });
    expect(body.stats.requests).toBe(6);
  });

  test("filtering by a country, Private or Unknown; a lowercase code works", async () => {
    const us = await page("&country=US");
    expect(us.stats).toMatchObject({ requests: 2, errors: 1 });
    expect(us.table.entries.every((entry: { country: string }) => entry.country === "US")).toBe(
      true,
    );
    expect(us.countryChoices).toHaveLength(4);
    expect((await page("&country=us")).stats.requests).toBe(2);
    expect((await page("&country=private")).table.entries[0].client).toBe("10.0.0.1");
    expect((await page("&country=unknown")).stats.requests).toBe(1);
    expect((await page("&country=FR")).stats.requests).toBe(0);
  });

  test("a country the filter doesn't know is refused with a field error", async () => {
    for (const value of ["USA", "x1", "nowhere"]) {
      const reply = await owner.get(`/analytics?country=${value}`);
      expect(reply.status).toBe(400);
      expect(reply.body.error.fields.country).toBe("Pick a country from the list.");
    }
  });

  test("permissions: a member without See Analytics is refused; another workspace's admin sees only their own services' requests (32.13)", async () => {
    // A member of the first workspace: not an instance administrator (its admins are).
    const member = await addMemberThroughInvitation(h, owner, "member@example.com");
    const refused = await member.get("/analytics?country=US");
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).not.toContain("8.8.8.8");
    // Ann runs another workspace and isn't an instance administrator: none of these requests
    // went to her services, so she sees none of them, and not the log's settings.
    const team = await owner.post("/workspaces", { name: "Team Two" });
    const teamId = team.body.workspace.id as string;
    await owner.post(`/workspaces/${teamId}/switch`);
    const ann = await addMemberThroughInvitation(h, owner, "ann@example.com", { role: "admin" });
    await ann.post(`/workspaces/${teamId}/switch`);
    const other = await ann.get("/analytics?country=US");
    expect(other.status).toBe(200);
    expect(other.body.stats.requests).toBe(0);
    expect(other.body.can.manage).toBe(false);
    expect(JSON.stringify(other.body)).not.toContain("8.8.8.8");
    expect(JSON.stringify(other.body)).not.toContain("shop.example.com");
    expect((await ann.get("/analytics/settings")).status).toBe(403);
    // The instance administrator sees it from either workspace.
    const allowed = await owner.get("/analytics?country=US");
    expect(allowed.status).toBe(200);
    expect(allowed.body.stats.requests).toBe(2);
  });

  test("the card's note is the spec's sentence", () => {
    expect(COUNTRY_MESSAGES.note).toBe(
      "Countries come from where each address block is registered, so VPNs, cloud networks and some mobile networks may show another country.",
    );
  });
});
