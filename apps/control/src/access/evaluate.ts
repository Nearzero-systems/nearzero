import {
  CAPABILITIES,
  type Capability,
  type FlatScopeKind,
  HOST_SERVER_ID,
  type Role,
  type RolePermission,
  type ScopeKind,
} from "@nearzero/shared";
import { type Action, ruleFor } from "./matrix.ts";
import type { AccessTarget } from "./objects.ts";

/**
 * Answers "may this person do X (on object Y)?" from what they hold in one workspace. Pure, so
 * the whole matrix is unit-tested without a database; {@link loadGrants} in grants.ts fills it.
 */

/** One place access comes from: the member's direct grants, or one attached policy. */
export interface GrantSource {
  /** null for direct grants. */
  policy: { id: string; name: string } | null;
  capabilities: ReadonlySet<Capability>;
  allProjects: boolean;
  allServers: boolean;
  allGitAccounts: boolean;
  projects: ReadonlySet<string>;
  /** Environment id → its project id. */
  environments: ReadonlyMap<string, string>;
  /** Service id → its environment id. */
  services: ReadonlyMap<string, string>;
  servers: ReadonlySet<string>;
  gitAccounts: ReadonlySet<string>;
  // Spec 32.13: the other kinds given one by one, each with "All …, including new ones".
  allBackupDestinations: boolean;
  backupDestinations: ReadonlySet<string>;
  allNotificationChannels: boolean;
  notificationChannels: ReadonlySet<string>;
  allDnsZones: boolean;
  dnsZones: ReadonlySet<string>;
  allSshKeys: boolean;
  sshKeys: ReadonlySet<string>;
}

/** What one source gives of a flat kind: all of it, or these ids. */
export function flatGrant(
  source: GrantSource,
  kind: FlatScopeKind,
): { all: boolean; ids: ReadonlySet<string> } {
  switch (kind) {
    case "server":
      return { all: source.allServers, ids: source.servers };
    case "git_account":
      return { all: source.allGitAccounts, ids: source.gitAccounts };
    case "backup_destination":
      return { all: source.allBackupDestinations, ids: source.backupDestinations };
    case "notification_channel":
      return { all: source.allNotificationChannels, ids: source.notificationChannels };
    case "dns_zone":
      return { all: source.allDnsZones, ids: source.dnsZones };
    case "ssh_key":
      return { all: source.allSshKeys, ids: source.sshKeys };
  }
}

export interface Grants {
  personId: string;
  workspaceId: string;
  role: Role;
  isInstanceAdmin: boolean;
  /**
   * The workspace may deploy to the Nearzero host (spec 24 G3): the first workspace, or one an
   * instance administrator allowed. Its members still need the host among their servers (32.11).
   */
  hostAllowed?: boolean;
  /**
   * The workspace's own role a member has (spec 51.9): what they may do with what they're given.
   * Without one they may do everything a plain member can.
   */
  customRole?: CustomRole | null;
  sources: readonly GrantSource[];
}

export interface CustomRole {
  id: string;
  name: string;
  permissions: ReadonlySet<RolePermission>;
}

export type Decision =
  | { allowed: true }
  /**
   * hide: answer as if the object didn't exist (spec 22.4, rule 3). Otherwise refuse with the
   * message, which says what would be needed.
   */
  | { allowed: false; hide: boolean; message: string };

const ALLOWED: Decision = { allowed: true };

export function isWorkspaceAdmin(role: Role): boolean {
  return role === "owner" || role === "admin";
}

/** Whether one source covers an object, with "a ticked node with ticked children covers only those children". */
export function sourceCovers(source: GrantSource, target: AccessTarget): boolean {
  switch (target.kind) {
    case "project":
      return source.allProjects || source.projects.has(target.id);
    case "environment": {
      if (source.allProjects || source.environments.has(target.id)) return true;
      return target.projectId !== undefined && coversWholeProject(source, target.projectId);
    }
    case "service": {
      if (source.allProjects || source.services.has(target.id)) return true;
      if (target.previewOf !== undefined && source.services.has(target.previewOf)) return true;
      if (
        target.environmentId !== undefined &&
        coversWholeEnvironment(source, target.environmentId)
      )
        return true;
      return target.projectId !== undefined && coversWholeProject(source, target.projectId);
    }
    default: {
      // Servers, Git accounts and the other flat kinds: given one by one, or all (32.13).
      const given = flatGrant(source, target.kind);
      return given.all || given.ids.has(target.id);
    }
  }
}

