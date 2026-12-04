import "../backups/tables.ts";
import "../domains/tables.ts";
import "../notifications/tables.ts";
import type { Db } from "../db/database.ts";
import type { WorkspaceAccess } from "./grants.ts";
import type { AccessTarget } from "./objects.ts";
import { namesRedactor, type Redactor, UNSEEN_WORDS, type UnseenName } from "./redact.ts";

/**
 * The names of everything in a workspace one member wasn't given, of every kind 32.23a lists,
 * for {@link WorkspaceAccess.unseenRedactor}. A name they were given something by, of any kind,
 * stays: their own service may share a name with a project they weren't given.
 */
export async function loadUnseenRedactor(db: Db, access: WorkspaceAccess): Promise<Redactor> {
  const workspaceId = access.workspaceId;
  const [
    servers,
    recorded,
    projects,
    environments,
    services,
    hostnames,
    destinations,
    channels,
    zones,
    keys,
  ] = await Promise.all([
    db
      .selectFrom("server")
      .select(["id", "name", "address", "public_ipv4"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("deployment")
      .select(["server_id", "server_name"])
      .distinct()
      .where("workspace_id", "=", workspaceId)
      .where("server_id", "is not", null)
      .execute(),
    db
      .selectFrom("project")
      .select(["id", "name"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("environment")
      .select(["id", "name", "project_id"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("service")
      .select(["id", "name", "project_id", "environment_id"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("hostname as h")
      .innerJoin("service as s", "s.id", "h.service_id")
      .select(["h.host", "s.id", "s.project_id", "s.environment_id"])
      .where("h.workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("backup_destination")
      .select(["id", "name"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("notification_channel")
      .select(["id", "name"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("dns_zone")
      .select(["id", "name"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("ssh_key")
      .select(["id", "name"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
  ]);

  const unseen: UnseenName[] = [];
  const seen: string[] = [];
  const add = (target: AccessTarget, stand: string, ...names: (string | null)[]) => {
    const given = access.sees(target);
    for (const name of names) {
      if (!name) continue;
      if (given) seen.push(name);
      else unseen.push({ name, stand });
    }
  };
  for (const server of servers) {
    const target: AccessTarget = { kind: "server", id: server.id };
    add(target, UNSEEN_WORDS.server, server.name);
    add(target, UNSEEN_WORDS.address, server.address, server.public_ipv4);
  }
  for (const row of recorded) {
    // A renamed server's old name stays in its old deployments and chats.
    if (!access.seesServer(row.server_id)) {
      unseen.push({ name: row.server_name, stand: UNSEEN_WORDS.server });
    }
  }
  for (const project of projects) {
    add({ kind: "project", id: project.id }, UNSEEN_WORDS.project, project.name);
  }
  for (const environment of environments) {
    add(
      { kind: "environment", id: environment.id, projectId: environment.project_id },
      UNSEEN_WORDS.environment,
      environment.name,
    );
  }
  const serviceOf = (row: { id: string; project_id: string; environment_id: string }) =>
    ({
      kind: "service",
      id: row.id,
      projectId: row.project_id,
      environmentId: row.environment_id,
    }) satisfies AccessTarget;
  for (const service of services) add(serviceOf(service), UNSEEN_WORDS.service, service.name);
  for (const hostname of hostnames) add(serviceOf(hostname), UNSEEN_WORDS.hostname, hostname.host);
  for (const row of destinations) {
    add({ kind: "backup_destination", id: row.id }, UNSEEN_WORDS.backup_destination, row.name);
  }
  for (const row of channels) {
    add({ kind: "notification_channel", id: row.id }, UNSEEN_WORDS.notification_channel, row.name);
  }
  for (const row of zones) add({ kind: "dns_zone", id: row.id }, UNSEEN_WORDS.dns_zone, row.name);
  for (const row of keys) add({ kind: "ssh_key", id: row.id }, UNSEEN_WORDS.ssh_key, row.name);
  return namesRedactor(unseen, seen);
}
