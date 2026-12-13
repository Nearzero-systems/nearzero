import { stoppedContainersText } from "@nearzero/shared/browser";
import type { DockerCleanup } from "./data/index.ts";

type Last = NonNullable<DockerCleanup["last"]>;

/** "removed 3 stopped containers" when "Clean up now" removed some (spec 36), else null. */
function removedWords(last: Last): string | null {
  const removed = last.removedContainers ?? 0;
  return removed > 0 ? `removed ${stoppedContainersText(removed)}` : null;
}

/**
 * What a cleanup did, for the server dialog's line: "freed 2.1 GB", or "freed 2.1 GB and removed
 * 3 stopped containers" (spec 32.41, 36).
 */
export function cleanupDidWords(last: Last): string {
  const removed = removedWords(last);
  const freed = `freed ${last.freedText ?? "0 B"}`;
  return removed ? `${freed} and ${removed}` : freed;
}

/** Why some stopped containers stayed, after a space, or nothing. */
export function cleanupNoteWords(last: Last): string {
  return last.containersNote ? ` ${last.containersNote}` : "";
}

/** What was freed and removed, joined, or "" for nothing. */
function doneParts(last: Last): string {
  return [last.freedText ? `freed ${last.freedText}` : null, removedWords(last)]
    .filter((part): part is string => part !== null)
    .join(" and ");
}

/**
 * The line under the host's Docker cleanup switch (spec 9.4, 32.41): when the last cleanup ran,
 * the daily one or one from "Clean up now", and what it freed and removed, or why it failed.
 */
export function cleanupLastLine(last: DockerCleanup["last"]): string | null {
  if (!last) return null;
  const at = `${new Date(last.at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  if (last.error) return `Last run ${at} failed: ${last.error}`;
  const done = doneParts(last);
  return `Last run ${at}${done ? `, ${done}` : ""}.${cleanupNoteWords(last)}`;
}

/** What "Clean up now" says when it ends (spec 32.41, 36). */
export function cleanupResult(last: DockerCleanup["last"]): {
  tone: "success" | "error";
  text: string;
} {
  if (last?.error) return { tone: "error", text: `The cleanup failed: ${last.error}` };
  const done = last ? doneParts(last) : "";
  return {
    tone: "success",
    text: `${done ? `Cleanup finished: ${done}.` : "Cleanup finished: nothing was left to remove."}${last ? cleanupNoteWords(last) : ""}`,
  };
}
