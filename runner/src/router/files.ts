import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type HoldReason,
  ROUTER_FIREWALL_FILE,
  type RouteSpec,
  routerFileNameProblem,
} from "@nearzero/shared";

/**
 * The router's configuration as files (spec 25 D5: Traefik v3 with its file provider, written by
 * the runner). Each route is one file, `route-<key>.yml`, in the router's folder; Traefik watches
 * the folder and picks up a change within a second or two. Files are written atomically (a
 * temporary file in the same folder, flushed, then renamed over the old one), so the router never
 * reads half a file.
 *
 * Only files named route-*.yml, the shared middlewares file, the Server header, the IP block and
 * the Firewall's file (router/firewall.ts) are the runner's.
 * Anything else in the folder (the installer's console route, a person's own file) is left alone.
 */

export const ROUTE_FILE_PREFIX = "route-";
export const MIDDLEWARES_FILE = "nearzero-middlewares.yml";
export const REDIRECT_MIDDLEWARE = "nearzero-redirect-https";
/**
 * The file with the middleware that names Nearzero in the Server header of every answer on an
 * app's domain (spec 10.11). A file of its own: a runner from before it leaves it where it is, so
 * going back to one never leaves a route naming a middleware the router doesn't have.
 */
export const SERVER_HEADER_FILE = "nearzero-server-header.yml";
export const SERVER_HEADER_MIDDLEWARE = "nearzero-server-header";
/** What the header says. */
export const SERVER_HEADER = "nearzero";
/** The file that refuses requests made to the server's IP address (spec 35.1). */
export const IP_BLOCK_FILE = "nearzero-ip-block.yml";
/** The middleware that refuses every request it sees: an allow list no client is ever on. */
export const REFUSE_MIDDLEWARE = "nearzero-refuse";
const HEADER = "# Written by the Nearzero runner. Changes here are replaced on the next sync.\n";

/**
 * A Host that is an IP address rather than a name (spec 35.1), as the router compares it: with
 * the port already taken off. IPv4 is four numbers; IPv6 always has a colon, which a hostname
 * never has, with or without its brackets and a zone. Raw text inside the rule's backticks.
 */
export const IP_HOST_PATTERN =
  "^(?:[0-9]{1,3}(?:\\.[0-9]{1,3}){3}|\\[?[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*(?:%[0-9A-Za-z._~-]+)?\\]?)$";

/**
 * How each hostname of a route gets HTTPS, after the hold check (spec 10.7). "custom": an
 * uploaded certificate covers it, so the router serves that one and redirects HTTP to HTTPS;
 * "backoff": held after failed validations or a rate limit.
 */
export type EffectiveCertificate =
  | { mode: "letsencrypt" }
  | { mode: "custom" }
  | { mode: "hold"; reason: HoldReason | "requested" | "backoff" }
  | { mode: "none" };

export function routeFileName(key: string): string {
  return `${ROUTE_FILE_PREFIX}${key}.yml`;
}

/** A YAML string. JSON's quoting is valid YAML, and it escapes everything that needs it. */
function q(value: string): string {
  return JSON.stringify(value);
}

/** The Traefik rule for some hostnames and a path. Inputs are checked by the route schema. */
export function routeRule(hostnames: readonly string[], path: string): string {
  const hosts = hostnames.map((host) => `Host(\`${host}\`)`).join(" || ");
  const withParens = hostnames.length > 1 ? `(${hosts})` : hosts;
  return path === "/" ? withParens : `${withParens} && PathPrefix(\`${path}\`)`;
}

/**
 * The file for one route. Hostnames that get Let's Encrypt certificates and hostnames held on
 * the placeholder certificate get separate routers:
 * - issued: HTTPS with the "letsencrypt" resolver; plain HTTP redirects to HTTPS. Let's Encrypt's
 *   HTTP challenge is answered by the router before any of these rules.
 * - held: HTTPS with the router's own placeholder certificate, and plain HTTP served as is, so
 *   the app is reachable while DNS isn't ready; nothing asks Let's Encrypt.
 * - none: plain HTTP only.
 *
 * Every one of a service's routers names Nearzero in the Server header (spec 10.11), first in its
 * chain so redirects carry it too. Nearzero's own routes (those kept out of the request log)
 * don't.
 */
