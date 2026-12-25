import {
  AppError,
  CLEANUP_CONTAINER_MESSAGES,
  CLEANUP_MAX_CONTAINERS,
  type CleanupContainersView,
  type CleanupContainerView,
  type ContainerState,
  cleanupRemovable,
  DOCKER_CLEANUP_EVENT,
  DOCKER_CLEANUP_OLD_RUNNER,
  DOCKER_CLEANUP_TEXT,
  type DockerCleanupView,
  formatBytes,
  localTime,
  NEARZERO_LABELS,
  stoppedContainersText,
  usableTimeZone,
  zonedInstant,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { DeferJob, defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../log.ts";
import { HOST_TARGET, RunnerCommandError } from "../runners/hub.ts";
import { HOST_NAME, resolveTarget } from "../servers/targets.ts";
import type { ControlServices } from "../services.ts";
import { firstWorkspaceId } from "../workspaces/workspaces.ts";
import { serverRestarting } from "./server-restart-state.ts";
import "../migration/tables.ts";

/**
 * The daily Docker cleanup (spec 09 9.4, 14.4, 15.3): unused images and build cache are removed
 * at 23:50 in each server's own time zone, by its runner (the `system.prune` command). On by
 * default for the Nearzero host, off for other servers, with a switch on each server's details.
 *
 * One scheduler job ticks every 5 minutes (each tick books the next with an idempotency key, so
 * several processes never double it, spec 23.2). A target whose 23:50 passed less than an hour
 * ago gets one cleanup job per local day, keyed by target and date. Each cleanup that ran writes
 * the "Docker cleanup" notification event (server, space freed) to the notification outbox.
 *
 * "Clean up now" (spec 32.41) runs the same job at once, with `manual` in place of the date: the
 * same prune, keeping what any container uses and the versions kept for rollback, waiting for
 * deploys on the machine and making them wait. It leaves the day's 23:50 run and its
 * notification as they were; the person who started it sees what it freed.
 *
 * "Clean up now" also removes the stopped containers Nearzero doesn't manage that the person
 * confirmed by name (spec 36): checked when it starts, then again by the runner, one by one,
 * just before the prune. The daily run never removes a container.
 */

export const CLEANUP_TICK_JOB = "servers.docker-cleanup-tick";
export const CLEANUP_RUN_JOB = "servers.docker-cleanup";
const TICK_MS = 5 * 60_000;
/** A cleanup missed by more than this (Nearzero was stopped) waits for the next day. */
const LATE_WINDOW_MS = 60 * 60_000;
const CLEANUP_HOUR = 23;
/** A container id as Docker gives it (the full 64 hex digits), or its short form. */
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;
const CLEANUP_MINUTE = 50;

export async function targetTimeZone(db: Db, target: string): Promise<string> {
  let query = db.selectFrom("runner").select("system").limit(1);
  query =
    target === HOST_TARGET
      ? query.where("server_id", "is", null)
      : query.where("server_id", "=", target);
  const row = await query.executeTakeFirst();
  const zone = (row?.system as { timeZone?: unknown } | null | undefined)?.timeZone;
  return usableTimeZone(typeof zone === "string" ? zone : null);
}

/** Today's 23:50 in the zone (as an instant) and the local date it belongs to. */
export function cleanupTimeOn(nowMs: number, zone: string): { dueMs: number; localDate: string } {
  const local = localTime(nowMs, zone);
  const dueMs = zonedInstant(
    {
      year: local.year,
      month: local.month,
      day: local.day,
      hour: CLEANUP_HOUR,
      minute: CLEANUP_MINUTE,
    },
    zone,
  );
  const localDate = `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
  return { dueMs, localDate };
}

/** The cleanup to run now, if its time came within the last hour. */
export function dueCleanup(nowMs: number, zone: string): { localDate: string } | null {
  // Today's 23:50, and yesterday's: after midnight the hour that began at 23:50 still runs
  // (it used to be cut to 10 minutes, B1-47).
  for (const at of [nowMs, nowMs - 12 * 3_600_000]) {
    const { dueMs, localDate } = cleanupTimeOn(at, zone);
    if (nowMs >= dueMs && nowMs - dueMs < LATE_WINDOW_MS) return { localDate };
  }
  return null;
}

/** The next 23:50 in the zone after now. */
export function nextCleanupAt(nowMs: number, zone: string): Date {
  const today = cleanupTimeOn(nowMs, zone);
  if (nowMs < today.dueMs) return new Date(today.dueMs);
  return new Date(cleanupTimeOn(today.dueMs + 12 * 3_600_000, zone).dueMs);
}

async function hostEnabled(db: Db): Promise<boolean> {
  const row = await db
    .selectFrom("docker_cleanup")
    .select("enabled")
    .where("target", "=", HOST_TARGET)
    .executeTakeFirst();
  return row?.enabled ?? true;
}

/** Every target whose cleanup is on. */
export async function enabledTargets(db: Db): Promise<string[]> {
  const servers = await db
    .selectFrom("server")
    .select("id")
    .where("docker_cleanup", "=", true)
    .where("setup_state", "=", "ready")
    .execute();
  const targets = servers.map((row) => row.id);
  if (await hostEnabled(db)) targets.unshift(HOST_TARGET);
  return targets;
}

function nextGrid(nowMs: number): Date {
  return new Date(Math.floor(nowMs / TICK_MS) * TICK_MS + TICK_MS);
}

export async function scheduleCleanupTick(db: Db, nowMs = Date.now()): Promise<void> {
  const at = nextGrid(nowMs);
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: CLEANUP_TICK_JOB,
    payload: {},
    maxAttempts: 3,
    delayMs: Math.max(0, at.getTime() - nowMs),
    idempotencyKey: `docker-cleanup-tick:${at.toISOString()}`,
  });
}

/** One tick: start the cleanups that are due, then book the next tick. */
export async function cleanupTick(db: Db, nowMs = Date.now()): Promise<number> {
  let started = 0;
  const queue = new JobQueue(db, { workerId: "scheduler" });
  for (const target of await enabledTargets(db)) {
    const due = dueCleanup(nowMs, await targetTimeZone(db, target));
    if (!due) continue;
    const done = await db
      .selectFrom("docker_cleanup")
      .select("last_local_date")
      .where("target", "=", target)
      .executeTakeFirst();
    if (done?.last_local_date === due.localDate) continue;
    const result = await queue.enqueue({
      kind: CLEANUP_RUN_JOB,
      payload: { target, localDate: due.localDate },
      maxAttempts: 3,
      idempotencyKey: `docker-cleanup:${target}:${due.localDate}`,
    });
    if (result.created) started++;
  }
  return started;
}

export const cleanupTickJob = defineJob({
  kind: CLEANUP_TICK_JOB,
  payload: z.object({}),
  maxAttempts: 3,
  lane: "schedule",
  async run(_payload, { db }) {
    try {
      await cleanupTick(db);
    } finally {
      await scheduleCleanupTick(db);
    }
  },
});

/** The workspace a server's event goes to, and the server's name; the host's goes to the first. */
export async function eventWorkspace(
  db: Db,
  target: string,
): Promise<{ id: string; name: string } | null> {
  if (target === HOST_TARGET) {
    const first = await firstWorkspaceId(db);
    return first ? { id: first, name: HOST_NAME } : null;
  }
  const row = await db
    .selectFrom("server")
    .select(["workspace_id", "name"])
    .where("id", "=", target)
    .executeTakeFirst();
  return row ? { id: row.workspace_id, name: row.name } : null;
}

/** Nearzero's own images, which the daily cleanup leaves to the per-deploy rule (33.2a). */
const KEEP_LABEL = NEARZERO_LABELS.service;

/** What the runner's prune answers. */
interface PruneAnswer {
  reclaimedBytes?: number;
  keepLabel?: unknown;
  removedContainers?: unknown;
  keptContainers?: unknown;
}

/** What the runner did with the stopped containers asked for (spec 36). */
interface ContainersOutcome {
  /** Names it removed; null when the runner didn't say (one from before 36 removes none). */
  removed: string[] | null;
  kept: { name: string; reason: string }[];
}

function containersOutcome(answer: PruneAnswer | null): ContainersOutcome {
  const removed = Array.isArray(answer?.removedContainers)
    ? answer.removedContainers.filter((name): name is string => typeof name === "string")
    : null;
  const kept = Array.isArray(answer?.keptContainers)
    ? answer.keptContainers.flatMap((item) => {
        const entry = item as { name?: unknown; reason?: unknown } | null;
        return typeof entry?.name === "string" && typeof entry.reason === "string"
          ? [{ name: entry.name, reason: entry.reason }]
          : [];
      })
    : [];
  return { removed, kept };
}

/**
 * The runner's prune, keeping Nearzero's images (spec 33.2a), after removing the stopped
 * containers asked for (spec 36), if any. A runner from before 33.2a reads past `keepLabel` and
 * prunes every unused image, versions kept for rollback included; only a newer one echoes the
 * label back, so `keptVersions` is false otherwise. One that refuses the field gets the plain
 * prune. A runner from before 36 reads past `containers` and answers without
 * `removedContainers`, so none counts as removed.
 */
async function prune(
  services: Pick<ControlServices, "runners">,
  target: string,
  containers: readonly string[],
): Promise<{
  reclaimedBytes: number;
  keptVersions: boolean;
  containers: ContainersOutcome | null;
}> {
  const send = (params: { keepLabel?: string; containers?: string[] }) =>
    services.runners.command(
      target,
      "system.prune",
      { images: "unused", buildCache: true, ...params },
      { timeoutMs: 30 * 60_000 },
    ) as Promise<PruneAnswer | null>;
  const asked = containers.length > 0 ? { containers: [...containers] } : {};
  let result: Awaited<ReturnType<typeof send>>;
  try {
    result = await send({ keepLabel: KEEP_LABEL, ...asked });
  } catch (error) {
    const refused =
      error instanceof RunnerCommandError &&
      (error.runnerCode === "invalid" || error.runnerCode === "unsupported");
    if (!refused) throw error;
    // A runner from before 33.2a: the plain prune, and no container is removed.
    result = await send({});
    return {
      reclaimedBytes: result?.reclaimedBytes ?? 0,
      keptVersions: false,
      containers: containers.length > 0 ? { removed: null, kept: [] } : null,
    };
  }
  return {
    reclaimedBytes: result?.reclaimedBytes ?? 0,
    keptVersions: result?.keepLabel === KEEP_LABEL,
    containers: containers.length > 0 ? containersOutcome(result) : null,
  };
}

/** The last run's words on the containers asked for (spec 36). */
function containersRecord(
  asked: number,
  outcome: ContainersOutcome | null,
  moveOpen: boolean,
): { removed: number | null; note: string | null } {
  if (asked === 0) return { removed: null, note: null };
  if (moveOpen) return { removed: 0, note: CLEANUP_CONTAINER_MESSAGES.moveAtRun };
  if (!outcome || outcome.removed === null) {
    return { removed: 0, note: CLEANUP_CONTAINER_MESSAGES.oldRunner };
  }
  if (outcome.kept.length === 0) return { removed: outcome.removed.length, note: null };
  const shown = outcome.kept.slice(0, 5).map((item) => `${item.name} (${item.reason})`);
  const more = outcome.kept.length - shown.length;
  return {
    removed: outcome.removed.length,
    note: `${stoppedContainersText(outcome.kept.length)} stayed: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`,
  };
}

/**
 * Runs one target's cleanup through its runner and records it: the day's run with its local
 * date, "Clean up now" (32.41) with null, which leaves the day's run due and sends nothing.
 */
export async function runCleanup(
  services: Pick<ControlServices, "db" | "runners">,
  log: Logger,
  target: string,
  localDate: string | null,
  containers: readonly string[] = [],
): Promise<{ freedBytes: number; keptVersions: boolean }> {
  const { db } = services;
  // A move from 0.1.x opened since the person confirmed: its stopped containers stay (spec 36).
  const blocked = containers.length > 0 && (await moveOpen(db));
  const result = await prune(services, target, blocked ? [] : containers);
  const freedBytes = Math.max(0, Math.round(result.reclaimedBytes ?? 0));
  const now = new Date();
  if (localDate === null) {
    const record = containersRecord(containers.length, result.containers, blocked);
    const values = {
      last_at: now,
      last_freed_bytes: freedBytes,
      last_error: null,
      last_removed_containers: record.removed,
      last_containers_note: record.note,
    };
    await db
      .insertInto("docker_cleanup")
      .values({ target, ...values })
      .onConflict((conflict) => conflict.column("target").doUpdateSet(values))
      .execute();
    log.info("docker cleanup (now) finished", {
      target,
      freedBytes,
      keptVersions: result.keptVersions,
      removedContainers: record.removed,
    });
    return { freedBytes, keptVersions: result.keptVersions };
  }
  await db
    .insertInto("docker_cleanup")
    .values({
      target,
      last_local_date: localDate,
      last_at: now,
      last_freed_bytes: freedBytes,
      last_error: null,
      last_removed_containers: null,
      last_containers_note: null,
    })
    .onConflict((conflict) =>
      conflict.column("target").doUpdateSet({
        last_local_date: localDate,
        last_at: now,
        last_freed_bytes: freedBytes,
        last_error: null,
        last_removed_containers: null,
        last_containers_note: null,
      }),
    )
    .execute();
  const workspace = await eventWorkspace(db, target);
  if (workspace) {
    try {
      await db
        .insertInto("notification_outbox")
        .values({
          workspace_id: workspace.id,
          event: DOCKER_CLEANUP_EVENT,
          dedupe_key: `docker-cleanup:${target}:${localDate}`,
          payload: JSON.stringify({
            server: { id: target, name: workspace.name },
            freedBytes,
            freedText: formatBytes(freedBytes),
            localDate,
            ranAt: now.toISOString(),
            ...(result.keptVersions ? {} : { note: DOCKER_CLEANUP_OLD_RUNNER }),
          }),
        })
        .onConflict((conflict) => conflict.column("dedupe_key").doNothing())
        .execute();
    } catch (error) {
      // A lost notification never turns a finished cleanup into a failure.
      log.warn("couldn't record the Docker cleanup notification", { target, error });
    }
  }
  log.info("docker cleanup finished", { target, freedBytes, keptVersions: result.keptVersions });
  return { freedBytes, keptVersions: result.keptVersions };
}

export function cleanupRunJob(services: ControlServices) {
  return defineJob({
    kind: CLEANUP_RUN_JOB,
    // The day's run has its local date; "Clean up now" (32.41) says manual instead.
    payload: z.union([
      z.object({
        target: z.string().min(1).max(64),
        localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
      z.object({
        target: z.string().min(1).max(64),
        manual: z.literal(true),
        // The stopped containers the person confirmed (spec 36).
        containers: z.array(z.string().regex(CONTAINER_ID)).max(CLEANUP_MAX_CONTAINERS).optional(),
      }),
    ]),
    maxAttempts: 3,
    lane: "cleanup",
    retryDelayMs: () => 2 * 60_000,
    async run(payload, { db, log, job }) {
      const target = payload.target;
      const localDate = "localDate" in payload ? payload.localDate : null;
      const containers = "containers" in payload ? (payload.containers ?? []) : [];
      // A deploy pulls or builds its image before its container exists: the cleanup waits until
      // no deploy is going on this server, and deploys wait while it runs (31c G3-03).
      const { deployGoingOn } = await import("../deploys/queue.ts");
      if (await deployGoingOn(db, target)) {
        throw new DeferJob(60_000, "a deploy is going on this server");
      }
      if (await serverRestarting(db, target, log)) {
        throw new DeferJob(30_000, "the server is restarting");
      }
      try {
        await runCleanup(services, log, target, localDate, containers);
      } catch (error) {
        if (job.attempt >= job.maxAttempts) {
          await db
            .insertInto("docker_cleanup")
            .values({
              target,
              last_at: new Date(),
              last_error: (error as Error).message,
              last_removed_containers: null,
              last_containers_note: null,
            })
            .onConflict((conflict) =>
              conflict.column("target").doUpdateSet({
                last_at: new Date(),
                last_error: (error as Error).message,
                last_removed_containers: null,
                last_containers_note: null,
              }),
            )
            .execute();
        }
        throw error;
      }
    },
  });
}

// ---- The switch on a server's details

export async function cleanupView(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<DockerCleanupView> {
  const target = await resolveTarget(services, actor, id, "server.see");
  let enabled: boolean;
  if (target.serverId === null) enabled = await hostEnabled(services.db);
  else {
    const row = await services.db
      .selectFrom("server")
      .select("docker_cleanup")
      .where("id", "=", target.serverId)
      .executeTakeFirstOrThrow();
    enabled = row.docker_cleanup;
  }
  const zone = await targetTimeZone(services.db, target.key);
  const last = await services.db
    .selectFrom("docker_cleanup")
    .select([
      "last_at",
      "last_freed_bytes",
      "last_error",
      "last_removed_containers",
      "last_containers_note",
    ])
    .where("target", "=", target.key)
    .executeTakeFirst();
  return {
    running: await cleanupPending(services.db, target.key),
    enabled,
    defaultEnabled: target.serverId === null,
    description: DOCKER_CLEANUP_TEXT,
    timeZone: zone,
    nextRunAt: enabled ? nextCleanupAt(Date.now(), zone).toISOString() : null,
    last: last?.last_at
      ? {
          at: last.last_at.toISOString(),
          freedBytes: last.last_freed_bytes,
          freedText: last.last_freed_bytes === null ? null : formatBytes(last.last_freed_bytes),
          error: last.last_error,
          removedContainers: last.last_removed_containers,
          containersNote: last.last_containers_note,
        }
      : null,
  };
}

export async function setCleanup(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  enabled: boolean,
): Promise<DockerCleanupView> {
  const target = await resolveTarget(services, actor, id, "server.manage");
  if (target.serverId === null) {
    await services.db
      .insertInto("docker_cleanup")
      .values({ target: HOST_TARGET, enabled })
      .onConflict((conflict) => conflict.column("target").doUpdateSet({ enabled }))
      .execute();
  } else {
    const updated = await services.db
      .updateTable("server")
      .set({ docker_cleanup: enabled, updated_at: new Date() })
      .where("id", "=", target.serverId)
      .where("workspace_id", "=", actor.workspace.id)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0) {
      throw new AppError(
        "not_found",
        "This server doesn't exist in this workspace, or you don't have access to it.",
      );
    }
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "server.docker-cleanup-changed",
    workspaceId: target.serverId ? actor.workspace.id : null,
    target: { kind: target.serverId ? "server" : "host", id: target.key },
    details: { enabled },
  });
  return cleanupView(services, actor, id);
}

// ---- Clean up now (spec 32.41)

/** A cleanup of the target is waiting or running: the day's or one started by hand. */
async function cleanupPending(db: Db, target: string): Promise<boolean> {
  const row = await db
    .selectFrom("job")
    .select("id")
    .where("kind", "=", CLEANUP_RUN_JOB)
    .where("state", "in", ["queued", "running"])
    .where(sql<boolean>`payload->>'target' = ${target}`)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * True while a move from Nearzero 0.1.x isn't finalized: going back to 0.1.x starts its stopped
 * containers again, so none is removed on any server (spec 36).
 */
async function moveOpen(db: Db): Promise<boolean> {
  const state = await db.selectFrom("migration_state").select("phase").executeTakeFirst();
  return state !== undefined && state.phase !== "finalized";
}

/** Every container on the target, as its runner lists them. */
async function listContainers(
  services: Pick<ControlServices, "runners">,
  target: string,
): Promise<ContainerState[]> {
  const listed = await services.runners.command(
    target,
    "container.list",
    { all: true, labels: [] },
    { timeoutMs: 60_000 },
  );
  return Array.isArray(listed) ? (listed as ContainerState[]) : [];
}

function removableView(list: readonly ContainerState[]): CleanupContainerView[] {
  return list
    .filter((item) => cleanupRemovable(item))
    .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name))
    .map((item) => ({
      id: item.id,
      name: item.name,
      image: item.image,
      state: item.state,
      status: item.status,
      createdAt: item.createdAt,
    }));
}

/**
 * The stopped containers "Clean up now" may remove on the target (spec 36): those Nearzero
 * doesn't manage, oldest first. For the people who may start a cleanup there.
 */
export async function cleanupContainers(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<CleanupContainersView> {
  const target = await resolveTarget(services, actor, id, "server.manage");
  if (await moveOpen(services.db)) {
    return {
      containers: [],
      blocked: { reason: "move", message: CLEANUP_CONTAINER_MESSAGES.move },
    };
  }
  return { containers: removableView(await listContainers(services, target.key)), blocked: null };
}

/**
 * The confirmed ids, read again from the server: each must still be a stopped container
 * Nearzero doesn't manage, or nothing starts (spec 36). Answers their full ids and names.
 */
async function confirmedContainers(
  services: ControlServices,
  target: string,
  ids: readonly string[],
): Promise<{ ids: string[]; names: string[] }> {
  if (await moveOpen(services.db)) {
    throw new AppError("invalid_request", CLEANUP_CONTAINER_MESSAGES.move);
  }
  const list = await listContainers(services, target);
  const found: ContainerState[] = [];
  for (const id of new Set(ids)) {
    const item = list.find((container) => container.id === id || container.id.startsWith(id));
    if (!item || !cleanupRemovable(item)) {
      throw new AppError(
        "invalid_request",
        CLEANUP_CONTAINER_MESSAGES.notRemovable(item?.name ?? id.slice(0, 12)),
      );
    }
    if (!found.some((container) => container.id === item.id)) found.push(item);
  }
  return { ids: found.map((item) => item.id), names: found.map((item) => item.name) };
}

/**
 * Starts the target's cleanup now, through the cleanup job (so it waits for deploys and they wait
 * for it). One already waiting or running is the one: a second click starts nothing. With
 * stopped containers to remove (spec 36), a cleanup already waiting or running is refused
 * instead, so the containers aren't silently left out.
 */
export async function startCleanup(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  containers: readonly string[] = [],
): Promise<DockerCleanupView> {
  const target = await resolveTarget(services, actor, id, "server.manage");
  const confirmed =
    containers.length > 0
      ? await confirmedContainers(services, target.key, containers)
      : { ids: [], names: [] };
  const started = await services.db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`docker-cleanup-now:${target.key}`}))`.execute(
      trx,
    );
    if (await cleanupPending(trx, target.key)) {
      if (confirmed.ids.length > 0) {
        throw new AppError("conflict", CLEANUP_CONTAINER_MESSAGES.busy(target.name));
      }
      return false;
    }
    await new JobQueue(trx, { workerId: "api" }).enqueue({
      kind: CLEANUP_RUN_JOB,
      payload: {
        target: target.key,
        manual: true,
        ...(confirmed.ids.length > 0 ? { containers: confirmed.ids } : {}),
      },
      maxAttempts: 3,
      idempotencyKey: `docker-cleanup-now:${target.key}:${crypto.randomUUID()}`,
    });
    return true;
  });
  if (started) {
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "server.docker-cleanup-started",
      workspaceId: target.serverId ? actor.workspace.id : null,
      target: { kind: target.serverId ? "server" : "host", id: target.key },
      details: { containers: confirmed.names },
    });
  }
  return cleanupView(services, actor, id);
}
