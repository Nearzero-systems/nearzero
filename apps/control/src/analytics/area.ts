import {
  ACCESS_LOG_KEEP_LINES,
  ANALYTICS_MESSAGES,
  ANALYTICS_PAGE_SIZE,
  ANALYTICS_RANGES,
  type AnalyticsRange,
  type AnalyticsSettingsRequest,
  AppError,
  COUNTRY_VALUE_PATTERN,
  deletedExceptNote,
  describeTaskSchedule,
  groupVisits,
  HOST_SERVER,
  NO_SERVICE,
  nextRunAfter,
  pageRangeText,
  parseCron,
  type RequestEntry,
  rangeWindow,
  STATUS_CLASSES,
  type StatusClass,
  summarize,
  unreadServersNote,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import { serverTimeZone } from "../backups/schedules.ts";
import type { Db } from "../db/database.ts";
import { consoleHostnames } from "../domains/addresses.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../log.ts";
import { serviceTarget } from "../projects/objects.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import { reasonOf } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import { ownStatusCheck } from "../status-page/mark.ts";
import {
  countryResolver,
  countryTableInfo,
  forgetCountries,
  movedByCleanup,
  recordCountries,
} from "./countries.ts";
import { keepReaders, readerFor } from "./reader.ts";
import { type LogSource, logSources, saveSourceState, sourceStates } from "./sources.ts";
// The table types this area adds to the database type.
import type {} from "./tables.ts";

/**
 * Analytics (spec 13): the requests the routers of the Nearzero host and of every server whose
 * setup finished handled (spec 37.1), each router's log read on its own (sources.ts). Instance
 * administrators see every workspace's; anyone else who may see Analytics (owners and admins,
 * and members with "See Analytics") sees only the requests to their own services' hostnames,
 * from any server, and every total, chart, busiest host and country counts only those (spec
 * 32.13). Recording is on by default and applies to every router; turning it on or off
 * recreates each router in the background; a cleanup schedule keeps each log's newest 10,000
 * requests; "Delete all request logs" empties every connected server's log and is audited:
 * those three are the install's, so for instance administrators only.
 */

export const CLEANUP_JOB = "analytics.cleanup";

export interface AnalyticsSettings {
  enabled: boolean;
  cleanupCron: string;
  cleanupText: string;
  timeZone: string;
  nextCleanupAt: string | null;
  lastCleanupAt: string | null;
  lastCleanupError: string | null;
  appliedAt: string | null;
  applyError: string | null;
}

async function settingsRow(db: Db) {
  const row = await db.selectFrom("analytics_setting").selectAll().executeTakeFirst();
  if (row) return row;
  await db
    .insertInto("analytics_setting")
    .values({ enabled: true })
    .onConflict((c) => c.column("id").doNothing())
    .execute();
  return db.selectFrom("analytics_setting").selectAll().executeTakeFirstOrThrow();
}

/**
 * One line from each request log's note ("web-2: …"), or just the note when the host is the
 * only one, as before servers were read (spec 37.1). Null when none has a note.
 */
function notesText(
  sources: readonly LogSource[],
  noteOf: (source: LogSource) => string | null,
): string | null {
  const notes = sources.flatMap((source) => {
    const note = noteOf(source);
    return note ? [sources.length > 1 ? `${source.name}: ${note}` : note] : [];
  });
  return notes.length > 0 ? notes.join(" ") : null;
}

/** What a router that isn't connected and hasn't taken the setting shows (spec 37.1). */
const NOT_CONNECTED_NOTE = "not connected; it takes the setting when its runner connects.";

async function settingsView(
  db: Db,
  online?: (target: string) => boolean,
): Promise<AnalyticsSettings> {
  const row = await settingsRow(db);
  const sources = await logSources(db);
  const states = await sourceStates(
    db,
    sources.map((source) => source.target),
  );
  const iso = (value: Date | null) => (value ? new Date(value).toISOString() : null);
  return {
    enabled: row.enabled,
    cleanupCron: row.cleanup_cron,
    cleanupText: describeTaskSchedule(row.cleanup_cron),
    timeZone: await serverTimeZone(db, null),
    nextCleanupAt: iso(row.next_cleanup_at),
    lastCleanupAt: iso(row.last_cleanup_at),
    lastCleanupError: row.last_cleanup_error,
    // The host's, as before (spec 13.1); each router's problem is in applyError.
    appliedAt: iso(states.get(HOST_TARGET)?.applied_at ?? null),
    // Each router's problem, and (when it's known who is connected) each router that isn't
    // and so hasn't taken the setting yet.
    applyError: notesText(sources, (source) => {
      const state = states.get(source.target);
      if (state?.apply_error) return state.apply_error;
      return online && !online(source.target) && !state?.applied_at ? NOT_CONNECTED_NOTE : null;
    }),
  };
}

export const analyticsQuerySchema = z.object({
  range: z.enum(ANALYTICS_RANGES).default("24h"),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  q: z.string().trim().max(500).optional(),
  status: z
    .string()
    .max(40)
    .optional()
    .transform((value) =>
      (value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item): item is StatusClass =>
          (STATUS_CLASSES as readonly string[]).includes(item),
        ),
    ),
  /** One country: a two-letter code, "private" or "unknown" (spec 32.20). */
  country: z
    .string()
    .trim()
    .max(10)
    .optional()
    .transform((value) => (value && /^[a-z]{2}$/i.test(value) ? value.toUpperCase() : value))
    .refine((value) => !value || COUNTRY_VALUE_PATTERN.test(value), {
      message: "Pick a country from the list.",
    }),
  /** One service's id, or "none" for requests that reached no service (spec 32.33). */
  service: z
    .string()
    .trim()
    .max(64)
    .optional()
    .transform((value) => value?.toLowerCase() || undefined)
    .refine((value) => !value || value === NO_SERVICE || SERVICE_ID.test(value), {
      message: "Pick a service from the list.",
    }),
  /** One server's id, or "host" for the Nearzero host (spec 37.1). */
  server: z
    .string()
    .trim()
    .max(64)
    .optional()
    .transform((value) => value?.toLowerCase() || undefined)
    .refine((value) => !value || value === HOST_SERVER || SERVICE_ID.test(value), {
      message: "Pick a server from the list.",
    }),
  /** One hostname, matched whole (a project's Logs, spec 37.1). */
  host: z
    .string()
    .trim()
    .max(253)
    .optional()
    .transform((value) => value?.toLowerCase() || undefined)
    .refine((value) => !value || HOSTNAME.test(value), {
      message: "Pick a host from the list.",
    }),
  /**
   * Several services' ids, comma separated (a project's Logs, spec 37.4): only the requests that
   * reached one of them.
   */
  services: z
    .string()
    .trim()
    .max(8_000)
    .optional()
    .transform((value) =>
      (value ?? "")
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    )
    .refine((ids) => ids.length <= 200 && ids.every((id) => SERVICE_ID.test(id)), {
      message: "Pick a service from the list.",
    }),
  /**
   * One environment (a project's Logs, spec 37.4): only the requests that reached its services,
   * however many it has.
   */
  environment: z
    .string()
    .trim()
    .optional()
    .transform((value) => value?.toLowerCase() || undefined)
    .refine((value) => !value || SERVICE_ID.test(value), {
      message: "Pick a service from the list.",
    }),
  /** One project (Analytics' project filter, spec 51.2): the requests that reached its services. */
  project: z
    .string()
    .trim()
    .optional()
    .transform((value) => value?.toLowerCase() || undefined)
    .refine((value) => !value || SERVICE_ID.test(value), {
      message: "Pick a project from the list.",
    }),
  /** "visits": the table lists visits (spec 37.4), and its page and counts are of visits. */
  group: z.enum(["requests", "visits"]).default("requests"),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  sort: z.enum(["time-desc", "time-asc"]).default("time-desc"),
});

