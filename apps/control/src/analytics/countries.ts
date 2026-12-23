import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ACCESS_LOG_PIECE_BYTES,
  ACCESS_LOG_READ_LIMIT_BYTES,
  type AccessLogPiece,
  type CountryTable,
  decodeCountryTable,
  lookupCountry,
  parseAccessLine,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../log.ts";
import type { RunnerHub } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";
import { ownStatusCheck } from "../status-page/mark.ts";
import { logSources, saveSourceState, sourceStates } from "./sources.ts";

/**
 * Countries for request traffic (spec 32.20). The country table ships inside Nearzero
 * (scripts/country-table/build.ts makes it at release time; the image keeps it at
 * /app/country-table/countries.bin), so a lookup never sends an address anywhere. A checkout
 * without the table looks nothing up: every public address is "Unknown".
 *
 * A request's country is worked out when it is recorded and saved with it (request_country,
 * migration 0981), so a newer table never changes an older request. "Recorded" is the moment
 * Nearzero first reads the request's log line: a recorder reads every server's request log
 * (spec 37.1) every minute, and the Analytics page records any line it reads that the recorder
 * hasn't seen yet.
 * Requests made before this change have no country (they show "—").
 */

export const COUNTRY_TABLE_FILE = "countries.bin";
export const COUNTRIES_JOB = "analytics.countries";
export const COUNTRIES_EVERY_MS = 60_000;
/** Saved countries kept: more lines than the 32 MB the page ever reads can hold. */
export const COUNTRIES_KEEP = 200_000;

const NEWLINE = 0x0a;
const CHUNK = 2_000;

// ---- The table

/**
 * Where the table is: NEARZERO_COUNTRY_TABLE, else next to the app in the image, else what
 * `bun scripts/country-table/build.ts` writes in a checkout. Null when there is none.
 */
export function countryTablePath(env: Record<string, string | undefined> = process.env) {
  const explicit = env.NEARZERO_COUNTRY_TABLE?.trim();
  if (explicit) return explicit;
  const appDir = env.NEARZERO_APP_DIR?.trim();
  if (appDir) {
    const inImage = join(appDir, "country-table", COUNTRY_TABLE_FILE);
    if (existsSync(inImage)) return inImage;
  }
  const checkout = resolve(
    import.meta.dir,
    "..",
    "..",
    "..",
    "..",
    "scripts",
    "country-table",
    "out",
    COUNTRY_TABLE_FILE,
  );
  return existsSync(checkout) ? checkout : null;
}

interface Loaded {
  table: CountryTable | null;
  problem: string | null;
}

let loaded: Loaded | null = null;

/** Reads the table once; a missing or unreadable table means "Unknown" for every public address. */
export function loadCountryTable(path: string | null): Loaded {
  if (!path) return { table: null, problem: "There is no country table in this copy of Nearzero." };
  try {
    return { table: decodeCountryTable(new Uint8Array(readFileSync(path))), problem: null };
  } catch (error) {
    return {
      table: null,
      problem: `The country table at ${path} can't be read: ${(error as Error).message}`,
    };
  }
}

export function countryTable(log?: Logger): CountryTable | null {
  if (!loaded) {
    loaded = loadCountryTable(countryTablePath());
    if (loaded.problem) log?.warn(`${loaded.problem} Countries show as Unknown.`);
  }
  return loaded.table;
}

/** Tests: use this table (or none) instead of the one on disk; undefined goes back to the disk. */
export function useCountryTable(table: CountryTable | null | undefined): void {
  loaded = table === undefined ? null : { table, problem: table ? null : "none" };
}

export interface CountryTableInfo {
  available: boolean;
  builtAt: string | null;
  /** Each registry file the table was built from, with the last day it covers. */
  sources: { registry: string; name: string; date: string }[];
}

export function countryTableInfo(log?: Logger): CountryTableInfo {
  const table = countryTable(log);
  if (!table) return { available: false, builtAt: null, sources: [] };
  return {
    available: true,
    builtAt: table.meta.builtAt,
    sources: table.meta.sources.map((source) => ({
      registry: source.registry,
      name: source.name,
      date: source.date,
    })),
  };
}

// ---- Saving countries

/** A request's identity: 16 bytes of SHA-256 of its log line, as hex. */
export function lineKey(line: string): string {
  return createHash("sha256").update(line.trim()).digest().subarray(0, 16).toString("hex");
}

