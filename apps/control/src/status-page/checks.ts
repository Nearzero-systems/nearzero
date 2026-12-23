import { lookup } from "node:dns/promises";
import {
  answeredCause,
  NEARZERO_LABELS,
  STATUS_CAUSES,
  STATUS_CHECK_EVERY_MS,
  STATUS_CHECK_TIMEOUT_MS,
  STATUS_DAYS,
  STATUS_NOTIFICATION_EVENT,
  type StatusState,
  statusCheckAgent,
  VERSION,
} from "@nearzero/shared";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import { deployedAmong } from "../deploys/pending.ts";
import { certificateValidUntil, loadSnapshots } from "../domains/certificates.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import { type Logger, silentLogger } from "../log.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";
import { statusCheckMark } from "./mark.ts";
import "./tables.ts";

/**
 * The status page's checks (spec 47.4): every minute, each service on a status page is asked
 * whether it's up. A service with an address gets a GET to its first address with HTTPS (or its
 * first address); one without is judged by what its server's runner last reported. Downtime
 * starts on the second down check in a row, from the first one's time, and ends at the first up
 * check; a minute with no data leaves it as it was.
 */

export const STATUS_CHECKS_JOB = "status.checks";

/** How the checks run; tests shorten them. */
export const statusChecks = {
  everyMs: STATUS_CHECK_EVERY_MS,
  timeoutMs: STATUS_CHECK_TIMEOUT_MS,
  /** Address checks in flight at once. */
  concurrency: 16,
  /** No check for this long is a gap with no data (the control plane was down). */
  missedMs: 3 * STATUS_CHECK_EVERY_MS,
};

const DAY_MS = 24 * 60 * 60_000;

export type CheckTarget =
  | { kind: "address"; url: string; server: string }
  | { kind: "runner"; server: string }
  | { kind: "none" };

export interface CheckResult {
  state: StatusState;
  cause: string | null;
}

interface ServiceRow {
  id: string;
  kind: string;
  server_id: string | null;
  status: string;
}

/**
 * What each service is checked by (47.4): its first address with HTTPS, else its first address;
 * with none, its server's runner. A service no deploy of which has succeeded yet has nothing to
 * check: it isn't down while its first deploy runs, or after that one failed.
 */
export async function checkTargets(
  services: Pick<ControlServices, "db" | "runners" | "log">,
  rows: readonly ServiceRow[],
): Promise<Map<string, CheckTarget>> {
  const out = new Map<string, CheckTarget>();
  if (rows.length === 0) return out;
  const hostnames = await services.db
    .selectFrom("hostname")
    .select(["service_id", "host", "path", "target"])
    .where(
      "service_id",
      "in",
      rows.map((row) => row.id),
    )
    .orderBy("created_at")
    .orderBy("host")
    .execute();
  const snapshots = await loadSnapshots(
    services as ControlServices,
    hostnames.map((row) => row.target),
  );
  const secured = (host: string, target: string) =>
    certificateValidUntil(snapshots.get(target)?.status, host) !== null;
  const deployed = await deployedAmong(
    services.db,
    rows.filter((row) => row.status !== "idle").map((row) => row.id),
  );
  const everRan = (row: ServiceRow) =>
    row.status === "running" || row.status === "stopped" || deployed.has(row.id);
  for (const row of rows) {
    if (!everRan(row)) {
      out.set(row.id, { kind: "none" });
      continue;
    }
    const own = hostnames.filter((item) => item.service_id === row.id);
    const chosen = own.find((item) => secured(item.host, item.target)) ?? own[0];
    if (chosen) {
      const path = chosen.path && chosen.path !== "/" ? chosen.path : "";
      out.set(row.id, {
        kind: "address",
        url: `https://${chosen.host}${path}`,
        server: chosen.target,
      });
      continue;
    }
    out.set(row.id, { kind: "runner", server: row.server_id ?? HOST_TARGET });
  }
  return out;
}

/** "Checks https://shop.example.com" or "Checks that its containers run" (47.3). */
export function checkText(target: CheckTarget | undefined): string {
  if (!target || target.kind === "none") return "Checked once it's deployed";
  return target.kind === "address" ? `Checks ${target.url}` : "Checks that its containers run";
}