const HOSTNAME = /^[a-z0-9_.\-[\]:]+$/;

const SERVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A server the table and the filter name (spec 37.1): "host" or the server's id. Someone who
 * isn't an instance administrator gets the name only of servers they may see.
 */
export interface AnalyticsServerView {
  id: string;
  name: string;
}

function serverViews(
  sources: readonly LogSource[],
  actor: WorkspaceActor,
): Map<string | null, AnalyticsServerView> {
  const views = new Map<string | null, AnalyticsServerView>();
  for (const source of sources) {
    const visible =
      source.serverId === null ||
      actor.isInstanceAdmin ||
      (source.workspaceId === actor.workspace.id &&
        actor.access.can("server.see", { kind: "server", id: source.serverId }));
    views.set(source.serverId, {
      id: source.serverId ?? HOST_SERVER,
      name: visible ? source.name : ANALYTICS_MESSAGES.otherServer,
    });
  }
  return views;
}

/**
 * Reads every request log (spec 37.1), each on its own, so one that can't be read doesn't stop
 * the others. Says which weren't connected and which couldn't be read, in the sources' order.
 */
async function readSources(
  services: ControlServices,
  sources: readonly LogSource[],
): Promise<{ offline: LogSource[]; failed: { source: LogSource; reason: string }[] }> {
  const ownCheck = ownStatusCheck(services);
  const outcome = await Promise.all(
    sources.map(async (source) => {
      if (!services.runners.isOnline(source.target)) return { source, state: "offline" as const };
      try {
        await readerFor(source.target).sync(services.runners, ownCheck);
        return { source, state: "read" as const };
      } catch (error) {
        return { source, state: "failed" as const, reason: reasonOf(error) };
      }
    }),
  );
  return {
    offline: outcome.filter((item) => item.state === "offline").map((item) => item.source),
    failed: outcome.flatMap((item) =>
      item.state === "failed" ? [{ source: item.source, reason: item.reason }] : [],
    ),
  };
}