export interface CountryItem {
  key: string;
  /** When the request was made, in ms. */
  at: number;
  client: string;
}

/**
 * The saved country of each request, saving one for each that has none: worked out from the
 * table now. A request saved earlier keeps the country it got then. Requests made before
 * `since` (before this change) get none: null.
 */
export async function saveCountries(
  db: Db,
  items: readonly CountryItem[],
  options: { since: Date; table: CountryTable | null },
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const since = options.since.getTime();
  for (let index = 0; index < items.length; index += CHUNK) {
    const chunk = items.slice(index, index + CHUNK);
    const keys = [...new Set(chunk.map((item) => item.key))];
    const read = async (wanted: string[]) => {
      if (wanted.length === 0) return;
      const rows = await db
        .selectFrom("request_country")
        .select(["line_key", "country"])
        .where(
          "line_key",
          "in",
          wanted.map((key) => Buffer.from(key, "hex")),
        )
        .execute();
      for (const row of rows) result.set(Buffer.from(row.line_key).toString("hex"), row.country);
    };
    await read(keys);
    const fresh = new Map<string, { line_key: Buffer; at: Date; country: string }>();
    for (const item of chunk) {
      if (result.has(item.key) || fresh.has(item.key)) continue;
      if (item.at < since) {
        result.set(item.key, null);
        continue;
      }
      fresh.set(item.key, {
        line_key: Buffer.from(item.key, "hex"),
        at: new Date(item.at),
        country: lookupCountry(options.table, item.client),
      });
    }
    if (fresh.size === 0) continue;
    const inserted = await db
      .insertInto("request_country")
      .values([...fresh.values()])
      .onConflict((conflict) => conflict.column("line_key").doNothing())
      .returning(["line_key", "country"])
      .execute();
    for (const row of inserted) result.set(Buffer.from(row.line_key).toString("hex"), row.country);
    // Saved by someone else in the meantime: theirs stands.
    await read([...fresh.keys()].filter((key) => !result.has(key)));
  }
  return result;
}

/** Keeps the newest COUNTRIES_KEEP saved countries. */
export async function pruneCountries(db: Db, keep = COUNTRIES_KEEP): Promise<void> {
  await sql`
    delete from request_country
    where at < (select at from request_country order by at desc offset ${Math.max(0, keep - 1)} limit 1)
  `.execute(db);
}

async function sinceOf(db: Db): Promise<Date> {
  const row = await db.selectFrom("analytics_setting").select("countries_since").executeTakeFirst();
  return row ? new Date(row.countries_since) : new Date(0);
}

/** For the page's reader: saves and returns the countries of the lines it read. */
export function countryResolver(services: Pick<ControlServices, "db" | "log">) {
  return async (items: readonly CountryItem[]) =>
    saveCountries(services.db, items, {
      since: await sinceOf(services.db),
      table: countryTable(services.log),
    });
}

// ---- The recorder

let queue: Promise<unknown> = Promise.resolve();

/** One recorder run at a time in this process (the job, cleanups and "Delete all"). */
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
}

/** Each whole line of a piece, as text. */
export function linesOf(piece: AccessLogPiece): string[] {
  const bytes = Buffer.from(piece.data, "base64");
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index <= bytes.length; index++) {
    if (index < bytes.length && bytes[index] !== NEWLINE) continue;
    if (index > start) lines.push(bytes.toString("utf8", start, index));
    start = index + 1;
  }
  return lines;
}

export interface RecordResult {
  lines: number;
  saved: number;
}

type RecordServices = Pick<ControlServices, "db" | "log" | "secrets"> & {
  runners: Pick<RunnerHub, "command" | "isOnline">;
};

/**
 * Reads each connected server's request log (the host's included) from where the recorder
 * stopped and saves the country of every new request. Its first run on a log (and a run after
 * the file was replaced) starts at most 32 MB from the end, like the page; lines saved before
 * are left as they are. `only` limits it to some logs (a cleanup's). A log that can't be read
 * doesn't stop the others; the first such failure is thrown once all were tried.
 */
export function recordCountries(
  services: RecordServices,
  only?: readonly string[],
): Promise<RecordResult> {
  return exclusive(async () => {
    const result: RecordResult = { lines: 0, saved: 0 };
    const { db } = services;
    const row = await db
      .selectFrom("analytics_setting")
      .select(["countries_since"])
      .executeTakeFirst();
    if (!row) return result;
    const options = { since: new Date(row.countries_since), table: countryTable(services.log) };
    const targets = (await logSources(db))
      .map((source) => source.target)
      .filter((target) => (!only || only.includes(target)) && services.runners.isOnline(target));
    const states = await sourceStates(db, targets);
    let failure: unknown = null;
    for (const target of targets) {
      try {
        await recordOne(services, target, states.get(target), options, result);
      } catch (error) {
        failure ??= error;
      }
    }
    if (result.lines > 0) await pruneCountries(db);
    if (failure) throw failure;
    return result;
  });
}