export function routeFileContents(
  route: RouteSpec,
  certificates: ReadonlyMap<string, EffectiveCertificate>,
): string {
  const service = `nz-${route.key}`;
  const issued = route.hostnames.filter((h) => certificates.get(h)?.mode === "letsencrypt");
  const custom = route.hostnames.filter((h) => certificates.get(h)?.mode === "custom");
  const held = route.hostnames.filter((h) => certificates.get(h)?.mode === "hold");
  const plain = route.hostnames.filter((h) => (certificates.get(h)?.mode ?? "none") === "none");

  const lines: string[] = [HEADER.trimEnd(), "http:", "  routers:"];
  // Routes that keep out of the request log (the console's own, spec 13.1).
  const quiet =
    route.accessLog === false ? ["      observability:", "        accessLogs: false"] : [];
  const always = route.accessLog === false ? [] : [SERVER_HEADER_MIDDLEWARE];
  const router = (
    name: string,
    hosts: string[],
    entryPoint: string,
    middlewares: string[],
    extra: string[],
  ) => {
    const chain = [...always, ...middlewares];
    lines.push(
      `    ${q(name)}:`,
      `      rule: ${q(routeRule(hosts, route.path))}`,
      `      entryPoints: [${q(entryPoint)}]`,
      `      service: ${q(service)}`,
      ...(chain.length > 0 ? [`      middlewares: [${chain.map(q).join(", ")}]`] : []),
      ...extra,
      ...quiet,
    );
  };
  if (issued.length > 0) {
    router(
      `${service}-https`,
      issued,
      "websecure",
      [],
      ["      tls:", `        certResolver: ${q("letsencrypt")}`],
    );
    router(`${service}-http`, issued, "web", [REDIRECT_MIDDLEWARE], []);
  }
  if (custom.length > 0) {
    router(`${service}-custom-https`, custom, "websecure", [], ["      tls: {}"]);
    router(`${service}-custom-http`, custom, "web", [REDIRECT_MIDDLEWARE], []);
  }
  if (held.length > 0) {
    router(`${service}-held-https`, held, "websecure", [], ["      tls: {}"]);
    router(`${service}-held-http`, held, "web", [], []);
  }
  if (plain.length > 0) router(`${service}-plain-http`, plain, "web", [], []);
  lines.push(
    "  services:",
    `    ${q(service)}:`,
    "      loadBalancer:",
    "        passHostHeader: true",
    "        servers:",
    `          - url: ${q(`${route.upstream.scheme}://${route.upstream.host}:${route.upstream.port}`)}`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Requests made to the server's IP address instead of one of its domains (spec 35.1): bots
 * scanning addresses send these, and no app is ever behind them. Two routers, plain HTTP and
 * HTTPS, at the lowest priority there is, so any route that names the address itself still
 * wins; they refuse with a bare 403 and stay out of the request log, so Analytics counts only
 * traffic to your domains. Requests to a domain no app has keep the router's own 404, logged.
 *
 * HTTPS needs no certificate of its own: such a request already gets the router's placeholder.
 * Let's Encrypt's checks and the console's routes name hostnames, so nothing here touches them.
 */
export function ipBlockFileContents(): string {
  const rule = q(`HostRegexp(\`${IP_HOST_PATTERN}\`)`);
  const router = (name: string, entryPoint: string, tls: string[]) => [
    `    ${q(name)}:`,
    `      rule: ${rule}`,
    `      entryPoints: [${q(entryPoint)}]`,
    "      priority: 1",
    `      middlewares: [${q(REFUSE_MIDDLEWARE)}]`,
    `      service: ${q("noop@internal")}`,
    ...tls,
    "      observability:",
    "        accessLogs: false",
  ];
  return `${[
    HEADER.trimEnd(),
    "# Requests to the server's IP address, not a domain, get 403 and aren't logged.",
    "http:",
    "  routers:",
    ...router("nearzero-ip-block-http", "web", []),
    ...router("nearzero-ip-block-https", "websecure", ["      tls: {}"]),
    "  middlewares:",
    `    ${q(REFUSE_MIDDLEWARE)}:`,
    "      ipAllowList:",
    "        # No client ever connects from 0.0.0.0, so everyone is refused.",
    `        sourceRange: [${q("0.0.0.0/32")}]`,
  ].join("\n")}\n`;
}

export function middlewaresFileContents(): string {
  return `${HEADER}http:
  middlewares:
    ${q(REDIRECT_MIDDLEWARE)}:
      redirectScheme:
        scheme: "https"
        permanent: true
`;
}

/** The Server header of every answer on an app's domain, over whatever the app put in it. */
export function serverHeaderFileContents(): string {
  return `${HEADER}http:
  middlewares:
    ${q(SERVER_HEADER_MIDDLEWARE)}:
      headers:
        customResponseHeaders:
          Server: ${q(SERVER_HEADER)}
`;
}

/** Writes a file so readers see the old version or the new one, never a mix. */
export async function writeFileAtomically(path: string, contents: string, mode = 0o644) {
  const directory = path.slice(0, path.lastIndexOf("/")) || ".";
  const temporary = join(
    directory,
    `.${path.slice(directory.length + 1)}.${randomBytes(4).toString("hex")}.tmp`,
  );
  const handle = await open(temporary, "w", mode);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  // Make the rename itself durable.
  const dir = await open(directory, "r").catch(() => null);
  if (dir) {
    await dir.sync().catch(() => {});
    await dir.close();
  }
}

export class RouteFiles {
  readonly directory: string;
  /**
   * The Firewall's file as the runner last wrote it (spec 37.3), put back by each check like the
   * others; null until the runner has written it since it started, when the file is left as is.
   */
  firewall: string | null = null;

  constructor(directory: string) {
    this.directory = directory;
  }

  async prepare(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    for (const [name, wanted] of [
      [MIDDLEWARES_FILE, middlewaresFileContents()],
      [SERVER_HEADER_FILE, serverHeaderFileContents()],
      [IP_BLOCK_FILE, ipBlockFileContents()],
      ...(this.firewall === null ? [] : [[ROUTER_FIREWALL_FILE, this.firewall] as const]),
    ] as const) {
      const path = join(this.directory, name);
      const current = await readFile(path, "utf8").catch(() => null);
      if (current !== wanted) await writeFileAtomically(path, wanted);
    }
  }

  /** Writes the Firewall's file unless it already says exactly that. Returns whether it changed. */
  async writeFirewall(contents: string): Promise<boolean> {
    this.firewall = contents;
    await mkdir(this.directory, { recursive: true });
    const path = join(this.directory, ROUTER_FIREWALL_FILE);
    const current = await readFile(path, "utf8").catch(() => null);
    if (current === contents) return false;
    await writeFileAtomically(path, contents);
    return true;
  }

  /** Writes a route's file unless it already says exactly that. Returns whether it changed. */
  async write(route: RouteSpec, certificates: ReadonlyMap<string, EffectiveCertificate>) {
    const path = join(this.directory, routeFileName(route.key));
    const wanted = routeFileContents(route, certificates);
    const current = await readFile(path, "utf8").catch(() => null);
    if (current === wanted) return false;
    await writeFileAtomically(path, wanted);
    return true;
  }

  async remove(key: string): Promise<boolean> {
    const path = join(this.directory, routeFileName(key));
    const existed = await readFile(path, "utf8")
      .then(() => true)
      .catch(() => false);
    await rm(path, { force: true });
    return existed;
  }

  /** Keys of the route files in the folder. */
  async keys(): Promise<string[]> {
    const names = await readdir(this.directory).catch(() => [] as string[]);
    return names
      .filter((name) => name.startsWith(ROUTE_FILE_PREFIX) && name.endsWith(".yml"))
      .map((name) => name.slice(ROUTE_FILE_PREFIX.length, -".yml".length));
  }

  /**
   * Saves a file a person edited (Settings → Router files, spec 18.3). Only a plain YAML name
   * directly in this folder, never one of the runner's own files; the control plane checked the
   * contents against the router's schema before sending them.
   */
  async writeOwn(name: string, contents: string): Promise<{ name: string; contents: string }> {
    const problem = routerFileNameProblem(name);
    if (problem) throw new Error(problem);
    await mkdir(this.directory, { recursive: true });
    await writeFileAtomically(join(this.directory, name), contents);
    return { name, contents };
  }

  /** Every configuration file in the folder, for the read-only Router files view (spec 9.1). */
  async list(): Promise<{ name: string; contents: string }[]> {
    const names = (await readdir(this.directory).catch(() => [] as string[]))
      .filter((name) => /\.(ya?ml|toml)$/.test(name) && !name.startsWith("."))
      .sort();
    const files: { name: string; contents: string }[] = [];
    for (const name of names) {
      const contents = await readFile(join(this.directory, name), "utf8").catch(() => "");
      files.push({ name, contents: contents.slice(0, 256 * 1024) });
    }
    return files;
  }
}
