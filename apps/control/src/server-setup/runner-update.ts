import {
  AppError,
  beingDeletedMessage,
  compareVersions,
  formatBytes,
  RUNNER_UPDATE_MESSAGES,
  type RunnerUpdateTrigger,
  type RunnerUpdateView,
  type RunnerUpdateWait,
  runnerIsOlder,
  runnerNotPutBackReason,
  runnerUpdateFailedMessage,
  runnerUpdateWaitingMessage,
  runnerUpdatingMessage,
} from "@nearzero/shared";
import { type Selectable, sql } from "kysely";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { DeferJob, defineJob, type JobContext } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import { type Logger, silentLogger } from "../log.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";
import { AccessFailure, loadServerAccess, signIn } from "./connection.ts";
import { setupBus } from "./log.ts";
import { keyValues, type SystemFacts, scriptLine } from "./parse.ts";
import { beingDeleted, serversBeingDeleted } from "./removing.ts";
import { loadRunnerBinary, MissingRunnerError } from "./runner-binaries.ts";
import { remoteCommand } from "./scripts.ts";
import { serverRestarting } from "./server-restart-state.ts";
import { setupSettings } from "./settings.ts";
import { type SshSession, shellQuote } from "./ssh.ts";
import { endStaleRuns } from "./stale.ts";
import type { RunnerUpdateTable } from "./tables.ts";
import {
  rollbackRunnerScript,
  stageRunnerScript,
  switchRunnerScript,
  UPDATE_EXIT,
} from "./update-scripts.ts";

/**
 * Servers' runners update themselves after an upgrade (spec 32.25). Upgrading Nearzero replaces
 * only the host's runner (the installer, spec 3.2); a server's runner older than this Nearzero is
 * replaced here, over SSH the way setup installs it, with the server's recorded key, user and
 * host key. Nothing else of setup runs. With no recorded host key (after Forget host key, or a new
 * address or port) the update doesn't connect: it fails and says to run setup again, which records
 * the key. Only setup, with a person watching, ever trusts a key on first contact.
 *
 * When: each time an older runner connects (every runner reconnects after an upgrade, and a
 * server that was off does once it is back), when "Update runner" is pressed, and once a day for
 * a server whose last update failed. Only a remote server that setup set up is updated, only to a
 * strictly newer runner, and never while setup runs there.
 *
 * Each update is a job in the setup lanes. It waits its turn, without stopping anything, while a
 * build, deploy, task run, backup, restore or the daily Docker cleanup runs on the server, and
 * while another server of the workspace is being updated (one at a time per workspace). From the
 * moment it starts until the new runner is connected, new work for the server waits for it (the
 * hub holds it; deploys stay queued), then runs.
 *
 * The update checks the new runner against Nearzero's SHA-256, keeps the old binary as
 * `.previous`, and restarts the runner with the server's service manager. The router container
 * and the apps keep running: the runner doesn't recreate the router unless its settings change.
 * If the new runner hasn't connected within 2 minutes, the old one is put back and restarted, and
 * the update fails; if it couldn't be put back, the failure says so and why. A failed update says
 * why in setup's words, and "Update runner" tries again. Every update, finished or failed, is in
 * the audit trail as done by Nearzero.
 *
 * An update that stopped reporting (its job gone, nothing heard for STALLED_MS) holds nothing:
 * whatever waits for a running update (deploys, setup, the next server's update) ends such an
 * update first. A runner that connects as the version an update was going to, or newer, ends that
 * update as done.
 */

export const RUNNER_UPDATE_JOB = "servers.runner-update";
export const RUNNER_UPDATE_SWEEP_JOB = "servers.runner-update-sweep";

/** A failed update isn't tried again by itself sooner than this (a runner that keeps reconnecting). */
export const RETRY_GAP_MS = 5 * 60_000;
/** A running update nothing was heard from for this long stopped (Nearzero stopped mid-update). */
export const STALLED_MS = 15 * 60_000;
/** How soon a waiting update looks again. */
const WAIT_AGAIN_MS = 15_000;
/** Updates kept per server; the audit trail keeps the rest. */
const KEPT_PER_SERVER = 20;
const MINUTE = 60_000;

export type RunnerUpdateRow = Selectable<RunnerUpdateTable>;

/** Who the audit trail says did it (spec 32.25: "as done by Nearzero"). */
const NEARZERO = { kind: "system" as const, personId: null, label: "Nearzero" };

// ---- Which servers

/** What decides whether a server's runner can be updated now. */
export interface UpdateFacts {
  serverId: string;
  workspaceId: string;
  name: string;
  /** Setup finished on it at least once, so its runner is where setup puts it. */
  setUp: boolean;
  setupRunning: boolean;
  /** Its removal runs: nothing new starts on it (spec 32.29b). */
  beingDeleted: boolean;
  /** Its runner's version: the connected one's, else the last one it reported. */
  runnerVersion: string | null;
  latest: RunnerUpdateRow | null;
}

