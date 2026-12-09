import {
  SETUP_MESSAGES,
  SETUP_STOPPED_REPORTING_MS,
  type SetupFailureView,
} from "@nearzero/shared";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { type Logger, silentLogger } from "../log.ts";
import { SetupLog, setupBus } from "./log.ts";

/**
 * Setup runs that stopped reporting (spec 32.23c, 32.28d). A run nothing was heard from for 10
 * minutes ends as failed, "Setup stopped reporting.", so nothing that reads a server's setup state
 * shows or waits for a run that is no longer going. Every such reader ends them first: the setup
 * view, a dialog following a run, the server list and details (and with them the Agent's reads),
 * the Agent's check before it creates or deploys, starting setup, a runner update waiting for
 * setup, and the move from 0.1.x waiting for a setup another job carries out. Its own module, so
 * the server records can call it without importing the runs.
 *
 * A run whose job is still waiting for its turn (another setup holds the setup lanes) hasn't
 * started, so it isn't stalled: its 10 minutes start when its job starts (the job's started
 * time). A run carried out inside another job (the move from 0.1.x) has no job of its own and
 * counts from its last sign of life alone.
 */

/** What a run that stopped reporting ends with. */
export const STOPPED_REPORTING_FAILURE: SetupFailureView = {
  kind: "stalled",
  message: SETUP_MESSAGES.stoppedReporting,
  hints: [SETUP_MESSAGES.stoppedReportingHint],
  suggestedUser: null,
  fixCommand: null,
  presentedFingerprint: null,
};

/** Who the audit names for a run Nearzero ended (spec 32.28d). */
const NEARZERO = { kind: "system" as const, personId: null, label: "Nearzero" };

/**
 * Ends the runs that showed no sign of life (no log line, no heartbeat) for
 * SETUP_STOPPED_REPORTING_MS since their job started: of one server, of some servers, of a
 * workspace, or of all. Each fails with "Setup stopped reporting.", its server reads Failed
 * unless another run of it is going, the audit records it (`server.setup-finished`, failed, by
 * Nearzero), its log says so, and every dialog following it hears of it. Answers how many ended.
 */
export async function endStaleRuns(
  db: Db,
  options: {
    serverId?: string;
    serverIds?: readonly string[];
    workspaceId?: string;
    now?: number;
    /** Where a failure to write the audit record is logged. */
    log?: Logger;
  } = {},
): Promise<number> {
  if (options.serverIds?.length === 0) return 0;
  const now = new Date(options.now ?? Date.now());
  const cutoff = new Date(now.getTime() - SETUP_STOPPED_REPORTING_MS);
  const log = options.log ?? silentLogger;
  const ended = await db.transaction().execute(async (trx) => {
    let query = trx
      .updateTable("server_setup_run")
      .set({
        state: "failed",
        failure: JSON.stringify(STOPPED_REPORTING_FAILURE),
        finished_at: now,
      })
      .where("state", "=", "running")
      .where("last_activity_at", "<", cutoff)
      // Not while its job waits for its turn, nor within 10 minutes of the job starting.
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("job")
              .select("job.id")
              .whereRef("job.id", "=", "server_setup_run.job_id")
              .where((inner) =>
                inner.or([
                  inner("job.state", "=", "queued"),
                  inner("job.started_at", ">=", cutoff),
                ]),
              ),
          ),
        ),
      );
    if (options.serverId) query = query.where("server_id", "=", options.serverId);
    if (options.serverIds) query = query.where("server_id", "in", [...options.serverIds]);
    if (options.workspaceId) query = query.where("workspace_id", "=", options.workspaceId);
    const rows = await query.returning(["id", "server_id", "workspace_id", "log_seq"]).execute();
    for (const serverId of new Set(rows.map((row) => row.server_id))) {
      const going = await trx
        .selectFrom("server_setup_run")
        .select("id")
        .where("server_id", "=", serverId)
        .where("state", "=", "running")
        .executeTakeFirst();
      if (going) continue;
      await trx
        .updateTable("server")
        .set({
          setup_state: "failed",
          setup_error: STOPPED_REPORTING_FAILURE.message,
          updated_at: now,
        })
        .where("id", "=", serverId)
        .where("setup_state", "=", "running")
        .execute();
    }
    for (const row of rows) {
      await recordAudit(trx, log, NEARZERO, {
        action: "server.setup-finished",
        workspaceId: row.workspace_id,
        target: { kind: "server", id: row.server_id },
        details: {
          runId: row.id,
          result: "failed",
          kind: STOPPED_REPORTING_FAILURE.kind,
          message: STOPPED_REPORTING_FAILURE.message,
        },
      });
    }
    return rows;
  });
  for (const row of ended) {
    const setupLog = new SetupLog(db, row.id, row.server_id, row.log_seq);
    setupLog.line("");
    setupLog.line(STOPPED_REPORTING_FAILURE.message);
    for (const hint of STOPPED_REPORTING_FAILURE.hints) setupLog.line(`  ${hint}`);
    await setupLog.flush();
    setupBus.emit(row.server_id, { type: "run", runId: row.id });
  }
  return ended.length;
}
