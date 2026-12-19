import { X509Certificate } from "node:crypto";
import {
  failureCountsTowardPause,
  isRateLimitError,
  ROUTER_CONTAINER,
  type StoredCertificate,
} from "@nearzero/shared";
import { type DockerClient, DockerError } from "../docker/client.ts";

/**
 * What the router knows about its Let's Encrypt certificates (spec 10.7): the certificates in its
 * store (acme.json in the router's certificates volume, read through Docker without starting
 * anything), and the failed attempts it logs. Only names and dates leave this module, never a key.
 */

export const ACME_STORE_PATH = "/certificates/acme.json";

/** A file read out of a tar archive, with the mode and owner it has where it was read. */
export interface TarFile {
  content: Uint8Array;
  /** Permission bits only (0o7777). */
  mode: number;
  uid: number;
  gid: number;
}

/** A number field of a tar header: octal text, or base-256 when its first byte's top bit is set. */
function tarNumber(field: Uint8Array): number {
  const first = field[0] ?? 0;
  if ((first & 0x80) !== 0) {
    let value = first & 0x7f;
    for (const byte of field.subarray(1)) value = value * 256 + byte;
    return value;
  }
  const text = new TextDecoder().decode(field).replace(/\0.*$/, "").trim();
  return text ? Number.parseInt(text, 8) : 0;
}

/** The records of a PAX extended header ("27 uid=1000000\n" each), by key. */
function paxRecords(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  const text = new TextDecoder().decode(data);
  let at = 0;
  while (at < text.length) {
    const space = text.indexOf(" ", at);
    const length = Number.parseInt(text.slice(at, space), 10);
    if (space < 0 || !Number.isInteger(length) || length <= 0) break;
    const record = text.slice(space + 1, at + length).replace(/\n$/, "");
    const equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return records;
}

/**
 * The first regular file in a tar archive (Docker's archive endpoint returns one), with its mode
 * and owner; a PAX header before it (owners too large for the header) is read for them.
 */
export function firstTarEntry(tar: Uint8Array): TarFile | null {
  let offset = 0;
  let pax = new Map<string, string>();
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) return null;
    const size = tarNumber(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] ?? 0);
    const start = offset + 512;
    const data = tar.subarray(start, start + size);
    if (type === "0" || type === "\0") {
      const owner = (key: string, field: Uint8Array) => {
        const value = Number(pax.get(key));
        return pax.has(key) && Number.isSafeInteger(value) ? value : tarNumber(field);
      };
      return {
        content: data,
        mode: tarNumber(header.subarray(100, 108)) & 0o7777,
        uid: owner("uid", header.subarray(108, 116)),
        gid: owner("gid", header.subarray(116, 124)),
      };
    }
    // A PAX header describes the entry right after it only.
    pax = type === "x" ? paxRecords(data) : new Map();
    offset = start + Math.ceil(size / 512) * 512;
  }
  return null;
}

/** The first regular file in a tar archive (Docker's archive endpoint returns one). */
export function firstTarFile(tar: Uint8Array): Uint8Array | null {
  return firstTarEntry(tar)?.content ?? null;
}

interface AcmeFile {
  [resolver: string]: {
    Certificates?: { domain?: { main?: string; sans?: string[] }; certificate?: string }[] | null;
  };
}

/** The certificates in an acme.json document. */
export function certificatesIn(json: string): StoredCertificate[] {
  const parsed = JSON.parse(json) as AcmeFile;
  const out: StoredCertificate[] = [];
  for (const resolver of Object.values(parsed ?? {})) {
    for (const entry of resolver?.Certificates ?? []) {
      if (!entry?.certificate) continue;
      try {
        const pem = Buffer.from(entry.certificate, "base64").toString("utf8");
        const leaf = new X509Certificate(
          pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0] ?? pem,
        );
        const names = new Set<string>();
        if (entry.domain?.main) names.add(entry.domain.main.toLowerCase());
        for (const san of entry.domain?.sans ?? []) names.add(san.toLowerCase());
        for (const part of (leaf.subjectAltName ?? "").split(",")) {
          const match = /^\s*DNS:(.+)$/.exec(part);
          if (match) names.add((match[1] as string).trim().toLowerCase());
        }
        const issuer = /(?:^|\n)(?:O|CN)=([^\n]+)/.exec(leaf.issuer)?.[1] ?? leaf.issuer;
        out.push({
          names: [...names],
          notBefore: Date.parse(leaf.validFrom),
          notAfter: Date.parse(leaf.validTo),
          issuer: issuer.trim(),
        });
      } catch {
        // A damaged entry is left out; the router asks again for its name.
      }
    }
  }
  return out;
}

/**
 * The store without the certificates whose names (main and SANs) are all in `retired` (spec
 * 33.1: addresses Nearzero took away that no route uses). Everything else stays as it was: the
 * accounts, other resolvers and every other certificate. An entry whose names can't be read is
 * kept. `removed` lists the names of each certificate taken out. Throws for a document that
 * isn't a store, so nothing is written over it.
 */
