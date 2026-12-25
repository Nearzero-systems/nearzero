import {
  AppError,
  NEARZERO_LABELS,
  SECURITY_UPDATES_TEXT,
  SERVER_RESTART_TEXT,
  type SecurityUpdatesView,
  type TaskRunAnswer,
} from "@nearzero/shared";
import { type Selectable, sql, type Updateable } from "kysely";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import { stackRank } from "../compose-runtime/runtime.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { DeferJob, defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import { HubStopping } from "../runners/hub.ts";
import { resolveTarget } from "../servers/targets.ts";
import { type ContainerSummary, ServerOps } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import { setupBus } from "./log.ts";
import { workOnServer } from "./runner-update.ts";
import {
  enqueueCheck,
  isReady,
  parseSecurityOutput,
  securityCheckRunning,
  securityView,
  serverUser,
  setupRunning,
  updatesInstalling,
} from "./security-updates.ts";
import {
  type RestartContainer,
  readContainers,
  serverRestarting,
  stillDown,
} from "./server-restart-state.ts";
import type { ServerRestartTable } from "./tables.ts";

/**
 * Restarting a server from Nearzero (spec 46.7), and seeing to it that its services run again.
 *
 * One job per restart, which works in short steps and puts itself back in the queue between them:
 * where it is lives in the restart's row, so it holds no lane while a server boots, and it goes on
 * where it was after Nearzero itself restarted (the Nearzero host restarts with it).
 *
 * - stopping: notes the services' containers that run, checks that Docker and the runner start at
 *   boot, saves which boot this is, then asks the server to restart. The boot is saved first, so a
 *   job that runs again never asks twice.
 * - waiting: until a runner answers from another boot.
 * - checking: until what ran before runs again; what stays down is started.
 *
 * New work for the server waits meanwhile (the hub holds it, deploys stay queued).
 */

export const SERVER_RESTART_JOB = "servers.restart";

/** How long each part may take; tests shorten them. */
export const restartTimes = {
  /** Between two looks. */
  pollMs: 3_000,
  /** For work that ends by itself before the server is asked. */
  busyMs: 2 * 60_000,
  /** A server asked to restart is still on the same boot. */
  sameBootMs: 5 * 60_000,
  /** For it to come back. */
  backMs: 15 * 60_000,
  /** What comes back by itself gets this long before Nearzero starts the rest. */
  aloneMs: 20_000,
  /** Everything runs for this long before it counts. */
  steadyMs: 10_000,
  /** For its services to run again. */
  servicesMs: 5 * 60_000,
  /**
   * After a start, before a container that didn't stay up is started again: once more, then a
   * last time. One that ends until its database has recovered gets there.
   */
  againMs: [30_000, 90_000],
  /** Nearzero itself was away for this long between two looks: its services get their time anew. */
  gapMs: 60_000,
  scriptMs: 60_000,
};

const KEPT_PER_TARGET = 20;
const SWARM_TASK = "com.docker.swarm.task.id";
const NEARZERO = { kind: "system" as const, personId: null, label: "Nearzero" };

type Row = Selectable<ServerRestartTable>;

// ---- On the server

/** A POSIX script, run as root: by itself, or through `sudo -n` (as securityRunnerScript does). */
function asRoot(body: string): string {
  return [
    `nz_body='${body.replaceAll("'", "'\\''")}'`,
    'if [ "$(id -u)" = 0 ]; then exec sh -c "$nz_body"; fi',
    'if ! command -v sudo >/dev/null 2>&1; then echo "::nz-sudo::missing"; exit 3; fi',
    'exec sudo -n -- sh -c "$nz_body"',
    "",
  ].join("\n");
}

const INIT = [
  "nz_init=none",
  "if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then nz_init=systemd",
  "elif [ -d /run/openrc ] && command -v rc-update >/dev/null 2>&1; then nz_init=openrc; fi",
].join("\n");

/** Which boot this is: the kernel's, and process 1's start (a container keeps its host's kernel). */
const BOOT =
  "echo \"::nz::boot $(cat /proc/sys/kernel/random/boot_id)-$(sed 's/^.*) //' /proc/1/stat | cut -d' ' -f20)\"";

