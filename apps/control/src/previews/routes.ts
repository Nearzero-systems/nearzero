import {
  AppError,
  PREVIEWS_NEED_PROVIDER,
  type PreviewsResponse,
  type PreviewView,
  previewSettingsRequestSchema,
  readPreviewSettings,
} from "@nearzero/shared";
import { Hono } from "hono";
import type { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { providerSourceOf, pullRequestHookNote } from "../git-providers/sources.ts";
import { auditActor, type WorkspaceActor, workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import { serviceTarget } from "../projects/objects.ts";
import { screenshotsOf } from "../screenshots/records.ts";
import { serviceForAction } from "../service-runtime/runtime.ts";
import { SERVICE_COLUMNS, type ServiceRow } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { reconcilePreviews, redeployPreview, removePreview } from "./lifecycle.ts";

/** Pull request previews in the console and the API (spec 33.1). */

const CLOSED_SHOWN = 10;

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Why an app can't have previews, or null when it can. */
export function previewsUnavailable(row: ServiceRow): string | null {
  if (row.preview_of) return "A pull request preview has no previews of its own.";
  if (row.kind !== "application") return "Only applications have pull request previews.";
  // A deleted Git account leaves the repository without an account: no previews either.
  if (!providerSourceOf(row.settings)?.providerId) return PREVIEWS_NEED_PROVIDER;
  return null;
}

/**
 * An app's previews: open ones in the order they opened, then the last closed ones, and the
 * pull request `include` names when it closed before those (its own page, from an old deploy).
 */
export async function previewsOf(
  db: Db,
  app: ServiceRow,
  actor: WorkspaceActor,
  canManage: boolean,
  notice: string | null = null,
  include: number | null = null,
): Promise<PreviewsResponse> {
  const settings = readPreviewSettings(app.settings?.previews);
  // A deploy's error may name the app's server: not to someone who can't see it (32.11).
  const server = app.server_id
    ? await db
        .selectFrom("server")
        .select("name")
        .where("id", "=", app.server_id)
        .executeTakeFirst()
    : undefined;
  const redact = (text: string | null): string | null =>
    text === null ? null : actor.access.serverText(app.server_id, server?.name ?? null, text);
  const unique = await db
    .selectFrom("pull_request_preview as p")
    .selectAll("p")
    .select((eb) =>
      eb
        .selectFrom("hostname as h")
        .select("h.host")
        .whereRef("h.service_id", "=", "p.service_id")
        .orderBy("h.created_at")
        .limit(1)
        .as("host"),
    )
    .where("p.app_id", "=", app.id)
    .orderBy("p.opened_at")
    .execute();
  const serviceIds = unique.flatMap((row) => (row.service_id ? [row.service_id] : []));
  const last = new Map<string, PreviewView["lastDeployment"]>();
  // Each preview's own screenshot (spec 43), seen by whoever sees its app.
  const screenshots = await screenshotsOf(db, serviceIds);
  if (serviceIds.length > 0) {
    const deployments = await db
      .selectFrom("deployment")
      .select(["id", "service_id", "status", "created_at", "started_at", "finished_at", "error"])
      .where("service_id", "in", serviceIds)
      .orderBy("created_at", "desc")
      .execute();
    for (const d of deployments) {
      if (!d.service_id || last.has(d.service_id)) continue;
      last.set(d.service_id, {
        id: d.id,
        status: d.status,
        createdAt: iso(d.created_at) as string,
        startedAt: iso(d.started_at),
        finishedAt: iso(d.finished_at),
        error: redact(d.error),
      });
    }
  }
  let waiting = 0;
  const view = (row: (typeof unique)[number]): PreviewView => {
    const open = row.closed_at === null;
    return {
      number: row.number,
      title: row.title,
      state: row.state,
      note: redact(row.note),
      headBranch: row.head_branch,
      baseBranch: row.base_branch,
      commit: row.head_commit,
      author: row.author,
      url: row.url,
      fromFork: row.from_fork,
      hostname: row.host ?? null,
      serviceId: row.service_id,
      openedAt: iso(row.opened_at) as string,
      updatedAt: iso(row.updated_at) as string,
      closedAt: iso(row.closed_at),
      place: open && row.state === "waiting" ? ++waiting : null,
      lastDeployment: row.service_id ? (last.get(row.service_id) ?? null) : null,
      screenshot: row.service_id ? (screenshots.get(row.service_id) ?? null) : null,
    };
  };
  const all = unique.map(view);
  const reason = previewsUnavailable(app);
  return {
    settings,
    appBranch: providerSourceOf(app.settings)?.branch ?? null,
    available: reason === null,
    reason,
    canManage,
    notice,
    open: all.filter((p) => p.closedAt === null),
    closed: all
      .filter((p) => p.closedAt !== null)
      .sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""))
      .filter((p, index) => index < CLOSED_SHOWN || p.number === include),
  };
}

