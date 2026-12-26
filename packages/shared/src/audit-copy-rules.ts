/**
 * Rules and words for copies of the audit log (spec 52), shared by the control plane and the
 * console: what a folder, an address and an extra header may be, and what each refusal says.
 */

export const AUDIT_COPY_KINDS = ["storage", "webhook"] as const;
export type AuditCopyKind = (typeof AUDIT_COPY_KINDS)[number];

/** How many copies a workspace can have. */
export const AUDIT_COPY_LIMIT = 5;
export const AUDIT_COPY_NAME_MAX = 100;
export const AUDIT_COPY_FOLDER = "audit-log";
export const AUDIT_COPY_FOLDER_MAX = 200;
export const AUDIT_COPY_URL_MAX = 500;
export const AUDIT_COPY_HEADER_MAX = 2000;

/** The file a test writes in a storage copy's folder, the same one each time (52.4). */
export const AUDIT_COPY_TEST_FILE = "nearzero-test.jsonl.gz";

export const AUDIT_COPY_KIND_LABELS: Record<AuditCopyKind, string> = {
  storage: "S3 compatible storage",
  webhook: "HTTPS webhook",
};

/** A folder as it is stored: no slash at either end, "" for the top of the bucket. */
export function auditCopyFolder(value: string): string {
  return value.trim().replace(/^\/+|\/+$/g, "");
}

const FOLDER_PART = /^[A-Za-z0-9._-]+$/;

export function auditCopyFolderProblem(value: string): string | null {
  const folder = auditCopyFolder(value);
  if (folder === "") return null;
  if (folder.length > AUDIT_COPY_FOLDER_MAX) {
    return `Keep the folder under ${AUDIT_COPY_FOLDER_MAX} characters.`;
  }
  const parts = folder.split("/");
  if (parts.some((part) => !FOLDER_PART.test(part) || part === "." || part === "..")) {
    return "Use letters, numbers, dots, dashes and underscores, with / between folders.";
  }
  return null;
}

/** Whether text holds a control character, such as a line break or a NUL, that nothing stores. */
function hasControl(text: string): boolean {
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function auditCopyNameProblem(value: string): string | null {
  const name = value.trim();
  if (name === "") return "Enter a name for this copy.";
  if (name.length > AUDIT_COPY_NAME_MAX) {
    return `Keep the name under ${AUDIT_COPY_NAME_MAX} characters.`;
  }
  if (hasControl(name)) return "Use letters, numbers and punctuation in the name.";
  return null;
}

/** An https address with a host, no user name or password and no # part. */
export function auditCopyUrlProblem(value: string): string | null {
  const text = value.trim();
  if (text === "")
    return "Enter the address events are sent to, like https://logs.example.com/nearzero.";
  if (text.length > AUDIT_COPY_URL_MAX)
    return `Keep the address under ${AUDIT_COPY_URL_MAX} characters.`;
  // The address is kept as it was typed, so it holds nothing a URL only reads past.
  if (hasControl(text)) {
    return "Enter the address as a full URL, like https://logs.example.com/nearzero.";
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "Enter the address as a full URL, like https://logs.example.com/nearzero.";
  }
  if (url.protocol !== "https:") return "The address starts with https://.";
  if (url.hostname === "")
    return "Enter the address as a full URL, like https://logs.example.com/nearzero.";
  if (url.username || url.password) {
    return "Put a token in the extra header, not in the address.";
  }
  if (url.hash) return "Leave the # part off the address.";
  return null;
}

/** Headers Nearzero sets itself, which an extra header can't replace. */
const OWN_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "user-agent",
]);
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** "Name: value" as a header, or null when it isn't one. */
export function auditCopyHeader(value: string): { name: string; value: string } | null {
  const text = value.trim();
  const at = text.indexOf(":");
  if (at <= 0) return null;
  const name = text.slice(0, at).trim();
  const rest = text.slice(at + 1).trim();
  if (!HEADER_NAME.test(name) || rest === "") return null;
  // Line breaks and other control characters would end the header early, and a header can't
  // carry a character past ÿ at all (a long dash pasted with a token, say).
  for (const character of rest) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || code > 0xff) return null;
  }
  return { name, value: rest };
}

export function auditCopyHeaderProblem(value: string): string | null {
  const text = value.trim();
  if (text === "") return null;
  if (text.length > AUDIT_COPY_HEADER_MAX) return "That header is too long.";
  const header = auditCopyHeader(text);
  if (!header) {
    // A token pasted from a document can bring a long dash or a curly quote with it.
    for (const character of text) {
      if ((character.codePointAt(0) ?? 0) > 0xff) {
        return `A header can't hold the character ${character}. Check what was pasted.`;
      }
    }
    return "Write the header as Name: value, like Authorization: Bearer abc123.";
  }
  const name = header.name.toLowerCase();
  if (OWN_HEADERS.has(name) || name.startsWith("x-nearzero-")) {
    return `Nearzero sets ${header.name} itself. Use another header.`;
  }
  return null;
}

export const AUDIT_COPY_MESSAGES = {
  info: "Every event is also sent to storage you control, about every five minutes, starting with the oldest one kept. Nothing is sent to Nearzero.",
  folderHint:
    "Files are written here by day, like audit-log/2026/12/26. Leave it empty for the top of the bucket.",
  urlHint: "Events are sent here with POST, one line of JSON each, up to 500 at a time.",
  headerHint:
    "For a collector that asks for a token of its own, written as Name: value. It is never shown again.",
  removeHeader: "Remove the saved header",
  secretHint:
    "Each request is signed with it: X-Nearzero-Signature is sha256= and the HMAC SHA-256 of the X-Nearzero-Timestamp value, a dot and the body.",
  noDestination: "Add a backup destination first, in Settings → Backups.",
  limit: `A workspace can have ${AUDIT_COPY_LIMIT} copies. Remove one to add another.`,
  notFound: "That copy doesn't exist any more. Reload the page.",
  removeText: "Sending stops. What is already stored stays where it is.",
  newSecretText:
    "The secret in use now stops working at once. Put the new one in your collector straight away.",
  destinationPoints:
    "An audit log copy is stored here, so only someone who can change audit log copies can change where this destination points.",
  destinationInUse:
    "An audit log copy is stored here. In Settings → Audit log, remove that copy or point it at another destination first.",
} as const;
