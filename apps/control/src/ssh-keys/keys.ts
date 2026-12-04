import {
  ACCESS_MESSAGES,
  AppError,
  type createSshKeyRequestSchema,
  type generateSshKeyRequestSchema,
  type SshKeyType,
  sshKeyInUseMessage,
  type updateSshKeyRequestSchema,
} from "@nearzero/shared";
import { sql } from "kysely";
import type { z } from "zod";
import type { AccessTarget, ObjectRegistry } from "../access/objects.ts";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { isOurId, serviceTarget } from "../projects/objects.ts";
import { grantToCreator, refreshAccess } from "../projects/scope.ts";
import type { ControlServices } from "../services.ts";
import { checkKeyPair, type GeneratedKeyPair, generateKeyPair } from "./format.ts";

/**
 * The workspace's SSH keys (spec 09 9.7): used to sign in to servers and to clone over SSH.
 * Private keys are sealed with the install key the moment they arrive and never leave the
 * platform again; every view of a key shows only its public half.
 */

export interface SshKeyView {
  id: string;
  name: string;
  description: string;
  type: SshKeyType;
  publicKey: string;
  fingerprint: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Servers that sign in with it, among those the person was given; while there are any, the
   * key can't be deleted. Servers they weren't given are neither named nor counted, here or
   * anywhere (32.11, 32.23a).
   */
  usedBy: { id: string; name: string }[];
  /**
   * Apps and Compose services that clone their Git URL source with it (spec 9.7), among those
   * the person was given. Deleting the key stops them deploying from Git until another key is
   * chosen.
   */
  gitUsers: {
    id: string;
    name: string;
    kind: "application" | "compose";
    project: string;
    environment: string;
  }[];
}

function privateKeyContext(workspaceId: string, keyId: string): string {
  return `workspace:${workspaceId}:ssh-key:${keyId}`;
}

export const SSH_KEY_NOT_FOUND =
  "This SSH key doesn't exist in this workspace, or you don't have access to it.";
const NOT_FOUND = SSH_KEY_NOT_FOUND;

export function sshKeyTarget(id: string): AccessTarget {
  return { kind: "ssh_key", id };
}

/** SSH keys are given one by one in the access dialogs (spec 32.13). */
export function registerSshKeyObjects(registry: ObjectRegistry): void {
  if (registry.has("ssh_key")) return;
  registry.register("ssh_key", {
    async resolve(db: Db, workspaceId, ids) {
      const wanted = ids.filter(isOurId);
      if (wanted.length === 0) return [];
      const rows = await db
        .selectFrom("ssh_key")
        .select("id")
        .where("workspace_id", "=", workspaceId)
        .where("id", "in", wanted)
        .execute();
      return rows.map((row) => sshKeyTarget(row.id));
    },
  });
}

/**
 * Refuses a key the person wasn't given, as if it didn't exist (spec 32.13): picking one for a
 * server or a Git source, or naming it to the Agent. Nothing new is placed on a key they can't
 * see; what already uses one keeps working.
 */
export function requireSshKeySight(actor: WorkspaceActor, keyId: string): void {
  if (!actor.access.sees(sshKeyTarget(keyId))) throw new AppError("not_found", NOT_FOUND);
}

