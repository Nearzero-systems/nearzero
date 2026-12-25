import {
  restartProblem,
  SERVER_RESTART_TEXT,
  SERVER_STATUS_FILTERS,
  SETUP_STOPPED_REPORTING_MS,
  type StatusTone,
  securitySummaryText,
  serverIsSetUp,
  serverSignIn,
  serverStatus,
  servicesCount,
} from "@nearzero/shared/browser";
import type { ServerRecord } from "./data/operations-types.ts";
import { calendarTime, fullLocalDate } from "./time.ts";

/**
 * What the console shows about a server, from its view (spec 09 9.1, 9.4, 32.1, 32.2). The
 * Servers page renders its cards with these on the server, and the browser repaints them with
 * the same functions when the live state changes (client/server-state.ts), so a card, the
 * dialog's header and its Overview always say the same thing. Browser-safe.
 */

export { SERVER_STATUS_FILTERS };

/** The parts of a server's view these read; the API's `ServerView` has all of them. */
export type ServerLike = Pick<
  ServerRecord,
  | "id"
  | "name"
  | "description"
  | "address"
  | "port"
  | "sshUser"
  | "sshKey"
  | "hostKeyFingerprint"
  | "setup"
  | "readiness"
  | "runner"
  | "services"
  | "securityUpdates"
  | "lastRestart"
>;

/** Nearzero restarts the server now (spec 46.7). */
export function isRestarting(server: Pick<ServerLike, "lastRestart"> | null | undefined): boolean {
  return server?.lastRestart?.state === "restarting";
}

/** The badge a server shows everywhere: its readiness, or Restarting while Nearzero restarts it. */
export function serverBadge(server: Pick<ServerLike, "readiness" | "lastRestart">): {
  label: string;
  tone: StatusTone;
} {
  return isRestarting(server)
    ? { label: SERVER_RESTART_TEXT.label, tone: "run" }
    : serverStatus(server.readiness);
}

/**
 * A runner update's line (spec 32.25): "Updating the runner to 1.1.0-dev" while it runs, and
 * "This server's runner is … Updating it failed: …" after it failed, on the card and the
 * Overview; the Overview also says when one waits its turn.
 */
export interface RunnerUpdateLine {
  text: string;
  tone: "run" | "wait" | "fail";
}

export function runnerUpdateLine(
  runner: ServerLike["runner"],
  where: "card" | "overview",
): RunnerUpdateLine | null {
  const update = runner.update;
  if (!update) return null;
  if (update.state === "waiting") {
    return where === "overview" ? { text: update.message, tone: "wait" } : null;
  }
  return { text: update.message, tone: update.state === "running" ? "run" : "fail" };
}

/** An update waits or runs: the page keeps watching the server until it ends. */
export function runnerUpdateOpen(runner: ServerLike["runner"] | undefined): boolean {
  const state = runner?.update?.state;
  return state === "waiting" || state === "running";
}

export interface ServerCardModel {
  label: string;
  tone: StatusTone;
  /** "ubuntu@203.0.113.50" (with :port when it isn't 22). */
  signIn: string;
  /** The card's second line: "203.0.113.50 · 2 services". */
  meta: string;
  /** What the card says on hover. */
  title: string;
  /** The last setup error, while setup has failed. */
  error: string | null;
  /** Run setup again is offered while the server isn't ready (to people who may set it up). */
  offerSetup: boolean;
  /** The runner update's line, while one runs or after one failed (spec 32.25). */
  runnerUpdate: RunnerUpdateLine | null;
  /**
   * What is still down after a restart (spec 46.7), "Restart needed", or the security updates
   * left waiting (spec 46.3); null when nothing.
   */
  security: string | null;
  securityTone: "warn" | "fail";
  /** Restart to finish updates takes the place of "Restart needed" for who may restart it. */
  offerRestart: boolean;
  /**
   * Update runner is offered while the runner is older and no update runs (to people who may set
   * the server up, spec 32.25).
   */
  offerRunnerUpdate: boolean;
}

export function serverCardModel(server: ServerLike): ServerCardModel {
  const status = serverBadge(server);
  const services = servicesCount(server.services);
  const restarting = isRestarting(server);
  const problem = restartProblem(server.name, server.lastRestart);
  const updates = server.securityUpdates ?? null;
  return {
    label: status.label,
    tone: status.tone,
    signIn: serverSignIn(server),
    meta: `${server.address} · ${services}`,
    title: [
      serverSignIn(server),
      server.description,
      `${services}${server.sshKey ? ` · Key ${server.sshKey.name}` : ""}`,
    ]
      .filter(Boolean)
      .join("\n"),
    error: server.readiness === "setup_failed" ? (server.setup.error ?? null) : null,
    offerSetup: server.readiness !== "ready",
    runnerUpdate: runnerUpdateLine(server.runner, "card"),
    security: restarting ? null : (problem ?? securitySummaryText(updates)),
    securityTone: problem ? "fail" : "warn",
    offerRestart:
      !restarting && problem === null && updates?.restart === true && server.readiness === "ready",
    offerRunnerUpdate: server.runner.canUpdate === true,
  };
}

/**
 * A date and time in the browser's own zone as the rest of the console writes it (spec 21.10):
 * "Today, 8:23 PM", "Nov 24, 8:23 PM"; or a dash. `exactly` is the whole of it, for its hover.
 */
export function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : calendarTime(date);
}

/** The same inside a sentence: "Last cleanup today, 3:00 AM". */
export function whenInline(iso: string | null | undefined): string {
  return when(iso).replace(/^(Today|Yesterday)/, (word) => word.toLowerCase());
}

export function exactly(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : fullLocalDate(date);
}

