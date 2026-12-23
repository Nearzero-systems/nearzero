import {
  AppError,
  DEPLOYMENT_STATUS_LABELS,
  type DeploymentStatus,
  type DeployTrigger,
  HOST_SERVER_ID,
  isDatabaseKind,
  isDeploymentOpen,
  SERVICE_KIND_LABELS,
  type ServiceKind,
  shortCommit,
} from "@nearzero/shared";
import type { Selectable } from "kysely";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import { type Redactor, redactDeep } from "../access/redact.ts";
import type { Db } from "../db/database.ts";
import type { DeploymentTable } from "../db/schema.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import { isOurId, serviceTarget } from "../projects/objects.ts";

/**
 * Deployment records as people see them (spec 11.1, 11.2, 11.4): one view for the list, the
 * service's Deployments panel, the detail page and the bell. Who sees a deployment follows its
 * service: people with access to the service; a removed service's rows only owners and admins.
 */

/**
 * A deployment's columns as views read them; what it applied stays with "changes waiting", and
 * the Compose files it ran with Compose rollbacks (compose-runtime/rollback.ts).
 */
export type DeploymentRow = Omit<Selectable<DeploymentTable>, "applied" | "compose_files">;

export interface DeploymentView {
  id: string;
  status: DeploymentStatus;
  statusLabel: string;
  trigger: DeployTrigger;
  title: string;
  commit: string | null;
  shortCommit: string | null;
  service: { id: string | null; name: string; kind: ServiceKind; kindLabel: string; type: string };
  project: { id: string | null; name: string };
  environment: { id: string | null; name: string };
  /** "host" for the Nearzero host; null for a server the viewer wasn't given. */
  server: { id: string | null; name: string };
  source: Record<string, unknown>;
  builder: string | null;
  framework: string | null;
  image: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Milliseconds; for running deployments, so far ("… so far"). */
  durationMs: number | null;
  running: boolean;
  log: { lines: number; bytes: number; truncated: boolean };
  /** For a rollback (33.2a), the earlier deployment it went back to; null otherwise or once gone. */
  rollbackOf: RollbackOfView | null;
  /** A pull request preview's deploy (33.1): its app and pull request, "Preview #42". */
  preview: { appId: string; number: number } | null;
  can: {
    cancel: boolean;
    redeploy: boolean;
    /** "Redeploy this version" (33.2): an earlier successful version of an app or Compose. */
    rollback: boolean;
  };
}

export interface RollbackOfView {
  id: string;
  commit: string | null;
  title: string;
}

export const DEPLOYMENT_COLUMNS = [
  "d.id",
  "d.workspace_id",
  "d.service_id",
  "d.project_id",
  "d.environment_id",
  "d.service_kind",
  "d.service_name",
  "d.app_name",
  "d.preview_of",
  "d.preview_number",
  "d.project_name",
  "d.environment_name",
  "d.server_id",
  "d.server_name",
  "d.status",
  "d.trigger",
  "d.requested_by",
  "d.title",
  "d.source",
  "d.requested_commit",
  "d.requested_tag",
  "d.commit_hash",
  "d.builder",
  "d.framework",
  "d.image",
  "d.container_name",
  "d.error",
  "d.clean_cache",
  "d.cancel_requested_at",
  "d.job_id",
  "d.log_bytes",
  "d.log_lines",
  "d.log_truncated",
  "d.builds",
  "d.pipeline_outcome",
  "d.reason",
  "d.rollback_of",
  "d.image_digest",
  "d.created_at",
  "d.started_at",
  "d.finished_at",
  "d.removed_at",
  "d.updated_at",
] as const;

export function serviceType(kind: ServiceKind): "application" | "compose" | "database" {
  if (kind === "application" || kind === "compose") return kind;
  return "database";
}

/**
 * A deployment as one person may read it. `redact` is their access's textRedactor:
 * its error was written once for every reader, so a server or a service they weren't given (a
 * port another service publishes) isn't named in it (32.11, 32.23a).
 */
