import { AppError } from "@nearzero/shared";
import { sql } from "kysely";
import type { Db } from "../../db/database.ts";
import {
  createPerson,
  findPersonByEmail,
  hasRealName,
  type PersonRow,
} from "../../identity/people.ts";
import { endOtherSessions } from "../../identity/sessions.ts";
import {
  addMembership,
  findInvitationForPerson,
  joinFromInvitation,
} from "../../members/invitations.ts";
import type { ConnectionRow } from "./connections.ts";
import { domainOf, type SignInIdentity, SsoRefused } from "./facts.ts";

/**
 * Whose account a provider's person is (spec 49.4). The subject decides once it is known; the
 * first time, the address does, and only at the connection's own domains. SCIM adds people by
 * the same rules (49.6).
 */

export interface Admitted {
  personId: string;
  /** The role someone who wasn't in the workspace joined with: a built-in key or a role's name. */
  joinedAs: string | null;
  created: boolean;
}

/** One at a time for each connection, so two first sign-ins can't both make an account. */
export async function lockConnection(trx: Db, connectionId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`sso:${connectionId}`}, 0))`.execute(
    trx,
  );
}

export function checkDomain(connection: ConnectionRow, email: string): void {
  if (connection.domains.includes(domainOf(email))) return;
  throw new SsoRefused("domain", `${email} isn't at ${connection.domains.join(" or ")}.`);
}

/** The role and access policies new people start with, on someone who isn't in the workspace. */
export async function joinWithStartingAccess(
  trx: Db,
  connection: ConnectionRow,
  personId: string,
): Promise<boolean> {
  const { workspaceId, newRole, newCustomRole } = connection;
  const added = await addMembership(trx, workspaceId, personId, newRole, newCustomRole?.id);
  if (added && connection.newRole === "member") {
    await sql`
      insert into policy_attachment (policy_id, workspace_id, person_id, attached_by)
      select p.policy_id, p.workspace_id, ${personId}::uuid, ${connection.createdBy}::uuid
      from sso_connection_policy p
      where p.connection_id = ${connection.id}::uuid
      on conflict do nothing
    `.execute(trx);
  }
  return added;
}

/** A pending invitation to the workspace for this address, which joining accepts. */
async function invitationFor(trx: Db, workspaceId: string, email: string) {
  const row = await trx
    .selectFrom("invitation")
    .select("id")
    .where("workspace_id", "=", workspaceId)
    .where("email", "=", email)
    .where("status", "=", "pending")
    .where("expires_at", ">", sql<Date>`now()`)
    .executeTakeFirst();
  return row ? findInvitationForPerson(trx, row.id, email) : null;
}

/**
 * Finds or makes the account for an address and puts it in the workspace. `addPeople` false
 * admits only members and people who are invited; null means the address belongs to nobody who
 * may come in.
 */
export async function admit(
  trx: Db,
  connection: ConnectionRow,
  who: Pick<SignInIdentity, "email" | "firstName" | "lastName">,
  addPeople: boolean,
): Promise<Admitted | null> {
  const existing = await findPersonByEmail(trx, who.email);
  const member = existing
    ? await trx
        .selectFrom("membership")
        .select("role")
        .where("workspace_id", "=", connection.workspaceId)
        .where("person_id", "=", existing.id)
        .executeTakeFirst()
    : undefined;
  if (existing && member) return { personId: existing.id, joinedAs: null, created: false };
  const invitation = await invitationFor(trx, connection.workspaceId, who.email);
  if (!invitation && !addPeople) return null;

  const personId = existing ? existing.id : await makeAccount(trx, who);
  if (existing) await claimAccount(trx, existing, who);
  try {
    if (invitation) await joinFromInvitation(trx, invitation, personId);
    else await joinWithStartingAccess(trx, connection, personId);
  } catch (error) {
    if (error instanceof AppError) throw new SsoRefused("full", error.message);
    throw error;
  }
  await trx
    .updateTable("person")
    .set({ last_workspace_id: connection.workspaceId })
    .where("id", "=", personId)
    .execute();
  const joinedAs = invitation
    ? (invitation.customRole?.name ?? invitation.role)
    : (connection.newCustomRole?.name ?? connection.newRole);
  return { personId, joinedAs, created: !existing };
}

