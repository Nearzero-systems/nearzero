import {
  type AddressKind,
  addressKind,
  CONTROL_ADDRESS_NONE,
  type ControlAddressView,
  controlAddressLine,
  controlAddressWarning,
  type RunnerLinkAddress,
  runnerMoveTarget,
  SETUP_MESSAGES,
} from "@nearzero/shared";
import type { ControlServices } from "../services.ts";
import { shellQuote } from "./ssh.ts";

/**
 * Whether a server reaches Nearzero (spec 32.14): before setup installs or uploads anything, it
 * opens a TCP connection from the server to the address its runner will use, with a short
 * timeout, and stops at once when that fails.
 *
 * How the server connects, with what every supported system has before setup adds anything:
 * - bash, where it is installed (every supported system but Alpine has it from the start; it is
 *   essential on Debian, Ubuntu and Raspberry Pi OS, and the login shell of the Red Hat family,
 *   SUSE, Arch and Amazon Linux): its /dev/tcp/<host>/<port> redirection opens a TCP connection.
 *   It is bash's own, not a file, so the POSIX shells some systems use as /bin/sh (dash on
 *   Debian and Ubuntu, BusyBox ash on Alpine) don't have it; the check runs it under bash.
 * - otherwise BusyBox nc (Alpine's base system, which has no bash): `nc -z -w`, which connects
 *   and closes without sending anything.
 * - the timeout comes from `timeout` (GNU coreutils everywhere but Alpine, BusyBox on Alpine),
 *   with a small sleep-and-kill watchdog in plain sh if it is ever missing.
 * The check sends nothing on the connection: the runner link's TLS server only sees a connection
 * open and close. A server with neither bash nor nc isn't one of the supported systems; there
 * setup says it couldn't check and goes on.
 */

/** How long one connection attempt may take, in seconds. */
export const REACH_SECONDS = 5;

export interface ReachTarget {
  url: string;
  /** The host name or address, without brackets. */
  host: string;
  port: number;
}

export function reachTarget(url: string): ReachTarget {
  const parsed = new URL(url);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "http:" ? 80 : 443;
  return { url: parsed.origin, host: parsed.hostname.replace(/^\[|\]$/g, ""), port };
}

/** The check, for `sh` as the SSH user (no sudo): one line per answer, `reach_<i>_<what>=`. */
export function reachScript(targets: readonly ReachTarget[]): string {
  const tries = targets
    .map((target, index) => {
      const lookUp = addressKind(target.host) === null ? " lookup" : "";
      return `nz_try ${index} ${shellQuote(target.host)} ${target.port}${lookUp} && exit 0`;
    })
    .join("\n");
  return `exec </dev/null
export LC_ALL=C
PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
nz_limit() {
  if command -v timeout >/dev/null 2>&1; then
    timeout ${REACH_SECONDS} "$@"
    return $?
  fi
  "$@" &
  nz_pid=$!
  ( sleep ${REACH_SECONDS}; kill "$nz_pid" ) >/dev/null 2>&1 &
  nz_dog=$!
  wait "$nz_pid"
  nz_rc=$?
  kill "$nz_dog" >/dev/null 2>&1
  return "$nz_rc"
}
if command -v bash >/dev/null 2>&1; then
  nz_tool=bash
elif command -v nc >/dev/null 2>&1; then
  nz_tool=nc
else
  echo "reach_tool=none"
  exit 0
fi
echo "reach_tool=$nz_tool"
nz_try() {
  if [ "$nz_tool" = bash ]; then
    nz_said=$(nz_limit bash -c 'exec 3<>"/dev/tcp/$1/$2"' nz-reach "$2" "$3" 2>&1)
  else
    nz_said=$(nz_limit nc -z -w ${REACH_SECONDS} "$2" "$3" 2>&1)
  fi
  nz_rc=$?
  echo "reach_$1_rc=$nz_rc"
  printf 'reach_%s_said=%s\\n' "$1" "$(printf '%s\\n' "$nz_said" | tr -d '\\r' | sed '/^[[:space:]]*$/d' | tail -n 1)"
  if [ "$4" = lookup ] && command -v getent >/dev/null 2>&1; then
    printf 'reach_%s_ip=%s\\n' "$1" "$(getent hosts "$2" 2>/dev/null | awk 'NR == 1 { print $1 }')"
  fi
  [ "$nz_rc" -eq 0 ]
}
${tries}
exit 0
`;
}

