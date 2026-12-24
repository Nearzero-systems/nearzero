import { AppError, type Role } from "@nearzero/shared";
import type { Context } from "hono";
import { loadGrants, WorkspaceAccess } from "../access/grants.ts";
import type { AuditActor } from "../audit/audit.ts";
import { requireSession, type SessionContext } from "../identity/sessions.ts";
import { missingSecurityStep, requireSignInRules } from "../identity/sign-in-rules.ts";
import type { ControlServices } from "../services.ts";
import {
  firstWorkspaceId,
  isInstanceAdmin,
  membershipRole,
  resolveActiveWorkspace,
  type WorkspaceSummary,
  workspaceMayUseHost,
} from "../workspaces/workspaces.ts";
import { clientInfo } from "./client.ts";
import type { AppEnv } from "./context.ts";

/**
 * Who is making a request: the signed-in person and, for workspace endpoints, their active
 * workspace, role and access. Every workspace endpoint acts on the active workspace only
 * (spec 22.4, rule 1).
 */

export interface Actor {
  personId: string;
  email: string;
  sessionId: string;
  clientAddress: string;
  secure: boolean;
  userAgent: string | null;
  /** Set when the Agent acts for this person: area audit records then name the Agent (spec 19.6). */
  viaAgent?: { sessionId: string; turnId: string };
}

export interface WorkspaceActor extends Actor {
  workspace: WorkspaceSummary;
  role: Role;
  isInstanceAdmin: boolean;
  access: WorkspaceAccess;
}

export async function actorFor(c: Context<AppEnv>, services: ControlServices): Promise<Actor> {
  const session = requireSession(c);
  const person = await services.db
    .selectFrom("person")
    .select(["email"])
    .where("id", "=", session.personId)
    .executeTakeFirst();
  if (!person) {
    throw new AppError("unauthenticated", "Your session has ended. Sign in again to continue.");
  }
  const client = clientInfo(c, services.trustedProxies);
  return {
    personId: session.personId,
    email: person.email,
    sessionId: session.id,
    clientAddress: client.address,
    secure: client.secure,
    userAgent: c.req.header("user-agent") ?? null,
  };
}

export async function workspaceActorFor(
  c: Context<AppEnv>,
  services: ControlServices,
): Promise<WorkspaceActor> {
  const actor = await actorFor(c, services);
  const session = requireSession(c);
  const workspace = await resolveActiveWorkspace(services.db, {
    id: session.id,
    personId: session.personId,
    activeWorkspaceId: session.activeWorkspaceId,
  });
  if (!workspace) {
    throw new AppError(
      "not_found",
      "You don't belong to any workspace. Ask a workspace owner to invite you.",
    );
  }
  // Two-factor and single sign-on, where the workspace asks for them (spec 49.3).
  await requireSignInRules(services.db, workspace, session);
  const [instanceAdmin, hostAllowed] = await Promise.all([
    administersInstall(services, session, workspace),
    workspaceMayUseHost(services.db, workspace.id),
  ]);
  const grants = await loadGrants(services.db, {
    personId: actor.personId,
    workspaceId: workspace.id,
    role: workspace.role,
    isInstanceAdmin: instanceAdmin,
    hostAllowed,
  });
  const access = new WorkspaceAccess(services.db, services.objects, grants);
  // Error messages are written for anyone: servers this person can't see are taken out (32.11).
  c.set("access", access);
  return {
    ...actor,
    workspace,
    role: workspace.role,
    isInstanceAdmin: instanceAdmin,
    access,
  };
}

/**
 * Whether the person administers the install in this request. That comes from their role in the
 * first workspace, so its sign-in rules hold for it in every other workspace too: switching to a
 * workspace that asks for less never keeps the server's controls (spec 49.3).
 */
async function administersInstall(
  services: ControlServices,
  session: SessionContext,
  workspace: WorkspaceSummary,
): Promise<boolean> {
  const { db } = services;
  if (!(await isInstanceAdmin(db, session.personId))) return false;
  if (workspace.first) return true;
  const first = await firstWorkspaceId(db);
  const role = first ? await membershipRole(db, first, session.personId) : null;
  if (!first || !role) return true;
  return (await missingSecurityStep(db, { id: first, name: "", role }, session)) === null;
}

export function auditActor(actor: Actor): AuditActor {
  return {
    kind: actor.viaAgent ? "agent" : "person",
    personId: actor.personId,
    label: actor.email,
    clientAddress: actor.clientAddress,
  };
}