export type ProbeOutcome = { answered: true; status: number } | { answered: false; cause: string };

function errorCode(error: unknown): string {
  const seen = new Set<unknown>();
  let current: unknown = error;
  const parts: string[] = [];
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const item = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    for (const value of [item.code, item.name, item.message]) {
      if (typeof value === "string") parts.push(value);
    }
    current = item.cause;
  }
  return parts.join(" ");
}

/** Why an address gave no answer, in the page's words. */
export function noAnswerCause(error: unknown): string {
  const code = errorCode(error);
  if (/TimeoutError|AbortError|timed? ?out|ETIMEDOUT/i.test(code)) return STATUS_CAUSES.timeout;
  // Before the name: a certificate for another name lists its names as "DNS:other.example.com".
  if (
    /CERT|certificate|SSL|TLS|self.signed|ALTNAME|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/i.test(code)
  ) {
    return STATUS_CAUSES.certificate;
  }
  if (/ECONNREFUSED|ConnectionRefused|connection refused/i.test(code)) return STATUS_CAUSES.refused;
  if (/ENOTFOUND|EAI_AGAIN|EAI_NONAME|DNS|getaddrinfo|resolve|lookup/i.test(code)) {
    return STATUS_CAUSES.dns;
  }
  return STATUS_CAUSES.unreachable;
}

/**
 * Whether a host's name doesn't resolve. Bun's fetch reports that as a refused connection, so a
 * refused one is looked up before the page says why.
 */
async function unresolved(host: string): Promise<boolean> {
  const late = Bun.sleep(3_000).then(() => false);
  const asked = lookup(host.replace(/^\[|\]$/g, "")).then(
    () => false,
    (error: { code?: unknown }) => error.code === "ENOTFOUND" || error.code === "EAI_NONAME",
  );
  return Promise.race([asked, late]);
}

/**
 * One address check: a GET that waits at most 10 seconds and doesn't follow redirects. `mark` is
 * the host's own (mark.ts).
 */
export async function probe(
  url: string,
  mark: string,
  timeoutMs = statusChecks.timeoutMs,
): Promise<ProbeOutcome> {
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "user-agent": statusCheckAgent(VERSION, mark),
        accept: "*/*",
      },
    });
    await response.body?.cancel().catch(() => {});
    return { answered: true, status: response.status };
  } catch (error) {
    const cause = noAnswerCause(error);
    return {
      answered: false,
      cause:
        cause === STATUS_CAUSES.refused && (await unresolved(new URL(url).hostname))
          ? STATUS_CAUSES.dns
          : cause,
    };
  }
}

export function probeResult(outcome: ProbeOutcome): CheckResult {
  if (!outcome.answered) return { state: "down", cause: outcome.cause };
  return outcome.status >= 500
    ? { state: "down", cause: answeredCause(outcome.status) }
    : { state: "up", cause: null };
}

/**
 * A service with no address, by what its runner last reported (47.4). A Compose stack is down
 * when any of its containers stopped with an error, as its deploy counts it: one that ran to its
 * end (a migration, exit code 0) is done.
 */
export function runnerResult(
  runners: Pick<ControlServices["runners"], "isOnline" | "state">,
  serviceId: string,
  server: string,
  kind = "application",
): CheckResult {
  if (!runners.isOnline(server)) return { state: "nodata", cause: null };
  const state = runners.state(server);
  if (!state) return { state: "nodata", cause: null };
  const containers = state.containers.filter(
    (item) => item.labels[NEARZERO_LABELS.service] === serviceId,
  );
  const running = containers.filter((item) => item.state === "running");
  const crashing = containers.some(
    (item) =>
      item.state === "restarting" ||
      (kind === "compose" &&
        (item.state === "dead" ||
          (item.state === "exited" && !/^Exited \(0\)/i.test(item.status)))),
  );
  if (running.length === 0 || crashing) return { state: "down", cause: STATUS_CAUSES.notRunning };
  if (running.some((item) => /\(unhealthy\)/i.test(item.status))) {
    return { state: "down", cause: STATUS_CAUSES.unhealthy };
  }
  return { state: "up", cause: null };
}

