import "../backups/tables.ts";
import "../domains/tables.ts";
import "../notifications/tables.ts";
import type { Db } from "../db/database.ts";
import type { WorkspaceAccess } from "./grants.ts";
import type { AccessTarget } from "./objects.ts";
import {
  bothRedactors,
  destinationWords,
  namesRedactor,
  type Redactor,
  UNSEEN_WORDS,
  type UnseenName,
  wildcardRecordsRedactor,
  wordsRedactor,
} from "./redact.ts";

/** What one member wasn't given in a workspace: its names, and its ids (for links). */
export interface Unseen {
  /** Takes the names out of text, in any letter case. */
  redact: Redactor;
  /**
   * The ids of everything they weren't given, of every kind 32.23a lists, and of the
   * deployments of services they weren't given: a console page with one of them in its
   * address is a page they can't open.
   */
  ids: ReadonlySet<string>;
}

/**
 * The names of everything in a workspace one member wasn't given, of every kind 32.23a lists,
 * for {@link WorkspaceAccess.unseen}. A name they were given something by, of any kind, stays:
 * their own service may share a name with a project they weren't given.
 */
export async function loadUnseen(db: Db, access: WorkspaceAccess): Promise<Unseen> {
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
      .select(["id", "name", "address", "public_ipv4", "label"])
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
      .select(["id", "name", "project_id", "environment_id", "preview_of"])
      .where("workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("hostname as h")
      .innerJoin("service as s", "s.id", "h.service_id")
      .select(["h.host", "s.id", "s.project_id", "s.environment_id", "s.preview_of"])
      .where("h.workspace_id", "=", workspaceId)
      .execute(),
    db
      .selectFrom("backup_destination")
      .select(["id", "name", "bucket", "endpoint"])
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
  const ids = new Set<string>();
  const add = (target: AccessTarget, stand: string, ...names: (string | null)[]) => {
    const given = access.sees(target);
    if (!given) ids.add(target.id.toLowerCase());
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
  const serviceOf = (row: {
    id: string;
    project_id: string;
    environment_id: string;
    preview_of: string | null;
  }) =>
    ({
      kind: "service",
      id: row.id,
      projectId: row.project_id,
      environmentId: row.environment_id,
      // A preview is seen by whoever sees its app (33.1).
      ...(row.preview_of ? { previewOf: row.preview_of } : {}),
    }) satisfies AccessTarget;
  for (const service of services) add(serviceOf(service), UNSEEN_WORDS.service, service.name);
  for (const hostname of hostnames) add(serviceOf(hostname), UNSEEN_WORDS.hostname, hostname.host);
  // A destination by its name, its bucket and its endpoint's host, alone and in path-style and
  // virtual-hosted addresses (32.28f), as the backup run views take them out.
  const buckets: string[] = [];
  for (const row of destinations) {
    const target: AccessTarget = { kind: "backup_destination", id: row.id };
    add(target, UNSEEN_WORDS.backup_destination, ...destinationWords(row));
    if (row.bucket && !access.sees(target)) buckets.push(row.bucket);
  }
  for (const row of channels) {
    add({ kind: "notification_channel", id: row.id }, UNSEEN_WORDS.notification_channel, row.name);
  }
  for (const row of zones) add({ kind: "dns_zone", id: row.id }, UNSEEN_WORDS.dns_zone, row.name);
  for (const row of keys) add({ kind: "ssh_key", id: row.id }, UNSEEN_WORDS.ssh_key, row.name);
  const hiddenServices = services.filter((service) => ids.has(service.id.toLowerCase()));
  if (hiddenServices.length > 0) {
    const deployments = await db
      .selectFrom("deployment")
      .select("id")
      .where("workspace_id", "=", workspaceId)
      .where(
        "service_id",
        "in",
        hiddenServices.map((service) => service.id),
      )
      .execute();
    for (const row of deployments) ids.add(row.id.toLowerCase());
  }
  // A server's wildcard record goes first, whole, with the address in it (32.28c).
  const records = wildcardRecordsRedactor(
    servers.filter((server) => !access.seesServer(server.id)).map((server) => server.label),
  );
  // A hidden destination's bucket goes last, wherever it stands, also as one label of a longer
  // dotted name, with the backup run views' boundaries (32.29c): a store's redirect puts it in
  // front of another region's host ("bucket.s3.us-west-2.amazonaws.com"), which none of the
  // destination's own addresses match. A bucket called like something they were given stays.
  const given = new Set(seen.map((name) => name.trim().toLowerCase()));
  const bucketWords = wordsRedactor(
    buckets.filter((bucket) => !given.has(bucket.trim().toLowerCase())),
    UNSEEN_WORDS.backup_destination,
  );
  return {
    redact: bothRedactors(bothRedactors(records, namesRedactor(unseen, seen)), bucketWords),
    ids,
  };
}
