import type { DatabaseKind } from "./project-rules.ts";

/**
 * Deployments, app sources, builders, ports, mounts and database connections without the request
 * schemas: the words, limits and pure helpers the console, the control plane and the runner
 * share (spec 06, 08 8.1–8.2, 11). Imports nothing heavy, so browser code can use it through
 * "@nearzero/shared/browser"; deploys.ts builds the zod schemas on it.
 */

// ---- Deployments (spec 11.1)

/**
 * Where a deployment is in its life. queued: waiting; building: running; active: the version
 * serving now; previous: an older successful deploy of the same service; not_running: the active
 * version, stopped; removed: the service was deleted.
 */
export const DEPLOYMENT_STATUSES = [
  "queued",
  "building",
  "active",
  "previous",
  "not_running",
  "failed",
  "cancelled",
  "removed",
] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export const DEPLOYMENT_STATUS_LABELS: Record<DeploymentStatus, string> = {
  queued: "Queued",
  building: "Building",
  active: "Active",
  previous: "Previous version",
  not_running: "Not running",
  failed: "Failed",
  cancelled: "Cancelled",
  removed: "Removed",
};

/** Deployments still in the queue or running: they can be cancelled. */
export function isDeploymentOpen(status: DeploymentStatus): boolean {
  return status === "queued" || status === "building";
}

export const DEPLOY_TRIGGERS = [
  "push",
  "tag",
  "webhook",
  "manual",
  "agent",
  "redeploy",
  "reload",
  "rollback",
  "preview",
] as const;
export type DeployTrigger = (typeof DEPLOY_TRIGGERS)[number];

/** What started a deployment, as each deployment row says it (spec 6.3). */
export const DEPLOY_TRIGGER_LABELS: Record<DeployTrigger, string> = {
  manual: "Manual",
  push: "Push",
  tag: "Tag",
  webhook: "Webhook",
  agent: "Agent",
  redeploy: "Redeploy",
  reload: "Reload",
  rollback: "Rollback",
  preview: "Preview",
};

/** The same mid-sentence, for a deploy log's line: "Deploying web …, started by a push." */
export const DEPLOY_STARTED_BY: Record<DeployTrigger, string> = {
  manual: "hand",
  push: "a push",
  tag: "a new tag",
  webhook: "a webhook",
  agent: "the Agent",
  redeploy: "a redeploy",
  reload: "a reload",
  rollback: "a rollback",
  preview: "a pull request",
};

/** Each service keeps its newest deployments with their logs; a deleted service's for 30 days. */
export const DEPLOYMENTS_KEPT_PER_SERVICE = 50;
export const REMOVED_DEPLOYMENTS_KEPT_DAYS = 30;

/** The first line of every deployment log (spec 6.5, 23.1). */
export function deployLogFirstLine(version: string): string {
  return `Initializing deployment (Nearzero ${version})`;
}

/** The short form of a commit hash shown in lists. */
export function shortCommit(hash: string | null | undefined): string | null {
  return hash ? hash.slice(0, 7) : null;
}

/**
 * "Failure detected on line N: …" (spec 11.2): the first line of a log that reads like an error,
 * 1-based, or null when none does.
 */
export function firstFailureLine(text: string): { line: number; text: string } | null {
  const lines = text.split("\n");
  const pattern =
    /(^|\b)(error|failed|failure|fatal|exception|panic|traceback|cannot|can't|not found|denied|refused)\b/i;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (line.startsWith("Initializing deployment")) continue;
    if (pattern.test(line)) return { line: index + 1, text: line.trim() };
  }
  return null;
}

// ---- Application sources (spec 6.1, 6.3)

export const APP_SOURCE_TYPES = ["git", "image", "upload"] as const;
export type AppSourceType = (typeof APP_SOURCE_TYPES)[number];

export const GIT_URL_INVALID = "Enter a valid public Git URL (HTTPS or git@host:owner/repo).";
export const GIT_URL_CREDENTIALS =
  "Credentials inside the URL are refused. Use an SSH URL with a deploy key, or connect a Git provider.";

export type GitTransport = "https" | "ssh";

export interface ParsedGitUrl {
  transport: GitTransport;
  host: string;
  /** owner/repo (without .git), for display. */
  path: string;
  /** The URL as git is given it. */
  url: string;
}

const HOST =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const REPO_PATH = /^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)+$/;

/**
 * Reads a repository URL: https://host/owner/repo(.git), git@host:owner/repo(.git) or
 * ssh://git@host[:port]/owner/repo(.git). Credentials in the URL are refused (spec 6.3).
 */