/** Everything that has to be true before the server is asked: it changes only what starts at boot. */
const PREPARE = `${INIT}
if [ "$nz_init" = none ]; then echo "::nz::refused no-init"; exit 4; fi
nz_at_boot() {
  if [ "$nz_init" = openrc ]; then rc-update show default 2>/dev/null | grep -qw "$1"; return; fi
  case "$(systemctl is-enabled "$1" 2>/dev/null)" in
    enabled|static|indirect|generated|alias) return 0 ;;
  esac
  return 1
}
nz_set_at_boot() {
  if [ "$nz_init" = openrc ]; then rc-update add "$1" default >/dev/null 2>&1; return; fi
  systemctl enable "$1" >/dev/null 2>&1
}
nz_there() {
  if [ "$nz_init" = openrc ]; then [ -e "/etc/init.d/$1" ]; return; fi
  systemctl cat "$1" >/dev/null 2>&1
}
for nz_unit in docker nearzero-runner; do
  nz_there "$nz_unit" || continue
  nz_at_boot "$nz_unit" || nz_set_at_boot "$nz_unit" || true
  nz_at_boot "$nz_unit" || { echo "::nz::refused $nz_unit"; exit 5; }
done
${BOOT}`;

/**
 * Asks for the restart: a few seconds from now where systemd can time it, so this script's answer
 * arrives, else right away after answering. Nothing is left in the background: on the Nearzero
 * host this runs in a helper container, and what outlives its script is ended with it.
 */
const RESTART = `${INIT}
if [ "$nz_init" = systemd ]; then
  if systemd-run --on-active=3 --timer-property=AccuracySec=500ms systemctl reboot -i >/dev/null 2>&1; then
    echo "::nz::restarting"; exit 0
  fi
  echo "::nz::restarting"
  systemctl --no-block reboot -i
else
  echo "::nz::restarting"
  reboot
fi`;

export const restartScripts = {
  prepare: asRoot(PREPARE),
  restart: asRoot(RESTART),
  boot: asRoot(BOOT),
};

interface Answer {
  boot: string | null;
  refused: string | null;
  restarting: boolean;
  /** Why it didn't finish, after "Couldn't restart <server>: ". */
  problem: string | null;
}

export function readAnswer(text: string, exitCode: number | null, user: string): Answer {
  const value = (key: string) =>
    new RegExp(`^::nz::${key} (\\S+)\\s*$`, "m").exec(text)?.[1] ?? null;
  const out = parseSecurityOutput(text);
  const refused = value("refused");
  const problem = out.sudo
    ? `${SECURITY_UPDATES_TEXT.noSudo(user)}.`
    : refused === "no-init"
      ? SERVER_RESTART_TEXT.noInit
      : refused === "docker"
        ? SERVER_RESTART_TEXT.dockerNotAtBoot
        : refused
          ? SERVER_RESTART_TEXT.runnerNotAtBoot
          : exitCode === 0
            ? null
            : `${(out.lastLine ?? "the server stopped without saying why").replace(/[.\s]+$/, "")}.`;
  return {
    boot: value("boot"),
    refused,
    restarting: /^::nz::restarting\s*$/m.test(text),
    problem,
  };
}

async function runScript(ops: ServerOps, script: string, user: string): Promise<Answer> {
  let text = "";
  const answer = (await ops.stream(
    "task.run",
    {
      runId: crypto.randomUUID(),
      place: "server",
      shell: "sh",
      script,
      timeoutSeconds: Math.round(restartTimes.scriptMs / 1000),
    },
    (chunk) => {
      text = (text + chunk).slice(-64 * 1024);
    },
    restartTimes.scriptMs + 30_000,
  )) as TaskRunAnswer;
  return readAnswer(text, answer.exitCode, user);
}

// ---- The row

async function load(services: ControlServices, id: string): Promise<Row | null> {
  const row = await services.db
    .selectFrom("server_restart")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  return row ?? null;
}

async function save(
  services: ControlServices,
  id: string,
  values: Updateable<ServerRestartTable> = {},
): Promise<void> {
  await services.db
    .updateTable("server_restart")
    .set({ ...values, updated_at: new Date() })
    .where("id", "=", id)
    .where("state", "=", "running")
    .execute();
}

/** The hold on each target's new work, from the first step to the end of the restart. */
const holds = new WeakMap<object, Map<string, () => void>>();

