/**
 * Setting a server up over SSH: the steps, the words people read, and the shapes the console
 * shows (spec 09 9.3, 9.4, 9.6; 14.4; 22.5; 25 D1 option C). Browser-safe: no zod, no Node.
 *
 * The control plane writes every message here into the setup log and its answers, and the
 * console uses the same words for its states, so the two never drift apart.
 */

import type { AddressKind } from "./addresses.ts";
import { SERVER_STATUS, type ServerReadiness, serverIsSetUp } from "./server-status.ts";

/** The numbered steps of a setup run, in order (spec 9.3). */
export const SETUP_STEPS = [
  "Clean up leftovers from an earlier run",
  "Install basic tools",
  "Check ports 80 and 443",
  "Install rclone",
  "Install Docker",
  "Prepare the container runtime, the private network and the runner",
  "Add swap",
  "Create Nearzero's folders",
  "Start the router",
  "Open web ports in the firewall",
  "Install the builders",
  "Set up monitoring",
  "Add the SSH user to the Docker group",
  "Harden SSH",
  "Configure monitoring",
  "Turn on automatic security updates",
] as const;
export type SetupStepTitle = (typeof SETUP_STEPS)[number];
export const SETUP_STEP_COUNT = SETUP_STEPS.length;

/** A run that showed no sign of life for this long counts as stalled and is retried. */
export const SETUP_STALLED_MS = 5 * 60_000;

/**
 * A run that showed no sign of life (no log line and no heartbeat) for this long has stopped
 * reporting: it ends as failed with SETUP_MESSAGES.stoppedReporting, so its banner goes and
 * "Run setup again" comes back (spec 32.23c).
 */
export const SETUP_STOPPED_REPORTING_MS = 10 * 60_000;

export const SETUP_MESSAGES = {
  title: "Server setup",
  description: "Nearzero installs Docker, the router, build tools and monitoring.",
  logsHeading: "Setup logs · live",
  alreadyRunning: "Setup is already running…",
  stalledRetrying: "Previous setup looks stalled. Retrying…",
  starting: "Starting setup…",
  finished: "Setup Server: ✅",
  completedToast: "Server setup completed",
  /** The toast when a run this dialog followed fails (G3-08). */
  failedToast: "Setup failed",
  /** The Setup tab's line when the server's DNS record is still missing (spec 9.3, 32.1). */
  completedDnsPending:
    "Server setup completed. Add one DNS record so apps here get their own address.",
  /** The Setup tab before any run, and on a server that joined with the join command. */
  neverRun: "Setup hasn't run yet.",
  joinedWithoutSetup: "This server joined with its join command, so no setup run is stored.",
  keyRejected: "Couldn't connect to your server — the SSH key was not accepted.",
  keyRejectedHints: [
    "Check that the public half of this key is in ~/.ssh/authorized_keys of the SSH user on the server.",
    "Check the SSH user: cloud images often refuse root and expect ubuntu, admin or ec2-user.",
    "If the server was rebuilt, add the key to it again.",
  ],
  unreachable: "Couldn't connect to your server…",
  unreachableHints: [
    "Check the address and the SSH port.",
    "Check that a firewall or security group lets Nearzero reach that port.",
    "Check that the server is on.",
  ],
  unsupportedSystem:
    "This script only supports Debian, Red Hat, Arch Linux, Alpine Linux, or SUSE based operating systems for now.",
  cloudFirewall:
    "Open 80/tcp, 443/tcp and 443/udp in your cloud provider's firewall or security group too, if it has one: setup can only change the server's own firewall.",
  noControlAddress:
    "Setup needs an encrypted address servers reach Nearzero at, and this Nearzero has none yet: servers never get a plain http:// address. Run the install command again on the Nearzero host so it knows its public IP address (or give it a domain), then run setup again.",
  hostOpensDetails: "The Nearzero host is set up by the installer, not over SSH.",
  removalStarted: "Deleting the server's services, then the server.",
  /** A delete of a server without services, while Nearzero removes itself from it (32.28e). */
  removalStartedEmpty: "Removing Nearzero from the server, then deleting it.",
  serverDeleted: "Server deleted",
  /** A run nothing was heard from for 10 minutes (spec 32.23c). */
  stoppedReporting: "Setup stopped reporting.",
  stoppedReportingHint:
    "Nothing was heard from it for 10 minutes: Nearzero may have restarted, or lost the connection to the server. Run setup again; it starts from the first step and keeps what is already on the server.",
} as const;