export async function updateFacts(
  services: ControlServices,
  serverIds: readonly string[],
): Promise<Map<string, UpdateFacts>> {
  const out = new Map<string, UpdateFacts>();
  const ids = serverIds.filter((id) => id !== HOST_TARGET);
  if (ids.length === 0) return out;
  const { db } = services;
  const [servers, runners, runs, latest, deleting] = await Promise.all([
    db.selectFrom("server").select(["id", "workspace_id", "name"]).where("id", "in", ids).execute(),
    db
      .selectFrom("runner")
      .select(["server_id", "runner_version"])
      .where("server_id", "in", ids)
      .execute(),
    db
      .selectFrom("server_setup_run")
      .select(["server_id", "state"])
      .where("server_id", "in", ids)
      .where("state", "in", ["succeeded", "running"])
      .execute(),
    db
      .selectFrom("runner_update")
      .selectAll()
      .distinctOn("server_id")
      .where("server_id", "in", ids)
      .orderBy("server_id")
      .orderBy("created_at", "desc")
      .execute(),
    serversBeingDeleted(db, ids),
  ]);
  for (const server of servers) {
    const live = services.runners.connection(server.id);
    out.set(server.id, {
      serverId: server.id,
      workspaceId: server.workspace_id,
      name: server.name,
      setUp: runs.some((run) => run.server_id === server.id && run.state === "succeeded"),
      setupRunning: runs.some((run) => run.server_id === server.id && run.state === "running"),
      beingDeleted: deleting.has(server.id),
      runnerVersion:
        live?.runnerVersion ||
        runners.find((runner) => runner.server_id === server.id)?.runner_version ||
        null,
      latest: latest.find((row) => row.server_id === server.id) ?? null,
    });
  }
  return out;
}

/** The runner version this Nearzero carries for its servers (its own). */
export function carriedVersion(services: ControlServices): string {
  return setupSettings(services).runnerBinariesVersion;
}

function isOpen(row: RunnerUpdateRow | null): boolean {
  return row?.state === "waiting" || row?.state === "running";
}

/** Why the runner can't be updated now, or null when it can. */
export function updateRefusal(facts: UpdateFacts, carried: string): string | null {
  if (facts.beingDeleted) return beingDeletedMessage(facts.name);
  if (!facts.setUp) return RUNNER_UPDATE_MESSAGES.notSetUp;
  if (isOpen(facts.latest)) return RUNNER_UPDATE_MESSAGES.alreadyRunning;
  if (facts.setupRunning) return RUNNER_UPDATE_MESSAGES.setupRunning;
  if (!runnerIsOlder(facts.runnerVersion, carried)) return RUNNER_UPDATE_MESSAGES.notNeeded;
  return null;
}

/** The update people see for a server, or null (spec 32.25 "What people see"). */
export function runnerUpdateView(
  latest: RunnerUpdateRow | null,
  runnerVersion: string | null,
  carried: string,
): RunnerUpdateView | null {
  if (!latest) return null;
  if (latest.state === "waiting") {
    return {
      state: "waiting",
      from: latest.from_version,
      to: latest.to_version,
      waitingFor: latest.waiting_for,
      message: runnerUpdateWaitingMessage(latest.to_version, latest.waiting_for),
      reason: null,
      at: latest.created_at.toISOString(),
    };
  }
  if (latest.state === "running") {
    return {
      state: "running",
      from: latest.from_version,
      to: latest.to_version,
      waitingFor: null,
      message: runnerUpdatingMessage(latest.to_version),
      reason: null,
      at: (latest.started_at ?? latest.created_at).toISOString(),
    };
  }
  // A failure is shown while the runner is still older than what it was to be updated to, and
  // that is still the runner this Nearzero carries (its words name Nearzero's version).
  if (
    latest.state === "failed" &&
    runnerIsOlder(runnerVersion, latest.to_version) &&
    compareVersions(latest.to_version, carried) === 0
  ) {
    const reason = latest.reason ?? "it stopped without saying why";
    return {
      state: "failed",
      from: runnerVersion ?? latest.from_version,
      to: latest.to_version,
      waitingFor: null,
      message: runnerUpdateFailedMessage(
        runnerVersion ?? latest.from_version,
        latest.to_version,
        reason,
      ),
      reason,
      at: (latest.finished_at ?? latest.created_at).toISOString(),
    };
  }
  return null;
}

// ---- Starting one

export interface RequestResult {
  /** The update that is open for the server now (just queued, or already going), or null. */
  update: RunnerUpdateRow | null;
  queued: boolean;
  /** Why none was queued. */
  refusal: string | null;
}

/**
 * Queues an update of a server's runner, unless it can't or needn't be updated now. A runner
 * connecting and the daily retry don't try again within RETRY_GAP_MS of a failure; "Update
 * runner" does.
 */
