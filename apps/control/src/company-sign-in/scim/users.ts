import { AppError } from "@nearzero/shared";
import { sql } from "kysely";
import { type AuditActor, recordAudit } from "../../audit/audit.ts";
import type { Db } from "../../db/database.ts";
import { replaceEmail } from "../../identity/email-confirmation.ts";
import { displayName } from "../../identity/names.ts";
import { findPersonByEmail } from "../../identity/people.ts";
import { endOtherSessions } from "../../identity/sessions.ts";
import { endMembership } from "../../members/members.ts";
import { thingsRunningFor } from "../../members/stopped.ts";
import type { ControlServices } from "../../services.ts";
import type { ConnectionRow } from "../sso/connections.ts";
import { domainOf, readEmail, readNames, SsoRefused } from "../sso/facts.ts";
import { admit, lockConnection } from "../sso/people.ts";
import { SCHEMAS, ScimError, type UserChange, type UserFilter } from "./resource.ts";

/**
 * The people an identity provider manages through SCIM (spec 49.6). A user is active while the
 * account is in the workspace, so the two can never say different things.
 */

export interface ScimContext {
  services: ControlServices;
  connection: ConnectionRow;
  /** This server's SCIM address, for each user's location. */
  base: string;
  actor: AuditActor;
}

function users(db: Db, connection: ConnectionRow) {
  return db
    .selectFrom("scim_user as u")
    .innerJoin("person as p", "p.id", "u.person_id")
    .leftJoin("membership as m", (join) =>
      join.onRef("m.person_id", "=", "p.id").on("m.workspace_id", "=", connection.workspaceId),
    )
    .select([
      "u.id",
      "u.person_id",
      "u.external_id",
      "u.user_name",
      "u.created_at",
      "u.updated_at",
      "p.email",
      "p.first_name",
      "p.last_name",
      "m.role",
    ])
    .where("u.connection_id", "=", connection.id);
}

type UserRow = Awaited<ReturnType<ReturnType<typeof users>["executeTakeFirstOrThrow"]>>;

function resource(context: ScimContext, row: UserRow) {
  const formatted = displayName(row);
  return {
    schemas: [SCHEMAS.user],
    id: row.id,
    ...(row.external_id ? { externalId: row.external_id } : {}),
    userName: row.user_name,
    name: {
      ...(row.first_name ? { givenName: row.first_name } : {}),
      ...(row.last_name ? { familyName: row.last_name } : {}),
      formatted,
    },
    displayName: formatted,
    emails: [{ value: row.email, type: "work", primary: true }],
    active: row.role !== null,
    meta: {
      resourceType: "User",
      created: row.created_at.toISOString(),
      lastModified: row.updated_at.toISOString(),
      location: `${context.base}/Users/${row.id}`,
    },
  };
}

export type ScimUser = ReturnType<typeof resource>;

async function requireUser(db: Db, connection: ConnectionRow, id: string): Promise<UserRow> {
  const row = await users(db, connection)
    .where(sql<boolean>`u.id::text = ${id.toLowerCase()}`)
    .executeTakeFirst();
  if (!row) throw new ScimError(404, `There is no user ${id}.`);
  return row;
}

export async function readScimUser(context: ScimContext, id: string): Promise<ScimUser> {
  return resource(context, await requireUser(context.services.db, context.connection, id));
}

export async function listScimUsers(
  context: ScimContext,
  filter: UserFilter | null,
  page: { startIndex: number; count: number },
) {
  let query = users(context.services.db, context.connection);
  if (filter?.by === "id") query = query.where(sql<boolean>`u.id::text = ${filter.value}`);
  if (filter?.by === "externalId") query = query.where("u.external_id", "=", filter.value);
  if (filter?.by === "userName") {
    query = query.where(sql<boolean>`lower(u.user_name) = lower(${filter.value})`);
  }
  if (filter?.by === "email") query = query.where("p.email", "=", readEmail(filter.value) ?? "");
  const [{ total }, rows] = await Promise.all([
    query.clearSelect().select(sql<number>`count(*)`.as("total")).executeTakeFirstOrThrow(),
    page.count === 0
      ? []
      : query
          .orderBy("u.created_at")
          .orderBy("u.id")
          .offset(page.startIndex - 1)
          .limit(page.count)
          .execute(),
  ]);
  return {
    schemas: [SCHEMAS.list],
    totalResults: Number(total),
    startIndex: page.startIndex,
    itemsPerPage: rows.length,
    Resources: rows.map((row) => resource(context, row)),
  };
}

