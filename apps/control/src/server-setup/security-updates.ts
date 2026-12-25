import {
  AppError,
  SECURITY_UPDATES_TEXT,
  SERVER_RESTART_EVENT,
  SERVER_RESTART_TEXT,
  type SecurityUpdatesCheckView,
  type SecurityUpdatesFamily,
  type SecurityUpdatesView,
  type ServerRestartView,
  type TaskRunAnswer,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { DeferJob, defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import { HOST_TARGET, HubStopping, RunnerCommandError } from "../runners/hub.ts";
import { resolveTarget } from "../servers/targets.ts";
import { NotResumable, reasonOf, ServerOps } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import { eventWorkspace } from "./cleanup.ts";
import { STEP_PRELUDE } from "./scripts.ts";
import { restartedSince, startedAt, storedCheck } from "./security-summary.ts";
import securityBody from "./security-updates.sh" with { type: "text" };
import { restartViews, serverRestarting } from "./server-restart-state.ts";
import "./tables.ts";

/**
 * Automatic security updates (spec 46). Each server installs its system's security updates by
 * itself every day (unattended-upgrades on Debian and Ubuntu, a timer of Nearzero's running dnf on
 * the Red Hat family), never restarting and never updating Docker. Nearzero turns that on or off,
 * checks where each server stands, and installs them at once with Update now.
 *
 * Everything runs security-updates.sh on the server as root: over SSH in setup's step 16, and
 * through the runner's task.run otherwise, so the Nearzero host works the same way. The runner
 * runs scripts as the setup user, so the script raises itself with `sudo -n`.
 *
 * One job kind checks a server; it first makes the server match the person's choice when it
 * doesn't (an undecided server counts as on, 46.2), so the switch, the daily check and Check now
 * are all the same job. Update now is a second kind. Two jobs never run on one server at once:
 * a later one waits for the earlier.
 */

export const SECURITY_TICK_JOB = "servers.security-updates-tick";
export const SECURITY_CHECK_JOB = "servers.security-updates-check";
export const SECURITY_RUN_JOB = "servers.security-updates-run";

export type SecurityMode = "check" | "enable" | "disable" | "update";

const TICK_MS = 60 * 60_000;
const CHECK_EVERY_MS = 24 * 3_600_000;
/** A check that failed is tried again after this, not every hour. */
const RETRY_FAILED_AFTER_MS = 6 * 3_600_000;
/** Package lists older than this are refreshed by a check: a day's, or Check now's. */
export const LISTS_AGE_DAILY = 12 * 3_600;
const LISTS_AGE_NOW = 10 * 60;
const CHECK_TIMEOUT_MS = 15 * 60_000;
const RUN_TIMEOUT_MS = 30 * 60_000;
/** What is kept of Update now's output. */
const OUTPUT_KEEP = 64 * 1024;

// ---- The script

/** The script as root runs it: setup's prelude, the mode, then the body. */
export function securityScript(mode: SecurityMode, listsMaxAgeSeconds = LISTS_AGE_DAILY): string {
  return `${STEP_PRELUDE}nz_mode=${mode}\nnz_lists_max_age=${Math.round(listsMaxAgeSeconds)}\n${securityBody}`;
}

/**
 * The script for the runner, which runs it as the setup user (root on the Nearzero host): it runs
 * itself again as root, through `sudo -n` when it isn't. The script is held in a single-quoted
 * variable, which every shell reads the same way (a here-document inside $(…) trips older bash
 * on the ")" of a case pattern).
 */
export function securityRunnerScript(
  mode: SecurityMode,
  listsMaxAgeSeconds = LISTS_AGE_DAILY,
): string {
  const inner = securityScript(mode, listsMaxAgeSeconds).replaceAll("'", "'\\''");
  return [
    `nz_body='${inner}'`,
    'if [ "$(id -u)" = 0 ]; then exec bash -c "$nz_body"; fi',
    'if ! command -v sudo >/dev/null 2>&1; then echo "::nz-sudo::missing"; exit 3; fi',
    'exec sudo -n -- bash -c "$nz_body"',
    "",
  ].join("\n");
}

// ---- What it printed

export interface SecurityOutput {
  family: SecurityUpdatesFamily | null;
  system: string | null;
  unsupported: "system" | "centos" | "nosystemd" | null;
  /** The switch it changed: true on, false off; null when it changed nothing. */
  changed: boolean | null;
  /** Update now: the packages it installed or changed. */
  installed: number | null;
  automatic: boolean | null;
  /** apt: whether Nearzero's settings file is there; null when the script doesn't say. */
  managed: boolean | null;
  waiting: number | null;
  waitingPackages: string[];
  other: number | null;
  restart: boolean | null;
  restartPackages: string[];
  lastInstalledAt: string | null;
  done: boolean;
  /** sudo is missing, or refused without a password. */
  sudo: "missing" | "refused" | null;
  /** The last line that wasn't one of the script's own markers. */
  lastLine: string | null;
}

const NOISE = /^(\(Reading database|Log (started|ended):|\s*$)/;

function count(value: string): number | null {
  return /^\d+$/.test(value) ? Number(value) : null;
}

export function parseSecurityOutput(text: string): SecurityOutput {
  const out: SecurityOutput = {
    family: null,
    system: null,
    unsupported: null,
    changed: null,
    installed: null,
    automatic: null,
    managed: null,
    waiting: null,
    waitingPackages: [],
    other: null,
    restart: null,
    restartPackages: [],
    lastInstalledAt: null,
    done: false,
    sudo: null,
    lastLine: null,
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.startsWith("::nz-sudo::")) {
      out.sudo = "missing";
      continue;
    }
    if (
      /^sudo: .*(password is required|terminal is required|no tty|not in the sudoers)/i.test(line)
    ) {
      out.sudo = "refused";
      continue;
    }
    if (line.startsWith("::nz-")) continue;
    if (!line.startsWith("::nz::")) {
      if (!NOISE.test(line)) out.lastLine = line.trim();
      continue;
    }
    const body = line.slice("::nz::".length);
    const space = body.indexOf(" ");
    const key = space < 0 ? body : body.slice(0, space);
    const value = space < 0 ? "" : body.slice(space + 1).trim();
    switch (key) {
      case "family":
        if (value === "apt" || value === "dnf" || value === "other") out.family = value;
        break;
      case "system":
        out.system = value || null;
        break;
      case "unsupported":
        out.unsupported = value === "centos" || value === "nosystemd" ? value : "system";
        break;
      case "changed":
        out.changed = value === "on" ? true : value === "off" ? false : null;
        break;
      case "installed":
        out.installed = count(value);
        break;
      case "automatic":
        out.automatic = value === "on" ? true : value === "off" ? false : null;
        break;
      case "managed":
        out.managed = value === "yes" ? true : value === "no" ? false : null;
        break;
      case "security":
        out.waiting = count(value);
        break;
      case "securitypkg":
        if (value && out.waitingPackages.length < 50) out.waitingPackages.push(value);
        break;
      case "other":
        out.other = count(value);
        break;
      case "restart":
        out.restart = value === "yes" ? true : value === "no" ? false : null;
        break;
      case "restartpkg":
        if (value && !out.restartPackages.includes(value) && out.restartPackages.length < 20) {
          out.restartPackages.push(value);
        }
        break;
      case "lastinstalled": {
        const at = new Date(value);
        out.lastInstalledAt = Number.isNaN(at.getTime()) ? null : at.toISOString();
        break;
      }
      case "done":
        out.done = true;
        break;
    }
  }
  return out;
}

/** The check it ends with, when it got that far; earlier facts fill what a resumed run missed. */
export function checkOf(
  out: SecurityOutput,
  earlier: Omit<SecurityUpdatesCheckView, "at"> | null,
): Omit<SecurityUpdatesCheckView, "at"> | null {
  if (!out.done) return null;
  const family = out.family ?? earlier?.family ?? null;
  const system = out.system ?? earlier?.system ?? null;
  if (out.unsupported) {
    return {
      system,
      family: family ?? "other",
      unsupported: unsupportedText(out.unsupported, system),
      automatic: false,
      waiting: 0,
      waitingPackages: [],
      other: 0,
      restart: false,
      restartPackages: [],
      lastInstalledAt: null,
    };
  }
  if (family === null || out.automatic === null || out.waiting === null) return null;
  return {
    system,
    family,
    unsupported: null,
    automatic: out.automatic,
    ...(out.managed === false ? { managed: false } : {}),
    waiting: out.waiting,
    waitingPackages: out.waitingPackages,
    other: out.other ?? 0,
    restart: out.restart ?? false,
    restartPackages: out.restart ? out.restartPackages : [],
    lastInstalledAt: out.lastInstalledAt,
  };
}

/** Why Nearzero can't install them on this server (46.1). */
export function unsupportedText(
  reason: "system" | "centos" | "nosystemd",
  system: string | null,
): string {
  if (reason === "centos") return SECURITY_UPDATES_TEXT.unsupportedCentos;
  if (reason === "nosystemd") return SECURITY_UPDATES_TEXT.unsupportedNoSystemd(system);
  return SECURITY_UPDATES_TEXT.unsupported(system);
}

/** Why a script didn't finish, in words that follow "Couldn't check <server>: ". */
export function failureOf(out: SecurityOutput, user: string): string {
  if (out.sudo) return SECURITY_UPDATES_TEXT.noSudo(user);
  const last = out.lastLine?.replace(/[.\s]+$/, "");
  return last ? `${last}.` : "the script stopped without saying why.";
}

/** Update now's output as people read it: no markers, no progress counters, at most 64 KB. */
export function cleanOutput(text: string): string {
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\(Reading database \.\.\. (\d+%)?(?=\(Reading database)/g, "");
    if (
      line.startsWith("::nz::") ||
      line.startsWith("::nz-failed::") ||
      line.startsWith("::nz-sudo::")
    ) {
      continue;
    }
    if (line.startsWith("::nz-doing::")) lines.push(`${line.slice(12)}…`);
    else if (line.startsWith("::nz-note::") || line.startsWith("::nz-skip::"))
      lines.push(line.slice(11));
    else lines.push(line);
  }
  const joined = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return joined.length > OUTPUT_KEEP ? `…\n${joined.slice(-OUTPUT_KEEP)}` : joined;
}

// ---- Choice and record

interface Row {
  automatic: boolean | null;
  check_result: unknown;
  checked_at: Date | null;
  check_error: string | null;
  check_error_at: Date | null;
  waiting_since: Date | null;
  run_at: Date | null;
  run_finished_at: Date | null;
  run_installed: number | null;
  run_error: string | null;
  run_output: string | null;
  restart_notified: boolean;
}

async function rowOf(db: Db, target: string): Promise<Row | null> {
  const row = await db
    .selectFrom("security_updates")
    .select([
      "automatic",
      "check_result",
      "checked_at",
      "check_error",
      "check_error_at",
      "waiting_since",
      "run_at",
      "run_finished_at",
      "run_installed",
      "run_error",
      "run_output",
      "restart_notified",
    ])
    .where("target", "=", target)
    .executeTakeFirst();
  return row ?? null;
}

/** What a check job does on the server: make it match the person's choice, else only read. */
export function modeFor(
  choice: boolean | null,
  check: Pick<SecurityUpdatesCheckView, "automatic" | "unsupported" | "managed"> | null,
): SecurityMode {
  // An undecided server counts as on (46.2); one that can't have them never changes.
  if (check?.unsupported) return "check";
  if (choice === null) return "enable";
  // Without Nearzero's own settings, the system's may update Docker: write them either way.
  if (!check || check.managed === false || check.automatic !== choice) {
    return choice ? "enable" : "disable";
  }
  return "check";
}

async function upsert(
  db: Db,
  target: string,
  values: Partial<Omit<Row, "check_result">> & { check_result?: string | null },
) {
  await db
    .insertInto("security_updates")
    .values({ target, ...values })
    .onConflict((conflict) => conflict.column("target").doUpdateSet(values))
    .execute();
}

/** Since when each package of a check has waited: from the check before when it was there too. */
function waitingSince(
  row: Pick<Row, "check_result"> | null,
  check: Pick<SecurityUpdatesCheckView, "waitingPackages">,
  now: Date,
): Record<string, string> {
  const before = (row?.check_result as { waitingSince?: Record<string, unknown> } | null)
    ?.waitingSince;
  return Object.fromEntries(
    check.waitingPackages.map((name) => {
      const at = before?.[name];
      return [name, typeof at === "string" ? at : now.toISOString()];
    }),
  );
}

/** Since when the longest waiting update has waited; null when none waits. */
function oldestWaiting(
  check: Pick<SecurityUpdatesCheckView, "waiting">,
  since: Record<string, string>,
  now: Date,
): Date | null {
  if (check.waiting === 0) return null;
  const times = Object.values(since)
    .map((at) => Date.parse(at))
    .filter(Number.isFinite);
  return new Date(Math.min(now.getTime(), ...times));
}

/**
 * Keeps what a script found: the switch it changed, its check, and the "Server needs a restart"
 * notification the first time a restart is found (46.4). A check it didn't finish keeps the one
 * before and says why.
 */
export async function recordOutput(
  services: Pick<ControlServices, "db" | "log">,
  target: string,
  out: SecurityOutput,
  failure: string | null,
): Promise<void> {
  const { db, log } = services;
  const row = await rowOf(db, target);
  const now = new Date();
  // The first time it turned them on, that is the choice from now on (46.2).
  if (out.changed === true && (row?.automatic ?? null) === null) {
    await upsert(db, target, { automatic: true });
  }
  const check = failure === null ? checkOf(out, storedCheck(row?.check_result)) : null;
  if (!check) {
    await upsert(db, target, {
      check_error: failure ?? "the script stopped before it finished checking.",
      check_error_at: now,
    });
    return;
  }
  const restartNew = check.restart && !(row?.restart_notified ?? false);
  const since = waitingSince(row, check, now);
  await upsert(db, target, {
    check_result: JSON.stringify({ ...check, waitingSince: since }),
    checked_at: now,
    check_error: null,
    check_error_at: null,
    waiting_since: oldestWaiting(check, since, now),
    restart_notified: check.restart ? (row?.restart_notified ?? false) || restartNew : false,
  });
  if (!restartNew) return;
  const workspace = await eventWorkspace(db, target);
  if (!workspace) return;
  try {
    await db
      .insertInto("notification_outbox")
      .values({
        workspace_id: workspace.id,
        event: SERVER_RESTART_EVENT,
        dedupe_key: `restart-needed:${target}:${now.toISOString()}`,
        payload: JSON.stringify({
          server: { id: target, name: workspace.name },
          packages: check.restartPackages,
          foundAt: now.toISOString(),
        }),
      })
      .onConflict((conflict) => conflict.column("dedupe_key").doNothing())
      .execute();
  } catch (error) {
    // A lost notification never turns a good check into a failed one.
    log.warn("couldn't record the restart notification", { target, error });
  }
}

// ---- Running it through the runner

export async function serverUser(db: Db, target: string): Promise<string> {
  if (target === HOST_TARGET) return "root";
  const row = await db
    .selectFrom("server")
    .select("ssh_user")
    .where("id", "=", target)
    .executeTakeFirst();
  return row?.ssh_user ?? "root";
}

/** Why the runner couldn't run it, after "Couldn't check <server>: ". */
function runnerFailure(error: unknown): string {
  if (error instanceof NotResumable) return SECURITY_UPDATES_TEXT.restarted;
  if (error instanceof RunnerCommandError && error.runnerCode === "unsupported") {
    return `${SECURITY_UPDATES_TEXT.oldRunner}.`;
  }
  if (error instanceof AppError && error.code === "unavailable") {
    return `${SECURITY_UPDATES_TEXT.runnerOffline}.`;
  }
  const reason = reasonOf(error).replace(/[.\s]+$/, "");
  return `${reason}.`;
}

async function runOnServer(
  services: ControlServices,
  target: string,
  script: string,
  runId: string,
  resume: boolean,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ output: string; exitCode: number | null; timedOut: boolean }> {
  let output = "";
  const ops = new ServerOps(services, target, signal, { resume });
  const answer = (await ops.stream(
    "task.run",
    {
      runId,
      place: "server",
      shell: "bash",
      script,
      timeoutSeconds: Math.round(timeoutMs / 1000),
    },
    (text) => {
      output += text;
      if (output.length > 4 * OUTPUT_KEEP) output = output.slice(-2 * OUTPUT_KEEP);
    },
    timeoutMs + 120_000,
    { key: `security-updates:${runId}` },
  )) as TaskRunAnswer;
  return { output, exitCode: answer.exitCode, timedOut: answer.timedOut };
}

/** Another of this target's security jobs is running: this one waits its turn. */
async function otherRunning(db: Db, target: string, jobId: number): Promise<boolean> {
  const row = await db
    .selectFrom("job")
    .select("id")
    .where("kind", "in", [SECURITY_CHECK_JOB, SECURITY_RUN_JOB])
    .where("state", "=", "running")
    .where("id", "!=", jobId)
    .where(sql<boolean>`payload->>'target' = ${target}`)
    .executeTakeFirst();
  return row !== undefined;
}

export async function setupRunning(db: Db, target: string): Promise<boolean> {
  if (target === HOST_TARGET) return false;
  const row = await db
    .selectFrom("server")
    .select("setup_state")
    .where("id", "=", target)
    .executeTakeFirst();
  return row?.setup_state === "running";
}

const jobPayload = z.object({
  target: z.string().min(1).max(64),
  runId: z.string().uuid(),
  /** Check now asks for fresh package lists. */
  fresh: z.boolean().optional(),
});

export function securityCheckJob(services: ControlServices) {
  return defineJob({
    kind: SECURITY_CHECK_JOB,
    payload: jobPayload,
    // The second attempt only follows the script already going on the server.
    maxAttempts: 2,
    lane: "cleanup",
    retryDelayMs: () => 1_000,
    async run(payload, { db, log, job, signal }) {
      const { target } = payload;
      if (await otherRunning(db, target, job.id)) {
        throw new DeferJob(15_000, "another security updates job is running on this server");
      }
      if (await setupRunning(db, target)) throw new DeferJob(60_000, "setup is running");
      if (await serverRestarting(db, target, log)) {
        throw new DeferJob(15_000, "the server is restarting");
      }
      const row = await rowOf(db, target);
      const mode = modeFor(row?.automatic ?? null, storedCheck(row?.check_result));
      const script = securityRunnerScript(mode, payload.fresh ? LISTS_AGE_NOW : LISTS_AGE_DAILY);
      let result: Awaited<ReturnType<typeof runOnServer>>;
      try {
        result = await runOnServer(
          services,
          target,
          script,
          payload.runId,
          job.attempt > 1,
          signal,
          CHECK_TIMEOUT_MS,
        );
      } catch (error) {
        if (error instanceof HubStopping) throw error;
        await recordOutput(services, target, parseSecurityOutput(""), runnerFailure(error));
        log.info("a security updates check couldn't run", { target, reason: reasonOf(error) });
        return;
      }
      const out = parseSecurityOutput(result.output);
      const finished = out.done && result.exitCode === 0;
      const failure = finished
        ? null
        : result.timedOut
          ? "it didn't finish within 15 minutes."
          : failureOf(out, await serverUser(db, target));
      await recordOutput(services, target, out, failure);
    },
  });
}

export function securityRunJob(services: ControlServices) {
  return defineJob({
    kind: SECURITY_RUN_JOB,
    payload: jobPayload,
    // A second attempt only follows the run already going: updates never install twice at once.
    maxAttempts: 2,
    lane: "cleanup",
    retryDelayMs: () => 1_000,
    async run(payload, { db, log, job, signal }) {
      const { target } = payload;
      if (await otherRunning(db, target, job.id)) {
        throw new DeferJob(15_000, "another security updates job is running on this server");
      }
      // Setup replaces the runner, which would stop the updates half-way.
      if (await setupRunning(db, target)) throw new DeferJob(60_000, "setup is running");
      if (await serverRestarting(db, target, log)) {
        throw new DeferJob(15_000, "the server is restarting");
      }
      let result: Awaited<ReturnType<typeof runOnServer>>;
      try {
        result = await runOnServer(
          services,
          target,
          securityRunnerScript("update", LISTS_AGE_NOW),
          payload.runId,
          job.attempt > 1,
          signal,
          RUN_TIMEOUT_MS,
        );
      } catch (error) {
        if (error instanceof HubStopping) throw error;
        const reason = runnerFailure(error);
        await upsert(db, target, { run_finished_at: new Date(), run_error: reason });
        log.info("Update now couldn't run", { target, reason: reasonOf(error) });
        // Part of it may have been installed.
        await enqueueCheck(db, target, false);
        return;
      }
      const out = parseSecurityOutput(result.output);
      const finished = out.done && result.exitCode === 0;
      const error = finished
        ? null
        : result.timedOut
          ? "it didn't finish within 30 minutes."
          : failureOf(out, await serverUser(db, target));
      await upsert(db, target, {
        run_finished_at: new Date(),
        run_installed: out.installed,
        run_error: error,
        run_output: cleanOutput(result.output),
      });
      // A run that finished ends with a check; after one that didn't, a check follows (46.5).
      if (finished) await recordOutput(services, target, out, null);
      else await enqueueCheck(db, target, false);
    },
  });
}

// ---- Every day

/** Every target the daily check covers: the Nearzero host and every server that is set up. */
async function securityTargets(db: Db): Promise<string[]> {
  const servers = await db
    .selectFrom("server")
    .select("id")
    .where("setup_state", "=", "ready")
    .execute();
  return [HOST_TARGET, ...servers.map((row) => row.id)];
}

/** Whether Update now is installing on a server, or about to. */
export function updatesInstalling(db: Db, target: string): Promise<boolean> {
  return pending(db, target, [SECURITY_RUN_JOB], ["queued", "running"]);
}

/** Whether a check runs there now: it may be installing the updater itself. */
export function securityCheckRunning(db: Db, target: string): Promise<boolean> {
  return pending(db, target, [SECURITY_CHECK_JOB, SECURITY_RUN_JOB], ["running"]);
}

async function pending(db: Db, target: string, kinds: string[], states: ("queued" | "running")[]) {
  const row = await db
    .selectFrom("job")
    .select("id")
    .where("kind", "in", kinds)
    .where("state", "in", states)
    .where(sql<boolean>`payload->>'target' = ${target}`)
    .executeTakeFirst();
  return row !== undefined;
}

/** Whether the target is set up, so its runner can run a check (the host always is). */
export async function isReady(db: Db, target: string): Promise<boolean> {
  if (target === HOST_TARGET) return true;
  const row = await db
    .selectFrom("server")
    .select("setup_state")
    .where("id", "=", target)
    .executeTakeFirst();
  return row?.setup_state === "ready";
}

/**
 * Whether a target's daily check is due: a day after the last, 6 hours after one that failed, and
 * at once when the server made the restart the last check asked for (`restarted`).
 */
export function checkDue(
  row: Pick<Row, "checked_at" | "check_error_at"> | null,
  nowMs: number,
  restarted: Date | null = null,
): boolean {
  const checked = row?.checked_at?.getTime() ?? null;
  const failed = row?.check_error_at?.getTime() ?? null;
  if (restarted && (failed === null || failed < restarted.getTime())) return true;
  if (
    failed !== null &&
    (checked === null || failed > checked) &&
    nowMs - failed < RETRY_FAILED_AFTER_MS
  ) {
    return false;
  }
  return checked === null || nowMs - checked >= CHECK_EVERY_MS;
}

/** When a server made the restart its last check asked for; null when it hasn't, or none was. */
async function restartMade(db: Db, target: string, row: Row | null): Promise<Date | null> {
  if (!storedCheck(row?.check_result)?.restart) return null;
  const started = await startedAt(db, target);
  return restartedSince(started, row?.checked_at ?? null) ? started : null;
}

export async function securityTick(db: Db, nowMs = Date.now()): Promise<number> {
  let started = 0;
  const queue = new JobQueue(db, { workerId: "scheduler" });
  const hour = new Date(Math.floor(nowMs / TICK_MS) * TICK_MS).toISOString();
  for (const target of await securityTargets(db)) {
    const row = await rowOf(db, target);
    if (!checkDue(row, nowMs, await restartMade(db, target, row))) continue;
    if (await pending(db, target, [SECURITY_CHECK_JOB, SECURITY_RUN_JOB], ["queued", "running"]))
      continue;
    const result = await queue.enqueue({
      kind: SECURITY_CHECK_JOB,
      payload: { target, runId: crypto.randomUUID() },
      maxAttempts: 2,
      idempotencyKey: `security-check:${target}:${hour}`,
    });
    if (result.created) started++;
  }
  return started;
}

export async function scheduleSecurityTick(db: Db, nowMs = Date.now()): Promise<void> {
  const at = new Date(Math.floor(nowMs / TICK_MS) * TICK_MS + TICK_MS);
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: SECURITY_TICK_JOB,
    payload: {},
    maxAttempts: 3,
    delayMs: Math.max(0, at.getTime() - nowMs),
    idempotencyKey: `security-updates-tick:${at.toISOString()}`,
  });
}

