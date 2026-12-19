import { lookup } from "node:dns/promises";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect, createServer, isIP, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The entry point of Nearzero's screenshot image (ghcr.io/nearzero-systems/nearzero-shot, spec
 * 43): opens one address in headless Chromium and writes a WebP image of what it shows to
 * standard output.
 *
 *   nearzero-shot <http or https address> [width] [height] [scale]
 *
 * The page gets a window of `width` by `height` CSS pixels (1280 by 800 when left out) drawn at
 * `scale` (0.5: a 640 by 400 image), so the file stays small. The image is taken once the page has
 * loaded and its network is idle (no request for half a second, as Chromium counts it), or a few
 * seconds after it loaded when it never goes idle (a page that keeps a connection open), and at
 * the latest when the time is up, if the page showed anything by then.
 *
 * Every connection the page makes goes through a gate in this script (`startGate`, a SOCKS5
 * proxy on 127.0.0.1 that Chromium is told to use for everything, this machine included): the
 * app itself, at the address the runner found for it, and public addresses on the web ports (80
 * and 443) pass; this machine, private, shared, link-local (cloud metadata), multicast and
 * reserved addresses are refused, and so is any other port of a public address: a server's own
 * public address is often on its network card, and its other ports may be closed only by the
 * provider's firewall, which a connection from the server itself never meets.
 * The gate looks names up itself and connects to the address it checked, so a name can't point
 * somewhere else between the check and the connection. The browser shares the app's network
 * with the router, other apps and their databases, and runs scripts nobody checked; this keeps
 * them from reaching any of it. WebRTC can't go around the gate (no UDP but through a proxy),
 * nor can QUIC (off).
 *
 * Chromium is driven over the DevTools protocol on a port only reachable inside the container,
 * from this script: the page itself can't use it, as Chromium refuses DevTools connections that
 * come from a page (they carry an Origin). The runner starts this in a throwaway container with
 * no capabilities, a read-only root filesystem, no new privileges, an unprivileged user and
 * limits on memory, processes, CPU and time. That container is the sandbox: Chromium's own
 * sandbox needs privileges such a container doesn't have (user namespaces or a setuid helper),
 * so Chromium runs with --no-sandbox.
 *
 * Exit codes: 0 the image is on standard output; 2 the arguments are wrong; 3 the address didn't
 * answer (nothing listens, or not over HTTP); 4 the page showed nothing in time; 1 anything else.
 * What went wrong is one line on standard error.
 */

export interface ShotOptions {
  url: string;
  /**
   * The app's address on its network, as the runner checked it (NEARZERO_SHOT_PIN): the page's
   * own host is connected there, never wherever its name points at the time. Null to look it up.
   */
  pin: string | null;
  width: number;
  height: number;
  scale: number;
  /** Everything (Chromium starting, the page, the image) ends within this. */
  deadlineMs: number;
  /** How long after the load event the image waits for the network to go idle. */
  idleWaitMs: number;
  /** WebP quality, 0 to 100. */
  quality: number;
}

export const SHOT_DEFAULTS = {
  width: 1280,
  height: 800,
  scale: 0.5,
  deadlineMs: 20_000,
  idleWaitMs: 4_000,
  quality: 80,
} as const;

/** A short pause after the network went idle, for the last paint (web fonts, transitions). */
const SETTLE_MS = 500;
/** The time kept for taking the image at the end. */
const CAPTURE_MS = 2_000;

export class ShotError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.name = "ShotError";
    this.exitCode = exitCode;
  }
}