export async function appToManage(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
): Promise<ServiceRow> {
  const row = await serviceForAction(services, actor, serviceId, "service.deploy");
  const reason = previewsUnavailable(row);
  if (reason) throw new AppError("conflict", reason);
  return row;
}

/** An app whose previews this person may remove: deploy rights, whatever its source is now. */
export async function appToRemoveFrom(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
): Promise<ServiceRow> {
  const row = await serviceForAction(services, actor, serviceId, "service.deploy");
  if (row.kind !== "application") {
    throw new AppError("conflict", "Only applications have pull request previews.");
  }
  return row;
}

async function freshRow(services: ControlServices, id: string): Promise<ServiceRow> {
  return (await services.db
    .selectFrom("service as s")
    .select(SERVICE_COLUMNS)
    .where("s.id", "=", id)
    .executeTakeFirstOrThrow()) as ServiceRow;
}

function numberParam(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new AppError("not_found", "This pull request has no preview.");
  }
  return number;
}

/** Saves an app's preview settings (the console and the Agent): people who can deploy it. */
export async function savePreviewSettings(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
  input: z.output<typeof previewSettingsRequestSchema>,
): Promise<PreviewsResponse> {
  const row = await appToManage(services, actor, serviceId);
  const wasOn = readPreviewSettings(row.settings?.previews).enabled;
  const previews = {
    enabled: input.enabled,
    baseBranches: [...new Set(input.baseBranches)],
    limit: input.limit,
    forks: input.forks,
    notShared: [...new Set(input.notShared)],
  };
  const saved = (await services.db
    .updateTable("service")
    .set({
      settings: JSON.stringify({ ...(row.settings ?? {}), previews }),
      updated_at: new Date(),
    })
    .where("id", "=", row.id)
    .returningAll()
    .executeTakeFirstOrThrow()) as ServiceRow;
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "service.previews-changed",
    workspaceId: actor.workspace.id,
    target: { kind: "service", id: row.id },
    details: previews,
  });
  // On GitLab, Gitea and Bitbucket the app's webhook must send pull requests too: looked at as
  // previews turn on, not at every save, so a webhook is never registered again and again.
  const notice =
    previews.enabled && !wasOn ? await pullRequestHookNote(services, actor, saved) : null;
  await reconcilePreviews(services, row.id);
  return previewsOf(services.db, saved, actor, true, notice);
}

export function previewRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/services/:serviceId/previews", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const row = await serviceForAction(services, actor, c.req.param("serviceId"), "service.see");
    const canManage = actor.access.can("service.deploy", serviceTarget(row));
    // ?number=42: that pull request too, however long ago it closed.
    const asked = Number(c.req.query("number"));
    const include = Number.isSafeInteger(asked) && asked > 0 ? asked : null;
    return c.json(await previewsOf(services.db, row, actor, canManage, null, include));
  });

  // Turning previews on or off and their settings: people who can deploy the app (33.1).
  app.put("/services/:serviceId/previews", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, previewSettingsRequestSchema);
    return c.json(await savePreviewSettings(services, actor, c.req.param("serviceId"), input));
  });

  app.post("/services/:serviceId/previews/:number/redeploy", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const row = await appToManage(services, actor, c.req.param("serviceId"));
    const number = numberParam(c.req.param("number"));
    await redeployPreview(services, row.id, number);
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "service.preview-redeployed",
      workspaceId: actor.workspace.id,
      target: { kind: "service", id: row.id },
      details: { number },
    });
    return c.json(await previewsOf(services.db, await freshRow(services, row.id), actor, true));
  });

  app.post("/services/:serviceId/previews/:number/remove", async (c) => {
    const actor = await workspaceActorFor(c, services);
    // Removing needs deploy rights only: also after the app lost its connected repository.
    const row = await appToRemoveFrom(services, actor, c.req.param("serviceId"));
    const number = numberParam(c.req.param("number"));
    await removePreview(services, row.id, number);
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "service.preview-removed",
      workspaceId: actor.workspace.id,
      target: { kind: "service", id: row.id },
      details: { number },
    });
    return c.json(await previewsOf(services.db, await freshRow(services, row.id), actor, true));
  });

  return app;
}
