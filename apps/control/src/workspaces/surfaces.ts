import { isWorkspaceAdmin } from "../access/evaluate.ts";
import type {} from "../backups/tables.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import { serviceTarget } from "../projects/objects.ts";
import type { ControlServices } from "../services.ts";
import { canUseTasks } from "../tasks/places.ts";

/**
 * Which sidebar items and settings entries have something in them for this person (spec 32.13):
 * an item with nothing they were given, and nothing they may add, is hidden, and its page answers
 * the standard no-access page. Owners and admins see every item.
 */
export interface WorkspaceSurfaces {
  /** Agent: everyone, except people whose own role leaves it out (spec 51.9). */
  agent: boolean;
  /** Projects: a project they see, "Create projects", or nowhere else to start (no Agent). */
  projects: boolean;
  /** Deployments: a service they see. */
  deployments: boolean;
  /** Tasks: somewhere to run one (R3-31). */
  tasks: boolean;
  /** Analytics: every request for instance administrators; else "See Analytics" and a service. */
  analytics: boolean;
  /**
   * Servers: a server they see (the Nearzero host too), "Add and remove servers", or the SSH keys
   * tab: a key they were given, or "Add and remove SSH keys".
   */
  servers: boolean;
  /** Domains: a service whose hostnames they may change, or a certificate or DNS right. */
  domains: boolean;
  /** Settings → Backups: a destination they were given, or "Add and remove backup destinations". */
  backups: boolean;
  /** Settings → Notifications: "Manage notification channels" (they add channels there). */
  channels: boolean;
  /** Status page: owners and admins (spec 47.3). */
  statusPage: boolean;
  /** Settings → Sign-in & security and Audit log: owners and admins (spec 49). */
  security: boolean;
  audit: boolean;
}

export async function workspaceSurfaces(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<WorkspaceSurfaces> {
  const tasks = await canUseTasks(services, actor);
  if (isWorkspaceAdmin(actor.role)) {
    return {
      agent: true,
      projects: true,
      deployments: true,
      tasks,
      analytics: true,
      servers: true,
      domains: true,
      backups: true,
      channels: true,
      statusPage: true,
      security: true,
      audit: true,
    };
  }
  const access = actor.access;
  const workspaceId = actor.workspace.id;
  const [projects, serviceRows, servers, destinations, keys] = await Promise.all([
    services.db
      .selectFrom("project")
      .select("id")
      .where("workspace_id", "=", workspaceId)
      .execute(),
    services.db
      .selectFrom("service")
      .select(["id", "project_id", "environment_id"])
      .where("preview_of", "is", null)
      .where("workspace_id", "=", workspaceId)
      .execute(),
    services.db.selectFrom("server").select("id").where("workspace_id", "=", workspaceId).execute(),
    services.db
      .selectFrom("backup_destination")
      .select("id")
      .where("workspace_id", "=", workspaceId)
      .execute(),
    services.db
      .selectFrom("ssh_key")
      .select("id")
      .where("workspace_id", "=", workspaceId)
      .execute(),
  ]);
  const seesService = serviceRows.some((row) => access.can("service.see", serviceTarget(row)));
  const destinationRight = access.can("destinations.use") || access.can("destinations.manage");
  return {
    agent: access.can("agent.use"),
    projects:
      !access.can("agent.use") ||
      access.can("project.create") ||
      projects.some((row) => access.can("project.see", { kind: "project", id: row.id })),
    deployments: seesService,
    tasks,
    analytics: actor.isInstanceAdmin || (access.can("analytics.see") && seesService),
    servers:
      access.can("servers.add") ||
      access.can("host.use") ||
      servers.some((row) => access.can("server.see", { kind: "server", id: row.id })) ||
      access.can("ssh-keys.manage") ||
      (access.can("ssh-keys.use") &&
        keys.some((row) => access.can("ssh-key.see", { kind: "ssh_key", id: row.id }))),
    domains:
      access.can("certificates.manage") ||
      access.can("dns.manage") ||
      serviceRows.some((row) => access.can("service.hostnames", serviceTarget(row))),
    backups:
      access.can("destinations.manage") ||
      (destinationRight &&
        destinations.some((row) =>
          access.can("destination.see", { kind: "backup_destination", id: row.id }),
        )),
    channels: access.can("notifications.manage"),
    statusPage: access.can("status-page.manage"),
    security: access.can("security.manage"),
    audit: access.can("audit.see"),
  };
}
