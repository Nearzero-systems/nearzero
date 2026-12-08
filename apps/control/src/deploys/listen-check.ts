import type { ListeningAnswer, ListeningSocket } from "@nearzero/shared";

/**
 * Traffic moves to a new version only once it accepts connections where the routes send them
 * (spec 32.27b). A hostname answers Bad Gateway whenever nothing in the container accepts
 * connections on the routed port: the app listens on another port, only on 127.0.0.1, or hasn't
 * started its server yet (or never does).
 *
 * After the new container is stable, the deploy asks the runner for the container's listening
 * TCP sockets every few seconds, for up to 2 minutes, until every routed port has a listener
 * other services can reach (all addresses, or the container's own address):
 *
 * - every routed port is reachable: traffic moves, as before;
 * - a routed port listens only on 127.0.0.1 or ::1: the deploy fails and says to listen on
 *   0.0.0.0;
 * - the app listens on other ports: a typed service port, or a hostname with a port of its own,
 *   fails naming both; otherwise one port means traffic goes there (and the service port follows),
 *   and several fail, listed;
 * - nothing listens after the wait: the deploy fails;
 * - the sockets can't be read (an older runner, a refusal): the check is skipped and says so.
 *
 * A wrong port or a loopback-only listener is decided once the sockets have stayed the same for a
 * moment (`settleMs`), so an app that opens a debugging port before its web server isn't moved
 * there. The pipeline handles a failure as any failed start: the old version keeps serving.
 */

/** How long and how often the deploy looks. Tests make it short; deploys wait 2 minutes. */
export const listenWait = { timeoutMs: 120_000, pollMs: 2_500, settleMs: 10_000 };

export interface ListenRoute {
  host: string;
  port: number;
  /** The hostname has a port of its own, so the deploy never moves it. */
  ownPort: boolean;
}

export type ListenOutcome =
  /** Every routed port accepts connections. */
  | { kind: "ok" }
  /** Not checked: the sockets couldn't be read. `line` is for the log. */
  | { kind: "skipped"; line: string }
  /** The service port moves to `port`, where the app listens. `line` is for the log. */
  | { kind: "moved"; port: number; line: string }
  /** The deploy fails with `reason`. */
  | { kind: "failed"; reason: string };

export const NOT_CHECKED = "Couldn't check which ports the app listens on.";

/** 127.0.0.0/8, ::1, and IPv4-mapped loopback: only the container itself reaches them. */
/**
 * Docker's own DNS server for the container's networks: on a user-defined network (nearzero-edge
 * is one) Docker starts it inside every container's network namespace, on 127.0.0.11 and a random
 * TCP port. It is Docker's, never the app's, so the check doesn't count it.
 */
export const DOCKER_RESOLVER = "127.0.0.11";

/** The sockets the app opened: all but Docker's DNS server. */
export function appSockets(sockets: readonly ListeningSocket[]): ListeningSocket[] {
  return sockets.filter(
    (item) => item.address.toLowerCase().replace(/^::ffff:/, "") !== DOCKER_RESOLVER,
  );
}

export function isLoopback(address: string): boolean {
  const plain = address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  return /^127\./.test(plain) || plain === "::1";
}

/** "127.0.0.1:5000", "[::1]:5000"; an IPv4-mapped address as its IPv4 address. */
function endpoint(socket: ListeningSocket): string {
  const plain = socket.address.replace(/^::ffff:(?=\d+\.)/i, "");
  return plain.includes(":") ? `[${plain}]:${socket.port}` : `${plain}:${socket.port}`;
}

