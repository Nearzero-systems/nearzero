import { AppError, MEMBER_LIMIT, type Role, type StoppedThing } from "@nearzero/shared";
import { sql } from "kysely";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { twoFactorResetNotice } from "../email/messages.ts";
import { addressMailRoute } from "../email/transport.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { setVouchedEmail } from "../identity/email-confirmation.ts";
import { displayName } from "../identity/names.ts";
import {
  avatarImageIds,
  createPerson,
  findPersonByEmail,
  getPerson,
  isDuplicateEmail,
  type PersonSummary,
  summarizePerson,
} from "../identity/people.ts";
import { confirmOwnPassword } from "../identity/profile.ts";
import { endOtherSessions } from "../identity/sessions.ts";
import { disableTwoFactor } from "../identity/two-factor.ts";
import type { ControlServices } from "../services.ts";
import { checkPolicyIds, MEMBER_LIMIT_REACHED, memberCount } from "./invitations.ts";
import { checkCustomRole } from "./roles.ts";
import { type PersonThing, stoppedView, thingsRunningFor } from "./stopped.ts";

/** The People tab (spec 04 4.7): the member list, role changes, removal and adding with a password. */

export interface MemberView {
  person: PersonSummary;
  role: Role;
  /** One of the workspace's own roles, for a member (spec 51.9). */
  customRole: { id: string; name: string } | null;
  joinedAt: string;
  isYou: boolean;
  /** Whether the account's address is confirmed (spec 04 4.6). */
  emailConfirmed: boolean;
  /** Whether the account uses two-factor; null for viewers who can't manage sign-in (spec 49.3). */
  twoFactor: boolean | null;
  /** For the note under each role: "Everything", the policy names, or "Only what's granted to them". */
  access: { everything: boolean; policies: { id: string; name: string }[]; direct: boolean };
  /**
   * What stops if they're removed (spec 32.28f): the notification channels and shared-volume
   * backup schedules that run for them, as the viewer may see them. Empty for viewers who can't
   * remove anyone.
   */
  stops: StoppedThing[];
}