export const SETUP_STATES = ["not_started", "running", "ready", "failed"] as const;
export type SetupState = (typeof SETUP_STATES)[number];

export const SETUP_STATE_LABELS: Record<SetupState, string> = {
  not_started: "Not started",
  running: "Running",
  ready: "Ready",
  failed: "Failed",
};

/** What stopped a run, so the dialog can offer the right button. */
export const SETUP_FAILURE_KINDS = [
  "key_rejected",
  "unreachable",
  "wrong_user",
  "sudo_missing",
  "host_key_unknown",
  "host_key_changed",
  "unsupported_system",
  "step_failed",
  "validation_failed",
  "no_control_address",
  /** Nearzero 0.1.x's parts are on the server (spec 32.10): "Remove 0.1.x from this server". */
  "legacy_found",
  /** The server couldn't open a connection to the runner's address (spec 32.14). */
  "nearzero_unreachable",
  /** The check that the server reaches Nearzero couldn't run there (spec 32.23c). */
  "reach_unchecked",
  "stalled",
  "internal",
] as const;
export type SetupFailureKind = (typeof SETUP_FAILURE_KINDS)[number];

export function wrongUserMessage(current: string, expected: string): string {
  return `This server does not allow logging in as "${current}". It asks for the user "${expected}": change the server's SSH user to "${expected}" and run setup again.`;
}

export function suggestedUserButtonLabel(expected: string): string {
  return `Use ${expected} and run setup again`;
}

/** The exact command that gives a user passwordless sudo (spec 9.3). */
export function sudoFixCommand(user: string): string {
  return `echo '${user} ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/${user}`;
}

export function passwordlessSudoMessage(user: string): string {
  return `The user "${user}" needs passwordless sudo for setup. On the server, run: ${sudoFixCommand(user)}, then run setup again.`;
}

export function sudoNotInstalledMessage(user: string): string {
  return `The user "${user}" needs passwordless sudo for setup, and sudo isn't installed on this server. As root, install sudo and run: echo '${user} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/${user}, then run setup again.`;
}

export function sudoTtyMessage(user: string): string {
  return `sudo on this server only works in a terminal (the requiretty setting), so setup can't use it as "${user}". Remove "Defaults requiretty" with visudo, then run setup again.`;
}

export function unreachableMessage(address: string, port: number, detail: string): string {
  const cause = detail ? ` (${detail})` : "";
  return `Couldn't connect to your server at ${address}:${port}${cause}. The address or port may be wrong, a firewall may block SSH from Nearzero, or the server may be off.`;
}

export function hostKeyUnknownMessage(fingerprint: string): string {
  return `Nearzero hasn't seen this server's host key before, and strict host key checking is on, so setup didn't sign in. The server presented ${fingerprint}. Compare it with the host key shown in your provider's console; if it matches, trust it and run setup again.`;
}

export function hostKeyChangedMessage(expected: string, presented: string): string {
  return `This server's host key changed: Nearzero recorded ${expected}, and the server now presents ${presented}. Someone may be in the middle, or the server was rebuilt. If you rebuilt it, forget the old host key on the server's details, then run setup again.`;
}

/** "Setup stopped at step N (<title>): <reason>. Cause: … (exit code X)" (spec 9.3). */
export function stepFailureMessage(input: {
  number: number;
  title: string;
  reason: string;
  cause: string;
  exitCode: number | null;
}): string {
  const reason = input.reason.replace(/[.\s]+$/, "");
  const cause = input.cause.replace(/[.\s]+$/, "") || "no output";
  const code = input.exitCode === null ? "no exit code" : `exit code ${input.exitCode}`;
  return `Setup stopped at step ${input.number} (${input.title}): ${reason}. Cause: ${cause} (${code})`;
}

export function missingChecksMessage(missing: readonly string[]): string {
  return `Server setup did not complete. Missing: ${missing.join(", ")}`;
}

export function stepHeading(number: number, title: string): string {
  return `[${number}/${SETUP_STEP_COUNT}] ${title}`;
}

export function stateLine(state: SetupState, step: number | null, title: string | null): string {
  if (state === "running") {
    return step && title ? `Step ${step} of ${SETUP_STEP_COUNT}: ${title}` : "Connecting…";
  }
  if (state === "ready") return "Setup finished.";
  if (state === "failed") return "Setup stopped.";
  return "Setup hasn't run yet.";
}