export type ReachCause = "timeout" | "refused" | "no_route" | "lookup" | "other";

export interface ReachAttempt {
  ok: boolean;
  cause: ReachCause | null;
  /** The last thing the tool said, for causes it doesn't name. */
  said: string;
  /** What the server resolved a host name to, when it could. */
  ip: string | null;
}

export interface ReachReport {
  /** What connected: null when the check couldn't run (no bash or nc, or no answer). */
  tool: "bash" | "nc" | null;
  /** One per target tried, in order; the check stops at the first that answers. */
  attempts: ReachAttempt[];
}

function causeOf(code: number, said: string): ReachCause {
  // 124: timeout ran out; 137 and 143: killed by timeout or the watchdog.
  if (code === 124 || code === 137 || code === 143) return "timeout";
  if (/refused/i.test(said)) return "refused";
  if (/no route|network is unreachable|host is unreachable/i.test(said)) return "no_route";
  if (
    /not known|bad address|name resolution|unknown host|no address associated|could not resolve|nodename nor servname/i.test(
      said,
    )
  ) {
    return "lookup";
  }
  if (/timed out|punt/i.test(said)) return "timeout";
  return "other";
}

export function parseReach(out: string, targets: number): ReachReport {
  const values = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const index = line.indexOf("=");
    if (index > 0 && line.startsWith("reach_"))
      values.set(line.slice(0, index), line.slice(index + 1));
  }
  const tool = values.get("reach_tool");
  if (tool !== "bash" && tool !== "nc") return { tool: null, attempts: [] };
  const attempts: ReachAttempt[] = [];
  for (let index = 0; index < targets; index++) {
    const rc = values.get(`reach_${index}_rc`);
    if (rc === undefined) break;
    const code = Number(rc);
    const said = (values.get(`reach_${index}_said`) ?? "").trim();
    const ip = (values.get(`reach_${index}_ip`) ?? "").trim();
    const ok = code === 0;
    attempts.push({
      ok,
      cause: ok ? null : causeOf(code, said),
      said,
      ip: ip && addressKind(ip) ? ip : null,
    });
  }
  return { tool, attempts };
}

/** A failed attempt in a few words, for the message. */
export function causeWords(attempt: ReachAttempt): string {
  switch (attempt.cause) {
    case "timeout":
      return `no answer within ${REACH_SECONDS} seconds`;
    case "refused":
      return "the connection was refused";
    case "no_route":
      return "no route to it";
    case "lookup":
      return "its name couldn't be looked up";
    default: {
      const said = attempt.said.replace(/\s+/g, " ").trim().slice(0, 160);
      return said ? `the connection failed: ${said}` : "the connection failed";
    }
  }
}

/**
 * The kind of a host for people (loopback, private, shared, link-local, public): an address reads
 * as itself and "localhost" as loopback. Other names are null: Nearzero doesn't guess what a
 * server resolves them to (setup's check asks the server, and the runner's address is a name only
 * when its certificate comes from a public authority).
 */
export function hostKind(host: string): AddressKind | null {
  const bare = host
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  const literal = addressKind(bare);
  if (literal) return literal;
  if (bare === "localhost" || bare.endsWith(".localhost")) return "loopback";
  return null;
}

/** The address servers' runners use, when setup would accept it (never plain, never unpinned IP). */
export async function usableRunnerLink(
  services: Pick<ControlServices, "runnerLink">,
): Promise<RunnerLinkAddress | null> {
  const link = await services.runnerLink().catch(() => null);
  return link && runnerMoveTarget.safeParse(link).success ? link : null;
}

/** "Servers reach Nearzero at <address>", with a warning when servers may not (spec 32.14). */
export async function controlAddressView(
  services: Pick<ControlServices, "runnerLink">,
): Promise<ControlAddressView> {
  const link = await usableRunnerLink(services);
  if (!link) {
    return {
      url: null,
      host: null,
      kind: null,
      line: CONTROL_ADDRESS_NONE,
      warning: SETUP_MESSAGES.noControlAddress,
    };
  }
  const target = reachTarget(link.url);
  const kind = hostKind(target.host);
  return {
    url: target.url,
    host: target.host,
    kind,
    line: controlAddressLine(target.url),
    warning: kind ? controlAddressWarning(target.host, kind) : null,
  };
}
