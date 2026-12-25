import {
  ACCESS_MESSAGES,
  AppError,
  deleteWhileRunnerUpdateMessage,
  deleteWhileSetupMessage,
  isProductionEnvironment,
  RUNNER_CLOSE,
  SERVER_MESSAGES,
  SERVER_RESTART_TEXT,
  SETUP_MESSAGES,
  type ServerRemovalResult,
} from "@nearzero/shared";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { carryOutRun } from "../deletion/job.ts";
import { chosenCandidates, DEPLOYING_REFUSAL } from "../deletion/plan.ts";
import { closeUntrackedRun, isRunTracked } from "../deletion/state.ts";
import type { ServiceTeardown } from "../deletion/teardown.ts";
import { publishZones } from "../domains/zones.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../log.ts";
import { isOurId, serviceTarget } from "../projects/objects.ts";
import { revokeRunner } from "../runners/credentials.ts";
import { forgetServerDomains } from "../servers/servers.ts";
import type { ControlServices } from "../services.ts";
import { AccessFailure, loadServerAccess, type ServerAccess, signIn } from "./connection.ts";
import { jobAlive } from "./removing.ts";
import { endStalled } from "./runner-update.ts";
import { isStalled, latestRun } from "./runs.ts";
import { remoteCommand, uninstallRunnerScript } from "./scripts.ts";
import { removeNearzeroFrom } from "./server-delete.ts";
import { serverRestarting } from "./server-restart-state.ts";
import { endStaleRuns } from "./stale.ts";

/**
 * Deleting a server (spec 09 9.6, 32.28e). Every delete is a removal the person follows. With
 * attached services, the person ticks "Also delete all attached services on this server": each
 * service is torn down like a project delete (one delete run per project, with a result per
 * service, through the same teardown), and the server is deleted only once every one of them is
 * gone. Then Nearzero removes itself from the server (server-delete.ts: its runner, else the
 * uninstaller over SSH), and the server's records go, even when neither could reach it; the
 * result says what was removed and what stayed, with why.
 */

export const REMOVAL_JOB = "servers.remove";
export const UNINSTALL_JOB = "servers.uninstall-runner";

export interface RemovalView {
  id: string;
  state: "running" | "succeeded" | "failed";
  server: { id: string; name: string };
  message: string;
  /** What removing Nearzero from the server did, once it ran (spec 32.28e). */
  uninstall: ServerRemovalResult | null;
  items: {
    serviceId: string;
    name: string;
    projectName: string;
    environmentName: string;
    state: "waiting" | "removing" | "removed" | "not_removed";
    reason: string | null;
  }[];
  counts: { waiting: number; removing: number; removed: number; notRemoved: number };
  createdAt: string;
  finishedAt: string | null;
}

interface RemovalRow {
  id: string;
  workspace_id: string;
  server_id: string;
  server_name: string;
  state: "running" | "succeeded" | "failed";
  run_ids: string[];
  message: string | null;
  job_id: number | null;
  created_at: Date;
  finished_at: Date | null;
  uninstall: ServerRemovalResult | null;
}

const COLUMNS = [
  "id",
  "workspace_id",
  "server_id",
  "server_name",
  "state",
  "run_ids",
  "message",
  "job_id",
  "created_at",
  "finished_at",
  "uninstall",
] as const;

const KEPT_MESSAGE =
  "The server was kept: some services couldn't be removed, and each shows why. Fix that, then delete the server again.";