async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

interface CheckedRow {
  service_id: string;
  workspace_id: string;
  label: string | null;
  state: StatusState;
  cause: string | null;
  down_streak: number;
  first_down_at: Date | null;
  first_down_cause: string | null;
  open_downtime_id: string | null;
  first_checked_at: Date | null;
  last_checked_at: Date | null;
  gap_from: Date | null;
}

export interface ChecksOutcome {
  results: Map<string, CheckResult>;
  /** Every address check failed without an answer, across servers: no data this minute. */
  assumedOwnFailure: boolean;
}

/** This minute's results for every service on a status page, before they are recorded. */
export async function checkAll(
  services: Pick<ControlServices, "db" | "runners" | "log" | "secrets">,
  rows: readonly ServiceRow[],
  options: { probe?: (url: string) => Promise<ProbeOutcome> } = {},
): Promise<ChecksOutcome> {
  const targets = await checkTargets(services, rows);
  const results = new Map<string, CheckResult>();
  const addressed: { id: string; url: string; server: string }[] = [];
  for (const row of rows) {
    const target = targets.get(row.id);
    if (!target || target.kind === "none") results.set(row.id, { state: "nodata", cause: null });
    else if (target.kind === "runner") {
      results.set(row.id, runnerResult(services.runners, row.id, target.server, row.kind));
    } else addressed.push({ id: row.id, url: target.url, server: target.server });
  }
  const ask =
    options.probe ??
    ((url: string) => probe(url, statusCheckMark(services, new URL(url).hostname)));
  const outcomes = await inBatches(addressed, statusChecks.concurrency, (item) => ask(item.url));
  // When every address went unanswered, and they are on more than one server, Nearzero's own
  // connection most likely failed, not every app at once: the minute has no data. On a single
  // server, that server is down.
  const servers = new Set(addressed.map((item) => item.server));
  const assumedOwnFailure =
    addressed.length > 0 && servers.size > 1 && outcomes.every((outcome) => !outcome.answered);
  addressed.forEach((item, index) => {
    const outcome = outcomes[index] as ProbeOutcome;
    results.set(
      item.id,
      assumedOwnFailure ? { state: "nodata", cause: null } : probeResult(outcome),
    );
  });
  return { results, assumedOwnFailure };
}

interface Notice {
  workspaceId: string;
  serviceId: string;
  downtimeId: string;
  state: "down" | "up";
  cause: string;
  startedAt: Date;
  endedAt: Date | null;
}