function whole(text: string | undefined, name: string, fallback: number, min: number, max: number) {
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ShotError(2, `The ${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** The command line, checked: only http and https addresses, sizes within reason. */
export function parseShotArgs(args: readonly string[], pin?: string): ShotOptions {
  const [address, width, height, scale] = args;
  if (!address || args.length > 4) {
    throw new ShotError(2, "Usage: nearzero-shot <address> [width] [height] [scale]");
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new ShotError(2, "The address isn't a web address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ShotError(2, "Only http and https addresses can be opened.");
  }
  if (pin !== undefined && pin !== "" && isIP(pin) === 0) {
    throw new ShotError(2, "NEARZERO_SHOT_PIN must be an IP address.");
  }
  const factor = scale === undefined || scale === "" ? SHOT_DEFAULTS.scale : Number(scale);
  if (!Number.isFinite(factor) || factor < 0.1 || factor > 2) {
    throw new ShotError(2, "The scale must be a number from 0.1 to 2.");
  }
  return {
    url: url.href,
    pin: pin ? pin : null,
    width: whole(width, "width", SHOT_DEFAULTS.width, 320, 3840),
    height: whole(height, "height", SHOT_DEFAULTS.height, 200, 2160),
    scale: factor,
    deadlineMs: SHOT_DEFAULTS.deadlineMs,
    idleWaitMs: SHOT_DEFAULTS.idleWaitMs,
    quality: SHOT_DEFAULTS.quality,
  };
}

/** The page's own host and port, from its address. */
export function targetOf(url: string): { host: string; port: number } {
  const parsed = new URL(url);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  return { host: hostKey(parsed.hostname), port };
}

/**
 * Chromium's command line: headless, nothing it doesn't need, DevTools on a free local port,
 * and every connection through the gate on `gatePort`.
 */
export function chromiumArgs(options: ShotOptions, profile: string, gatePort: number): string[] {
  const { port } = targetOf(options.url);
  return [
    "--headless",
    // The container is the sandbox (see above).
    "--no-sandbox",
    "--disable-gpu",
    // /dev/shm is small in a container; shared memory goes to /tmp (a tmpfs) instead.
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-component-update",
    "--disable-background-networking",
    "--disable-breakpad",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--deny-permission-prompts",
    "--password-store=basic",
    `--user-data-dir=${profile}`,
    `--window-size=${options.width},${options.height}`,
    `--force-device-scale-factor=${options.scale}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    // Everything through the gate, this machine too (Chromium leaves loopback out by default);
    // names are looked up by the gate, never here.
    `--proxy-server=socks5://127.0.0.1:${gatePort}`,
    "--proxy-bypass-list=<-loopback>",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    // WebRTC only through the proxy (which carries no UDP), and no QUIC, which a proxy can't carry.
    "--force-webrtc-ip-handling-policy",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
    // An app may listen on a port Chromium refuses by default (6000, 6665 and others).
    `--explicitly-allowed-ports=${port}`,
    "about:blank",
  ];
}

// ---------- The gate: where the page may connect

/** A host as the gate compares it: lowercase, without brackets or a final dot. */
function hostKey(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function v4Number(text: string): number {
  return text.split(".").reduce((value, part) => value * 256 + Number(part), 0);
}

/** IPv4 ranges that aren't the public internet (RFC 6890 and its updates). */
const V4_BLOCKED: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function publicV4(value: number): boolean {
  return !V4_BLOCKED.some(
    ([base, bits]) => value >>> (32 - bits) === v4Number(base) >>> (32 - bits),
  );
}

/** An IPv6 address (already known to be one) as a number. */
function v6Number(text: string): bigint | null {
  let head = text;
  let tail: number | null = null;
  const lastColon = text.lastIndexOf(":");
  const last = text.slice(lastColon + 1);
  if (last.includes(".")) {
    if (isIP(last) !== 4) return null;
    tail = v4Number(last);
    head = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const parts = (part: string | undefined) => (part ? part.split(":") : []);
  const left = parts(halves[0]);
  const right = parts(halves[1]);
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? left.length !== 8 : missing < 1) return null;
  const groups = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...right];
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  if (tail !== null) value = (value & ~0xffffffffn) | BigInt(tail);
  return value;
}

const v6In = (value: bigint, base: bigint, bits: number) =>
  value >> BigInt(128 - bits) === base >> BigInt(128 - bits);

/** Within global unicast (2000::/3): ranges that aren't the public internet. */
const V6_BLOCKED: readonly (readonly [bigint, number])[] = [
  [0x2001n << 112n, 23], // IETF protocol assignments (Teredo, ORCHID…)
  [(0x2001n << 112n) | (0x0db8n << 96n), 32], // documentation
  [0x2002n << 112n, 16], // 6to4
  [0x3fffn << 112n, 20], // documentation
];

function publicV6(value: bigint): boolean {
  // IPv4 written as IPv6 (::ffff:a.b.c.d), and NAT64 (64:ff9b::a.b.c.d): judged as IPv4.
  if (v6In(value, 0xffff00000000n, 96) || v6In(value, 0x64ff9bn << 96n, 96)) {
    return publicV4(Number(value & 0xffffffffn));
  }
  if (!v6In(value, 0x2000n << 112n, 3)) return false;
  return !V6_BLOCKED.some(([base, bits]) => v6In(value, base, bits));
}

