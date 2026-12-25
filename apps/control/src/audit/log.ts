import { AppError } from "@nearzero/shared";
import { type SqlBool, sql } from "kysely";
import type { Db } from "../db/database.ts";
import type { AuditActorKind } from "../db/schema.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import { displayName } from "../identity/names.ts";
import { redact } from "./audit.ts";
import {
  AUDIT_AREAS,
  type AuditArea,
  type AuditDetails,
  actionsTitled,
  areaActions,
  areaOf,
  auditSummary,
  auditTitle,
} from "./events.ts";

/**
 * The audit log (spec 49.7) for the owners and admins of a workspace: the workspace's own events,
 * and its people's sign-ins and account changes, which belong to no workspace. An instance
 * administrator in the first workspace also sees the install's own events.
 */

export const AUDIT_PAGE_SIZE = 50;
export const AUDIT_EXPORT_MAX = 100_000;
/** The actors that aren't people, as `who` names them in the page's address. */
export const AUDIT_OTHER_ACTORS = ["agent", "server", "system"] as const;

export interface AuditFilters {
  /** A person's id, or one of AUDIT_OTHER_ACTORS. */
  who: string | null;
  area: AuditArea | null;
  since: Date | null;
  until: Date | null;
  search: string | null;
}

export interface AuditEntry {
  id: string;
  at: string;
  action: string;
  title: string;
  summary: string;
  area: AuditArea;
  areaLabel: string;
  actor: {
    kind: AuditActorKind;
    personId: string | null;
    /** "Maya Rivera", "The Agent, for Maya Rivera", "A command on the server". */
    name: string;
    email: string | null;
  };
  target: { kind: string; id: string; name: string | null } | null;
  address: string | null;
  details: { label: string; value: string }[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How far ahead of UTC a time zone is at a moment, in milliseconds. */
function zoneOffset(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? 0);
  const local = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return local - Math.floor(at / 1000) * 1000;
}

/**
 * A day from the page's date fields, as the moment it starts in the reader's time zone (or the
 * moment the next one starts, for the last day).
 */
function dayStart(value: string, timeZone: string, next: boolean): Date | null {
  if (!DAY.test(value)) return null;
  const utc = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(utc.getTime()) || utc.toISOString().slice(0, 10) !== value) return null;
  const midnight = utc.getTime() + (next ? 24 * 60 * 60_000 : 0);
  const guess = midnight - zoneOffset(midnight, timeZone);
  return new Date(midnight - zoneOffset(guess, timeZone));
}

function knownZone(value: string | undefined): string {
  try {
    if (value) new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value || "UTC";
  } catch {
    return "UTC";
  }
}

export function readFilters(query: Record<string, string | undefined>): AuditFilters {
  const who = query.who?.trim() || null;
  if (who && !UUID.test(who) && !(AUDIT_OTHER_ACTORS as readonly string[]).includes(who)) {
    throw new AppError("invalid_request", "Choose someone from the list.");
  }
  const area = query.area?.trim() || null;
  if (area && !(area in AUDIT_AREAS)) {
    throw new AppError("invalid_request", "Choose an area from the list.");
  }
  const zone = knownZone(query.tz);
  const date = (value: string | undefined, next: boolean): Date | null => {
    if (!value?.trim()) return null;
    const at = dayStart(value.trim(), zone, next);
    if (!at) throw new AppError("invalid_request", "Write dates like 2026-11-01.");
    return at;
  };
  const since = date(query.from, false);
  const until = date(query.to, true);
  if (since && until && since >= until) {
    throw new AppError("invalid_request", "The first day must be before the last one.");
  }
  return {
    who,
    area: area as AuditArea | null,
    since,
    until,
    search: query.q?.trim().slice(0, 200) || null,
  };
}

const like = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;

/** What this person may see: the scope every query below starts from. */
/** Whose events a reader gets: a workspace's, with the install's own beside them or not. */
export interface AuditScope {
  workspaceId: string;
  /** The install's own events too: instance administrators in the first workspace. */
  install: boolean;
}

export function auditScopeOf(actor: WorkspaceActor): AuditScope {
  return {
    workspaceId: actor.workspace.id,
    install: actor.isInstanceAdmin && actor.workspace.first,
  };
}

function scope(db: Db, actor: WorkspaceActor) {
  return scoped(db, auditScopeOf(actor));
}

