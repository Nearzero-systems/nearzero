import { Resolver } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { isIP, Socket } from "node:net";
import * as tls from "node:tls";
import { isPublicAddress } from "@nearzero/shared";
import { type ResolveHost, systemResolve } from "../../security/outbound.ts";

/**
 * The Agent's checks from outside (spec 34.1): DNS, HTTP, TLS and TCP ports, run from the
 * Nearzero control plane the way a visitor's computer would see a server. They only look, and
 * they only reach public addresses and the workspace's own servers (spec 23.9): never this
 * machine, a private network or a cloud's metadata address. Each connection goes to the address
 * that was checked, so a name can't resolve to something else between the check and the
 * connection.
 */

export const DNS_TYPES = [
  "A",
  "AAAA",
  "CNAME",
  "MX",
  "NS",
  "TXT",
  "SOA",
  "CAA",
  "SRV",
  "PTR",
] as const;
export type DnsType = (typeof DNS_TYPES)[number];

/** Asks one set of DNS resolvers. */
export interface DnsAsker {
  /** Records of one type; throws with a `code` (ENOTFOUND, ENODATA, ETIMEOUT…) like node:dns. */
  ask(name: string, type: DnsType): Promise<unknown[]>;
  reverse(address: string): Promise<string[]>;
}

export interface NetworkSettings {
  /** Looks a name up the way connections do (the system resolver). */
  resolveHost: ResolveHost;
  /** The public resolvers DNS checks ask by default (NEARZERO_DNS_RESOLVERS). */
  resolvers: readonly string[];
  /** A DNS asker for these resolver addresses. */
  dnsAt(servers: readonly string[]): DnsAsker;
  /** Lets checks reach private addresses. Only tests set it. */
  allowInternal: boolean;
  /** How long one connection or question may take. */
  timeoutMs: number;
}

function nodeDnsAt(servers: readonly string[]): DnsAsker {
  const resolver = () => {
    // A fresh resolver per question, so nothing is answered from an earlier answer (spec 32.35).
    const fresh = new Resolver({ timeout: 4_000, tries: 2 });
    fresh.setServers([...servers]);
    return fresh;
  };
  return {
    async ask(name, type) {
      const r = resolver();
      switch (type) {
        case "A":
          return r.resolve4(name, { ttl: true });
        case "AAAA":
          return r.resolve6(name, { ttl: true });
        case "SOA":
          return [await r.resolveSoa(name)];
        case "PTR":
          return r.resolvePtr(name);
        default:
          return (await r.resolve(name, type)) as unknown[];
      }
    },
    reverse: (address) => resolver().reverse(address),
  };
}

export function defaultNetworkSettings(resolvers: readonly string[]): NetworkSettings {
  return {
    resolveHost: systemResolve,
    resolvers,
    dnsAt: nodeDnsAt,
    allowInternal: false,
    timeoutMs: 10_000,
  };
}

// ---- Where a check may go

export class CheckRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckRefused";
  }
}

export interface KnownServer {
  name: string;
  address: string | null;
}

export interface CheckTarget {
  /** The name as given (or the server's address when a server name was given). */
  host: string;
  /** The address the check connects to. */
  address: string;
  /** Every address the name has. */
  addresses: string[];
  /** The workspace server it is, if any. */
  server: string | null;
}

const HOSTNAME =
  /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?)(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?)*\.?$/i;

/** A host from what the model typed: a name, an address, or a URL's host. */
export function plainHost(raw: string): string {
  let host = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    try {
      host = new URL(host).hostname;
    } catch {
      throw new CheckRefused(`"${raw}" is not a host name or an address.`);
    }
  }
  host = host
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (!isIP(host) && !HOSTNAME.test(host))
    throw new CheckRefused(`"${raw}" is not a host name or an address.`);
  return host;
}

const OUTSIDE_ONLY =
  "Checks from Nearzero only go to public addresses and your servers, never to private networks or this machine. To check something from inside a server, run curl, dig or nc there with run_server_command.";

/**
 * Where a check of `rawHost` connects: refuses private and internal addresses unless the host is
 * one of the workspace's servers (by name or address). `pinned` is an address to use instead of
 * looking the name up (like curl --resolve), allowed when public or a server's.
 */
