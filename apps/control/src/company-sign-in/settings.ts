import { AppError, SESSION_LENGTH_CHOICES } from "@nearzero/shared";
import { sql } from "kysely";
import { recordAudit } from "../audit/audit.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { displayName } from "../identity/names.ts";
import { sessionIdleHours } from "../identity/sessions.ts";
import type { ControlServices } from "../services.ts";

/**
 * Settings → Sign-in & security (spec 49.2): who has two-factor on and whether the workspace
 * requires it, and how long people stay signed in on this server. Single sign-on and SCIM are in
 * sso/ and scim/.
 */

export interface TwoFactorCoverage {
  required: boolean;
  /** Members who use two-factor, or sign in with the workspace's single sign-on. */
  covered: number;
  total: number;
  /** Members who would have to turn it on, by name. */
  without: { id: string; name: string; email: string; isYou: boolean }[];
  /** Whether the person asking may turn the rule on: they use it themselves. */
  youAreCovered: boolean;
}

export async function twoFactorCoverage(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<TwoFactorCoverage> {
  await actor.access.require("security.manage");
  const { db } = services;
  const [workspace, people] = await Promise.all([
    db
      .selectFrom("workspace")
      .select("require_two_factor")
      .where("id", "=", actor.workspace.id)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("membership as m")
      .innerJoin("person as p", "p.id", "m.person_id")
      .select([
        "p.id",
        "p.email",
        "p.first_name",
        "p.last_name",
        sql<boolean>`exists (select 1 from two_factor t where t.person_id = p.id and t.enabled_at is not null)`.as(
          "two_factor",
        ),
        sql<boolean>`exists (
          select 1 from sso_identity i
          join sso_connection c on c.id = i.connection_id and c.enabled
          where i.person_id = p.id and (c.workspace_id = m.workspace_id or p.password_hash is null)
        )`.as("sso"),
      ])
      .where("m.workspace_id", "=", actor.workspace.id)
      .orderBy("m.created_at")
      .execute(),
  ]);
  const without = people.filter((person) => !person.two_factor && !person.sso);
  return {
    required: workspace.require_two_factor,
    covered: people.length - without.length,
    total: people.length,
    without: without.map((person) => ({
      id: person.id,
      name: displayName(person),
      email: person.email,
      isYou: person.id === actor.personId,
    })),
    youAreCovered: !without.some((person) => person.id === actor.personId),
  };
}

export async function setTwoFactorRequired(
  services: ControlServices,
  actor: WorkspaceActor,
  required: boolean,
): Promise<TwoFactorCoverage> {
  await actor.access.require("security.manage");
  const before = await twoFactorCoverage(services, actor);
  if (before.required === required) return before;
  if (required && !before.youAreCovered) {
    throw new AppError(
      "conflict",
      "Turn on two-factor for your own account first, in Profile. Then require it for everyone.",
    );
  }
  await services.db
    .updateTable("workspace")
    .set({ require_two_factor: required, updated_at: new Date() })
    .where("id", "=", actor.workspace.id)
    .execute();
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: required ? "security.two-factor-required" : "security.two-factor-optional",
    workspaceId: actor.workspace.id,
    target: { kind: "workspace", id: actor.workspace.id },
    details: required ? { withoutTwoFactor: before.without.length } : {},
  });
  return { ...before, required };
}

/** Changes how long a session lasts without activity, for every open session at once. */
export async function setSessionLength(
  services: ControlServices,
  actor: WorkspaceActor,
  hours: number,
): Promise<{ hours: number; ended: number }> {
  await actor.access.require("install-security.manage");
  const { db } = services;
  const choice = SESSION_LENGTH_CHOICES.find((item) => item.hours === hours);
  if (!choice) {
    throw new AppError("invalid_request", "Choose 12 hours, 1 day, 7 days or 30 days.", {
      fields: { hours: "Choose 12 hours, 1 day, 7 days or 30 days." },
    });
  }
  const before = await sessionIdleHours(db);
  if (before === hours) return { hours, ended: 0 };
  const ended = await db.transaction().execute(async (trx) => {
    await trx.updateTable("install_state").set({ session_idle_hours: hours }).execute();
    await trx
      .updateTable("person_session")
      .set({ expires_at: sql<Date>`last_used_at + make_interval(hours => ${hours}::integer)` })
      .where("expires_at", ">", sql<Date>`now()`)
      // The person changing it is here now, whenever their session was last renewed.
      .where("id", "!=", actor.sessionId)
      .execute();
    const gone = await trx
      .deleteFrom("person_session")
      .where("expires_at", "<=", sql<Date>`now()`)
      .executeTakeFirst();
    return Number(gone.numDeletedRows);
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "security.session-length-changed",
    workspaceId: actor.workspace.id,
    details: { label: choice.label, fromHours: before, toHours: hours, sessionsEnded: ended },
  });
  return { hours, ended };
}
