import { sql } from "kysely";
import type { Db } from "../../src/db/database.ts";

/**
 * Sends `requests` while one row is locked, and lets them go only once `waiting` of them wait for
 * it: each has read the row as it was before any of them writes, as when two people click at the
 * same moment (spec 32.29c). Plain reads don't wait for the lock; the first write does.
 */
export async function whileLocked<T>(
  db: Db,
  table: "notification_channel" | "backup_schedule",
  id: string,
  requests: () => Promise<T>[],
  waiting = 2,
): Promise<T[]> {
  let all: Promise<T[]> = Promise.resolve([]);
  await db.transaction().execute(async (trx) => {
    await sql`select id from ${sql.table(table)} where id = ${id} for update`.execute(trx);
    all = Promise.all(requests());
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = await sql<{ n: string }>`
        select count(*) as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`.execute(db);
      if (Number(found.rows[0]?.n ?? 0) >= waiting) break;
      if (Date.now() > deadline) throw new Error("The requests never waited for the row.");
      await Bun.sleep(20);
    }
  });
  return all;
}