export async function checkTarget(
  settings: NetworkSettings,
  servers: readonly KnownServer[],
  rawHost: string,
  pinned?: string,
): Promise<CheckTarget> {
  let host = plainHost(rawHost);
  const byName = servers.find((server) => server.name.toLowerCase() === host && server.address);
  if (byName?.address) host = plainHost(byName.address);
  const serverAddresses = new Set(
    servers.flatMap((server) => (server.address ? [server.address.toLowerCase()] : [])),
  );
  const server = byName ?? servers.find((one) => one.address?.toLowerCase() === host) ?? null;
  const allowed = (address: string) =>
    settings.allowInternal ||
    isPublicAddress(address) ||
    server !== null ||
    serverAddresses.has(address.toLowerCase());

  let addresses: string[];
  if (pinned) {
    const address = pinned.trim().replace(/^\[|\]$/g, "");
    if (!isIP(address)) throw new CheckRefused(`"${pinned}" is not an IP address.`);
    addresses = [address];
  } else if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await withDeadline(
        settings.resolveHost(host),
        settings.timeoutMs,
        `Looking up ${host}`,
      );
    } catch (error) {
      if (error instanceof CheckRefused) throw error;
      throw new CheckRefused(
        `${host} doesn't resolve to any address (${(error as { code?: string }).code ?? "no answer"}). Check its DNS with check_dns.`,
      );
    }
    if (addresses.length === 0)
      throw new CheckRefused(
        `${host} doesn't resolve to any address. Check its DNS with check_dns.`,
      );
  }
  const refused = addresses.filter((address) => !allowed(address));
  if (refused.length > 0) {
    throw new CheckRefused(
      `${host} points at ${refused.join(", ")}, a private or internal address. ${OUTSIDE_ONLY}`,
    );
  }
  // IPv4 first: the control plane may have no IPv6 route.
  const ordered = [
    ...addresses.filter((a) => isIP(a) === 4),
    ...addresses.filter((a) => isIP(a) === 6),
  ];
  return { host, address: ordered[0] as string, addresses: ordered, server: server?.name ?? null };
}