export function withoutRetired(
  store: unknown,
  retired: ReadonlySet<string>,
): { store: Record<string, unknown>; removed: string[][] } {
  if (typeof store !== "object" || store === null || Array.isArray(store)) {
    throw new Error("The router's certificate store isn't a JSON object.");
  }
  const removed: string[][] = [];
  const out: Record<string, unknown> = {};
  for (const [name, resolver] of Object.entries(store)) {
    const certificates = (resolver as { Certificates?: unknown } | null)?.Certificates;
    if (!Array.isArray(certificates)) {
      out[name] = resolver;
      continue;
    }
    const kept = certificates.filter((entry: unknown) => {
      const domain = (entry as { domain?: { main?: unknown; sans?: unknown } } | null)?.domain;
      const names = [
        ...(typeof domain?.main === "string" ? [domain.main] : []),
        ...(Array.isArray(domain?.sans) ? domain.sans : []),
      ]
        .filter((value): value is string => typeof value === "string" && value !== "")
        .map((value) => value.toLowerCase());
      if (names.length === 0 || !names.every((value) => retired.has(value))) return true;
      removed.push([...new Set(names)]);
      return false;
    });
    out[name] =
      kept.length === certificates.length
        ? resolver
        : { ...(resolver as Record<string, unknown>), Certificates: kept };
  }
  return { store: out, removed };
}

/** Reads the router's certificate store. A store that doesn't exist yet holds nothing. */
export async function readStoredCertificates(docker: DockerClient): Promise<StoredCertificate[]> {
  let response: Response;
  try {
    response = await docker.request("GET", `/containers/${ROUTER_CONTAINER}/archive`, {
      query: { path: ACME_STORE_PATH },
    });
  } catch (error) {
    if (error instanceof DockerError && error.status === 404) return [];
    throw error;
  }
  const file = firstTarFile(new Uint8Array(await response.arrayBuffer()));
  if (!file || file.length === 0) return [];
  return certificatesIn(new TextDecoder().decode(file));
}

// ---- The router's log: failed attempts

export interface AcmeFailure {
  hostnames: string[];
  at: number;
  rateLimited: boolean;
  /**
   * Whether it counts toward the 3-per-hour pause: only a check Let's Encrypt made of the name
   * (R3-18). Couldn't reach Let's Encrypt, or a name refused by policy, doesn't.
   */
  counts: boolean;
  /** The reason, shortened for people. */
  message: string;
  raw: string;
}

const FAILURE_MESSAGES = [
  /unable to obtain acme certificate/i,
  /error renewing certificate/i,
  /cannot obtain certificates/i,
];

/** The hostnames an ACME log entry is about. */
function hostnamesOf(entry: Record<string, unknown>, error: string): string[] {
  const names = new Set<string>();
  const domains = entry.domains;
  if (Array.isArray(domains))
    for (const d of domains) if (typeof d === "string") names.add(d.toLowerCase());
  const domain = entry.domain as { main?: string; sans?: string[] } | undefined;
  if (domain?.main) names.add(domain.main.toLowerCase());
  if (names.size === 0 && typeof entry.rule === "string") {
    for (const match of entry.rule.matchAll(/Host\(`([^`]+)`\)/g))
      names.add((match[1] as string).toLowerCase());
  }
  if (names.size === 0) {
    const listed = /for the domains? \[([^\]]+)\]/i.exec(error);
    for (const name of listed?.[1]?.split(/[\s,]+/) ?? []) if (name) names.add(name.toLowerCase());
  }
  return [...names];
}

/** The useful part of an ACME error: after the error type, without the long preamble. */
export function shortReason(error: string): string {
  const flat = error.replace(/\s+/g, " ").trim();
  const typed = /urn:ietf:params:acme:error:([A-Za-z]+) :: (.+)$/.exec(flat);
  let reason = typed ? `${typed[1]}: ${typed[2]}` : flat;
  // Traefik lists problems in brackets; the last one's closing bracket isn't part of it.
  if (reason.endsWith("]") && !reason.includes("[")) reason = reason.slice(0, -1);
  return reason.length > 400 ? `${reason.slice(0, 397)}...` : reason;
}

/** One line of the router's JSON log, as a failed attempt, or null when it isn't one. */
export function parseAcmeLine(line: string, now = Date.now()): AcmeFailure | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const level = String(entry.level ?? "").toLowerCase();
  const message = String(entry.message ?? entry.msg ?? "");
  if (level !== "error" && level !== "warn" && level !== "warning") return null;
  if (!FAILURE_MESSAGES.some((pattern) => pattern.test(message))) return null;
  const error = String(entry.error ?? "");
  const hostnames = hostnamesOf(entry, error);
  if (hostnames.length === 0) return null;
  const time = typeof entry.time === "string" ? Date.parse(entry.time) : Number.NaN;
  return {
    hostnames,
    at: Number.isNaN(time) ? now : time,
    rateLimited: isRateLimitError(error),
    counts: failureCountsTowardPause(error),
    message: shortReason(error || message),
    raw: error,
  };
}