/**
 * A service the table and the filter name (spec 32.33). Project and environment ids come only
 * for services in this workspace, so the console links only to pages that exist here.
 */
export interface AnalyticsServiceView {
  id: string;
  name: string;
  project: string | null;
  environment: string | null;
  projectId: string | null;
  environmentId: string | null;
  /** The project's id for grouping only, also for another workspace's service; never linked. */
  projectKey: string | null;
}

/**
 * Names the services requests went to (spec 32.33). Someone who isn't an instance administrator
 * gets names only for services they can see ("Another service" otherwise); a service that is
 * gone is a "Removed service". A pull request preview is named after its app, "web (preview
 * #42)", seen by whoever sees the app, and links nowhere: it has no page of its own (33.1).
 */
async function serviceViews(
  services: ControlServices,
  actor: WorkspaceActor,
  ids: readonly string[],
): Promise<Map<string, AnalyticsServiceView>> {
  const views = new Map<string, AnalyticsServiceView>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return views;
  const rows = await services.db
    .selectFrom("service as s")
    .innerJoin("project as p", "p.id", "s.project_id")
    .innerJoin("environment as e", "e.id", "s.environment_id")
    .select([
      "s.id",
      "s.name",
      "s.workspace_id",
      "s.project_id",
      "s.environment_id",
      "p.name as project",
      "e.name as environment",
      "s.preview_of",
      "s.preview_number",
    ])
    .where("s.id", "in", unique)
    .execute();
  for (const row of rows) {
    const here = row.workspace_id === actor.workspace.id;
    const visible =
      actor.isInstanceAdmin || (here && actor.access.can("service.see", serviceTarget(row)));
    // A preview counts in its project but has no page to link to (no environment id).
    const linked = here && row.preview_of === null;
    views.set(
      row.id,
      visible
        ? {
            id: row.id,
            name: row.preview_of ? `${row.name} (preview #${row.preview_number})` : row.name,
            project: row.project,
            environment: row.environment,
            projectId: here ? row.project_id : null,
            environmentId: linked ? row.environment_id : null,
            // Groups another workspace's services by their own project, for instance
            // administrators who see them, without linking to it from this workspace.
            projectKey: row.project_id,
          }
        : {
            id: row.id,
            name: ANALYTICS_MESSAGES.otherService,
            project: null,
            environment: null,
            projectId: null,
            environmentId: null,
            projectKey: null,
          },
    );
  }
  for (const id of unique) {
    if (!views.has(id)) {
      views.set(id, {
        id,
        name: ANALYTICS_MESSAGES.removedService,
        project: null,
        environment: null,
        projectId: null,
        environmentId: null,
        projectKey: null,
      });
    }
  }
  return views;
}
export type AnalyticsQuery = z.input<typeof analyticsQuerySchema>;

export async function requireAnalytics(actor: WorkspaceActor): Promise<void> {
  if (actor.isInstanceAdmin) return;
  await actor.access.require("analytics.see");
}

/** Recording, cleanup and "Delete all" are the install's: instance administrators only. */
async function requireAnalyticsSettings(actor: WorkspaceActor): Promise<void> {
  await actor.access.require("analytics.manage");
}