function hold(services: ControlServices, target: string): void {
  const held = holds.get(services.runners) ?? new Map<string, () => void>();
  holds.set(services.runners, held);
  if (held.has(target)) return;
  // As long as the slowest restart, so nothing goes to a server that is still starting.
  const { busyMs, backMs, servicesMs } = restartTimes;
  held.set(target, services.runners.holdWork(target, busyMs + backMs + servicesMs));
}

function letGo(services: ControlServices, target: string): void {
  const held = holds.get(services.runners);
  held?.get(target)?.();
  held?.delete(target);
}

type Ending = { ok: true; down: RestartContainer[] } | { ok: false; kind: string; reason: string };

async function finish(services: ControlServices, row: Row, ending: Ending): Promise<void> {
  const { db, log } = services;
  const now = new Date();
  const done = await db
    .updateTable("server_restart")
    .set({
      ...(ending.ok
        ? { state: "succeeded" as const, down: JSON.stringify(ending.down) }
        : { state: "failed" as const, failure_kind: ending.kind, reason: ending.reason }),
      finished_at: now,
      updated_at: now,
    })
    .where("id", "=", row.id)
    .where("state", "=", "running")
    .returningAll()
    .executeTakeFirst();
  letGo(services, row.target);
  if (!done) return;
  const before = readContainers(done.containers);
  const started = Object.keys((done.starts as Starts | null) ?? {});
  const names = await serviceNames(services, before);
  const named = (items: readonly RestartContainer[]) => [
    ...new Set(items.map((item) => names.get(item.service) ?? item.service)),
  ];
  const details = {
    result: ending.ok ? "restarted" : "failed",
    services: new Set(before.map((item) => item.service)).size,
    started: named(before.filter((item) => started.includes(item.id))),
    down: ending.ok ? named(ending.down) : [],
    ...(ending.ok ? {} : { kind: ending.kind, reason: ending.reason }),
  };
  await recordAudit(db, log, NEARZERO, {
    action: "server.restart-finished",
    workspaceId: done.workspace_id,
    target: { kind: done.workspace_id ? "server" : "host", id: done.target },
    details,
  });
  log.info("a server's restart ended", { target: done.target, ...details });
  await prune(services, done.target);
  if (ending.ok) await enqueueCheck(db, done.target, false);
  setupBus.emit(done.target, { type: "server" });
}

async function serviceNames(
  services: ControlServices,
  containers: readonly RestartContainer[],
): Promise<Map<string, string>> {
  const rows = await serviceRows(services, containers);
  return new Map(rows.map((row) => [row.id, row.name]));
}

async function serviceRows(services: ControlServices, containers: readonly RestartContainer[]) {
  const ids = [...new Set(containers.map((item) => item.service))];
  if (ids.length === 0) return [];
  return services.db
    .selectFrom("service")
    .select(["id", "name", "kind", "status", "settings"])
    .where(sql<boolean>`id::text = any(${sql.val(ids)}::text[])`)
    .execute();
}

async function prune(services: ControlServices, target: string): Promise<void> {
  const old = await services.db
    .selectFrom("server_restart")
    .select("id")
    .where("target", "=", target)
    .where("state", "!=", "running")
    .orderBy("created_at", "desc")
    .offset(KEPT_PER_TARGET)
    .limit(1_000)
    .execute();
  if (old.length === 0) return;
  await services.db
    .deleteFrom("server_restart")
    .where(
      "id",
      "in",
      old.map((item) => item.id),
    )
    .execute();
}

// ---- The job

export function serverRestartJob(services: ControlServices) {
  return defineJob({
    kind: SERVER_RESTART_JOB,
    payload: z.object({ restartId: z.string().uuid() }),
    // Each attempt is one short step; only Nearzero stopping in the middle of one uses it up.
    maxAttempts: 10,
    lane: "setup",
    retryDelayMs: () => 2_000,
    async run({ restartId }, { signal }) {
      const row = await load(services, restartId);
      if (row?.state !== "running") {
        if (row) letGo(services, row.target);
        return;
      }
      hold(services, row.target);
      let again = true;
      try {
        again = await takeStep(services, row, signal);
      } catch (error) {
        if (signal.aborted || services.runners.stopping || error instanceof HubStopping)
          throw error;
        services.log.warn("a server's restart failed", { target: row.target, error });
        await finish(services, row, {
          ok: false,
          kind: "internal",
          reason: (error as Error).message || SERVER_RESTART_TEXT.stalled,
        });
        return;
      }
      if (!again) return;
      await save(services, row.id);
      throw new DeferJob(restartTimes.pollMs, "the server is restarting");
    },
  });
}