/** Records one service's result: its state, gaps and downtime. Returns the notice to send. */
export async function recordResult(
  db: Db,
  row: CheckedRow,
  result: CheckResult,
  now: Date,
): Promise<Notice | null> {
  const id = row.service_id;
  const missed =
    row.last_checked_at !== null &&
    now.getTime() - row.last_checked_at.getTime() > statusChecks.missedMs;
  // Minutes nobody checked (the control plane was down) have no data.
  if (row.first_checked_at && row.last_checked_at && !row.gap_from && missed) {
    await db
      .insertInto("status_gap")
      .values({
        service_id: id,
        started_at: new Date(row.last_checked_at.getTime() + statusChecks.everyMs),
        ended_at: now,
      })
      .execute();
  }
  if (result.state === "nodata") {
    // Before the first real answer there's nothing to keep a gap in.
    if (row.first_checked_at && !row.gap_from) {
      await db.insertInto("status_gap").values({ service_id: id, started_at: now }).execute();
    }
    await db
      .updateTable("status_page_service")
      .set({
        state: "nodata",
        cause: null,
        last_checked_at: now,
        gap_from: row.first_checked_at ? (row.gap_from ?? now) : null,
        // Two downs with no data between them aren't two in a row.
        ...(row.open_downtime_id
          ? {}
          : { down_streak: 0, first_down_at: null, first_down_cause: null }),
      })
      .where("service_id", "=", id)
      .execute();
    return null;
  }
  if (row.gap_from) {
    await db
      .updateTable("status_gap")
      .set({ ended_at: now })
      .where("service_id", "=", id)
      .where("ended_at", "is", null)
      .execute();
  }
  const base = {
    last_checked_at: now,
    first_checked_at: row.first_checked_at ?? now,
    gap_from: null,
  };
  if (result.state === "up") {
    let notice: Notice | null = null;
    if (row.open_downtime_id) {
      const ended = await db
        .updateTable("status_downtime")
        .set({ ended_at: now })
        .where("id", "=", row.open_downtime_id)
        .where("ended_at", "is", null)
        .returning(["id", "started_at", "cause"])
        .executeTakeFirst();
      if (ended) {
        notice = {
          workspaceId: row.workspace_id,
          serviceId: id,
          downtimeId: ended.id,
          state: "up",
          cause: ended.cause,
          startedAt: ended.started_at,
          endedAt: now,
        };
      }
    }
    await db
      .updateTable("status_page_service")
      .set({
        ...base,
        state: "up",
        cause: null,
        down_streak: 0,
        first_down_at: null,
        first_down_cause: null,
        open_downtime_id: null,
      })
      .where("service_id", "=", id)
      .execute();
    return notice;
  }
  // Down.
  const cause = result.cause ?? STATUS_CAUSES.unreachable;
  if (row.open_downtime_id) {
    await db
      .updateTable("status_page_service")
      .set({
        ...base,
        state: "down",
        // No data in between took the cause off the page: it is the downtime's again.
        cause: row.first_down_cause ?? cause,
        down_streak: row.down_streak + 1,
      })
      .where("service_id", "=", id)
      .execute();
    return null;
  }
  const streak = (missed ? 0 : row.down_streak) + 1;
  const firstAt = streak === 1 || !row.first_down_at ? now : row.first_down_at;
  const firstCause = streak === 1 || !row.first_down_cause ? cause : row.first_down_cause;
  if (streak < 2) {
    // One slow answer isn't downtime: the page keeps what it showed.
    await db
      .updateTable("status_page_service")
      .set({
        ...base,
        state: row.state,
        down_streak: streak,
        first_down_at: firstAt,
        first_down_cause: firstCause,
      })
      .where("service_id", "=", id)
      .execute();
    return null;
  }
  const opened = await db
    .insertInto("status_downtime")
    .values({ service_id: id, started_at: firstAt, cause: firstCause })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("status_page_service")
    .set({
      ...base,
      state: "down",
      cause: firstCause,
      down_streak: streak,
      first_down_at: firstAt,
      first_down_cause: firstCause,
      open_downtime_id: opened.id,
    })
    .where("service_id", "=", id)
    .execute();
  return {
    workspaceId: row.workspace_id,
    serviceId: id,
    downtimeId: opened.id,
    state: "down",
    cause: firstCause,
    startedAt: firstAt,
    endedAt: null,
  };
}

/** The status page's address for a notification, when it's published. */
async function pageUrls(
  services: Pick<ControlServices, "db" | "consoleUrl">,
  workspaceIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (workspaceIds.length === 0) return out;
  const pages = await services.db
    .selectFrom("status_page")
    .select(["workspace_id", "slug", "published"])
    .where("workspace_id", "in", [...new Set(workspaceIds)])
    .execute();
  const base = services.consoleUrl()?.replace(/\/+$/, "") ?? null;
  for (const page of pages) {
    if (page.published && base) out.set(page.workspace_id, `${base}/status/${page.slug}`);
  }
  return out;
}