function coversWholeProject(source: GrantSource, projectId: string): boolean {
  if (!source.projects.has(projectId)) return false;
  for (const parent of source.environments.values()) if (parent === projectId) return false;
  return true;
}

function coversWholeEnvironment(source: GrantSource, environmentId: string): boolean {
  if (!source.environments.has(environmentId)) return false;
  for (const parent of source.services.values()) if (parent === environmentId) return false;
  return true;
}

/** Whether a source covers every service of an environment, not only some of them. */
function coversEnvironmentWhole(source: GrantSource, target: AccessTarget): boolean {
  if (source.allProjects || coversWholeEnvironment(source, target.id)) return true;
  return (
    target.kind === "environment" &&
    target.projectId !== undefined &&
    coversWholeProject(source, target.projectId)
  );
}

/**
 * The Nearzero host as one of the servers a person may be given (spec 32.11). It is the server
 * with the id "host": "All servers" covers it, and so does ticking it.
 */
export const HOST_SERVER: AccessTarget = { kind: "server", id: HOST_SERVER_ID };

export function isHostServer(target: AccessTarget): boolean {
  return target.kind === "server" && target.id === HOST_SERVER_ID;
}

/**
 * Whether the person may use the Nearzero host: instance administrators always; in a workspace
 * that may use it, its owners and admins, and members given it (spec 24 G3, 32.11).
 */
function reachesHost(grants: Grants): boolean {
  if (grants.isInstanceAdmin) return true;
  if (grants.hostAllowed !== true) return false;
  if (isWorkspaceAdmin(grants.role)) return true;
  return grants.sources.some((source) => sourceCovers(source, HOST_SERVER));
}

/**
 * Whether the person can see an object at all (what decides "not found" over "refused"). This is
 * the one rule every list, picker, count and lookup filters by: what it says no to is never
 * shown, counted or named (spec 22.4 rule 3, 32.11).
 */
export function canSee(grants: Grants, target: AccessTarget): boolean {
  if (isHostServer(target)) return reachesHost(grants);
  if (isWorkspaceAdmin(grants.role)) return true;
  if (target.kind === "git_account") {
    // A member always reaches their own accounts and the ones shared with everyone.
    if (target.ownerPersonId === grants.personId || target.sharedWithWorkspace) return true;
  }
  return grants.sources.some((source) => sourceCovers(source, target));
}

/**
 * The ids of one flat kind (servers, Git accounts, destinations, channels, zones, SSH keys) a
 * person reaches, for filtering in a query: "all" for owners, admins and "All …, including new
 * ones", otherwise the ids they were given (spec 32.11, 32.13). Lists still pass what they show
 * through {@link canSee}, which knows the rest.
 */
export function reachOf(grants: Grants, kind: FlatScopeKind): "all" | Set<string> {
  if (isWorkspaceAdmin(grants.role)) return "all";
  const ids = new Set<string>();
  for (const source of grants.sources) {
    const given = flatGrant(source, kind);
    if (given.all) return "all";
    for (const id of given.ids) ids.add(id);
  }
  return ids;
}

export function hasCapability(grants: Grants, capability: Capability): boolean {
  if (isWorkspaceAdmin(grants.role)) return true;
  if (grants.customRole?.permissions.has(capability)) return true;
  return grants.sources.some((source) => source.capabilities.has(capability));
}

/** Where a member's capability comes from, for "From <policy>" labels: their own role first. */
export function capabilitySources(grants: Grants, capability: Capability): string[] {
  const role = grants.customRole?.permissions.has(capability) ? [grants.customRole.name] : [];
  return [
    ...role,
    ...grants.sources
      .filter((source) => source.capabilities.has(capability))
      .map((source) => source.policy?.name ?? "direct"),
  ];
}

