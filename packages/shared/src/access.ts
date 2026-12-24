/**
 * Roles, capabilities and Agent policies: the vocabulary of who may do what (spec 04 4.7,
 * spec 19 19.9, spec 22). Shared so the console's dialogs and the control plane's checks use the
 * same keys and labels.
 */

export const ROLES = ["owner", "admin", "member"] as const;
export type Role = (typeof ROLES)[number];

/** Roles an invitation or "Add user" may give. The owner role is never given away. */
export const INVITABLE_ROLES = ["admin", "member"] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

/** 0.1.79's groups and names (31a G1-06, the decision in spec 31; spec 04 4.7 and 21.10). */
export const CAPABILITY_GROUPS = [
  "Projects and services",
  "Git and SSH",
  "Servers",
  "Backups",
  "Notifications",
  "Workspace settings",
] as const;
export type CapabilityGroup = (typeof CAPABILITY_GROUPS)[number];

/**
 * The 1.0 capability catalog. Each adds a right on top of a member's defaults; owners and admins
 * already have all of them. Keys are stored, so they never change once released.
 */
export const CAPABILITIES = {
  "projects.create": {
    group: "Projects and services",
    label: "Create projects",
    hint: "Start new projects. They get access to the projects they create.",
  },
  "projects.delete": {
    group: "Projects and services",
    label: "Delete projects",
    hint: "Delete projects they can reach.",
  },
  "environments.create": {
    group: "Projects and services",
    label: "Create environments",
    hint: "Add environments to projects they can reach.",
  },
  "environments.delete": {
    group: "Projects and services",
    label: "Delete environments",
    hint: "Delete environments they can reach.",
  },
  "services.create": {
    group: "Projects and services",
    label: "Create services",
    hint: "Add apps, Compose stacks and databases to environments they can reach.",
  },
  "services.delete": {
    group: "Projects and services",
    label: "Delete services",
    hint: "Delete services they can reach.",
  },
  "analytics.see": {
    group: "Projects and services",
    label: "See Analytics",
    hint: "See the requests to the services they can reach on Analytics, and nothing else's.",
  },
  "git.connect-own": {
    group: "Git and SSH",
    label: "Connect their own Git accounts",
    hint: "Connect GitHub, GitLab, Gitea or Bitbucket accounts of their own, deploy from them and remove them. Other people's accounts stay private unless shared or granted below.",
  },
  "ssh-keys.use": {
    group: "Git and SSH",
    label: "Use the workspace's SSH keys",
    hint: "See the workspace's SSH keys and use them for Git and servers.",
  },
  "ssh-keys.manage": {
    group: "Git and SSH",
    label: "Add and remove SSH keys",
    hint: "Add SSH keys to the workspace and remove them.",
  },
  "servers.manage": {
    group: "Servers",
    label: "Add and remove servers",
    hint: "Add servers to the workspace, set them up and remove them. They can deploy to the servers they add.",
  },
  "backups.use-destinations": {
    group: "Backups",
    label: "Back up to the workspace's destinations",
    hint: "Choose the workspace's backup destinations when backing up services they can reach.",
  },
  "backups.manage-destinations": {
    group: "Backups",
    label: "Add and remove backup destinations",
    hint: "Add S3-compatible backup destinations, test them and remove them.",
  },
  "notifications.manage": {
    group: "Notifications",
    label: "Manage notification channels",
    hint: "Add, change and remove the workspace's notification channels (Slack, Discord, email and others).",
  },
  "certificates.manage": {
    group: "Workspace settings",
    label: "Manage certificates",
    hint: "Add, change and remove TLS certificates.",
  },
  "dns.manage": {
    group: "Workspace settings",
    label: "Manage DNS",
    hint: "Add and remove the DNS zones Nearzero manages, and change the environments' default domains.",
  },
  "router-files.read": {
    group: "Workspace settings",
    label: "See Traefik files",
    hint: "Read the Traefik configuration files.",
  },
} as const satisfies Record<string, { group: CapabilityGroup; label: string; hint: string }>;