export async function requestRunnerUpdate(
  services: ControlServices,
  serverId: string,
  options: { trigger: RunnerUpdateTrigger; requestedBy?: string | null },
): Promise<RequestResult> {
  if (serverId === HOST_TARGET) {
    return { update: null, queued: false, refusal: RUNNER_UPDATE_MESSAGES.hostRunner };
  }
  await endStalled(services, { serverId });
  // A setup run that stopped reporting holds nothing back (spec 32.23c): it ends first.
  await endStaleRuns(services.db, { serverId, now: services.now(), log: services.log });
  const facts = (await updateFacts(services, [serverId])).get(serverId);
  if (!facts) return { update: null, queued: false, refusal: null };
  const carried = carriedVersion(services);
  const refusal = updateRefusal(facts, carried);
  if (refusal) {
    return { update: isOpen(facts.latest) ? facts.latest : null, queued: false, refusal };
  }
  const latest = facts.latest;
  if (
    options.trigger !== "manual" &&
    latest?.state === "failed" &&
    Date.now() - (latest.finished_at ?? latest.created_at).getTime() < RETRY_GAP_MS
  ) {
    return { update: null, queued: false, refusal: null };
  }
  const row = await services.db.transaction().execute(async (trx) => {
    const inserted = await trx
      .insertInto("runner_update")
      .values({
        server_id: serverId,
        workspace_id: facts.workspaceId,
        from_version: facts.runnerVersion ?? "unknown",
        to_version: carried,
        trigger: options.trigger,
        requested_by: options.requestedBy ?? null,
      })
      .onConflict((conflict) =>
        conflict.column("server_id").where("state", "in", ["waiting", "running"]).doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    if (!inserted) return null;
    const job = await new JobQueue(trx, { workerId: "control-api" }).enqueue({
      kind: RUNNER_UPDATE_JOB,
      payload: { updateId: inserted.id },
      maxAttempts: 3,
      idempotencyKey: `runner-update:${inserted.id}`,
    });
    await trx
      .updateTable("runner_update")
      .set({ job_id: job.id })
      .where("id", "=", inserted.id)
      .execute();
    return { ...inserted, job_id: job.id };
  });
  if (!row) {
    const open = (await updateFacts(services, [serverId])).get(serverId)?.latest ?? null;
    return {
      update: isOpen(open) ? open : null,
      queued: false,
      refusal: RUNNER_UPDATE_MESSAGES.alreadyRunning,
    };
  }
  services.log.info("queued an update of a server's runner", {
    serverId,
    from: row.from_version,
    to: row.to_version,
    trigger: options.trigger,
  });
  setupBus.emit(serverId, { type: "server" });
  return { update: row, queued: true, refusal: null };
}

/**
 * A runner connected, or was refused for its protocol (`connected` false): an older one is updated
 * (spec 32.25). One that connected as the version the server's open update was going to, or
 * newer, ends that update as done, whatever became of its job.
 */
export async function onRunnerHello(
  services: ControlServices,
  target: string,
  runnerVersion: string,
  connected = true,
): Promise<void> {
  if (target === HOST_TARGET) return;
  if (connected) await endReached(services, target, runnerVersion);
  if (!runnerIsOlder(runnerVersion, carriedVersion(services))) return;
  await requestRunnerUpdate(services, target, { trigger: "connected" });
}

/** Ends the server's open update if its runner is now the version it was going to, or newer. */
async function endReached(
  services: ControlServices,
  serverId: string,
  runnerVersion: string,
): Promise<void> {
  const open = await services.db
    .selectFrom("runner_update")
    .selectAll()
    .where("server_id", "=", serverId)
    .where("state", "in", ["waiting", "running"])
    .execute();
  for (const row of open) {
    // A version that can't be read ends nothing.
    const order = compareVersions(runnerVersion, row.to_version);
    if (order === null || order < 0) continue;
    await endAsDone(services, row);
  }
}

/**
 * The runner is already the version the update was going to: a running update is done (it did
 * it, or setup did meanwhile); one still waiting had nothing left to do and goes.
 */
async function endAsDone(services: ControlServices, row: RunnerUpdateRow): Promise<void> {
  if (row.state === "running") await finish(services, row.id, { ok: true });
  else {
    await services.db
      .deleteFrom("runner_update")
      .where("id", "=", row.id)
      .where("state", "=", "waiting")
      .execute();
  }
  setupBus.emit(row.server_id, { type: "server" });
}

/** "Update runner" (spec 32.25): the same update, now. The caller checked who may press it. */
export async function updateRunnerNow(
  services: ControlServices,
  serverId: string,
  requestedBy: string | null,
): Promise<RunnerUpdateRow> {
  const result = await requestRunnerUpdate(services, serverId, {
    trigger: "manual",
    requestedBy,
  });
  if (result.queued && result.update) return result.update;
  throw new AppError("conflict", result.refusal ?? RUNNER_UPDATE_MESSAGES.notNeeded);
}

/** What recording an update's end needs: the database, a logger, and the hub where there is one. */
interface Recorder {
  db: Db;
  log: Logger;
  runners?: { connection(target: string): { runnerVersion: string } | null };
}

/**
 * Ends open updates nothing was heard from for STALLED_MS whose job is gone: of one server, of a
 * workspace, or all. Whatever waits for a running update calls it first, so such an update holds
 * nothing (spec 32.25).
 */
export async function endStalled(
  recorder: Recorder,
  scope: { serverId?: string; workspaceId?: string } = {},
): Promise<void> {
  let query = recorder.db
    .selectFrom("runner_update as u")
    .leftJoin("job as j", "j.id", "u.job_id")
    .select(["u.id"])
    .where("u.state", "in", ["waiting", "running"])
    .where("u.updated_at", "<", new Date(Date.now() - STALLED_MS))
    .where((eb) => eb.or([eb("j.id", "is", null), eb("j.state", "not in", ["queued", "running"])]));
  if (scope.serverId) query = query.where("u.server_id", "=", scope.serverId);
  if (scope.workspaceId) query = query.where("u.workspace_id", "=", scope.workspaceId);
  for (const row of await query.execute()) {
    await finish(recorder, row.id, {
      ok: false,
      kind: "stalled",
      reason: "The update stopped reporting, so Nearzero stopped waiting for it",
    });
  }
}

// ---- Waiting for the server to be idle

/**
 * What runs on a server now that an update must not interrupt (spec 32.25 "only while nothing
 * runs"): a build or deploy, a task run, a backup or restore, the daily Docker cleanup, or the
 * server's delete (spec 32.29b: an update queued before it waits, and goes with the server).
 * Null when nothing does.
 */
export async function workOnServer(db: Db, target: string): Promise<string | null> {
  // The host is no server: what runs on it is stored with no server at all.
  const serverId = target === HOST_TARGET ? null : target;
  const on = serverId === null ? ("is" as const) : ("=" as const);
  if (serverId !== null && (await beingDeleted(db, serverId))) return "the server's delete";
  const deploy = await db
    .selectFrom("deployment")
    .select("id")
    .where("status", "=", "building")
    .where("server_id", on, serverId)
    .executeTakeFirst();
  if (deploy) return "a deploy";
  const task = await db
    .selectFrom("task_run as r")
    .innerJoin("task as t", "t.id", "r.task_id")
    .leftJoin("service as s", "s.id", "t.service_id")
    .select("r.id")
    .where("r.status", "=", "running")
    .where((eb) =>
      eb.or([
        serverId === null
          ? eb("t.place", "=", "host")
          : eb.and([eb("t.place", "=", "server"), eb("t.server_id", "=", serverId)]),
        eb.and([
          eb("t.place", "=", "container"),
          eb("s.id", "is not", null),
          eb("s.server_id", on, serverId),
        ]),
      ]),
    )
    .executeTakeFirst();
  if (task) return "a task run";
  const backup = await db
    .selectFrom("backup_run")
    .select(["id", "operation"])
    .where("status", "=", "running")
    .where("server_id", on, serverId)
    .executeTakeFirst();
  if (backup) return backup.operation === "restore" ? "a restore" : "a backup";
  const cleanup = await db
    .selectFrom("job")
    .select("id")
    .where("kind", "=", "servers.docker-cleanup")
    .where("state", "=", "running")
    .where(sql<boolean>`payload->>'target' = ${target}`)
    .executeTakeFirst();
  if (cleanup) return "a Docker cleanup";
  return null;
}

/**
 * Whether a server's runner is being updated now (deploys wait for it, spec 32.25), and to which
 * version. An update that stopped reporting is ended first, so it doesn't hold deploys until the
 * daily sweep. Run it under the server's deploy lock.
 */
export async function runnerUpdateRunning(
  db: Db,
  serverId: string,
  log: Logger = silentLogger,
): Promise<string | null> {
  await endStalled({ db, log }, { serverId });
  const row = await db
    .selectFrom("runner_update")
    .select("to_version")
    .where("server_id", "=", serverId)
    .where("state", "=", "running")
    .executeTakeFirst();
  return row?.to_version ?? null;
}

// ---- The job

export function runnerUpdateJob(services: ControlServices) {
  return defineJob({
    kind: RUNNER_UPDATE_JOB,
    payload: z.object({ updateId: z.string().regex(/^[0-9a-f-]{36}$/) }),
    maxAttempts: 3,
    // SSH work, like setup: its lanes, so it never holds a deploy or a task.
    lane: "setup",
    retryDelayMs: () => 30_000,
    async run({ updateId }, context) {
      await carryOutUpdate(services, updateId, context);
    },
  });
}

/** Once a day: a server whose last update failed is tried again (spec 32.25). */
export function runnerUpdateSweepJob(services: ControlServices) {
  return defineJob({
    kind: RUNNER_UPDATE_SWEEP_JOB,
    payload: z.object({}).passthrough(),
    maxAttempts: 2,
    lane: "schedule",
    async run() {
      await sweepRunnerUpdates(services);
    },
  });
}

/** Books today's retry of failed updates (the schedule keeper calls it every few minutes). */
export async function scheduleRunnerUpdateSweep(db: Db, now = new Date()): Promise<void> {
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: RUNNER_UPDATE_SWEEP_JOB,
    payload: {},
    maxAttempts: 2,
    idempotencyKey: `runner-update-sweep:${now.toISOString().slice(0, 10)}`,
  });
}