// ---- Changes

function requireDomain(connection: ConnectionRow, email: string): void {
  if (connection.domains.includes(domainOf(email))) return;
  throw new ScimError(
    400,
    `${email} isn't at ${connection.domains.join(" or ")}. Add its domain to single sign-on in Nearzero, or don't assign this person.`,
    "invalidValue",
  );
}

/** The address of the account: the one sent first that is at one of the domains. */
function chooseEmail(connection: ConnectionRow, change: UserChange): string {
  const named = readEmail(change.userName);
  const sent = [...(change.emails ?? []), ...(named ? [named] : [])];
  const [first] = sent;
  if (!first) {
    throw new ScimError(400, "Send an email address in emails or userName.", "invalidValue");
  }
  const chosen = sent.find((email) => connection.domains.includes(domainOf(email))) ?? first;
  requireDomain(connection, chosen);
  return chosen;
}

const TAKEN = "Another user already has this";

async function requireFreeUserName(
  trx: Db,
  connection: ConnectionRow,
  userName: string,
  except: string | null,
): Promise<void> {
  const other = await trx
    .selectFrom("scim_user")
    .select("id")
    .where("connection_id", "=", connection.id)
    .where(sql<boolean>`lower(user_name) = lower(${userName})`)
    .executeTakeFirst();
  if (other && other.id !== except) throw new ScimError(409, `${TAKEN} userName.`, "uniqueness");
}

/** Puts someone in the workspace, or takes them out and signs them out everywhere. */
async function setActive(
  trx: Db,
  { services, connection, actor }: ScimContext,
  row: UserRow,
  active: boolean,
): Promise<void> {
  if (active === (row.role !== null)) return;
  if (row.role === "owner") {
    throw new ScimError(
      403,
      "The workspace owner can't be removed. Give this change to the owner.",
      "mutability",
    );
  }
  const event = {
    workspaceId: connection.workspaceId,
    target: { kind: "person", id: row.person_id },
  };
  if (active) {
    const who = { email: row.email, firstName: row.first_name, lastName: row.last_name };
    const admitted = await admit(trx, connection, who, true);
    await recordAudit(trx, services.log, actor, {
      ...event,
      action: "scim.user-turned-on",
      details: { email: row.email, role: admitted?.joinedAs },
    });
    return;
  }
  const stopping = await thingsRunningFor(trx, connection.workspaceId, {
    personIds: [row.person_id],
  });
  await endMembership(trx, connection.workspaceId, row.person_id);
  const sessionsEnded = await endOtherSessions(trx, row.person_id, null);
  await recordAudit(trx, services.log, actor, {
    ...event,
    action: "scim.user-turned-off",
    details: {
      email: row.email,
      role: row.role,
      sessionsEnded,
      stopped: stopping.map(({ kind, id, name }) => ({ kind, id, name })),
    },
  });
}

/** One change at a time for each connection; a full workspace is said in SCIM's own words. */
async function changing<T>(context: ScimContext, work: (trx: Db) => Promise<T>): Promise<T> {
  try {
    return await context.services.db.transaction().execute(async (trx) => {
      await lockConnection(trx, context.connection.id);
      return work(trx);
    });
  } catch (error) {
    if (error instanceof SsoRefused || error instanceof AppError) {
      throw new ScimError(403, error.message);
    }
    if ((error as { code?: string }).code === "23505") {
      throw new ScimError(409, `${TAKEN} address or userName.`, "uniqueness");
    }
    throw error;
  }
}

