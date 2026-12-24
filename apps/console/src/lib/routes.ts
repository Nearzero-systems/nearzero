import type { Capability } from "@nearzero/shared/browser";

/**
 * Console addresses. Every dashboard page lives under /<workspace-slug>/dashboard/... (spec 4.4).
 */

/** Documentation, Support and the places Nearzero is on open outside the console (spec 50.18). */
export const DOCS_URL = "https://nearzero.dev/docs";
export const SUPPORT_EMAIL = "support@nearzero.dev";
export const SUPPORT_URL = `mailto:${SUPPORT_EMAIL}`;
export const DISCORD_URL = "https://discord.gg/CmnygJepAn";
export const GITHUB_URL = "https://github.com/Nearzero-systems/nearzero";
/** Nearzero's profile on X. Its icon shows in the menu once there is an address. */
export const X_URL: string | null = null;

/** The icons at the menu's bottom, in order; one without an address is left out. */
export function socialLinks(): { icon: "discord" | "x" | "github"; label: string; href: string }[] {
  return [
    { icon: "discord" as const, label: "Get support on Discord", href: DISCORD_URL },
    { icon: "x" as const, label: "Nearzero on X", href: X_URL },
    { icon: "github" as const, label: "Nearzero on GitHub", href: GITHUB_URL },
  ].flatMap(({ icon, label, href }) => (href ? [{ icon, label, href }] : []));
}

/**
 * Nearzero's source at a release (spec 41): AGPL 3.0 section 13 offers it to everyone who uses
 * the console, so Settings → About links to it.
 */
export function sourceUrl(version: string): string {
  return `${GITHUB_URL}/tree/v${encodeURIComponent(version)}`;
}

export const PROJECT_SECTIONS = ["overview", "services", "logs", "variables"] as const;
export type ProjectSection = (typeof PROJECT_SECTIONS)[number];

/** Each project section's name in its column, its tabs and its page title. */
export const PROJECT_SECTION_LABELS: Record<ProjectSection, string> = {
  overview: "Overview",
  services: "Services",
  logs: "Logs",
  variables: "Shared variables",
};

/**
 * What a project's Logs show a person: the requests to its services (the request log, for those
 * who see Analytics) and their services' own output (everyone who can see a service may read its
 * logs, spec 22.3 "see this service's deployments and logs"). The section shows when either does.
 */
export function projectLogsViews(access: { can: { analytics: boolean } }): {
  requests: boolean;
  output: boolean;
} {
  return { requests: access.can.analytics, output: true };
}

export const SETTINGS_ENTRIES = [
  { key: "about", label: "About Nearzero", path: "" },
  // The person's own account, open to everyone (spec 51.8). Its page is outside settings/.
  { key: "profile", label: "Profile", path: "profile" },
  { key: "domain", label: "Domain", path: "domain" },
  { key: "members", label: "Members & access", path: "members" },
  { key: "security", label: "Sign-in & security", path: "security" },
  { key: "audit-log", label: "Audit log", path: "audit-log" },
  { key: "agent-policies", label: "Agent policies", path: "agent-policies" },
  { key: "api-keys", label: "API keys", path: "api-keys" },
  { key: "git-providers", label: "Git providers", path: "git-providers" },
  { key: "router-files", label: "Traefik", path: "router-files" },
  { key: "backups", label: "Backups", path: "backups" },
  { key: "status-page", label: "Status page", path: "status-page" },
  { key: "channels", label: "Notifications", path: "channels" },
] as const;
export type SettingsKey = (typeof SETTINGS_ENTRIES)[number]["key"];

export function dashboardPath(workspace: string, rest = ""): string {
  const tail = rest.replace(/^\/+/, "");
  return `/${encodeURIComponent(workspace)}/dashboard${tail ? `/${tail}` : ""}`;
}

export function agentPath(workspace: string): string {
  return dashboardPath(workspace, "agent");
}

export function projectsPath(workspace: string): string {
  return dashboardPath(workspace, "projects");
}

export function projectPath(
  workspace: string,
  projectId: string,
  environmentId: string,
  section: ProjectSection = "overview",
): string {
  return dashboardPath(
    workspace,
    `projects/${encodeURIComponent(projectId)}/${encodeURIComponent(environmentId)}/${section}`,
  );
}

/** The new-application page (spec 6.1); the environment switcher keeps it. */
export function newApplicationPath(
  workspace: string,
  projectId: string,
  environmentId: string,
): string {
  return dashboardPath(
    workspace,
    `projects/${encodeURIComponent(projectId)}/${encodeURIComponent(environmentId)}/new-application`,
  );
}

/** Tabs of a service's page, per kind (spec 6.2, 8.2). Compose is one page of sections (7.2). */
// The original's tabs first, in its order (spec 21.10), then the ones 1.0 adds.
export const SERVICE_TABS = {
  // Previews only for an app that builds from a Git repository (lib/previews.ts).
  application: ["overview", "previews", "settings", "variables", "backups", "logs", "advanced"],
  database: ["overview", "settings", "variables", "backups", "logs"],
  compose: ["overview"],
} as const;
export type ServiceTab =
  | "overview"
  | "previews"
  | "logs"
  | "variables"
  | "advanced"
  | "backups"
  | "settings";

