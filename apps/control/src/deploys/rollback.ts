import {
  AppError,
  isDatabaseKind,
  ROLLBACK_NO_DATABASES,
  ROLLBACK_ONLY_PREVIOUS,
  rollbackTitle,
} from "@nearzero/shared";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { hostDeployPrecheck } from "../service-runtime/host-mounts.ts";
import { serviceForAction } from "../service-runtime/runtime.ts";
import type { ControlServices } from "../services.ts";
import { requestDeploy } from "./queue.ts";
import {
  type DeploymentRow,
  type DeploymentView,
  deploymentView,
  rollbackable,
  rollbackTargets,
  visibleDeployment,
} from "./records.ts";

/**
 * Rollbacks (spec 33.2, 33.2a): "Redeploy this version" on an earlier successful deployment of an
 * app or a Compose service. A rollback is a deployment of its own with the trigger "rollback",
 * through the deploy queue like a manual deploy: it copies its target's source, commit and tag,
 * and keeps the service's variables and settings of today. The pipeline reuses the target's
 * image when it is still on the server (deploys/pipeline.ts). Once a rollback is live, push
 * deploys pause until a manual deploy, Resume or a later rollback (queue.ts).
 *
 * The console's button and the Agent's rollback_service both go through requestRollback.
 */

export interface RollbackStarted {
  deployment: DeploymentView;
  replaced: boolean;
  waiting: boolean;
  message: string;
}

/** Asks for a rollback to an earlier deployment, as the person; see the module's comment. */
export async function requestRollback(
  services: ControlServices,
  actor: WorkspaceActor,
  deploymentId: string,
): Promise<RollbackStarted> {
  const { db } = services;
  const target = await visibleDeployment(db, actor, deploymentId);
  if (isDatabaseKind(target.service_kind)) throw new AppError("conflict", ROLLBACK_NO_DATABASES);
  if (!rollbackable(target) || !target.service_id) {
    throw new AppError("conflict", ROLLBACK_ONLY_PREVIOUS);
  }
  if (target.preview_of) {
    throw new AppError(
      "conflict",
      "A pull request preview has no earlier versions to go back to. Push to the pull request instead.",
    );
  }
  const service = await serviceForAction(services, actor, target.service_id, "service.deploy");
  // The Nearzero host: the workspace must still be allowed there, and an app's bind mounts must
  // be approved for this person (spec 24 G3), as for any deploy.
  await hostDeployPrecheck(services, actor, service);
  const result = await requestDeploy(db, {
    serviceId: service.id,
    workspaceId: actor.workspace.id,
    trigger: "rollback",
    requestedBy: actor.personId,
    title: rollbackTitle({
      commit: target.commit_hash,
      imageDigest: target.image_digest,
      at: target.finished_at ?? target.created_at,
    }),
    commit: target.commit_hash,
    tag: target.requested_tag,
    rollbackOf: target.id,
    source: target.source ?? {},
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "service.rollback-requested",
    workspaceId: actor.workspace.id,
    target: { kind: "service", id: service.id },
    details: {
      deploymentId: result.deployment.id,
      rollbackOf: target.id,
      replaced: result.replaced,
    },
  });
  const targets = await rollbackTargets(db, [result.deployment]);
  return {
    deployment: deploymentView(result.deployment, actor, await actor.access.textRedactor(), {
      targets,
    }),
    replaced: result.replaced,
    waiting: result.waiting,
    message: result.replaced
      ? "A deploy was already waiting; this rollback replaces it."
      : result.waiting
        ? "Rollback queued. It starts when the running deploy ends."
        : "Rollback started",
  };
}

/**
 * Resume push deploys (33.2a): needs configure rights, like turning autodeploy on; recorded in
 * the audit log. Resuming pushes that aren't paused changes nothing and records nothing.
 */
export async function resumePushDeploys(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
): Promise<{ resumed: boolean; message: string }> {
  const { db } = services;
  const service = await serviceForAction(services, actor, serviceId, "service.configure");
  const cleared = await db
    .updateTable("service")
    .set({ push_paused_by: null })
    .where("id", "=", service.id)
    .where("push_paused_by", "is not", null)
    .returning("id")
    .executeTakeFirst();
  if (!cleared) {
    return { resumed: false, message: "Push deploys aren't paused." };
  }
  await recordAudit(db, services.log, auditActor(actor), {
    action: "service.push-deploys-resumed",
    workspaceId: actor.workspace.id,
    target: { kind: "service", id: service.id },
  });
  return { resumed: true, message: "Push deploys resumed. The next push deploys." };
}

/** The earlier deployment a rollback goes back to, with what the pipeline needs of it. */
export async function rollbackTargetOf(
  db: Db,
  deployment: Pick<DeploymentRow, "rollback_of" | "service_id">,
) {
  if (!deployment.rollback_of || !deployment.service_id) return null;
  const row = await db
    .selectFrom("deployment")
    .select([
      "id",
      "title",
      "commit_hash",
      "image",
      "image_digest",
      "builder",
      "framework",
      "source",
      "applied",
      "compose_files",
      "created_at",
      "finished_at",
    ])
    .where("id", "=", deployment.rollback_of)
    .where("service_id", "=", deployment.service_id)
    .executeTakeFirst();
  return row ?? null;
}