/** The runner as the Overview reads it: Connected, or why it isn't. */
export function runnerWords(runner: ServerLike["runner"]): { state: string; version: string } {
  if (runner.state === "online") {
    return {
      state: runner.message ? `Connected. ${runner.message}` : "Connected",
      version: runner.version ?? "—",
    };
  }
  const fallback = runner.state === "never_connected" ? "Never connected" : "Not connected";
  return { state: runner.message ?? fallback, version: runner.version ?? "—" };
}

export interface OverviewField {
  label: string;
  value: string;
  code?: boolean;
  copy?: boolean;
  wide?: boolean;
  /** Shown on hover: a time's full date. */
  hint?: string;
}

export interface OverviewGroup {
  id: "connection" | "status" | "description";
  title: string;
  fields: OverviewField[];
}

/** The Overview's fields in titled groups (spec 32.1 "Grouped content"). */
export function overviewGroups(server: ServerLike): OverviewGroup[] {
  const runner = runnerWords(server.runner);
  return [
    {
      id: "connection",
      title: "Connection",
      fields: [
        { label: "Address", value: server.address, code: true, copy: true },
        { label: "Port", value: String(server.port) },
        { label: "User", value: server.sshUser, code: true },
        { label: "SSH key", value: server.sshKey?.name ?? "—" },
        server.hostKeyFingerprint
          ? {
              label: "Host key fingerprint",
              value: server.hostKeyFingerprint,
              code: true,
              copy: true,
              wide: true,
            }
          : {
              label: "Host key fingerprint",
              value: "Recorded on the first connection",
              wide: true,
            },
      ],
    },
    {
      id: "status",
      title: "Setup and runner",
      fields: [
        {
          label: "Setup finished",
          value: serverIsSetUp(server.readiness) ? when(server.setup.finishedAt) : "—",
          hint: serverIsSetUp(server.readiness) ? exactly(server.setup.finishedAt) : "",
        },
        { label: "Runner", value: runner.state },
        { label: "Runner version", value: runner.version, code: runner.version !== "—" },
      ],
    },
    {
      id: "description",
      title: "Description",
      fields: [
        {
          label: "Description",
          value: server.description.trim(),
          wide: true,
        },
      ],
    },
  ];
}

/** Whether the server moved between "needs setup" and "set up": its app addresses change then. */
export function setUpChanged(before: string | undefined, after: string): boolean {
  return before !== undefined && serverIsSetUp(before) !== serverIsSetUp(after);
}

/**
 * Readiness that is still on its way somewhere: the page keeps watching these servers, for as
 * long as it takes (spec 32.23c).
 */
export function isSettling(readiness: string): boolean {
  return readiness === "setup_running";
}

/**
 * Whether a server's setup may have stopped reporting (spec 32.23c): it reads Setting up, and its
 * run started at least SETUP_STOPPED_REPORTING_MS ago, so it can have been quiet that long. The
 * page then reads its setup view, which ends such a run ("Setup stopped reporting.").
 */
export function mayHaveStoppedReporting(
  server: Pick<ServerLike, "readiness" | "setup">,
  now: number,
): boolean {
  if (!isSettling(server.readiness) || !server.setup.startedAt) return false;
  const started = Date.parse(server.setup.startedAt);
  return Number.isFinite(started) && now - started >= SETUP_STOPPED_REPORTING_MS;
}

/** What the DNS tab says when the server's DNS card can't be read (spec 32.23c), with Try again. */
export function dnsCardError(message: string): string {
  return `Couldn't look up the server's DNS record: ${message}`;
}

/**
 * The banner over the Setup tab (spec 9.3, 32.12). `run` words speak of a run in progress
 * ("Setup is already running…", "Previous setup looks stalled. Retrying…", "Removing Nearzero
 * 0.1.x, then setup continues…"); `done` words follow a finished run (the DNS record still
 * missing). `local` marks words the dialog set itself just before starting a run, which the
 * run's first view doesn't repeat.
 */
export interface SetupNotice {
  text: string;
  tone: "run" | "done";
  /** Show DNS record beside it. */
  dns: boolean;
  local: boolean;
}

/**
 * The banner once a run's newest state is known (spec 32.12): words about a run in progress
 * stay only while a run on this server is running, and go the moment it stops, fails or
 * finishes; words about a finished run stay until the person starts another.
 */
export function noticeForRun(
  notice: SetupNotice | null,
  run: { state: string } | null | undefined,
): SetupNotice | null {
  if (!notice) return null;
  if (notice.tone === "done") return notice;
  return run?.state === "running" ? notice : null;
}

/**
 * The banner after the setup view is read (opening the dialog, or the answer to starting a run):
 * the view's own notice, which the control plane gives only while a run is going; otherwise the
 * one the dialog set for the run it just started; then the rule above.
 */
export function noticeForView(
  current: SetupNotice | null,
  view: { notice: string | null; run: { state: string } | null },
): SetupNotice | null {
  const next: SetupNotice | null = view.notice
    ? { text: view.notice, tone: "run", dns: false, local: false }
    : current?.local
      ? current
      : null;
  return noticeForRun(next, view.run);
}

/**
 * Create Server's "Let Nearzero sign in with this key" (spec 45.5): the line to run on the server
 * as its SSH user, which adds the key's public half to that user's authorized keys once, with the
 * modes SSH insists on. Running it again changes nothing. The key starts on a line of its own: a
 * file whose last line has no end would otherwise join the two keys into one that opens nothing.
 */
export function authorizeKeyCommand(publicKey: string): string {
  const quoted = `'${publicKey.trim().replace(/'/g, `'\\''`)}'`;
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && grep -qxF ${quoted} ~/.ssh/authorized_keys || printf '\\n%s\\n' ${quoted} >> ~/.ssh/authorized_keys`;
}