/** A key's name for this person: "Another SSH key" for one they weren't given. */
export function sshKeyName(actor: WorkspaceActor | undefined, id: string, name: string): string {
  return actor ? actor.access.nameFor(sshKeyTarget(id), name) : name;
}
async function views(
  services: ControlServices,
  workspaceId: string,
  ids?: string[],
  actor?: WorkspaceActor,
): Promise<SshKeyView[]> {
  let query = services.db
    .selectFrom("ssh_key")
    .select([
      "id",
      "name",
      "description",
      "key_type",
      "public_key",
      "fingerprint",
      "created_at",
      "updated_at",
    ])
    .where("workspace_id", "=", workspaceId)
    .orderBy("created_at", "desc");
  if (ids) query = query.where("id", "in", ids);
  // Only the keys the person was given (spec 32.13).
  const rows = (await query.execute()).filter(
    (row) => !actor || actor.access.can("ssh-key.see", sshKeyTarget(row.id)),
  );
  if (rows.length === 0) return [];
  const users = await services.db
    .selectFrom("server")
    .select(["id", "name", "ssh_key_id"])
    .where("workspace_id", "=", workspaceId)
    .where(
      "ssh_key_id",
      "in",
      rows.map((row) => row.id),
    )
    .orderBy("name")
    .execute();
  const keyOfSource = sql<string>`s.settings -> 'source' ->> 'sshKeyId'`;
  const cloners = await services.db
    .selectFrom("service as s")
    .innerJoin("project as p", "p.id", "s.project_id")
    .innerJoin("environment as e", "e.id", "s.environment_id")
    .select([
      "s.id",
      "s.name",
      "s.kind",
      "s.project_id",
      "s.environment_id",
      "p.name as project",
      "e.name as environment",
      keyOfSource.as("key_id"),
    ])
    .where("s.workspace_id", "=", workspaceId)
    .where("s.kind", "in", ["application", "compose"])
    .where(sql<string>`s.settings -> 'source' ->> 'type'`, "=", "git")
    .where(
      keyOfSource,
      "in",
      rows.map((row) => row.id),
    )
    .orderBy("s.name")
    .execute();
  const seen = (service: (typeof cloners)[number]) =>
    !actor || actor.access.can("service.see", serviceTarget(service));
  const seenServer = (server: (typeof users)[number]) =>
    !actor || actor.access.can("server.see", { kind: "server", id: server.id });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    type: row.key_type,
    publicKey: row.public_key,
    fingerprint: row.fingerprint,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    usedBy: users
      .filter((server) => server.ssh_key_id === row.id && seenServer(server))
      .map((server) => ({ id: server.id, name: server.name })),
    gitUsers: cloners
      .filter((service) => service.key_id === row.id && seen(service))
      .map((service) => ({
        id: service.id,
        name: service.name,
        kind: service.kind as "application" | "compose",
        project: service.project,
        environment: service.environment,
      })),
  }));
}

/**
 * Whether a server or a Git source the person wasn't given uses the key (32.23a). Then they
 * can't delete it: deleting it would lock that server out, or stop that service deploying, and
 * the refusal says only that something not given uses it.
 */
async function usedByUngiven(
  services: ControlServices,
  actor: WorkspaceActor,
  keyId: string,
): Promise<boolean> {
  const [servers, cloners] = await Promise.all([
    services.db
      .selectFrom("server")
      .select("id")
      .where("workspace_id", "=", actor.workspace.id)
      .where("ssh_key_id", "=", keyId)
      .execute(),
    services.db
      .selectFrom("service as s")
      .select(["s.id", "s.project_id", "s.environment_id"])
      .where("s.workspace_id", "=", actor.workspace.id)
      .where("s.kind", "in", ["application", "compose"])
      .where(sql<string>`s.settings -> 'source' ->> 'type'`, "=", "git")
      .where(sql<string>`s.settings -> 'source' ->> 'sshKeyId'`, "=", keyId)
      .execute(),
  ]);
  return (
    servers.some((server) => !actor.access.seesServer(server.id)) ||
    cloners.some((service) => !actor.access.can("service.see", serviceTarget(service)))
  );
}

function inUse(servers: string[]): AppError {
  return new AppError("conflict", sshKeyInUseMessage(servers));
}

async function one(
  services: ControlServices,
  workspaceId: string,
  id: string,
  actor?: WorkspaceActor,
) {
  if (!isOurId(id)) throw new AppError("not_found", NOT_FOUND);
  const [view] = await views(services, workspaceId, [id], actor);
  if (!view) throw new AppError("not_found", NOT_FOUND);
  return view;
}

/**
 * The keys the person was given (spec 32.13), for people who may use them, and for people who
 * add servers, who pick one in the Add server form (G3-06, spec 9.8).
 */
export async function listSshKeys(services: ControlServices, actor: WorkspaceActor) {
  if (!actor.access.can("servers.add")) await actor.access.require("ssh-keys.use");
  return views(services, actor.workspace.id, undefined, actor);
}

export async function getSshKey(services: ControlServices, actor: WorkspaceActor, id: string) {
  const view = await one(services, actor.workspace.id, id, actor);
  actor.access.check("ssh-key.use", sshKeyTarget(id), NOT_FOUND);
  return view;
}

