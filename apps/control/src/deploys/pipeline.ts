import { createHash } from "node:crypto";
import {
  BUILDER_LABELS,
  cleanContainerOutput,
  DATABASE_START_SECONDS,
  type DatabaseKind,
  FILE_MOUNT_MAX_CHARS,
  FILE_MOUNT_TOO_LARGE,
  formatBytes,
  GIT_PROVIDER_LABELS,
  HOST_RESERVED_PORTS,
  type ImagePullResult,
  isDatabaseKind,
  NEARZERO_LABELS,
  type PortMapping,
  PRIVATE_NETWORK,
  ROLLBACK_NO_COMMIT,
  ROLLBACK_NO_DIGEST,
  ROLLBACK_TARGET_GONE,
  ROLLBACK_UPLOAD_GONE,
  type RouteSpec,
  reservedPortMessage,
  rollbackNotGitMessage,
  rollbackPullLine,
  rollbackRebuildLine,
  rollbackReuseLine,
  rollbackVersionName,
  SERVER_RESERVED_PORTS,
  SERVICE_KIND_LABELS,
  type ServiceKind,
} from "@nearzero/shared";
import { sql } from "kysely";
import { composePublishedPorts } from "../compose-runtime/plan.ts";
import type { Db } from "../db/database.ts";
import { removeRoute, upsertRoute } from "../routing/routes.ts";
import { HOST_TARGET, RunnerCommandError } from "../runners/hub.ts";
import { syncPublishedPorts } from "../servers/firewall.ts";
import {
  type AppSecrets,
  type AppSettings,
  type AppSource,
  mountVolume,
  readAppSettings,
  readSource,
  registryHost,
} from "../service-runtime/app-settings.ts";
import {
  type DatabaseSecrets,
  databaseContainer,
  mongoReplicaSetInit,
  readDatabaseSettings,
  readinessCheck,
} from "../service-runtime/databases.ts";
import {
  type AppDefinition,
  appMountWarnings,
  HOST_WITHDRAWN,
  hostMountDecision,
  recordMountApproval,
  workspaceMayUseHost,
} from "../service-runtime/host-mounts.ts";
import {
  Cancelled,
  type ContainerSummary,
  reasonOf,
  type ServerOps,
} from "../service-runtime/server-ops.ts";
import { copiesOf, loadService, secretsContext } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { cloneUpload, uploadOwner } from "../sources/uploads.ts";
import { variablesForDeploy } from "../variables/deploy.ts";
import { isInstanceAdmin } from "../workspaces/workspaces.ts";
import { applicationApplied, databaseApplied, readApplied, reloadApplied } from "./applied.ts";
import { fetchGitSource } from "./git-fetch.ts";
import { HEALTH_RELOAD_TITLE, healthReloadLine } from "./health-watch.ts";
import type { HostnameAnswer } from "./hostnames.ts";
import {
  checkListening,
  type PreviousVersion,
  previousFrom,
  unservedLine,
} from "./listen-check.ts";
import type { DeployLog } from "./log.ts";
import { recordApplied } from "./pending.ts";
import { type DeployOutcome, markBuilding } from "./queue.ts";
import type { DeploymentRow } from "./records.ts";
import { rollbackTargetOf } from "./rollback.ts";
import { chooseServicePort, type ServicePortSource } from "./service-port.ts";

/**
 * One deploy, start to end (spec 6.5, 8.1, 23.1): fetch the source (clone at the commit, unpack
 * the upload, or pull the image), build on the service's own server, start the new container on
 * the private network with its resolved variables, wait until it is running and stays up, then
 * route traffic to it and stop the old one. Any failure before the switch leaves the old version
 * serving; a container that exits or never becomes healthy fails the deploy with its last output.
 *
 * Databases can't share their data volume between two containers, so their old container stops
 * first (and starts again when the new one doesn't come up).
 */

/** A deploy that can't go on, with words for the log and the deployment's error. */
export class DeployFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeployFailure";
  }
}

export interface PipelineContext {
  services: ControlServices;
  deployment: DeploymentRow;
  log: DeployLog;
  ops: ServerOps;
}

/**
 * How long a deploy keeps the old version running after the router was given the new route
 * (spec 6.5, 23.1). Traefik's file provider reloads at most once every 2 seconds, so a route
 * written just after another change can take that long to serve.
 */
export const cutover = { routeSwitchMs: 3_000 };

export const NO_SOURCE =
  "This application has no source yet. Choose a Git repository, an image or an upload on its Overview tab, then deploy.";

type FullService = NonNullable<Awaited<ReturnType<typeof loadService>>> & {
  secrets_sealed: string | null;
};

async function loadFullService(db: Db, deployment: DeploymentRow): Promise<FullService> {
  if (!deployment.service_id) throw new DeployFailure("This service was deleted.");
  const row = await loadService(db, deployment.workspace_id, deployment.service_id);
  if (!row) throw new DeployFailure("This service was deleted.");
  const sealed = await db
    .selectFrom("service")
    .select("secrets_sealed")
    .where("id", "=", row.id)
    .executeTakeFirstOrThrow();
  return { ...row, secrets_sealed: sealed.secrets_sealed };
}

function openSecrets<T>(services: ControlServices, service: FullService): T | null {
  if (!service.secrets_sealed) return null;
  const opened = services.secrets.open(service.secrets_sealed, secretsContext(service.id));
  if (!opened.ok) {
    throw new DeployFailure(
      "This service's saved secrets were sealed with another install secret and can't be read any more. Enter them again, then deploy.",
    );
  }
  return JSON.parse(opened.value) as T;
}

async function setFields(
  db: Db,
  deploymentId: string,
  fields: Partial<{
    title: string;
    commit_hash: string;
    builder: string;
    framework: string | null;
    image: string;
    source: string;
    image_digest: string | null;
  }>,
): Promise<void> {
  await db
    .updateTable("deployment")
    .set({ ...fields, updated_at: sql<Date>`now()` })
    .where("id", "=", deploymentId)
    .execute();
}

/** Where the deployment's code came from, for the detail page (no secrets, no tokens). */
export function describeSource(source: AppSource): Record<string, unknown> {
  switch (source.type) {
    case "git": {
      const host = /^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?([^:/]+)/.exec(source.url)?.[1] ?? null;
      return {
        type: "git",
        provider: host,
        repository: source.url,
        branch: source.branch,
        path: source.buildPath || "/",
      };
    }
    case "provider":
      return {
        type: "git",
        provider: GIT_PROVIDER_LABELS[source.provider],
        repository: source.repository,
        branch: source.branch,
        path: source.buildPath || "/",
      };
    case "image":
      return {
        type: "image",
        provider: "Image",
        repository: source.image,
        branch: null,
        path: null,
      };
    case "upload":
      return {
        type: "upload",
        provider: "Upload",
        repository: source.upload?.fileName ?? null,
        branch: null,
        path: source.buildPath || "/",
        uploadId: source.upload?.id ?? null,
      };
  }
}

/** The route's file name on the server: stable for a service, hostname and path. */
export function routeKey(serviceId: string, host: string, path: string): string {
  const digest = createHash("sha256").update(`${host.toLowerCase()}${path}`).digest("hex");
  return `s-${serviceId}-${digest.slice(0, 8)}`;
}

export function routePrefix(serviceId: string): string {
  return `s-${serviceId}-`;
}

/** Another service on the same server, as a port conflict names it. */
export interface PortHolder {
  id: string;
  name: string;
  project_id: string;
  environment_id: string;
}

/**
 * Ports another service on the same server already publishes, or Nearzero needs (spec 6.8).
 * `nameOf` says what the other service is called for whoever reads the answer: its name by
 * default, which a deploy's error and log keep, and their readers' redaction takes out when they
 * weren't given it (32.23a).
 */