function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new CheckRefused(`${what} took longer than ${Math.round(ms / 1000)} seconds.`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// ---- DNS

export interface DnsAnswer {
  type: DnsType;
  /** "found", "none" (the name exists without such records), "no-name" (NXDOMAIN) or "failed". */
  outcome: "found" | "none" | "no-name" | "failed";
  records: string[];
  error?: string;
}

function recordText(type: DnsType, record: unknown): string {
  if (typeof record === "string") return record;
  const value = record as Record<string, unknown>;
  switch (type) {
    case "A":
    case "AAAA":
      return value.ttl !== undefined
        ? `${value.address} (TTL ${value.ttl} s)`
        : String(value.address);
    case "MX":
      return `${value.priority} ${value.exchange}`;
    case "TXT":
      return Array.isArray(record) ? (record as string[]).join("") : String(record);
    case "SOA":
      return `${value.nsname} ${value.hostmaster} serial ${value.serial} (refresh ${value.refresh}, retry ${value.retry}, expire ${value.expire}, minimum TTL ${value.minttl})`;
    case "CAA": {
      const tag = ["issue", "issuewild", "iodef", "contactemail", "contactphone"].find(
        (key) => key in value,
      );
      return `${value.critical ?? 0} ${tag ?? "?"} "${tag ? value[tag] : ""}"`;
    }
    case "SRV":
      return `${value.priority} ${value.weight} ${value.port} ${value.name}`;
    default:
      return JSON.stringify(record);
  }
}

export async function askDns(asker: DnsAsker, name: string, type: DnsType): Promise<DnsAnswer> {
  try {
    const records = (await asker.ask(name, type)).map((record) => recordText(type, record));
    return records.length === 0
      ? { type, outcome: "none", records }
      : { type, outcome: "found", records };
  } catch (error) {
    const code = (error as { code?: string }).code ?? "";
    if (code === "ENOTFOUND" || code === "NXDOMAIN")
      return { type, outcome: "no-name", records: [] };
    if (code === "ENODATA" || code === "NODATA") return { type, outcome: "none", records: [] };
    return { type, outcome: "failed", records: [], error: code || (error as Error).message };
  }
}

/** The zone's own nameservers: the NS records of the closest enclosing name that has them. */
export async function zoneNameservers(
  asker: DnsAsker,
  name: string,
): Promise<{ zone: string; nameservers: string[] } | null> {
  const labels = name.replace(/\.$/, "").split(".");
  for (let index = 0; index < labels.length - 1; index++) {
    const zone = labels.slice(index).join(".");
    const answer = await askDns(asker, zone, "NS");
    if (answer.outcome === "found") return { zone, nameservers: answer.records };
  }
  return null;
}

// ---- HTTP

export interface HttpHop {
  url: string;
  address: string;
  status: number;
  statusText: string;
  ms: number;
  headers: Record<string, string>;
  setCookies: string[];
  location: string | null;
}

export interface HttpResult {
  hops: HttpHop[];
  body: string;
  bodyBytes: number;
  bodyCut: boolean;
  contentType: string | null;
  error: string | null;
}

/** The headers worth reading in a check; cookies are listed by name only. */
const SHOWN_HEADERS = [
  "server",
  "location",
  "content-type",
  "content-length",
  "content-encoding",
  "cache-control",
  "age",
  "etag",
  "last-modified",
  "strict-transport-security",
  "content-security-policy",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "permissions-policy",
  "access-control-allow-origin",
  "x-powered-by",
  "via",
  "x-cache",
  "cf-cache-status",
  "cf-ray",
  "x-served-by",
  "alt-svc",
  "www-authenticate",
  "retry-after",
  "x-robots-tag",
  "vary",
];

const BODY_MAX_BYTES = 64 * 1024;

const TLS_ERRORS: Record<string, string> = {
  CERT_HAS_EXPIRED: "its certificate has expired",
  ERR_TLS_CERT_ALTNAME_INVALID: "its certificate is not for this name",
  DEPTH_ZERO_SELF_SIGNED_CERT: "its certificate is self-signed",
  SELF_SIGNED_CERT_IN_CHAIN: "its certificate chain has a self-signed certificate",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE:
    "its certificate chain is incomplete (an intermediate certificate is missing)",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY:
    "its certificate's issuer isn't trusted (or an intermediate certificate is missing)",
  CERT_NOT_YET_VALID: "its certificate isn't valid yet",
  ERR_SSL_WRONG_VERSION_NUMBER: "it doesn't speak TLS on this port",
  ECONNREFUSED: "nothing accepted the connection (refused)",
  ECONNRESET: "the connection was reset",
  ETIMEDOUT: "it didn't answer in time",
  EHOSTUNREACH: "the address can't be reached",
  ENETUNREACH: "the network can't be reached (no route)",
};

export function connectionError(error: unknown): string {
  const code = (error as { code?: string }).code ?? "";
  if (TLS_ERRORS[code]) return TLS_ERRORS[code] as string;
  const message = (error as Error).message ?? String(error);
  return code ? `${code}: ${message.replace(/ fetching "[^"]*".*$/, "")}` : message;
}

/** One request to a fixed address, the name kept for SNI, the Host header and the certificate. */
function requestOnce(
  url: URL,
  address: string,
  method: "GET" | "HEAD",
  options: { timeoutMs: number; ignoreCertificate: boolean },
): Promise<{ hop: HttpHop; body: Buffer; bodyBytes: number; bodyCut: boolean }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const secure = url.protocol === "https:";
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const request = (secure ? https : http).request(
      {
        host: address,
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          Host: url.host,
          "User-Agent": "Nearzero-Agent-Check/1",
          Accept: "*/*",
          "Accept-Encoding": "identity",
        },
        ...(secure
          ? {
              servername: isIP(hostname) ? undefined : hostname,
              rejectUnauthorized: !options.ignoreCertificate,
            }
          : {}),
        timeout: options.timeoutMs,
      },
      (response) => {
        const headers: Record<string, string> = {};
        for (const name of SHOWN_HEADERS) {
          const value = response.headers[name];
          if (value !== undefined)
            headers[name] = Array.isArray(value) ? value.join(", ") : String(value);
        }
        const cookies = response.headers["set-cookie"] ?? [];
        const hop: HttpHop = {
          url: url.toString(),
          address,
          status: response.statusCode ?? 0,
          statusText: response.statusMessage ?? "",
          ms: Date.now() - started,
          headers,
          setCookies: (Array.isArray(cookies) ? cookies : [cookies]).map((cookie) => {
            const [pair = "", ...attributes] = String(cookie).split(";");
            const name = pair.split("=")[0]?.trim() ?? "";
            const flags = attributes
              .map((a) => a.trim().split("=")[0]?.toLowerCase())
              .filter((a) => ["secure", "httponly", "samesite"].includes(a ?? ""));
            return `${name}${flags.length ? ` (${flags.join(", ")})` : ""}`;
          }),
          location:
            typeof response.headers.location === "string" ? response.headers.location : null,
        };
        const chunks: Buffer[] = [];
        let bytes = 0;
        let cut = false;
        response.on("data", (chunk: Buffer) => {
          if (bytes < BODY_MAX_BYTES) chunks.push(chunk.subarray(0, BODY_MAX_BYTES - bytes));
          bytes += chunk.length;
          if (bytes >= BODY_MAX_BYTES && !cut) {
            cut = true;
            response.destroy();
            resolve({ hop, body: Buffer.concat(chunks), bodyBytes: bytes, bodyCut: true });
          }
        });
        response.on("end", () =>
          resolve({ hop, body: Buffer.concat(chunks), bodyBytes: bytes, bodyCut: false }),
        );
        response.on("error", (error) => (cut ? undefined : reject(error)));
      },
    );
    request.on("timeout", () =>
      request.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })),
    );
    request.on("error", reject);
    request.end();
  });
}