const KIND_WORDS: Record<ScopeKind, string> = {
  project: "project",
  environment: "environment",
  service: "service",
  server: "server",
  git_account: "Git account",
  backup_destination: "destination",
  notification_channel: "channel",
  dns_zone: "DNS zone",
  ssh_key: "SSH key",
};

/**
 * Decides one action. A target is required for actions whose rule names a scope, and must already
 * be known to belong to the grants' workspace (resolvers only return such objects).
 */
export function decide(grants: Grants, action: Action, target?: AccessTarget): Decision {
  const rule = ruleFor(action);
  const admin = isWorkspaceAdmin(grants.role);

  if (rule.instanceAdmin) {
    const { refusal, workspaceAdminRefusal, roleFirst, orAllowedWorkspace } = rule.instanceAdmin;
    const roleRefusal: Decision | null =
      workspaceAdminRefusal && !admin
        ? { allowed: false, hide: false, message: workspaceAdminRefusal }
        : null;
    if (roleFirst && roleRefusal) return roleRefusal;
    const allowedHere = orAllowedWorkspace === true && grants.hostAllowed === true;
    if (!grants.isInstanceAdmin && !allowedHere) {
      return { allowed: false, hide: false, message: refusal };
    }
    // In a workspace allowed on the host, a member reaches it only when it is among the servers
    // they were given; otherwise it answers like any server they can't see (32.11).
    if (!grants.isInstanceAdmin && !admin && !reachesHost(grants)) return hidden(HOST_SERVER);
    return roleRefusal ?? ALLOWED;
  }

  if (admin) return ALLOWED;

  // A role of the workspace's own can leave an everyday right out (spec 51.9). What someone can't
  // see still answers "not found" first, so a refusal never says that it exists.
  const role = grants.customRole;
  const outsideRole: Decision | null =
    role && rule.right && !role.permissions.has(rule.right)
      ? {
          allowed: false,
          hide: false,
          message: `You can't ${rule.phrase}: your role, ${role.name}, doesn't include it. Ask an owner or admin of this workspace.`,
        }
      : null;

  const member = rule.member;
  switch (member.kind) {
    case "always":
      return outsideRole ?? ALLOWED;
    case "never":
      return {
        allowed: false,
        hide: false,
        message: `Only owners and admins can ${rule.phrase}. Ask one of them.`,
      };
    case "scope": {
      if (!target || target.kind !== member.within) {
        throw new Error(`The action ${action} needs a ${member.within} to check against.`);
      }
      return canSee(grants, target) ? (outsideRole ?? ALLOWED) : hidden(target);
    }
    case "whole": {
      if (target?.kind !== "environment") {
        throw new Error(`The action ${action} needs an environment to check against.`);
      }
      if (!canSee(grants, target)) return hidden(target);
      if (outsideRole) return outsideRole;
      if (grants.sources.some((source) => coversEnvironmentWhole(source, target))) return ALLOWED;
      return {
        allowed: false,
        hide: false,
        message: `You can't ${rule.phrase}: they reach every service in it, and your access covers only some of them. Ask an owner or admin for access to the whole environment.`,
      };
    }
    case "capability": {
      if (member.within) {
        if (!target || target.kind !== member.within) {
          throw new Error(`The action ${action} needs a ${member.within} to check against.`);
        }
        if (!canSee(grants, target)) return hidden(target);
      }
      if (hasCapability(grants, member.capability)) return ALLOWED;
      return {
        allowed: false,
        hide: false,
        message: `You can't ${rule.phrase}: it needs the "${CAPABILITIES[member.capability].label}" permission. Ask an owner or admin of this workspace.`,
      };
    }
  }
}

function hidden(target: AccessTarget): Decision {
  return {
    allowed: false,
    hide: true,
    message: `This ${KIND_WORDS[target.kind]} doesn't exist in this workspace, or you don't have access to it.`,
  };
}