export async function portConflicts(
  db: Db,
  service: { id: string; server_id: string | null },
  ports: readonly PortMapping[],
  nameOf: (other: PortHolder) => string = (other) => other.name,
): Promise<string[]> {
  const problems: string[] = [];
  const reserved = new Set<number>([
    ...SERVER_RESERVED_PORTS,
    ...(service.server_id === null ? HOST_RESERVED_PORTS : []),
  ]);
  for (const port of ports) {
    if (reserved.has(port.publishedPort)) problems.push(reservedPortMessage(port.publishedPort));
  }
  let query = db
    .selectFrom("service")
    .select([
      "id",
      "name",
      "project_id",
      "environment_id",
      "kind",
      "settings",
      "public_port",
      "app_name",
    ])
    .where("id", "!=", service.id);
  query =
    service.server_id === null
      ? query.where("server_id", "is", null)
      : query.where("server_id", "=", service.server_id);
  const others = await query.execute();
  for (const other of others) {
    const taken: { port: number; protocol: string }[] = [];
    if (other.public_port !== null) taken.push({ port: other.public_port, protocol: "tcp" });
    if (other.kind === "application") {
      for (const port of readAppSettings(other.settings).ports) {
        taken.push({ port: port.publishedPort, protocol: port.protocol });
      }
    } else if (other.kind === "compose") {
      // What Compose files publish counts too (B1-29).
      for (const port of composePublishedPorts(other.settings, other.app_name)) {
        taken.push(port);
      }
    }
    for (const port of ports) {
      if (
        taken.some((item) => item.port === port.publishedPort && item.protocol === port.protocol)
      ) {
        problems.push(
          `Port ${port.publishedPort}/${port.protocol.toUpperCase()} is already published by "${nameOf(other)}" on this server. Pick another port.`,
        );
      }
    }
  }
  return problems;
}

function registryAuth(source: Extract<AppSource, { type: "image" }>, secrets: AppSecrets | null) {
  const registry = source.registry;
  if (!registry?.username || !secrets?.registryPassword) return undefined;
  const host = registry.address || registryHost(source.image, "");
  return Buffer.from(
    JSON.stringify({
      username: registry.username,
      password: secrets.registryPassword,
      serveraddress: host,
    }),
  ).toString("base64url");
}

/** A copy without a source takes its group's at its first deploy (spec 5.4). */
async function adoptGroupSource(
  ctx: PipelineContext,
  service: FullService,
): Promise<AppSource | null> {
  const copies = await copiesOf(ctx.services.db, service);
  for (const copy of copies) {
    const source = readSource(copy.settings?.source);
    if (!source) continue;
    const adopted: AppSource =
      source.type === "image" && source.registry
        ? { ...source, registry: { ...source.registry, passwordSet: false } }
        : source;
    await ctx.services.db
      .updateTable("service")
      .set({
        settings: JSON.stringify({ ...(service.settings ?? {}), source: adopted }),
        updated_at: new Date(),
      })
      .where("id", "=", service.id)
      .execute();
    ctx.log.line(
      `This copy had no source yet, so it uses the source of ${copy.name} in ${copy.environment_name}.`,
    );
    return adopted;
  }
  return null;
}

/**
 * An upload source whose archive belongs to another service (a copy, or a source a copy took
 * from its group) gets an archive of its own first (B1-30), so the original's next upload or
 * delete never takes away what this one builds from.
 */
async function ownArchive(
  ctx: PipelineContext,
  service: FullService,
  source: Extract<AppSource, { type: "upload" }>,
): Promise<Extract<AppSource, { type: "upload" }>> {
  if (!source.upload) return source;
  const owner = await uploadOwner(ctx.services.db, source.upload.id);
  if (owner === null || owner === service.id) return source;
  const id = await cloneUpload(ctx.services.db, source.upload.id, {
    serviceId: service.id,
    workspaceId: service.workspace_id,
  });
  if (!id) return source;
  const own = { ...source, upload: { ...source.upload, id } };
  await ctx.services.db
    .updateTable("service")
    .set({
      settings: sql`jsonb_set(coalesce(settings, '{}'::jsonb), '{source}', ${JSON.stringify(own)}::jsonb)`,
      updated_at: new Date(),
    })
    .where("id", "=", service.id)
    .execute();
  ctx.log.line(`This service now keeps its own copy of ${source.upload.fileName}.`);
  return own;
}

async function resolveVariables(
  ctx: PipelineContext,
  serviceId: string,
  target: "runtime" | "build",
): Promise<Record<string, string>> {
  const result = await variablesForDeploy(ctx.services.db, ctx.services.secrets, serviceId, target);
  if (!result.ok) {
    for (const error of result.errors) ctx.log.line(error.message);
    const names = result.errors.map((error) => error.reference ?? error.name).filter(Boolean);
    throw new DeployFailure(
      names.length
        ? `A variable couldn't be resolved: ${names.join(", ")}. Fix it on the Variables tab, then deploy again.`
        : (result.errors[0]?.message ?? "The variables couldn't be read."),
    );
  }
  const out: Record<string, string> = {};
  for (const variable of result.variables) out[variable.name] = variable.value;
  return out;
}

interface WaitResult {
  ok: boolean;
  reason?: string;
}

/**
 * Waits until the container runs and keeps running for the stability window (spec 23.1): the
 * window starts when it is actually running, and a health check, when the image has one, must
 * pass first. A restart or exit during the window fails.
 */
async function waitStable(
  ops: ServerOps,
  id: string,
  stabilitySeconds: number,
  log: DeployLog,
  options: { startSeconds: number; ready?: () => Promise<boolean> },
): Promise<WaitResult> {
  const begun = Date.now();
  let since: number | null = null;
  let startedAt = "";
  let restarts = 0;
  let readyAt: number | null = options.ready ? null : 0;
  let announced = false;
  for (;;) {
    ops.checkCancelled();
    const info = await ops.inspect(id);
    if (!info) return { ok: false, reason: "The new container disappeared." };
    if (info.health === "unhealthy") {
      return { ok: false, reason: "The new version failed its health check." };
    }
    if (info.state === "restarting") {
      return {
        ok: false,
        reason: `The new version exited with code ${info.exitCode} and kept restarting.`,
      };
    }
    if (!info.running) {
      if (info.state === "created" && Date.now() - begun < options.startSeconds * 1000) {
        await Bun.sleep(1000);
        continue;
      }
      return {
        ok: false,
        reason: info.oomKilled
          ? "The new version ran out of memory and was stopped."
          : `The new version exited with code ${info.exitCode}.`,
      };
    }
    if (since === null) {
      since = Date.now();
      startedAt = info.startedAt;
      restarts = info.restartCount;
    } else if (info.startedAt !== startedAt || info.restartCount !== restarts) {
      return {
        ok: false,
        reason: `The new version exited${info.exitCode ? ` with code ${info.exitCode}` : ""} and restarted right after it started.`,
      };
    }
    const healthy = info.health === null || info.health === "healthy";
    if (healthy && readyAt === null && options.ready && (await options.ready())) {
      readyAt = Date.now();
    }
    const readySince = readyAt === 0 ? since : readyAt;
    if (healthy && readySince !== null) {
      if (!announced && stabilitySeconds > 0) {
        announced = true;
        log.line(
          `The new version is running; checking that it stays up for ${stabilitySeconds} seconds.`,
        );
      }
      if (Date.now() - readySince >= stabilitySeconds * 1000) return { ok: true };
    }
    const limit = options.ready ? options.startSeconds : Math.max(300, options.startSeconds);
    if (Date.now() - since > limit * 1000 && (readySince === null || !healthy)) {
      return {
        ok: false,
        reason: options.ready
          ? `The new version didn't become ready within ${options.startSeconds} seconds.`
          : "The new version never became healthy.",
      };
    }
    await Bun.sleep(1000);
  }
}

/**
 * The end of a failed start: the reason, then the container's last output, cleaned of the
 * service's variable values, logins in connection strings and escape codes (31b G2-01), since
 * everyone who sees the deployments reads it, variables or not (spec 11.4, 23.4).
 *
 * `putBack` is the server's uncancellable operations (32.28b): the new container is stopped and
 * removed even when the deploy is cancelled during this cleanup (32.29a), so a failed version is
 * never left running beside, or instead of, the old one.
 */