/**
 * The hostnames whose requests this person may see (32.13): null for instance administrators,
 * who see every request; otherwise the hostnames of the services they can see, in lower case.
 */
export async function analyticsHosts(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<Set<string> | null> {
  if (actor.isInstanceAdmin) return null;
  const rows = await services.db
    .selectFrom("hostname as h")
    .innerJoin("service as s", "s.id", "h.service_id")
    .select(["h.host", "s.id", "s.project_id", "s.environment_id", "s.preview_of"])
    .where("h.workspace_id", "=", actor.workspace.id)
    .execute();
  return new Set(
    rows
      .filter((row) => actor.access.can("service.see", serviceTarget(row)))
      .map((row) => row.host.toLowerCase()),
  );
}

/** The services of one environment of this workspace that this person may see, previews aside. */
async function environmentServices(
  services: ControlServices,
  actor: WorkspaceActor,
  environmentId: string,
): Promise<Set<string>> {
  const rows = await services.db
    .selectFrom("service")
    .select(["id", "project_id", "environment_id", "preview_of"])
    .where("workspace_id", "=", actor.workspace.id)
    .where("environment_id", "=", environmentId)
    .where("preview_of", "is", null)
    .execute();
  return new Set(
    rows.filter((row) => actor.access.can("service.see", serviceTarget(row))).map((row) => row.id),
  );
}

/** The services of one project of this workspace that this person may see, previews included. */
async function projectServices(
  services: ControlServices,
  actor: WorkspaceActor,
  projectId: string,
): Promise<Set<string>> {
  const rows = await services.db
    .selectFrom("service")
    .select(["id", "project_id", "environment_id", "preview_of"])
    .where("workspace_id", "=", actor.workspace.id)
    .where("project_id", "=", projectId)
    .execute();
  return new Set(
    rows.filter((row) => actor.access.can("service.see", serviceTarget(row))).map((row) => row.id),
  );
}

/** The page: recording state, stats, chart, busiest hosts and one page of the table. */
export async function analyticsPage(
  services: ControlServices,
  actor: WorkspaceActor,
  input: AnalyticsQuery,
) {
  await requireAnalytics(actor);
  const parsed = analyticsQuerySchema.safeParse(input);
  if (!parsed.success) {
    const country = parsed.error.issues.some((issue) => issue.path[0] === "country");
    const service = parsed.error.issues.some((issue) =>
      ["service", "services", "environment", "project"].includes(String(issue.path[0])),
    );
    const server = parsed.error.issues.some((issue) => issue.path[0] === "server");
    throw new AppError(
      "invalid_request",
      country
        ? "That isn't a country the filter knows. Pick one from the list."
        : service
          ? ANALYTICS_MESSAGES.unknownService
          : server
            ? ANALYTICS_MESSAGES.unknownServer
            : "Check the filters and try again.",
      country
        ? { fields: { country: "Pick a country from the list." } }
        : service
          ? { fields: { service: "Pick a service from the list." } }
          : server
            ? { fields: { server: "Pick a server from the list." } }
            : undefined,
    );
  }
  const query = parsed.data;
  const now = Date.now();
  const custom =
    query.range === "custom" && query.from && query.to
      ? { from: Date.parse(query.from), to: Date.parse(query.to) }
      : undefined;
  if (custom && !(custom.to > custom.from)) {
    throw new AppError("invalid_request", "The end of the range must come after its start.", {
      fields: { to: "The end of the range must come after its start." },
    });
  }
  const window = rangeWindow(query.range as AnalyticsRange, now, custom);
  const settings = await settingsView(services.db, (target) => services.runners.isOnline(target));
  const sources = await logSources(services.db);
  keepReaders(new Set(sources.map((source) => source.target)));
  // A router that never got the recording setting (a server set up while its runner stayed
  // connected) gets it now (spec 37.1).
  void applyWhereMissing(services, sources, settings.enabled);
  const { offline, failed } = await readSources(services, sources);
  const readers = sources.map((source) => readerFor(source.target));
  // The page's error is for when nothing could be read; otherwise the note names the servers
  // that couldn't be (spec 37.1). With the host alone, it reads as it did before servers were.
  const unread = offline.length + failed.length;
  let readError: string | null = null;
  if (unread === sources.length) {
    readError =
      offline.length === sources.length
        ? sources.length === 1
          ? ANALYTICS_MESSAGES.runnerAway
          : ANALYTICS_MESSAGES.noneConnected
        : ((failed[0] as { reason: string }).reason ?? null);
  }
  // Each request's country, saved when it was recorded; any the recorder hasn't reached yet
  // are recorded now (spec 32.20).
  try {
    const resolve = countryResolver(services);
    for (const reader of readers) await reader.fillCountries(resolve);
  } catch (error) {
    services.log.warn("couldn't read the countries of requests", { error });
  }
  // The console's own requests are never counted (spec 13.1, R3-26), and someone who isn't an
  // instance administrator sees only the requests to their own services (32.13).
  const consoleHosts = await consoleHostnames(services);
  const hosts = await analyticsHosts(services, actor);
  const all = readers.flatMap((reader) => reader.entries());
  const visible = hosts ? all.filter((entry) => hosts.has(entry.host.toLowerCase())) : all;
  // A project's Logs ask for its services at once, so one visit can span them (spec 37.4).
  const picked = query.environment
    ? await environmentServices(services, actor, query.environment)
    : query.project
      ? await projectServices(services, actor, query.project)
      : query.services.length > 0
        ? new Set(query.services)
        : null;
  const entries = picked
    ? visible.filter((entry) => entry.serviceId !== null && picked.has(entry.serviceId))
    : visible;
  const manage = actor.access.can("analytics.manage");
  const servers = serverViews(sources, actor);
  // Only servers this person may see are named in the note; the host always is.
  const noteNames = (list: readonly LogSource[]) =>
    list
      .map((source) => servers.get(source.serverId)?.name ?? source.name)
      .filter((name) => name !== ANALYTICS_MESSAGES.otherServer);
  // Nothing read and not all offline, from more than one server: name what went wrong where,
  // only with names this person may see; failing that, the read's own reason stays.
  if (readError !== null && unread === sources.length && failed.length > 0 && sources.length > 1) {
    const named = unreadServersNote(
      noteNames(offline),
      noteNames(failed.map((item) => item.source)),
    );
    if (named) readError = named;
  }
  const note =
    readError === null && unread > 0
      ? unreadServersNote(noteNames(offline), noteNames(failed.map((item) => item.source)))
      : "";
  const summary = summarize(entries, {
    from: window.from,
    to: window.to,
    ...(query.q ? { search: query.q } : {}),
    statuses: query.status,
    ...(query.country ? { country: query.country } : {}),
    ...(query.service ? { service: query.service } : {}),
    ...(query.server ? { server: query.server } : {}),
    ...(query.host ? { host: query.host } : {}),
    excludeHosts: consoleHosts.map((host) => host.toLowerCase()),
  });
  const ordered = query.sort === "time-asc" ? [...summary.entries].reverse() : summary.entries;
  // Grouped into visits, the table pages through visits instead (spec 37.4).
  const byVisit = query.group === "visits";
  const visits = byVisit
    ? groupVisits(summary.entries, { oldestFirst: query.sort === "time-asc" })
    : [];
  const total = byVisit ? visits.length : ordered.length;
  const pages = Math.max(1, Math.ceil(total / ANALYTICS_PAGE_SIZE));
  const page = Math.min(query.page, pages);
  const pageSlice = <T>(list: readonly T[]) =>
    list.slice((page - 1) * ANALYTICS_PAGE_SIZE, page * ANALYTICS_PAGE_SIZE);
  const rows = byVisit ? [] : pageSlice(ordered);
  const visitRows = pageSlice(visits);
  // The service picked stays in the filter even with no requests in the range.
  const named = await serviceViews(services, actor, [
    ...summary.serviceChoices.flatMap((item) => (item.serviceId ? [item.serviceId] : [])),
    ...rows.flatMap((entry) => (entry.serviceId ? [entry.serviceId] : [])),
    ...visitRows.flatMap((visit) =>
      visit.entries.flatMap((entry) => (entry.serviceId ? [entry.serviceId] : [])),
    ),
    ...(query.service && query.service !== NO_SERVICE ? [query.service] : []),
  ]);
  const serviceOf = (id: string | null) => (id ? (named.get(id) ?? null) : null);
  // Every entry's server is a source read above; one deleted meanwhile is "Another server".
  const serverOf = (id: string | null | undefined): AnalyticsServerView =>
    servers.get(id ?? null) ?? { id: id ?? HOST_SERVER, name: ANALYTICS_MESSAGES.otherServer };
  const pickedServer = query.server
    ? serverOf(query.server === HOST_SERVER ? null : query.server)
    : null;
  const entryView = (entry: RequestEntry) => ({
    id: entry.id,
    at: new Date(entry.at).toISOString(),
    method: entry.method,
    host: entry.host,
    path: entry.path,
    status: entry.status,
    durationMs: entry.durationMs,
    client: entry.client,
    country: entry.country ?? null,
    /** Null: the request reached no service (spec 32.33). */
    service: serviceOf(entry.serviceId),
    /** The server whose router answered (spec 37.1). */
    server: serverOf(entry.serverId),
    fields: entry.fields,
  });
  return {
    /** When the logs were read for this answer: the page's "Last refreshed" (spec 32.33). */
    readAt: new Date(now).toISOString(),
    recording: {
      enabled: settings.enabled,
      message: settings.enabled ? ANALYTICS_MESSAGES.recording : ANALYTICS_MESSAGES.off,
      /** Whether any router's log could be read (spec 37.1). */
      runnerOnline: offline.length < sources.length,
    },
    // Which router hasn't taken the setting, and why a cleanup didn't run, are the install's.
    settings: manage ? settings : { ...settings, applyError: null, lastCleanupError: null },
    /** Recording, cleanup and "Delete all" are for instance administrators (spec 13). */
    can: { manage },
    window: {
      range: query.range,
      from: new Date(window.from).toISOString(),
      to: new Date(window.to).toISOString(),
    },
    stats: summary.stats,
    chart: summary.chart,
    hosts: summary.hosts,
    countries: summary.countries,
    countryChoices: summary.countryChoices,
    /** What the service filter offers, the busiest first; `service: null` is "No service". */
    serviceChoices: summary.serviceChoices.map((item) => ({
      value: item.serviceId ?? NO_SERVICE,
      service: serviceOf(item.serviceId),
      requests: item.requests,
      errors: item.errors,
    })),
    selectedService:
      query.service && query.service !== NO_SERVICE ? serviceOf(query.service) : null,
    /** What the server filter offers, the busiest first (spec 37.1). */
    serverChoices: summary.serverChoices.map((item) => ({
      value: item.serverId ?? HOST_SERVER,
      server: serverOf(item.serverId),
      requests: item.requests,
      errors: item.errors,
    })),
    selectedServer: pickedServer,
    countryTable: countryTableInfo(services.log),
    table: {
      entries: rows.map(entryView),
      /** "visits" when the table lists visits (spec 37.4). */
      group: query.group,
      /** With group=visits: one visitor's requests close together, the newest visit first. */
      ...(byVisit
        ? {
            visits: visitRows.map((visit) => ({
              id: visit.id,
              client: visit.client,
              userAgent: visit.userAgent,
              country: visit.country ?? null,
              first: new Date(visit.first).toISOString(),
              last: new Date(visit.last).toISOString(),
              requests: visit.requests,
              clientErrors: visit.clientErrors,
              serverErrors: visit.serverErrors,
              /** Its newest requests, newest first (at most 50). */
              entries: visit.entries.map(entryView),
            })),
          }
        : {}),
      page,
      pages,
      pageSize: ANALYTICS_PAGE_SIZE,
      total,
      rangeText: pageRangeText(page, ANALYTICS_PAGE_SIZE, total),
      sort: query.sort,
    },
    // The log files themselves are the install's: their size is told only to those who manage
    // them.
    source: {
      sizeBytes: manage ? readers.reduce((sum, reader) => sum + reader.sizeBytes, 0) : null,
      limited: readers.some((reader) => reader.limited),
      error: readError,
    },
    /** The servers whose newest requests couldn't be read (spec 37.1); empty when none. */
    note,
  };
}

export async function analyticsSettings(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<AnalyticsSettings> {
  await requireAnalyticsSettings(actor);
  return settingsView(services.db, (target) => services.runners.isOnline(target));
}

/** Tells one runner (the host's or a server's) whether its router logs requests. */
export async function applyLogging(
  services: ControlServices,
  target: string,
  enabled: boolean,
): Promise<boolean> {
  if (!services.runners.isOnline(target)) return false;
  try {
    // The setting can change while a command is on its way (a page load giving a router the
    // setting it read, as someone turns logging off): after each command the setting is read
    // again, and sent again if it moved, so the router ends with the setting as it is now.
    let value = enabled;
    for (let attempt = 0; attempt < 3; attempt++) {
      await services.runners.command(
        target,
        "access-log.configure",
        { enabled: value },
        { timeoutMs: 30_000 },
      );
      const now = (await settingsRow(services.db)).enabled;
      if (now === value) break;
      value = now;
    }
    await saveSourceState(services.db, target, { applied_at: new Date(), apply_error: null });
    return true;
  } catch (error) {
    await saveSourceState(services.db, target, { apply_error: reasonOf(error) });
    return false;
  }
}

/** Gives the setting to every connected router that hasn't taken it yet and hasn't refused it. */
async function applyWhereMissing(
  services: ControlServices,
  sources: readonly LogSource[],
  enabled: boolean,
): Promise<void> {
  try {
    const states = await sourceStates(
      services.db,
      sources.map((source) => source.target),
    );
    await Promise.all(
      sources
        .filter((source) => {
          const state = states.get(source.target);
          return (
            services.runners.isOnline(source.target) && !state?.applied_at && !state?.apply_error
          );
        })
        .map((source) => applyLogging(services, source.target, enabled)),
    );
  } catch (error) {
    services.log.warn("couldn't give a router its request log setting", { error });
  }
}

/**
 * When a runner connects, the host's or a server's, it gets the setting: that is how "on by
 * default" applies, and how a server that was offline catches up (spec 13.1, 37.1).
 */
export async function onLogRunnerReady(services: ControlServices, target: string): Promise<void> {
  const row = await settingsRow(services.db);
  await applyLogging(services, target, row.enabled);
  if (target === HOST_TARGET) await scheduleCleanup(services.db).catch(() => {});
}

export async function updateAnalyticsSettings(
  services: ControlServices,
  actor: WorkspaceActor,
  request: AnalyticsSettingsRequest,
): Promise<{ settings: AnalyticsSettings; message: string }> {
  await requireAnalyticsSettings(actor);
  const row = await settingsRow(services.db);
  let message = ANALYTICS_MESSAGES.cleanupSaved as string;
  if (request.cleanupCron !== undefined) {
    const parsed = parseCron(request.cleanupCron);
    if (!parsed.ok) {
      throw new AppError("invalid_request", parsed.message, {
        fields: { cleanupCron: parsed.message },
      });
    }
    await services.db
      .updateTable("analytics_setting")
      .set({ cleanup_cron: parsed.cron.expression })
      .execute();
    await scheduleCleanup(services.db);
  }
  if (request.enabled !== undefined && request.enabled !== row.enabled) {
    await services.db
      .updateTable("analytics_setting")
      .set({
        enabled: request.enabled,
        changed_by: actor.personId,
        changed_at: sql<Date>`now()`,
      })
      .execute();
    // Every router takes it again; one that is offline gets it when its runner connects.
    await services.db
      .updateTable("request_log_source")
      .set({ applied_at: null, apply_error: null })
      .execute();
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: request.enabled ? "analytics.logging-on" : "analytics.logging-off",
      workspaceId: null,
      target: { kind: "host", id: HOST_TARGET },
    });
    // Each router restarts in the background (spec 13.1); the runners answer at once.
    const enabled = request.enabled;
    void logSources(services.db)
      .then((sources) =>
        Promise.all(sources.map((source) => applyLogging(services, source.target, enabled))),
      )
      .catch((error: unknown) =>
        services.log.warn("couldn't give the routers the request log setting", { error }),
      );
    message = request.enabled ? ANALYTICS_MESSAGES.turnedOn : ANALYTICS_MESSAGES.turnedOff;
  }
  return {
    settings: await settingsView(services.db, (target) => services.runners.isOnline(target)),
    message,
  };
}