/** One step of a restart; true when there is more to come. */
async function takeStep(
  services: ControlServices,
  row: Row,
  signal: AbortSignal,
): Promise<boolean> {
  const ops = new ServerOps(services, row.target, signal, { throughHold: true });
  if (row.step === "stopping") return stopIt(services, ops, row);
  if (row.step === "waiting") return waitForIt(services, ops, row);
  return checkServices(services, ops, row);
}

const since = (date: Date | null) => (date ? Date.now() - date.getTime() : 0);

async function stopIt(services: ControlServices, ops: ServerOps, row: Row): Promise<boolean> {
  const { db, runners } = services;
  const fail = async (kind: string, reason: string) => {
    await finish(services, row, { ok: false, kind, reason });
    return false;
  };
  const live = runners.connection(row.target);
  if (!live) return fail("offline", SERVER_RESTART_TEXT.lostRunner);
  // A security check may be installing unattended-upgrades; other work was refused at the start.
  // A picture of an app for its card isn't waited for: it can take minutes to download the
  // browser, and the next deploy takes a new one.
  const work = runners.workInProgress(row.target).filter((kind) => kind !== "site.screenshot");
  if (work.length > 0 || (await securityCheckRunning(db, row.target))) {
    if (since(row.created_at) < restartTimes.busyMs) return true;
    return fail("busy", SERVER_RESTART_TEXT.stillBusy);
  }
  const user = await serverUser(db, row.target);
  const ready = await runScript(ops, restartScripts.prepare, user);
  if (ready.problem || !ready.boot) {
    return fail(ready.refused ?? "script", ready.problem ?? SERVER_RESTART_TEXT.lostRunner);
  }
  const list = (await ops.command("container.list", {
    all: true,
    labels: [],
  })) as ContainerSummary[];
  await save(services, row.id, {
    step: "waiting",
    boot_before: ready.boot,
    runner_before: live.startedAt,
    containers: JSON.stringify(running(list)),
    sent_at: new Date(),
  });
  setupBus.emit(row.target, { type: "server" });
  let asked: Answer | null = null;
  try {
    asked = await runScript(ops, restartScripts.restart, user);
  } catch (error) {
    if (error instanceof HubStopping) throw error;
    // The server may have gone before it answered; waiting tells.
  }
  if (asked && !asked.restarting) {
    return fail("script", asked.problem ?? SERVER_RESTART_TEXT.notRestarted);
  }
  return true;
}

/** The services' containers that run, Nearzero's own aside. */
export function running(list: readonly ContainerSummary[]): RestartContainer[] {
  return list.flatMap((item) => {
    const service = item.labels[NEARZERO_LABELS.service];
    if (!service || item.labels[NEARZERO_LABELS.component] || item.state !== "running") return [];
    return [
      {
        id: item.id,
        service,
        healthy: !/\((unhealthy|health: starting)\)/i.test(item.status),
        swarm: item.labels[SWARM_TASK] !== undefined,
      },
    ];
  });
}

async function waitForIt(services: ControlServices, ops: ServerOps, row: Row): Promise<boolean> {
  const live = services.runners.connection(row.target);
  const waited = since(row.sent_at);
  if (!live) {
    if (waited < restartTimes.backMs) return true;
    await finish(services, row, {
      ok: false,
      kind: "no_return",
      reason: "it hasn't come back.",
    });
    return false;
  }
  // The runner process from before is still there, so the server is too.
  if (live.startedAt === null || live.startedAt !== row.runner_before) {
    const answer = await runScript(
      ops,
      restartScripts.boot,
      await serverUser(services.db, row.target),
    ).catch((error: unknown) => {
      if (error instanceof HubStopping) throw error;
      // It is still starting: ask again.
      return null;
    });
    if (answer?.boot && answer.boot !== row.boot_before) {
      await save(services, row.id, { step: "checking", back_at: new Date() });
      setupBus.emit(row.target, { type: "server" });
      return true;
    }
    if (!answer?.boot && waited < restartTimes.backMs) return true;
  }
  if (waited < restartTimes.sameBootMs) return true;
  await finish(services, row, {
    ok: false,
    kind: "not_restarted",
    reason: SERVER_RESTART_TEXT.notRestarted,
  });
  return false;
}

