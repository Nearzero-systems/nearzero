/**
 * What each recorded event says in the audit log (spec 49.7): the area it is filtered by, a short
 * title, and a sentence made from its details and the name of what it was done to. Adding a
 * recordAudit call means adding its line here; test/audit-log.test.ts checks that every action in
 * the source has one.
 */

export const AUDIT_AREAS = {
  "sign-in": "Sign-in",
  people: "People",
  security: "Security",
  projects: "Projects and services",
  deployments: "Deployments",
  servers: "Servers",
  domains: "Domains",
  backups: "Backups",
  tasks: "Tasks",
  agent: "Agent",
  settings: "Settings",
} as const;
export type AuditArea = keyof typeof AUDIT_AREAS;

/** The first word of an action, before its dot, and the area it belongs to. */
const NAMESPACES: Record<string, AuditArea> = {
  auth: "sign-in",
  member: "people",
  person: "people",
  policy: "people",
  scim: "people",
  role: "people",
  security: "security",
  sso: "security",
  audit: "security",
  "audit-copy": "security",
  project: "projects",
  environment: "projects",
  service: "projects",
  variables: "projects",
  compose: "projects",
  deployment: "deployments",
  server: "servers",
  host: "servers",
  runner: "servers",
  "runner-link": "servers",
  "ssh-key": "servers",
  "router-file": "servers",
  terminal: "servers",
  firewall: "servers",
  command: "servers",
  hostname: "domains",
  certificate: "domains",
  "dns-zone": "domains",
  "dns-record": "domains",
  "environment-default": "domains",
  console: "domains",
  backup: "backups",
  "backup-destination": "backups",
  "backup-schedule": "backups",
  task: "tasks",
  agent: "agent",
  "agent-session": "agent",
  "agent-policies": "agent",
  keys: "agent",
  workspace: "settings",
  "email-settings": "settings",
  "notification-channel": "settings",
  "status-page": "settings",
  "git-provider": "settings",
  analytics: "settings",
};

/** Actions that belong to another area than their first word says. */
const EXCEPTIONS: Record<string, AuditArea> = {
  "service.deploy-requested": "deployments",
  "service.rollback-requested": "deployments",
  "service.push-deploys-resumed": "deployments",
  "person.two-factor-enabled": "security",
  "person.two-factor-disabled": "security",
  "person.two-factor-reset": "security",
  "person.backup-codes-regenerated": "security",
  "person.password-changed": "security",
  "command.reset-password": "security",
  "command.reset-two-factor": "security",
  "command.create-owner": "security",
};

export function areaOf(action: string): AuditArea {
  return EXCEPTIONS[action] ?? NAMESPACES[action.split(".")[0] ?? ""] ?? "settings";
}

/** What to look for in the database for one area. */
export function areaActions(area: AuditArea): {
  namespaces: string[];
  actions: string[];
  except: string[];
} {
  return {
    namespaces: Object.keys(NAMESPACES).filter((name) => NAMESPACES[name] === area),
    actions: Object.keys(EXCEPTIONS).filter((action) => EXCEPTIONS[action] === area),
    except: Object.keys(EXCEPTIONS).filter((action) => EXCEPTIONS[action] !== area),
  };
}

export type AuditDetails = Record<string, unknown>;
type Say = (details: AuditDetails, target: string | null) => string;
type Line = readonly [title: string, say?: Say];

const str = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;
const role = (value: unknown): string => {
  const name = str(value);
  return name ? `${name[0]?.toUpperCase()}${name.slice(1)}` : "another role";
};
const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const count = (value: unknown, one: string, many: string): string => {
  const n = Array.isArray(value) ? value.length : Number(value ?? 0);
  return `${n} ${n === 1 ? one : many}`;
};

/**
 * The line when the thing's name isn't known any more: "Added the project" reads "Added a project
 * that no longer exists", and "Restarted" reads "Restarted something that no longer exists".
 */