export async function addSshKey(
  services: ControlServices,
  actor: WorkspaceActor,
  input: z.output<typeof createSshKeyRequestSchema>,
): Promise<SshKeyView> {
  await actor.access.require("ssh-keys.manage");
  const info = checkKeyPair(input.publicKey, input.privateKey);
  const id = crypto.randomUUID();
  const sealed = services.secrets.seal(
    input.privateKey.trim(),
    privateKeyContext(actor.workspace.id, id),
  );
  const granted = await services.db.transaction().execute(async (trx) => {
    await trx
      .insertInto("ssh_key")
      .values({
        id,
        workspace_id: actor.workspace.id,
        name: input.name,
        description: input.description,
        key_type: info.type,
        public_key: info.line,
        fingerprint: info.fingerprint,
        private_key_sealed: sealed,
        created_by: actor.personId,
      })
      .execute();
    await recordAudit(trx, services.log, auditActor(actor), {
      action: "ssh-key.added",
      workspaceId: actor.workspace.id,
      target: { kind: "ssh_key", id },
      details: { name: input.name, type: info.type, fingerprint: info.fingerprint },
    });
    // A member who adds a key has it (32.13), as with servers and projects they create.
    return grantToCreator(trx, actor, [sshKeyTarget(id)]);
  });
  if (granted) await refreshAccess(services, actor);
  return one(services, actor.workspace.id, id);
}

export async function updateSshKey(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  input: z.output<typeof updateSshKeyRequestSchema>,
): Promise<SshKeyView> {
  const current = await one(services, actor.workspace.id, id, actor);
  actor.access.check("ssh-key.manage", sshKeyTarget(id), NOT_FOUND);
  const changes = {
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.description === undefined ? {} : { description: input.description }),
  };
  if (Object.keys(changes).length === 0) return current;
  await services.db
    .updateTable("ssh_key")
    .set({ ...changes, updated_at: new Date() })
    .where("id", "=", id)
    .where("workspace_id", "=", actor.workspace.id)
    .execute();
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "ssh-key.updated",
    workspaceId: actor.workspace.id,
    target: { kind: "ssh_key", id },
    details: changes,
  });
  return one(services, actor.workspace.id, id, actor);
}

export async function deleteSshKey(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<void> {
  const current = await one(services, actor.workspace.id, id, actor);
  actor.access.check("ssh-key.manage", sshKeyTarget(id), NOT_FOUND);
  if (await usedByUngiven(services, actor, id)) {
    throw new AppError("conflict", ACCESS_MESSAGES.sshKeyUsedByUngiven);
  }
  if (current.usedBy.length > 0) {
    throw inUse(current.usedBy.map((server) => server.name));
  }
  try {
    await services.db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom("ssh_key")
        .where("id", "=", id)
        .where("workspace_id", "=", actor.workspace.id)
        .execute();
      await recordAudit(trx, services.log, auditActor(actor), {
        action: "ssh-key.deleted",
        workspaceId: actor.workspace.id,
        target: { kind: "ssh_key", id },
        details: {
          name: current.name,
          fingerprint: current.fingerprint,
          // These stop deploying from Git until another key is chosen (spec 9.7).
          gitUsers: current.gitUsers.map((service) => service.id),
        },
      });
    });
  } catch (error) {
    // A server picked the key meanwhile; the database refuses, and so do we.
    if ((error as { code?: string }).code === "23503") {
      if (await usedByUngiven(services, actor, id)) {
        throw new AppError("conflict", ACCESS_MESSAGES.sshKeyUsedByUngiven);
      }
      const [again] = await views(services, actor.workspace.id, [id], actor);
      throw inUse(again?.usedBy.map((server) => server.name) ?? []);
    }
    throw error;
  }
}

/** Makes a new pair on the server for the Add dialog to fill in; nothing is saved yet. */
export async function generateSshKey(
  actor: WorkspaceActor,
  input: z.output<typeof generateSshKeyRequestSchema>,
): Promise<GeneratedKeyPair> {
  await actor.access.require("ssh-keys.manage");
  return generateKeyPair(input.type, input.name);
}

/** The private key for server setup and Git over SSH. Never sent to a browser or the model. */
export async function openPrivateKey(
  services: ControlServices,
  workspaceId: string,
  keyId: string,
): Promise<string> {
  const row = await services.db
    .selectFrom("ssh_key")
    .select("private_key_sealed")
    .where("id", "=", keyId)
    .where("workspace_id", "=", workspaceId)
    .executeTakeFirst();
  if (!row) throw new AppError("not_found", NOT_FOUND);
  const opened = services.secrets.open(
    row.private_key_sealed,
    privateKeyContext(workspaceId, keyId),
  );
  if (!opened.ok) {
    throw new AppError(
      "conflict",
      "This SSH key's private key can't be read any more (the install's secret changed). Add the key again.",
    );
  }
  return opened.value;
}
