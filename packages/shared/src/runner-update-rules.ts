/**
 * Updating a server's runner after Nearzero is upgraded (spec 32.25): which runner versions are
 * older than this Nearzero, and the words the console, the API and the Agent show while an update
 * waits, runs or has failed. Browser-safe: no zod, no Node.
 */

/**
 * The parts of a semantic version: three numbers and the pre-release identifiers, if any
 * ("1.1.0-dev" is [1, 1, 0] and ["dev"]). Build metadata after "+" is ignored. Null when the text
 * isn't a version.
 */
export function parseVersion(
  text: string,
): { core: [number, number, number]; pre: string[] } | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    text.trim(),
  );
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

/**
 * Compares two versions the way semantic versioning orders them: by the three numbers, and a
 * pre-release before its release (1.0.0-dev < 1.1.0-dev < 1.1.0). Negative when a is older, zero
 * when they are the same, positive when a is newer; null when either isn't a version.
 */
export function compareVersions(a: string, b: string): number | null {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index++) {
    const difference = (left.core[index] as number) - (right.core[index] as number);
    if (difference !== 0) return Math.sign(difference);
  }
  if (left.pre.length === 0 || right.pre.length === 0) {
    // A release is newer than its pre-releases.
    return Math.sign(right.pre.length - left.pre.length);
  }
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index++) {
    const x = left.pre[index];
    const y = right.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Math.sign(Number(x) - Number(y));
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * True only when the runner's version is strictly older than Nearzero's: the same or a newer
 * runner is left alone, and a version that can't be read is never touched (spec 32.25).
 */
export function runnerIsOlder(runnerVersion: string | null | undefined, nearzero: string): boolean {
  if (!runnerVersion) return false;
  const order = compareVersions(runnerVersion, nearzero);
  return order !== null && order < 0;
}

/** How long the new runner has to connect before the old one is put back (spec 32.25). */
export const RUNNER_UPDATE_WAIT_MS = 2 * 60_000;

/** How long work started while a runner is updated waits for it before it fails as usual. */
export const RUNNER_UPDATE_WORK_WAIT_MS = 5 * 60_000;

export const RUNNER_UPDATE_STATES = ["waiting", "running", "succeeded", "failed"] as const;
export type RunnerUpdateState = (typeof RUNNER_UPDATE_STATES)[number];

/** What started an update: a runner connecting, the daily retry, or "Update runner". */
export const RUNNER_UPDATE_TRIGGERS = ["connected", "daily", "manual"] as const;
export type RunnerUpdateTrigger = (typeof RUNNER_UPDATE_TRIGGERS)[number];

/** What a waiting update waits for. */
export const RUNNER_UPDATE_WAITS = ["work", "workspace", "setup"] as const;
export type RunnerUpdateWait = (typeof RUNNER_UPDATE_WAITS)[number];

export const RUNNER_UPDATE_MESSAGES = {
  /** The button that tries a failed update again now (spec 32.25). */
  button: "Update runner",
  started: "Updating the runner.",
  /** The answer when the button is pressed while an update is already queued or running. */
  alreadyRunning: "The runner on this server is already being updated.",
  notNeeded: "This server's runner is already up to date.",
  notSetUp: "Set this server up first: its runner is updated once setup has finished.",
  /** Setup installs this Nearzero's runner itself. */
  setupRunning: "Setup is running on this server; it installs this Nearzero's runner.",
  hostRunner: "The Nearzero host's runner is updated by the installer, not over SSH.",
  /** Setup and an update both work over SSH on the same files, so one waits for the other. */
  setupWhileUpdating:
    "The runner on this server is being updated. Run setup again once the update has finished.",
  /** What the Agent says after a failed update: it reports updates and can't start one. */
  agentNextStep:
    "Someone who may set this server up can press Update runner on the server's page to try again now; it is also tried again when the runner reconnects, and once a day.",
  /** The reason when the new runner didn't connect in time. */
  neverConnected:
    "The new runner didn't connect within 2 minutes, so the old one was put back and restarted",
  /** The reason when the binary on the server didn't match Nearzero's SHA-256. */
  checksumMismatch:
    "The runner sent to the server didn't match its SHA-256, so it wasn't installed",
  /**
   * The reason when the server has no recorded host key (after Forget host key, or a new address
   * or port): an update never trusts a key nobody has seen, so it doesn't connect.
   */
  hostKeyNotRecorded:
    "This server's host key isn't recorded, so Nearzero didn't connect to it. Run setup again from the server's page: setup records the host key",
  /** What went wrong first when the new runner didn't connect and the old one couldn't be put back. */
  newRunnerSilent: "The new runner didn't connect within 2 minutes",
  /** Why the old runner couldn't be put back: the update found no copy of it. */
  noPreviousRunner: "The server has no copy of the old runner",
} as const;

function withoutClosingStop(text: string): string {
  return text.trim().replace(/[.\s]+$/, "");
}

/**
 * The reason when an update had to put the old runner back and couldn't (spec 32.25): what went
 * wrong, why the old runner isn't back, and that setup installs a runner again.
 */
export function runnerNotPutBackReason(what: string, why: string): string {
  return `${withoutClosingStop(what)}, and the old runner couldn't be put back. ${withoutClosingStop(why)}. Run setup again from the server's page to install the runner`;
}

/**
 * An update of a server's runner as the console, the API and the Agent show it: waiting its
 * turn, running, or failed (shown only while the runner is still older). Finished ones aren't
 * shown; the audit trail keeps them.
 */
export interface RunnerUpdateView {
  state: "waiting" | "running" | "failed";
  from: string;
  to: string;
  waitingFor: RunnerUpdateWait | null;
  /** The line people read (runnerUpdatingMessage, runnerUpdateFailedMessage, …). */
  message: string;
  /** Why it failed, in setup's words where it is one of setup's failures; null otherwise. */
  reason: string | null;
  /** When it was asked for, started, or ended. */
  at: string;
}

/** The card's and Overview's line while an update runs (spec 32.25). */
export function runnerUpdatingMessage(to: string): string {
  return `Updating the runner to ${to}`;
}

/**
 * The card's and Overview's line after an update failed (spec 32.25). The reason is one of
 * setup's messages (passwordless sudo missing, SSH refused, changed host key) or one of the
 * update's own; its closing period is dropped so the line ends with exactly one.
 */
export function runnerUpdateFailedMessage(from: string, to: string, reason: string): string {
  const cause = withoutClosingStop(reason);
  return `This server's runner is ${from} and Nearzero is ${to}. Updating it failed: ${cause}.`;
}

/** The Overview's line while an update waits its turn. */
export function runnerUpdateWaitingMessage(
  to: string,
  waitingFor: RunnerUpdateWait | null,
): string {
  if (waitingFor === "work") {
    return `The runner is updated to ${to} once the work running on this server has finished.`;
  }
  if (waitingFor === "workspace") {
    return `The runner is updated to ${to} after another server's runner in this workspace.`;
  }
  if (waitingFor === "setup") {
    return `The runner is updated to ${to} once setup has finished.`;
  }
  return `The runner is updated to ${to} shortly.`;
}

/** What a deploy's log says while it waits for its server's runner update. */
export function deployWaitsForRunnerUpdate(server: string, to: string): string {
  return `Queued: the runner on ${server} is being updated to ${to}. This deploy starts once that has finished.`;
}
