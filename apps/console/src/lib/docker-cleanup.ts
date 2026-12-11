import type { DockerCleanup } from "./data/index.ts";

/**
 * The line under the host's Docker cleanup switch (spec 9.4, 32.41): when the last cleanup ran,
 * the daily one or one from "Clean up now", and what it freed or why it failed.
 */
export function cleanupLastLine(last: DockerCleanup["last"]): string | null {
  if (!last) return null;
  const at = `${new Date(last.at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  if (last.error) return `Last run ${at} failed: ${last.error}`;
  return `Last run ${at}${last.freedText ? `, freed ${last.freedText}` : ""}.`;
}

/** What "Clean up now" says when it ends (spec 32.41). */
export function cleanupResult(last: DockerCleanup["last"]): {
  tone: "success" | "error";
  text: string;
} {
  if (last?.error) return { tone: "error", text: `The cleanup failed: ${last.error}` };
  return {
    tone: "success",
    text: last?.freedText
      ? `Cleanup finished: freed ${last.freedText}.`
      : "Cleanup finished: nothing was left to remove.",
  };
}