function scoped(db: Db, { workspaceId, install }: AuditScope) {
  // The install's own events belong to nobody's workspace: shown where the install is run from.
  if (install) {
    return db
      .selectFrom("audit_event as e")
      .where((eb) =>
        eb.or([eb("e.workspace_id", "=", workspaceId), eb("e.workspace_id", "is", null)]),
      );
  }
  const members = sql`(select person_id from membership where workspace_id = ${workspaceId})`;
  return db.selectFrom("audit_event as e").where(
    sql<SqlBool>`(
      e.workspace_id = ${workspaceId}
      or (
        e.workspace_id is null
        and split_part(e.action, '.', 1) in ('auth', 'person', 'command')
        and (
          e.actor_person_id in ${members}
          or (e.target_kind = 'person' and e.target_id in (select person_id::text from membership where workspace_id = ${workspaceId}))
          or (e.actor_person_id is null and e.actor_kind = 'person' and e.actor_label in (
            select p.email from person p join membership m on m.person_id = p.id where m.workspace_id = ${workspaceId}
          ))
        )
      )
    )`,
  );
}

function filtered(db: Db, actor: WorkspaceActor, filters: AuditFilters) {
  const workspaceId = actor.workspace.id;
  let query = scope(db, actor);
  if (filters.who === "agent") query = query.where("e.actor_kind", "=", "agent");
  else if (filters.who === "server") query = query.where("e.actor_kind", "=", "command");
  else if (filters.who === "system") query = query.where("e.actor_kind", "=", "system");
  else if (filters.who) query = query.where("e.actor_person_id", "=", filters.who);
  if (filters.area) {
    const { namespaces, actions, except } = areaActions(filters.area);
    query = query.where(
      sql<SqlBool>`(
        (split_part(e.action, '.', 1) = any(${namespaces}::text[]) and not (e.action = any(${except}::text[])))
        or e.action = any(${actions}::text[])
      )`,
    );
  }
  if (filters.since) query = query.where("e.occurred_at", ">=", filters.since);
  if (filters.until) query = query.where("e.occurred_at", "<", filters.until);
  if (filters.search) {
    const words = like(filters.search);
    const titled = actionsTitled(filters.search);
    query = query.where(
      sql<SqlBool>`(
        e.actor_label ilike ${words}
        or e.client_address ilike ${words}
        or e.action ilike ${words}
        or e.details::text ilike ${words}
        or e.action = any(${titled}::text[])
        or e.actor_person_id in (
          select p.id from person p join membership m on m.person_id = p.id
          where m.workspace_id = ${workspaceId} and concat_ws(' ', p.first_name, p.last_name) ilike ${words}
        )
        or (e.target_kind = 'person' and e.target_id in (
          select p.id::text from person p join membership m on m.person_id = p.id
          where m.workspace_id = ${workspaceId}
            and (concat_ws(' ', p.first_name, p.last_name) ilike ${words} or p.email ilike ${words})
        ))
        or (e.target_kind = 'service' and e.target_id in (
          select id::text from service where workspace_id = ${workspaceId} and name ilike ${words}
        ))
        or (e.target_kind = 'project' and e.target_id in (
          select id::text from project where workspace_id = ${workspaceId} and name ilike ${words}
        ))
        or (e.target_kind = 'server' and e.target_id in (
          select id::text from server where workspace_id = ${workspaceId} and name ilike ${words}
        ))
      )`,
    );
  }
  return query;
}

interface EventRow {
  id: number;
  occurred_at: Date;
  actor_kind: AuditActorKind;
  actor_person_id: string | null;
  actor_label: string | null;
  action: string;
  target_kind: string | null;
  target_id: string | null;
  client_address: string | null;
  details: unknown;
}

const COLUMNS = [
  "e.id",
  "e.occurred_at",
  "e.actor_kind",
  "e.actor_person_id",
  "e.actor_label",
  "e.action",
  "e.target_kind",
  "e.target_id",
  "e.client_address",
  "e.details",
] as const;

/** Tables whose rows have a name to show for an event's target, by the target's kind. */
const NAMED_TARGETS = {
  service: ["service", "name"],
  project: ["project", "name"],
  environment: ["environment", "name"],
  server: ["server", "name"],
  workspace: ["workspace", "name"],
  "access-policy": ["access_policy", "name"],
  ssh_key: ["ssh_key", "name"],
  backup_destination: ["backup_destination", "name"],
  notification_channel: ["notification_channel", "name"],
  dns_zone: ["dns_zone", "name"],
  uploaded_certificate: ["uploaded_certificate", "name"],
  git_provider: ["git_provider", "name"],
  task: ["task", "name"],
  hostname: ["hostname", "host"],
  audit_copy: ["audit_copy", "name"],
} as const;

interface Names {
  people: Map<string, { name: string; email: string }>;
  targets: Map<string, string>;
}