export async function sweepRunnerUpdates(services: ControlServices): Promise<number> {
  await endStalled(services);
  const failed = await services.db
    .selectFrom("runner_update")
    .select(["server_id", "state"])
    .distinctOn("server_id")
    .orderBy("server_id")
    .orderBy("created_at", "desc")
    .execute();
  let queued = 0;
  for (const row of failed) {
    if (row.state !== "failed") continue;
    const result = await requestRunnerUpdate(services, row.server_id, { trigger: "daily" }).catch(
      (error: unknown) => {
        services.log.warn("couldn't retry a runner update", { serverId: row.server_id, error });
        return null;
      },
    );
    if (result?.queued) queued++;
  }
  return queued;
}

type Outcome = { ok: true } | { ok: false; kind: string; reason: string };

/** Carries out one update; safe to run again after Nearzero stopped in the middle of it. */
export async function carryOutUpdate(
  services: ControlServices,
  updateId: string,
  context: Pick<JobContext, "signal" | "job">,
): Promise<void> {
  const { db } = services;
  const row = await loadUpdate(db, updateId);
  if (!row || row.state === "succeeded" || row.state === "failed") return;
  const hub = services.runners;
  const target = row.server_id;
  const live = hub.connection(target);
  if (live && !runnerIsOlder(live.runnerVersion, row.to_version)) {
    // Already new: this update did it before Nearzero stopped, or setup ran meanwhile.
    await endAsDone(services, row);
    return;
  }
  // From here until the new runner is connected, new work for the server waits (spec 32.25).
  const release = hub.holdWork(target);
  let claimed = false;
  try {
    const inProgress = hub.workInProgress(target);
    // A setup run that stopped reporting isn't waited for (spec 32.23c): it ends first.
    if (inProgress.length === 0)
      await endStaleRuns(db, { serverId: target, now: services.now(), log: services.log });
    const wait: RunnerUpdateWait | null =
      inProgress.length > 0 ? "work" : await claim(services, row, context.job.id);
    if (wait) {
      release();
      await waitFor(services, row, wait);
      throw new DeferJob(WAIT_AGAIN_MS, `the runner update waits for ${wait}`);
    }
    claimed = true;
    setupBus.emit(target, { type: "server" });
    const heartbeat = setInterval(() => void touch(db, row.id), 30_000);
    heartbeat.unref?.();
    let outcome: Outcome;
    try {
      outcome = await new RunnerUpdate(services, row, context.signal).run();
    } finally {
      clearInterval(heartbeat);
    }
    await finish(services, row.id, outcome);
  } catch (error) {
    if (error instanceof DeferJob) throw error;
    // Nearzero stopping: the job runs again and picks the update up where the server is.
    if (context.signal.aborted || hub.stopping) throw error;
    if (claimed) {
      await finish(services, row.id, {
        ok: false,
        kind: "internal",
        reason: (error as Error).message || "Something went wrong in Nearzero",
      });
      return;
    }
    throw error;
  } finally {
    release();
  }
}

