import { z } from "zod";
import type { Db } from "../db/database.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import { endStaleRuns } from "./stale.ts";

/**
 * Setup runs that stopped reporting end on their own (spec 32.28d): a chain of one-minute checks
 * on the schedule lane ends every run nothing was heard from for 10 minutes since its job started
 * (stale.ts), so nobody has to open the server first. Each check books the next one, and the
 * schedule keeper starts the chain again if it ever ends. The reads that end such runs stay.
 */

export const STALE_SWEEP_JOB = "servers.setup-stale-sweep";

/** How often the check runs. */
export const STALE_SWEEP_EVERY_MS = 60_000;

export const staleSweepJob = defineJob({
  kind: STALE_SWEEP_JOB,
  payload: z.object({}),
  maxAttempts: 2,
  lane: "schedule",
  async run(_payload, { db, log }) {
    try {
      const ended = await endStaleRuns(db, { log });
      if (ended > 0) log.info("setup runs that stopped reporting were ended", { ended });
    } finally {
      await scheduleStaleSweep(db, STALE_SWEEP_EVERY_MS);
    }
  },
});

/** Books the next check; asking twice for the same minute books it once. */
export async function scheduleStaleSweep(db: Db, delayMs = 0): Promise<void> {
  const due = new Date(Date.now() + delayMs);
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: STALE_SWEEP_JOB,
    payload: {},
    maxAttempts: 2,
    delayMs,
    idempotencyKey: `setup-stale-sweep:${due.toISOString().slice(0, 16)}`,
  });
}