export const securityTickJob = defineJob({
  kind: SECURITY_TICK_JOB,
  payload: z.object({}),
  maxAttempts: 3,
  lane: "schedule",
  async run(_payload, { db }) {
    try {
      await securityTick(db);
    } finally {
      await scheduleSecurityTick(db);
    }
  },
});

// ---- What people see and do (46.3, 46.5)

function viewOf(
  row: Row | null,
  checking: boolean,
  installing: boolean,
  lastRestart: ServerRestartView | null,
): SecurityUpdatesView {
  const check = storedCheck(row?.check_result);
  const failedLater =
    row?.check_error_at &&
    (!row.checked_at || row.check_error_at > row.checked_at) &&
    row.check_error;
  return {
    automatic: row?.automatic ?? true,
    check: check && row?.checked_at ? { ...check, at: row.checked_at.toISOString() } : null,
    checkError: failedLater
      ? { at: (row.check_error_at as Date).toISOString(), message: row.check_error as string }
      : null,
    checking,
    installing,
    lastRun: row?.run_at
      ? {
          at: row.run_at.toISOString(),
          finishedAt: row.run_finished_at?.toISOString() ?? null,
          installed: row.run_installed,
          error: row.run_error,
          output: row.run_output ?? "",
        }
      : null,
    lastRestart,
  };
}