export async function createScimUser(
  context: ScimContext,
  change: UserChange & { userName: string },
): Promise<ScimUser> {
  const { services, connection, actor } = context;
  const email = chooseEmail(connection, change);
  const names = readNames({
    first: change.firstName,
    last: change.lastName,
    full: change.fullName,
  });
  return changing(context, async (trx) => {
    await requireFreeUserName(trx, connection, change.userName, null);
    const existing = await findPersonByEmail(trx, email);
    const linked = existing
      ? await trx
          .selectFrom("scim_user")
          .select("id")
          .where("connection_id", "=", connection.id)
          .where("person_id", "=", existing.id)
          .executeTakeFirst()
      : undefined;
    if (linked) throw new ScimError(409, `${TAKEN} email address.`, "uniqueness");

    const admitted = await admit(trx, connection, { email, ...names }, true);
    if (!admitted) throw new Error("SCIM couldn't add someone it may add.");
    const { id } = await trx
      .insertInto("scim_user")
      .values({
        connection_id: connection.id,
        person_id: admitted.personId,
        external_id: change.externalId ?? null,
        user_name: change.userName,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await recordAudit(trx, services.log, actor, {
      action: admitted.joinedAs ? "scim.user-added" : "scim.user-linked",
      workspaceId: connection.workspaceId,
      target: { kind: "person", id: admitted.personId },
      details: { email, ...(admitted.joinedAs ? { role: admitted.joinedAs } : {}) },
    });
    if (change.active === false) {
      await setActive(trx, context, await requireUser(trx, connection, id), false);
    }
    return resource(context, await requireUser(trx, connection, id));
  });
}

/** The address a change asks for, or null when it leaves the address alone. */
function newEmail(connection: ConnectionRow, row: UserRow, change: UserChange): string | null {
  // The userName is the address only for providers that use it as one.
  const followsUserName = readEmail(row.user_name) === row.email;
  if (!change.emails?.length && !(change.userName && followsUserName)) return null;
  if (!change.emails?.length && !readEmail(change.userName)) return null;
  const email = chooseEmail(connection, change);
  if (email === row.email) return null;
  if (!connection.domains.includes(domainOf(row.email))) {
    throw new ScimError(
      403,
      `${row.email} isn't at one of this connection's domains, so SCIM can't change it.`,
      "mutability",
    );
  }
  return email;
}

export async function updateScimUser(
  context: ScimContext,
  id: string,
  change: UserChange,
): Promise<ScimUser> {
  const { services, connection, actor } = context;
  return changing(context, async (trx) => {
    const row = await requireUser(trx, connection, id);
    // Out first: a change of address and a removal can come in one request.
    if (change.active === false) await setActive(trx, context, row, false);

    const details: Record<string, unknown> = {};
    const email = newEmail(connection, row, change);
    if (email) {
      if (await findPersonByEmail(trx, email)) {
        throw new ScimError(409, `${TAKEN} email address.`, "uniqueness");
      }
      await replaceEmail(trx, row.person_id, email, true);
      details.from = row.email;
      details.to = email;
    }
    const full = readNames({ full: change.firstName ? undefined : change.fullName });
    const firstName = change.firstName ?? full.firstName ?? row.first_name;
    const lastName =
      change.lastName !== undefined ? change.lastName : (full.lastName ?? row.last_name);
    if (firstName && (firstName !== row.first_name || lastName !== row.last_name)) {
      await trx
        .updateTable("person")
        .set({ first_name: firstName, last_name: lastName, updated_at: new Date() })
        .where("id", "=", row.person_id)
        .execute();
      details.name = displayName({ ...row, first_name: firstName, last_name: lastName });
    }
    if (change.userName && change.userName !== row.user_name) {
      await requireFreeUserName(trx, connection, change.userName, row.id);
    }
    await trx
      .updateTable("scim_user")
      .set({
        user_name: change.userName ?? row.user_name,
        external_id: change.externalId === undefined ? row.external_id : change.externalId,
        updated_at: new Date(),
      })
      .where("id", "=", row.id)
      .execute();
    if (Object.keys(details).length > 0) {
      await recordAudit(trx, services.log, actor, {
        action: "scim.user-updated",
        workspaceId: connection.workspaceId,
        target: { kind: "person", id: row.person_id },
        details: { email: email ?? row.email, ...details },
      });
    }
    if (change.active) {
      await setActive(trx, context, await requireUser(trx, connection, id), true);
    }
    return resource(context, await requireUser(trx, connection, id));
  });
}

/** Takes the person out and forgets them, so whoever has the address next is matched afresh. */
export async function deleteScimUser(context: ScimContext, id: string): Promise<void> {
  const { connection } = context;
  await changing(context, async (trx) => {
    const row = await requireUser(trx, connection, id);
    await setActive(trx, context, row, false);
    await trx.deleteFrom("scim_user").where("id", "=", row.id).execute();
    await trx
      .deleteFrom("sso_identity")
      .where("connection_id", "=", connection.id)
      .where("person_id", "=", row.person_id)
      .execute();
  });
}