// ---- Validation (spec 9.4)

export const VALIDATION_CHECK_STATES = ["ready", "not_ready", "version", "unknown"] as const;
export type ValidationCheckState = (typeof VALIDATION_CHECK_STATES)[number];

export interface ValidationCheckView {
  id: string;
  label: string;
  mandatory: boolean;
  state: ValidationCheckState;
  /** A version, or why it isn't ready, in a few words. */
  value: string | null;
}

export interface ValidationView {
  checkedAt: string;
  checks: ValidationCheckView[];
  /** True when every mandatory check is ready (or shows a version). */
  ok: boolean;
  verdict: string;
  /** Readable as "Ready" / "Not ready" next to each check. */
}

export const VALIDATION_VERDICTS = {
  ready: "All mandatory checks passed and the server is ready for deployments.",
  unconfirmed: "Nearzero could not confirm every mandatory server check.",
} as const;

/**
 * Opening a set-up server's details checks it again unless its stored validation is younger than
 * this; the dialog says VALIDATION_CHECKING meanwhile (spec 30 decisions part 2, R3-06).
 */
export const VALIDATION_FRESH_MS = 60_000;
export const VALIDATION_CHECKING = "Checking server configuration…";

/**
 * The verdict when every check passed but the server isn't Ready, in the header badge's words
 * (spec 32.1, 32.23c): "Nearzero reports this server as Failed (…)." "Finish setup before
 * deploying." follows only while setup isn't finished, so not for Not reporting.
 */
export function reportedAsVerdict(readiness: ServerReadiness, reason: string): string {
  const finish = serverIsSetUp(readiness) ? "" : " Finish setup before deploying.";
  return `Nearzero reports this server as ${SERVER_STATUS[readiness].label} (${reason}).${finish}`;
}

export function missingVerdict(missing: readonly string[]): string {
  return `Mandatory checks still missing: ${missing.join(", ")}`;
}

/** Why a server isn't Ready, when nothing more precise is known (spec 32.23c). */
const NOT_READY_BECAUSE: Record<Exclude<ServerReadiness, "ready">, string> = {
  setup_needed: "setup hasn't run",
  setup_running: "setup is still running",
  setup_failed: "setup stopped",
  inactive: "its runner isn't connected",
};

/**
 * The verdict sentence (spec 9.4), in the header badge's words (32.23c): a missing or unchecked
 * mandatory check first; else, for a server that isn't Ready, the state its badge names (Setting
 * up included: never "ready for deployments" while a run goes). `readiness` is null in setup's
 * own log, where the server's state isn't decided yet.
 */
export function validationVerdict(
  checks: readonly ValidationCheckView[],
  readiness: ServerReadiness | null,
  reason: string | null,
): { ok: boolean; verdict: string } {
  const mandatory = checks.filter((item) => item.mandatory);
  if (mandatory.some((item) => item.state === "unknown")) {
    return { ok: false, verdict: VALIDATION_VERDICTS.unconfirmed };
  }
  const missing = mandatory.filter((item) => item.state === "not_ready").map((item) => item.label);
  if (missing.length > 0) return { ok: false, verdict: missingVerdict(missing) };
  if (readiness && readiness !== "ready") {
    return {
      ok: true,
      verdict: reportedAsVerdict(readiness, reason ?? NOT_READY_BECAUSE[readiness]),
    };
  }
  return { ok: true, verdict: VALIDATION_VERDICTS.ready };
}

/** What a server is now, as far as the Checks verdict needs it. */
export interface ServerStateForVerdict {
  readiness: ServerReadiness;
  setup: { state: string; error: string | null };
}

/** Why the server's badge reads what it reads: setup's own reason when it failed. */
export function readinessReason(server: ServerStateForVerdict): string | null {
  if (server.readiness !== "setup_failed" || !server.setup.error) return null;
  return server.setup.error.trim().replace(/\.$/, "") || null;
}

/**
 * A validation as the Checks tab shows it now (spec 32.23c "One name per state"): its checks as
 * they were found, its verdict in the words of the server's badge now. A stored validation said
 * what was true when it was checked (setup stores "ready for deployments" before the server is
 * marked Ready); read later, after Run setup again failed, during a run or with the runner away,
 * it names the badge's state instead. One that couldn't check anything keeps its own words.
 */