async function targetView(
  services: ControlServices,
  actor: WorkspaceActor,
  target: string,
): Promise<SecurityUpdatesView> {
  const { db } = services;
  const [row, checking, installing, restarts] = await Promise.all([
    rowOf(db, target),
    pending(db, target, [SECURITY_CHECK_JOB], ["queued", "running"]),
    pending(db, target, [SECURITY_RUN_JOB], ["queued", "running"]),
    restartViews(services, [target], actor.access),
  ]);
  const view = viewOf(row, checking, installing, restarts.get(target) ?? null);
  // Restarted since: the next check says the rest, but the restart itself is done.
  if (view.check?.restart && (await restartMade(db, target, row))) {
    view.check = { ...view.check, restart: false, restartPackages: [] };
  }
  return view;
}

export async function securityView(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<SecurityUpdatesView> {
  const target = await resolveTarget(services, actor, id, "server.see");
  return targetView(services, actor, target.key);
}

export async function enqueueCheck(db: Db, target: string, fresh: boolean): Promise<void> {
  // One waiting is enough: it decides what to do when it starts.
  if (await pending(db, target, [SECURITY_CHECK_JOB], ["queued"])) return;
  await new JobQueue(db, { workerId: "api" }).enqueue({
    kind: SECURITY_CHECK_JOB,
    payload: { target, runId: crypto.randomUUID(), ...(fresh ? { fresh: true } : {}) },
    maxAttempts: 2,
    idempotencyKey: `security-check-now:${target}:${crypto.randomUUID()}`,
  });
}

/** Check now, and the check when the Security tab opens on an old one (46.4). */
export async function checkSecurityNow(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<SecurityUpdatesView> {
  const target = await resolveTarget(services, actor, id, "server.see");
  if (!(await isReady(services.db, target.key))) {
    throw new AppError("conflict", SECURITY_UPDATES_TEXT.notSetUp(target.name));
  }
  if (!(await setupRunning(services.db, target.key))) {
    await enqueueCheck(services.db, target.key, true);
  }
  return targetView(services, actor, target.key);
}

export async function setSecurityAutomatic(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  automatic: boolean,
): Promise<SecurityUpdatesView> {
  const target = await resolveTarget(services, actor, id, "server.manage");
  if (await setupRunning(services.db, target.key)) {
    throw new AppError("conflict", SECURITY_UPDATES_TEXT.setupRunning(target.name));
  }
  await upsert(services.db, target.key, { automatic });
  // A server not set up yet gets the choice with setup's step 16.
  if (await isReady(services.db, target.key)) await enqueueCheck(services.db, target.key, false);
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "server.security-updates-changed",
    workspaceId: target.serverId ? actor.workspace.id : null,
    target: { kind: target.serverId ? "server" : "host", id: target.key },
    details: { automatic },
  });
  return targetView(services, actor, target.key);
}

