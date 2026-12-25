import { AUDIT_COPY_FOLDER } from "@nearzero/shared/browser";
import type { AuditCopyView } from "./data/operations-types.ts";

/**
 * Copies of the audit log on Settings → Audit log (spec 52.4): the words of a copy's state, when
 * the section opens by itself, and what the Edit dialog is filled with.
 */

/** "1 event", "1,234 events". */
export function eventsText(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "event" : "events"}`;
}

export type CopyState =
  /** Added, and nothing has been sent yet. */
  | { kind: "waiting"; text: string }
  /** The words go before the time of the last send, and `sent` after it. */
  | { kind: "sent"; text: string; at: string; sent: string }
  /** The words go before the time the failing began, and `reason` after it. */
  | { kind: "failing"; text: string; at: string; reason: string };

export function copyState(
  copy: Pick<AuditCopyView, "error" | "lastSentAt" | "eventsSent">,
): CopyState {
  if (copy.error) {
    return {
      kind: "failing",
      text: "Failing since",
      at: copy.error.since,
      reason: copy.error.message,
    };
  }
  if (!copy.lastSentAt) return { kind: "waiting", text: "Waiting for the first send" };
  return {
    kind: "sent",
    text: "Last sent",
    at: copy.lastSentAt,
    sent: `${eventsText(copy.eventsSent)} so far`,
  };
}

/** The section is closed until a copy needs someone to look at it. */
export function copiesNeedALook(copies: Pick<AuditCopyView, "error">[]): boolean {
  return copies.some((copy) => copy.error !== null);
}

/** What Edit opens with. The header is never sent back: an empty field keeps the saved one. */
export function copyFill(copy: AuditCopyView): string {
  return JSON.stringify({
    id: copy.id,
    kind: copy.kind,
    name: copy.name,
    destinationId: copy.destination?.id ?? "",
    folder: copy.folder ?? AUDIT_COPY_FOLDER,
    url: copy.url ?? "",
    header: "",
    hasHeader: copy.hasHeader,
  });
}