export function currentValidation(
  view: ValidationView,
  server: ServerStateForVerdict,
): ValidationView {
  if (view.checks.length === 0) return view;
  return { ...view, ...validationVerdict(view.checks, server.readiness, readinessReason(server)) };
}

export const VALIDATION_STATE_LABELS: Record<ValidationCheckState, string> = {
  ready: "Ready",
  not_ready: "Not ready",
  version: "Ready",
  /** Docker's answer was empty or couldn't be read: the check's value quotes it (32.23c). */
  unknown: "Couldn't check",
};

// ---- Security audit (spec 9.4)

export const AUDIT_STATES = ["good", "attention", "unknown"] as const;
export type AuditState = (typeof AUDIT_STATES)[number];

export interface AuditItemView {
  id: "firewall" | "ssh_password" | "ssh_keys" | "ssh_root" | "intrusion_ban";
  label: string;
  state: AuditState;
  /** What was found, in a few words. */
  value: string;
  recommendation: string;
}

export interface AuditView {
  checkedAt: string;
  items: AuditItemView[];
  /** Set when the audit couldn't run at all (the server couldn't be reached). */
  error: string | null;
}

export const AUDIT_STATE_LABELS: Record<AuditState, string> = {
  good: "Good",
  attention: "Needs attention",
  unknown: "Unknown",
};

// ---- Daily Docker cleanup (spec 9.4, 14.4, 15.3)

export const DOCKER_CLEANUP_LOCAL_TIME = "23:50";
export const DOCKER_CLEANUP_EVENT = "server.docker-cleanup";
export const DOCKER_CLEANUP_TEXT =
  "Removes unused images and build cache every day at 23:50 server time. Versions kept for rollback stay.";
/** The cleanup notification's note when the runner pruned versions kept for rollback (33.2a). */
export const DOCKER_CLEANUP_OLD_RUNNER =
  "Update the runner so cleanup keeps versions for rollback.";

export interface DockerCleanupView {
  /** A cleanup is waiting or running: the day's, or one started with "Clean up now" (32.41). */
  running: boolean;
  enabled: boolean;
  /** The default for this server: on for the Nearzero host, off for the others. */
  defaultEnabled: boolean;
  description: string;
  timeZone: string;
  nextRunAt: string | null;
  last: {
    at: string;
    freedBytes: number | null;
    freedText: string | null;
    error: string | null;
    /** Stopped containers "Clean up now" removed (spec 36); null when none were asked for. */
    removedContainers: number | null;
    /** Why some asked-for containers stayed, or null. */
    containersNote: string | null;
  } | null;
}

/** A stopped container "Clean up now" may remove (spec 36): one Nearzero doesn't manage. */
export interface CleanupContainerView {
  id: string;
  name: string;
  image: string;
  /** created, exited or dead. */
  state: string;
  /** Docker's own words: "Exited (0) 3 days ago". */
  status: string;
  /** Seconds since the epoch, as Docker gives it. */
  createdAt: number;
}

export interface CleanupContainersView {
  containers: CleanupContainerView[];
  /** Why no stopped container may go now: a move from 0.1.x isn't finalized. */
  blocked: { reason: "move"; message: string } | null;
}

export const CLEANUP_CONTAINER_MESSAGES = {
  move: "A move from Nearzero 0.1.x isn't finalized, so stopped containers stay: going back to 0.1.x starts them again.",
  none: "No stopped containers to remove.",
  savedInside:
    "Anything these containers saved outside a volume goes with them. Their volumes stay.",
  oldRunner: "Stopped containers stayed: update this server's runner, then clean up again.",
  moveAtRun:
    "Stopped containers stayed: a move from Nearzero 0.1.x isn't finalized, and going back to 0.1.x starts them again.",
  busy: (server: string) =>
    `A Docker cleanup is already running on ${server}. Try again when it ends.`,
  notRemovable: (name: string) =>
    `${name} isn't a stopped container Nearzero doesn't manage, so it stays. Open Clean up now again to see the list as it is now.`,
  listFailed: (reason: string) => `Couldn't list the stopped containers: ${reason}`,
} as const;

/** "1 stopped container", "3 stopped containers". */
export function stoppedContainersText(count: number): string {
  return `${count} stopped container${count === 1 ? "" : "s"}`;
}

// ---- Setup runs as the console follows them

export interface SetupStepView {
  number: number;
  title: string;
  state: "waiting" | "running" | "done" | "skipped" | "failed";
  note: string | null;
}