export function deploymentView(
  row: DeploymentRow,
  actor: WorkspaceActor | null,
  redact: Redactor = (text) => text,
  extra: {
    now?: number;
    /** The rollback targets of the rows shown, by id (rollbackTargets). */
    targets?: ReadonlyMap<string, RollbackOfView>;
  } = {},
): DeploymentView {
  const now = extra.now ?? Date.now();
  const kind = row.service_kind as ServiceKind;
  const end = row.finished_at?.getTime() ?? (row.status === "building" ? now : null);
  const target =
    row.service_id && row.project_id && row.environment_id
      ? serviceTarget({
          id: row.service_id,
          project_id: row.project_id,
          environment_id: row.environment_id,
          preview_of: row.preview_of,
        })
      : null;
  const canDeploy = actor !== null && target !== null && actor.access.can("service.deploy", target);
  return {
    id: row.id,
    status: row.status,
    statusLabel: DEPLOYMENT_STATUS_LABELS[row.status],
    trigger: row.trigger,
    title: row.title,
    commit: row.commit_hash,
    shortCommit: shortCommit(row.commit_hash),
    service: {
      id: row.service_id,
      name: row.service_name,
      kind,
      kindLabel: SERVICE_KIND_LABELS[kind] ?? kind,
      type: serviceType(kind),
    },
    project: { id: row.project_id, name: row.project_name },
    environment: { id: row.environment_id, name: row.environment_name },
    // The service may be theirs while its server isn't: then the server isn't named, and its id
    // isn't given either (32.11, 32.23a).
    server: {
      id:
        actor && row.server_id !== null && !actor.access.seesServer(row.server_id)
          ? null
          : (row.server_id ?? HOST_SERVER_ID),
      name: actor ? actor.access.serverName(row.server_id, row.server_name) : row.server_name,
    },
    source: row.source ?? {},
    builder: row.builder,
    framework: row.framework,
    image: row.image,
    // Its error may name the server (a runner that isn't connected), or another service (a port
    // it publishes): not to someone without it.
    error: actor
      ? redactDeep(actor.access.serverText(row.server_id, row.server_name, row.error), redact)
      : row.error,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
    durationMs: row.started_at && end !== null ? Math.max(0, end - row.started_at.getTime()) : null,
    running: row.status === "building",
    log: { lines: row.log_lines, bytes: row.log_bytes, truncated: row.log_truncated },
    rollbackOf: row.rollback_of ? (extra.targets?.get(row.rollback_of) ?? null) : null,
    preview:
      row.preview_of && row.preview_number
        ? { appId: row.preview_of, number: row.preview_number }
        : null,
    // A pull request preview's deploys are redeployed and removed from its preview (33.1).
    can: {
      cancel: canDeploy && isDeploymentOpen(row.status),
      redeploy:
        canDeploy &&
        !row.preview_of &&
        row.status !== "building" &&
        row.status !== "removed" &&
        !isDatabaseKind(kind),
      rollback: canDeploy && !row.preview_of && rollbackable(row),
    },
  };
}

/**
 * Whether a deployment is one a rollback can go back to (33.2a): an earlier version that deployed
 * successfully ("previous"), of an app or a Compose service that still exists.
 */
export function rollbackable(row: Pick<DeploymentRow, "status" | "service_id" | "service_kind">) {
  return (
    row.status === "previous" &&
    row.service_id !== null &&
    (row.service_kind === "application" || row.service_kind === "compose")
  );
}

/** The deployments the given rollbacks went back to, as their views name them (33.2a). */
export async function rollbackTargets(
  db: Db,
  rows: readonly Pick<DeploymentRow, "rollback_of">[],
): Promise<Map<string, RollbackOfView>> {
  const ids = [...new Set(rows.flatMap((row) => (row.rollback_of ? [row.rollback_of] : [])))];
  if (ids.length === 0) return new Map();
  const targets = await db
    .selectFrom("deployment")
    .select(["id", "commit_hash", "title"])
    .where("id", "in", ids)
    .execute();
  return new Map(
    targets.map((target) => [
      target.id,
      { id: target.id, commit: target.commit_hash, title: target.title },
    ]),
  );
}

/** Views of deployment rows, with their rollback targets read in one query. */
export async function deploymentViews(
  db: Db,
  rows: readonly DeploymentRow[],
  actor: WorkspaceActor | null,
  redact: Redactor = (text) => text,
): Promise<DeploymentView[]> {
  const targets = await rollbackTargets(db, rows);
  return rows.map((row) => deploymentView(row, actor, redact, { targets }));
}

/**
 * A deployment the person may see, or "not found" (spec 11.4, 22.4 rule 3): in the active
 * workspace, and of a service they can see (a removed service's rows: owners and admins).
 */
export async function visibleDeployment(
  db: Db,
  actor: WorkspaceActor,
  deploymentId: string,
): Promise<DeploymentRow> {
  const missing = new AppError(
    "not_found",
    "Deployment not found. This deployment may have been removed or filtered out.",
  );
  if (!isOurId(deploymentId)) throw missing;
  const row = await db
    .selectFrom("deployment as d")
    .select(DEPLOYMENT_COLUMNS)
    .where("d.id", "=", deploymentId)
    .where("d.workspace_id", "=", actor.workspace.id)
    .executeTakeFirst();
  if (!row) throw missing;
  if (!canSeeDeployment(actor, row)) throw missing;
  return row;
}