/** An account without a password: the provider confirmed the address and signs the person in. */
async function makeAccount(
  trx: Db,
  who: Pick<SignInIdentity, "email" | "firstName" | "lastName">,
): Promise<string> {
  const { personId } = await createPerson(trx, {
    email: who.email,
    passwordHash: null,
    emailVerified: true,
    firstName: who.firstName,
    lastName: who.lastName,
    onboardingStep: who.firstName ? null : "name",
  });
  return personId;
}

/**
 * The first time a provider vouches for an existing account: a missing name is filled in, and an
 * account whose address nobody ever confirmed is handed over whole. Whoever made it may not be
 * its owner, so its password, two-factor and sessions go.
 */
async function claimAccount(
  trx: Db,
  person: PersonRow,
  who: Pick<SignInIdentity, "firstName" | "lastName">,
): Promise<void> {
  if (who.firstName && !hasRealName(person)) {
    await trx
      .updateTable("person")
      .set({ first_name: who.firstName, last_name: who.lastName, updated_at: new Date() })
      .where("id", "=", person.id)
      .execute();
  }
  if (person.email_verified_at) return;
  await trx
    .updateTable("person")
    .set({ email_verified_at: new Date(), password_hash: null, updated_at: new Date() })
    .where("id", "=", person.id)
    .execute();
  await trx.deleteFrom("two_factor").where("person_id", "=", person.id).execute();
  await endOtherSessions(trx, person.id, null);
}

/** The account a checked sign-in belongs to. Throws SsoRefused with why nobody comes in. */
export async function resolvePerson(
  trx: Db,
  connection: ConnectionRow,
  identity: SignInIdentity,
): Promise<Admitted> {
  await lockConnection(trx, connection.id);
  checkDomain(connection, identity.email);
  const known = await trx
    .selectFrom("sso_identity as i")
    .innerJoin("person as p", "p.id", "i.person_id")
    .select(["p.id", "p.email"])
    .where("i.connection_id", "=", connection.id)
    .where("i.subject", "=", identity.subject)
    .executeTakeFirst();

  // The account's own address finds the rest, since the one at the provider may have changed.
  const email = known?.email ?? identity.email;
  const found = known ? undefined : await findPersonByEmail(trx, email);
  const person = known ?? found;
  // Someone SCIM manages comes back only when SCIM, or an invitation, brings them back.
  const managed = person
    ? await trx
        .selectFrom("scim_user")
        .select("id")
        .where("connection_id", "=", connection.id)
        .where("person_id", "=", person.id)
        .executeTakeFirst()
    : undefined;
  if (!known && person) {
    const other = await trx
      .selectFrom("sso_identity")
      .select("subject")
      .where("connection_id", "=", connection.id)
      .where("person_id", "=", person.id)
      .executeTakeFirst();
    if (other) {
      throw new SsoRefused(
        "other-account",
        `${email} is linked to another account at the identity provider (${other.subject}). To link this one, remove the person from the workspace and invite them again.`,
      );
    }
  }
  if (found) await claimAccount(trx, found, identity);
  const addPeople = connection.addPeople && !managed;
  const admitted = await admit(trx, connection, { ...identity, email }, addPeople);
  if (!admitted && managed) {
    throw new SsoRefused(
      "turned-off",
      `${email} is turned off in SCIM provisioning, or was removed from the workspace.`,
    );
  }
  if (!admitted) {
    throw new SsoRefused(
      "not-member",
      `${email} isn't in the workspace or invited to it, and adding people the first time they sign in is off.`,
    );
  }
  await trx
    .insertInto("sso_identity")
    .values({
      connection_id: connection.id,
      subject: identity.subject,
      person_id: admitted.personId,
    })
    .onConflict((conflict) =>
      conflict.columns(["connection_id", "subject"]).doUpdateSet({
        last_used_at: sql<Date>`now()`,
      }),
    )
    .execute();
  return admitted;
}