/** The intro above the capabilities: in a member's access dialog, and in a policy's (31a G1-05). */
export const CAPABILITIES_INTRO = {
  member:
    "Everyone can open the projects and services they're given, and their role says what they can do there. These add more.",
  policy:
    "Members with this policy can open the projects and services below, and their role says what they can do there. These add more.",
} as const;

export type Capability = keyof typeof CAPABILITIES;
export const CAPABILITY_KEYS = Object.keys(CAPABILITIES) as Capability[];

export function isCapability(value: string): value is Capability {
  return Object.hasOwn(CAPABILITIES, value);
}

// ---- Custom roles (spec 51.9)

/**
 * What every plain member may do with the projects and services they're given. A custom role
 * can leave any of these out; seeing them, with their deployments and logs, always comes with
 * being given them. Keys are stored, so they never change once released.
 */
export const EVERYDAY_RIGHTS = {
  "services.deploy": {
    label: "Deploy and run services",
    hint: "Deploy, start, stop and roll back services they can reach, and open their terminals, where a running service's variables can be read.",
  },
  "services.variables": {
    label: "See and change variables",
    hint: "Read and edit environment variables, and see database passwords.",
  },
  "services.hostnames": {
    label: "Change domains of services",
    hint: "Add and remove the domains of services they can reach.",
  },
  "services.backups": {
    label: "Back up services",
    hint: "Set up backups of services they can reach, and run them.",
  },
  "services.restore": {
    label: "Restore backups",
    hint: "Replace a service's data with a backup, and look inside backups.",
  },
  "services.tasks": {
    label: "Manage tasks",
    hint: "Add, change and run scheduled commands on services they can reach.",
  },
  "agent.use": {
    label: "Use the Agent",
    hint: "Chat with the Agent. It can do only what their role lets them do.",
  },
} as const satisfies Record<string, { label: string; hint: string }>;

export type EverydayRight = keyof typeof EVERYDAY_RIGHTS;
export const EVERYDAY_RIGHT_KEYS = Object.keys(EVERYDAY_RIGHTS) as EverydayRight[];

/** One thing a custom role can allow: an everyday right or a capability. */
export type RolePermission = EverydayRight | Capability;
export const ROLE_PERMISSION_KEYS: readonly RolePermission[] = [
  ...EVERYDAY_RIGHT_KEYS,
  ...CAPABILITY_KEYS,
];

export function isRolePermission(value: string): value is RolePermission {
  return Object.hasOwn(EVERYDAY_RIGHTS, value) || isCapability(value);
}

export function rolePermissionLabel(key: RolePermission): string {
  return isCapability(key) ? CAPABILITIES[key].label : EVERYDAY_RIGHTS[key].label;
}

/** Limits on custom roles (spec 51.9). */
export const ROLE_LIMITS = { perWorkspace: 50, nameMax: 40, descriptionMax: 240 } as const;

/** Whether a name is one of the built-in roles', which a custom role can't take. */
export function isBuiltInRoleName(name: string): boolean {
  return Object.values(ROLE_LABELS).some((label) => label.toLowerCase() === name.toLowerCase());
}

/** Kinds of objects an access policy's scope can name (spec 04 4.7, 32.13). */
export const SCOPE_KINDS = [
  "project",
  "environment",
  "service",
  "server",
  "git_account",
  "backup_destination",
  "notification_channel",
  "dns_zone",
  "ssh_key",
] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

/** The kinds given one by one beside the project tree: a flat list each (spec 32.13). */
export const FLAT_SCOPE_KINDS = [
  "server",
  "git_account",
  "backup_destination",
  "notification_channel",
  "dns_zone",
  "ssh_key",
] as const;
export type FlatScopeKind = (typeof FLAT_SCOPE_KINDS)[number];

/**
 * Where each flat kind lives in a scope (`allServers` / `serverIds` …), and what the access
 * dialogs call it: the section's title, its "All …, including new ones" choice, and the one
 * sentence that says what giving it covers (spec 32.13).
 */
