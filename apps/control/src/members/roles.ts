import {
  AppError,
  isRolePermission,
  ROLE_LIMITS,
  ROLE_PERMISSION_KEYS,
  type RolePermission,
} from "@nearzero/shared";
import { sql } from "kysely";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { displayName } from "../identity/names.ts";
import type { ControlServices } from "../services.ts";
import { EXPIRED_KEPT_SECONDS } from "./invitations.ts";

/**
 * Roles a workspace makes for itself (spec 51.9), beside Owner, Admin and Member. Someone with
 * one is a member whose role says what they may do with what they're given; what they're given
 * still comes from access policies and direct access. Only owners and admins make them, give them
 * or change them, and none can hold a right only owners and admins have.
 */

export interface RoleView {
  id: string;
  name: string;
  description: string;
  permissions: RolePermission[];
  holders: { id: string; name: string; email: string }[];
  /** Invitations that give it, which people can still accept or that can be sent again. */
  invitations: number;
  /** Whether people who come in through single sign-on start with it. */
  startsSignOn: boolean;
  createdAt: string;
  updatedAt: string;
}

/** An invitation on the members page: pending, or expired and still there to be sent again. */
const listedInvitation = () => sql<boolean>`status = 'pending'
  and expires_at > now() - make_interval(secs => ${EXPIRED_KEPT_SECONDS}::double precision)`;

function orderedPermissions(values: readonly string[]): RolePermission[] {
  const set = new Set(values.filter(isRolePermission));
  return ROLE_PERMISSION_KEYS.filter((key) => set.has(key));
}