/** "8080", "8080 and 9229", "80, 8080 and 9229". */
export function listWords(items: readonly (string | number)[]): string {
  const words = items.map(String);
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

function portWords(ports: readonly number[]): string {
  return `${ports.length === 1 ? "port" : "ports"} ${listWords(ports)}`;
}

/** "2 minutes", "1 minute", "15 seconds". */
export function durationWords(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

function loopbackReason(socket: ListeningSocket): string {
  return `The app listens on ${endpoint(socket)}, which only the container itself can reach. Make it listen on 0.0.0.0, for example app.listen(port, "0.0.0.0").`;
}

/** The first line the check writes. */
export function waitingLine(routes: readonly ListenRoute[]): string {
  return `Waiting for the app to listen on ${portWords(routedPorts(routes))}…`;
}

function routedPorts(routes: readonly ListenRoute[]): number[] {
  return [...new Set(routes.map((route) => route.port))].sort((a, b) => a - b);
}

type Verdict = { kind: "ok" } | { kind: "wait" } | { kind: "decided"; outcome: ListenOutcome };

/**
 * What one look at the sockets says. `final` is the last look, after the wait: then there is no
 * waiting any more, and a loopback listener on another port, or nothing at all, fails.
 */
export function judge(
  sockets: readonly ListeningSocket[],
  input: {
    routes: readonly ListenRoute[];
    servicePort: number;
    typed: boolean;
    final: boolean;
    timeoutMs: number;
  },
): Verdict {
  const own = appSockets(sockets);
  const reachable = [
    ...new Set(own.filter((item) => !isLoopback(item.address)).map((item) => item.port)),
  ].sort((a, b) => a - b);
  // IPv4 first, so the message names 127.0.0.1 before ::1.
  const loopback = own
    .filter((item) => isLoopback(item.address))
    .sort((a, b) => Number(a.address.includes(":")) - Number(b.address.includes(":")));
  const missing = routedPorts(input.routes).filter((port) => !reachable.includes(port));
  if (missing.length === 0) return { kind: "ok" };
  const fail = (reason: string): Verdict => ({
    kind: "decided",
    outcome: { kind: "failed", reason },
  });

  const onRoutedPort = loopback.find((item) => missing.includes(item.port));
  if (onRoutedPort) return fail(loopbackReason(onRoutedPort));

  if (reachable.length > 0) {
    const fixed = input.routes.find(
      (route) => missing.includes(route.port) && (route.ownPort || input.typed),
    );
    if (fixed) {
      return fail(
        `${fixed.host} sends traffic to port ${fixed.port}, but the app listens on ${listWords(reachable)}. Change the port in Settings (or that hostname's port on Domains) so they match.`,
      );
    }
    // What still misses follows the service port, which nobody typed.
    const [only] = reachable;
    if (reachable.length === 1 && only !== undefined) {
      return {
        kind: "decided",
        outcome: {
          kind: "moved",
          port: only,
          line: `The app listens on ${only}, not ${input.servicePort}, so traffic goes to ${only}.`,
        },
      };
    }
    return fail(
      `The app listens on ${listWords(reachable)}, not on ${input.servicePort}. Set the service port in Settings to the one that serves web traffic.`,
    );
  }

  if (!input.final) return { kind: "wait" };
  const [elsewhere] = loopback;
  if (elsewhere) return fail(loopbackReason(elsewhere));
  return fail(
    `The new version is running, but nothing accepts connections on ${portWords(missing)} after ${durationWords(input.timeoutMs)}, so visitors would get Bad Gateway. Check its logs: it may be stuck before it starts its server, or exit its server on an error.`,
  );
}

function signature(sockets: readonly ListeningSocket[]): string {
  return sockets
    .map((item) => `${item.address} ${item.port}`)
    .sort()
    .join(",");
}

/**
 * Looks until the routed ports accept connections, the sockets settle on a wrong answer, or the
 * wait ends. Nothing to check (no route) is fine at once. `stopped` says why the container
 * stopped or restarted meanwhile (a failed start), or null while it runs.
 */
export async function checkListening(input: {
  routes: readonly ListenRoute[];
  servicePort: number;
  typed: boolean;
  read: () => Promise<ListeningAnswer>;
  stopped?: () => Promise<string | null>;
  log: (line: string) => void;
  checkCancelled: () => void;
  wait?: { timeoutMs: number; pollMs: number; settleMs: number };
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<ListenOutcome> {
  if (input.routes.length === 0) return { kind: "ok" };
  const wait = input.wait ?? listenWait;
  const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = input.now ?? Date.now;
  input.log(waitingLine(input.routes));
  const started = now();
  let seen: string | null = null;
  let sameSince = started;
  for (;;) {
    input.checkCancelled();
    const stopped = input.stopped ? await input.stopped() : null;
    if (stopped) return { kind: "failed", reason: stopped };
    const answer = await input.read();
    if (!answer.readable) {
      const reason = answer.reason.trim();
      return { kind: "skipped", line: reason ? `${NOT_CHECKED} ${reason}` : NOT_CHECKED };
    }
    const at = now();
    const key = signature(answer.sockets);
    if (key !== seen) {
      seen = key;
      sameSince = at;
    }
    const final = at - started >= wait.timeoutMs;
    const verdict = judge(answer.sockets, {
      routes: input.routes,
      servicePort: input.servicePort,
      typed: input.typed,
      final,
      timeoutMs: wait.timeoutMs,
    });
    if (verdict.kind === "ok") return { kind: "ok" };
    if (verdict.kind === "decided" && (final || at - sameSince >= wait.settleMs)) {
      return verdict.outcome;
    }
    await sleep(wait.pollMs);
  }
}