/** The names of the people and things a page of events is about, read together. */
async function namesFor(db: Db, rows: readonly EventRow[]): Promise<Names> {
  const people = new Map<string, { name: string; email: string }>();
  const targets = new Map<string, string>();
  const personIds = new Set<string>();
  const byKind = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.actor_person_id) personIds.add(row.actor_person_id);
    if (!row.target_kind || !row.target_id || !UUID.test(row.target_id)) continue;
    if (row.target_kind === "person") personIds.add(row.target_id);
    else {
      const ids = byKind.get(row.target_kind) ?? new Set<string>();
      byKind.set(row.target_kind, ids.add(row.target_id));
    }
  }
  const reads: Promise<unknown>[] = [];
  if (personIds.size > 0) {
    reads.push(
      db
        .selectFrom("person")
        .select(["id", "email", "first_name", "last_name"])
        .where("id", "in", [...personIds])
        .execute()
        .then((found) => {
          for (const person of found) {
            people.set(person.id, { name: displayName(person), email: person.email });
          }
        }),
    );
  }
  for (const [kind, ids] of byKind) {
    const source = NAMED_TARGETS[kind as keyof typeof NAMED_TARGETS];
    if (source) {
      const [table, column] = source;
      reads.push(
        sql<{ id: string; name: string }>`
          select id::text as id, ${sql.ref(column)} as name from ${sql.table(table)}
          where id = any(${[...ids]}::uuid[])
        `
          .execute(db)
          .then((found) => {
            for (const row of found.rows) targets.set(`${kind}:${row.id}`, row.name);
          }),
      );
    } else if (kind === "deployment") {
      reads.push(
        db
          .selectFrom("deployment as d")
          .innerJoin("service as s", "s.id", "d.service_id")
          .select(["d.id", "s.name"])
          .where("d.id", "in", [...ids])
          .execute()
          .then((found) => {
            for (const row of found) targets.set(`${kind}:${row.id}`, row.name);
          }),
      );
    }
  }
  await Promise.all(reads);
  return { people, targets };
}

const HIDDEN_DETAILS = new Set(["sessionId", "turnId", "runId", "invitationId", "removalId"]);

/** "schedulesRemoved" and "ssh_user" as "Schedules removed" and "Ssh user". */
function detailLabel(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase();
  return `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`.replace(/\bids?\b/g, (id) =>
    id === "id" ? "ID" : "IDs",
  );
}

function detailValue(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return value.every((item) => typeof item !== "object")
      ? value.join(", ")
      : JSON.stringify(value);
  }
  return Object.keys(value as object).length > 0 ? JSON.stringify(value) : null;
}

function entryOf(row: EventRow, names: Names): AuditEntry {
  const details = redact((row.details as AuditDetails | null) ?? {}) as AuditDetails;
  const person = row.actor_person_id ? names.people.get(row.actor_person_id) : undefined;
  const email = person?.email ?? (row.actor_kind === "person" ? row.actor_label : null);
  // A refused sign-in is recorded without an account: whoever it was never got in.
  const personName =
    person?.name ??
    row.actor_label ??
    (row.actor_person_id ? "Someone who has left" : "Someone not signed in");
  const name =
    row.actor_kind === "person"
      ? personName
      : row.actor_kind === "agent"
        ? `The Agent, for ${personName}`
        : row.actor_kind === "command"
          ? "A command on the server"
          : (row.actor_label ?? "Nearzero");
  let targetName: string | null = null;
  if (row.target_kind === "person" && row.target_id) {
    targetName = names.people.get(row.target_id)?.name ?? null;
  } else if (row.target_kind === "host") {
    targetName = "the Nearzero host";
  } else if (row.target_kind && row.target_id) {
    targetName = names.targets.get(`${row.target_kind}:${row.target_id}`) ?? null;
  }
  const area = areaOf(row.action);
  return {
    id: String(row.id),
    at: row.occurred_at.toISOString(),
    action: row.action,
    title: auditTitle(row.action),
    summary: auditSummary(row.action, details, targetName),
    area,
    areaLabel: AUDIT_AREAS[area],
    actor: { kind: row.actor_kind, personId: row.actor_person_id, name, email },
    target:
      row.target_kind && row.target_id
        ? { kind: row.target_kind, id: row.target_id, name: targetName }
        : null,
    address: row.client_address,
    details: Object.entries(details)
      .filter(([key]) => !HIDDEN_DETAILS.has(key))
      .map(([key, value]) => ({ label: detailLabel(key), value: detailValue(value) }))
      .filter((item): item is { label: string; value: string } => item.value !== null),
  };
}

export interface AuditPage {
  events: AuditEntry[];
  /** Cursors for the pages beside this one, or null at either end. */
  older: string | null;
  newer: string | null;
}

