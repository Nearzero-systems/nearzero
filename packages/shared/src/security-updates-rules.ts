/**
 * Automatic security updates (spec 46): what the console shows of each server's updates, in the
 * words the spec gives, and the "Server needs a restart" notification event.
 */

import type { ServerRestartView } from "./server-restart-rules.ts";

export const SERVER_RESTART_EVENT = "server.restart-needed";

/** How a server installs its security updates, as its last check found. */
export type SecurityUpdatesFamily = "apt" | "dnf" | "other";

/** The newest check of one server (spec 46.4). */
export interface SecurityUpdatesCheckView {
  at: string;
  /** "Ubuntu 24.04.1 LTS", as the server names itself; null when it doesn't. */
  system: string | null;
  family: SecurityUpdatesFamily;
  /** Why Nearzero can't install them there (46.1), or null where it can. */
  unsupported: string | null;
  /** Whether the server installs them by itself now, as it says. */
  automatic: boolean;
  /**
   * Whether Nearzero's own settings are in place (apt), which keep Docker out and the server
   * from restarting; false when only the system's own setting is on. Absent means yes.
   */
  managed?: boolean;
  waiting: number;
  /** Up to 50 of the waiting packages' names. */
  waitingPackages: string[];
  /** Other updates available, not marked as security fixes. */
  other: number;
  restart: boolean;
  /** The packages that asked for the restart, up to 20. */
  restartPackages: string[];
  /** When updates last installed there, by itself or with Update now. */
  lastInstalledAt: string | null;
}

export interface SecurityUpdatesView {
  /** The person's choice: on unless turned off for this server (spec 46.2). */
  automatic: boolean;
  check: SecurityUpdatesCheckView | null;
  /** The last check that failed after the newest good one. */
  checkError: { at: string; message: string } | null;
  /** A check or a change of the switch is waiting or running. */
  checking: boolean;
  /** Update now is waiting or running. */
  installing: boolean;
  /** The last Update now. */
  lastRun: {
    at: string;
    finishedAt: string | null;
    installed: number | null;
    error: string | null;
    output: string;
  } | null;
  /** How the server's last restart from Nearzero goes or went (46.7); null when it had none. */
  lastRestart: ServerRestartView | null;
}

/** What a server card shows (46.3): a restart, or updates left waiting. */
export interface SecurityUpdatesSummary {
  restart: boolean;
  waiting: number;
}

/** Updates that wait longer than this show on the server's card even with automatic installs. */
export const SECURITY_WAITING_SHOWN_AFTER_MS = 2 * 24 * 3_600_000;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export const SECURITY_UPDATES_TEXT = {
  group: "Security updates",
  switchLabel: "Install security updates automatically",
  description: (system: string | null) =>
    `Every day, from ${system ? `${system}'s` : "the system's"} own update sources. The server never restarts by itself and Docker is never updated, so apps keep running.`,
  upToDate: "Up to date",
  waiting: (count: number) => `${plural(count, "security update", "security updates")} waiting`,
  others: "Other updates",
  othersCount: (count: number) => `${count} available`,
  othersHint:
    "They aren't security fixes, or they are Docker's, so they wait for you. Install them with the server's package manager.",
  andMore: (count: number) => `and ${count} more`,
  restartNeeded: "Restart needed to finish updates",
  lastInstalled: "Last installed",
  lastChecked: "Last checked",
  notChecked: "Not checked yet",
  checkNow: "Check now",
  checking: "Checking…",
  updateNow: "Update now",
  confirm: (count: number, server: string) =>
    `Install ${plural(count, "security update", "security updates")} on ${server} now?`,
  confirmBody:
    "Apps keep running: Docker isn't updated and the server doesn't restart. It usually takes a minute or two.",
  confirmButton: "Install updates",
  installing: "Installing updates…",
  showOutput: "Show the output",
  turnedOn: (server: string) => `Automatic security updates are on for ${server}.`,
  turnedOff: (server: string) => `Automatic security updates are off for ${server}.`,
  installed: (count: number, server: string) =>
    count === 0
      ? `Nothing to install: ${server} is up to date.`
      : `Installed ${plural(count, "update", "updates")} on ${server}.`,
  runFailedTitle: (server: string) => `Updates on ${server} failed`,
  runFailed: (server: string, reason: string) => `Updates on ${server} failed: ${reason}`,
  checkFailedTitle: (server: string) => `Couldn't check ${server}`,
  checkFailed: (server: string, reason: string) => `Couldn't check ${server}: ${reason}`,
  unsupported: (system: string | null) =>
    `Automatic security updates aren't available on ${system || "this system"} yet. Install updates with its package manager.`,
  unsupportedNoSystemd: (system: string | null) =>
    `Automatic security updates need systemd, which ${system || "this system"} doesn't run here. Install updates with dnf.`,
  unsupportedCentos:
    "CentOS Stream doesn't mark which updates fix security issues, so Nearzero can't install only those. Install updates with dnf.",
  /** A server card's line (46.3). */
  cardRestart: "Restart needed",
  notSetUp: (server: string) =>
    `Set up ${server} first: its security updates are checked once it's ready.`,
  notSetUpLine: "Checked once the server is set up.",
  /** The tab couldn't read the server's settings, so it shows none. */
  loadFailed: (server: string) => `Couldn't read ${server}'s security updates`,
  loading: "Loading…",
  tryAgain: "Try again",
  busy: (server: string) => `Security updates are already being installed on ${server}.`,
  setupRunning: (server: string) => `Setup is running on ${server}. Try again when it ends.`,
  // Why a check or a run couldn't reach the server.
  runnerOffline: "its runner isn't connected",
  oldRunner: "update its runner, then check again",
  noSudo: (user: string) => `the user ${user} needs passwordless sudo`,
  restarted: "Nearzero restarted while this ran. Check again to see where the server stands.",
  /** Setup's step 16 (spec 9.3). */
  setupOn:
    "Automatic security updates are on: every day, without restarting the server or updating Docker.",
  setupOff: "Automatic security updates are off for this server, as chosen on its Security tab.",
  setupSkipped: (reason: string) => `Automatic security updates skipped: ${reason}`,
} as const;

/** A server card's line, or null when there's nothing to say (46.3). */
export function securitySummaryText(summary: SecurityUpdatesSummary | null): string | null {
  if (!summary) return null;
  if (summary.restart) return SECURITY_UPDATES_TEXT.cardRestart;
  if (summary.waiting > 0) return SECURITY_UPDATES_TEXT.waiting(summary.waiting);
  return null;
}
