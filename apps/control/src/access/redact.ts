/**
 * Names a reader wasn't given, taken out of text written before anyone knew who would read it:
 * deploy logs, stored DNS checks, error messages, what the Agent reads and shows, and shared
 * Agent chats (spec 32.11, 32.23a: what someone wasn't given never shows in names or messages).
 * A name is replaced where it stands as a whole word, in any letter case, so a server called
 * "web" leaves "webpack" alone; its stand-in reads as part of a sentence ("Deploying web … on
 * another server, started by …"). A name that is one label of a longer dotted name, such as the
 * server's label in an app's address (web.nolimit.example.com), belongs to that address, which
 * the reader was given, and stays.
 */

/** What stands in for the name of a server the reader can't see. */
export const UNSEEN_SERVER_WORDS = "another server";

/** What stands in for each kind of name, mid-sentence (32.23a). */
export const UNSEEN_WORDS = {
  server: UNSEEN_SERVER_WORDS,
  address: "another server's address",
  project: "another project",
  environment: "another environment",
  service: "another service",
  hostname: "another service's address",
  backup_destination: "another destination",
  notification_channel: "another channel",
  dns_zone: "another DNS zone",
  ssh_key: "another SSH key",
} as const;

export type Redactor = (text: string) => string;

/** One name to take out, and what stands in for it. */
export interface UnseenName {
  name: string | null | undefined;
  stand: string;
}

const unchanged: Redactor = (text) => text;
const WORD = /[\p{L}\p{N}_]/u;
const SPECIAL = /[\\^$.*+?()[\]{}|/]/g;

/** How names compare: in any letter case. */
function fold(name: string): string {
  return name.toLowerCase();
}

/**
 * A file's extension, which ends a name rather than making it part of an address: a file called
 * "superblocks.log" or "superblocks.tar.gz" names the server Superblocks (32.23a).
 */
const EXTENSION =
  "(?:txt|log|md|csv|tsv|json|ya?ml|toml|ini|conf|env|xml|html?|sql|sh|diff|patch|pem|" +
  "png|jpe?g|webp|gif|svg|pdf|docx?|xlsx?|pptx?|zip|tar|t?gz|bz2|xz|7z|mp4|webm|mov)";
const ENDS_IN_EXTENSION = `${EXTENSION}(?:\\.${EXTENSION})?(?![\\p{L}\\p{N}_]|\\.[\\p{L}\\p{N}_])`;

function pattern(name: string): string {
  const before = WORD.test(name.charAt(0)) ? "(?<![\\p{L}\\p{N}_])" : "";
  const after = WORD.test(name.charAt(name.length - 1)) ? "(?![\\p{L}\\p{N}_])" : "";
  const whole = `${before}${name.replace(SPECIAL, "\\$&")}${after}`;
  // Not one label of a longer dotted name (a hostname the reader was given), unless what
  // follows is a file's extension.
  return `(?:(?<![\\p{L}\\p{N}_]\\.)${whole}(?!\\.[\\p{L}\\p{N}_])|${whole}(?=\\.${ENDS_IN_EXTENSION}))`;
}

/**
 * Replaces each name with its stand-in, in any letter case. A name in `keep` stays wherever it
 * stands: the reader was given something called that (a project and a hidden service may share
 * a name). The first stand-in given for a name wins.
 */
export function namesRedactor(
  names: Iterable<UnseenName>,
  keep: Iterable<string | null | undefined> = [],
): Redactor {
  const kept = new Set(
    [...keep].map((name) => fold(name?.trim() ?? "")).filter((name) => name !== ""),
  );
  const stands = new Map<string, string>();
  const written = new Map<string, string>();
  for (const { name, stand } of names) {
    const trimmed = name?.trim() ?? "";
    if (trimmed === "") continue;
    const key = fold(trimmed);
    if (kept.has(key) || stands.has(key)) continue;
    stands.set(key, stand);
    written.set(key, trimmed);
  }
  if (stands.size === 0) return unchanged;
  const fallback = stands.values().next().value as string;
  const regex = new RegExp(
    [...written.values()]
      .sort((a, b) => b.length - a.length)
      .map(pattern)
      .join("|"),
    "giu",
  );
  return (text) =>
    text === "" ? text : text.replace(regex, (match) => stands.get(fold(match)) ?? fallback);
}

/** Replaces each of `names` (whole words, any letter case) with `stand`. */
export function nameRedactor(
  names: Iterable<string | null | undefined>,
  stand = UNSEEN_SERVER_WORDS,
  keep: Iterable<string | null | undefined> = [],
): Redactor {
  return namesRedactor(
    [...names].map((name) => ({ name, stand })),
    keep,
  );
}