async function failStart(
  ctx: PipelineContext,
  putBack: ServerOps,
  id: string,
  reason: string,
  values: Iterable<string>,
): Promise<never> {
  try {
    const output = cleanContainerOutput(await putBack.lastOutput(id, 100).catch(() => ""), values);
    ctx.log.line(reason);
    if (output.trim()) {
      ctx.log.line("Its last output:");
      ctx.log.line(output);
    } else {
      ctx.log.line("It printed nothing before it stopped.");
    }
  } finally {
    await putBack.stopAndRemove(id, 5).catch(() => {});
  }
  throw new DeployFailure(reason);
}

/**
 * Starts the previous version again after a failed or cancelled deploy stopped it (an app that
 * publishes ports, a database), with operations a cancel doesn't stop. The log says what really
 * happened.
 */
async function startAgain(
  putBack: ServerOps,
  log: DeployLog,
  containers: readonly ContainerSummary[],
): Promise<void> {
  if (containers.length === 0) return;
  let failure: string | null = null;
  for (const container of containers) {
    await putBack.command("container.start", { id: container.id }).catch((error: unknown) => {
      failure ??= reasonOf(error);
    });
  }
  log.line(
    failure === null
      ? "The previous version was started again."
      : `The previous version couldn't be started again: ${failure}`,
  );
}

/**
 * What the version being replaced listens on (32.29a): asked of each of its running containers.
 * One that listens on some TCP port is enough. One that stopped meanwhile isn't running, so it
 * says nothing; one whose sockets can't be read while it runs leaves it unknown.
 */
async function previousVersion(
  ops: ServerOps,
  running: readonly ContainerSummary[],
): Promise<PreviousVersion> {
  let found: PreviousVersion = { kind: "none" };
  for (const container of running) {
    const answer = previousFrom(await ops.listening(container.id));
    if (answer.kind === "listened") return answer;
    if (answer.kind === "unknown") {
      const info = await ops.inspect(container.id).catch((error: unknown) => {
        if (error instanceof Cancelled) throw error;
        return undefined;
      });
      if (info === null || info?.running === false) continue;
      found = answer;
    } else if (found.kind === "none") {
      found = answer;
    }
  }
  return found;
}

/** Why something failed, as the end of a sentence: the runner's words without the last period. */
function plainReason(error: unknown): string {
  return reasonOf(error)
    .trim()
    .replace(/[.\s]+$/, "");
}

/**
 * A step after traffic moved that failed (32.29a): a warning naming what was left behind, never a
 * failed deploy. "The new version is live, but <what>: <why>. <then>"
 */
export function liveButLine(what: string, error: unknown, then: string): string {
  return `The new version is live, but ${what}: ${plainReason(error)}. ${then}`;
}

/**
 * Stops and removes the version that was replaced, once traffic moved, with operations a cancel
 * doesn't stop (32.29a). A container that can't be removed is named in the log and left for the
 * next deploy, which removes it with the rest. Answers how many were left.
 */