export const SERVICE_TAB_LABELS: Record<ServiceTab, string> = {
  overview: "Overview",
  previews: "Previews",
  logs: "Logs",
  variables: "Variables",
  advanced: "Advanced",
  backups: "Backups",
  settings: "Settings",
};

export function servicePath(
  workspace: string,
  projectId: string,
  environmentId: string,
  serviceId: string,
  tab: ServiceTab = "overview",
): string {
  const base = `projects/${encodeURIComponent(projectId)}/${encodeURIComponent(environmentId)}/services/${encodeURIComponent(serviceId)}`;
  return dashboardPath(workspace, tab === "overview" ? base : `${base}/${tab}`);
}

/** Infrastructure → Firewall: its five tabs, each for one server (?server=). */
export const FIREWALL_SECTIONS = [
  { key: "overview", label: "Overview", path: "" },
  { key: "traffic", label: "Traffic", path: "traffic" },
  { key: "rules", label: "Rules", path: "rules" },
  { key: "addresses", label: "Addresses", path: "addresses" },
  { key: "settings", label: "Settings", path: "settings" },
] as const;
export type FirewallSection = (typeof FIREWALL_SECTIONS)[number]["key"];

export function firewallPath(
  workspace: string,
  section: FirewallSection = "overview",
  query: Record<string, string | undefined> = {},
): string {
  const entry = FIREWALL_SECTIONS.find((item) => item.key === section);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  const search = params.toString();
  return `${dashboardPath(workspace, `firewall${entry?.path ? `/${entry.path}` : ""}`)}${search ? `?${search}` : ""}`;
}

export function settingsPath(workspace: string, key: SettingsKey = "about"): string {
  if (key === "profile") return dashboardPath(workspace, "profile");
  const entry = SETTINGS_ENTRIES.find((item) => item.key === key);
  return dashboardPath(workspace, `settings${entry?.path ? `/${entry.path}` : ""}`);
}

/** Where single sign-on is set up and changed (spec 49.4). */
export function ssoSettingsPath(workspace: string): string {
  return `${settingsPath(workspace, "security")}/single-sign-on`;
}

export function isProjectSection(value: string | undefined): value is ProjectSection {
  return (PROJECT_SECTIONS as readonly string[]).includes(value ?? "");
}

/** The dashboard path after the workspace slug, so switching workspaces keeps the page. */
export function pathAfterWorkspace(pathname: string): string {
  const match = pathname.match(/^\/[^/]+\/dashboard(\/.*)?$/);
  return match?.[1] ?? "";
}

/** What the settings hub says to someone who opens an entry they can't use (spec 18.1). */
export const NO_ACCESS_MESSAGE = "You do not have access to this section.";

export interface SettingsAudience {
  role: "owner" | "admin" | "member";
  isInstanceAdmin: boolean;
  capabilities: readonly Capability[];
  can: {
    manageMembers: boolean;
    manageAgentPolicies: boolean;
    manageApiKeys: boolean;
    /** Settings → Backups and Channels with something in them for the person (spec 32.13). */
    backups?: boolean;
    channels?: boolean;
    /** Settings → Status page: owners and admins (spec 47.3). */
    statusPage?: boolean;
    /** Settings → Sign-in & security and Audit log: owners and admins (spec 49). */
    security?: boolean;
    audit?: boolean;
  };
  /** The person may use at least one Git account (shared, granted, or their own). */
  usesGitAccounts?: boolean;
}

/**
 * Which settings entries a person can use (spec 18.1). Hidden entries also refuse direct access
 * by address. Members see Git providers, Router files, Backups and Channels when they hold the
 * capability that opens them (GET /workspace lists the person's own capabilities); Git providers
 * also when they may use a Git account someone shared with them (spec 16.1).
 */
export function settingsVisibility(audience: SettingsAudience): Record<SettingsKey, boolean> {
  const manager = audience.role === "owner" || audience.role === "admin";
  const holds = (capability: Capability) => manager || audience.capabilities.includes(capability);
  return {
    about: true,
    profile: true,
    // The console's own domain is the install's, set up by its administrators (spec 32.5, 10.9).
    domain: audience.isInstanceAdmin,
    members: audience.can.manageMembers,
    "agent-policies": audience.can.manageAgentPolicies,
    "api-keys": audience.can.manageApiKeys,
    "git-providers": holds("git.connect-own") || audience.usesGitAccounts === true,
    // Owners and admins hold "See router files" for their workspace's servers (spec 22.3).
    "router-files": audience.isInstanceAdmin || holds("router-files.read"),
    // Only with something in them for the person: a destination they were given, or the right
    // to add one (spec 32.13).
    backups:
      audience.can.backups ??
      (holds("backups.manage-destinations") || holds("backups.use-destinations")),
    // The workspace's public status page: owners and admins (spec 47.3).
    "status-page": audience.can.statusPage ?? manager,
    security: audience.can.security ?? manager,
    "audit-log": audience.can.audit ?? manager,
    channels: audience.can.channels ?? holds("notifications.manage"),
  };
}
