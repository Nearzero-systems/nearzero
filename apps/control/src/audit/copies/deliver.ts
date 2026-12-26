import { type SqlBool, sql } from "kysely";
import { z } from "zod";
import { defineJob } from "../../jobs/definition.ts";
import type { ControlServices } from "../../services.ts";
import { recordAudit } from "../audit.ts";
import { auditEntriesAfter } from "../log.ts";
import { type CopyRow, targetOf } from "./copies.ts";
import { CopyFailure, copyDelivery, sameDay, sendEvents, transportOf } from "./send.ts";
import { AUDIT_COPIES_JOB, scheduleAuditCopies, wakeAuditCopies } from "./wake.ts";
import "./tables.ts";

/**
 * Sending copies of the audit log (spec 52.3). Each copy keeps the id of the last event its
 * store or receiver accepted; a go reads the events after it, oldest first, sends them and moves
 * the place forward, so every event arrives at least once and in order. A copy that fails waits
 * longer after each try and is recorded in the audit log once, when the failing starts.
 */

export interface CopiesRun {
  /** Events sent in this go, over every copy. */
  sent: number;
  /** Copies that failed in this go. */
  failed: number;
  /** Whether a copy still has events waiting, so the next go starts at once. */
  more: boolean;
}

/**
 * The id up to which the log is final: taken at a moment when nobody was writing an event, so
 * no event with a lower id can still appear (one whose change was saved a moment late would
 * otherwise be passed over for good). The lock is asked for without waiting, so it never holds
 * a writer up; null when a writer was busy each time, and the go is left for the next one.
 */
export async function finalUpTo(services: Pick<ControlServices, "db">): Promise<number | null> {
  for (let attempt = 0; attempt < copyDelivery.lockTries; attempt++) {
    try {
      return await services.db.transaction().execute(async (trx) => {
        await sql`lock table audit_event in share mode nowait`.execute(trx);
        const row = await sql<{ last: string | null }>`
          select max(id)::text as last from audit_event
        `.execute(trx);
        return Number(row.rows[0]?.last ?? 0);
      });
    } catch (error) {
      // 55P03: someone holds the table (an event being written, a clean-up). Try again shortly.
      if ((error as { code?: string }).code !== "55P03") throw error;
      await new Promise((resolve) => setTimeout(resolve, copyDelivery.lockWaitMs));
    }
  }
  return null;
}

/**
 * A copy as it was when this go took it. `version` is the time of its last change by a person,
 * to the microsecond: a change, a new secret or a removal since then is seen by it.
 */
type ClaimedCopy = CopyRow & { version: string };

/** Copies that are due, held for this process while it sends (two never send one copy). */
async function claim(services: ControlServices): Promise<ClaimedCopy[]> {
  const lease = Math.round(copyDelivery.leaseMs / 1000);
  const claimed = await sql<ClaimedCopy>`
    update audit_copy set sending_until = now() + make_interval(secs => ${lease})
    where id in (
      select id from audit_copy
      where next_attempt_at <= now() and (sending_until is null or sending_until < now())
      order by next_attempt_at
      limit 50
      for update skip locked
    )
    returning *, updated_at::text as version
  `.execute(services.db);
  return claimed.rows;
}