const GONE = "that no longer exists";
function unnamed(words: string, after = ""): string {
  const thing = /^(.*\b)the ((?:[\w-]+ ?){1,3})$/.exec(words);
  const noun = thing?.[2] ?? "";
  if (/'s \w+$/.test(words)) return words;
  if (!thing || /\b(?:of|on|for|with|to)$/.test(noun)) return `${words} something ${GONE}${after}`;
  const article = /^(?:[aeio]|SSH)/i.test(noun) ? "an" : "a";
  return `${thing[1]}${article} ${noun} ${GONE}${after}`;
}

/** "Verb name". */
const verb =
  (words: string, after = ""): Say =>
  (_details, target) =>
    target ? `${words} ${target}${after}` : unnamed(words, after);
const named =
  (words: string, key = "name"): Say =>
  (details, target) => {
    const name = str(details[key]) ?? target;
    return name ? `${words} ${name}` : unnamed(words);
  };

const PROVIDER_NAMES: Record<string, string> = {
  openrouter: "OpenRouter",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  xai: "xAI",
  mistral: "Mistral",
};
const provider = (value: unknown): string =>
  PROVIDER_NAMES[str(value) ?? ""] ?? str(value) ?? "a provider";

/** "the audit log copy Splunk", or "an audit log copy" once its name is gone. */
const copyName = (details: AuditDetails, target: string | null): string => {
  const name = str(details.name) ?? target;
  return name ? `the audit log copy ${name}` : "an audit log copy";
};

export const AUDIT_LINES: Record<string, Line> = {
  // Sign-in
  "auth.sign-in": [
    "Signed in",
    (d) =>
      str(d.connection)
        ? `Signed in with ${d.connection}`
        : d.secondFactor
          ? "Signed in with a password and a two-factor code"
          : "Signed in with a password",
  ],
  "auth.sign-in-failed": ["Sign-in failed", () => "Sign-in failed: wrong email or password"],
  "auth.two-factor-failed": ["Two-factor failed", () => "Sign-in failed: wrong two-factor code"],
  "auth.sso-refused": [
    "Single sign-on refused",
    (d) =>
      `Sign-in with ${str(d.connection) ?? "single sign-on"} refused: ${str(d.reason) ?? "no reason was recorded"}`,
  ],
  "auth.sign-out": ["Signed out"],
  "auth.session-ended": [
    "Session ended",
    (d) =>
      d.all
        ? "Signed out everywhere else"
        : `Signed out another session (${str(d.device) ?? "unknown browser"})`,
  ],
  "auth.registered": ["Account created", () => "Created an account from an invitation"],

  // People
  "member.invited": [
    "Invited someone",
    (d) => `Invited ${str(d.email) ?? "someone"} as ${role(d.role)}`,
  ],
  "member.invitation-resent": [
    "Invitation sent again",
    (d) => `Sent ${str(d.email) ?? "someone"}'s invitation again`,
  ],
  "member.invitation-cancelled": [
    "Invitation cancelled",
    (d) => `Cancelled ${str(d.email) ?? "someone"}'s invitation`,
  ],
  "member.invitation-declined": ["Invitation declined", () => "Declined the invitation"],
  "member.joined": ["Joined", (d) => `Joined the workspace as ${role(d.role)}`],
  "member.added-with-password": [
    "Added someone",
    (d) => `Added ${str(d.email) ?? "someone"} as ${role(d.role)} with a password`,
  ],
  "member.role-changed": [
    "Role changed",
    (d, t) =>
      `Changed ${t ?? str(d.email) ?? "someone"}'s role from ${role(d.from)} to ${role(d.to)}`,
  ],
  "member.access-changed": [
    "Access changed",
    (_d, t) => `Changed what ${t ?? "someone"} can reach`,
  ],
  "member.removed": [
    "Removed someone",
    (d, t) => `Removed ${t ?? str(d.email) ?? "someone"} from the workspace`,
  ],
  "person.email-change-requested": [
    "Email change asked for",
    (d) => `Asked to change the email address to ${str(d.to) ?? "a new one"}`,
  ],
  "person.email-changed": [
    "Email changed",
    (d) =>
      `Changed the email address from ${str(d.from) ?? "the old one"} to ${str(d.to) ?? "a new one"}`,
  ],
  "person.email-set": ["Email set", (_d, t) => `Set ${t ?? "someone"}'s email address`],
  "person.email-confirmed": ["Email confirmed", (_d, t) => `Confirmed ${t ?? "an"} email address`],
  "role.created": ["Role added", named("Added the role")],
  "role.updated": ["Role changed", named("Changed the role")],
  "role.deleted": ["Role deleted", named("Deleted the role")],
  "policy.created": ["Access policy added", named("Added the access policy")],
  "policy.updated": ["Access policy changed", named("Changed the access policy")],
  "policy.deleted": ["Access policy deleted", named("Deleted the access policy")],
  "scim.user-added": [
    "Added by SCIM",
    (d, t) => `Added ${t ?? str(d.email) ?? "someone"} as ${role(d.role)}`,
  ],
  "scim.user-linked": [
    "Linked by SCIM",
    (d, t) => `Began managing ${t ?? str(d.email) ?? "someone"}, who was already a member`,
  ],
  "scim.user-updated": ["Updated by SCIM", (d, t) => `Updated ${t ?? str(d.email) ?? "someone"}`],
  "scim.user-turned-off": [
    "Turned off by SCIM",
    (d, t) => `Took ${t ?? str(d.email) ?? "someone"} out of the workspace and signed them out`,
  ],
  "scim.user-turned-on": [
    "Turned on by SCIM",
    (d, t) => `Put ${t ?? str(d.email) ?? "someone"} back in the workspace`,
  ],

  // Security
  "person.two-factor-enabled": ["Two-factor turned on", () => "Turned on two-factor sign-in"],
  "person.two-factor-disabled": ["Two-factor turned off", () => "Turned off two-factor sign-in"],
  "person.two-factor-reset": [
    "Two-factor reset",
    (_d, t) => `Reset ${t ?? "someone"}'s two-factor sign-in`,
  ],
  "person.backup-codes-regenerated": ["New backup codes", () => "Made new two-factor backup codes"],
  "person.password-changed": ["Password changed", () => "Changed their password"],
  "command.reset-password": [
    "Password reset on the server",
    (_d, t) => `Reset ${t ?? "someone"}'s password with a command on the server`,
  ],
  "command.reset-two-factor": [
    "Two-factor reset on the server",
    (_d, t) => `Reset ${t ?? "someone"}'s two-factor sign-in with a command on the server`,
  ],
  "command.create-owner": ["Owner created", () => "Created the owner's account on the server"],
  "security.two-factor-required": [
    "Two-factor required",
    () => "Required two-factor sign-in for the workspace",
  ],
  "security.two-factor-optional": [
    "Two-factor made optional",
    () => "Stopped requiring two-factor sign-in",
  ],
  "security.sso-required": [
    "Single sign-on required",
    () => "Required single sign-on for the workspace",
  ],
  "security.sso-optional": [
    "Single sign-on made optional",
    () => "Stopped requiring single sign-on",
  ],
  "security.session-length-changed": [
    "Session length changed",
    (d) =>
      `Changed how long people stay signed in without activity to ${str(d.label) ?? "a new time"}`,
  ],
  "security.audit-retention-changed": [
    "Audit retention changed",
    (d) => `Changed how long audit events are kept to ${str(d.label) ?? "a new time"}`,
  ],
  "security.access-report-downloaded": [
    "Access report downloaded",
    () => "Downloaded the access report",
  ],
  "audit.exported": [
    "Audit log exported",
    (d) =>
      `Exported ${count(d.events, "audit event", "audit events")} as ${str(d.format) ?? "a file"}`,
  ],
  // Copies of the audit log (spec 52.6)
  "audit-copy.added": ["Audit log copy added", named("Added the audit log copy")],
  "audit-copy.changed": ["Audit log copy changed", named("Changed the audit log copy")],
  "audit-copy.tested": [
    "Audit log copy tested",
    (d, target) =>
      `Sent a test to ${copyName(d, target)}${d.arrived === false ? ", and it didn't arrive" : ""}`,
  ],
  "audit-copy.secret-changed": [
    "Audit log copy given a new secret",
    named("Made a new signing secret for the audit log copy"),
  ],
  "audit-copy.removed": ["Audit log copy removed", named("Removed the audit log copy")],
  "audit-copy.failed": [
    "Audit log copy failing",
    (d, target) => {
      const reason = str(d.reason);
      return `${capital(copyName(d, target))} is failing${reason ? `: ${reason.replace(/\.$/, "")}` : ""}`;
    },
  ],
  "sso.saved": [
    "Single sign-on saved",
    (d) => `Saved the single sign-on connection ${str(d.name) ?? ""}`.trim(),
  ],
  "sso.turned-on": ["Single sign-on turned on", named("Turned on single sign-on with")],
  "sso.turned-off": ["Single sign-on turned off", named("Turned off single sign-on with")],
  "sso.removed": ["Single sign-on removed", named("Removed the single sign-on connection")],
  "sso.tested": [
    "Single sign-on tested",
    (d) =>
      d.ok === false
        ? `Tested single sign-on with ${str(d.name) ?? "the connection"}: ${str(d.reason) ?? "it failed"}`
        : `Tested single sign-on with ${str(d.name) ?? "the connection"}: it works`,
  ],
  "scim.turned-on": ["SCIM turned on", () => "Turned on SCIM provisioning"],
  "scim.turned-off": ["SCIM turned off", () => "Turned off SCIM provisioning"],
  "scim.key-replaced": ["SCIM token replaced", () => "Made a new SCIM token"],

  // Projects and services
  "project.created": ["Project added", named("Added the project")],
  "project.updated": ["Project changed", verb("Changed the project")],
  "project.delete-started": ["Project deletion started", named("Started deleting the project")],
  "project.deleted": ["Project deleted", named("Deleted the project", "project")],
  "environment.created": ["Environment added", named("Added the environment")],
  "environment.updated": ["Environment changed", named("Changed the environment")],
  "environment.deleted": ["Environment deleted", named("Deleted the environment")],
  "service.created": ["Service added", named("Added the service")],
  "service.updated": ["Service settings changed", verb("Changed the settings of")],
  "service.source-changed": ["Service source changed", verb("Changed the source of")],
  "service.delete-started": [
    "Service deletion started",
    (d, t) =>
      str(d.name)
        ? `Started deleting the service ${d.name}`
        : `Started deleting ${count(d.services, "service", "services")}${t ? ` in ${t}` : ""}`,
  ],
  "service.deleted": [
    "Service deleted",
    (d) => {
      const removed = Array.isArray(d.removed) ? d.removed : [];
      const names = removed
        .map((item) =>
          item && typeof item === "object" ? str((item as AuditDetails).name) : str(item),
        )
        .filter((name): name is string => name !== null);
      return names.length > 0 ? `Deleted ${names.join(", ")}` : "Deleted a service";
    },
  ],
  "service.start": ["Service started", verb("Started")],
  "service.stop": ["Service stopped", verb("Stopped")],
  "service.restart": ["Service restarted", verb("Restarted")],
  "service.reload": ["Service reloaded", verb("Reloaded")],
  "service.made-public": [
    "Database opened to the internet",
    (d, t) => `Opened ${t ?? "a database"} to the internet${d.port ? ` on port ${d.port}` : ""}`,
  ],
  "service.made-private": ["Database closed to the internet", verb("Closed public access to")],
  "service.webhook-created": ["Deploy webhook made", verb("Made a deploy webhook for")],
  "service.webhook-replaced": ["Deploy webhook replaced", verb("Replaced the deploy webhook of")],
  "service.previews-changed": ["Preview settings changed", verb("Changed the previews of")],
  "service.preview-redeployed": [
    "Preview redeployed",
    (d, t) => `Redeployed the preview of pull request ${d.number ?? "?"}${t ? ` for ${t}` : ""}`,
  ],
  "service.preview-removed": [
    "Preview removed",
    (d, t) => `Removed the preview of pull request ${d.number ?? "?"}${t ? ` for ${t}` : ""}`,
  ],
  "compose.container-start": ["Container started", named("Started the container", "container")],
  "compose.container-stop": ["Container stopped", named("Stopped the container", "container")],
  "compose.container-restart": [
    "Container restarted",
    named("Restarted the container", "container"),
  ],
  "compose.container-kill": ["Container killed", named("Killed the container", "container")],
  "variables.saved": [
    "Variables saved",
    (d, t) => `Saved ${count(list(d.names), "variable", "variables")}${t ? ` of ${t}` : ""}`,
  ],

  // Deployments
  "service.deploy-requested": [
    "Deploy started",
    (d, t) => {
      const by = str(d.via);
      return `Started a deploy of ${t ?? "a service"}${by === "webhook" ? " through its webhook" : by ? " with a push" : ""}`;
    },
  ],
  "service.rollback-requested": ["Rollback started", verb("Rolled back", " to an earlier version")],
  "service.push-deploys-resumed": ["Push deploys resumed", verb("Resumed deploys on push for")],
  "deployment.cancelled": ["Deploy cancelled", verb("Cancelled a deploy of")],

  // Servers
  "server.added": ["Server added", named("Added the server")],
  "server.updated": ["Server changed", verb("Changed the server")],
  "server.setup-started": ["Server setup started", verb("Started setting up")],
  "server.setup-finished": [
    "Server setup finished",
    (d, t) =>
      d.result === "ready"
        ? `${t ?? "The server"} is set up`
        : `Setting up ${t ?? "the server"} failed`,
  ],
  "server.delete-started": ["Server removal started", named("Started removing the server")],
  "server.deleted": ["Server removed", named("Removed the server")],
  "server.alerts-changed": ["Server alerts changed", verb("Changed the alerts of")],
  "server.docker-cleanup-changed": [
    "Docker cleanup changed",
    (d, t) => `Turned ${d.enabled ? "on" : "off"} Docker cleanup on ${t ?? "a server"}`,
  ],
  "server.docker-cleanup-started": ["Docker cleanup started", verb("Started a Docker cleanup on")],
  "server.security-updates-changed": [
    "Security updates changed",
    (d, t) =>
      `Turned ${d.automatic ? "on" : "off"} automatic security updates on ${t ?? "a server"}`,
  ],
  "server.security-updates-started": [
    "Security updates started",
    verb("Started security updates on"),
  ],
  "server.restart-started": ["Server restarted", verb("Restarted")],
  "server.restart-finished": [
    "Server restart finished",
    (d, t) => {
      const server = t ?? "a server";
      const down = Array.isArray(d.down) ? d.down.length : 0;
      if (d.result === "failed") return `The restart of ${server} failed`;
      return down > 0
        ? `${server} came back from its restart with ${down === 1 ? "a service" : `${down} services`} down`
        : `${server} came back from its restart with everything running`;
    },
  ],
  "server.host-key-trusted": ["Server key trusted", verb("Trusted the new host key of")],
  "server.host-key-forgotten": ["Server key forgotten", verb("Forgot the host key of")],
  "server.runner-update-requested": ["Runner update started", verb("Started a runner update on")],
  "server.runner-update-finished": [
    "Runner update finished",
    (d, t) =>
      `${d.result === "updated" ? "Updated the runner on" : "The runner update failed on"} ${t ?? str(d.server) ?? "a server"}`,
  ],
  "host.workspace-allowed": [
    "Nearzero host shared",
    named("Let a workspace use the Nearzero host:"),
  ],
  "host.workspace-disallowed": [
    "Nearzero host unshared",
    named("Stopped a workspace using the Nearzero host:"),
  ],
  "runner.enrolled": ["Runner connected", verb("Connected the runner of")],
  "runner.join-token-issued": ["Runner token made", verb("Made a runner join token for")],
  "runner.revoked": ["Runner revoked", verb("Revoked the runner of")],
  "runner-link.previous-removed": [
    "Old runner certificate removed",
    () => "Removed the runners' previous certificate",
  ],
  "runner-link.rotate": [
    "Runner certificate prepared",
    () => "Prepared a new certificate for the runners",
  ],
  "runner-link.switch": [
    "Runner certificate switched",
    () => "Switched the runners to the new certificate",
  ],
  "runner-link.cancel": [
    "Runner certificate change cancelled",
    () => "Cancelled the runners' certificate change",
  ],
  "ssh-key.added": ["SSH key added", named("Added the SSH key")],
  "ssh-key.updated": ["SSH key changed", verb("Changed the SSH key")],
  "ssh-key.deleted": ["SSH key deleted", named("Deleted the SSH key")],
  "router-file.saved": [
    "Router file saved",
    (d, t) => `Saved the router file ${str(d.file) ?? ""}${t ? ` on ${t}` : ""}`,
  ],
  "terminal.opened": [
    "Terminal opened",
    (d, t) =>
      `Opened a terminal ${d.ssh ? "on" : "in"} ${(d.ssh ? null : str(d.container)) ?? t ?? "a container"}`,
  ],
  "firewall.published": ["Firewall published", verb("Published firewall rules on")],
  "firewall.strict-on": ["Strict mode turned on", verb("Turned on the firewall's strict mode on")],
  "firewall.strict-off": [
    "Strict mode turned off",
    verb("Turned off the firewall's strict mode on"),
  ],
  "command.servers-uninstall": [
    "Servers uninstalled",
    (d) =>
      `Removed Nearzero from ${list(d.servers).join(", ") || "servers"} with a command on the server`,
  ],

  // Domains
  "hostname.added": [
    "Hostname added",
    (d) => `Added ${str(d.hostname) ?? "a hostname"}${d.automatic ? " automatically" : ""}`,
  ],
  "hostname.connected": ["Hostname connected", named("Connected", "hostname")],
  "hostname.moved": ["Hostname moved", named("Moved", "hostname")],
  "hostname.disconnected": ["Hostname disconnected", named("Disconnected", "hostname")],
  "hostname.removed": ["Hostname removed", named("Removed", "hostname")],
  "certificate.uploaded": ["Certificate uploaded", named("Uploaded the certificate")],
  "certificate.updated": ["Certificate changed", named("Changed the certificate")],
  "certificate.deleted": ["Certificate deleted", named("Deleted the certificate")],
  "dns-zone.connected": ["DNS zone connected", named("Connected the DNS zone")],
  "dns-zone.updated": ["DNS zone changed", named("Changed the DNS zone")],
  "dns-zone.applied": [
    "DNS zones applied",
    (d) => `Applied ${count(d.zones, "DNS zone", "DNS zones")}`,
  ],
  "dns-zone.removed": ["DNS zone removed", named("Removed the DNS zone")],
  "dns-record.added": [
    "DNS record added",
    (d, t) => `Added the ${str(d.type) ?? "DNS"} record ${str(d.name) ?? ""}${t ? ` in ${t}` : ""}`,
  ],
  "dns-record.updated": [
    "DNS record changed",
    (d, t) =>
      `Changed the ${str(d.type) ?? "DNS"} record ${str(d.name) ?? ""}${t ? ` in ${t}` : ""}`,
  ],
  "dns-record.deleted": [
    "DNS record deleted",
    (d, t) =>
      `Deleted the ${str(d.type) ?? "DNS"} record ${str(d.name) ?? ""}${t ? ` in ${t}` : ""}`,
  ],
  "environment-default.changed": ["Default domain changed", verb("Changed the default domain of")],
  "console.server-ip-corrected": [
    "Server address corrected",
    (d) => `Corrected the server's address to ${str(d.ip) ?? "a new one"}`,
  ],
  "console.public-domain-configured": [
    "Console domain set",
    named("Set the console's domain to", "hostname"),
  ],
  "console.public-domain-removed": [
    "Console domain removed",
    named("Removed the console's domain", "hostname"),
  ],

  // Backups
  "backup-destination.added": ["Backup destination added", named("Added the backup destination")],
  "backup-destination.updated": [
    "Backup destination changed",
    verb("Changed the backup destination"),
  ],
  "backup-destination.deleted": [
    "Backup destination deleted",
    named("Deleted the backup destination"),
  ],
  "backup-schedule.added": [
    "Backup schedule added",
    (d) => `Added a backup schedule to ${str(d.destination) ?? "a destination"}`,
  ],
  "backup-schedule.updated": ["Backup schedule changed", () => "Changed a backup schedule"],
  "backup-schedule.taken-over": ["Backup schedule taken over", () => "Took over a backup schedule"],
  "backup-schedule.deleted": ["Backup schedule deleted", () => "Deleted a backup schedule"],
  "backup.run-requested": ["Backup started", () => "Started a backup"],
  "backup.restore-requested": [
    "Restore started",
    (d, t) => `Started restoring ${t ?? "a service"} from ${str(d.destination) ?? "a backup"}`,
  ],

  // Tasks
  "task.created": ["Task added", named("Added the task")],
  "task.updated": ["Task changed", named("Changed the task")],
  "task.deleted": ["Task deleted", named("Deleted the task")],
  "task.run-started": ["Task run", named("Ran the task")],
  "task.run-stopped": ["Task stopped", verb("Stopped the task")],

  // Agent
  "agent.refused": [
    "Agent refused",
    (d) => `The Agent was refused: ${words(str(d.capability) ?? "an action")} isn't allowed`,
  ],
  "agent.policy-allowed": ["Agent policy allowed", () => "Allowed what an Agent policy had off"],
  "agent.model-chosen": [
    "Agent model chosen",
    (d) => `Chose ${str(d.model) ?? "a model"} from ${provider(d.provider)} for the Agent`,
  ],
  "agent.server-command": [
    "Agent ran a command",
    (d, t) => `Ran a command on ${t ?? str(d.server) ?? "a server"} with the Agent`,
  ],
  "agent-session.shared": ["Agent chat shared", () => "Shared an Agent chat with the workspace"],
  "agent-session.unshared": ["Agent chat unshared", () => "Stopped sharing an Agent chat"],
  "agent-session.deleted": ["Agent chat deleted", () => "Deleted an Agent chat"],
  "agent-policies.saved": [
    "Agent policies changed",
    (d) => {
      const changed = d.changed && typeof d.changed === "object" ? Object.keys(d.changed) : [];
      return `Changed ${count(changed, "Agent policy", "Agent policies")}`;
    },
  ],
  "keys.model-saved": ["AI key saved", (d) => `Saved the ${provider(d.provider)} key`],
  "keys.model-removed": ["AI key removed", (d) => `Removed the ${provider(d.provider)} key`],
  "keys.research-saved": ["Research key saved", () => "Saved the research key"],
  "keys.research-removed": ["Research key removed", () => "Removed the research key"],

  // Settings
  "workspace.created": ["Workspace added", named("Added the workspace")],
  "workspace.renamed": [
    "Workspace changed",
    (d) => (str(d.name) ? `Named the workspace ${d.name}` : "Changed the workspace's logo"),
  ],
  "workspace.deleted": ["Workspace deleted", named("Deleted the workspace")],
  "email-settings.saved": [
    "Email settings saved",
    (d) => `Set up email with ${d.provider === "resend" ? "Resend" : "an SMTP server"}`,
  ],
  "email-settings.removed": ["Email settings removed", () => "Removed the email settings"],
  "notification-channel.created": [
    "Notification channel added",
    named("Added the notification channel"),
  ],
  "notification-channel.updated": [
    "Notification channel changed",
    named("Changed the notification channel"),
  ],
  "notification-channel.taken-over": [
    "Notification channel taken over",
    named("Took over the notification channel"),
  ],
  "notification-channel.deleted": [
    "Notification channel deleted",
    named("Deleted the notification channel"),
  ],
  "git-provider.connected": ["Git provider connected", verb("Connected the Git provider")],
  "git-provider.installed": ["Git provider installed", verb("Installed the Git provider")],
  "git-provider.authorized": ["Git provider authorized", verb("Authorized the Git provider")],
  "git-provider.tested": ["Git provider tested", verb("Tested the Git provider")],
  "git-provider.updated": ["Git provider changed", verb("Changed the Git provider")],
  "git-provider.shared": ["Git provider shared", verb("Shared the Git provider")],
  "git-provider.unshared": ["Git provider unshared", verb("Stopped sharing the Git provider")],
  "git-provider.deleted": ["Git provider removed", named("Removed the Git provider")],
  "status-page.changed": [
    "Status page changed",
    (d) =>
      d.published === true
        ? "Published the status page"
        : d.published === false
          ? "Took the status page offline"
          : "Changed the status page",
  ],
  "status-page.services-changed": [
    "Status page services changed",
    () => "Changed the services on the status page",
  ],
  "status-page.domain-changed": [
    "Status page domain changed",
    (d) =>
      str(d.hostname)
        ? `Set the status page's domain to ${d.hostname}`
        : "Removed the status page's domain",
  ],
  "analytics.logging-on": ["Request logging turned on", () => "Turned on request logging"],
  "analytics.logging-off": ["Request logging turned off", () => "Turned off request logging"],
  "analytics.request-logs-deleted": ["Request logs deleted", () => "Deleted all request logs"],
};

/** "create_app_from_image" or "create-app-from-image" as words. */
function words(value: string): string {
  return value.replace(/[-_]+/g, " ").trim();
}

function capital(value: string): string {
  return value ? `${value[0]?.toUpperCase()}${value.slice(1)}` : value;
}

/** The short title of an action; one without a line (the Agent's tools) reads from its name. */
export function auditTitle(action: string): string {
  const line = AUDIT_LINES[action];
  if (line) return line[0];
  const [space = "", ...rest] = action.split(".");
  const what = words(rest.join(" "));
  return space === "agent" ? `Agent: ${what}` : capital(`${words(space)} ${what}`.trim());
}

/** What an action is about when its name isn't known any more, by the action's first word. */
const THINGS: Record<string, string> = {
  service: "a service",
  deployment: "a service",
  server: "a server",
  runner: "a server",
  firewall: "a server",
  hostname: "a hostname",
  sso: "a provider",
  "environment-default": "an environment",
  console: "an address",
};

/** One event as a sentence. */
export function auditSummary(action: string, details: AuditDetails, target: string | null): string {
  const line = AUDIT_LINES[action];
  if (line) {
    if (!line[1]) return line[0];
    const said = line[1](details, target);
    if (!said.includes(GONE)) return said;
    // "Let a workspace use the Nearzero host: Acme" is whole without the name.
    if (said.endsWith(`: something ${GONE}`)) return said.slice(0, said.lastIndexOf(":"));
    const thing = THINGS[action.split(".")[0] ?? ""] ?? "something";
    // "Deleted a project" says it is gone; the rest says so.
    return /^(?:Deleted|Removed) /.test(said)
      ? said.replace(`something ${GONE}`, thing).replace(` ${GONE}`, "")
      : said.replace("something", thing);
  }
  if (action.startsWith("agent.")) {
    const what = capital(words(action.slice("agent.".length)));
    return `${what}${target ? ` (${target})` : ""}, with the Agent`;
  }
  return target ? `${auditTitle(action)}: ${target}` : auditTitle(action);
}

/** Known actions whose title holds the words searched for. */
export function actionsTitled(search: string): string[] {
  const wanted = search.toLowerCase();
  return Object.entries(AUDIT_LINES)
    .filter(([, line]) => line[0].toLowerCase().includes(wanted))
    .map(([action]) => action);
}