/**
 * Whether an address is on the public internet: not this machine, not a private, shared,
 * link-local (cloud metadata), multicast, reserved or documentation range.
 */
export function isPublicAddress(address: string): boolean {
  const text = hostKey(address);
  if (isIP(text) === 4) return publicV4(v4Number(text));
  if (isIP(text) !== 6) return false;
  const value = v6Number(text);
  return value !== null && publicV6(value);
}

/** Where the page's own host is: its name and port, and the address the runner checked. */
export interface Reach {
  host: string;
  port: number;
  pin: string | null;
}

export type Resolve = (name: string) => Promise<string[]>;

async function lookupAll(name: string): Promise<string[]> {
  const found = await lookup(name, { all: true, verbatim: true });
  return found.map((item) => item.address);
}

/** The ports a page may reach on the public internet: the web's, never a server's others. */
export const PUBLIC_PORTS: ReadonlySet<number> = new Set([80, 443]);

/**
 * Where a connection the page asked for goes: the app's own address for its host and port, a
 * public address on a web port for anything else, or null (refused).
 */
export async function allowedAddress(
  host: string,
  port: number,
  reach: Reach,
  resolve: Resolve = lookupAll,
): Promise<string | null> {
  const name = hostKey(host);
  if (name === hostKey(reach.host) && port === reach.port) {
    if (reach.pin) return reach.pin;
    if (isIP(name)) return name;
    return (await resolve(name).catch(() => []))[0] ?? null;
  }
  if (!PUBLIC_PORTS.has(port)) return null;
  if (isIP(name)) return isPublicAddress(name) ? name : null;
  const addresses = await resolve(name).catch(() => []);
  return addresses.find(isPublicAddress) ?? null;
}

/** A SOCKS5 reply: success (0), refused by the rules (2), unreachable (4), refused (5)… */
function socksReply(code: number): Buffer {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

type SocksRequest = { host: string; port: number; length: number } | { error: number };

/** A SOCKS5 request from the start of `buffer`; null until it has all of it. */
export function parseSocksRequest(buffer: Buffer): SocksRequest | null {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 5) return { error: 1 };
  if (buffer[1] !== 1) return { error: 7 };
  const kind = buffer[3];
  let host: string;
  let at: number;
  if (kind === 1) {
    if (buffer.length < 10) return null;
    host = [...buffer.subarray(4, 8)].join(".");
    at = 8;
  } else if (kind === 3) {
    if (buffer.length < 5) return null;
    const size = buffer[4] ?? 0;
    if (buffer.length < 5 + size + 2) return null;
    host = buffer.toString("latin1", 5, 5 + size);
    at = 5 + size;
  } else if (kind === 4) {
    if (buffer.length < 22) return null;
    const groups: string[] = [];
    for (let index = 0; index < 8; index++)
      groups.push(buffer.readUInt16BE(4 + index * 2).toString(16));
    host = groups.join(":");
    at = 20;
  } else {
    return { error: 8 };
  }
  return { host, port: buffer.readUInt16BE(at), length: at + 2 };
}

export interface Gate {
  port: number;
  /** What was refused, "host:port", for the last line on standard error. */
  refused: string[];
  close(): void;
}

/**
 * The gate: SOCKS5 (RFC 1928) on 127.0.0.1, CONNECT only, without authentication, each
 * connection checked by `allowedAddress` and then carried as it is.
 */