/**
 * "Delete all request logs" (spec 13.1): empties every connected server's log (37.1), and is
 * audited once. A server that isn't connected keeps its requests, and the answer says so.
 */
export async function deleteAllRequests(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<{ message: string }> {
  await requireAnalyticsSettings(actor);
  const sources = await logSources(services.db);
  const online = sources.filter((source) => services.runners.isOnline(source.target));
  if (online.length === 0) {
    throw new AppError(
      "unavailable",
      sources.length === 1 ? ANALYTICS_MESSAGES.runnerAway : ANALYTICS_MESSAGES.noneConnected,
    );
  }
  const cleared: string[] = [];
  const kept = sources.filter((source) => !services.runners.isOnline(source.target));
  let failure: unknown = null;
  for (const source of online) {
    try {
      await services.runners.command(source.target, "access-log.clear", {}, { timeoutMs: 60_000 });
      readerFor(source.target).reset();
      cleared.push(source.target);
    } catch (error) {
      failure ??= error;
      kept.push(source);
    }
  }
  if (cleared.length === 0) throw failure;
  await forgetCountries(services.db, cleared);
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "analytics.request-logs-deleted",
    workspaceId: null,
    target: { kind: "host", id: HOST_TARGET },
  });
  const order = sources.map((source) => source.target);
  kept.sort((a, b) => order.indexOf(a.target) - order.indexOf(b.target));
  return { message: deletedExceptNote(kept.map((source) => source.name)) };
}

