import {
  ACCESS_LOG_PIECE_BYTES,
  ACCESS_LOG_READ_LIMIT_BYTES,
  type AccessLogPiece,
  isAddressRequest,
  parseAccessLine,
  type RequestEntry,
} from "@nearzero/shared";
import { HOST_TARGET, type RunnerHub } from "../runners/hub.ts";
import { type CountryItem, lineKey } from "./countries.ts";

/**
 * One router's request log as this process holds it (spec 13.1): the Nearzero host's, or a
 * server's (spec 37.1), each read on its own. Entries are parsed from the file the runner reads
 * in pieces, and each carries the server it came from. A page load reads only what was added since the last one; the
 * first read starts at most 32 MB before the end (the most ever read), and entries older than
 * the last 32 MB are dropped. A replaced or shortened file starts the reading over.
 */

const NEWLINE = 0x0a;
/** Reads are at most this often; pages opened together share one. */
const SYNC_EVERY_MS = 1_500;

interface Held {
  entry: RequestEntry;
  /** The line's byte offset in the file. */
  offset: number;
  /** The line's hash, which its saved country is kept by (spec 32.20). */
  key: string;
}

export class AccessLogReader {
  readonly #target: string;
  /** Null for the Nearzero host. */
  readonly #serverId: string | null;
  #fileId: string | null = null;
  #offset: number | null = null;
  #held: Held[] = [];
  #size = 0;
  #syncedAt = 0;
  #syncing: Promise<void> | null = null;
  #leaveOut: (entry: RequestEntry) => boolean = () => false;
  /** The first read reached back to the 32 MB limit (older requests aren't counted). */
  limited = false;

  constructor(target: string) {
    this.#target = target;
    this.#serverId = target === HOST_TARGET ? null : target;
  }

  /** Forgets everything (after a cleanup or "Delete all", which rewrite the file). */
  reset(): void {
    this.#fileId = null;
    this.#offset = null;
    this.#held = [];
    this.#size = 0;
    this.#syncedAt = 0;
    this.limited = false;
  }

  get sizeBytes(): number {
    return this.#size;
  }

  entries(): RequestEntry[] {
    return this.#held.map((item) => item.entry);
  }

  /**
   * Gives every entry read since the last call its saved country (spec 32.20); `resolve` saves
   * one for each request that has none yet.
   */
  async fillCountries(
    resolve: (items: readonly CountryItem[]) => Promise<Map<string, string | null>>,
  ): Promise<void> {
    const pending = this.#held.filter((item) => item.entry.country === undefined);
    if (pending.length === 0) return;
    const found = await resolve(
      pending.map((item) => ({ key: item.key, at: item.entry.at, client: item.entry.client })),
    );
    for (const item of pending) {
      const country = found.get(item.key);
      if (country !== undefined) item.entry.country = country;
    }
  }

  /** `leaveOut` says which requests never count: the status page's own checks (spec 47.4). */
  async sync(
    hub: Pick<RunnerHub, "command">,
    leaveOut: (entry: RequestEntry) => boolean = () => false,
  ): Promise<void> {
    if (Date.now() - this.#syncedAt < SYNC_EVERY_MS) return;
    this.#leaveOut = leaveOut;
    this.#syncing ??= this.#read(hub).finally(() => {
      this.#syncing = null;
      this.#syncedAt = Date.now();
    });
    await this.#syncing;
  }

  async #read(hub: Pick<RunnerHub, "command">): Promise<void> {
    let budget = ACCESS_LOG_READ_LIMIT_BYTES + ACCESS_LOG_PIECE_BYTES;
    for (;;) {
      const piece = (await hub.command(
        this.#target,
        "access-log.read",
        {
          fromOffset: this.#offset,
          maxBytes: ACCESS_LOG_PIECE_BYTES,
          tailBytes: ACCESS_LOG_READ_LIMIT_BYTES,
        },
        { timeoutMs: 60_000 },
      )) as AccessLogPiece;
      if (!piece.exists) {
        this.reset();
        return;
      }
      if (this.#offset !== null && piece.fileId !== this.#fileId) {
        // Another file now: read its end from the start of a line.
        this.#offset = null;
        this.#held = [];
        continue;
      }
      const restarted = this.#offset === null || piece.start !== this.#offset;
      if (restarted) {
        this.#held = [];
        this.limited = piece.start > 0;
      }
      this.#fileId = piece.fileId;
      this.#size = piece.size;
      this.#take(piece);
      this.#offset = piece.end;
      budget -= piece.end - piece.start;
      if (piece.end >= piece.size || piece.end === piece.start || budget <= 0) break;
    }
    // Only the last 32 MB of the file counts.
    const floor = this.#size - ACCESS_LOG_READ_LIMIT_BYTES;
    if (floor > 0 && this.#held.length > 0 && (this.#held[0] as Held).offset < floor) {
      this.#held = this.#held.filter((item) => item.offset >= floor);
      this.limited = true;
    }
  }

  #take(piece: AccessLogPiece): void {
    const bytes = Buffer.from(piece.data, "base64");
    let lineStart = 0;
    for (let index = 0; index < bytes.length; index++) {
      if (bytes[index] !== NEWLINE) continue;
      this.#line(bytes, lineStart, index, piece.start + lineStart, piece.fileId);
      lineStart = index + 1;
    }
    if (lineStart < bytes.length)
      this.#line(bytes, lineStart, bytes.length, piece.start + lineStart, piece.fileId);
  }

  #line(bytes: Buffer, from: number, to: number, offset: number, fileId: string): void {
    if (to <= from) return;
    const line = bytes.toString("utf8", from, to);
    // The host's ids stay as they were; a server's start with its id, so no two logs share one.
    const id = `${fileId.replace(/[^0-9]/g, "")}-${offset}`;
    const entry = parseAccessLine(line, this.#serverId ? `${this.#serverId}-${id}` : id);
    if (!entry || isAddressRequest(entry) || this.#leaveOut(entry)) return;
    entry.serverId = this.#serverId;
    this.#held.push({ entry, offset, key: lineKey(line) });
  }
}

const readers = new Map<string, AccessLogReader>();

/** Drops the readers of request logs that are no longer read (a server that was deleted). */
export function keepReaders(targets: ReadonlySet<string>): void {
  for (const target of readers.keys()) if (!targets.has(target)) readers.delete(target);
}

export function readerFor(target: string): AccessLogReader {
  let reader = readers.get(target);
  if (!reader) {
    reader = new AccessLogReader(target);
    readers.set(target, reader);
  }
  return reader;
}