export interface SetupFailureView {
  kind: SetupFailureKind;
  message: string;
  hints: string[];
  /** Wrong user: the user the server asks for ("Use <user> and run setup again"). */
  suggestedUser: string | null;
  /** No passwordless sudo: the exact command to run on the server. */
  fixCommand: string | null;
  /** Host key unknown (strict mode): the fingerprint to compare and trust. */
  presentedFingerprint: string | null;
  /** Nearzero 0.1.x found on the server (spec 32.10): what "Remove 0.1.x" removes. */
  legacy?: SetupLegacyView | null;
}

/**
 * What Nearzero 0.1.x has on a server, read by setup with the uninstaller's own rules (spec 32.8,
 * 32.10): `names` for the message ("nearzero-traefik, …"), `lines` for the list shown before
 * removing ("Containers: nearzero-traefik, nearzero-dns", "Folders: /opt/nearzero", …).
 */
export interface SetupLegacyView {
  names: string[];
  lines: string[];
}

export const LEGACY_REMOVAL = {
  button: "Remove 0.1.x from this server",
  heading: "Remove Nearzero 0.1.x from this server?",
  warning:
    "This deletes Nearzero 0.1.x's data and apps on this server: its control plane and database, every app, Compose project and database it deployed there with their volumes, and its folders. It can't be undone. Nothing else on the server is touched. Then setup continues.",
  confirm: "Remove 0.1.x and continue setup",
  started: "Removing Nearzero 0.1.x, then setup continues…",
} as const;

/** "This server still has Nearzero 0.1.x (nearzero-traefik, …)" (spec 32.10). */
export function legacyFoundMessage(names: readonly string[]): string {
  const shown = names.slice(0, 3);
  const more = names.length > shown.length ? ", …" : "";
  const list = shown.length > 0 ? ` (${shown.join(", ")}${more})` : "";
  return `This server still has Nearzero 0.1.x${list}. Remove 0.1.x from this server, then setup continues; or run the uninstaller there with --remove-0.1.x.`;
}

// ---- Where servers reach Nearzero (spec 32.14)

/**
 * The address servers' runners use, for Add server and the setup dialog: "Servers reach
 * Nearzero at <address>", with a warning when servers elsewhere can't reach it.
 */
export interface ControlAddressView {
  /** The runner link's origin, or null when Nearzero has none setup would give a server. */
  url: string | null;
  /** Its host name or address, without brackets. */
  host: string | null;
  /**
   * What the address is ("localhost" is loopback); for another name, what it points to when that
   * isn't public (32.23c), else null.
   */
  kind: AddressKind | null;
  /** "Servers reach Nearzero at https://…". */
  line: string;
  /** Why servers may not reach it, ending with what to do; null for a public address. */
  warning: string | null;
}

export function controlAddressLine(url: string): string {
  return `Servers reach Nearzero at ${url}`;
}

export const CONTROL_ADDRESS_NONE = "Servers can't reach Nearzero yet: it has no address for them.";

/** What gives Nearzero an address servers elsewhere reach (the domain is in Settings → Domain, 32.5). */
const GIVE_ADDRESS =
  "give Nearzero a domain under Settings → Domain, or its public IP address by running the install command again on the Nearzero host";

const KIND_WORDS: Record<Exclude<AddressKind, "loopback" | "public">, string> = {
  private: "a private address",
  shared: "a shared address (carrier-grade NAT)",
  link_local: "a link-local address",
};

/**
 * The warning beside "Servers reach Nearzero at …": loopback, private, shared or link-local.
 * `address` is what a host name points to (32.23c): "nz.internal points to 10.0.0.5, a private
 * address: …"; an address stands for itself: "10.0.0.5 is a private address: …".
 */
export function controlAddressWarning(
  host: string,
  kind: AddressKind,
  address?: string | null,
): string | null {
  const is = address ? `${host} points to ${address},` : `${host} is`;
  switch (kind) {
    case "public":
      return null;
    case "loopback":
      return `${is} a loopback address: on each server it means that server itself, so setup works only where a tunnel on the server forwards it to Nearzero. For servers to reach Nearzero directly, ${GIVE_ADDRESS}.`;
    case "link_local":
      return `${is} ${KIND_WORDS.link_local}: only machines on the same network link as the Nearzero host reach it. For servers elsewhere, ${GIVE_ADDRESS}.`;
    default:
      return `${is} ${KIND_WORDS[kind]}: only servers on the same network as the Nearzero host reach it. For servers elsewhere, ${GIVE_ADDRESS}.`;
  }
}

