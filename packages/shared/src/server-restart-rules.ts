/**
 * Restarting a server from Nearzero (spec 46.7): how a restart goes or went, as the console shows
 * it, and the words for it. The control plane reads these too, so the API's refusals and the
 * console say the same.
 */

export const SERVER_RESTART_STEPS = ["stopping", "waiting", "checking"] as const;
/** Restarting it, waiting for it to come back, checking that its services run. */
export type ServerRestartStep = (typeof SERVER_RESTART_STEPS)[number];

/** A server's last restart from Nearzero, as its reader may see it. */
export interface ServerRestartView {
  state: "restarting" | "done" | "failed";
  /** Where a restart that is going is; null once it ended. */
  step: ServerRestartStep | null;
  at: string;
  finishedAt: string | null;
  /** How many of the reader's services ran before it. */
  services: number;
  /** The reader's services that ran before it and aren't back up now. */
  down: string[];
  /** Why it failed, in words that follow "Couldn't restart <server>: "; null otherwise. */
  error: string | null;
  /** It was restarted and hasn't come back. */
  away: boolean;
}

/** "Shop API isn't", "Shop API and 2 more aren't". */
function who(names: readonly string[]): string {
  const more = names.length - 1;
  return more > 0 ? `${names[0]} and ${more} more aren't` : `${names[0]} isn't`;
}

export const SERVER_RESTART_TEXT = {
  button: "Restart",
  cardButton: "Restart to finish updates",
  /** The badge of a server while it restarts. */
  label: "Restarting",
  heading: (server: string) => `Restart ${server}?`,
  body: "Its apps stop for a minute or two. Nearzero then checks that every service is running again and starts any that isn't.",
  step: (server: string, step: ServerRestartStep | null) =>
    step === "waiting"
      ? `Waiting for ${server} to come back…`
      : step === "checking"
        ? "Checking that its services are running…"
        : `Restarting ${server}…`,
  done: (server: string, services: number) =>
    services === 0
      ? `${server} restarted.`
      : services === 1
        ? `${server} restarted. Its service is running.`
        : `${server} restarted. Its ${services} services are running.`,
  down: (server: string, names: readonly string[]) =>
    `${server} restarted, but ${who(names)} back up.`,
  away: (server: string) =>
    `${server} hasn't come back after its restart. Check it in your provider's console.`,
  failedTitle: (server: string) => `Couldn't restart ${server}`,
  failed: (server: string, reason: string) => `Couldn't restart ${server}: ${reason}`,

  // ---- Refusals (409)
  notSetUp: (server: string) => `Set up ${server} first: it can be restarted once it's ready.`,
  already: (server: string) => `${server} is already restarting.`,
  offline: (server: string) =>
    `${server} isn't connected to Nearzero, so it can't be restarted from here. Restart it in your provider's console.`,
  /** `work` is "a deploy", "a backup", "the daily Docker cleanup"… */
  work: (server: string, work: string) =>
    `${work.charAt(0).toUpperCase()}${work.slice(1)} is running on ${server}. Try again when it ends.`,
  /** Setup, Update now or a delete asked for while the server restarts. */
  busy: (server: string) => `${server} is restarting. Try again when it is back.`,
  runnerUpdating: (server: string) =>
    `${server}'s runner is being updated. Try again when it ends.`,
  /** A deploy's log while it waits. */
  deployWaits: (server: string) =>
    `Queued: ${server} is restarting. This deploy starts when it is back.`,

  // ---- Why a restart failed, after "Couldn't restart <server>: "
  lostRunner: "its runner isn't connected.",
  stillBusy: "something is still running on it. Try again when it ends.",
  noInit:
    "it has no init system, so nothing would start its apps again. Restart it in your provider's console, then run setup again.",
  dockerNotAtBoot:
    "Docker isn't set to start with the server and Nearzero couldn't change that, so its apps would stay down.",
  runnerNotAtBoot:
    "Nearzero's runner isn't set to start with the server and Nearzero couldn't change that. Run setup again, then restart it.",
  notRestarted:
    "it was asked to restart and is still running. Try again, or restart it in your provider's console.",
  stalled: "Nearzero stopped in the middle of it.",
} as const;

/** What a server's card and Security tab say of a restart that ended badly, or null (46.7). */
export function restartProblem(
  server: string,
  restart: ServerRestartView | null | undefined,
): string | null {
  if (!restart || restart.state === "restarting") return null;
  if (restart.away) return SERVER_RESTART_TEXT.away(server);
  if (restart.down.length > 0) return SERVER_RESTART_TEXT.down(server, restart.down);
  return null;
}
