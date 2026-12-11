import {
  ACCESS_LOG_KEEP_LINES,
  ANALYTICS_MESSAGES,
  ANALYTICS_PAGE_SIZE,
  ANALYTICS_RANGES,
  type AnalyticsRange,
  type AnalyticsSettingsRequest,
  AppError,
  COUNTRY_VALUE_PATTERN,
  describeTaskSchedule,
  NO_SERVICE,
  nextRunAfter,
  pageRangeText,
  parseCron,
  rangeWindow,
  STATUS_CLASSES,
  type StatusClass,
  summarize,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import { serverTimeZone } from "../backups/schedules.ts";
import type { Db } from "../db/database.ts";
import { consoleHostname } from "../domains/addresses.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../log.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import { reasonOf } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import {
  countryResolver,
  countryTableInfo,
  forgetCountries,
  movedByCleanup,
  recordCountries,
} from "./countries.ts";
import { readerFor } from "./reader.ts";
// The table types this area adds to the database type.
import type {} from "./tables.ts";

/**
 * Analytics (spec 13): the requests the Nearzero host's router handled. Instance administrators
 * see every workspace's; anyone else who may see Analytics (owners and admins, and members with
 * "See Analytics") sees only the requests to their own services' hostnames, and every total,
 * chart, busiest host and country counts only those (spec 32.13). Recording is on by default;
 * turning it on or off recreates the router in the background; a cleanup schedule keeps the
 * newest 10,000 requests; "Delete all request logs" empties the log and is audited: those three
 * are the install's, so for instance administrators only. Requests to apps on other servers are
 * not counted yet.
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

async function settingsView(db: Db): Promise<AnalyticsSettings> {
  const row = await settingsRow(db);
  const iso = (value: Date | null) => (value ? new Date(value).toISOString() : null);
  return {
    enabled: row.enabled,
    cleanupCron: row.cleanup_cron,
    cleanupText: describeTaskSchedule(row.cleanup_cron),
    timeZone: await serverTimeZone(db, null),
    nextCleanupAt: iso(row.next_cleanup_at),
    lastCleanupAt: iso(row.last_cleanup_at),
    lastCleanupError: row.last_cleanup_error,
    appliedAt: iso(row.applied_at),
    applyError: row.apply_error,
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
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  sort: z.enum(["time-desc", "time-asc"]).default("time-desc"),
});

const SERVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
}

/**
 * Names the services requests went to (spec 32.33). Someone who isn't an instance administrator
 * gets names only for services they can see ("Another service" otherwise); a service that is
 * gone is a "Removed service".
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
    ])
    .where("s.id", "in", unique)
    .execute();
  for (const row of rows) {
    const here = row.workspace_id === actor.workspace.id;
    const visible =
      actor.isInstanceAdmin ||
      (here &&
        actor.access.can("service.see", {
          kind: "service",
          id: row.id,
          projectId: row.project_id,
          environmentId: row.environment_id,
        }));
    views.set(
      row.id,
      visible
        ? {
            id: row.id,
            name: row.name,
            project: row.project,
            environment: row.environment,
            projectId: here ? row.project_id : null,
            environmentId: here ? row.environment_id : null,
          }
        : {
            id: row.id,
            name: ANALYTICS_MESSAGES.otherService,
            project: null,
            environment: null,
            projectId: null,
            environmentId: null,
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
    .select(["h.host", "s.id", "s.project_id", "s.environment_id"])
    .where("h.workspace_id", "=", actor.workspace.id)
    .execute();
  return new Set(
    rows
      .filter((row) =>
        actor.access.can("service.see", {
          kind: "service",
          id: row.id,
          projectId: row.project_id,
          environmentId: row.environment_id,
        }),
      )
      .map((row) => row.host.toLowerCase()),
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
    const service = parsed.error.issues.some((issue) => issue.path[0] === "service");
    throw new AppError(
      "invalid_request",
      country
        ? "That isn't a country the filter knows. Pick one from the list."
        : service
          ? ANALYTICS_MESSAGES.unknownService
          : "Check the filters and try again.",
      country
        ? { fields: { country: "Pick a country from the list." } }
        : service
          ? { fields: { service: "Pick a service from the list." } }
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
  const settings = await settingsView(services.db);
  const reader = readerFor(HOST_TARGET);
  let readError: string | null = null;
  if (services.runners.isOnline(HOST_TARGET)) {
    try {
      await reader.sync(services.runners);
    } catch (error) {
      readError = reasonOf(error);
    }
  } else {
    readError = ANALYTICS_MESSAGES.runnerAway;
  }
  // Each request's country, saved when it was recorded; any the recorder hasn't reached yet
  // are recorded now (spec 32.20).
  try {
    await reader.fillCountries(countryResolver(services));
  } catch (error) {
    services.log.warn("couldn't read the countries of requests", { error });
  }
  // The console's own requests are never counted (spec 13.1, R3-26), and someone who isn't an
  // instance administrator sees only the requests to their own services (32.13).
  const consoleHost = await consoleHostname(services);
  const hosts = await analyticsHosts(services, actor);
  const entries = hosts
    ? reader.entries().filter((entry) => hosts.has(entry.host.toLowerCase()))
    : reader.entries();
  const manage = actor.access.can("analytics.manage");
  const summary = summarize(entries, {
    from: window.from,
    to: window.to,
    ...(query.q ? { search: query.q } : {}),
    statuses: query.status,
    ...(query.country ? { country: query.country } : {}),
    ...(query.service ? { service: query.service } : {}),
    excludeHosts: consoleHost ? [consoleHost.toLowerCase()] : [],
  });
  const ordered = query.sort === "time-asc" ? [...summary.entries].reverse() : summary.entries;
  const total = ordered.length;
  const pages = Math.max(1, Math.ceil(total / ANALYTICS_PAGE_SIZE));
  const page = Math.min(query.page, pages);
  const rows = ordered.slice((page - 1) * ANALYTICS_PAGE_SIZE, page * ANALYTICS_PAGE_SIZE);
  // The service picked stays in the filter even with no requests in the range.
  const named = await serviceViews(services, actor, [
    ...summary.serviceChoices.flatMap((item) => (item.serviceId ? [item.serviceId] : [])),
    ...rows.flatMap((entry) => (entry.serviceId ? [entry.serviceId] : [])),
    ...(query.service && query.service !== NO_SERVICE ? [query.service] : []),
  ]);
  const serviceOf = (id: string | null) => (id ? (named.get(id) ?? null) : null);
  return {
    /** When the log was read for this answer: the page's "Last refreshed" (spec 32.33). */
    readAt: new Date(now).toISOString(),
    recording: {
      enabled: settings.enabled,
      message: settings.enabled ? ANALYTICS_MESSAGES.recording : ANALYTICS_MESSAGES.off,
      runnerOnline: services.runners.isOnline(HOST_TARGET),
    },
    settings,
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
    countryTable: countryTableInfo(services.log),
    table: {
      entries: rows.map((entry) => ({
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
        fields: entry.fields,
      })),
      page,
      pages,
      pageSize: ANALYTICS_PAGE_SIZE,
      total,
      rangeText: pageRangeText(page, ANALYTICS_PAGE_SIZE, total),
      sort: query.sort,
    },
    // The log file itself is the install's: its size is told only to those who manage it.
    source: {
      sizeBytes: manage ? reader.sizeBytes : null,
      limited: reader.limited,
      error: readError,
    },
    note: ANALYTICS_MESSAGES.otherServers,
  };
}