async function checkServices(
  services: ControlServices,
  ops: ServerOps,
  row: Row,
): Promise<boolean> {
  const known = new Map(
    (await serviceRows(services, readContainers(row.containers))).map((item) => [item.id, item]),
  );
  // One that someone stopped or deleted meanwhile is neither waited for nor started.
  const wanted = (item: RestartContainer) =>
    (known.get(item.service)?.status ?? "stopped") !== "stopped";
  // Nearzero was away in between (its own update): nothing was looked at or started meanwhile.
  if (since(row.updated_at) >= restartTimes.gapMs) {
    await save(services, row.id, { back_at: new Date() });
    return true;
  }
  const before = readContainers(row.containers);
  const late = since(row.back_at) >= restartTimes.servicesMs;
  let list: ContainerSummary[];
  try {
    list = (await ops.command("container.list", { all: true, labels: [] })) as ContainerSummary[];
  } catch (error) {
    if (error instanceof HubStopping) throw error;
    // Docker is still starting, or the runner went for a moment.
    if (!late) return true;
    await finish(services, row, { ok: true, down: before.filter(wanted) });
    return false;
  }
  const down = stillDown(before, list).filter(wanted);
  if (down.length === 0) {
    if (row.good_since && since(row.good_since) >= restartTimes.steadyMs) {
      await finish(services, row, { ok: true, down });
      return false;
    }
    if (!row.good_since) await save(services, row.id, { good_since: new Date() });
    return true;
  }
  if (late) {
    await finish(services, row, { ok: true, down });
    return false;
  }
  if (row.good_since) await save(services, row.id, { good_since: null });
  if (since(row.back_at) >= restartTimes.aloneMs) {
    await startThem(services, ops, row, down, list, known);
  }
  return true;
}

/** How often Nearzero started a container that stayed down, and when it last did. */
type Starts = Record<string, { times: number; at: string }>;

/** Whether it may be started now: not again until the last start had its time. */
function mayStart(started: Starts[string] | undefined): boolean {
  if (!started) return true;
  const wait = restartTimes.againMs[started.times - 1];
  return wait !== undefined && Date.now() - Date.parse(started.at) >= wait;
}

/** Starts what stayed down: databases first, and a stack's services in its own order. */
async function startThem(
  services: ControlServices,
  ops: ServerOps,
  row: Row,
  down: readonly RestartContainer[],
  list: readonly ContainerSummary[],
  rows: ReadonlyMap<string, Awaited<ReturnType<typeof serviceRows>>[number]>,
): Promise<void> {
  const starts: Starts = { ...((row.starts as Starts | null) ?? {}) };
  const byId = new Map(list.map((item) => [item.id, item]));
  const wanted = down
    .flatMap((item) => {
      const container = byId.get(item.id);
      const stopped = container && ["created", "exited"].includes(container.state);
      if (!stopped || item.swarm || !mayStart(starts[item.id])) return [];
      const service = rows.get(item.service);
      return [
        {
          container,
          first: service && !["application", "compose"].includes(service.kind) ? 0 : 1,
          rank: stackRank(service?.settings ?? null)(container),
        },
      ];
    })
    .sort((a, b) => a.first - b.first || a.rank - b.rank);
  if (wanted.length === 0) return;
  const at = new Date().toISOString();
  for (const { container } of wanted) {
    starts[container.id] = { times: (starts[container.id]?.times ?? 0) + 1, at };
  }
  await save(services, row.id, { starts: JSON.stringify(starts) });
  for (const { container } of wanted) {
    try {
      await ops.command("container.start", { id: container.id }, 60_000);
    } catch (error) {
      if (error instanceof HubStopping) throw error;
      services.log.info("a container didn't start after its server restarted", {
        target: row.target,
        container: container.name,
        reason: (error as Error).message,
      });
    }
  }
}

/**
 * A runner connected (runners/wiring.ts): a server given up on after its restart is back after
 * all, so its services are checked as they would have been.
 */
