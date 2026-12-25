import type { Db } from "../../db/database.ts";
import { JobQueue } from "../../jobs/queue.ts";

/**
 * Booking the job that sends copies of the audit log (spec 52.3). One chain of jobs runs it
 * every few minutes; a copy that was just added, changed or fixed gets a go of its own at once,
 * which books nothing after itself.
 */

export const AUDIT_COPIES_JOB = "audit.copies";

/** The chain's next job, one for each minute at most. */
export async function scheduleAuditCopies(db: Db, delayMs = 0): Promise<void> {
  const due = new Date(Date.now() + delayMs);
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: AUDIT_COPIES_JOB,
    payload: { chain: true },
    maxAttempts: 2,
    delayMs,
    idempotencyKey: `audit-copies:${due.toISOString().slice(0, 16)}`,
  });
}

/** A go right now, beside the chain. */
export async function wakeAuditCopies(db: Db): Promise<void> {
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: AUDIT_COPIES_JOB,
    payload: { chain: false },
    maxAttempts: 2,
  });
}
