import {
  type ChannelType,
  type ChannelValue,
  TEST_MESSAGE_LIMITS,
  testLimitText,
} from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import { type AttemptLimit, claimUnits } from "../identity/attempts.ts";
import { sendsWithWorkspaceEmail } from "./senders.ts";

/**
 * Test messages are rate limited per person (spec 32.28f): 10 an hour and 50 a day, counted
 * together across channel tests (`POST /notification-channels/test`) and server alert tests
 * (`POST /servers/:id/alerts/test`). A test through the workspace's email sends one mail per
 * address, so it counts once per address. The messages are claimed before anything is sent;
 * over the limit nothing is sent and the answer says when to try again. One test may need more
 * than the hour's 10 when nothing else counts that hour, but never more than what's left of the
 * day's 50 (spec 32.29c). The counts live in `attempt_record` (kept a day), so they hold across
 * restarts and control-plane processes.
 */

const BUCKET = "test-message";

export const TEST_MESSAGE_HOUR: AttemptLimit = {
  bucket: BUCKET,
  max: TEST_MESSAGE_LIMITS.perHour,
  windowSeconds: 60 * 60,
  oversizedWhenEmpty: true,
};

export const TEST_MESSAGE_DAY: AttemptLimit = {
  bucket: BUCKET,
  max: TEST_MESSAGE_LIMITS.perDay,
  windowSeconds: 24 * 60 * 60,
};

/** How many test messages one channel's test sends: one, or one per address on the workspace's email. */
export function testMessages(type: ChannelType, settings: Record<string, ChannelValue>): number {
  if (!sendsWithWorkspaceEmail(type, settings)) return 1;
  return Array.isArray(settings.to) ? Math.max(1, settings.to.length) : 1;
}

/**
 * Claims `count` test messages for a person: null when they may be sent, else the answer to give
 * ("You've sent a lot of test messages. Try again in <N> minutes.").
 */
export async function claimTestMessages(
  db: Db,
  personId: string,
  count: number,
): Promise<string | null> {
  const claim = await claimUnits(db, [TEST_MESSAGE_HOUR, TEST_MESSAGE_DAY], personId, count);
  return claim.ok ? null : testLimitText(claim.retryAfterSeconds / 60);
}