export const FLAT_SCOPE_INFO = {
  server: {
    all: "allServers",
    ids: "serverIds",
    title: "Servers",
    allLabel: "All servers, including new ones",
    covers:
      "A server given is theirs to see and deploy to; managing it, with Add and remove servers, includes its terminal and containers, so it reaches everything on it.",
    empty: "No servers yet. Servers you add appear here.",
  },
  git_account: {
    all: "allGitAccounts",
    ids: "gitAccountIds",
    title: "Git accounts",
    allLabel: "All Git accounts, including other people's private ones",
    covers:
      "A Git account given lets them deploy from its repositories; it doesn't give the services that use it.",
    empty:
      "No Git accounts yet. Accounts connected later appear here; ones shared with everyone are always included.",
  },
  backup_destination: {
    all: "allBackupDestinations",
    ids: "backupDestinationIds",
    title: "Backup destinations",
    allLabel: "All backup destinations, including new ones",
    covers:
      "A destination given can be chosen for their services' backups; it doesn't give other services' backups stored there.",
    empty: "No backup destinations yet. Destinations added later appear here.",
  },
  notification_channel: {
    all: "allNotificationChannels",
    ids: "notificationChannelIds",
    title: "Notification channels",
    allLabel: "All notification channels, including new ones",
    covers:
      "A channel given shows to them only with Manage notification channels, which also lets them change it; it gives nothing it reports on.",
    empty: "No notification channels yet. Channels added later appear here.",
  },
  dns_zone: {
    all: "allDnsZones",
    ids: "dnsZoneIds",
    title: "DNS zones",
    allLabel: "All DNS zones, including new ones",
    covers:
      "A DNS zone given can hold their services' hostnames; they also need Manage DNS to see it and change its records, and records of services they weren't given stay hidden.",
    empty: "No DNS zones yet. Zones connected later appear here.",
  },
  ssh_key: {
    all: "allSshKeys",
    ids: "sshKeyIds",
    title: "SSH keys",
    allLabel: "All SSH keys, including new ones",
    covers:
      "An SSH key given can be picked for their servers and Git sources; it doesn't give the servers that sign in with it.",
    empty: "No SSH keys yet. Keys added later appear here.",
  },
} as const satisfies Record<
  FlatScopeKind,
  { all: string; ids: string; title: string; allLabel: string; covers: string; empty: string }
>;

/** The one stated exception, under the projects tree (spec 32.13). */
export const PROJECT_SCOPE_COVERS =
  "A ticked project or environment with nothing ticked inside it covers everything in it, including what's added later.";

/**
 * What people read where something they weren't given would otherwise show (spec 32.23a). None
 * of these names, counts or echoes anything: a taken name or address reads the same whatever
 * holds it, and a refusal says only that something not given is in the way.
 */
export const ACCESS_MESSAGES = {
  nameTaken: "That name is already taken in this workspace.",
  addressTaken: "That address and port are already used in this workspace.",
  projectHasUngiven: "This project has things you weren't given, so you can't delete it.",
  environmentHasUngiven: "This environment has services you weren't given, so you can't delete it.",
  environmentDefaultHasUngiven:
    "This environment has services you weren't given, so you can't change its default domain.",
  gitProviderUsedByUngiven:
    "This Git provider is used by services you weren't given, so you can't delete it.",
  firstZoneHasUngiven:
    "This workspace has services you weren't given, so you can't connect its first DNS zone.",
  zoneHasUngiven:
    "This DNS zone has hostnames of services you weren't given, so you can't remove it.",
  sshKeyUsedByUngiven: "This SSH key is used by things you weren't given, so you can't delete it.",
  serverHasUngiven: "This server runs services you weren't given, so it can't be removed.",
  sharedChatHidden: "Parts of this chat are about things you weren't given, so they're hidden.",
  fileOnlyForAuthor: "Only the person who attached this file can open it.",
} as const;