export function parseGitUrl(input: string): ParsedGitUrl | { problem: string } {
  const value = input.trim();
  if (value === "" || value.length > 1000 || /\s/.test(value)) return { problem: GIT_URL_INVALID };
  const scp = /^([A-Za-z0-9][A-Za-z0-9._-]*)@([^:/]+):(?!\/)(.+)$/.exec(value);
  if (scp) {
    const [, , host = "", rest = ""] = scp;
    const path = rest.replace(/\.git$/, "").replace(/\/+$/, "");
    if (!HOST.test(host) || !REPO_PATH.test(path) || path.split("/").includes("..")) {
      return { problem: GIT_URL_INVALID };
    }
    return { transport: "ssh", host: host.toLowerCase(), path, url: value };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { problem: GIT_URL_INVALID };
  }
  if (url.protocol !== "https:" && url.protocol !== "ssh:") return { problem: GIT_URL_INVALID };
  if (url.password !== "" || (url.protocol === "https:" && url.username !== "")) {
    return { problem: GIT_URL_CREDENTIALS };
  }
  if (url.search !== "" || url.hash !== "") return { problem: GIT_URL_INVALID };
  const path = decodeURIComponent(url.pathname)
    .replace(/^\/+/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  if (!HOST.test(url.hostname) || !REPO_PATH.test(path) || path.split("/").includes("..")) {
    return { problem: GIT_URL_INVALID };
  }
  return {
    transport: url.protocol === "https:" ? "https" : "ssh",
    host: url.hostname.toLowerCase(),
    path,
    url: url.toString().replace(/\/+$/, ""),
  };
}

/** A branch or tag name git accepts, kept to the safe subset (no option-looking names). */
export function branchProblem(branch: string): string | null {
  if (branch === "") return "Enter a branch.";
  if (
    branch.length > 255 ||
    !/^[A-Za-z0-9._/-]+$/.test(branch) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//")
  ) {
    return "Enter a valid branch name, like main or release/2.0.";
  }
  return null;
}

/**
 * A build path inside the source: "" is its root. Leading and trailing slashes are dropped;
 * "..", "." and empty segments are refused, so a build never leaves its folder.
 */
export function normalizeBuildPath(input: string): string | { problem: string } {
  const trimmed = input.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  const parts = trimmed.split("/");
  if (
    trimmed.length > 500 ||
    parts.some((part) => part === "" || part === "." || part === ".." || !/^[^\0\\]+$/.test(part))
  ) {
    return { problem: "Enter a folder inside the repository, like apps/web, or leave it empty." };
  }
  return trimmed;
}

/** Uploads (spec 6.3): one .zip of at most 200 MB. */
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
export const UPLOAD_TOO_LARGE =
  "The archive is larger than 200 MB. Leave out build output and dependencies, then upload it again.";

// ---- Builders (spec 6.4)

export const BUILDER_TYPES = [
  "automatic",
  "dockerfile",
  "railpack",
  "nixpacks",
  "heroku",
  "paketo",
  "static",
] as const;
export type BuilderType = (typeof BUILDER_TYPES)[number];

export const BUILDER_LABELS: Record<BuilderType, string> = {
  automatic: "Automatic",
  dockerfile: "Dockerfile",
  railpack: "Railpack",
  nixpacks: "Nixpacks",
  heroku: "Heroku buildpacks",
  paketo: "Paketo buildpacks",
  static: "Static",
};

/** Railpack versions a builder may pick, newest (the default) first. */
export const RAILPACK_VERSIONS = ["0.43.0", "0.42.0"] as const;
export type RailpackVersion = (typeof RAILPACK_VERSIONS)[number];

/** Heroku's builder stacks, newest (the default) first. */
export const HEROKU_STACKS = ["24", "22"] as const;
export type HerokuStack = (typeof HEROKU_STACKS)[number];

/** Seconds a new container must keep running before it replaces the old one (spec 23.1). */
export const DEFAULT_STABILITY_SECONDS = 10;
export const MAX_STABILITY_SECONDS = 600;
/** Databases get up to this long to start and answer (spec 23.1). */
export const DATABASE_START_SECONDS = 120;

// ---- Versions kept for rollback (spec 33.2, 33.2a)

/** How many earlier versions' images a service keeps on its server, besides the current one. */
export const DEFAULT_KEEP_VERSIONS = 5;
export const MIN_KEEP_VERSIONS = 1;
export const MAX_KEEP_VERSIONS = 20;
export const KEEP_VERSIONS_LABEL = "Versions kept for rollback";
export const KEEP_VERSIONS_REFUSED = "Keep from 1 to 20 versions.";
export const NO_KEPT_VERSIONS_DATABASE = "Databases keep no versions for rollback.";

/** One version `GET /services/:id/kept-versions` lists (33.2a). */
export interface KeptVersion {
  deploymentId: string;
  commit: string | null;
  title: string | null;
  /** The image tag the deployment ran; a Compose deployment's built tags, ", "-joined. */
  image: string | null;
  /** Whether every image it names is still on the server. */
  present: boolean;
  /** What of it is still on the server, in bytes; null when nothing is. */
  bytes: number | null;
}

/**
 * The images a service keeps for rollback (33.2a), newest first: the current version and the
 * last `keep` before it. `unavailable` says why the server couldn't be asked; then `versions` is
 * empty and `totalBytes` null.
 */
export interface KeptVersionsView {
  keep: number;
  versions: KeptVersion[];
  totalBytes: number | null;
  unavailable?: string;
}

// ---- Ports and mounts (spec 6.8)

export const PORT_PROTOCOLS = ["tcp", "udp"] as const;
export type PortProtocol = (typeof PORT_PROTOCOLS)[number];
export const PORT_MODES = ["routed", "host"] as const;
export type PortMode = (typeof PORT_MODES)[number];

/** Ports the router and Nearzero itself use on every server, and the host's own. */
export const SERVER_RESERVED_PORTS = [22, 80, 443] as const;
export const HOST_RESERVED_PORTS = [53, 3000, 4321] as const;

export function reservedPortMessage(port: number): string {
  return `Port ${port} is used by Nearzero on this server. Pick another.`;
}

export const PORTS_NOTE =
  "Published ports are not needed for web traffic, which reaches the app through its hostnames.";

export const MOUNT_TYPES = ["volume", "bind", "file"] as const;
export type MountType = (typeof MOUNT_TYPES)[number];

/** An absolute path inside a container (or on the server for bind mounts), without "..". */
export function absolutePathProblem(path: string, what: string): string | null {
  if (!path.startsWith("/") || path.length > 1000 || /[\0\n\r]/.test(path)) {
    return `Enter the ${what} as an absolute path, like /data.`;
  }
  if (path.split("/").includes("..")) return `The ${what} can't contain "..".`;
  return null;
}

/** Volume names people choose; the Docker volume is named after the service's app name. */
export function volumeNameProblem(name: string): string | null {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) {
    return "Use lowercase letters, numbers, - and _ for the volume name (at most 63).";
  }
  return null;
}