/** One page, newest first. `before` and `after` are event ids from the page beside it. */
export async function auditPage(
  db: Db,
  actor: WorkspaceActor,
  filters: AuditFilters,
  cursor: { before: number | null; after: number | null },
): Promise<AuditPage> {
  let query = filtered(db, actor, filters)
    .select(COLUMNS)
    .limit(AUDIT_PAGE_SIZE + 1);
  const backwards = cursor.after !== null && cursor.before === null;
  if (cursor.before !== null) query = query.where("e.id", "<", cursor.before);
  else if (cursor.after !== null) query = query.where("e.id", ">", cursor.after);
  const found = (await query
    .orderBy("e.id", backwards ? "asc" : "desc")
    .execute()) as unknown as EventRow[];
  const more = found.length > AUDIT_PAGE_SIZE;
  const rows = found.slice(0, AUDIT_PAGE_SIZE);
  if (backwards) rows.reverse();
  const names = await namesFor(db, rows);
  const first = rows[0];
  const last = rows.at(-1);
  return {
    events: rows.map((row) => entryOf(row, names)),
    older: last && (backwards || more) ? String(last.id) : null,
    newer: first && (backwards ? more : cursor.before !== null) ? String(first.id) : null,
  };
}

/** Everything the filters show, newest first, a thousand at a time (at most 100,000). */
export async function* auditExport(
  db: Db,
  actor: WorkspaceActor,
  filters: AuditFilters,
  size = 1_000,
): AsyncGenerator<AuditEntry[]> {
  let before: number | null = null;
  let left = AUDIT_EXPORT_MAX;
  while (left > 0) {
    const limit = Math.min(size, left);
    let query = filtered(db, actor, filters).select(COLUMNS).orderBy("e.id", "desc").limit(limit);
    if (before !== null) query = query.where("e.id", "<", before);
    const rows = (await query.execute()) as unknown as EventRow[];
    if (rows.length === 0) return;
    const names = await namesFor(db, rows);
    yield rows.map((row) => entryOf(row, names));
    before = Number(rows.at(-1)?.id);
    left -= rows.length;
    if (rows.length < limit) return;
  }
}

/** How many events the filters show, up to the export's limit. */
/**
 * The next events of a scope after an id, oldest first, as a copy of the audit log sends them
 * (spec 52.3), and none past `upTo`: the last id below which nothing is still being written.
 */
export async function auditEntriesAfter(
  db: Db,
  reader: AuditScope,
  afterId: number,
  limit: number,
  upTo: number,
): Promise<AuditEntry[]> {
  const rows = (await scoped(db, reader)
    .select(COLUMNS)
    .where("e.id", ">", afterId)
    .where("e.id", "<=", upTo)
    .orderBy("e.id", "asc")
    .limit(limit)
    .execute()) as unknown as EventRow[];
  if (rows.length === 0) return [];
  const names = await namesFor(db, rows);
  return rows.map((row) => entryOf(row, names));
}

export async function auditCount(
  db: Db,
  actor: WorkspaceActor,
  filters: AuditFilters,
): Promise<number> {
  const inner = filtered(db, actor, filters)
    .select("e.id")
    .limit(AUDIT_EXPORT_MAX + 1);
  const row = await db
    .selectFrom(inner.as("found"))
    .select((eb) => eb.fn.countAll<string>().as("count"))
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

/**
 * One CSV field. Text a spreadsheet would run as a formula gets a leading apostrophe, since names
 * and addresses in the log come from anyone who tried to sign in.
 */
export function csvField(value: string | null): string {
  if (value === null) return "";
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export const AUDIT_CSV_HEADER = "Time,Who,Email,Area,Event,What,Address,Action,Details\r\n";

export function auditCsvLine(entry: AuditEntry): string {
  return `${[
    entry.at,
    entry.actor.name,
    entry.actor.email,
    entry.areaLabel,
    entry.title,
    entry.summary,
    entry.address,
    entry.action,
    entry.details.map((item) => `${item.label}: ${item.value}`).join("; ") || null,
  ]
    .map(csvField)
    .join(",")}\r\n`;
}

/** The people the "Who" filter offers: the workspace's members. */
export async function auditPeople(
  db: Db,
  workspaceId: string,
): Promise<{ id: string; name: string; email: string }[]> {
  const rows = await db
    .selectFrom("membership as m")
    .innerJoin("person as p", "p.id", "m.person_id")
    .select(["p.id", "p.email", "p.first_name", "p.last_name"])
    .where("m.workspace_id", "=", workspaceId)
    .execute();
  return rows
    .map((row) => ({ id: row.id, name: displayName(row), email: row.email }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