// ---- Channels and schedules whose person left (spec 32.28f)

/** A notification channel or shared-volume backup schedule that runs for one person. */
export interface StoppedThing {
  kind: "channel" | "schedule";
  id: string;
  /** What it's called in lists: the channel's name, or "Backups of <volume> (<service>)". */
  name: string;
  /** For a schedule, the service whose Backups tab shows it. */
  serviceId: string | null;
}

/** What a shared-volume backup schedule is called where it's listed by name. */
export function volumeScheduleName(volume: string, service: string): string {
  return `Backups of ${volume} (${service})`;
}

/** One stopped thing in a sentence: "Channel Ops" or "Backups of data (web)". */
export function stoppedThingText(thing: Pick<StoppedThing, "kind" | "name">): string {
  return thing.kind === "channel" ? `Channel ${thing.name}` : thing.name;
}

/**
 * The removal dialog's line about what stops (spec 32.28f), or null when nothing does: the
 * notification channels and shared-volume backup schedules that run for that person.
 */
export function stopsOnRemovalText(
  things: readonly Pick<StoppedThing, "kind" | "name">[],
): string | null {
  if (things.length === 0) return null;
  return `These stop until someone takes them over: ${things.map(stoppedThingText).join(", ")}.`;
}

/** The badge on a channel or schedule whose person left the workspace (spec 32.28f). */
export function personLeftText(name: string): string {
  return `Stopped: ${name} left the workspace`;
}

/**
 * Take over's answer when someone else took the channel or schedule over first (spec 32.29c):
 * `name` is the person it belongs to now.
 */
export function alreadyTakenOverText(name: string): string {
  return `${name} already took this over.`;
}

/** Limits on access policies (spec 04 4.7). */
export const POLICY_LIMITS = {
  perWorkspace: 100,
  nameMax: 60,
  descriptionMax: 240,
} as const;

/** A workspace holds at most this many members (spec 04 4.5). */
export const MEMBER_LIMIT = 100;

export const AGENT_POLICY_GROUPS = [
  "Projects",
  "Apps and services",
  "SSH keys",
  "Servers and access",
  "Production",
] as const;

/**
 * The Agent's switches per workspace, with the defaults that apply to new workspaces and to
 * workspaces that never saved the page (spec 19 19.9).
 */
export const AGENT_POLICIES = {
  "projects.create": { group: "Projects", label: "Create projects", default: true },
  "projects.rename": {
    group: "Projects",
    label: "Rename and describe projects (also covers creating environments)",
    default: true,
  },
  "projects.delete-without-production": {
    group: "Projects",
    label: "Delete projects without production",
    default: false,
  },
  "services.configure": {
    group: "Apps and services",
    label: "Create and configure services",
    default: true,
  },
  "services.import-git": {
    group: "Apps and services",
    label: "Import from Git (needs Create and configure)",
    default: true,
  },
  "services.assign-domains": {
    group: "Apps and services",
    label: "Assign domains (needs Create and configure)",
    default: true,
  },
  "services.deploy": {
    group: "Apps and services",
    label: "Deploy and run services",
    default: true,
  },
  "tasks.run": { group: "Apps and services", label: "Create and run tasks", default: true },
  "ssh-keys.add": {
    group: "SSH keys",
    label: "Add SSH keys (through the secure form)",
    default: true,
  },
  "ssh-keys.read": { group: "SSH keys", label: "Read SSH keys", default: false },
  "ssh-keys.rename": { group: "SSH keys", label: "Rename SSH keys", default: false },
  "ssh-keys.delete": { group: "SSH keys", label: "Delete SSH keys", default: false },
  "servers.setup": {
    group: "Servers and access",
    label: "Add and set up servers (also covers editing servers and running setup)",
    default: true,
  },
  "servers.remove": { group: "Servers and access", label: "Remove servers", default: false },
  "servers.commands-read": {
    group: "Servers and access",
    label: "Run read-only commands on servers",
    default: true,
  },
  "servers.commands": {
    group: "Servers and access",
    label: "Run commands that change servers (each one confirmed)",
    default: true,
  },
  "keys.ask-model-key": {
    group: "Servers and access",
    label: "Ask for a model key in chat",
    default: true,
  },
  production: { group: "Production", label: "Change production environments", default: false },
} as const satisfies Record<
  string,
  { group: (typeof AGENT_POLICY_GROUPS)[number]; label: string; default: boolean }
