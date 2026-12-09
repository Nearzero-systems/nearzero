import type { NotificationEvent } from "@nearzero/shared";
import { sql } from "kysely";
import type { Db } from "../db/database.ts";
import type { Logger } from "../log.ts";

/**
 * Writing notification events (spec 15.3) to the outbox that the dispatcher sends from. Each
 * thing that happened has one dedupe key, so a retried job or a repeated call never writes a
 * second event. Payloads carry names, results and links only: never secrets or variable values.
 */

type Waker = () => void;
let waker: Waker | null = null;

/** The dispatcher of this process registers itself, so a new event goes out at once. */
export function onEventRecorded(wake: Waker | null): void {
  waker = wake;
}

export async function recordEvent(
  db: Db,
  log: Logger,
  event: {
    workspaceId: string;
    event: NotificationEvent;
    dedupeKey: string;
    payload: Record<string, unknown>;
  },
): Promise<boolean> {
  try {
    const row = await db
      .insertInto("notification_outbox")
      .values({
        workspace_id: event.workspaceId,
        event: event.event,
        dedupe_key: event.dedupeKey,
        payload: JSON.stringify(event.payload),
      })
      .onConflict((conflict) => conflict.column("dedupe_key").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (row) waker?.();
    return row !== undefined;
  } catch (error) {
    // A lost notification never turns the work that caused it into a failure.
    log.warn("couldn't record a notification event", { event: event.event, error });
    return false;
  }
}

/**
 * Records an event that goes only to `channelIds`, not to every subscribed channel (spec
 * 32.29c): a server alert test reaches the channels its sender may see and no others. The event
 * is written already fanned out, with one delivery per channel; each is checked against its
 * channel's person again when it goes out, and its text passes through their redaction, as for
 * any other event.
 */
export async function recordEventFor(
  db: Db,
  log: Logger,
  event: {
    workspaceId: string;
    event: NotificationEvent;
    dedupeKey: string;
    payload: Record<string, unknown>;
  },
  channelIds: readonly string[],
): Promise<boolean> {
  if (channelIds.length === 0) return false;
  try {
    const recorded = await db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto("notification_outbox")
        .values({
          workspace_id: event.workspaceId,
          event: event.event,
          dedupe_key: event.dedupeKey,
          payload: JSON.stringify(event.payload),
          delivered_at: sql<Date>`now()`,
        })
        .onConflict((conflict) => conflict.column("dedupe_key").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (!row) return false;
      await trx
        .insertInto("notification_delivery")
        .values([...new Set(channelIds)].map((id) => ({ outbox_id: row.id, channel_id: id })))
        .execute();
      return true;
    });
    if (recorded) waker?.();
    return recorded;
  } catch (error) {
    log.warn("couldn't record a notification event", { event: event.event, error });
    return false;
  }
}