export async function listMembers(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<MemberView[]> {
  await actor.access.require("members.see");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const [rows, attachments, direct] = await Promise.all([
    db
      .selectFrom("membership as m")
      .innerJoin("person as p", "p.id", "m.person_id")
      .leftJoin("workspace_role as r", "r.id", "m.custom_role_id")
      .selectAll("p")
      .select([
        "m.role",
        "r.id as custom_role_id",
        "r.name as custom_role_name",
        "m.created_at as joined_at",
        sql<boolean>`exists (select 1 from two_factor t where t.person_id = p.id and t.enabled_at is not null)`.as(
          "two_factor",
        ),
      ])
      .where("m.workspace_id", "=", workspaceId)
      .orderBy(sql`case m.role when 'owner' then 0 when 'admin' then 1 else 2 end`)
      .orderBy("m.created_at")
      .execute(),
    db
      .selectFrom("policy_attachment as a")
      .innerJoin("access_policy as pol", "pol.id", "a.policy_id")
      .select(["a.person_id", "pol.id", "pol.name"])
      .where("a.workspace_id", "=", workspaceId)
      .orderBy("pol.name")
      .execute(),
    db
      .selectFrom("member_access")
      .select("person_id")
      .where("workspace_id", "=", workspaceId)
      .execute(),
  ]);
  const images = await avatarImageIds(
    db,
    rows.map((row) => row.id),
  );
  const directIds = new Set(direct.map((row) => row.person_id));
  // What each one's removal would stop, for the removal dialog (32.28f).
  const stops = actor.access.can("members.manage")
    ? await thingsRunningFor(
        db,
        workspaceId,
        { personIds: rows.filter((row) => row.role !== "owner").map((row) => row.id) },
        actor.access,
      )
    : [];
  const seesTwoFactor = actor.access.can("security.manage");
  return rows.map((row) => {
    const everything = row.role !== "member";
    return {
      person: summarizePerson(row, images.has(row.id)),
      role: row.role,
      customRole:
        row.custom_role_id && row.custom_role_name
          ? { id: row.custom_role_id, name: row.custom_role_name }
          : null,
      joinedAt: row.joined_at.toISOString(),
      isYou: row.id === actor.personId,
      emailConfirmed: row.email_verified_at !== null,
      twoFactor: seesTwoFactor ? row.two_factor : null,
      access: {
        everything,
        policies: everything
          ? []
          : attachments
              .filter((item) => item.person_id === row.id)
              .map((item) => ({ id: item.id, name: item.name })),
        direct: !everything && directIds.has(row.id),
      },
      stops: stops.filter((thing) => thing.personId === row.id).map(stoppedThing),
    };
  });
}

function stoppedThing(thing: PersonThing): StoppedThing {
  return { kind: thing.kind, id: thing.id, name: thing.name, serviceId: thing.serviceId };
}

async function targetMembership(db: Db, workspaceId: string, personId: string) {
  const row = await db
    .selectFrom("membership as m")
    .innerJoin("person as p", "p.id", "m.person_id")
    .leftJoin("workspace_role as r", "r.id", "m.custom_role_id")
    .select(["m.role", "p.id", "p.email", "p.email_verified_at", "p.first_name", "p.last_name"])
    .select(["r.id as custom_role_id", "r.name as custom_role_name"])
    .where("m.workspace_id", "=", workspaceId)
    .where(sql<boolean>`m.person_id::text = ${personId}`)
    .executeTakeFirst();
  if (!row) {
    throw new AppError(
      "not_found",
      "This person isn't a member of this workspace any more. Reload the page.",
    );
  }
  return row;
}

/**
 * Owners change anyone but themselves; admins change only members (and may promote them).
 * The owner role is never given away (spec 04 4.7, spec 22.1).
 */
export async function changeRole(
  services: ControlServices,
  actor: WorkspaceActor,
  personId: string,
  role: "admin" | "member",
  customRoleId: string | null = null,
): Promise<void> {
  await actor.access.require("members.manage");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  if (personId === actor.personId) {
    throw new AppError("forbidden", "You cannot change your own role");
  }
  const target = await targetMembership(db, workspaceId, personId);
  if (target.role === "owner") throw new AppError("forbidden", "The owner role is nontransferable");
  if (actor.role === "admin" && target.role === "admin") {
    throw new AppError(
      "forbidden",
      "Only the workspace owner can change admin roles. Ask the owner to make this change.",
    );
  }
  if (target.role === role && target.custom_role_id === customRoleId) return;
  const customRole = await db.transaction().execute(async (trx) => {
    const given = await checkCustomRole(trx, workspaceId, customRoleId);
    await trx
      .updateTable("membership")
      .set({ role, custom_role_id: given?.id ?? null })
      .where("workspace_id", "=", workspaceId)
      .where("person_id", "=", target.id)
      .execute();
    if (role === "admin") {
      // Admins reach everything, so member-only grants would only linger unseen.
      await trx
        .deleteFrom("policy_attachment")
        .where("workspace_id", "=", workspaceId)
        .where("person_id", "=", target.id)
        .execute();
      await trx
        .deleteFrom("member_access")
        .where("workspace_id", "=", workspaceId)
        .where("person_id", "=", target.id)
        .execute();
    }
    return given;
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "member.role-changed",
    workspaceId,
    target: { kind: "person", id: target.id },
    details: {
      email: target.email,
      from: target.custom_role_name ?? target.role,
      to: customRole?.name ?? role,
    },
  });
}

/** Takes someone out of a workspace, with their policies and direct access. */
export async function endMembership(trx: Db, workspaceId: string, personId: string): Promise<void> {
  await trx
    .deleteFrom("membership")
    .where("workspace_id", "=", workspaceId)
    .where("person_id", "=", personId)
    .execute();
  await trx
    .updateTable("person")
    .set({ last_workspace_id: null })
    .where("id", "=", personId)
    .where("last_workspace_id", "=", workspaceId)
    .execute();
  await trx
    .updateTable("person_session")
    .set({ active_workspace_id: null })
    .where("person_id", "=", personId)
    .where("active_workspace_id", "=", workspaceId)
    .execute();
}

/**
 * Removes someone from the workspace; their account isn't deleted. Nobody removes the owner;
 * admins remove only members, never themselves (spec 04 4.7).
 */
export async function removeMember(
  services: ControlServices,
  actor: WorkspaceActor,
  personId: string,
): Promise<{ stopped: StoppedThing[] }> {
  await actor.access.require("members.manage");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const target = await targetMembership(db, workspaceId, personId);
  if (target.role === "owner") {
    throw new AppError("forbidden", "The workspace owner can't be removed.");
  }
  if (actor.role === "admin" && target.id === actor.personId) {
    throw new AppError(
      "forbidden",
      "Admins can't remove themselves from a workspace. Ask the owner to remove you.",
    );
  }
  if (actor.role === "admin" && target.role === "admin") {
    throw new AppError(
      "forbidden",
      "Admins can't remove other admins. Ask the workspace owner to do it.",
    );
  }
  // The channels and shared-volume schedules that run for them stop until someone takes them
  // over (32.23a, 32.28f): the removal says which, and its audit records them all.
  const stopping = await thingsRunningFor(db, workspaceId, { personIds: [target.id] });
  const shown = await thingsRunningFor(db, workspaceId, { personIds: [target.id] }, actor.access);
  await db.transaction().execute(async (trx) => {
    await endMembership(trx, workspaceId, target.id);
    // Whoever the provider names next for this address is matched afresh (spec 49.4).
    await trx
      .deleteFrom("sso_identity")
      .where("person_id", "=", target.id)
      .where("connection_id", "in", (eb) =>
        eb.selectFrom("sso_connection").select("id").where("workspace_id", "=", workspaceId),
      )
      .execute();
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "member.removed",
    workspaceId,
    target: { kind: "person", id: target.id },
    details: {
      email: target.email,
      role: target.custom_role_name ?? target.role,
      stopped: stopping.map(({ kind, id, name }) => ({ kind, id, name })),
    },
  });
  return { stopped: shown.map(stoppedThing) };
}

/**
 * The bell's notices (spec 32.28f): for owners and admins, the channels and shared-volume backup
 * schedules that stopped because their person left the workspace, until someone takes them over.
 * Nobody else gets any.
 */
export async function stoppedNotices(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<ReturnType<typeof stoppedView>[]> {
  if (actor.role !== "owner" && actor.role !== "admin") return [];
  return (await thingsRunningFor(services.db, actor.workspace.id, "left", actor.access)).map(
    stoppedView,
  );
}

/**
 * Whether the actor may set other members' addresses here (31a G1-02): instance administrators
 * who are owners or admins of this workspace, and only while the server can't send email.
 */
export function canSetMemberEmail(services: ControlServices, actor: WorkspaceActor): boolean {
  return actor.access.can("members.set-email") && addressMailRoute(services) === null;
}

export const EMAIL_SET_NEEDS_NO_EMAIL =
  "This server can send email, so people change their address from Profile and confirm it from the link sent to it.";

/**
 * Sets another member's email address on a server that can't send email (31a G1-02, the decision
 * in spec 31): an instance administrator vouches for it, so it counts as confirmed, the change is
 * audited and the account's sessions end. With email set up, a new address counts only once its
 * link is opened, so this is refused. The role rules match changing a role: owners change anyone
 * else, admins only members.
 */
export async function setMemberEmail(
  services: ControlServices,
  actor: WorkspaceActor,
  personId: string,
  email: string,
): Promise<{ member: MemberView; changed: boolean; sessionsEnded: number }> {
  await actor.access.require("members.set-email");
  if (addressMailRoute(services)) throw new AppError("conflict", EMAIL_SET_NEEDS_NO_EMAIL);
  const { db } = services;
  const workspaceId = actor.workspace.id;
  if (personId === actor.personId) {
    throw new AppError(
      "forbidden",
      "You can't change your own address here. Run sudo nearzero set-email on the server, or ask another Nearzero administrator.",
    );
  }
  const target = await targetMembership(db, workspaceId, personId);
  if (target.role === "owner") {
    throw new AppError(
      "forbidden",
      "The workspace owner's address can't be changed here. They can run sudo nearzero set-email on the server.",
    );
  }
  if (target.email === email && target.email_verified_at !== null) {
    throw new AppError("invalid_request", "That is already their email address.", {
      fields: { email: "That is already their email address." },
    });
  }
  if (actor.role === "admin" && target.role === "admin") {
    throw new AppError(
      "forbidden",
      "Only the workspace owner can change an admin's email address. Ask the owner to make this change.",
    );
  }
  const result = await setVouchedEmail(services, target.id, email, {
    actor: auditActor(actor),
    workspaceId,
  });
  const member = (await listMembers(services, actor)).find((item) => item.person.id === target.id);
  if (!member) throw new Error("The member could not be read back.");
  return { member, changed: result.changed, sessionsEnded: result.sessionsEnded };
}

/**
 * Turns another member's two-factor sign-in off (spec 49.3), for someone who lost their phone and
 * their backup codes: an instance administrator with the reach of changing a role, after their
 * own password. The account's sessions end and the person is told by email when the install can
 * send it.
 */
export async function resetMemberTwoFactor(
  services: ControlServices,
  actor: WorkspaceActor,
  personId: string,
  password: string | undefined,
): Promise<{ email: string; name: string; sessionsEnded: number }> {
  await actor.access.require("members.reset-two-factor");
  const { db, log } = services;
  const workspaceId = actor.workspace.id;
  if (personId === actor.personId) {
    throw new AppError("forbidden", "Turn your own two-factor sign-in off in Profile.");
  }
  const target = await targetMembership(db, workspaceId, personId);
  if (target.role === "owner") {
    throw new AppError(
      "forbidden",
      "The workspace owner's two-factor sign-in can't be reset here. They can run sudo nearzero reset-2fa on the server.",
    );
  }
  if (actor.role === "admin" && target.role === "admin") {
    throw new AppError(
      "forbidden",
      "Only the workspace owner can reset an admin's two-factor sign-in. Ask the owner to do it.",
    );
  }
  const name = displayName(target);
  await confirmOwnPassword(services, actor.personId, password);
  if (!(await disableTwoFactor(db, target.id))) {
    throw new AppError("conflict", `${name} doesn't have two-factor sign-in on.`);
  }
  const sessionsEnded = await endOtherSessions(db, target.id, null);
  await recordAudit(db, log, auditActor(actor), {
    action: "person.two-factor-reset",
    workspaceId,
    target: { kind: "person", id: target.id },
    details: { email: target.email, sessionsEnded },
  });
  const route = addressMailRoute(services);
  if (route) {
    const by = await getPerson(db, actor.personId);
    void route
      .send(twoFactorResetNotice({ to: target.email, by: displayName(by) }))
      .then((result) => {
        if (!result.sent) log.warn("two-factor reset notice not sent", { reason: result.reason });
      })
      .catch((error: unknown) => log.warn("two-factor reset notice not sent", { error }));
  }
  return { email: target.email, name, sessionsEnded };
}

export interface AddWithPasswordInput {
  email: string;
  role: "admin" | "member";
  customRoleId?: string | null;
  policyIds: string[];
  password: string;
}

/**
 * Creates an account with a password an administrator chose (spec 04 4.7): only owners and
 * admins of this workspace who are instance administrators, and only on a workspace with a real
 * name. The person finishes their profile on first sign-in.
 */
export async function addWithPassword(
  services: ControlServices,
  actor: WorkspaceActor,
  input: AddWithPasswordInput,
): Promise<{ member: MemberView; signIn: { address: string | null; email: string } }> {
  await actor.access.require("members.add-with-password");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  if (actor.workspace.personal) {
    throw new AppError(
      "conflict",
      "Give this workspace its own name before adding people with a password.",
    );
  }
  if (await findPersonByEmail(db, input.email)) {
    throw new AppError(
      "conflict",
      `${input.email} already has an account on this server. Send an invitation instead, so they can accept it.`,
      { fields: { email: "This email already has an account on this server." } },
    );
  }
  const policyIds = await checkPolicyIds(db, workspaceId, input.role, input.policyIds);
  if ((await memberCount(db, workspaceId)) >= MEMBER_LIMIT) {
    throw new AppError("conflict", MEMBER_LIMIT_REACHED);
  }
  const passwordHash = await services.passwords.hash(input.password);
  const alreadyHasAccount = new AppError(
    "conflict",
    `${input.email} already has an account on this server. Send an invitation instead, so they can accept it.`,
    { fields: { email: "This email already has an account on this server." } },
  );
  // Two adds of the same address at once: the second gets the same answer as a later one (B1-65).
  const { personId, customRole } = await db
    .transaction()
    .execute(async (trx) => {
      const given = await checkCustomRole(trx, workspaceId, input.customRoleId);
      const created = await createPerson(trx, {
        email: input.email,
        passwordHash,
        // An instance administrator vouches for the address.
        emailVerified: true,
        onboardingStep: "name",
      });
      await trx
        .insertInto("membership")
        .values({
          workspace_id: workspaceId,
          person_id: created.personId,
          role: input.role,
          custom_role_id: given?.id ?? null,
        })
        .execute();
      await trx
        .updateTable("person")
        .set({ last_workspace_id: workspaceId })
        .where("id", "=", created.personId)
        .execute();
      if (policyIds.length > 0) {
        await trx
          .insertInto("policy_attachment")
          .values(
            policyIds.map((policyId) => ({
              policy_id: policyId,
              workspace_id: workspaceId,
              person_id: created.personId,
              attached_by: actor.personId,
            })),
          )
          .execute();
      }
      return { personId: created.personId, customRole: given };
    })
    .catch((error: unknown) => {
      if (isDuplicateEmail(error)) throw alreadyHasAccount;
      throw error;
    });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "member.added-with-password",
    workspaceId,
    target: { kind: "person", id: personId },
    details: { email: input.email, role: customRole?.name ?? input.role, policyIds },
  });
  const member = (await listMembers(services, actor)).find((item) => item.person.id === personId);
  if (!member) throw new Error("The new member could not be read back.");
  return { member, signIn: { address: services.consoleUrl(), email: input.email } };
}