export function startGate(reach: Reach, resolve: Resolve = lookupAll): Promise<Gate> {
  const sockets = new Set<Socket>();
  const refused: string[] = [];
  const server = createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    let buffer = Buffer.alloc(0);
    let greeted = false;
    let deciding = false;
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!greeted) {
        if (buffer.length < 2) return;
        const count = buffer[1] ?? 0;
        if (buffer.length < 2 + count) return;
        const methods = buffer.subarray(2, 2 + count);
        if (buffer[0] !== 5 || !methods.includes(0)) {
          client.end(Buffer.from([5, 0xff]));
          return;
        }
        buffer = buffer.subarray(2 + count);
        greeted = true;
        client.write(Buffer.from([5, 0]));
      }
      if (deciding) return;
      const request = parseSocksRequest(buffer);
      if (request === null) return;
      if ("error" in request) {
        client.end(socksReply(request.error));
        return;
      }
      deciding = true;
      buffer = buffer.subarray(request.length);
      client.off("data", onData);
      client.pause();
      void allowedAddress(request.host, request.port, reach, resolve)
        .catch(() => null)
        .then((address) => {
          if (!address) {
            refused.push(`${request.host}:${request.port}`);
            client.end(socksReply(2));
            return;
          }
          // Chromium may have given up on it meanwhile.
          if (client.destroyed) return;
          const upstream = connect({ host: address, port: request.port });
          sockets.add(upstream);
          let open = false;
          upstream.once("connect", () => {
            open = true;
            client.write(socksReply(0));
            if (buffer.length > 0) upstream.write(buffer);
            client.pipe(upstream);
            upstream.pipe(client);
            client.resume();
          });
          upstream.on("error", () => {
            if (open) client.destroy();
            else client.end(socksReply(5));
            upstream.destroy();
          });
          upstream.on("close", () => {
            sockets.delete(upstream);
            if (open) client.destroy();
          });
          client.on("close", () => upstream.destroy());
        });
    };
    client.on("data", onData);
  });
  return new Promise((resolveGate, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolveGate({
        port,
        refused,
        close() {
          server.close();
          for (const socket of sockets) socket.destroy();
          sockets.clear();
        },
      });
    });
  });
}

/** The DevTools address Chromium writes to DevToolsActivePort in its profile: port, then path. */
export function devtoolsAddress(text: string): string | null {
  const [port, path] = text.split("\n").map((line) => line.trim());
  if (!port || !/^\d{1,5}$/.test(port) || !path?.startsWith("/devtools/")) return null;
  return `ws://127.0.0.1:${port}${path}`;
}

interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** A small DevTools protocol client over one WebSocket (flat sessions). */
class Cdp {
  readonly #socket: WebSocket;
  readonly #pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  readonly #listeners = new Set<(event: CdpEvent) => void>();
  #next = 1;
  #closed: Error | null = null;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (message) => {
      const data = JSON.parse(String(message.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      if (data.id !== undefined) {
        const pending = this.#pending.get(data.id);
        this.#pending.delete(data.id);
        if (data.error) pending?.reject(new Error(data.error.message ?? "DevTools refused."));
        else pending?.resolve(data.result ?? {});
      } else if (data.method) {
        const event: CdpEvent = {
          method: data.method,
          params: data.params ?? {},
          ...(data.sessionId ? { sessionId: data.sessionId } : {}),
        };
        for (const listener of this.#listeners) listener(event);
      }
    });
    socket.addEventListener("close", () => {
      this.#closed = new Error("Chromium closed its DevTools connection.");
      for (const pending of this.#pending.values()) pending.reject(this.#closed);
      this.#pending.clear();
    });
  }

  static connect(address: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(address);
      socket.addEventListener("open", () => resolve(new Cdp(socket)), { once: true });
      socket.addEventListener(
        "error",
        () => reject(new Error("Chromium's DevTools connection couldn't be opened.")),
        { once: true },
      );
    });
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#socket.send(
        JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
      );
    });
  }

  on(listener: (event: CdpEvent) => void): void {
    this.#listeners.add(listener);
  }

  close(): void {
    this.#socket.close();
  }
}

function chromiumBinary(): string {
  const given = process.env.NEARZERO_SHOT_CHROMIUM;
  if (given) return given;
  for (const name of ["chromium-browser", "chromium"]) {
    const found = Bun.which(name);
    if (found) return found;
  }
  throw new ShotError(1, "Chromium isn't installed in this image.");
}

async function waitForAddress(profile: string, until: number): Promise<string> {
  while (Date.now() < until) {
    const text = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    const address = devtoolsAddress(text);
    if (address) return address;
    await Bun.sleep(50);
  }
  throw new ShotError(1, "Chromium didn't start in time.");
}