/**
 * Starts the update if its turn came: nothing runs on the server, no other server of the
 * workspace is being updated, and setup isn't running there. Returns what it waits for, or null
 * once it is marked running. Deploys check the same server lock (deploys/queue.ts).
 */
async function claim(
  services: ControlServices,
  row: RunnerUpdateRow,
  jobId: number,
): Promise<RunnerUpdateWait | null> {
  return services.db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`runner-update:${row.workspace_id}`}))`.execute(
      trx,
    );
    // Another server's update that stopped reporting doesn't hold this one.
    await endStalled(
      { db: trx, log: services.log, runners: services.runners },
      { workspaceId: row.workspace_id },
    );
    const other = await trx
      .selectFrom("runner_update")
      .select("id")
      .where("workspace_id", "=", row.workspace_id)
      .where("state", "=", "running")
      .where("id", "!=", row.id)
      .executeTakeFirst();
    if (other) return "workspace";
    // The server's row, as setup locks it when it starts (runs.ts).
    await trx
      .selectFrom("server")
      .select("id")
      .where("id", "=", row.server_id)
      .forUpdate()
      .executeTakeFirst();
    const setup = await trx
      .selectFrom("server_setup_run")
      .select("id")
      .where("server_id", "=", row.server_id)
      .where("state", "=", "running")
      .executeTakeFirst();
    if (setup) return "setup";
    await sql`select pg_advisory_xact_lock(hashtext(${`deploy-server:${row.server_id}`}))`.execute(
      trx,
    );
    if (await workOnServer(trx, row.server_id)) return "work";
    if (await serverRestarting(trx, row.server_id, services.log)) return "work";
    await trx
      .updateTable("runner_update")
      .set({
        state: "running",
        waiting_for: null,
        started_at: row.started_at ?? new Date(),
        job_id: jobId,
        updated_at: new Date(),
      })
      .where("id", "=", row.id)
      .where("state", "in", ["waiting", "running"])
      .execute();
    return null;
  });
}

async function waitFor(
  services: ControlServices,
  row: RunnerUpdateRow,
  wait: RunnerUpdateWait,
): Promise<void> {
  if (row.state === "waiting" && row.waiting_for === wait) {
    await touch(services.db, row.id);
    return;
  }
  await services.db
    .updateTable("runner_update")
    .set({ state: "waiting", waiting_for: wait, updated_at: new Date() })
    .where("id", "=", row.id)
    .where("state", "in", ["waiting", "running"])
    .execute();
  setupBus.emit(row.server_id, { type: "server" });
}

async function touch(db: Db, id: string): Promise<void> {
  await db
    .updateTable("runner_update")
    .set({ updated_at: new Date() })
    .where("id", "=", id)
    .where("state", "in", ["waiting", "running"])
    .execute()
    .catch(() => {});
}

async function loadUpdate(db: Db, id: string): Promise<RunnerUpdateRow | null> {
  return (
    (await db.selectFrom("runner_update").selectAll().where("id", "=", id).executeTakeFirst()) ??
    null
  );
}

/** Records how an update ended, in its row and the audit trail, and tells viewers. */
async function finish(recorder: Recorder, id: string, outcome: Outcome): Promise<void> {
  const { db } = recorder;
  const now = new Date();
  const updated = await db
    .updateTable("runner_update")
    .set(
      outcome.ok
        ? { state: "succeeded", waiting_for: null, finished_at: now, updated_at: now }
        : {
            state: "failed",
            waiting_for: null,
            failure_kind: outcome.kind,
            reason: outcome.reason,
            finished_at: now,
            updated_at: now,
          },
    )
    .where("id", "=", id)
    .where("state", "in", ["waiting", "running"])
    .returningAll()
    .executeTakeFirst();
  if (!updated) return;
  const server = await db
    .selectFrom("server")
    .select("name")
    .where("id", "=", updated.server_id)
    .executeTakeFirst();
  const live = recorder.runners?.connection(updated.server_id) ?? null;
  await recordAudit(db, recorder.log, NEARZERO, {
    action: "server.runner-update-finished",
    workspaceId: updated.workspace_id,
    target: { kind: "server", id: updated.server_id },
    details: {
      server: server?.name ?? null,
      from: updated.from_version,
      to: updated.to_version,
      result: outcome.ok ? "updated" : "failed",
      ...(outcome.ok
        ? { runnerVersion: live?.runnerVersion ?? updated.to_version }
        : { kind: outcome.kind, reason: outcome.reason }),
      trigger: updated.trigger,
    },
  });
  if (outcome.ok) {
    recorder.log.info("updated a server's runner", {
      serverId: updated.server_id,
      from: updated.from_version,
      to: updated.to_version,
    });
  } else {
    recorder.log.warn("couldn't update a server's runner", {
      serverId: updated.server_id,
      from: updated.from_version,
      to: updated.to_version,
      kind: outcome.kind,
      reason: outcome.reason,
    });
  }
  await prune(db, updated.server_id);
  setupBus.emit(updated.server_id, { type: "server" });
}

async function prune(db: Db, serverId: string): Promise<void> {
  const old = await db
    .selectFrom("runner_update")
    .select("id")
    .where("server_id", "=", serverId)
    .orderBy("created_at", "desc")
    .offset(KEPT_PER_SERVER)
    .limit(1_000)
    .execute();
  if (old.length === 0) return;
  await db
    .deleteFrom("runner_update")
    .where(
      "id",
      "in",
      old.map((item) => item.id),
    )
    .where("state", "in", ["succeeded", "failed"])
    .execute()
    .catch(() => {});
}

// ---- On the server

class UpdateStop extends Error {
  readonly kind: string;
  constructor(kind: string, reason: string) {
    super(reason);
    this.kind = kind;
  }
}

/** One update's work over SSH: sign in, stage, switch, wait, and put the old runner back if need be. */
class RunnerUpdate {
  readonly #services: ControlServices;
  readonly #row: RunnerUpdateRow;
  readonly #signal: AbortSignal;
  readonly #lines: string[] = [];
  #session: SshSession | null = null;
  #facts: SystemFacts | null = null;
  #sudo = false;

  constructor(services: ControlServices, row: RunnerUpdateRow, signal: AbortSignal) {
    this.#services = services;
    this.#row = row;
    this.#signal = signal;
  }

  async run(): Promise<Outcome> {
    try {
      await this.#signIn();
      const binary = await this.#binary();
      const upload = `/tmp/nearzero-runner.upload.${crypto.randomUUID().slice(0, 12)}`;
      this.#line(`Sending the runner (${binary.file}, ${formatBytes(binary.bytes.length)}).`);
      const sent = await this.#ssh.exec(`sh -c ${shellQuote(`umask 077; cat > ${upload}`)}`, {
        stdin: binary.bytes,
        timeoutMs: 20 * MINUTE,
        signal: this.#signal,
      });
      if (sent.code !== 0) {
        throw new UpdateStop(
          "step_failed",
          `The new runner couldn't be saved in /tmp on the server: ${sent.stderr.trim() || `exit code ${sent.code}`}`,
        );
      }
      const staged = await this.#script(stageRunnerScript(upload, binary.sha256));
      if (staged.code === UPDATE_EXIT.checksum) {
        throw new UpdateStop("checksum", RUNNER_UPDATE_MESSAGES.checksumMismatch);
      }
      if (staged.code !== 0) throw new UpdateStop("step_failed", staged.cause);
      const values = keyValues(staged.stdout);
      this.#line(`The new runner says: ${values.get("new_version") ?? "nothing"}.`);
      return await this.#switch(binary.sha256);
    } catch (error) {
      if (error instanceof UpdateStop) return this.#failed(error.kind, error.message);
      if (error instanceof AccessFailure) {
        return this.#failed(error.failure.kind, error.failure.message);
      }
      if (error instanceof MissingRunnerError) return this.#failed("missing_runner", error.message);
      throw error;
    } finally {
      this.#session?.close();
      await this.#saveLog();
    }
  }

  get #ssh(): SshSession {
    if (!this.#session) throw new Error("not signed in");
    return this.#session;
  }

  async #signIn(): Promise<void> {
    const server = await loadServerAccess(this.#services.db, this.#row.server_id);
    if (!server) throw new UpdateStop("internal", "The server was deleted");
    // The recorded key, user and host key (spec 32.25). With none recorded, setup's first contact
    // would trust whatever key answers; an update, with nobody watching, doesn't connect at all.
    if (!server.hostKeyFingerprint) {
      throw new UpdateStop("host_key_not_recorded", RUNNER_UPDATE_MESSAGES.hostKeyNotRecorded);
    }
    // A changed host key is never accepted either.
    const opened = await signIn(this.#services, server, this.#signal);
    this.#session = opened.session;
    this.#facts = opened.facts;
    this.#sudo = opened.sudo;
    if (!opened.facts.architecture) {
      throw new UpdateStop(
        "unsupported_system",
        `Nearzero runs on 64-bit x86 (amd64) and ARM (arm64) servers; this one is ${opened.facts.machine || "something else"}`,
      );
    }
    this.#line(
      `Signed in as ${server.user} (${opened.facts.architecture}, ${opened.facts.libc}, ${opened.facts.init === "none" ? "no init system" : opened.facts.init}).`,
    );
  }

  async #binary() {
    const facts = this.#facts as SystemFacts;
    // The binary for the server's platform, chosen as setup chooses it (job.ts).
    return loadRunnerBinary(
      setupSettings(this.#services).runnerBinariesDirectory,
      facts.architecture ?? "amd64",
      facts.libc,
    );
  }

  async #switch(sha256: string): Promise<Outcome> {
    const facts = this.#facts as SystemFacts;
    const switchedAt = Date.now();
    await this.#services.db
      .updateTable("runner_update")
      .set({ switched_at: new Date(switchedAt), updated_at: new Date() })
      .where("id", "=", this.#row.id)
      .execute();
    const switched = await this.#script(switchRunnerScript(sha256, facts.init)).catch(
      (error: unknown) => ({ code: null, stdout: "", cause: (error as Error).message }),
    );
    if (switched.code !== 0) {
      if (switched.code === UPDATE_EXIT.notStaged) {
        throw new UpdateStop("step_failed", switched.cause);
      }
      // The old runner may be gone already: put it back before saying so.
      const failure = `Replacing the runner failed: ${switched.cause}`;
      const notBack = await this.#rollback();
      if (notBack) {
        throw new UpdateStop("rollback_failed", runnerNotPutBackReason(failure, notBack));
      }
      throw new UpdateStop("step_failed", failure);
    }
    this.#line("Waiting for the new runner to connect.");
    const wait = setupSettings(this.#services).runnerUpdateWaitMs;
    const connected = await this.#waitForRunner(
      switchedAt,
      wait,
      (version) => !runnerIsOlder(version, this.#row.to_version),
    );
    if (connected) {
      this.#line(`The new runner connected (version ${connected}).`);
      return { ok: true };
    }
    this.#line(`The new runner didn't connect within ${Math.round(wait / 1000)} seconds.`);
    const notBack = await this.#rollback();
    if (notBack) {
      return this.#failed(
        "rollback_failed",
        runnerNotPutBackReason(RUNNER_UPDATE_MESSAGES.newRunnerSilent, notBack),
      );
    }
    return this.#failed("never_connected", RUNNER_UPDATE_MESSAGES.neverConnected);
  }

  /**
   * Puts the old runner back and waits for it, so the server keeps working (spec 32.25). Returns
   * null once it is back in place, or why it couldn't be put back.
   */
  async #rollback(): Promise<string | null> {
    const since = Date.now();
    this.#line("Putting the old runner back.");
    let result: ScriptResult;
    try {
      result = await this.#rollbackScript();
    } catch (error) {
      // Nearzero stopping: the job runs again and picks the update up where the server is.
      if (this.#signal.aborted) throw error;
      const why =
        error instanceof UpdateStop
          ? error.message
          : `Putting it back failed: ${(error as Error).message || "the connection broke"}`;
      this.#line(`Putting the old runner back failed: ${why}`);
      return why;
    }
    if (result.code !== 0) {
      const why =
        result.code === UPDATE_EXIT.noPrevious
          ? RUNNER_UPDATE_MESSAGES.noPreviousRunner
          : `Putting it back failed: ${result.cause}`;
      this.#line(`Putting the old runner back failed: ${why}`);
      return why;
    }
    const back = await this.#waitForRunner(
      since,
      setupSettings(this.#services).runnerUpdateWaitMs,
      () => true,
    );
    this.#line(
      back
        ? `The old runner connected again (version ${back}).`
        : "The old runner hasn't connected again yet.",
    );
    return null;
  }

  /** The rollback script; signs in again once if the connection dropped while the runner restarted. */
  async #rollbackScript(): Promise<ScriptResult> {
    const init = (this.#facts as SystemFacts).init;
    try {
      return await this.#script(rollbackRunnerScript(init));
    } catch {
      this.#session?.close();
      this.#session = null;
      try {
        await this.#signIn();
      } catch (error) {
        if (this.#signal.aborted) throw error;
        const said =
          error instanceof AccessFailure ? error.failure.message : (error as Error).message;
        throw new UpdateStop("rollback_failed", `Signing in again failed: ${said}`);
      }
      return this.#script(rollbackRunnerScript(init));
    }
  }

  /** The version of a runner that connected after `since` and passes `accept`, or null. */
  async #waitForRunner(
    since: number,
    waitMs: number,
    accept: (version: string) => boolean,
  ): Promise<string | null> {
    const hub = this.#services.runners;
    const deadline = since + waitMs;
    while (Date.now() < deadline) {
      if (this.#signal.aborted) throw new Error("stopping");
      const connection = hub.connection(this.#row.server_id);
      if (
        connection &&
        connection.connectedAt >= since - 1_000 &&
        accept(connection.runnerVersion)
      ) {
        return connection.runnerVersion;
      }
      await Bun.sleep(500);
      await touch(this.#services.db, this.#row.id);
    }
    return null;
  }

  async #script(body: string): Promise<ScriptResult> {
    const result = await this.#ssh.exec(remoteCommand({ shell: "bash", sudo: this.#sudo }), {
      stdin: body,
      timeoutMs: 5 * MINUTE,
      signal: this.#signal,
    });
    let lastError = "";
    let failedCommand = "";
    for (const raw of `${result.stdout}\n${result.stderr}`.split(/\r?\n/)) {
      const line = scriptLine(raw);
      if (line.kind === "note" || line.kind === "doing") this.#line(`  ${line.text}`);
      else if (line.kind === "failed") failedCommand = line.command;
      else if (raw.trim() !== "" && !/^[a-z_]+=/.test(raw.trim())) lastError = raw.trim();
    }
    const cause =
      result.code === 97
        ? "the script couldn't be saved in the temporary folder (is /tmp full or read-only?)"
        : (lastError ||
            (failedCommand ? `"${failedCommand}" failed` : "it ended without saying why")) +
          ` (exit code ${result.code ?? "unknown"})`;
    if (result.code !== 0) this.#line(`  ${cause}`);
    return { code: result.code, stdout: result.stdout, cause };
  }

  #line(text: string): void {
    this.#lines.push(text);
  }

  #failed(kind: string, reason: string): Outcome {
    this.#line(`Failed: ${reason}`);
    return { ok: false, kind, reason };
  }

  async #saveLog(): Promise<void> {
    await this.#services.db
      .updateTable("runner_update")
      .set({ log: this.#lines.join("\n").slice(-20_000), updated_at: new Date() })
      .where("id", "=", this.#row.id)
      .execute()
      .catch(() => {});
  }
}

interface ScriptResult {
  code: number | null;
  stdout: string;
  cause: string;
}
