import {
  AppError,
  type Capability,
  type FlatScopeKind,
  HOST_SERVER_ID,
  isCapability,
  isRolePermission,
  type Role,
  type ScopeKind,
} from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import type { AccessScopeItemTable } from "../db/schema.ts";
import {
  type CustomRole,
  canSee,
  type Decision,
  decide,
  type GrantSource,
  type Grants,
  isWorkspaceAdmin,
  reachOf,
} from "./evaluate.ts";
import type { Action } from "./matrix.ts";
import type { AccessTarget, ObjectRegistry } from "./objects.ts";
import { nameRedactor, type Redactor, redactDeep, redacts, UNSEEN_SERVER_WORDS } from "./redact.ts";
import { loadUnseen, type Unseen } from "./unseen.ts";

/**
 * Loads what a person holds in a workspace and exposes the one question every endpoint asks:
 * may they do this action on this object? Everything goes through {@link WorkspaceAccess}, and
 * the Agent will call the same functions with the asking person's identity (spec 01 principle 1).
 */

interface ScopeRow {
  policy_id: string | null;
  object_kind: AccessScopeItemTable["object_kind"];
  object_id: string;
  parent_id: string | null;
}

interface SourceRow {
  policyId: string | null;
  policyName: string | null;
  capabilities: string[];
  all_projects: boolean;
  all_servers: boolean;
  all_git_accounts: boolean;
  all_backup_destinations: boolean;
  all_notification_channels: boolean;
  all_dns_zones: boolean;
  all_ssh_keys: boolean;
}

/** The columns that say "All …, including new ones", on a policy and on direct access. */
export const ALL_COLUMNS = [
  "all_projects",
  "all_servers",
  "all_git_accounts",
  "all_backup_destinations",
  "all_notification_channels",
  "all_dns_zones",
  "all_ssh_keys",
] as const;

function buildSource(row: SourceRow, items: ScopeRow[]): GrantSource {
  const projects = new Set<string>();
  const environments = new Map<string, string>();
  const services = new Map<string, string>();
  const servers = new Set<string>();
  const gitAccounts = new Set<string>();
  const backupDestinations = new Set<string>();
  const notificationChannels = new Set<string>();
  const dnsZones = new Set<string>();
  const sshKeys = new Set<string>();
  for (const item of items) {
    switch (item.object_kind) {
      case "project":
        projects.add(item.object_id);
        break;
      case "environment":
        environments.set(item.object_id, item.parent_id ?? "");
        break;
      case "service":
        services.set(item.object_id, item.parent_id ?? "");
        break;
      case "server":
        servers.add(item.object_id);
        break;
      case "git_account":
        gitAccounts.add(item.object_id);
        break;
      case "backup_destination":
        backupDestinations.add(item.object_id);
        break;
      case "notification_channel":
        notificationChannels.add(item.object_id);
        break;
      case "dns_zone":
        dnsZones.add(item.object_id);
        break;
      case "ssh_key":
        sshKeys.add(item.object_id);
        break;
    }
  }
  return {
    policy: row.policyId ? { id: row.policyId, name: row.policyName ?? "" } : null,
    capabilities: new Set(row.capabilities.filter(isCapability) as Capability[]),
    allProjects: row.all_projects,
    allServers: row.all_servers,
    allGitAccounts: row.all_git_accounts,
    projects,
    environments,
    services,
    servers,
    gitAccounts,
    allBackupDestinations: row.all_backup_destinations,
    backupDestinations,
    allNotificationChannels: row.all_notification_channels,
    notificationChannels,
    allDnsZones: row.all_dns_zones,
    dnsZones,
    allSshKeys: row.all_ssh_keys,
    sshKeys,
  };
}

export interface GrantsSubject {
  personId: string;
  workspaceId: string;
  role: Role;
  isInstanceAdmin: boolean;
  hostAllowed?: boolean;
}

/** The workspace's own role a member has, or null for a plain member (spec 51.9). */
async function loadCustomRole(
  db: Db,
  workspaceId: string,
  personId: string,
): Promise<CustomRole | null> {
  const row = await db
    .selectFrom("membership as m")
    .innerJoin("workspace_role as r", (join) =>
      join.onRef("r.id", "=", "m.custom_role_id").onRef("r.workspace_id", "=", "m.workspace_id"),
    )
    .select(["r.id", "r.name", "r.permissions"])
    .where("m.workspace_id", "=", workspaceId)
    .where("m.person_id", "=", personId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    permissions: new Set(row.permissions.filter(isRolePermission)),
  };
}

/**
 * Reads a member's own role, direct grants and every attached policy. Owners and admins need
 * none.
 */