export async function httpCheck(
  settings: NetworkSettings,
  servers: readonly KnownServer[],
  startUrl: string,
  options: {
    method: "GET" | "HEAD";
    followRedirects: boolean;
    address?: string;
    ignoreCertificate: boolean;
  },
): Promise<HttpResult> {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(startUrl) ? startUrl : `https://${startUrl}`);
  } catch {
    throw new CheckRefused(`"${startUrl}" is not a URL.`);
  }
  const hops: HttpHop[] = [];
  const firstHost = url.host;
  for (let hopIndex = 0; hopIndex <= 10; hopIndex++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new CheckRefused(`Only http and https URLs can be checked (not ${url.protocol}).`);
    }
    if (url.username || url.password)
      throw new CheckRefused("URLs with a user name or password in them are not checked.");
    // The pinned address applies to the first host only; redirects elsewhere are looked up.
    const pinned = url.host === firstHost ? options.address : undefined;
    const target = await checkTarget(settings, servers, url.hostname, pinned);
    let done: Awaited<ReturnType<typeof requestOnce>>;
    try {
      done = await requestOnce(url, target.address, options.method, {
        timeoutMs: settings.timeoutMs,
        ignoreCertificate: options.ignoreCertificate,
      });
    } catch (error) {
      return {
        hops,
        body: "",
        bodyBytes: 0,
        bodyCut: false,
        contentType: null,
        error: `${url.toString()} (${target.address}): ${connectionError(error)}`,
      };
    }
    hops.push(done.hop);
    const redirect = done.hop.status >= 300 && done.hop.status < 400 && done.hop.location;
    if (!redirect || !options.followRedirects || hopIndex === 10) {
      const contentType = done.hop.headers["content-type"] ?? null;
      const textual = !contentType || /text|json|xml|javascript|html|yaml|csv/i.test(contentType);
      return {
        hops,
        body: textual
          ? done.body.toString("utf8")
          : `[${contentType}, ${done.bodyBytes.toLocaleString("en-US")} bytes, not shown]`,
        bodyBytes: done.bodyBytes,
        bodyCut: done.bodyCut,
        contentType,
        error:
          hopIndex === 10 && redirect ? "Stopped after 10 redirects (a redirect loop?)." : null,
      };
    }
    url = new URL(done.hop.location as string, url);
  }
  return {
    hops,
    body: "",
    bodyBytes: 0,
    bodyCut: false,
    contentType: null,
    error: "Stopped after 10 redirects.",
  };
}

// ---- TLS

export interface TlsResult {
  protocol: string | null;
  cipher: string | null;
  alpn: string | null;
  trusted: boolean;
  trustError: string | null;
  nameMatches: boolean;
  subject: string | null;
  issuer: string | null;
  names: string[];
  validFrom: string | null;
  validTo: string | null;
  daysLeft: number | null;
  fingerprint: string | null;
  ms: number;
}

