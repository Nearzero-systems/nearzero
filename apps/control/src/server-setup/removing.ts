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
 * Refuses with 409 "<server> is being deleted." while the server's removal runs. Inside a
 * transaction it takes the server's row FOR SHARE first, which a delete starting (FOR UPDATE)
 * waits for and which waits for one starting, so nothing lands on a server whose removal began
 * meanwhile. Run it before locking anything else the removal locks (the services). A server that
 * isn't there is left to the caller.
 */
export async function refuseWhileDeleting(db: Db, serverId: string): Promise<void> {
  const server = await db
    .selectFrom("server")
    .select(["id", "name"])
    .where("id", "=", serverId)
    .forShare()
    .executeTakeFirst();
  if (!server) return;
  if (await beingDeleted(db, serverId)) {
    throw new AppError("conflict", beingDeletedMessage(server.name));
  }
}
