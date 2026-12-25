import { AppError, NEARZERO_LABELS } from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import { type Logger, silentLogger } from "../log.ts";
import { emitDeployEvent } from "../notifications/emit.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";
import { requestDeploy } from "./queue.ts";

/**
 * Apps that turn unhealthy after their deploy (31b G2-06; spec 06 6.5, 23.1). Docker only reports
 * a failing health check; nothing restarts the container. Once a minute this looks at what every
 * server's runner last reported: an app's live container that stays "unhealthy" for a minute is
 * replaced with a fresh one by a Reload, whose log says which container and why, and the new
 * container's Logs tab starts with a line saying when and why (spec 32.15). One that keeps
 * failing (three replacements within an hour) is left running and reported instead, as a failed
 * deployment on the service's page and in the "Deploy failed" notification, never restarted
 * forever in silence.
 */

export const HEALTH_WATCH_JOB = "deploys.health-watch";
export const HEALTH_RELOAD_TITLE = "Health check failing: replaced with a fresh container";
export const HEALTH_REPORT_TITLE = "Health check still failing after replacements";
export const HEALTH_RELOAD_LINE =
  "The running container kept failing its health check, so Nearzero replaces it with a fresh one.";

/** How long a container has been failing, in words ("2 minutes", "45 seconds"). */
function durationWords(ms: number): string {
  if (ms < 60_000) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    return seconds === 1 ? "1 second" : `${seconds} seconds`;
  }
  const minutes = Math.floor(ms / 60_000);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/**
 * Why the health watch replaces a container (spec 32.15): which one, and how long it failed.
 * Saved with the Reload it asks for, so its deploy log and the Logs tab say the same.
 */
export function replacementReason(container: string, unhealthyMs: number): string {
  return `The container ${container} kept failing its health check for ${durationWords(unhealthyMs)}.`;
}

/** The deploy log's line for a replacement: the saved reason, or the general words. */
export function healthReloadLine(reason: string | null): string {
  return reason ? `${reason} Nearzero replaces it with a fresh one.` : HEALTH_RELOAD_LINE;
}

/**
 * The line the Logs tab shows first for a container the health watch put in place of an
 * unhealthy one (spec 32.15, 31b G2-06): when Nearzero replaced it, as a Docker log line's time,
 * and why, in the deploy log's words. Null for any other container.
 */
export async function replacementNote(
  db: Db,
  serviceId: string,
  deploymentId: string | null | undefined,
): Promise<{ at: Date; line: string } | null> {
  if (!deploymentId || !/^[0-9a-f-]{36}$/.test(deploymentId)) return null;
  const row = await db
    .selectFrom("deployment")
    .select(["title", "reason", "created_at", "started_at"])
    .where("id", "=", deploymentId)
    .where("service_id", "=", serviceId)
    .executeTakeFirst();
  if (!row || row.title !== HEALTH_RELOAD_TITLE) return null;
  const at = new Date(row.started_at ?? row.created_at);
  const why = row.reason ?? "The previous container kept failing its health check.";
  return {
    at,
    line: `${at.toISOString()} Nearzero replaced the previous container with this one. ${why}`,
  };
}

/** How the watch decides; tests shorten them. */
export const healthWatch = {
  /** How long a container must stay unhealthy before it is replaced. */
  graceMs: 60_000,
  /** Replacements within this window that count toward giving up. */
  windowMs: 60 * 60_000,
  maxReplacements: 3,
  everyMs: 60_000,
};

/** When each container was first seen unhealthy (one control plane per install). */
const unhealthySince = new Map<string, number>();

/** Docker's status words for a container failing its health check: "Up 2 hours (unhealthy)". */
export function reportsUnhealthy(status: string): boolean {
  return /\(unhealthy\)/i.test(status);
}

/**
 * One unhealthy app past its grace: a Reload that replaces its container, or, after three within
 * the hour, a failed deployment that reports it. Null when nothing was done (a deploy is on its
 * way, or it was reported already). Throws when the Reload is refused.
 */