function distinguished(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const parts = value as Record<string, unknown>;
  const order = ["CN", "O", "OU", "C"];
  const text = order
    .filter((key) => parts[key])
    .map((key) => `${key}=${parts[key]}`)
    .join(", ");
  return text || null;
}

export function tlsCheck(
  target: CheckTarget,
  port: number,
  servername: string | null,
  timeoutMs: number,
  now = Date.now(),
): Promise<TlsResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const sni = servername ?? (isIP(target.host) ? undefined : target.host);
    const socket = tls.connect({
      host: target.address,
      port,
      ...(sni ? { servername: sni } : {}),
      rejectUnauthorized: false,
      ALPNProtocols: ["h2", "http/1.1"],
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const certificate = socket.getPeerCertificate() as
        | tls.PeerCertificate
        | Record<string, never>;
      const has = certificate && Object.keys(certificate).length > 0;
      const names =
        has && "subjectaltname" in certificate && certificate.subjectaltname
          ? certificate.subjectaltname
              .split(", ")
              .map((name) => name.replace(/^DNS:|^IP Address:/, ""))
          : [];
      const validTo = has && "valid_to" in certificate ? certificate.valid_to : null;
      const nameMatches =
        has && sni
          ? tls.checkServerIdentity(sni, certificate as tls.PeerCertificate) === undefined
          : false;
      resolve({
        protocol: socket.getProtocol() ?? null,
        cipher: socket.getCipher()?.name ?? null,
        alpn: typeof socket.alpnProtocol === "string" ? socket.alpnProtocol : null,
        trusted: socket.authorized,
        trustError: socket.authorizationError
          ? connectionError({
              code: String(socket.authorizationError),
              message: String(socket.authorizationError),
            })
          : null,
        nameMatches,
        subject: has ? distinguished((certificate as tls.PeerCertificate).subject) : null,
        issuer: has ? distinguished((certificate as tls.PeerCertificate).issuer) : null,
        names: names.slice(0, 50),
        validFrom: has && "valid_from" in certificate ? certificate.valid_from : null,
        validTo,
        daysLeft: validTo ? Math.floor((Date.parse(validTo) - now) / 86_400_000) : null,
        fingerprint: has && "fingerprint256" in certificate ? certificate.fingerprint256 : null,
        ms: Date.now() - started,
      });
      socket.destroy();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });
}

// ---- TCP ports

export interface PortResult {
  port: number;
  state: "open" | "closed" | "no answer" | "unreachable" | "failed";
  ms: number;
  /** The first line a service sends on its own (SSH, SMTP, FTP…), if any. */
  banner: string | null;
  detail?: string;
}

export function portCheck(address: string, port: number, timeoutMs: number): Promise<PortResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = new Socket();
    let settled = false;
    let connected = false;
    let banner = "";
    const finish = (result: Omit<PortResult, "port" | "ms">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ port, ms: Date.now() - started, ...result });
    };
    const timer = setTimeout(
      () =>
        finish({
          state: "no answer",
          banner: null,
          detail: "no reply in time: a firewall may be dropping it",
        }),
      timeoutMs,
    );
    socket.once("connect", () => {
      connected = true;
      clearTimeout(timer);
      const openedAt = Date.now() - started;
      // Wait a moment for a greeting; most HTTP-like services send nothing first.
      setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        const first =
          banner
            .split(/\r?\n/)[0]
            ?.replace(/[^\x20-\x7e]/g, "")
            .slice(0, 160) ?? "";
        resolve({ port, ms: openedAt, state: "open", banner: first || null });
      }, 1_200);
    });
    socket.on("data", (chunk: Buffer) => {
      if (banner.length < 512) banner += chunk.toString("latin1");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (connected) return; // a reset after connecting still means open
      if (error.code === "ECONNREFUSED" || error.code === "ECONNRESET")
        finish({
          state: "closed",
          banner: null,
          detail: "refused: nothing listens there, or a firewall rejects it",
        });
      else if (error.code === "EHOSTUNREACH" || error.code === "ENETUNREACH")
        finish({ state: "unreachable", banner: null, detail: connectionError(error) });
      else finish({ state: "failed", banner: null, detail: connectionError(error) });
    });
    socket.connect({ host: address, port });
  });
}