export async function loadGrants(db: Db, subject: GrantsSubject): Promise<Grants> {
  if (isWorkspaceAdmin(subject.role)) return { ...subject, sources: [] };

  const [customRole, direct, policies, directItems, policyItems] = await Promise.all([
    loadCustomRole(db, subject.workspaceId, subject.personId),
    db
      .selectFrom("member_access")
      .select(["capabilities", ...ALL_COLUMNS])
      .where("workspace_id", "=", subject.workspaceId)
      .where("person_id", "=", subject.personId)
      .executeTakeFirst(),
    db
      .selectFrom("policy_attachment as a")
      .innerJoin("access_policy as p", (join) =>
        join.onRef("p.id", "=", "a.policy_id").onRef("p.workspace_id", "=", "a.workspace_id"),
      )
      .select([
        "p.id",
        "p.name",
        "p.capabilities",
        "p.all_projects",
        "p.all_servers",
        "p.all_git_accounts",
        "p.all_backup_destinations",
        "p.all_notification_channels",
        "p.all_dns_zones",
        "p.all_ssh_keys",
      ])
      .where("a.workspace_id", "=", subject.workspaceId)
      .where("a.person_id", "=", subject.personId)
      .orderBy("p.name")
      .execute(),
    db
      .selectFrom("access_scope_item")
      .select(["policy_id", "object_kind", "object_id", "parent_id"])
      .where("workspace_id", "=", subject.workspaceId)
      .where("person_id", "=", subject.personId)
      .execute(),
    db
      .selectFrom("access_scope_item as i")
      .innerJoin("policy_attachment as a", (join) =>
        join
          .onRef("a.policy_id", "=", "i.policy_id")
          .onRef("a.workspace_id", "=", "i.workspace_id"),
      )
      .select(["i.policy_id", "i.object_kind", "i.object_id", "i.parent_id"])
      .where("a.workspace_id", "=", subject.workspaceId)
      .where("a.person_id", "=", subject.personId)
      .execute(),
  ]);

  const sources: GrantSource[] = [];
  if (direct) {
    sources.push(
      buildSource({ policyId: null, policyName: null, ...direct }, directItems as ScopeRow[]),
    );
  }
  for (const policy of policies) {
    sources.push(
      buildSource(
        { policyId: policy.id, policyName: policy.name, ...policy },
        (policyItems as ScopeRow[]).filter((item) => item.policy_id === policy.id),
      ),
    );
  }
  return { ...subject, customRole, sources };
}

export interface ObjectRef {
  kind: ScopeKind;
  id: string;
}

/** A person's access in their active workspace, for one request. */
export class WorkspaceAccess {
  constructor(
    private readonly db: Db,
    private readonly objects: ObjectRegistry,
    readonly grants: Grants,
  ) {}

  get workspaceId(): string {
    return this.grants.workspaceId;
  }

  get role(): Role {
    return this.grants.role;
  }

  /** The decision for an action, on an object already resolved inside this workspace. */
  decide(action: Action, target?: AccessTarget): Decision {
    return decide(this.grants, action, target);
  }

  can(action: Action, target?: AccessTarget): boolean {
    return this.decide(action, target).allowed;
  }

  /**
   * Refuses unless the action is allowed. With an object reference, first finds the object in
   * this workspace: anything outside it, or out of the person's sight, is "not found"
   * (spec 22.4, rules 1 and 3). Returns the resolved object.
   */
  async require(action: Action, ref?: ObjectRef): Promise<AccessTarget | undefined> {
    let target: AccessTarget | undefined;
    if (ref) {
      const found = await this.objects.resolveOne(this.db, this.workspaceId, ref.kind, ref.id);
      if (!found) throw notFound(ref.kind);
      target = found;
    }
    const decision = this.decide(action, target);
    if (decision.allowed) return target;
    if (decision.hide) throw new AppError("not_found", decision.message);
    throw new AppError("forbidden", decision.message);
  }

  /**
   * Whether the person can see an object. Lists, pickers, counts, names and messages all follow
   * this one rule, so nothing they can't see is shown, counted or named (spec 22.4 rule 3, 32.11).
   */
  sees(target: AccessTarget): boolean {
    return canSee(this.grants, target);
  }

  /** The things of one flat kind the person reaches, for queries: "all", or the given ids. */
  reach(kind: FlatScopeKind): "all" | Set<string> {
    return reachOf(this.grants, kind);
  }

  /**
   * Refuses an action on an object the caller loaded inside this workspace itself: "not found"
   * (with the caller's own words, so it reads like an id that never existed) when the person
   * can't see it, "forbidden" when they see it but may not do this (spec 22.4 rule 3, 32.13).
   */
  check(action: Action, target: AccessTarget, notFoundMessage?: string): void {
    const decision = this.decide(action, target);
    if (decision.allowed) return;
    if (decision.hide) throw new AppError("not_found", notFoundMessage ?? decision.message);
    throw new AppError("forbidden", decision.message);
  }

  /** A server by id, where null and "host" are the Nearzero host. */
  seesServer(id: string | null): boolean {
    return this.sees({ kind: "server", id: id ?? HOST_SERVER_ID });
  }

  /**
   * An object's name for this person: the name when they can see it, otherwise words that name
   * nothing ("Another server"), for things they can see that sit on or beside it (32.11).
   */
  nameFor(target: AccessTarget, name: string): string {
    return this.sees(target) ? name : UNSEEN_NAMES[target.kind];
  }

