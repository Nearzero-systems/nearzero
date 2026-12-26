import { createHmac } from "node:crypto";
import { gzipSync } from "node:zlib";
import { AUDIT_COPY_TEST_FILE, type RunnerDestination, VERSION } from "@nearzero/shared";
import {
  checkOutboundHost,
  OutboundRefused,
  pinnedTo,
  type ResolveHost,
} from "../../security/outbound.ts";
import type { ControlServices, HttpFetch } from "../../services.ts";
import type { AuditEntry } from "../log.ts";
import { putObjectRequest } from "./s3.ts";

/**
 * Sending events of the audit log to one copy (spec 52.2, 52.3): a gzip file of JSON Lines into
 * an S3 compatible bucket, or a signed POST of JSON Lines to an HTTPS address. A failure throws
 * a {@link CopyFailure} whose message is a plain sentence for the person. It names the host and
 * the status, and never a key, a secret, a header or the body of the answer.
 */

/** How copies are sent; tests shorten the times. */
export const copyDelivery = {
  /** New events are sent this often. */
  everyMs: 5 * 60_000,
  timeoutMs: 30_000,
  /** Events in one file, and in one POST. */
  storageBatch: 5_000,
  webhookBatch: 500,
  /** Files or POSTs to one copy in one go, before the next go is booked. */
  batchesPerRun: 20,
  /** The wait after the first, second, third and every later failure in a row. */
  retryMs: [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000],
  /** How long one process holds a copy while it sends. */
  leaseMs: 10 * 60_000,
  /** How often, and how far apart, a go looks for a moment when no event is being written. */
  lockTries: 20,
  lockWaitMs: 100,
};

export class CopyFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CopyFailure";
  }
}

export interface CopyTransport {
  http: HttpFetch;
  resolve: ResolveHost;
}

export function transportOf(
  services: Pick<ControlServices, "http" | "resolveHost">,
): CopyTransport {
  return { http: services.http, resolve: services.resolveHost };
}

export type CopyTarget =
  | {
      kind: "storage";
      destination: RunnerDestination;
      folder: string;
      allowInternal: boolean;
    }
  | {
      kind: "webhook";
      url: string;
      secret: string;
      header: { name: string; value: string } | null;
      allowInternal: boolean;
    };

/** The events as the JSON Lines export writes them: one object a line. */
export function jsonLines(entries: readonly AuditEntry[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

const pad = (id: string): string => id.padStart(12, "0");

/** The events at the front that share the first one's day (UTC): one file holds one day. */
export function sameDay(entries: readonly AuditEntry[]): AuditEntry[] {
  const day = entries[0]?.at.slice(0, 10);
  const end = entries.findIndex((entry) => entry.at.slice(0, 10) !== day);
  return end === -1 ? [...entries] : entries.slice(0, end);
}

const inFolder = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);

/** "audit-log/2026/12/26/000000001042-000000001310.jsonl.gz" (52.2). */
export function objectKey(folder: string, entries: readonly AuditEntry[]): string {
  const first = entries[0];
  const last = entries.at(-1);
  if (!first || !last) throw new Error("A file of no events has no name.");
  const [year, month, day] = first.at.slice(0, 10).split("-");
  return inFolder(folder, `${year}/${month}/${day}/${pad(first.id)}-${pad(last.id)}.jsonl.gz`);
}

export const testObjectKey = (folder: string): string => inFolder(folder, AUDIT_COPY_TEST_FILE);

/** The signature of one webhook request (52.2): of the timestamp, a dot and the body. */
export function webhookSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex")}`;
}

/** The S3 error code in an answer, when it is one word of letters (never anything longer). */
function s3Code(body: string): string | null {
  const code = /<Code>([A-Za-z]{1,60})<\/Code>/.exec(body)?.[1];
  return code ?? null;
}

/** The start of an answer's body and no more: a store that answers without end is cut off. */
async function startOf(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      parts.push(value);
      size += value.byteLength;
    }
  } catch {
    // What arrived before the connection broke is enough to name the error.
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(parts).subarray(0, limit));
}