export async function onServerBack(services: ControlServices, target: string): Promise<void> {
  const last = await services.db
    .selectFrom("server_restart")
    .select(["id", "state", "failure_kind"])
    .where("target", "=", target)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  if (last?.state !== "failed" || last.failure_kind !== "no_return") return;
  await services.db.transaction().execute(async (trx) => {
    const reopened = await trx
      .updateTable("server_restart")
      .set({
        state: "running",
        failure_kind: null,
        reason: null,
        finished_at: null,
        updated_at: new Date(),
        // The limits count from now: it is starting, and may not answer at once.
        sent_at: new Date(),
      })
      .where("id", "=", last.id)
      .where("state", "=", "failed")
      .returning("id")
      .executeTakeFirst();
    if (!reopened) return;
    const job = await new JobQueue(trx, { workerId: "control-api" }).enqueue({
      kind: SERVER_RESTART_JOB,
      payload: { restartId: last.id },
      maxAttempts: 10,
      idempotencyKey: `server-restart:${last.id}:${crypto.randomUUID()}`,
    });
    await trx
      .updateTable("server_restart")
      .set({ job_id: job.id })
      .where("id", "=", last.id)
      .execute();
  });
}

// ---- Restart (46.7)

export async function restartServer(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<SecurityUpdatesView> {
  const { db, runners } = services;
  const target = await resolveTarget(services, actor, id, "server.manage");
  const refuse = (message: string) => new AppError("conflict", message);
  const setUp = async (on: Db) => {
    if (await setupRunning(on, target.key)) {
      throw refuse(SECURITY_UPDATES_TEXT.setupRunning(target.name));
    }
    if (!(await isReady(on, target.key))) {
      throw refuse(SERVER_RESTART_TEXT.notSetUp(target.name));
    }
  };
  await setUp(db);
  if (await serverRestarting(db, target.key, services.log)) {
    throw refuse(SERVER_RESTART_TEXT.already(target.name));
  }
  if (!runners.isOnline(target.key)) throw refuse(SERVER_RESTART_TEXT.offline(target.name));
  await db.transaction().execute(async (trx) => {
    if (target.serverId) {
      // Setup, a runner update and a delete lock the same row to start.
      await trx
        .selectFrom("server")
        .select("id")
        .where("id", "=", target.serverId)
        .forUpdate()
        .executeTakeFirst();
      // One that started while this waited for the row.
      await setUp(trx);
      const updating = await trx
        .selectFrom("runner_update")
        .select("id")
        .where("server_id", "=", target.serverId)
        .where("state", "=", "running")
        .executeTakeFirst();
      if (updating) throw refuse(SERVER_RESTART_TEXT.runnerUpdating(target.name));
    }
    // Every deploy takes this lock to start (deploys/queue.ts).
    await sql`select pg_advisory_xact_lock(hashtext(${`deploy-server:${target.key}`}))`.execute(
      trx,
    );
    if (await updatesInstalling(trx, target.key)) {
      throw refuse(SECURITY_UPDATES_TEXT.busy(target.name));
    }
    const work = await workOnServer(trx, target.key);
    if (work) throw refuse(SERVER_RESTART_TEXT.work(target.name, work));
    const row = await trx
      .insertInto("server_restart")
      .values({
        target: target.key,
        workspace_id: target.serverId ? actor.workspace.id : null,
        requested_by: actor.personId,
      })
      .onConflict((conflict) =>
        conflict.column("target").where("state", "=", "running").doNothing(),
      )
      .returning("id")
      .executeTakeFirst();
    if (!row) throw refuse(SERVER_RESTART_TEXT.already(target.name));
    const job = await new JobQueue(trx, { workerId: "api" }).enqueue({
      kind: SERVER_RESTART_JOB,
      payload: { restartId: row.id },
      maxAttempts: 10,
      idempotencyKey: `server-restart:${row.id}`,
    });
    await trx
      .updateTable("server_restart")
      .set({ job_id: job.id })
      .where("id", "=", row.id)
      .execute();
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "server.restart-started",
    workspaceId: target.serverId ? actor.workspace.id : null,
    target: { kind: target.serverId ? "server" : "host", id: target.key },
    details: {},
  });
  setupBus.emit(target.key, { type: "server" });
  return securityView(services, actor, id);
}