  /**
   * {@link nameFor} for a server. The Nearzero host (null or "host") is every install's, so its
   * name is no secret and stays.
   */
  serverName(id: string | null, name: string): string {
    if (id === null || id === HOST_SERVER_ID) return name;
    return this.nameFor({ kind: "server", id }, name);
  }

  /**
   * Takes one server's name out of text about it when the person can't see that server (32.11):
   * text written once for every reader, such as a stored DNS check or a deployment's error.
   */
  serverText<T>(id: string | null, name: string | null | undefined, value: T): T {
    if (id === null || id === HOST_SERVER_ID || this.seesServer(id)) return value;
    return redactDeep(value, nameRedactor([name]));
  }

  #redactor: Promise<Redactor> | undefined;

  /**
   * Takes the name of every server in the workspace the person can't see out of text (32.11):
   * their names now and the names deployments recorded for them (a renamed server's old name
   * stays in its old logs). Owners, admins and "All servers" members get text unchanged.
   */
  serverRedactor(): Promise<Redactor> {
    this.#redactor ??= this.#loadRedactor();
    return this.#redactor;
  }

  async #loadRedactor(): Promise<Redactor> {
    if (this.reach("server") === "all") return nameRedactor([]);
    const [servers, recorded] = await Promise.all([
      this.db
        .selectFrom("server")
        .select(["id", "name"])
        .where("workspace_id", "=", this.workspaceId)
        .execute(),
      this.db
        .selectFrom("deployment")
        .select(["server_id", "server_name"])
        .distinct()
        .where("workspace_id", "=", this.workspaceId)
        .where("server_id", "is not", null)
        .execute(),
    ]);
    const seen = servers
      .filter((server) => this.seesServer(server.id))
      .map((server) => server.name);
    const unseen = [
      ...servers.filter((server) => !this.seesServer(server.id)).map((server) => server.name),
      ...recorded.filter((row) => !this.seesServer(row.server_id)).map((row) => row.server_name),
    ];
    // A name one of their own servers has now stays (an old name a server they see took over).
    return nameRedactor(unseen, UNSEEN_SERVER_WORDS, seen);
  }

  /** {@link serverRedactor} applied to one text, or every string inside a value. */
  async redactServers<T>(value: T): Promise<T> {
    return redactDeep(value, await this.serverRedactor());
  }

  #unseen: Promise<Unseen> | undefined;

  /**
   * Everything in the workspace the person wasn't given (32.23a): a redactor that takes their
   * names out of text (servers and their addresses, projects, environments, services and their
   * hostnames, destinations and their buckets and endpoints (32.28f), channels, DNS zones and SSH
   * keys, in any letter case), and their
   * ids. For text someone else wrote or was shown, such as a chat shared with the workspace.
   * Owners and admins were given everything.
   */
  unseen(): Promise<Unseen> {
    this.#unseen ??= isWorkspaceAdmin(this.role)
      ? Promise.resolve({ redact: nameRedactor([]), ids: new Set<string>() })
      : loadUnseen(this.db, this);
    return this.#unseen;
  }

  #text: Promise<Redactor> | undefined;

  /**
   * Takes everything the person wasn't given out of text written once for every reader (32.23a):
   * a deployment's, a delete's, a backup's or a task run's error and log, a notification, what
   * the Agent reads. Servers they can't see go first, as in {@link serverRedactor}, then every
   * other name {@link unseen} knows. Owners and admins get text unchanged.
   */
  textRedactor(): Promise<Redactor> {
    this.#text ??= Promise.all([this.serverRedactor(), this.unseen()]).then(
      ([servers, { redact }]) => {
        if (!redacts(redact)) return servers;
        if (!redacts(servers)) return redact;
        return (text: string) => redact(servers(text));
      },
    );
    return this.#text;
  }

  /** {@link textRedactor} applied to one text, or every string inside a value. */
  async redactText<T>(value: T): Promise<T> {
    return redactDeep(value, await this.textRedactor());
  }

  /** Keeps the objects the person can see, for lists and pickers. */
  visible<T extends AccessTarget>(targets: readonly T[]): T[] {
    const action: Record<ScopeKind, Action> = {
      project: "project.see",
      environment: "environment.see",
      service: "service.see",
      server: "server.see",
      git_account: "git-account.use",
      backup_destination: "destination.see",
      notification_channel: "channel.see",
      dns_zone: "dns-zone.see",
      ssh_key: "ssh-key.see",
    };
    return targets.filter((target) => this.can(action[target.kind], target));
  }
}

const KIND_NAMES: Record<ScopeKind, string> = {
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

/** What stands in for the name of something the person can't see. */
export const UNSEEN_NAMES: Record<ScopeKind, string> = {
  project: "Another project",
  environment: "Another environment",
  service: "Another service",
  server: "Another server",
  git_account: "Another Git account",
  backup_destination: "Another destination",
  notification_channel: "Another channel",
  dns_zone: "Another DNS zone",
  ssh_key: "Another SSH key",
};

export function notFound(kind: ScopeKind): AppError {
  return new AppError(
    "not_found",
    `This ${KIND_NAMES[kind]} doesn't exist in this workspace, or you don't have access to it.`,
  );
}