async function removeOldVersion(
  finish: ServerOps,
  log: DeployLog,
  old: readonly ContainerSummary[],
  timeoutSeconds: number,
): Promise<number> {
  let left = 0;
  for (const container of old) {
    try {
      await finish.stopAndRemove(container.id, timeoutSeconds);
    } catch (error) {
      left++;
      const name = container.name.replace(/^\//, "") || container.id.slice(0, 12);
      log.line(
        liveButLine(
          `the old container ${name} couldn't be removed`,
          error,
          "Remove it on the server, or deploy again.",
        ),
      );
    }
  }
  return left;
}

/**
 * Deletes the data of volumes removed from the service with "delete its data", after traffic
 * moved, with operations a cancel doesn't stop (32.29a). Only data nothing uses any more is
 * deleted, and the log says what really happened (C1-10): a volume mounted again, or mounted by
 * another service on this server, is kept. Throws only when it can't finish (the volumes still to
 * delete stay listed for the next deploy).
 */
async function removeVolumes(
  ctx: PipelineContext,
  service: FullService,
  settings: AppSettings,
  finish: ServerOps,
): Promise<void> {
  if (settings.pendingVolumeRemovals.length === 0) return;
  const { services, log } = ctx;
  const db = services.db;
  // Only data nothing uses any more is deleted, and the log says what really happened (C1-10):
  // a volume mounted again, or mounted by another service on this server, is kept.
  const mountedNow = new Set(
    settings.mounts.flatMap((mount) =>
      mount.type === "volume" ? [mountVolume(service.app_name, mount)] : [],
    ),
  );
  const { SHARED_REMOVED_VOLUME_KEPT, volumesUsedElsewhere } = await import(
    "../service-runtime/teardown.ts"
  );
  const elsewhere = await volumesUsedElsewhere(services, {
    serviceId: service.id,
    serverId: service.server_id,
  });
  for (const volume of settings.pendingVolumeRemovals) {
    if (mountedNow.has(volume)) {
      log.line(`The volume ${volume} is mounted again, so its data was kept.`);
      continue;
    }
    if (elsewhere.has(volume)) {
      // The log is written once for everyone who may read it: a shared volume shows only to
      // someone who sees every app using it, so neither it nor the other app is named (32.23a).
      log.line(SHARED_REMOVED_VOLUME_KEPT);
      continue;
    }
    try {
      await finish.command("volume.remove", { name: volume, force: true });
      log.line(`Deleted the data of the removed volume ${volume}.`);
    } catch (error) {
      if (error instanceof RunnerCommandError && error.runnerCode === "not_found") {
        log.line(`The removed volume ${volume} was already gone.`);
      } else if (/in use/i.test((error as Error).message)) {
        log.line(`The volume ${volume} is still in use by a container, so its data was kept.`);
      } else {
        log.line(
          `Couldn't delete the data of the removed volume ${volume}: ${(error as Error).message}. It stays on the server.`,
        );
      }
    }
  }
  await db
    .updateTable("service")
    .set({
      settings: sql`settings - 'pendingVolumeRemovals'`,
      updated_at: new Date(),
    })
    .where("id", "=", service.id)
    .execute();
}

/** The new version didn't accept connections where its routes send them (32.27b). */
class ListenFailure extends Error {}

/**
 * While the deploy waits for the new version to listen: why it stopped or restarted, or null
 * while it keeps running.
 */
function stoppedSince(ops: ServerOps, id: string): () => Promise<string | null> {
  let restarts: number | null = null;
  return async () => {
    const info = await ops.inspect(id);
    if (!info) return "The new container disappeared.";
    if (info.oomKilled && !info.running)
      return "The new version ran out of memory and was stopped.";
    if (!info.running || info.state === "restarting") {
      return `The new version exited with code ${info.exitCode}.`;
    }
    restarts ??= info.restartCount;
    if (info.restartCount !== restarts) {
      return "The new version exited and restarted while Nearzero waited for it to listen.";
    }
    return null;
  };
}

async function removeLeftovers(ctx: PipelineContext, serviceId: string): Promise<void> {
  const containers = await ctx.ops.serviceContainers(serviceId);
  for (const container of containers) {
    if (container.labels[NEARZERO_LABELS.deployment] === ctx.deployment.id) {
      await ctx.ops.stopAndRemove(container.id, 5);
    }
  }
}

/**
 * DNS notes go into the log when their lookups answer, after whatever steps came meanwhile (even
 * after the deploy finished); the deploy itself never waits for DNS.
 */
export function writeLateNotes(log: DeployLog, later: Promise<string[]> | undefined): void {
  if (!later) return;
  void later
    .then((lines) => {
      for (const line of lines) log.line(line);
      return log.flush();
    })
    .catch(() => {});
}

type CollectedRoutes = HostnameAnswer & { failed: string[] };

/**
 * The service's routes from the hostname providers. Collecting for real can give the service its
 * automatic hostname, replace one or move them to its server (spec 10.2), so it happens only once
 * the new version passed its listen check (32.28b), and its notes go into the log. Planned first,
 * changing nothing, for the ports that check looks at: a replacement keeps its hostname's port,
 * path and Compose service, so both answers route the same ports.
 */
async function collectRoutes(
  ctx: PipelineContext,
  service: FullService,
  port: number,
  plan: boolean,
): Promise<CollectedRoutes> {
  const answer = await ctx.services.hostnameProviders.collect({
    serviceId: service.id,
    serverId: ctx.ops.target,
    port,
    ...(plan ? { plan: true } : {}),
  });
  if (plan) return answer;
  for (const note of answer.notes) ctx.log.line(note);
  writeLateNotes(ctx.log, answer.later);
  return answer;
}

/**
 * Saves where an untyped service port came from (settings.servicePortSource, for the Overview),
 * merged in so nothing else saved meanwhile is overwritten. Hostnames route to the service port,
 * read from the settings. A Reload keeping the last port keeps its source too. Only while the
 * port is still automatic (32.29a): a port typed while the deploy ran stays as it was typed.
 */
async function saveServicePort(
  db: Db,
  service: FullService,
  port: number,
  source: ServicePortSource,
): Promise<void> {
  const saved = service.settings?.servicePortSource;
  const settings = readAppSettings(service.settings);
  if (
    source === "previous"
      ? port === settings.servicePort
      : port === settings.servicePort && saved === source
  )
    return;
  const change =
    source === "previous"
      ? sql`jsonb_build_object('servicePort', ${port}::int)`
      : sql`jsonb_build_object('servicePort', ${port}::int, 'servicePortSource', ${source}::text)`;
  const written = await db
    .updateTable("service")
    .set({
      settings: sql`coalesce(settings, '{}'::jsonb) || ${change}`,
      updated_at: new Date(),
    })
    .where("id", "=", service.id)
    // Saved as a JSON true (services/kinds/application.ts); typing a port removes it.
    .where(sql<boolean>`settings -> 'servicePortAuto' = 'true'::jsonb`)
    .executeTakeFirst();
  if (written.numUpdatedRows === 0n) return;
  service.settings = {
    ...(service.settings ?? {}),
    servicePort: port,
    ...(source === "previous" ? {} : { servicePortSource: source }),
  };
}

/**
 * Writes the collected routes to the new container, and removes the service's routes no
 * provider named. A route whose hostname was connected to the service after the routes were
 * collected isn't stale (spec 32.28b): it is sent to the new container too.
 */
async function writeRoutes(
  ctx: PipelineContext,
  service: FullService,
  containerName: string,
  answer: CollectedRoutes,
  servicePort: number,
): Promise<string[]> {
  const { services, ops } = ctx;
  const keep = new Set<string>();
  const urls: string[] = [];
  for (const route of answer.routes) {
    const key = routeKey(service.id, route.host, route.path || "/");
    keep.add(key);
    await upsertRoute(services, ops.target, {
      key,
      hostnames: [route.host],
      path: route.path || "/",
      upstream: { host: containerName, port: route.port },
      certificate: route.https ? "letsencrypt" : "none",
    });
    urls.push(
      `${route.https ? "https" : "http"}://${route.host}${route.path === "/" ? "" : route.path}`,
    );
  }
  const stale = await services.db
    .selectFrom("router_route")
    .select(["key", "spec"])
    .where("target", "=", ops.target)
    .where("key", "like", `${routePrefix(service.id)}%`)
    .execute();
  const connected = new Map(
    (
      await services.db
        .selectFrom("hostname")
        .select(["route_key", "port"])
        .where("service_id", "=", service.id)
        .where("target", "=", ops.target)
        .where("route_key", "is not", null)
        .execute()
    ).map((row) => [row.route_key as string, row.port]),
  );
  for (const row of stale) {
    if (keep.has(row.key)) continue;
    if (connected.has(row.key)) {
      const spec = row.spec as RouteSpec;
      await upsertRoute(services, ops.target, {
        ...spec,
        upstream: { host: containerName, port: connected.get(row.key) ?? servicePort },
      });
      continue;
    }
    if (answer.failed.length > 0) {
      // A provider that failed can't say which of its routes it still wants, so they all stay,
      // now sending visitors to the new container (spec 6.5, 23.1). The next deploy tidies up.
      const spec = row.spec as RouteSpec;
      await upsertRoute(services, ops.target, {
        ...spec,
        upstream: { ...spec.upstream, host: containerName },
      });
      continue;
    }
    await removeRoute(services, ops.target, row.key);
  }
  return urls;
}

/** Built images of this service beyond the last three successful deployments are removed. */
async function pruneImages(ctx: PipelineContext, service: FullService, current: string) {
  const kept = await ctx.services.db
    .selectFrom("deployment")
    .select("image")
    .where("service_id", "=", service.id)
    .where("status", "in", ["active", "previous", "not_running"])
    .where("image", "is not", null)
    .orderBy("finished_at", "desc")
    .limit(3)
    .execute();
  const keep = new Set([current, ...kept.map((row) => row.image as string)]);
  const images = (await ctx.ops.command("image.list", {
    labels: [],
    reference: [`nearzero/${service.app_name}`],
  })) as { id: string; tags: string[] }[];
  for (const image of images) {
    if (image.tags.some((tag) => keep.has(tag))) continue;
    for (const tag of image.tags) {
      await ctx.ops.command("image.remove", { image: tag, force: false }).catch(() => {});
    }
  }
}

/** The deployment a service's traffic goes to now (or went to before it was stopped). */
async function runningVersion(db: Db, serviceId: string) {
  return db
    .selectFrom("deployment")
    .select(["id", "image", "builder", "framework", "commit_hash", "source", "title"])
    .where("service_id", "=", serviceId)
    .where("status", "in", ["active", "not_running"])
    .orderBy("finished_at", "desc")
    .executeTakeFirst();
}

/** How a rollback brings its target's version back (33.2a); see rollbackPlan. */
type RollbackPlan = { target: RollbackTarget; version: string } & (
  | { kind: "reuse"; image: string }
  | { kind: "pull"; digest: string }
  | { kind: "build"; source: AppSource }
);

type RollbackTarget = NonNullable<Awaited<ReturnType<typeof rollbackTargetOf>>>;

/**
 * What a rollback does (33.2a): reuse its target's image when it is still on the server (asked
 * with image.list by reference, as Reload does); otherwise build the target's commit again with
 * the app's Git source of today, pull an image app's recorded digest, or build an upload that is
 * still kept. One that can't fails here, before anything is fetched, built or stopped.
 */
async function rollbackPlan(
  ctx: PipelineContext,
  service: FullService,
  source: AppSource,
): Promise<RollbackPlan> {
  const { services, log, ops } = ctx;
  const target = await rollbackTargetOf(services.db, ctx.deployment);
  if (!target) throw new DeployFailure(ROLLBACK_TARGET_GONE);
  const version = rollbackVersionName({
    commit: target.commit_hash,
    imageDigest: target.image_digest,
    at: target.finished_at ?? target.created_at,
  });
  const image = target.image;
  if (image) {
    const present = (await ops.command("image.list", {
      labels: [],
      reference: [image],
    })) as { tags: string[] }[];
    if (present.some((item) => item.tags.includes(image))) {
      return { kind: "reuse", target, version, image };
    }
  }
  const recorded = (target.source ?? {}) as { type?: unknown; uploadId?: unknown; path?: unknown };
  if (recorded.type === "image") {
    if (!target.image_digest) throw new DeployFailure(ROLLBACK_NO_DIGEST);
    log.line(rollbackPullLine(version));
    return { kind: "pull", target, version, digest: target.image_digest };
  }
  if (recorded.type === "upload") {
    const kept =
      typeof recorded.uploadId === "string" && /^[0-9a-f-]{36}$/.test(recorded.uploadId)
        ? await services.db
            .selectFrom("source_upload")
            .select(["id", "file_name", "size_bytes", "sha256", "created_at"])
            .where("id", "=", recorded.uploadId)
            .where("workspace_id", "=", service.workspace_id)
            .where("complete", "=", true)
            .executeTakeFirst()
        : undefined;
    if (!kept) throw new DeployFailure(ROLLBACK_UPLOAD_GONE);
    log.line(rollbackRebuildLine(version));
    const path = typeof recorded.path === "string" && recorded.path !== "/" ? recorded.path : "";
    return {
      kind: "build",
      target,
      version,
      source: {
        type: "upload",
        // Today's build folder when the app still deploys from uploads, else the target's.
        buildPath: source.type === "upload" ? source.buildPath : path,
        upload: {
          id: kept.id,
          fileName: kept.file_name,
          sizeBytes: kept.size_bytes,
          sha256: kept.sha256,
          uploadedAt: kept.created_at.toISOString(),
        },
      },
    };
  }
  if (source.type !== "git" && source.type !== "provider") {
    throw new DeployFailure(rollbackNotGitMessage(version));
  }
  // Without its commit, a rebuild would take the branch's newest: not the version asked for.
  if (!ctx.deployment.requested_commit) throw new DeployFailure(ROLLBACK_NO_COMMIT);
  log.line(rollbackRebuildLine(version));
  return { kind: "build", target, version, source };
}

export const NOTHING_TO_RELOAD =
  "There's no built version to reload yet. Deploy the app first; Reload starts that version again with the saved settings.";

async function deployApplication(
  ctx: PipelineContext,
  service: FullService,
): Promise<DeployOutcome> {
  const { services, deployment, log, ops } = ctx;
  const { db } = services;
  const settings: AppSettings = readAppSettings(service.settings);
  const secrets = openSecrets<AppSecrets>(services, service);
  let source = settings.source;
  if (!source) source = await adoptGroupSource(ctx, service);
  if (!source) throw new DeployFailure(NO_SOURCE);
  if (source.type === "upload") source = await ownArchive(ctx, service, source);
  // A rollback keeps the source its target recorded, saved when it was asked for (33.2a): an
  // upload it builds from is handed to the runner by that record.
  if (deployment.trigger !== "rollback") {
    await setFields(db, deployment.id, { source: JSON.stringify(describeSource(source)) });
  }

  const runtime = await resolveVariables(ctx, service.id, "runtime");
  const reload = deployment.trigger === "reload";
  // Decided before anything is fetched, built or stopped (33.2a): a rollback that can't bring
  // its version back fails with the old version still serving.
  const rollback =
    deployment.trigger === "rollback" ? await rollbackPlan(ctx, service, source) : null;
  const reuse = rollback?.kind === "reuse";
  // A rollback goes by its target's record, not by today's source type (33.2a).
  const pullsImage = rollback ? rollback.kind === "pull" : source.type === "image";
  const buildVariables =
    pullsImage || reload || reuse ? {} : await resolveVariables(ctx, service.id, "build");
  // A moved app's file can be larger than 1.0 takes (31d G4-16): said plainly, before anything
  // is fetched, built or stopped.
  for (const mount of settings.mounts) {
    const content = mount.type === "file" ? secrets?.files?.[mount.id] : undefined;
    if (content !== undefined && content.length > FILE_MOUNT_MAX_CHARS) {
      throw new DeployFailure(
        `The file mount at ${mount.containerPath} holds ${formatBytes(content.length)}. ${FILE_MOUNT_TOO_LARGE} Put the file in a volume, or make it smaller on the Advanced tab, then deploy.`,
      );
    }
  }
  // On the host, bind mounts need an approval of exactly what this deploy runs (C1-04).
  await hostMountChecks(ctx, service, {
    settings: { ...settings, source },
    files: secrets?.files ?? {},
    runtime,
    // A Reload builds nothing, but the approval covers the build variables too.
    build: pullsImage || !(reload || reuse) ? buildVariables : null,
  });
  const out = (text: string) => log.output(text);
  const short = deployment.id.slice(0, 8);
  let image: string;
  let builder = "image";
  /** What the image declares (EXPOSE); null for a Reload, whose image is the running one's. */
  let exposedPorts: string[] | null = null;
  const typedPort = settings.servicePortAuto ? null : settings.servicePort;

  if (reload) {
    // Reload (30b R2-02): the running version's image again, with the current variables,
    // mounts, ports and start command. Nothing is fetched or built.
    const running = await runningVersion(db, service.id);
    if (!running?.image) throw new DeployFailure(NOTHING_TO_RELOAD);
    const present = (await ops.command("image.list", {
      labels: [],
      reference: [running.image],
    })) as { tags: string[] }[];
    if (!present.some((item) => item.tags.includes(running.image as string))) {
      throw new DeployFailure(
        `The running version's image (${running.image}) isn't on the server any more, so it can't be reloaded. Deploy the app instead.`,
      );
    }
    // The health watch's replacement says why (31b G2-06).
    if (deployment.title === HEALTH_RELOAD_TITLE) log.line(healthReloadLine(deployment.reason));
    log.line(
      `Reloading ${running.image} with the saved variables, mounts, ports and start command. Nothing is fetched or built.`,
    );
    image = running.image;
    builder = running.builder ?? "image";
    await setFields(db, deployment.id, {
      image,
      builder,
      framework: running.framework,
      ...(running.commit_hash ? { commit_hash: running.commit_hash } : {}),
      ...(running.source ? { source: JSON.stringify(running.source) } : {}),
    });
  } else if (rollback?.kind === "reuse") {
    // The target's image is still on the server (33.2a): nothing is fetched or built, and the
    // rollout below starts it as any deploy does.
    const { target } = rollback;
    log.line(rollbackReuseLine(rollback.version));
    image = rollback.image;
    builder = target.builder ?? "image";
    await setFields(db, deployment.id, {
      image,
      builder,
      framework: target.framework,
      image_digest: target.image_digest,
      ...(target.commit_hash ? { commit_hash: target.commit_hash } : {}),
    });
  } else if (pullsImage) {
    // A rollback pulls the exact image its target ran, by digest (33.2a), signing in with the
    // login saved today only when that is for the same registry: a password never goes to
    // another one (30b R2-03).
    const wanted =
      rollback?.kind === "pull" ? rollback.digest : source.type === "image" ? source.image : "";
    log.line(`Pulling ${wanted}`);
    const login =
      source.type === "image" && registryHost(wanted, "") === registryHost(source.image, "")
        ? source
        : null;
    const auth = login ? registryAuth(login, secrets) : undefined;
    if (login?.registry?.username && !auth) {
      log.line("The registry password isn't saved, so the image is pulled without signing in.");
    }
    // Pulled under Nearzero's own name and labels, so teardown and uninstall find it.
    const pulled = (await ops.stream(
      "image.pull",
      {
        image: wanted,
        ...(auth ? { registryAuth: auth } : {}),
        ownTag: `nearzero/${service.app_name}:${short}`,
        labels: {
          [NEARZERO_LABELS.service]: service.id,
          [NEARZERO_LABELS.deployment]: deployment.id,
        },
      },
      out,
      30 * 60_000,
    )) as ImagePullResult;
    image = pulled.image;
    exposedPorts = pulled.exposedPorts ?? [];
    // What the tag pointed to, so this version can be brought back exactly. A runner from
    // before 1.2 reports none; a pull by digest is that digest anyway.
    const digest =
      typeof pulled.digest === "string"
        ? pulled.digest
        : rollback?.kind === "pull"
          ? rollback.digest
          : null;
    await setFields(db, deployment.id, { image, builder, image_digest: digest });
  } else {
    // A rollback whose image is gone builds its target's commit or upload (33.2a).
    const from = rollback?.kind === "build" ? rollback.source : source;
    if (rollback?.kind === "build") await markBuilding(db, deployment.id);
    if (from.type === "git" || from.type === "provider") {
      // Which access, a refused token renewed and tried again, a hint for a private URL (32.27a).
      const fetched = await fetchGitSource(ctx, {
        workspaceId: service.workspace_id,
        appKey: service.app_name,
        source: from,
        keyGone:
          "The SSH key this source uses is gone. Pick another key in the Git URL source, then deploy.",
      });
      await setFields(db, deployment.id, {
        commit_hash: fetched.commit,
        // A rollback keeps its "Rolled back to …" description.
        ...(rollback ? {} : { title: fetched.subject.slice(0, 300) || deployment.title }),
      });
    } else if (from.type === "upload") {
      if (!from.upload) {
        throw new DeployFailure("Upload a .zip archive of the app first, then deploy.");
      }
      await ops.stream(
        "source.archive",
        {
          appKey: service.app_name,
          uploadId: from.upload.id,
          sha256: from.upload.sha256,
          sizeBytes: from.upload.sizeBytes,
        },
        out,
        20 * 60_000,
      );
    }
    ops.checkCancelled();
    const noCache = deployment.clean_cache || settings.deploy.cleanCache;
    log.line(
      `Building with ${BUILDER_LABELS[settings.builder.type]}${noCache ? ", without cached layers" : ""}`,
    );
    const tag = `nearzero/${service.app_name}:${short}`;
    const built = (await ops.stream(
      "app.build",
      {
        appKey: service.app_name,
        buildPath: "buildPath" in from ? from.buildPath : "",
        builder: settings.builder,
        commands: settings.commands,
        buildEnv: buildVariables,
        // The port the Static builder's server listens on: 80 unless one was typed (R2-01).
        servicePort: typedPort ?? (settings.builder.type === "static" ? 80 : settings.servicePort),
        tags: [tag],
        labels: {
          [NEARZERO_LABELS.service]: service.id,
          [NEARZERO_LABELS.deployment]: deployment.id,
        },
        noCache,
      },
      out,
      60 * 60_000,
    )) as {
      image: string;
      builder: string;
      framework: string | null;
      notes: string[];
      exposedPorts?: string[];
    };
    for (const note of built.notes) log.line(note);
    image = built.image;
    builder = built.builder;
    exposedPorts = built.exposedPorts ?? [];
    await setFields(db, deployment.id, {
      image,
      builder: built.builder,
      framework: built.framework,
    });
    log.line(`Built ${image}`);
  }
  ops.checkCancelled();

  // Where traffic goes in the container (R2-01, 32.27b): a typed port, else the PORT variable,
  // else what the image declares.
  const chosen = chooseServicePort({
    typed: typedPort,
    variable: runtime.PORT,
    mappings: settings.ports,
    exposed: exposedPorts,
    builder: settings.builder.type,
    previous: settings.servicePort,
  });
  const servicePort = chosen.port;
  log.line(`Service port ${servicePort}: ${chosen.why}.`);
  if (chosen.warning) log.line(chosen.warning);
  // An untyped port is saved only once traffic moves to this version (32.28b), below.

  const conflicts = await portConflicts(db, service, settings.ports);
  if (conflicts.length > 0) throw new DeployFailure(conflicts.join(" "));

  await removeLeftovers(ctx, service.id);
  const old = (await ops.serviceContainers(service.id)).filter(
    (container) => container.labels[NEARZERO_LABELS.deployment] !== deployment.id,
  );
  for (const mount of settings.mounts) {
    if (mount.type !== "volume") continue;
    await ops.command("volume.create", {
      name: mountVolume(service.app_name, mount),
      labels: { [NEARZERO_LABELS.service]: service.id },
    });
  }
  const files = settings.mounts.flatMap((mount) => {
    if (mount.type !== "file") return [];
    const content = secrets?.files?.[mount.id];
    if (content === undefined) {
      log.line(`The file mount at ${mount.containerPath} has no content saved, so it is left out.`);
      return [];
    }

    return [
      {
        path: mount.containerPath,
        content: Buffer.from(content).toString("base64"),
        mode: 0o644,
        uid: 0,
        gid: 0,
      },
    ];
  });
  const env = { PORT: String(servicePort), ...runtime };
  const startOverride =
    settings.commands.start &&
    ((rollback ? builder === "image" : source.type === "image") || builder === "dockerfile")
      ? { entrypoint: ["/bin/sh", "-c"], command: [settings.commands.start] }
      : {};
  const stopFirst = settings.ports.length > 0;
  const runningOld = old.filter((container) => container.state === "running");
  // Putting things back after a failed start runs even when the deploy was cancelled (32.28b),
  // also when the cancel lands during it (32.29a): the new container goes and the old version
  // serves as before.
  const putBack = ops.uncancellable();
  const restoreOld = async () => {
    if (stopFirst) await startAgain(putBack, log, runningOld);
  };
  // What the version being replaced listens on decides whether nothing listening fails the new
  // one (32.29a). It is asked when the check begins; an app that publishes ports stops its old
  // version first, so for it the question is asked before that.
  let previous: Promise<PreviousVersion> | null = null;
  const askPrevious = () => {
    previous ??= previousVersion(ops, runningOld);
    return previous;
  };
  if (stopFirst && runningOld.length > 0) {
    await askPrevious();
    log.line("This app publishes ports, so the running version stops before the new one starts.");
    try {
      for (const container of runningOld) {
        await ops.command("container.stop", { id: container.id, timeoutSeconds: 10 }, 40_000);
      }
    } catch (error) {
      // A cancel (or a refusal) partway through starts again what was stopped.
      await restoreOld();
      throw error;
    }
  }

  const containerName = `${service.app_name}-${short}`;
  log.line(`Starting ${containerName}`);
  let containerId: string;
  try {
    const created = (await ops.command("container.create", {
      name: containerName,
      image,
      env,
      labels: {
        [NEARZERO_LABELS.service]: service.id,
        [NEARZERO_LABELS.deployment]: deployment.id,
      },
      network: PRIVATE_NETWORK,
      networkAliases: [service.app_name],
      restartPolicy: "unless-stopped",
      mounts: settings.mounts.flatMap(
        (
          mount,
        ): { type: "volume" | "bind"; source: string; target: string; readOnly: boolean }[] =>
          mount.type === "volume"
            ? [
                {
                  type: "volume",
                  source: mountVolume(service.app_name, mount),
                  target: mount.containerPath,
                  readOnly: false,
                },
              ]
            : mount.type === "bind"
              ? [
                  {
                    type: "bind",
                    source: mount.hostPath,
                    target: mount.containerPath,
                    readOnly: mount.readOnly,
                  },
                ]
              : [],
      ),
      ports: settings.ports.map((port) => ({
        containerPort: port.containerPort,
        hostPort: port.publishedPort,
        protocol: port.protocol,
      })),
      files,
      ...startOverride,
    })) as { id: string };
    containerId = created.id;
    await ops.command("container.start", { id: containerId }, 120_000);
  } catch (error) {
    await removeLeftovers({ ...ctx, ops: putBack }, service.id).catch(() => {});
    await restoreOld();
    if (error instanceof Cancelled) throw error;
    throw new DeployFailure(`The new container couldn't start: ${(error as Error).message}`);
  }

  let waited: WaitResult;
  try {
    waited = await waitStable(ops, containerId, settings.deploy.stabilitySeconds, log, {
      startSeconds: 60,
    });
  } catch (error) {
    await putBack.stopAndRemove(containerId, 5).catch(() => {});
    await restoreOld();
    throw error;
  }
  if (!waited.ok) {
    try {
      await failStart(
        ctx,
        putBack,
        containerId,
        waited.reason ?? "The new version didn't stay up.",
        // The service's own values; PORT is Nearzero's, and "listening on 3000" should stay.
        Object.values(runtime),
      );
    } finally {
      await restoreOld();
    }
  }

  let urls: string[];
  let finalPort = servicePort;
  let portSource: ServicePortSource = chosen.source;
  try {
    // Traffic moves only to a version that accepts connections where it is sent (32.27b). No
    // hostname changes until it does (32.28b): the check looks at the planned routes.
    const planned = await collectRoutes(ctx, service, servicePort, true);
    const listened = await checkListening({
      routes: planned.routes.map((route) => ({
        host: route.host,
        port: route.port,
        ownPort: route.ownPort === true,
      })),
      servicePort,
      typed: typedPort !== null,
      previous: askPrevious,
      read: () => ops.listening(containerId),
      stopped: stoppedSince(ops, containerId),
      log: (line) => log.line(line),
      checkCancelled: () => ops.checkCancelled(),
    });
    if (listened.kind === "failed") throw new ListenFailure(listened.reason);
    if (listened.kind === "skipped") log.line(listened.line);
    if (listened.kind === "moved") {
      log.line(listened.line);
      finalPort = listened.port;
      portSource = "listening";
    }
    // Now for real: hostnames are given, replaced or moved, including any connected meanwhile.
    const answer = await collectRoutes(ctx, service, finalPort, false);
    if (listened.kind === "moved") {
      answer.routes = answer.routes.map((route) =>
        route.ownPort ? route : { ...route, port: listened.port },
      );
    }
    urls = await writeRoutes(ctx, service, containerName, answer, finalPort);
    if (listened.kind === "unserved") {
      // A first version that never listens (a worker, a bot) still goes live (32.29a).
      const hosts = answer.routes
        .filter((route) => listened.ports.includes(route.port))
        .map((route) => route.host);
      const line = unservedLine(listened.ports, [...new Set(hosts)]);
      if (line) log.line(line);
    }
  } catch (error) {
    try {
      // As any failed start (23.1): its last output, the new container removed, the old back.
      if (error instanceof ListenFailure) {
        await failStart(ctx, putBack, containerId, error.message, Object.values(runtime));
      }
      await putBack.stopAndRemove(containerId, 5).catch(() => {});
    } finally {
      await restoreOld();
    }
    if (error instanceof Cancelled) throw error;
    throw new DeployFailure(
      `Traffic couldn't be switched to the new version: ${(error as Error).message}`,
    );
  }
  // Traffic moved, so the port it went to is saved now (32.28b). Saving it can't take the new
  // version down (32.29a): a failure is only logged, and the next deploy works it out again.
  if (typedPort === null) {
    await saveServicePort(db, service, finalPort, portSource).catch((error: unknown) => {
      log.line(
        `Traffic goes to port ${finalPort}, but it couldn't be saved as the service port: ${plainReason(error)}. The next deploy works it out again.`,
      );
    });
  }
  // Traffic moved: from here the deploy finishes, a cancel or not (32.29a). The old version
  // stops, removed volumes go and the firewall is synced with operations a cancel doesn't stop,
  // and a step that fails is a warning naming what was left behind, not a failed deploy.
  const finish = ops.uncancellable();
  // The router applies a route file on its own time: at once when idle, up to its reload
  // throttle (2 seconds) after another change. The old version keeps answering until then.
  if (urls.length > 0 && !stopFirst && old.some((container) => container.state === "running")) {
    await Bun.sleep(cutover.routeSwitchMs);
  }
  const left = await removeOldVersion(finish, log, old, 10);
  if (old.length > 0 && left === 0) log.line("Stopped the previous version.");

  await removeVolumes(ctx, service, settings, finish).catch((error: unknown) => {
    // The volumes not yet handled stay listed: the next deploy checks each again, and says which
    // were already gone.
    log.line(
      liveButLine(
        "deleting the removed volumes' data didn't finish",
        error,
        "The next deploy tries again.",
      ),
    );
  });
  await pruneImages({ ...ctx, ops: finish }, service, image).catch(() => {});
  // What this version applied, as fingerprints (spec 32.27c), from what this deploy read. A
  // record that can't be saved only leaves the older "variables saved since" comparison.
  const applied = applicationApplied({
    serviceId: service.id,
    // A rollback that built did so from its target's source (33.2a).
    settings: { ...settings, source: rollback?.kind === "build" ? rollback.source : source },
    runtime,
    build: pullsImage ? null : buildVariables,
    files: secrets?.files ?? {},
  });
  // A reused image was built with its target's build settings and variables: those groups are
  // carried over from the target, as a Reload carries them from the version it restarts.
  await recordApplied(
    db,
    deployment,
    reuse ? reloadApplied(applied, readApplied(rollback.target.applied)) : applied,
  ).catch(() => {});

  if (urls.length > 0) {
    log.line(`Deployment complete. It's live at: ${urls.join(", ")}`);
  } else {
    log.line(
      "Deployment complete. This app has no domain yet, so it isn't reachable from the internet. Add a domain on its Settings tab to give it a public URL with HTTPS.",
    );
  }
  return { status: "active", containerName, image };
}

async function deployDatabase(ctx: PipelineContext, service: FullService): Promise<DeployOutcome> {
  const { services, deployment, log, ops } = ctx;
  const kind = service.kind as DatabaseKind;
  const settings = readDatabaseSettings(kind, service.settings, service.app_name);
  const secrets = openSecrets<DatabaseSecrets>(services, service);
  if (!secrets?.password) {
    throw new DeployFailure("This database has no password saved. Create it again.");
  }
  const variables = await resolveVariables(ctx, service.id, "runtime");
  const spec = databaseContainer(kind, settings, secrets);
  await setFields(db(ctx), deployment.id, {
    image: settings.image,
    builder: "image",
    source: JSON.stringify({
      type: "image",
      provider: SERVICE_KIND_LABELS[kind],
      repository: settings.image,
    }),
  });

  log.line(`Pulling ${settings.image}`);
  const pulled = (await ops.stream(
    "image.pull",
    {
      image: settings.image,
      ownTag: `nearzero/${service.app_name}:${deployment.id.slice(0, 8)}`,
      labels: {
        [NEARZERO_LABELS.service]: service.id,
        [NEARZERO_LABELS.deployment]: deployment.id,
      },
    },
    (text) => log.output(text),
    30 * 60_000,
  )) as { image: string };
  ops.checkCancelled();
  await ops.command("volume.create", {
    name: settings.dataVolume,
    labels: { [NEARZERO_LABELS.service]: service.id },
  });

  await removeLeftovers(ctx, service.id);
  const old = (await ops.serviceContainers(service.id)).filter(
    (container) => container.labels[NEARZERO_LABELS.deployment] !== deployment.id,
  );
  const runningOld = old.filter((container) => container.state === "running");
  // As for an application (32.29a): putting things back runs to its end even when the deploy is
  // cancelled, also during it. The new container goes and the old database starts again.
  const putBack = ops.uncancellable();
  const restoreOld = () => startAgain(putBack, log, runningOld);
  if (runningOld.length > 0) {
    log.line("Stopping the running database so the new container can use its data.");
    try {
      for (const container of runningOld) {
        await ops.command("container.stop", { id: container.id, timeoutSeconds: 30 }, 60_000);
      }
    } catch (error) {
      await restoreOld();
      throw error;
    }
  }

  const containerName = `${service.app_name}-${deployment.id.slice(0, 8)}`;
  log.line(`Starting ${containerName}`);
  let containerId: string;
  try {
    const created = (await ops.command("container.create", {
      name: containerName,
      image: pulled.image,
      env: { ...variables, ...spec.env },
      labels: {
        [NEARZERO_LABELS.service]: service.id,
        [NEARZERO_LABELS.deployment]: deployment.id,
      },
      network: PRIVATE_NETWORK,
      networkAliases: [service.app_name],
      restartPolicy: "unless-stopped",
      mounts: [
        { type: "volume", source: settings.dataVolume, target: spec.mountPath, readOnly: false },
      ],
      ports:
        service.public_port !== null
          ? [{ containerPort: settings.port, hostPort: service.public_port, protocol: "tcp" }]
          : [],
      files: spec.files,
      stopTimeoutSeconds: 30,
      ...(spec.command ? { command: spec.command } : {}),
    })) as { id: string };
    containerId = created.id;
    await ops.command("container.start", { id: containerId }, 120_000);
  } catch (error) {
    await removeLeftovers({ ...ctx, ops: putBack }, service.id).catch(() => {});
    await restoreOld();
    if (error instanceof Cancelled) throw error;
    throw new DeployFailure(`The database couldn't start: ${(error as Error).message}`);
  }

  const check = readinessCheck(kind, settings, secrets);
  let waited: WaitResult;
  try {
    waited = await waitStable(ops, containerId, 3, log, {
      startSeconds: DATABASE_START_SECONDS,
      ...(check
        ? {
            ready: async () => {
              const result = await ops
                .execCapture(containerId, check.command, {
                  env: check.env,
                  timeoutSeconds: 10,
                  secrets: spec.secrets,
                })
                .catch(() => ({ exitCode: 1, output: "" }));
              return result.exitCode === 0;
            },
          }
        : {}),
    });
  } catch (error) {
    await putBack.stopAndRemove(containerId, 5).catch(() => {});
    await restoreOld();
    throw error;
  }
  if (!waited.ok) {
    try {
      await failStart(ctx, putBack, containerId, waited.reason ?? "The database didn't stay up.", [
        ...Object.values(variables),
        ...Object.values(spec.env),
        secrets.password,
        ...(secrets.rootPassword ? [secrets.rootPassword] : []),
      ]);
    } finally {
      await restoreOld();
    }
  }
  if (kind === "mongodb" && settings.replicaSet) {
    const init = mongoReplicaSetInit(settings, secrets, service.app_name);
    let result: { exitCode: number | null; output: string };
    try {
      result = await ops.execCapture(containerId, init.command, {
        env: init.env,
        timeoutSeconds: 60,
        secrets: spec.secrets,
      });
    } catch (error) {
      await putBack.stopAndRemove(containerId, 10).catch(() => {});
      await restoreOld();
      throw error;
    }
    if (result.exitCode !== 0) {
      log.line(result.output.trim());
      await putBack.stopAndRemove(containerId, 10).catch(() => {});
      await restoreOld();
      throw new DeployFailure(
        "The replica set couldn't be set up. The log shows MongoDB's answer.",
      );
    }
    log.line("The replica set is ready.");
  }
  // The new database serves: from here the deploy finishes, a cancel or not, and an old container
  // that can't be removed is a warning, not a failed deploy (32.29a).
  const finish = ops.uncancellable();
  await removeOldVersion(finish, log, old, 30);
  const where = ops.target === HOST_TARGET ? "the Nearzero host" : "its server";
  log.line(
    `Deployment complete. Apps on ${where} reach it at ${service.app_name}:${settings.port}${
      service.public_port !== null ? `; from outside on port ${service.public_port}` : ""
    }.`,
  );
  await pruneImages({ ...ctx, ops: finish }, service, pulled.image).catch(() => {});
  await recordApplied(
    db(ctx),
    deployment,
    databaseApplied({
      serviceId: service.id,
      settings,
      publicPort: service.public_port,
      runtime: variables,
    }),
  ).catch(() => {});
  return { status: "active", containerName, image: pulled.image };
}

function db(ctx: PipelineContext): Db {
  return ctx.services.db;
}

/**
 * Redeploy rebuilds what runs (30b R2-09): with no commit of its own, it fetches the commit the
 * running version was built from, not the branch's newest (Deploy takes that). Apps and Compose
 * stacks from a repository; images and uploads have no commit and fetch as they always do. Only a
 * Redeploy: a rollback's commit is its target's (33.2a), never the running one's.
 */
async function rebuildRunningCommit(ctx: PipelineContext, service: FullService): Promise<void> {
  const { deployment } = ctx;
  if (deployment.trigger !== "redeploy" || deployment.requested_commit || deployment.requested_tag)
    return;
  if (service.kind !== "application" && service.kind !== "compose") return;
  const running = await runningVersion(ctx.services.db, service.id);
  if (!running?.commit_hash) return;
  await ctx.services.db
    .updateTable("deployment")
    .set({ requested_commit: running.commit_hash, updated_at: sql<Date>`now()` })
    .where("id", "=", deployment.id)
    .execute();
  ctx.deployment = { ...deployment, requested_commit: running.commit_hash };
  ctx.log.line(
    `Redeploy: rebuilding commit ${running.commit_hash.slice(0, 7)}, which the running version was built from. Deploy takes the branch's newest commit.`,
  );
}

/**
 * The Nearzero host (spec 24 G3, 22.2): every deploy there, whoever or whatever started it, needs
 * the workspace to still be allowed on the host (B1-07). An application's bind mounts are checked
 * once its variables are resolved (hostMountChecks). Elsewhere bind mounts are allowed and the
 * log warns about them.
 */
async function hostChecks(ctx: PipelineContext, service: FullService): Promise<void> {
  const { deployment, log } = ctx;
  const onHost = ctx.ops.target === HOST_TARGET;
  if (!onHost) {
    if (service.kind === "application") {
      for (const message of appMountWarnings(readAppSettings(service.settings))) {
        log.line(`Warning: ${message}`);
      }
    }
    return;
  }
  const admin = deployment.requested_by
    ? await isInstanceAdmin(db(ctx), deployment.requested_by)
    : false;
  if (!admin && !(await workspaceMayUseHost(db(ctx), service.workspace_id))) {
    throw new DeployFailure(HOST_WITHDRAWN);
  }
}

/**
 * An application's bind mounts on the host need an instance administrator's approval of exactly
 * the definition this deploy runs (30b R2-07; spec 31's decision on host approvals, C1-04): its
 * source, builder, commands, mounts, resolved variables, published ports and service port, taken
 * from what the deploy itself read. An administrator's deploy approves them.
 */
async function hostMountChecks(
  ctx: PipelineContext,
  service: FullService,
  read: {
    settings: AppSettings;
    files: Readonly<Record<string, string>>;
    runtime: Record<string, string>;
    /** null: not read by this deploy (a Reload), read here only when needed. */
    build: Record<string, string> | null;
  },
): Promise<void> {
  const { deployment, log } = ctx;
  if (ctx.ops.target !== HOST_TARGET) return;
  if (!read.settings.mounts.some((mount) => mount.type === "bind")) return;
  const definition: AppDefinition = {
    settings: read.settings,
    files: read.files,
    runtime: { ok: true, values: read.runtime },
    build: { ok: true, values: read.build ?? (await resolveVariables(ctx, service.id, "build")) },
  };
  const admin = deployment.requested_by
    ? await isInstanceAdmin(db(ctx), deployment.requested_by)
    : false;
  const decision = await hostMountDecision(db(ctx), {
    serviceId: service.id,
    definition,
    personId: deployment.requested_by,
    isAdmin: admin,
  });
  if (!decision.allowed) {
    for (const finding of decision.unapproved) {
      log.line(`Refused on the Nearzero host: ${finding.message}`);
    }
    throw new DeployFailure(decision.message);
  }
  for (const finding of decision.findings) {
    log.line(
      `Allowed on the Nearzero host${decision.approve ? " for a Nearzero administrator" : " (approved by a Nearzero administrator before)"}: ${finding.message}`,
    );
  }
  if (decision.approve) {
    await recordMountApproval(db(ctx), service.id, decision.findings, deployment.requested_by);
  }
}

/**
 * A deploy log's first line. It names the server, as every log has since 1.0: readers who can't
 * see that server get it without the name (deploy routes and the Agent, spec 32.11).
 */
export function deployingLine(
  service: { name: string; kind: ServiceKind },
  deployment: Pick<DeploymentRow, "project_name" | "environment_name" | "server_name" | "trigger">,
): string {
  return `Deploying ${service.name} (${SERVICE_KIND_LABELS[service.kind]}) in ${deployment.project_name} / ${deployment.environment_name} on ${deployment.server_name}, started by ${deployment.trigger}.`;
}

/** The log's last line when a cancel landed once traffic had moved (32.29a). */
export const TRAFFIC_MOVED =
  "Traffic had already moved to the new version, so the deploy finished.";

/** Runs the deploy and says how it ended; throws only Cancelled (and for a stopping process). */
export async function runPipeline(ctx: PipelineContext): Promise<DeployOutcome> {
  const service = await loadFullService(ctx.services.db, ctx.deployment);
  ctx.log.line(deployingLine(service, ctx.deployment));
  await hostChecks(ctx, service);
  await rebuildRunningCommit(ctx, service);
  let outcome: DeployOutcome;
  if (service.kind === "application") outcome = await deployApplication(ctx, service);
  else if (isDatabaseKind(service.kind)) outcome = await deployDatabase(ctx, service);
  else {
    // Compose stacks (spec 07): their own pipeline, with the same records, queue and log.
    const { deployCompose } = await import("../compose-runtime/deploy.ts");
    outcome = await deployCompose(ctx, service);
  }
  if (outcome.status === "active") {
    // Published ports in a remote server's host firewall (30b R2-13). The new version serves,
    // so this runs to its end even after a cancel (32.29a).
    const finish = ctx.ops.uncancellable();
    for (const line of await syncPublishedPorts(finish, service)) ctx.log.line(line);
    // A cancel that landed after traffic moved doesn't mark a serving version cancelled.
    if (ctx.ops.cancelled) ctx.log.line(TRAFFIC_MOVED);
  }
  return outcome;
}