export async function analyticsSettings(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<AnalyticsSettings> {
  await requireAnalyticsSettings(actor);
  return settingsView(services.db);
}

/** Tells the host's runner whether its router logs requests. */
export async function applyLogging(services: ControlServices, enabled: boolean): Promise<boolean> {
  if (!services.runners.isOnline(HOST_TARGET)) return false;
  try {
    await services.runners.command(
      HOST_TARGET,
      "access-log.configure",
      { enabled },
      { timeoutMs: 30_000 },
    );
    await services.db
      .updateTable("analytics_setting")
      .set({ applied_at: sql<Date>`now()`, apply_error: null })
      .execute();
    return true;
  } catch (error) {
    await services.db
      .updateTable("analytics_setting")
      .set({ apply_error: reasonOf(error) })
      .execute();
    return false;
  }
}

/** When the host's runner connects it gets the setting (that is how "on by default" applies). */
export async function onHostRunnerReady(services: ControlServices): Promise<void> {
  const row = await settingsRow(services.db);
  await applyLogging(services, row.enabled);
  await scheduleCleanup(services.db).catch(() => {});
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
        applied_at: null,
      })
      .execute();
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: request.enabled ? "analytics.logging-on" : "analytics.logging-off",
      workspaceId: null,
      target: { kind: "host", id: HOST_TARGET },
    });
    // The router restarts in the background (spec 13.1); the runner answers at once.
    void applyLogging(services, request.enabled);
    message = request.enabled ? ANALYTICS_MESSAGES.turnedOn : ANALYTICS_MESSAGES.turnedOff;
  }
  return { settings: await settingsView(services.db), message };
}

/** "Delete all request logs" (spec 13.1): audited. */
export async function deleteAllRequests(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<{ message: string }> {
  await requireAnalyticsSettings(actor);
  if (!services.runners.isOnline(HOST_TARGET))
    throw new AppError("unavailable", ANALYTICS_MESSAGES.runnerAway);
  await services.runners.command(HOST_TARGET, "access-log.clear", {}, { timeoutMs: 60_000 });
  readerFor(HOST_TARGET).reset();
  await forgetCountries(services.db);
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "analytics.request-logs-deleted",
    workspaceId: null,
    target: { kind: "host", id: HOST_TARGET },
  });
  return { message: ANALYTICS_MESSAGES.deleted };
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
    // The recorder reads to the end first, so its place moves with the cut (spec 32.20).
    await recordCountries(services).catch(() => {});
    const result = (await services.runners.command(
      HOST_TARGET,
      "access-log.trim",
      { keepLines: ACCESS_LOG_KEEP_LINES },
      { timeoutMs: 5 * 60_000 },
    )) as { kept: number; removedBytes: number };
    readerFor(HOST_TARGET).reset();
    await movedByCleanup(services.db, result.removedBytes);
    await services.db
      .updateTable("analytics_setting")
      .set({ last_cleanup_at: sql<Date>`now()`, last_cleanup_error: null })
      .execute();
    log.info("request log cleaned up", result);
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