export async function listRoles(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<RoleView[]> {
  await actor.access.require("roles.manage");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const [roles, holders, invitations, connections] = await Promise.all([
    db
      .selectFrom("workspace_role")
      .selectAll()
      .where("workspace_id", "=", workspaceId)
      .orderBy(sql`lower(name)`)
      .execute(),
    db
      .selectFrom("membership as m")
      .innerJoin("person as p", "p.id", "m.person_id")
      .select(["m.custom_role_id", "p.id", "p.email", "p.first_name", "p.last_name"])
      .where("m.workspace_id", "=", workspaceId)
      .where("m.custom_role_id", "is not", null)
      .orderBy("m.created_at")
      .execute(),
    db
      .selectFrom("invitation")
      .select(["custom_role_id", (eb) => eb.fn.countAll<number>().as("count")])
      .where("workspace_id", "=", workspaceId)
      .where("custom_role_id", "is not", null)
      .where(listedInvitation())
      .groupBy("custom_role_id")
      .execute(),
    db
      .selectFrom("sso_connection")
      .select("new_custom_role_id")
      .where("workspace_id", "=", workspaceId)
      .where("new_custom_role_id", "is not", null)
      .execute(),
  ]);
  return roles.map((role) => ({
    id: role.id,
    name: role.name,
    description: role.description,
    permissions: orderedPermissions(role.permissions),
    holders: holders
      .filter((holder) => holder.custom_role_id === role.id)
      .map((holder) => ({ id: holder.id, email: holder.email, name: displayName(holder) })),
    invitations: Number(invitations.find((row) => row.custom_role_id === role.id)?.count ?? 0),
    startsSignOn: connections.some((row) => row.new_custom_role_id === role.id),
    createdAt: role.created_at.toISOString(),
    updatedAt: role.updated_at.toISOString(),
  }));
}

function roleNotFound(): AppError {
  return new AppError(
    "not_found",
    "This role isn't in this workspace any more. Reload the page to see the current list.",
  );
}

/**
 * The workspace's role with this id, for giving it to someone; null when no role is asked for.
 * Held until the transaction it runs in ends, so it can't be deleted in between.
 */
export async function checkCustomRole(
  db: Db,
  workspaceId: string,
  roleId: string | null | undefined,
): Promise<{ id: string; name: string } | null> {
  if (!roleId) return null;
  const role = await db
    .selectFrom("workspace_role")
    .select(["id", "name"])
    .where("workspace_id", "=", workspaceId)
    .where(sql<boolean>`id::text = ${roleId}`)
    .forShare()
    .executeTakeFirst();
  if (!role) {
    throw new AppError(
      "conflict",
      "This role isn't in this workspace any more. Reload the page and try again.",
      { fields: { customRoleId: "This role isn't in this workspace any more." } },
    );
  }
  return role;
}

export interface RoleInput {
  name: string;
  description: string;
  permissions: RolePermission[];
}

export async function saveRole(
  services: ControlServices,
  actor: WorkspaceActor,
  roleId: string | null,
  input: RoleInput,
): Promise<RoleView> {
  await actor.access.require("roles.manage");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const id = await db.transaction().execute(async (trx) => {
    // One save at a time in a workspace, so the limit and the name check hold.
    await sql`select pg_advisory_xact_lock(hashtext('workspace-role'), hashtext(${workspaceId}))`.execute(
      trx,
    );
    const clash = await trx
      .selectFrom("workspace_role")
      .select("id")
      .where("workspace_id", "=", workspaceId)
      .where(sql`lower(name)`, "=", input.name.toLowerCase())
      .executeTakeFirst();
    if (clash && clash.id !== roleId) {
      const message = `There is already a role called "${input.name}".`;
      throw new AppError("conflict", message, { fields: { name: message } });
    }
    if (roleId === null) {
      const { count } = await trx
        .selectFrom("workspace_role")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("workspace_id", "=", workspaceId)
        .executeTakeFirstOrThrow();
      if (Number(count) >= ROLE_LIMITS.perWorkspace) {
        throw new AppError(
          "conflict",
          `A workspace can have up to ${ROLE_LIMITS.perWorkspace} roles of its own. Delete one you no longer use first.`,
        );
      }
      const created = await trx
        .insertInto("workspace_role")
        .values({ workspace_id: workspaceId, created_by: actor.personId, ...input })
        .returning("id")
        .executeTakeFirstOrThrow();
      return created.id;
    }
    const updated = await trx
      .updateTable("workspace_role")
      .set({ ...input, updated_at: new Date() })
      .where("workspace_id", "=", workspaceId)
      .where(sql<boolean>`id::text = ${roleId}`)
      .returning("id")
      .executeTakeFirst();
    if (!updated) throw roleNotFound();
    return updated.id;
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: roleId === null ? "role.created" : "role.updated",
    workspaceId,
    target: { kind: "role", id },
    details: { name: input.name, permissions: input.permissions },
  });
  const view = (await listRoles(services, actor)).find((role) => role.id === id);
  if (!view) throw new Error("The saved role could not be read back.");
  return view;
}

const many = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

/**
 * Deletes a role nobody has. People aren't moved to Member on their own: that would give them
 * more than their role did.
 */
export async function deleteRole(
  services: ControlServices,
  actor: WorkspaceActor,
  roleId: string,
): Promise<void> {
  await actor.access.require("roles.manage");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const role = await db.transaction().execute(async (trx) => {
    const found = await trx
      .selectFrom("workspace_role")
      .select(["id", "name"])
      .where("workspace_id", "=", workspaceId)
      .where(sql<boolean>`id::text = ${roleId}`)
      .forUpdate()
      .executeTakeFirst();
    if (!found) throw roleNotFound();
    const [people, invitations, connection] = [
      await trx
        .selectFrom("membership")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("custom_role_id", "=", found.id)
        .executeTakeFirstOrThrow(),
      await trx
        .selectFrom("invitation")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("custom_role_id", "=", found.id)
        .where(listedInvitation())
        .executeTakeFirstOrThrow(),
      await trx
        .selectFrom("sso_connection")
        .select("name")
        .where("new_custom_role_id", "=", found.id)
        .executeTakeFirst(),
    ];
    const held = [
      ...(Number(people.count) > 0 ? [many(Number(people.count), "person", "people")] : []),
      ...(Number(invitations.count) > 0
        ? [many(Number(invitations.count), "invitation", "invitations")]
        : []),
    ];
    if (held.length > 0) {
      const one = Number(people.count) + Number(invitations.count) === 1;
      throw new AppError(
        "conflict",
        `${held.join(" and ")} ${one ? "has" : "have"} this role. Give them another role first.`,
      );
    }
    if (connection) {
      throw new AppError(
        "conflict",
        `People who join through ${connection.name} start with this role. Choose another one in Sign-in & security first.`,
      );
    }
    // Invitations that are over, or too old to send again, no longer give it.
    await trx
      .updateTable("invitation")
      .set({ status: "cancelled", closed_at: sql<Date>`now()` })
      .where("custom_role_id", "=", found.id)
      .where("status", "=", "pending")
      .execute();
    await trx
      .updateTable("invitation")
      .set({ custom_role_id: null })
      .where("custom_role_id", "=", found.id)
      .execute();
    await trx.deleteFrom("workspace_role").where("id", "=", found.id).execute();
    return found;
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "role.deleted",
    workspaceId,
    target: { kind: "role", id: role.id },
    details: { name: role.name },
  });
}