export function canSeeDeployment(actor: WorkspaceActor, row: DeploymentRow): boolean {
  if (isWorkspaceAdmin(actor.role)) return true;
  if (!row.service_id || !row.project_id || !row.environment_id) return false;
  return actor.access.can(
    "service.deployments",
    serviceTarget({
      id: row.service_id,
      project_id: row.project_id,
      environment_id: row.environment_id,
      preview_of: row.preview_of,
    }),
  );
}

/** The services a member may see deployments of; null means every one (owners and admins). */
export async function visibleServiceIds(db: Db, actor: WorkspaceActor): Promise<string[] | null> {
  if (isWorkspaceAdmin(actor.role)) return null;
  const rows = await db
    .selectFrom("service")
    .select(["id", "project_id", "environment_id", "preview_of"])
    .where("workspace_id", "=", actor.workspace.id)
    .execute();
  return rows
    .filter((row) => actor.access.can("service.deployments", serviceTarget(row)))
    .map((row) => row.id);
}

/** A service's last deploy result, for its views (the canvas shows services whose last deploy succeeded). */
export interface ServiceDeploySummary {
  /** The newest finished deployment (cancelled ones don't count), or null before any. */
  last: {
    id: string;
    status: DeploymentStatus;
    statusLabel: string;
    succeeded: boolean;
    title: string;
    commit: string | null;
    shortCommit: string | null;
    /** The branch its code came from, or null (an image, an upload). */
    branch: string | null;
    finishedAt: string | null;
  } | null;
  /** The deployment queued or building now, if any: what it deploys and since when. */
  inProgress: {
    id: string;
    status: "queued" | "building";
    title: string;
    branch: string | null;
    /** When it started building, or when it was queued. */
    since: string;
  } | null;
}

/** The branch in a deployment's `source` ({ type, provider, repository, branch, path }). */
function branchOfSource(source: unknown): string | null {
  const branch = (source as { branch?: unknown } | null)?.branch;
  return typeof branch === "string" && branch !== "" ? branch : null;
}

export async function deploySummaries(
  db: Db,
  serviceIds: readonly string[],
): Promise<Map<string, ServiceDeploySummary>> {
  const out = new Map<string, ServiceDeploySummary>();
  for (const id of serviceIds) out.set(id, { last: null, inProgress: null });
  if (serviceIds.length === 0) return out;
  const finished = await db
    .selectFrom("deployment")
    .distinctOn("service_id")
    .select(["id", "service_id", "status", "title", "commit_hash", "source", "finished_at"])
    .where("service_id", "in", [...serviceIds])
    .where("status", "not in", ["queued", "building", "cancelled", "removed"])
    .orderBy("service_id")
    .orderBy("created_at", "desc")
    .execute();
  for (const row of finished) {
    const summary = out.get(row.service_id as string);
    if (!summary) continue;
    summary.last = {
      id: row.id,
      status: row.status,
      statusLabel: DEPLOYMENT_STATUS_LABELS[row.status],
      succeeded: row.status !== "failed",
      title: row.title,
      commit: row.commit_hash,
      shortCommit: shortCommit(row.commit_hash),
      branch: branchOfSource(row.source),
      finishedAt: row.finished_at?.toISOString() ?? null,
    };
  }
  const open = await db
    .selectFrom("deployment")
    .select(["id", "service_id", "status", "title", "source", "created_at", "started_at"])
    .where("service_id", "in", [...serviceIds])
    .where("status", "in", ["queued", "building"])
    .orderBy("created_at")
    .execute();
  for (const row of open) {
    const summary = out.get(row.service_id as string);
    if (!summary) continue;
    // The building one wins over the one waiting behind it.
    if (!summary.inProgress || row.status === "building") {
      summary.inProgress = {
        id: row.id,
        status: row.status as "queued" | "building",
        title: row.title,
        branch: branchOfSource(row.source),
        since: (row.started_at ?? row.created_at).toISOString(),
      };
    }
  }
  return out;
}

/** A service's push pause as its view shows it (33.2a), or null when pushes deploy. */
export interface PushDeploysPausedView {
  /** The rollback deployment that paused them. */
  deploymentId: string;
  /** The commit it went back to, when it has one. */
  commit: string | null;
  /** When it went live and paused them. */
  at: string;
}

export async function pushDeploysPausedView(
  db: Db,
  serviceId: string,
): Promise<PushDeploysPausedView | null> {
  const row = await db
    .selectFrom("service as s")
    .innerJoin("deployment as d", "d.id", "s.push_paused_by")
    .select(["d.id", "d.commit_hash", "d.finished_at", "d.updated_at"])
    .where("s.id", "=", serviceId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    deploymentId: row.id,
    commit: row.commit_hash,
    at: (row.finished_at ?? row.updated_at).toISOString(),
  };
}
