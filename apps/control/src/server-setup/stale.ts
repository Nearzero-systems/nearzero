import {
  SETUP_MESSAGES,
  SETUP_STOPPED_REPORTING_MS,
  type SetupFailureView,
} from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import { SetupLog, setupBus } from "./log.ts";

/**
 * Setup runs that stopped reporting (spec 32.23c). A run nothing was heard from for 10 minutes
 * ends as failed, "Setup stopped reporting.", so nothing that reads a server's setup state shows
 * or waits for a run that is no longer going. Every such reader ends them first: the setup view,
 * a dialog following a run, the server list and details (and with them the Agent's reads), the
 * Agent's check before it creates or deploys, starting setup, a runner update waiting for setup,
 * and the move from 0.1.x waiting for a setup another job carries out. Its own module, so the
 * server records can call it without importing the runs.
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

/**
 * Ends the runs that showed no sign of life (no log line, no heartbeat) for
 * SETUP_STOPPED_REPORTING_MS: of one server, of some servers, of a workspace, or of all. Each
 * fails with "Setup stopped reporting.", its server reads Failed unless another run of it is
 * going, its log says so, and every dialog following it hears of it. Answers how many ended.
 */
export async function endStaleRuns(
  db: Db,
  options: {
    serverId?: string;
    serverIds?: readonly string[];
    workspaceId?: string;
    now?: number;
  } = {},
): Promise<number> {
  if (options.serverIds?.length === 0) return 0;
  const now = new Date(options.now ?? Date.now());
  const cutoff = new Date(now.getTime() - SETUP_STOPPED_REPORTING_MS);
  const ended = await db.transaction().execute(async (trx) => {
    let query = trx
      .updateTable("server_setup_run")
      .set({
        state: "failed",
        failure: JSON.stringify(STOPPED_REPORTING_FAILURE),
        finished_at: now,
      })
      .where("state", "=", "running")
      .where("last_activity_at", "<", cutoff);
    if (options.serverId) query = query.where("server_id", "=", options.serverId);
    if (options.serverIds) query = query.where("server_id", "in", [...options.serverIds]);
    if (options.workspaceId) query = query.where("workspace_id", "=", options.workspaceId);
    const rows = await query.returning(["id", "server_id", "log_seq"]).execute();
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
    return rows;
  });
  for (const row of ended) {
    const log = new SetupLog(db, row.id, row.server_id, row.log_seq);
    log.line("");
    log.line(STOPPED_REPORTING_FAILURE.message);
    for (const hint of STOPPED_REPORTING_FAILURE.hints) log.line(`  ${hint}`);
    await log.flush();
    setupBus.emit(row.server_id, { type: "run", runId: row.id });
  }
  return ended.length;
}