/**
 * Setup's stop when the server can't open a connection to Nearzero (spec 32.14): the address,
 * why by its kind, and what to do. `kind` "lookup": the server couldn't look the name up.
 */
export function nearzeroUnreachableMessage(input: {
  url: string;
  host: string;
  port: number;
  kind: AddressKind | "lookup";
  cause: string;
  /** Nearzero's own link port, which didn't answer either. */
  fallbackUrl?: string | null;
}): string {
  const { host, port } = input;
  const either = input.fallbackUrl
    ? ` Its own link port at ${input.fallbackUrl} didn't answer either.`
    : "";
  const head = `Setup stopped before installing anything: this server couldn't reach Nearzero at ${input.url} (TCP ${port}: ${input.cause}).${either}`;
  switch (input.kind) {
    case "lookup":
      return `${head} This server couldn't look up ${host}. Check that the domain's DNS record exists and that this server's DNS settings work, then run setup again.`;
    case "loopback":
      return `${head} ${host} is this server itself, not the Nearzero host, so the runner would never connect. If a tunnel on this server should forward ${host}:${port} to Nearzero, start it; otherwise ${GIVE_ADDRESS}. Then run setup again.`;
    case "public":
      return `${head} A firewall or security group is blocking TCP ${port}, or nothing answers there. Allow ${port}/tcp from this server in the Nearzero host's firewall and in its cloud provider's security group, then run setup again.`;
    default:
      return `${head} ${host} is ${KIND_WORDS[input.kind]}, so this server must be on the same network as the Nearzero host to reach it. Put this server on that network (or join the two with a VPN), or ${GIVE_ADDRESS}, then run setup again.`;
  }
}

/**
 * Why setup couldn't check that the server reaches Nearzero (spec 32.23c), and what to do. Setup
 * stops then, as it does when the server can't reach Nearzero: it never goes on unchecked.
 */
export const REACH_UNCHECKED = {
  temp_folder: {
    why: "setup couldn't save the check in the server's temporary folder (is /tmp full or read-only?)",
    todo: "Free some space in /tmp or make it writable, then run setup again.",
  },
  no_tool: {
    why: "the server has neither bash nor nc to open a connection with",
    todo: "Install bash or netcat (nc) on the server, then run setup again.",
  },
  no_dev_tcp: {
    why: "the server's bash was built without /dev/tcp, and the server has no nc",
    todo: "Install netcat (nc) on the server, then run setup again.",
  },
  no_answer: {
    why: "the check gave no answer",
    todo: "Run setup again; if it stops here again, check that the SSH user can run sh.",
  },
} as const;
export type ReachUnchecked = keyof typeof REACH_UNCHECKED;

/** "Setup stopped before installing anything: it couldn't check …, because …. <what to do>" */
export function reachUncheckedMessage(url: string, why: string, todo: string): string {
  return `Setup stopped before installing anything: it couldn't check that this server reaches Nearzero at ${url}, because ${why}. ${todo}`;
}

export interface SetupRunView {
  id: string;
  state: "running" | "succeeded" | "failed";
  /** The step running now, or the one it stopped at. */
  step: number | null;
  stepTitle: string | null;
  steps: SetupStepView[];
  stateLine: string;
  failure: SetupFailureView | null;
  /** True when this run replaced a stalled one. */
  retriedStalled: boolean;
  startedAt: string;
  lastActivityAt: string;
  finishedAt: string | null;
  /** The last log sequence number written, for following the log from here. */
  logSeq: number;
}

export interface SetupView {
  server: {
    id: string;
    name: string;
    target: string;
    setupState: SetupState;
    setupStateLabel: string;
    hostKeyFingerprint: string | null;
  };
  run: SetupRunView | null;
  /** "Setup is already running…" or "Previous setup looks stalled. Retrying…", when it applies. */
  notice: string | null;
  canManage: boolean;
  /** Where the server's runner will reach Nearzero (spec 32.14). */
  controlAddress: ControlAddressView;
}

/** "1 attached service", "3 attached services" (G3-08), for the delete dialog. */
export function attachedServicesText(count: number): string {
  return `${count} attached service${count === 1 ? "" : "s"}`;
}