/** Update now (46.5): one at a time per server, and not while it is being set up. */
export async function startSecurityUpdates(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<SecurityUpdatesView> {
  const target = await resolveTarget(services, actor, id, "server.manage");
  const { db } = services;
  if (await setupRunning(db, target.key)) {
    throw new AppError("conflict", SECURITY_UPDATES_TEXT.setupRunning(target.name));
  }
  if (!(await isReady(db, target.key))) {
    throw new AppError("conflict", SECURITY_UPDATES_TEXT.notSetUp(target.name));
  }
  await db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`security-updates-now:${target.key}`}))`.execute(
      trx,
    );
    // A restart takes this lock too (server-restart.ts): never both.
    await sql`select pg_advisory_xact_lock(hashtext(${`deploy-server:${target.key}`}))`.execute(
      trx,
    );
    if (await pending(trx, target.key, [SECURITY_RUN_JOB], ["queued", "running"])) {
      throw new AppError("conflict", SECURITY_UPDATES_TEXT.busy(target.name));
    }
    if (await serverRestarting(trx, target.key, services.log)) {
      throw new AppError("conflict", SERVER_RESTART_TEXT.busy(target.name));
    }
    await new JobQueue(trx, { workerId: "api" }).enqueue({
      kind: SECURITY_RUN_JOB,
      payload: { target: target.key, runId: crypto.randomUUID() },
      maxAttempts: 2,
      idempotencyKey: `security-updates-now:${target.key}:${crypto.randomUUID()}`,
    });
    await upsert(trx, target.key, {
      run_at: new Date(),
      run_finished_at: null,
      run_installed: null,
      run_error: null,
      run_output: null,
    });
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "server.security-updates-started",
    workspaceId: target.serverId ? actor.workspace.id : null,
    target: { kind: target.serverId ? "server" : "host", id: target.key },
    details: {},
  });
  return targetView(services, actor, target.key);
}

/** Setup's step 16 (spec 9.3): turns them on, or off when they were turned off for the server. */
export async function setupSecurityMode(db: Db, serverId: string): Promise<SecurityMode> {
  const row = await rowOf(db, serverId);
  return row?.automatic === false ? "disable" : "enable";
}