async function request(
  transport: CopyTransport,
  method: string,
  url: URL,
  headers: Record<string, string>,
  body: Uint8Array | string,
  allowInternal: boolean,
): Promise<Response> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let address: string | undefined;
  try {
    [address] = await checkOutboundHost(host, transport.resolve, allowInternal);
  } catch (error) {
    if (!(error instanceof OutboundRefused)) throw error;
    throw new CopyFailure(
      error.kind === "internal"
        ? `${host} is a private or internal address. Only an administrator of this server can send audit events there.`
        : `Couldn't look up ${host}. Check the address.`,
    );
  }
  if (!address) throw new CopyFailure(`Couldn't look up ${host}. Check the address.`);
  const pinned = pinnedTo(url, address);
  let response: Response;
  try {
    response = await transport.http(pinned.input, {
      method,
      headers: { ...headers, host: pinned.host },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(copyDelivery.timeoutMs),
      ...(pinned.tls ? { tls: pinned.tls } : {}),
    } as RequestInit);
  } catch (error) {
    throw new CopyFailure(
      (error as Error)?.name === "TimeoutError"
        ? `${host} didn't answer within ${Math.round(copyDelivery.timeoutMs / 1000)} seconds.`
        : `Couldn't connect to ${host}.`,
    );
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new CopyFailure(
      `${host} answered with a redirect (${response.status}). Use the final address.`,
    );
  }
  return response;
}

async function putObject(
  transport: CopyTransport,
  target: Extract<CopyTarget, { kind: "storage" }>,
  key: string,
  lines: string,
  now: Date,
): Promise<void> {
  let prepared: ReturnType<typeof putObjectRequest>;
  try {
    prepared = putObjectRequest(
      target.destination,
      key,
      gzipSync(Buffer.from(lines, "utf8")),
      "application/gzip",
      now,
    );
  } catch {
    throw new CopyFailure(
      "The destination's endpoint isn't a valid address. Edit the destination.",
    );
  }
  const response = await request(
    transport,
    "PUT",
    prepared.url,
    prepared.headers,
    prepared.body,
    target.allowInternal,
  );
  if (response.ok) {
    await response.body?.cancel().catch(() => {});
    return;
  }
  const code = s3Code(await startOf(response, 4000));
  const said = code ? `${response.status}, ${code}` : String(response.status);
  const bucket = target.destination.bucket;
  if (response.status === 401 || response.status === 403) {
    throw new CopyFailure(
      `The bucket ${bucket} refused the upload (${said}). Check that the destination's keys can write to it.`,
    );
  }
  if (response.status === 404) {
    throw new CopyFailure(
      `The bucket ${bucket} wasn't found (${said}). Check the destination's bucket and endpoint.`,
    );
  }
  throw new CopyFailure(`The bucket ${bucket} answered ${said}.`);
}

async function post(
  transport: CopyTransport,
  target: Extract<CopyTarget, { kind: "webhook" }>,
  delivery: string,
  entries: readonly AuditEntry[],
  now: Date,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(target.url);
  } catch {
    throw new CopyFailure("The address isn't a valid URL. Edit the copy.");
  }
  const body = jsonLines(entries);
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const response = await request(
    transport,
    "POST",
    url,
    {
      ...(target.header ? { [target.header.name]: target.header.value } : {}),
      "content-type": "application/x-ndjson",
      "user-agent": `Nearzero-Audit-Log/${VERSION}`,
      "x-nearzero-delivery": delivery,
      "x-nearzero-events": String(entries.length),
      "x-nearzero-timestamp": timestamp,
      "x-nearzero-signature": webhookSignature(target.secret, timestamp, body),
    },
    body,
    target.allowInternal,
  );
  await response.body?.cancel().catch(() => {});
  if (response.ok) return;
  const host = url.hostname;
  if (response.status === 401 || response.status === 403) {
    throw new CopyFailure(
      `${host} refused the events (${response.status}). Check the signing secret and the extra header in your collector.`,
    );
  }
  throw new CopyFailure(`${host} answered ${response.status}.`);
}

/** Sends events that are in order and, for storage, of one day. Returns where they went. */
export async function sendEvents(
  transport: CopyTransport,
  copyId: string,
  target: CopyTarget,
  entries: readonly AuditEntry[],
  now: Date,
): Promise<string> {
  if (target.kind === "storage") {
    const key = objectKey(target.folder, entries);
    await putObject(transport, target, key, jsonLines(entries), now);
    return key;
  }
  const delivery = `${copyId}:${entries[0]?.id}-${entries.at(-1)?.id}`;
  await post(transport, target, delivery, entries, now);
  return delivery;
}

/** Sends one line that says it is a test (52.4). Returns the file's name for storage. */
export async function sendTest(
  transport: CopyTransport,
  copyId: string,
  target: CopyTarget,
  entry: AuditEntry,
  now: Date,
): Promise<string | null> {
  if (target.kind === "storage") {
    const key = testObjectKey(target.folder);
    await putObject(transport, target, key, jsonLines([entry]), now);
    return key;
  }
  await post(transport, target, `${copyId}:test`, [entry], now);
  return null;
}