/**
 * A copy of `value` with every string in it passed through `redact`. Keys `skip` says yes to
 * keep their value as it is (ids and other fields that name no one).
 */
export function redactDeep<T>(value: T, redact: Redactor, skip?: (key: string) => boolean): T {
  if (redact === unchanged) return value;
  return walk(value, redact, skip, 0) as T;
}

function walk(
  value: unknown,
  redact: Redactor,
  skip: ((key: string) => boolean) | undefined,
  depth: number,
): unknown {
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value !== "object" || depth > 16) return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((item) => walk(item, redact, skip, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = skip?.(key) ? inner : walk(inner, redact, skip, depth + 1);
  }
  return out;
}

/**
 * Takes the wildcard records of servers the reader wasn't given out of text (spec 32.28c): their
 * labels are their own, but the record is the server's to add. "…until this DNS record exists:
 * *.<label>.<domain> A <address> (DNS only, not proxied)" reads "…until another server has its
 * DNS record", "…has this DNS record: …" reads "…has its DNS record", and the record's name
 * anywhere else "another server's DNS record". A hostname under the label (the reader's own
 * app's address) stays.
 */
export function wildcardRecordsRedactor(labels: Iterable<string | null | undefined>): Redactor {
  const escaped = [...new Set([...labels].map((label) => fold(label?.trim() ?? "")))]
    .filter((label) => label !== "")
    .map((label) => label.replace(SPECIAL, "\\$&"));
  if (escaped.length === 0) return unchanged;
  const name = `\\*\\.(?:${escaped.join("|")})\\.[a-z0-9.-]*[a-z0-9]`;
  const sentence = new RegExp(
    `(this DNS record exists|has this DNS record): ${name} A .+? \\(DNS only, not proxied\\)`,
    "giu",
  );
  const bare = new RegExp(name, "giu");
  return (text) =>
    text === ""
      ? text
      : text
          .replace(sentence, (_, words: string) =>
            words.toLowerCase().startsWith("has")
              ? "has its DNS record"
              : "another server has its DNS record",
          )
          .replace(bare, "another server's DNS record");
}

/** Both redactors, the first one first. */
export function bothRedactors(first: Redactor, second: Redactor): Redactor {
  if (first === unchanged) return second;
  if (second === unchanged) return first;
  return (text) => second(first(text));
}

/** Whether a redactor changes anything (one that can't is skipped). */
export function redacts(redact: Redactor): boolean {
  return redact !== unchanged;
}

// ---- Backup destinations (32.23a, 32.28f)

/**
 * Everything that names a destination in a log, a notification or a chat (32.23a, 32.28f): its
 * name, its bucket, and its endpoint's host, alone and in path-style and virtual-hosted addresses.
 */
export function destinationWords(
  row: { name: string; bucket: string | null; endpoint: string | null } | undefined,
): string[] {
  if (!row) return [];
  const words = [row.name];
  if (row.bucket) words.push(row.bucket);
  if (!row.endpoint) return words;
  let url: URL | null = null;
  try {
    url = new URL(row.endpoint);
  } catch {
    words.push(row.endpoint);
  }
  if (url) {
    for (const host of new Set([url.host, url.hostname])) {
      if (row.bucket) {
        words.push(
          `${url.protocol}//${row.bucket}.${host}`,
          `${url.protocol}//${host}/${row.bucket}`,
          `${row.bucket}.${host}`,
          `${host}/${row.bucket}`,
        );
      }
      words.push(`${url.protocol}//${host}`, host);
    }
  }
  return words;
}

/**
 * Replaces each of `words` with `stand` wherever it stands as a whole word, in any letter case,
 * longest first, also as one label of a longer dotted name: a bucket in front of its store's
 * host is still the bucket.
 */
export function wordsRedactor(
  words: readonly (string | null | undefined)[],
  stand: string,
): Redactor {
  const kept = [...new Set(words.map((word) => word?.trim() ?? "").filter((word) => word !== ""))];
  if (kept.length === 0) return unchanged;
  const regex = new RegExp(
    kept
      .sort((a, b) => b.length - a.length)
      .map((word) => {
        const before = WORD.test(word.charAt(0)) ? "(?<![\\p{L}\\p{N}_-])" : "";
        const after = WORD.test(word.charAt(word.length - 1)) ? "(?![\\p{L}\\p{N}_-])" : "";
        return `${before}${word.replace(SPECIAL, "\\$&")}${after}`;
      })
      .join("|"),
    "giu",
  );
  return (value) => (value === "" ? value : value.replace(regex, stand));
}