// ---- The cleanup schedule

/** Books the next cleanup at the cron's next time in the host's zone. */
export async function scheduleCleanup(db: Db, now = Date.now()): Promise<Date | null> {
  const row = await settingsRow(db);
  const parsed = parseCron(row.cleanup_cron);
  if (!parsed.ok) return null;
  const zone = await serverTimeZone(db, null);
  const nextMs = nextRunAfter(parsed.cron, now, zone);
  if (nextMs === null) return null;
  const next = new Date(nextMs);
  await db.updateTable("analytics_setting").set({ next_cleanup_at: next }).execute();
  await new JobQueue(db, { workerId: "analytics" }).enqueue({
    kind: CLEANUP_JOB,
    payload: { dueAt: next.toISOString() },
    maxAttempts: 3,
    delayMs: Math.max(0, nextMs - now),
    idempotencyKey: `${CLEANUP_JOB}:${next.toISOString()}`,
  });
  return next;
}

export async function runCleanup(
  services: ControlServices,
  log: Logger,
  dueAt: string,
): Promise<void> {
  const row = await settingsRow(services.db);
  // A schedule changed since this job was booked: the newer booking does the work.
  if (!row.next_cleanup_at || new Date(row.next_cleanup_at).toISOString() !== dueAt) return;
  try {
    // Every server's log, each on its own (spec 37.1); one that is offline is tried at the next
    // run.
    const sources = await logSources(services.db);
    const online = sources.filter((source) => services.runners.isOnline(source.target));
    // The recorder reads to the end first, so its place moves with the cut (spec 32.20).
    await recordCountries(
      services,
      online.map((source) => source.target),
    ).catch(() => {});
    const problems = new Map<string, string>();
    for (const source of sources) {
      if (!services.runners.isOnline(source.target)) {
        problems.set(source.target, "Its runner wasn't connected, so it is cleaned up next time.");
        continue;
      }
      try {
        const result = (await services.runners.command(
          source.target,
          "access-log.trim",
          { keepLines: ACCESS_LOG_KEEP_LINES },
          { timeoutMs: 5 * 60_000 },
        )) as { kept: number; removedBytes: number };
        readerFor(source.target).reset();
        await movedByCleanup(services.db, source.target, result.removedBytes);
        log.info("request log cleaned up", { target: source.target, ...result });
      } catch (error) {
        problems.set(source.target, reasonOf(error));
      }
    }
    for (const source of sources) {
      await saveSourceState(services.db, source.target, {
        cleanup_error: problems.get(source.target) ?? null,
      });
    }
    await services.db
      .updateTable("analytics_setting")
      .set({
        last_cleanup_at: sql<Date>`now()`,
        last_cleanup_error: notesText(sources, (source) => problems.get(source.target) ?? null),
      })
      .execute();
  } catch (error) {
    await services.db
      .updateTable("analytics_setting")
      .set({ last_cleanup_at: sql<Date>`now()`, last_cleanup_error: reasonOf(error) })
      .execute();
  } finally {
    await scheduleCleanup(services.db, Math.max(Date.now(), Date.parse(dueAt)));
  }
}

export function cleanupJob(services: ControlServices) {
  return defineJob({
    kind: CLEANUP_JOB,
    payload: z.object({ dueAt: z.string().datetime() }),
    maxAttempts: 3,
    lane: "schedule",
    async run({ dueAt }, { log }) {
      await runCleanup(services, log, dueAt);
    },
  });
}