/** One log, from where the recorder stopped in it. */
async function recordOne(
  services: RecordServices,
  target: string,
  state: { country_file_id: string | null; country_offset: number | null } | undefined,
  options: { since: Date; table: CountryTable | null },
  result: RecordResult,
): Promise<void> {
  const { db } = services;
  const ownCheck = ownStatusCheck(services);
  let fileId = state?.country_file_id ?? null;
  let offset = fileId ? (state?.country_offset ?? null) : null;
  let budget = ACCESS_LOG_READ_LIMIT_BYTES + ACCESS_LOG_PIECE_BYTES;
  let restarted = false;
  for (;;) {
    const piece = (await services.runners.command(
      target,
      "access-log.read",
      {
        fromOffset: offset,
        maxBytes: ACCESS_LOG_PIECE_BYTES,
        tailBytes: ACCESS_LOG_READ_LIMIT_BYTES,
      },
      { timeoutMs: 60_000 },
    )) as AccessLogPiece;
    if (!piece.exists) {
      fileId = null;
      offset = null;
      break;
    }
    if (offset !== null && piece.fileId !== fileId && !restarted) {
      // Another file now: read its end.
      restarted = true;
      offset = null;
      continue;
    }
    const items: CountryItem[] = [];
    for (const line of linesOf(piece)) {
      const entry = parseAccessLine(line, "");
      if (!entry || ownCheck(entry)) continue;
      items.push({ key: lineKey(line), at: entry.at, client: entry.client });
    }
    result.lines += items.length;
    if (items.length > 0) {
      const saved = await saveCountries(db, items, options);
      result.saved += [...saved.values()].filter((value) => value !== null).length;
    }
    fileId = piece.fileId;
    offset = piece.end;
    budget -= piece.end - piece.start;
    if (piece.end >= piece.size || piece.end === piece.start || budget <= 0) break;
  }
  await saveSourceState(db, target, { country_file_id: fileId, country_offset: offset });
}

/**
 * After a cleanup cut `removedBytes` from the front of one server's log, the recorder's place
 * in it moves too.
 */
export function movedByCleanup(db: Db, target: string, removedBytes: number): Promise<void> {
  return exclusive(async () => {
    if (removedBytes <= 0) return;
    await db
      .updateTable("request_log_source")
      .set({
        country_offset: sql<number | null>`case when country_offset >= ${removedBytes}
          then country_offset - ${removedBytes} else null end`,
      })
      .where("target", "=", target)
      .execute();
  });
}

/**
 * "Delete all request logs": the saved countries go with the requests, and the recorder starts
 * again in each log that was emptied (`targets`). A log that wasn't emptied (its server was
 * offline) keeps its place; its requests get their countries again when next read.
 */
export function forgetCountries(db: Db, targets: readonly string[]): Promise<void> {
  return exclusive(async () => {
    await db.deleteFrom("request_country").execute();
    if (targets.length === 0) return;
    await db
      .updateTable("request_log_source")
      .set({ country_file_id: null, country_offset: null })
      .where("target", "in", [...targets])
      .execute();
  });
}

// ---- The schedule: a chain of one-minute runs

export async function scheduleCountries(db: Db, delayMs = 0): Promise<void> {
  const due = new Date(Date.now() + delayMs);
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: COUNTRIES_JOB,
    payload: {},
    maxAttempts: 2,
    delayMs,
    idempotencyKey: `${COUNTRIES_JOB}:${due.toISOString().slice(0, 16)}`,
  });
}

export function countriesJob(services: ControlServices) {
  return defineJob({
    kind: COUNTRIES_JOB,
    payload: z.object({}),
    maxAttempts: 2,
    lane: "schedule",
    async run(_payload, { db, log }) {
      try {
        await recordCountries(services);
      } catch (error) {
        log.warn("couldn't record the countries of new requests; trying again in a minute", {
          error,
        });
      } finally {
        await scheduleCountries(db, COUNTRIES_EVERY_MS);
      }
    },
  });
}
