import { AppError, type Role } from "@nearzero/shared";
import { sql } from "kysely";
import type { Db } from "../db/database.ts";
import type { SessionContext } from "./sessions.ts";

/**
 * What a workspace asks of the people in it before it lets them work there (spec 49.3, 49.4):
 * two-factor sign-in, single sign-on, or both. The one place that decides, for the request check
 * (http/actor.ts), the console's /secure-account page and Profile.
 *
 * - Two-factor: the account has it on, or the session came through single sign-on, where the
 *   identity provider asks for its own second factor.
 * - Single sign-on: the session came through this workspace's own connection. The owner may
 *   always use a password, so a broken identity provider never locks a company out.
 */

export type SecurityStep =
  | { kind: "two-factor"; workspaceId: string; workspaceName: string }
  | {
      kind: "sso";
      workspaceId: string;
      workspaceName: string;
      connection: { id: string; name: string };
    };

export type SignInFacts = Pick<SessionContext, "personId" | "signedInWith" | "ssoConnectionId">;

export async function missingSecurityStep(
  db: Db,
  workspace: { id: string; name: string; role: Role },
  session: SignInFacts,
): Promise<SecurityStep | null> {
  const row = await db
    .selectFrom("workspace as w")
    .leftJoin("sso_connection as c", (join) =>
      join.onRef("c.workspace_id", "=", "w.id").on("c.enabled", "=", true),
    )
    .select([
      "w.require_two_factor",
      "w.require_sso",
      "c.id as connection_id",
      "c.name as connection_name",
      sql<boolean>`exists (select 1 from two_factor t where t.person_id = ${session.personId}::uuid and t.enabled_at is not null)`.as(
        "has_two_factor",
      ),
      // A session of a connection that was turned off since no longer counts.
      sql<boolean>`exists (select 1 from sso_connection s where s.id = ${session.ssoConnectionId}::uuid and s.enabled)`.as(
        "through_sso",
      ),
    ])
    .where("w.id", "=", workspace.id)
    .executeTakeFirst();
  if (!row) return null;
  const throughSso = session.signedInWith === "sso" && row.through_sso;
  if (row.require_sso && workspace.role !== "owner" && row.connection_id && row.connection_name) {
    if (!throughSso || session.ssoConnectionId !== row.connection_id) {
      return {
        kind: "sso",
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        connection: { id: row.connection_id, name: row.connection_name },
      };
    }
  }
  if (row.require_two_factor && !throughSso && !row.has_two_factor) {
    return { kind: "two-factor", workspaceId: workspace.id, workspaceName: workspace.name };
  }
  return null;
}

export function securityStepMessage(step: SecurityStep): string {
  return step.kind === "two-factor"
    ? `${step.workspaceName} requires two-factor sign-in. Turn it on for your account to continue.`
    : `${step.workspaceName} requires single sign-on. Sign in with ${step.connection.name} to continue.`;
}

/** Refuses a request until the workspace's sign-in rules are met. */
export async function requireSignInRules(
  db: Db,
  workspace: { id: string; name: string; role: Role },
  session: SignInFacts,
): Promise<void> {
  const step = await missingSecurityStep(db, workspace, session);
  if (step) throw new AppError("sign_in_step_required", securityStepMessage(step));
}

/** The workspaces of a person that require two-factor, by name. */
export async function workspacesRequiringTwoFactor(db: Db, personId: string): Promise<string[]> {
  const rows = await db
    .selectFrom("membership as m")
    .innerJoin("workspace as w", "w.id", "m.workspace_id")
    .select("w.name")
    .where("m.person_id", "=", personId)
    .where("w.require_two_factor", "=", true)
    .orderBy("w.name")
    .execute();
  return rows.map((row) => row.name);
}