export async function removalView(
  db: Db,
  actor: WorkspaceActor,
  row: RemovalRow,
): Promise<RemovalView> {
  const rows =
    row.run_ids.length === 0
      ? []
      : await db
          .selectFrom("delete_run_item as i")
          .innerJoin("delete_run as r", "r.id", "i.run_id")
          .select([
            "i.service_id",
            "i.service_name",
            "i.environment_id",
            "i.environment_name",
            "i.state",
            "i.reason",
            "r.project_id",
            "r.project_name",
            "r.requested_by",
          ])
          .where("i.run_id", "in", row.run_ids)
          .orderBy("r.project_name")
          .orderBy("i.position")
          .execute();
  // Someone following another person's removal sees only the services they were given, and
  // counts only those, as with a project's delete (deletion/runs.ts, 32.23a).
  const items = rows.filter(
    (item) =>
      item.requested_by === actor.personId ||
      actor.access.can(
        "service.see",
        serviceTarget({
          id: item.service_id,
          project_id: item.project_id,
          environment_id: item.environment_id,
        }),
      ),
  );
  // Reasons were written once, for every reader: nothing they weren't given is named (32.23a).
  const redact = await actor.access.textRedactor();
  const counts = {
    waiting: items.filter((item) => item.state === "waiting").length,
    removing: items.filter((item) => item.state === "removing").length,
    removed: items.filter((item) => item.state === "removed").length,
    notRemoved: items.filter((item) => item.state === "not_removed").length,
  };
  return {
    id: row.id,
    state: row.state,
    server: { id: row.server_id, name: row.server_name },
    message:
      row.message ??
      (row.state === "running"
        ? row.run_ids.length > 0
          ? SETUP_MESSAGES.removalStarted
          : SETUP_MESSAGES.removalStartedEmpty
        : row.state === "succeeded"
          ? SETUP_MESSAGES.serverDeleted
          : KEPT_MESSAGE),
    uninstall: row.uninstall,
    items: items.map((item) => ({
      serviceId: item.service_id,
      name: item.service_name,
      projectName: item.project_name,
      environmentName: item.environment_name,
      state: item.state,
      reason: item.reason === null ? null : redact(item.reason),
    })),
    counts,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
}

export async function latestRemoval(
  services: ControlServices,
  actor: WorkspaceActor,
  serverId: string,
): Promise<RemovalView | null> {
  if (!isOurId(serverId)) throw new AppError("not_found", "There's no such server delete.");
  const row = (await services.db
    .selectFrom("server_removal")
    .select(COLUMNS)
    .where("workspace_id", "=", actor.workspace.id)
    .where("server_id", "=", serverId)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst()) as RemovalRow | undefined;
  if (!row) return null;
  return removalView(services.db, actor, row);
}

/**
 * Starts deleting a server, and every service on it when `deleteServices` (the dialog's tick);
 * without it, a server with services is refused. With `onlyEmpty` (the Agent's removal, spec 9.6
 * and the G4-01 decision in spec 31) a server that still has any service, in any state, is
 * refused through it instead. Both are checked with the server row locked so no service can be
 * added in between.
 */
export async function startServerRemoval(
  services: ControlServices,
  actor: WorkspaceActor,
  serverId: string,
  options: {
    onlyEmpty?: (serviceIds: string[]) => Promise<never>;
    deleteServices?: boolean;
  } = {},
): Promise<RemovalView> {
  await actor.access.require("server.manage", { kind: "server", id: serverId });
  // A malformed id is simply not found (B1-36): it never reaches the uuid column.
  if (!isOurId(serverId)) {
    throw new AppError(
      "not_found",
      "This server doesn't exist in this workspace, or you don't have access to it.",
    );
  }
  const { db } = services;
  // A setup run or an update that stopped reporting doesn't keep the delete out (32.23c, 32.25).
  await endStalled(services, { serverId });
  await endStaleRuns(db, {
    serverId,
    workspaceId: actor.workspace.id,
    now: services.now(),
    log: services.log,
  });
  const row = await db.transaction().execute(async (trx) => {
    // Setup starting and a runner update starting lock the same row (runs.ts, runner-update.ts).
    const server = await trx
      .selectFrom("server")
      .select(["id", "name"])
      .where("id", "=", serverId)
      .where("workspace_id", "=", actor.workspace.id)
      .forUpdate()
      .executeTakeFirst();
    if (!server) {
      throw new AppError(
        "not_found",
        "This server doesn't exist in this workspace, or you don't have access to it.",
      );
    }
    const running = (await trx
      .selectFrom("server_removal")
      .select(COLUMNS)
      .where("server_id", "=", serverId)
      .where("state", "=", "running")
      .executeTakeFirst()) as RemovalRow | undefined;
    if (running) {
      if (await jobAlive(trx, running.job_id)) return running;
      await trx
        .updateTable("server_removal")
        .set({ state: "failed", finished_at: new Date(), message: KEPT_MESSAGE })
        .where("id", "=", running.id)
        .execute();
      for (const runId of running.run_ids) await closeUntrackedRun(trx, runId);
    }
    // Not while setup runs there or its runner is being updated (spec 32.29b): both work on the
    // server over SSH, and the removal would take away what they put there.
    const setup = await latestRun(trx, serverId);
    if (setup?.state === "running" && !(await isStalled(trx, setup))) {
      throw new AppError("conflict", deleteWhileSetupMessage(server.name));
    }
    const updating = await trx
      .selectFrom("runner_update")
      .select("id")
      .where("server_id", "=", serverId)
      .where("state", "=", "running")
      .executeTakeFirst();
    if (updating) throw new AppError("conflict", deleteWhileRunnerUpdateMessage(server.name));
    if (await serverRestarting(trx, serverId, services.log)) {
      throw new AppError("conflict", SERVER_RESTART_TEXT.busy(server.name));
    }
    const ids =
      // A preview goes with its app (spec 33.1), never as a service of its own.
      (
        await trx
          .selectFrom("service")
          .select("id")
          .where("server_id", "=", serverId)
          .where("preview_of", "is", null)
          .execute()
      ).map((item) => item.id);
    if (ids.length > 0 && options.onlyEmpty) await options.onlyEmpty(ids);
    const candidates =
      ids.length === 0 ? [] : await chosenCandidates(trx, actor.workspace.id, ids, { lock: true });
    // One the person wasn't given keeps the server, and is neither named nor counted (32.23a).
    if (candidates.some((item) => !actor.access.can("service.see", serviceTarget(item)))) {
      throw new AppError("conflict", ACCESS_MESSAGES.serverHasUngiven);
    }
    if (candidates.length > 0 && options.deleteServices === false) {
      throw new AppError("conflict", SERVER_MESSAGES.hasServices);
    }
    const refused = candidates.filter(
      (item) => !actor.access.can("service.delete", serviceTarget(item)),
    );
    if (refused.length > 0) {
      throw new AppError(
        "forbidden",
        `You can't delete ${refused.length === 1 ? `the service ${refused[0]?.name}` : `${refused.length} of the services`} on this server, so nothing was deleted. Ask an owner or admin.`,
      );
    }
    const deploying = candidates.find((item) => item.status === "deploying");
    if (deploying)
      throw new AppError("conflict", `${deploying.name} is deploying. ${DEPLOYING_REFUSAL}`);
    for (const item of candidates) {
      if (!item.deleting_run_id) continue;
      const other = await trx
        .selectFrom("delete_run")
        .select(["id", "state", "job_id"])
        .where("id", "=", item.deleting_run_id)
        .executeTakeFirst();
      if (other && (await isRunTracked(trx, other))) {
        throw new AppError("conflict", `${item.name} is already being deleted.`);
      }
      if (other) await closeUntrackedRun(trx, other.id);
    }
    const removal = await trx
      .insertInto("server_removal")
      .values({
        workspace_id: actor.workspace.id,
        server_id: serverId,
        server_name: server.name,
        requested_by: actor.personId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const job = await new JobQueue(trx, { workerId: "control-api" }).enqueue({
      kind: REMOVAL_JOB,
      payload: { removalId: removal.id },
      maxAttempts: 10,
      idempotencyKey: `server-removal:${removal.id}`,
    });
    // One delete run per project, carried out by this removal's job (so they count as tracked).
    const byProject = new Map<string, typeof candidates>();
    for (const item of candidates) {
      const list = byProject.get(item.project_id) ?? [];
      list.push(item);
      byProject.set(item.project_id, list);
    }
    const projects =
      byProject.size === 0
        ? []
        : await trx
            .selectFrom("project")
            .select(["id", "name"])
            .where("id", "in", [...byProject.keys()])
            .execute();
    const runIds: string[] = [];
    for (const [projectId, items] of byProject) {
      const run = await trx
        .insertInto("delete_run")
        .values({
          workspace_id: actor.workspace.id,
          scope: "services",
          project_id: projectId,
          project_name: projects.find((project) => project.id === projectId)?.name ?? "project",
          fingerprint: null,
          job_id: job.id,
          requested_by: actor.personId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await trx
        .insertInto("delete_run_item")
        .values(
          items.map((item, position) => ({
            run_id: run.id,
            position,
            service_id: item.id,
            environment_id: item.environment_id,
            environment_name: item.environment_name,
            service_name: item.name,
            kind: item.kind,
            app_name: item.app_name,
            server_id: item.server_id,
            production: isProductionEnvironment(item.environment_name),
            stop_first: item.status === "running",
          })),
        )
        .execute();
      await trx
        .updateTable("service")
        .set({ deleting_run_id: run.id })
        .where(
          "id",
          "in",
          items.map((item) => item.id),
        )
        .execute();
      runIds.push(run.id);
    }
    await trx
      .updateTable("server_removal")
      .set({ run_ids: runIds, job_id: job.id })
      .where("id", "=", removal.id)
      .execute();
    await recordAudit(trx, services.log, auditActor(actor), {
      action: "server.delete-started",
      workspaceId: actor.workspace.id,
      target: { kind: "server", id: serverId },
      details: { name: server.name, services: candidates.length, removalId: removal.id },
    });
    return (await trx
      .selectFrom("server_removal")
      .select(COLUMNS)
      .where("id", "=", removal.id)
      .executeTakeFirstOrThrow()) as RemovalRow;
  });
  return removalView(db, actor, row);
}

/**
 * Removes the runner's service and credential over SSH, when the server can be reached: what a
 * delete did before spec 32.28e, kept for the jobs such a delete queued.
 */
async function uninstallRunner(
  services: ControlServices,
  log: Logger,
  server: ServerAccess,
): Promise<string> {
  try {
    const { session, sudo, facts } = await signIn(services, server);
    try {
      const result = await session.exec(
        remoteCommand({ shell: facts.hasBash ? "bash" : "sh", sudo }),
        {
          stdin: uninstallRunnerScript(facts.init),
          timeoutMs: 120_000,
        },
      );
      return result.code === 0
        ? "Removed the runner and its credential from the server."
        : `The runner couldn't be removed from the server (exit code ${result.code}).`;
    } finally {
      session.close();
    }
  } catch (error) {
    const reason =
      error instanceof AccessFailure ? error.failure.message : (error as Error).message;
    log.info("couldn't remove the runner from a deleted server", { server: server.name, reason });
    return `Nearzero couldn't sign in to remove the runner (${reason}); its credential is revoked, so it can't connect again.`;
  }
}

/** Deletes a server's records once nothing of it is left (its runner is revoked first). */
export async function deleteServerRecords(
  services: ControlServices,
  serverId: string,
  audit: {
    actorLabel: string | null;
    personId: string | null;
    workspaceId: string;
    name: string;
    withServices: boolean;
    uninstall: ServerRemovalResult | null;
  },
): Promise<void> {
  await revokeRunner(services.db, serverId);
  services.runners.disconnect(serverId, RUNNER_CLOSE.revoked, "server deleted");
  let zones: string[] = [];
  await services.db.transaction().execute(async (trx) => {
    zones = await forgetServerDomains(trx, serverId);
    await trx.deleteFrom("router_route").where("target", "=", serverId).execute();
    await trx.deleteFrom("server_metric").where("target", "=", serverId).execute();
    await trx.deleteFrom("docker_cleanup").where("target", "=", serverId).execute();
    await trx.deleteFrom("security_updates").where("target", "=", serverId).execute();
    await trx.deleteFrom("server_restart").where("target", "=", serverId).execute();
    await trx.deleteFrom("request_log_source").where("target", "=", serverId).execute();
    await trx.deleteFrom("router_firewall").where("target", "=", serverId).execute();
    await trx.deleteFrom("server").where("id", "=", serverId).execute();
    await recordAudit(
      trx,
      services.log,
      { kind: "person", personId: audit.personId, label: audit.actorLabel },
      {
        action: "server.deleted",
        workspaceId: audit.workspaceId,
        target: { kind: "server", id: serverId },
        details: {
          name: audit.name,
          withServices: audit.withServices,
          // How removing Nearzero from it went (spec 32.28e).
          nearzero: audit.uninstall?.outcome ?? null,
          via: audit.uninstall?.via ?? null,
        },
      },
    );
  });
  if (zones.length > 0) await publishZones(services, zones).catch(() => {});
}

export function removeServerJob(services: ControlServices, teardown: ServiceTeardown) {
  return defineJob({
    kind: REMOVAL_JOB,
    payload: z.object({ removalId: z.string().regex(/^[0-9a-f-]{36}$/) }),
    maxAttempts: 10,
    lane: "delete",
    async run({ removalId }, { db, log, signal }) {
      const removal = (await db
        .selectFrom("server_removal")
        .select([...COLUMNS, "requested_by"])
        .where("id", "=", removalId)
        .executeTakeFirst()) as (RemovalRow & { requested_by: string | null }) | undefined;
      if (removal?.state !== "running") return;
      for (const runId of removal.run_ids) {
        await carryOutRun(db, log, teardown, runId, signal);
      }
      const left = await db
        .selectFrom("delete_run_item")
        .select("state")
        .where(
          "run_id",
          "in",
          removal.run_ids.length > 0 ? removal.run_ids : ["00000000-0000-0000-0000-000000000000"],
        )
        .where("state", "<>", "removed")
        .executeTakeFirst();
      const stillThere = await db
        .selectFrom("service")
        .select("id")
        .where("server_id", "=", removal.server_id)
        .executeTakeFirst();
      if (left || stillThere) {
        await db
          .updateTable("server_removal")
          .set({ state: "failed", finished_at: new Date(), message: KEPT_MESSAGE })
          .where("id", "=", removal.id)
          .execute();
        return;
      }
      const server = await loadServerAccess(db, removal.server_id);
      let result = removal.uninstall;
      if (server) {
        // Nearzero removes itself from the server first (spec 32.28e), once: a job that runs
        // again after this was written goes straight on to the records. When Nearzero stops
        // before there is an answer, this throws: nothing is written, the records stay, and the
        // job runs again once Nearzero is back (spec 32.29b).
        if (!result) {
          result = await removeNearzeroFrom(services, log, server, signal);
          await db
            .updateTable("server_removal")
            .set({ uninstall: JSON.stringify(result) })
            .where("id", "=", removal.id)
            .execute();
        }
        const person = removal.requested_by
          ? await db
              .selectFrom("person")
              .select("email")
              .where("id", "=", removal.requested_by)
              .executeTakeFirst()
          : undefined;
        await deleteServerRecords(services, server.id, {
          actorLabel: person?.email ?? null,
          personId: removal.requested_by,
          workspaceId: removal.workspace_id,
          name: removal.server_name,
          withServices: removal.run_ids.length > 0,
          uninstall: result,
        });
      }
      await db
        .updateTable("server_removal")
        .set({
          state: "succeeded",
          finished_at: new Date(),
          message: result?.note
            ? `${SETUP_MESSAGES.serverDeleted}. ${result.note}`
            : SETUP_MESSAGES.serverDeleted,
        })
        .where("id", "=", removal.id)
        .execute();
    },
  });
}

const uninstallPayload = z.object({
  workspaceId: z.string(),
  name: z.string(),
  sshKeyId: z.string(),
  address: z.string(),
  port: z.number().int(),
  user: z.string(),
  hostKeyFingerprint: z.string().nullable(),
});

/**
 * After a server without services was deleted, before spec 32.28e: remove its runner when it can
 * be reached. Nothing queues it any more (a delete is a removal now); it runs what an earlier
 * version queued.
 */
export function uninstallRunnerJob(services: ControlServices) {
  return defineJob({
    kind: UNINSTALL_JOB,
    payload: uninstallPayload,
    maxAttempts: 1,
    lane: "delete",
    async run(payload, { log }) {
      await uninstallRunner(services, log, {
        id: "00000000-0000-0000-0000-000000000000",
        workspaceId: payload.workspaceId,
        name: payload.name,
        address: payload.address,
        port: payload.port,
        user: payload.user,
        sshKeyId: payload.sshKeyId,
        hostKeyFingerprint: payload.hostKeyFingerprint,
      });
    },
  });
}