async function sendNotices(
  services: Pick<ControlServices, "db" | "consoleUrl">,
  notices: readonly Notice[],
  log: Logger,
): Promise<void> {
  if (notices.length === 0) return;
  const urls = await pageUrls(
    services,
    notices.map((notice) => notice.workspaceId),
  );
  const rows = await services.db
    .selectFrom("service as s")
    .innerJoin("project as p", "p.id", "s.project_id")
    .innerJoin("environment as e", "e.id", "s.environment_id")
    .select(["s.id", "s.name", "s.kind", "p.name as project", "e.name as environment"])
    .where(
      "s.id",
      "in",
      notices.map((notice) => notice.serviceId),
    )
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const notice of notices) {
    const service = byId.get(notice.serviceId);
    if (!service) continue;
    try {
      await services.db
        .insertInto("notification_outbox")
        .values({
          workspace_id: notice.workspaceId,
          event: STATUS_NOTIFICATION_EVENT,
          dedupe_key: `downtime:${notice.downtimeId}:${notice.state}`,
          payload: JSON.stringify({
            service: { id: service.id, name: service.name, kind: service.kind },
            project: service.project,
            environment: service.environment,
            state: notice.state,
            cause: notice.cause,
            startedAt: notice.startedAt.toISOString(),
            ...(notice.endedAt
              ? {
                  endedAt: notice.endedAt.toISOString(),
                  durationMs: notice.endedAt.getTime() - notice.startedAt.getTime(),
                }
              : {}),
            ...(urls.get(notice.workspaceId)
              ? { statusPageUrl: urls.get(notice.workspaceId) }
              : {}),
          }),
        })
        .onConflict((conflict) => conflict.column("dedupe_key").doNothing())
        .execute();
    } catch (error) {
      // A lost notification never stops the checks.
      log.warn("couldn't record the downtime notification", {
        serviceId: notice.serviceId,
        error,
      });
    }
  }
}

/** One minute's checks, recorded. */
export async function runStatusChecks(
  services: Pick<ControlServices, "db" | "runners" | "log" | "secrets" | "consoleUrl">,
  options: { now?: Date; probe?: (url: string) => Promise<ProbeOutcome> } = {},
): Promise<{ checked: number; notices: number; assumedOwnFailure: boolean }> {
  const { db } = services;
  const rows = await db
    .selectFrom("status_page_service as sps")
    .innerJoin("service as s", "s.id", "sps.service_id")
    .select([
      "sps.service_id",
      "sps.workspace_id",
      "sps.label",
      "sps.state",
      "sps.cause",
      "sps.down_streak",
      "sps.first_down_at",
      "sps.first_down_cause",
      "sps.open_downtime_id",
      "sps.first_checked_at",
      "sps.last_checked_at",
      "sps.gap_from",
      "s.kind",
      "s.server_id",
      "s.status",
    ])
    .where("s.deleting_run_id", "is", null)
    .execute();
  const outcome = await checkAll(
    services,
    rows.map((row) => ({
      id: row.service_id,
      kind: row.kind,
      server_id: row.server_id,
      status: row.status,
    })),
    options.probe ? { probe: options.probe } : {},
  );
  const now = options.now ?? new Date();
  const notices: Notice[] = [];
  for (const row of rows) {
    const result = outcome.results.get(row.service_id) ?? { state: "nodata", cause: null };
    try {
      const notice = await recordResult(db, row as CheckedRow, result, now);
      if (notice) notices.push(notice);
    } catch (error) {
      services.log.warn("couldn't record a status check", { serviceId: row.service_id, error });
    }
  }
  await sendNotices(services, notices, services.log ?? silentLogger);
  // Downtime and gaps are kept for 90 days (47.4).
  const cutoff = new Date(now.getTime() - (STATUS_DAYS + 1) * DAY_MS);
  await db.deleteFrom("status_downtime").where("ended_at", "<", cutoff).execute();
  await db.deleteFrom("status_gap").where("ended_at", "<", cutoff).execute();
  return {
    checked: rows.length,
    notices: notices.length,
    assumedOwnFailure: outcome.assumedOwnFailure,
  };
}

export function statusChecksJob(services: ControlServices) {
  return defineJob({
    kind: STATUS_CHECKS_JOB,
    payload: z.object({}),
    maxAttempts: 2,
    lane: "schedule",
    async run(_payload, { db, log }) {
      try {
        const result = await runStatusChecks(services);
        if (result.notices > 0) log.info("status checks", result);
      } finally {
        await scheduleStatusChecks(db, statusChecks.everyMs);
      }
    },
  });
}

export async function scheduleStatusChecks(db: Db, delayMs = 0): Promise<void> {
  const due = new Date(Date.now() + delayMs);
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: STATUS_CHECKS_JOB,
    payload: {},
    maxAttempts: 2,
    delayMs,
    idempotencyKey: `status-checks:${due.toISOString().slice(0, 16)}`,
  });
}
