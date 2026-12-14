import { ANALYTICS_MESSAGES } from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import { HOST_TARGET } from "../runners/hub.ts";

/**
 * The request logs Nearzero reads (spec 37.1): the Nearzero host's router and the router of
 * every server whose setup finished. A server being set up or removed isn't read. Each keeps a
 * row in request_log_source (0996): whether its router took the recording setting, where the
 * country recorder stopped in its log, and why its last cleanup didn't run.
 */

export interface LogSource {
  /** "host" or the server's id: where its runner's commands go. */
  target: string;
  /** Null for the Nearzero host. */
  serverId: string | null;
  name: string;
  /** The server's workspace; null for the Nearzero host. */
  workspaceId: string | null;
}

export const HOST_SOURCE: LogSource = {
  target: HOST_TARGET,
  serverId: null,
  name: ANALYTICS_MESSAGES.hostServer,
  workspaceId: null,
};

/** The host first, then every Ready server by name. */
export async function logSources(db: Db): Promise<LogSource[]> {
  const servers = await db
    .selectFrom("server")
    .select(["id", "name", "workspace_id"])
    .where("setup_state", "=", "ready")
    .orderBy("name")
    .orderBy("id")
    .execute();
  return [
    HOST_SOURCE,
    ...servers.map((row) => ({
      target: row.id,
      serverId: row.id,
      name: row.name,
      workspaceId: row.workspace_id,
    })),
  ];
}

/** Whether `target` is a request log Nearzero reads now. */
export async function isLogSource(db: Db, target: string): Promise<boolean> {
  if (target === HOST_TARGET) return true;
  const row = await db
    .selectFrom("server")
    .select("id")
    .where("id", "=", target)
    .where("setup_state", "=", "ready")
    .executeTakeFirst();
  return row !== undefined;
}

export type SourceState = {
  target: string;
  applied_at: Date | null;
  apply_error: string | null;
  country_file_id: string | null;
  country_offset: number | null;
  cleanup_error: string | null;
};

/** Each source's row, by target; a source without one yet reads as empty. */
export async function sourceStates(
  db: Db,
  targets: readonly string[],
): Promise<Map<string, SourceState>> {
  const states = new Map<string, SourceState>();
  if (targets.length > 0) {
    const rows = await db
      .selectFrom("request_log_source")
      .selectAll()
      .where("target", "in", [...targets])
      .execute();
    for (const row of rows) states.set(row.target, row);
  }
  for (const target of targets) {
    if (!states.has(target)) {
      states.set(target, {
        target,
        applied_at: null,
        apply_error: null,
        country_file_id: null,
        country_offset: null,
        cleanup_error: null,
      });
    }
  }
  return states;
}

/** Saves some of one source's state, making its row when it has none. */
export async function saveSourceState(
  db: Db,
  target: string,
  values: Partial<Omit<SourceState, "target">>,
): Promise<void> {
  await db
    .insertInto("request_log_source")
    .values({ target, ...values })
    .onConflict((conflict) =>
      Object.keys(values).length === 0
        ? conflict.column("target").doNothing()
        : conflict.column("target").doUpdateSet(values),
    )
    .execute();
}