async function deliver(
  services: ControlServices,
  row: ClaimedCopy,
  upTo: number,
  until: number,
): Promise<{ sent: number; failed: boolean; more: boolean }> {
  const { db, log } = services;
  const reader = { workspaceId: row.workspace_id, install: row.install_events };
  const size = row.kind === "storage" ? copyDelivery.storageBatch : copyDelivery.webhookBatch;
  // Still the copy this go took. Once someone changes it, makes a new secret or removes it,
  // nothing more is sent or written down for the copy as it was: not to an address that was
  // just taken off, and not with a secret that stopped working (52.3).
  const asTaken = sql<SqlBool>`updated_at = ${row.version}::timestamptz`;
  const stillAsTaken = async (): Promise<boolean> =>
    (await db
      .selectFrom("audit_copy")
      .select("id")
      .where("id", "=", row.id)
      .where(asTaken)
      .executeTakeFirst()) !== undefined;
  // Changed or removed while this go had it: it is let go, and the next go, which starts at
  // once, sends the copy as it is now from the place that was last written down.
  const letGo = async () => {
    await db
      .updateTable("audit_copy")
      .set({ sending_until: null })
      .where("id", "=", row.id)
      .execute();
    return { sent, failed: false, more: true };
  };
  let place = Number(row.last_event_id);
  let failures = row.failures;
  let sent = 0;
  let more = false;
  // Whether everything of this copy's up to `upTo` has been sent.
  let caughtUp = false;
  try {
    const target = await targetOf(services, row);
    for (let go = 0; go < copyDelivery.batchesPerRun; go++) {
      const found = await auditEntriesAfter(db, reader, place, size, upTo);
      if (found.length === 0) {
        more = false;
        caughtUp = true;
        break;
      }
      // One file holds one day's events (52.2); a POST takes them as they come.
      const events = row.kind === "storage" ? sameDay(found) : found;
      // Copies are taken together and sent one after another, so minutes can have passed.
      if (!(await stillAsTaken())) return await letGo();
      await sendEvents(transportOf(services), row.id, target, events, new Date());
      const last = Number(events.at(-1)?.id);
      const moved = await db
        .updateTable("audit_copy")
        .set({
          last_event_id: last,
          events_sent: sql`events_sent + ${events.length}`,
          last_sent_at: sql`now()`,
          failures: 0,
          last_error: null,
          failing_since: null,
        })
        .where("id", "=", row.id)
        .where(asTaken)
        .executeTakeFirst();
      // Changed during the send: the place stays, so these events go again to where it points now.
      if (Number(moved.numUpdatedRows) === 0) return await letGo();
      place = last;
      sent += events.length;
      failures = 0;
      more = found.length === size || events.length < found.length;
      if (!more) caughtUp = true;
      if (!more || Date.now() > until) break;
    }
    await db
      .updateTable("audit_copy")
      .set({
        sending_until: null,
        next_attempt_at: sql`now()`,
        // Nothing of this copy's is left before `upTo`, so the next go starts there: a quiet
        // workspace's copy doesn't read every other workspace's new events again each time.
        ...(caughtUp && upTo > place
          ? {
              last_event_id: sql<string>`case when ${asTaken} then greatest(last_event_id, ${upTo}) else last_event_id end`,
            }
          : {}),
      })
      .where("id", "=", row.id)
      .execute();
    return { sent, failed: false, more };
  } catch (error) {
    const known = error instanceof CopyFailure;
    if (!known) log.error("an audit log copy stopped", { copy: row.id, error });
    const reason = known
      ? error.message
      : "Something went wrong inside Nearzero. The server's log says what.";
    const wait =
      copyDelivery.retryMs[Math.min(failures, copyDelivery.retryMs.length - 1)] ??
      copyDelivery.everyMs;
    const noted = await db
      .updateTable("audit_copy")
      .set({
        failures: failures + 1,
        last_error: reason,
        failing_since: failures === 0 ? sql`now()` : sql`coalesce(failing_since, now())`,
        next_attempt_at: sql`now() + make_interval(secs => ${Math.round(wait / 1000)})`,
        sending_until: null,
      })
      .where("id", "=", row.id)
      .where(asTaken)
      .executeTakeFirst();
    // What failed was a copy that has been changed or removed since: nothing to write down.
    if (Number(noted.numUpdatedRows) === 0) return await letGo();
    // Once for each time the failing starts, not for every try (52.6).
    if (failures === 0) {
      await recordAudit(
        db,
        log,
        { kind: "system", personId: null, label: "audit log copies" },
        {
          action: "audit-copy.failed",
          workspaceId: row.workspace_id,
          target: { kind: "audit_copy", id: row.id },
          details: { name: row.name, reason },
        },
      );
    }
    return { sent, failed: true, more: false };
  }
}

/** One go over every copy that is due. */
export async function runAuditCopies(services: ControlServices): Promise<CopiesRun> {
  const until = Date.now() + copyDelivery.everyMs * 0.8;
  const result: CopiesRun = { sent: 0, failed: 0, more: false };
  // Most installs have no copy, and then nothing is looked up or locked.
  const due = await services.db
    .selectFrom("audit_copy")
    .select("id")
    .where("next_attempt_at", "<=", sql<Date>`now()`)
    .limit(1)
    .executeTakeFirst();
  if (!due) return result;
  const upTo = await finalUpTo(services);
  if (upTo === null) {
    services.log.info("audit log copies wait: events were being written each time it looked");
    return result;
  }
  const rows = await claim(services);
  for (const [index, row] of rows.entries()) {
    if (Date.now() > until) {
      // Out of time: the rest are let go for the next go, which starts at once.
      await services.db
        .updateTable("audit_copy")
        .set({ sending_until: null })
        .where(
          "id",
          "in",
          rows.slice(index).map((left) => left.id),
        )
        .execute();
      result.more = true;
      break;
    }
    const one = await deliver(services, row, upTo, until);
    result.sent += one.sent;
    if (one.failed) result.failed += 1;
    if (one.more) result.more = true;
  }
  return result;
}

export function auditCopiesJob(services: ControlServices) {
  return defineJob({
    kind: AUDIT_COPIES_JOB,
    payload: z.object({ chain: z.boolean().default(true) }),
    maxAttempts: 2,
    // Its own kind of long work: a receiver that answers slowly never holds a schedule.
    lane: "work",
    async run(payload, { db, log }) {
      try {
        const result = await runAuditCopies(services);
        if (result.sent > 0 || result.failed > 0) log.info("audit log copies", { ...result });
        // A history is sent in a row, not five minutes apart (52.3).
        if (result.more) await wakeAuditCopies(db);
      } finally {
        if (payload.chain) await scheduleAuditCopies(db, copyDelivery.everyMs);
      }
    },
  });
}
