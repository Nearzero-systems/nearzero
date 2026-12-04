/**
 * Server names a reader can't see, taken out of text written before anyone knew who would read
 * it: deploy logs, stored DNS checks, error messages and what the Agent reads and shows (spec
 * 32.11: a server someone wasn't given never shows in names or messages). The name is replaced
 * where it stands as a whole word, so a server called "web" leaves "webpack" alone; its stand-in
 * reads as part of a sentence ("Deploying web … on another server, started by …").
 */

/** What stands in for the name of a server the reader can't see. */
export const UNSEEN_SERVER_WORDS = "another server";

export type Redactor = (text: string) => string;

const unchanged: Redactor = (text) => text;
const WORD = /[\p{L}\p{N}_]/u;
const SPECIAL = /[\\^$.*+?()[\]{}|/]/g;

/** Replaces each of `names` (whole words, case as written) with `stand`. */
export function nameRedactor(
  names: Iterable<string | null | undefined>,
  stand = UNSEEN_SERVER_WORDS,
): Redactor {
  const unique = [
    ...new Set([...names].map((name) => name?.trim() ?? "").filter((name) => name !== "")),
  ].sort((a, b) => b.length - a.length);
  if (unique.length === 0) return unchanged;
  const pattern = new RegExp(
    unique
      .map((name) => {
        const before = WORD.test(name.charAt(0)) ? "(?<![\\p{L}\\p{N}_])" : "";
        const after = WORD.test(name.charAt(name.length - 1)) ? "(?![\\p{L}\\p{N}_])" : "";
        return `${before}${name.replace(SPECIAL, "\\$&")}${after}`;
      })
      .join("|"),
    "gu",
  );
  return (text) => (text === "" ? text : text.replace(pattern, stand));
}

/** A copy of `value` with every string in it passed through `redact`. */
export function redactDeep<T>(value: T, redact: Redactor): T {
  if (redact === unchanged) return value;
  return walk(value, redact, 0) as T;
}

function walk(value: unknown, redact: Redactor, depth: number): unknown {
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value !== "object" || depth > 16) return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((item) => walk(item, redact, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = walk(inner, redact, depth + 1);
  }
  return out;
}

/** Whether a redactor changes anything (one that can't is skipped). */
export function redacts(redact: Redactor): boolean {
  return redact !== unchanged;
}