>;

export type AgentPolicy = keyof typeof AGENT_POLICIES;
export const AGENT_POLICY_KEYS = Object.keys(AGENT_POLICIES) as AgentPolicy[];
export type AgentPolicySwitches = Record<AgentPolicy, boolean>;

/**
 * One line per switch on Settings → Agent policies: what it lets the Agent do, in the words of
 * the visual reference (spec 19.9, 21.10). Rollbacks are not in 1.0, so "Deploy and run
 * services" doesn't mention them.
 */
export const AGENT_POLICY_DESCRIPTIONS: Record<AgentPolicy, string> = {
  "projects.create": "Create a new project when you ask for one.",
  "projects.rename": "Change a project's name and description.",
  "projects.delete-without-production":
    "Delete a project and wipe its services from their servers when you ask, only if none of its environments is production. You confirm the list of services first.",
  "services.configure":
    "Create apps from Docker images, Compose services and databases, and change their build, ports, mounts and auto deploy. Git imports and domains below need this on.",
  "services.import-git":
    "Read your connected Git providers, repositories and branches, and create apps from them or from a Git URL.",
  "services.assign-domains": "Attach a domain to a service.",
  "services.deploy": "Deploy, redeploy, start, stop and restart services.",
  "tasks.run":
    "Create, change and run scheduled tasks. You paste each script in a form in the chat; the Agent never writes or sees it until it's saved.",
  "ssh-keys.add":
    "Show a secure form in the chat to generate or paste a key when one is needed. Only the key's name reaches the Agent.",
  "ssh-keys.read":
    "List saved keys by name and fingerprint, so the Agent can pick one for a server or a private repository.",
  "ssh-keys.rename": "Change a saved key's name or description. The key itself never changes.",
  "ssh-keys.delete": "Delete a saved key when you ask. Keys a server still uses are refused.",
  "servers.setup":
    "Add a server you name and run server setup on it (Docker, Traefik, monitoring).",
  "servers.remove":
    "Remove a server from Nearzero when you ask. Servers that still run services are refused.",
  "servers.commands-read":
    "Sign in to a server over SSH and run commands that only look: logs, disk, processes, ports, Docker and network checks. Needs your right to manage that server.",
  "servers.commands":
    "Run commands that change a server, such as restarting a service or editing a file. You see each exact command and run it or not; dangerous ones carry a warning.",
  "keys.ask-model-key":
    "When no key is added, an owner or admin can paste it right in the chat. When off, keys are added only in API keys.",
  production:
    "Let the policies above apply to environments marked production too. When off, the Agent can read production and plan changes, but can't deploy, create or change anything there.",
};

/** The SSH keys group's short intro on Settings → Agent policies (spec 19.9, 21.10). */
export const AGENT_POLICY_SSH_KEYS_INTRO =
  "What the Agent may do with the organization's SSH keys. It never sees a private key: keys are added through a secure form in the chat and saved straight to the key store.";

/** Policies that only work together with "Create and configure services". */
export const AGENT_POLICIES_NEEDING_CONFIGURE: readonly AgentPolicy[] = [
  "services.import-git",
  "services.assign-domains",
];

/** Typed to turn on production changes; the control plane checks it too (spec 19 19.9). */
export const PRODUCTION_CONFIRMATION_PHRASE = "ALLOW PRODUCTION AGENT ACTIONS";

export function defaultAgentPolicies(): AgentPolicySwitches {
  const result = {} as AgentPolicySwitches;
  for (const key of AGENT_POLICY_KEYS) result[key] = AGENT_POLICIES[key].default;
  return result;
}
