import { AppError, beingDeletedMessage } from "@nearzero/shared";
import type { Db } from "../db/database.ts";

/**
 * Whether a server is being deleted (spec 32.29b): nothing new lands on it meanwhile. A removal
 * counts while it runs and its job is alive; one whose job is gone holds nothing (the next delete
 * ends it as failed).
 */

/** Whether the job is still to run or running. */
export async function jobAlive(db: Db, jobId: number | null): Promise<boolean> {
  if (jobId === null) return false;
  const job = await db.selectFrom("job").select("state").where("id", "=", jobId).executeTakeFirst();
  return job?.state === "queued" || job?.state === "running";
}

/** The servers among these whose removal runs. */
export async function serversBeingDeleted(
  db: Db,
  serverIds: readonly string[],
): Promise<Set<string>> {
  if (serverIds.length === 0) return new Set();
  const rows = await db
    .selectFrom("server_removal as r")
    .innerJoin("job as j", "j.id", "r.job_id")
    .select("r.server_id")
    .where("r.server_id", "in", serverIds)
    .where("r.state", "=", "running")
    .where("j.state", "in", ["queued", "running"])
    .execute();
  return new Set(rows.map((row) => row.server_id));
}

export async function beingDeleted(db: Db, serverId: string): Promise<boolean> {
  return (await serversBeingDeleted(db, [serverId])).has(serverId);
}

/**
 * Takes the servers' rows FOR KEY SHARE, in a stable order, and returns those whose removal runs
 * with their names. A delete starting locks its server FOR UPDATE: it waits for this transaction,
 * or this waits for it and then sees it, so nothing lands on a server whose removal began
 * meanwhile. Updates of a server's other columns don't wait. Take it before locking anything the
 * removal locks after the server (the services on it), so the two never wait for each other.
 */
export async function lockServers(
  db: Db,
  serverIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(serverIds)].sort();
  if (ids.length === 0) return new Map();
  const rows = await db
    .selectFrom("server")
    .select(["id", "name"])
    .where("id", "in", ids)
    .orderBy("id")
    .forKeyShare()
    .execute();
  const deleting = await serversBeingDeleted(
    db,
    rows.map((row) => row.id),
  );
  return new Map(rows.filter((row) => deleting.has(row.id)).map((row) => [row.id, row.name]));
}

/**
 * Refuses with 409 "<server> is being deleted." while the server's removal runs (spec 32.29b),
 * with its row locked as {@link lockServers} does; run it inside the transaction that adds to
 * the server. A server that isn't there is left to the caller.
 */
export async function refuseWhileDeleting(db: Db, serverId: string): Promise<void> {
  const name = (await lockServers(db, [serverId])).get(serverId);
  if (name !== undefined) throw new AppError("conflict", beingDeletedMessage(name));
}