export function dockerVolumeName(appName: string, volume: string): string {
  return `${appName}-${volume}`;
}

/** An app's mount as a request saves it (PUT /services/:id/mounts). */
export type MountRow =
  | {
      type: "volume";
      id?: string;
      name: string;
      containerPath: string;
      /** Another app whose volume this mounts (31b G2-08). */
      of?: string;
    }
  | { type: "bind"; id?: string; hostPath: string; containerPath: string; readOnly: boolean }
  | { type: "file"; id?: string; containerPath: string; content?: string };

/**
 * An app's mounts, from the settings the API shows, as the request that saves them unchanged:
 * the console's Mounts editor starts from these, and so does the Agent when it adds a mount
 * (spec 32.23a). A volume of another app keeps that app (`of`), so it stays shared; a file mount
 * has no content, so its saved content is kept.
 */
export function mountRows(settings: Record<string, unknown>): MountRow[] {
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  const raw = Array.isArray(settings.mounts) ? (settings.mounts as Record<string, unknown>[]) : [];
  return raw.flatMap((item): MountRow[] => {
    const id = text(item.id) ?? undefined;
    const containerPath = text(item.containerPath) ?? "";
    if (item.type === "volume") {
      const of = text(item.sharedFrom);
      return [
        { type: "volume", id, name: text(item.name) ?? "", containerPath, ...(of ? { of } : {}) },
      ];
    }
    if (item.type === "bind") {
      return [
        {
          type: "bind",
          id,
          hostPath: text(item.hostPath) ?? "",
          containerPath,
          readOnly: item.readOnly === true,
        },
      ];
    }
    if (item.type === "file") return [{ type: "file", id, containerPath }];
    return [];
  });
}

// ---- Database connections (spec 8.2)