async function replaceOrReport(
  db: Db,
  service: { id: string; workspace_id: string; name: string; deployment_id: string },
  container: string,
  unhealthyMs: number,
  now: number,
): Promise<"replaced" | "reported" | null> {
  // A deploy already on its way replaces it anyway.
  const open = await db
    .selectFrom("deployment")
    .select("id")
    .where("service_id", "=", service.id)
    .where("status", "in", ["queued", "building"])
    .executeTakeFirst();
  if (open) return null;
  const window = new Date(now - healthWatch.windowMs);
  const recent = await db
    .selectFrom("deployment")
    .select(["title", "status", "created_at"])
    .where("service_id", "=", service.id)
    .where("title", "in", [HEALTH_RELOAD_TITLE, HEALTH_REPORT_TITLE])
    .where("created_at", ">", window)
    .execute();
  const replacements = recent.filter((row) => row.title === HEALTH_RELOAD_TITLE).length;
  if (replacements < healthWatch.maxReplacements) {
    await requestDeploy(db, {
      serviceId: service.id,
      workspaceId: service.workspace_id,
      trigger: "reload",
      requestedBy: null,
      title: HEALTH_RELOAD_TITLE,
      reason: replacementReason(container, unhealthyMs),
    });
    return "replaced";
  }
  // Given up: said once, until the container changes or the window passes.
  if (recent.some((row) => row.title === HEALTH_REPORT_TITLE)) return null;
  // Recorded as a failed deployment, never run: the service's page and "Deploy failed" say so.
  const report = await db
    .insertInto("deployment")
    .columns([
      "workspace_id",
      "service_id",
      "project_id",
      "environment_id",
      "service_kind",
      "service_name",
      "app_name",
      "project_name",
      "environment_name",
      "server_id",
      "server_name",
      "trigger",
      "title",
      "status",
      "error",
      "builds",
      "finished_at",
    ])
    .expression((eb) =>
      eb
        .selectFrom("deployment")
        .select([
          "workspace_id",
          "service_id",
          "project_id",
          "environment_id",
          "service_kind",
          "service_name",
          "app_name",
          "project_name",
          "environment_name",
          "server_id",
          "server_name",
          sql<string>`'reload'`.as("trigger"),
          sql<string>`${HEALTH_REPORT_TITLE}`.as("title"),
          sql<string>`'failed'`.as("status"),
          sql<string>`${`${service.name} keeps failing its health check: Nearzero replaced its container ${replacements} times in the last hour, and the new one failed too. It is left running as it is. Check its runtime logs, fix the app or its health check, then deploy again.`}`.as(
            "error",
          ),
          sql<boolean>`false`.as("builds"),
          sql<Date>`now()`.as("finished_at"),
        ])
        .where("id", "=", service.deployment_id),
    )
    .returning("id")
    .executeTakeFirst();
  if (report) await emitDeployEvent(db, silentLogger, report.id).catch(() => {});
  return "reported";
}

export async function watchHealth(
  services: Pick<ControlServices, "db" | "runners"> & { log?: Logger },
  now = Date.now(),
): Promise<{ replaced: string[]; reported: string[] }> {
  const { db } = services;
  const live = await db
    .selectFrom("service as s")
    .innerJoin("deployment as d", "d.service_id", "s.id")
    .select(["s.id", "s.workspace_id", "s.server_id", "s.name", "d.id as deployment_id"])
    .where("s.kind", "=", "application")
    .where("s.deleting_run_id", "is", null)
    // A pull request preview is the pull request's to fix: no replacements, no alerts (33.1).
    .where("s.preview_of", "is", null)
    .where("d.status", "=", "active")
    .execute();
  const replaced: string[] = [];
  const reported: string[] = [];
  const seen = new Set<string>();
  // A server that restarts has its services looked after already (spec 46.7).
  const restarting = new Set(
    (
      await db
        .selectFrom("server_restart")
        .select("target")
        .where("state", "=", "running")
        .execute()
    ).map((row) => row.target),
  );
  for (const service of live) {
    if (restarting.has(service.server_id ?? HOST_TARGET)) continue;
    const state = services.runners.state(service.server_id ?? HOST_TARGET);
    const container = state?.containers.find(
      (item) =>
        item.labels[NEARZERO_LABELS.service] === service.id &&
        item.labels[NEARZERO_LABELS.deployment] === service.deployment_id,
    );
    if (!container || !reportsUnhealthy(container.status)) continue;
    seen.add(container.id);
    const since = unhealthySince.get(container.id) ?? now;
    unhealthySince.set(container.id, since);
    if (now - since < healthWatch.graceMs) continue;
    // One service the watch can't handle (a Reload refused because its server is being deleted,
    // say) doesn't stop the tick: it is skipped, its container stays counted as failing so the
    // next tick tries again, and the others are still watched (spec 32.29b).
    try {
      const outcome = await replaceOrReport(db, service, container.name, now - since, now);
      if (outcome === "replaced") {
        unhealthySince.delete(container.id);
        replaced.push(service.id);
      }
      if (outcome === "reported") reported.push(service.id);
    } catch (error) {
      const refused = error instanceof AppError;
      (services.log ?? silentLogger)[refused ? "info" : "warn"](
        refused
          ? "the health watch's Reload of a service was refused; trying again next time"
          : "the health watch couldn't handle a service; trying again next time",
        { serviceId: service.id, error },
      );
    }
  }
  // Containers that recovered or went away start over.
  for (const id of unhealthySince.keys()) if (!seen.has(id)) unhealthySince.delete(id);
  return { replaced, reported };
}

export function healthWatchJob(services: ControlServices) {
  return defineJob({
    kind: HEALTH_WATCH_JOB,
    payload: z.object({}),
    maxAttempts: 2,
    lane: "schedule",
    async run(_payload, { db, log }) {
      try {
        const result = await watchHealth(services);
        if (result.replaced.length > 0 || result.reported.length > 0) {
          log.info("health watch", result);
        }
      } finally {
        await scheduleHealthWatch(db, healthWatch.everyMs);
      }
    },
  });
}

export async function scheduleHealthWatch(db: Db, delayMs = 0): Promise<void> {
  const due = new Date(Date.now() + delayMs);
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: HEALTH_WATCH_JOB,
    payload: {},
    maxAttempts: 2,
    delayMs,
    idempotencyKey: `health-watch:${due.toISOString().slice(0, 16)}`,
  });
}