/** The step's answer, or a timeout once the deadline passes (an address that never answers). */
function within<T>(step: Promise<T>, until: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new ShotError(4, `${what} within the time allowed.`)),
      Math.max(0, until - Date.now()),
    );
    step.then(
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

/** What the page has reached, from its main frame's lifecycle events. */
interface Progress {
  committed: boolean;
  loaded: boolean;
  idle: boolean;
}

/** The Chromium this process started, for the last-resort timer to stop. */
let running: { kill(signal?: number | NodeJS.Signals): void } | null = null;

/** Opens the page and answers the image's bytes (WebP). */
export async function takeShot(options: ShotOptions): Promise<Uint8Array> {
  const until = Date.now() + options.deadlineMs;
  const profile = await mkdtemp(join(tmpdir(), "nearzero-shot-"));
  const target = targetOf(options.url);
  const gate = await startGate({ ...target, pin: options.pin });
  // Its home and caches are under /tmp, the image's only writable place (the Dockerfile's ENV).
  const chromium = Bun.spawn([chromiumBinary(), ...chromiumArgs(options, profile, gate.port)], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  running = chromium;
  let cdp: Cdp | null = null;
  // The page gets until two seconds before the deadline; the image itself, the rest.
  const pageUntil = until - CAPTURE_MS;
  try {
    const client = await within(
      waitForAddress(profile, pageUntil).then(Cdp.connect),
      pageUntil,
      "Chromium didn't start",
    );
    cdp = client;
    const { targetId } = await within(
      client.send("Target.createTarget", { url: "about:blank" }),
      pageUntil,
      "Chromium didn't open a page",
    );
    const { sessionId } = (await within(
      client.send("Target.attachToTarget", { targetId, flatten: true }),
      pageUntil,
      "Chromium didn't open a page",
    )) as { sessionId: string };
    const progress: Progress = { committed: false, loaded: false, idle: false };
    let loaderId: string | null = null;
    let wake: () => void = () => {};
    client.on((event) => {
      if (event.sessionId !== sessionId || event.method !== "Page.lifecycleEvent") return;
      if (loaderId === null || event.params.loaderId !== loaderId) return;
      const name = event.params.name;
      if (name === "commit" || name === "DOMContentLoaded") progress.committed = true;
      if (name === "load") progress.loaded = progress.committed = true;
      if (name === "networkIdle") progress.idle = progress.committed = true;
      wake();
    });
    const page = (method: string, params: Record<string, unknown> = {}, by = pageUntil) =>
      within(client.send(method, params, sessionId), by, `${options.url} didn't answer`);
    await page("Emulation.setDeviceMetricsOverride", {
      width: options.width,
      height: options.height,
      deviceScaleFactor: options.scale,
      mobile: false,
    });
    await page("Page.enable");
    await page("Page.setLifecycleEventsEnabled", { enabled: true });
    // Answers once the response starts (or the address refused): an error here means nothing
    // there speaks HTTP (a worker, a port nothing listens on).
    const navigated = (await page("Page.navigate", { url: options.url })) as {
      loaderId?: string;
      errorText?: string;
    };
    if (navigated.errorText) {
      throw new ShotError(3, `${options.url} didn't answer: ${navigated.errorText}.`);
    }
    loaderId = navigated.loaderId ?? null;
    // Network idle, or a while after the load event, or the page's time is up.
    let loadedAt: number | null = null;
    for (;;) {
      if (progress.idle) {
        await Bun.sleep(SETTLE_MS);
        break;
      }
      const now = Date.now();
      if (progress.loaded && loadedAt === null) loadedAt = now;
      const limit = Math.min(
        pageUntil,
        loadedAt === null ? Number.POSITIVE_INFINITY : loadedAt + options.idleWaitMs,
      );
      if (now >= limit) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(250, limit - now));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    if (!progress.committed) {
      throw new ShotError(4, `${options.url} showed nothing within the time allowed.`);
    }
    const shot = (await page(
      "Page.captureScreenshot",
      { format: "webp", quality: options.quality },
      until,
    )) as { data?: string };
    if (!shot.data) throw new ShotError(1, "Chromium returned no image.");
    await within(client.send("Browser.close"), until, "Chromium didn't close").catch(() => {});
    return new Uint8Array(Buffer.from(shot.data, "base64"));
  } finally {
    cdp?.close();
    chromium.kill("SIGKILL");
    await chromium.exited.catch(() => {});
    gate.close();
    running = null;
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

if (import.meta.main) {
  let code = 0;
  try {
    const options = parseShotArgs(process.argv.slice(2), process.env.NEARZERO_SHOT_PIN);
    // A last resort beside the runner's own limit: never hang.
    setTimeout(() => {
      console.error("The screenshot took too long.");
      running?.kill("SIGKILL");
      process.exit(4);
    }, options.deadlineMs + 3_000).unref();
    const image = await takeShot(options);
    await Bun.write(Bun.stdout, image);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    code = error instanceof ShotError ? error.exitCode : 1;
  }
  process.exit(code);
}