/** The replica set name a MongoDB with "Use replica set" runs. */
export const MONGO_REPLICA_SET = "rs0";

export interface ConnectionUrlInput {
  kind: DatabaseKind;
  /** null for Redis, whose user is always "default". */
  user: string | null;
  password: string;
  host: string;
  port: number;
  /** Postgres, MySQL and MariaDB. */
  database?: string | null;
  /** MongoDB with a replica set. */
  replicaSet?: boolean;
  /** "internal": from apps on the same server; "public": from anywhere. */
  from: "internal" | "public";
}

/** Percent-encodes a user name or password for the user-info part of a URL (RFC 3986). */
export function encodeUserInfo(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function hostPart(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * A database's connection URL (spec 8.2), credentials percent-encoded:
 * postgresql://user:pass@host:port/db, mysql://…, mongodb://user:pass@host:port/?authSource=admin
 * (with replicaSet=rs0 inside, directConnection=true from outside), redis://default:pass@host:port
 * and http://user:pass@host:port for libSQL.
 */
export function databaseConnectionUrl(input: ConnectionUrlInput): string {
  const user = encodeUserInfo(input.kind === "redis" ? "default" : (input.user ?? ""));
  const password = encodeUserInfo(input.password);
  const where = `${hostPart(input.host)}:${input.port}`;
  const database = input.database ? `/${encodeURIComponent(input.database)}` : "";
  switch (input.kind) {
    case "postgres":
      return `postgresql://${user}:${password}@${where}${database}`;
    case "mysql":
    case "mariadb":
      return `mysql://${user}:${password}@${where}${database}`;
    case "mongodb": {
      const options = ["authSource=admin"];
      if (input.replicaSet) {
        options.push(
          input.from === "internal" ? `replicaSet=${MONGO_REPLICA_SET}` : "directConnection=true",
        );
      }
      return `mongodb://${user}:${password}@${where}/?${options.join("&")}`;
    }
    case "redis":
      return `redis://${user}:${password}@${where}`;
    case "libsql":
      return `http://${user}:${password}@${where}`;
  }
}

/** The same URL with the password hidden, for display before "Show password". */
export function maskedConnectionUrl(input: ConnectionUrlInput): string {
  return databaseConnectionUrl({ ...input, password: "••••••••" }).replace(
    encodeUserInfo("••••••••"),
    "••••••••",
  );
}

export const CONNECTION_NOT_RUNNING = "Works once the database is deployed and running.";

export function publicPortHint(port: number): string {
  return `If it doesn't connect, allow inbound TCP ${port} in the server's firewall or cloud security group.`;
}

export const PRIVATE_DATABASE_HINT = "Not reachable from outside this server.";

export function unknownAddressHint(port: number): string {
  return `Port ${port} on this database's server. The server's public address isn't known here: use its IP with port ${port}.`;
}

// ---- Deploy webhooks (spec 6.6, 24 G4)

/** Where generic deploy webhooks are called, under the console's address. */
export const DEPLOY_WEBHOOK_PATH = "/api/v1/webhooks/deploy";

export const WEBHOOK_AUTODEPLOY_OFF =
  "Autodeploy is off, so calls to this URL are ignored. Turn Autodeploy on to deploy from your Git host.";
export const WEBHOOK_NONE_YET =
  "This service has no webhook URL yet. Create one to deploy when you push.";
/** An image app's webhook is one its registry calls (30b R2-03, C3-03). */
export const WEBHOOK_NONE_YET_IMAGE =
  "This service has no webhook URL yet. Create one for your registry to call when a new image is pushed.";
export const WEBHOOK_NEEDS_DEPLOY = "You need permission to deploy this service to see its webhook";

// ---- Rollbacks (spec 33.2, 33.2a)

/** The 409 for anything but an earlier successful version of an app or a Compose service. */
export const ROLLBACK_ONLY_PREVIOUS =
  "Only an earlier version that deployed successfully can be redeployed.";
export const ROLLBACK_NO_DATABASES =
  "Databases can't be rolled back, because their data isn't versioned. Restore a backup on the database's Backups tab instead.";
/** What a database's deployment page says instead of a rollback. */
export const ROLLBACK_DATABASE_NOTE =
  "Databases can't be rolled back. Restore a backup on the Backups tab.";
export const ROLLBACK_NO_DIGEST =
  "The image for this version was cleaned up and its exact digest wasn't recorded, so it can't be brought back. Deploy the tag you want instead.";
export const ROLLBACK_UPLOAD_GONE =
  "The image for this version was cleaned up and its upload was replaced, so it can't be rebuilt. Upload that version again.";
/** A Git version whose image is gone and whose commit was never recorded. */
export const ROLLBACK_NO_COMMIT =
  "The image for this version was cleaned up and its commit wasn't recorded, so it can't be rebuilt. Deploy the commit you want instead.";
/** The earlier deployment was deleted (deployment retention) before the rollback ran. */
export const ROLLBACK_TARGET_GONE =
  "The version to go back to is no longer recorded, so it can't be brought back. Deploy the version you want instead.";

/**
 * After a rollback, pushes, tags and deploy webhooks record nothing and answer with this, as they
 * do for autodeploy off.
 */
export const PUSH_DEPLOYS_PAUSED =
  "Push deploys are paused because you rolled back. Resume them on the service.";
/** The service's and the rollback deployment's line, beside Resume push deploys. */
export const PUSH_DEPLOYS_PAUSED_NOTE = "Push deploys are paused because you rolled back.";

/**
 * A pulled image's digest as titles show it: the repository and the first 7 hex characters,
 * "nginx@sha256:1a2b3c4". Null for anything that isn't `repository@sha256:<hex>`.
 */
export function shortDigest(digest: string | null | undefined): string | null {
  const match = /^(.+)@sha256:([0-9a-f]{7})[0-9a-f]*$/i.exec(digest ?? "");
  return match ? `${match[1]}@sha256:${(match[2] as string).toLowerCase()}` : null;
}

/**
 * The version a rollback goes back to, in words: its short commit, else its image's short
 * digest, else "the version of 2026-12-09 14:05 UTC" (when it finished, or was created).
 */
export function rollbackVersionName(target: {
  commit: string | null | undefined;
  imageDigest: string | null | undefined;
  at: Date;
}): string {
  return (
    shortCommit(target.commit) ??
    shortDigest(target.imageDigest) ??
    `the version of ${target.at.toISOString().replace("T", " ").slice(0, 16)} UTC`
  );
}

/** A rollback deployment's description (title): "Rolled back to 4f2a91c". */
export function rollbackTitle(target: Parameters<typeof rollbackVersionName>[0]): string {
  return `Rolled back to ${rollbackVersionName(target)}`;
}

/** The deploy log's line when the target's image is still on the server. */
export function rollbackReuseLine(version: string): string {
  return `Using the image built for ${version}; nothing is rebuilt.`;
}

/** The deploy log's line when a Git app's target image was pruned and is built again. */
export function rollbackRebuildLine(version: string): string {
  return `The image for ${version} was cleaned up, so it is built again.`;
}

/** An image app's target image is gone: the exact image is pulled again by its digest. */
export function rollbackPullLine(version: string): string {
  return `The image for ${version} was cleaned up, so it is pulled again by its digest.`;
}

/** A Git version whose image is gone, on an app that no longer deploys from Git. */
export function rollbackNotGitMessage(version: string): string {
  return `The image for ${version} was cleaned up, and this app no longer deploys from a Git repository, so it can't be rebuilt. Deploy the version you want instead.`;
}

/** The console's confirmation: 'Go back to 4f2a91c "Fix checkout totals"? …' */
export function rollbackConfirmText(version: string, title: string): string {
  return `Go back to ${version} "${title}"? Your current variables and settings are kept.`;
}

// ---- Compose rollbacks (spec 33.2, 33.2a)

/** A Compose version deployed before 0993: its files weren't kept. */
export const ROLLBACK_NO_COMPOSE_FILES =
  "This version was deployed before Nearzero kept Compose files, so it can't be brought back.";
/** A repository stack's version whose commit wasn't recorded: its files can't be fetched again. */
export const ROLLBACK_COMPOSE_NO_COMMIT =
  "This version's commit wasn't recorded, so its files can't be fetched again. Deploy the commit you want instead.";

/** A repository stack's version, on a Compose service that no longer deploys from a repository. */
export function rollbackComposeNotGitMessage(version: string): string {
  return `${version} came from a Git repository, and this Compose service no longer deploys from one, so it can't be brought back. Deploy the version you want instead.`;
}

/** "web", "web and api", "web, api and db". */
function listWords(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The deploy log's first line of a Compose rollback: which file it runs. */
export function composeRollbackFileLine(version: string): string {
  return `Using the Compose file that ran for ${version}.`;
}

/** Every built image of the version is still on the server: nothing is built. */
export function composeRollbackReuseLine(version: string): string {
  return `Using the images built for ${version}; nothing is rebuilt.`;
}

/**
 * Built services that name their own image (`image:` beside `build:`): each build replaces that
 * image, so no version of it is kept, and the stack is built again.
 */
export function composeOwnImageLine(services: readonly string[], version: string): string {
  const one = services.length === 1;
  return `${listWords(services)} ${one ? "names its own image" : "name their own images"}, which each build replaces, so ${version} is built again.`;
}

/** Pulled services that run the exact images the version pulled. */
export function composePinnedLine(services: readonly string[], version: string): string {
  const one = services.length === 1;
  return `${listWords(services)} ${one ? "runs the exact image" : "run the exact images"} ${version} pulled, by digest.`;
}

/** A pulled service with no digest recorded: it runs its tag as written. */
export function composeUnpinnedLine(service: string, image: string): string {
  return `${service} isn't pinned: no digest was recorded for it, so it runs ${image} as that tag is today.`;
}

// ---- A container's last output in a deploy log (31b G2-01)

/** How much of a crashed container's last output a deploy log keeps. */
export const CRASH_OUTPUT_MAX_LINES = 60;
export const CRASH_OUTPUT_MAX_CHARS = 6_000;
export const OUTPUT_REDACTED = "[redacted]";
export const CREDENTIALS_REDACTED = "[credentials-redacted]";

/** Escape sequences: CSI (colours, cursor moves), OSC (titles, links) and the short ones. */
const ESCAPES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape codes are control characters.
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u009b[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters to remove.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
/** scheme://user:password@ and scheme://token@ in connection strings. */
const URL_LOGIN = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"`<>]+@/gi;

/**
 * Log text without terminal codes (spec 32.32): escape codes and control characters other than
 * newline and tab go, and a line a progress bar redrew keeps its last state. For text the Agent
 * quotes or reads, so neither the person nor the model sees `[32m200[0m`.
 */
export function stripTerminalCodes(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const pieces = line.split("\r");
      const drawn =
        pieces.length === 1
          ? line
          : ([...pieces].reverse().find((piece) => piece.replace(ESCAPES, "").trim() !== "") ?? "");
      // CONTROL also takes a lone escape character left by a cut-off code.
      return drawn.replace(ESCAPES, "").replace(CONTROL, "");
    })
    .join("\n");
}

/**
 * A container's last output, made fit for a deploy log that people without access to the
 * variables can read (spec 23.4, 11.4; 31b G2-01): every value of the service's variables of 4
 * characters or more becomes "[redacted]", logins inside connection strings become
 * "[credentials-redacted]", terminal escape codes and control characters are removed, and only
 * the last 60 lines and 6,000 characters are kept.
 */
export function cleanContainerOutput(text: string, values: Iterable<string>): string {
  let out = text
    .replace(ESCAPES, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(CONTROL, "");
  const secrets = [...new Set([...values].filter((value) => value.length >= 4))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of secrets) out = out.split(secret).join(OUTPUT_REDACTED);
  out = out.replace(URL_LOGIN, `$1${CREDENTIALS_REDACTED}@`);
  const lines = out.replace(/\s+$/, "").split("\n");
  let kept = lines.slice(-CRASH_OUTPUT_MAX_LINES).join("\n");
  if (kept.length > CRASH_OUTPUT_MAX_CHARS) {
    kept = kept.slice(kept.length - CRASH_OUTPUT_MAX_CHARS);
    // Start at a whole line when there is one.
    const firstBreak = kept.indexOf("\n");
    if (firstBreak !== -1) kept = kept.slice(firstBreak + 1);
  }
  return kept;
}

/**
 * Watch paths typed in one box, split at commas and line breaks outside braces, so a pattern
 * like `{apps/web,packages/ui}/**` stays whole (31b G2-03).
 */
export function splitWatchPaths(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "{") depth++;
    else if (char === "}" && depth > 0) depth--;
    if (depth === 0 && (char === "," || char === "\n" || char === "\r")) {
      out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  out.push(current);
  return out.map((item) => item.trim()).filter(Boolean);
}

// ---- Terminals (spec 6.7)

/** A plain GET of a service's terminal, which the console asks to learn why one didn't open. */
export const TERMINAL_NEEDS_WEBSOCKET = "Open the terminal with a WebSocket.";

/**
 * The close code the console's bridge gives a browser's terminal socket when the control plane
 * never opened its side (C3-06), so the page asks why instead of saying the terminal closed.
 */
export const TERMINAL_UPSTREAM_REFUSED = 4001;
