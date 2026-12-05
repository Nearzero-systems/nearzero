import {
  type AddressKind,
  addressKind,
  CONTROL_ADDRESS_NONE,
  type ControlAddressView,
  controlAddressLine,
  controlAddressWarning,
  type ReachUnchecked,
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
 *   A bash built without it (the redirection then names a file /dev/tcp/… that doesn't exist)
 *   falls back to nc (32.23c).
 * - otherwise BusyBox nc (Alpine's base system, which has no bash): `nc -z -w <s> -- <host>
 *   <port>`, which connects and closes without sending anything.
 * - the timeout comes from `timeout` (GNU coreutils everywhere but Alpine, BusyBox on Alpine),
 *   with a small sleep-and-kill watchdog in plain sh if it is ever missing.
 * The check sends nothing on the connection: the runner link's TLS server only sees a connection
 * open and close. When the check can't run (no bash or nc, a bash without /dev/tcp and no nc, or
 * the script couldn't be saved on the server), setup stops and says so; it never goes on unchecked.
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
  echo "reach_why=no_tool"
  exit 0
fi
echo "reach_tool=$nz_tool"
nz_try() {
  if [ "$nz_tool" = bash ]; then
    nz_said=$(nz_limit bash -c 'exec 3<>"/dev/tcp/$1/$2"' nz-reach "$2" "$3" 2>&1)
    nz_rc=$?
    case "$nz_said" in
      */dev/tcp/*"No such file or directory"*)
        # This bash was built without /dev/tcp: nc does it, or the check can't run here.
        if command -v nc >/dev/null 2>&1; then
          nz_tool=nc
          echo "reach_tool=nc"
        else
          echo "reach_tool=none"
          echo "reach_why=no_dev_tcp"
          exit 0
        fi
        ;;
    esac
  fi
  if [ "$nz_tool" = nc ]; then
    nz_said=$(nz_limit nc -z -w ${REACH_SECONDS} -- "$2" "$3" 2>&1)
    nz_rc=$?
  fi
  echo "reach_$1_rc=$nz_rc"
  # Every line the tool said (its last five), tab-separated on one line: bash says why a name
  # couldn't be looked up before it says the connection failed.
  printf 'reach_%s_said=%s\\n' "$1" "$(printf '%s\\n' "$nz_said" | tr -d '\\r' | sed '/^[[:space:]]*$/d' | tail -n 5 | awk '{ printf "%s%s", s, $0; s = "\\t" }')"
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
  /** What the tool said, line by line (its last five lines). */
  said: string;
  /** What the server resolved a host name to, when it could. */
  ip: string | null;
}

export interface ReachReport {
  /** What connected: null when the check couldn't run. */
  tool: "bash" | "nc" | null;
  /** Why it couldn't run, when it couldn't. */
  unchecked: ReachUnchecked | null;
  /** One per target tried, in order; the check stops at the first that answers. */
  attempts: ReachAttempt[];
}

/**
 * What a tool says when the name can't be looked up: glibc ("Name or service not known",
 * "Temporary failure in name resolution"), musl ("Name does not resolve"), BusyBox nc ("bad
 * address"), netcat-traditional ("Unknown host"), Nmap's ncat ("Could not resolve hostname").
 */
const LOOKUP_FAILED =
  /not known|does not resolve|bad address|name resolution|unknown host|no address associated|could not resolve|nodename nor servname/i;

/**
 * The cause, from everything the tool said (spec 32.14): a name that couldn't be looked up comes
 * first, whichever line says so, as what follows it (bash's "/dev/tcp/…: Invalid argument") only
 * follows from it.
 */
function causeOf(code: number, said: string): ReachCause {
  // 124: timeout ran out; 137 and 143: killed by timeout or the watchdog.
  if (code === 124 || code === 137 || code === 143) return "timeout";
  if (LOOKUP_FAILED.test(said)) return "lookup";
  if (/refused/i.test(said)) return "refused";
  if (/no route|network is unreachable|host is unreachable/i.test(said)) return "no_route";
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
  if (tool !== "bash" && tool !== "nc") {
    const why = values.get("reach_why");
    const unchecked: ReachUnchecked =
      tool === "none" ? (why === "no_dev_tcp" ? "no_dev_tcp" : "no_tool") : "no_answer";
    return { tool: null, unchecked, attempts: [] };
  }
  const attempts: ReachAttempt[] = [];
  for (let index = 0; index < targets; index++) {
    const rc = values.get(`reach_${index}_rc`);
    if (rc === undefined) break;
    const code = Number(rc);
    // The tool's lines come tab-separated on one line.
    const said = (values.get(`reach_${index}_said`) ?? "")
      .split("\t")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .join("\n");
    const ip = (values.get(`reach_${index}_ip`) ?? "").trim();
    const ok = code === 0;
    attempts.push({
      ok,
      cause: ok ? null : causeOf(code, said),
      said,
      ip: ip && addressKind(ip) ? ip : null,
    });
  }
  if (attempts.length === 0) return { tool: null, unchecked: "no_answer", attempts };
  return { tool, unchecked: null, attempts };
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
      // Its last line says how the connection failed.
      const last = attempt.said.split("\n").at(-1) ?? "";
      const said = last.replace(/\s+/g, " ").trim().slice(0, 160);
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

/** How long Add server and the setup dialog wait to learn what a name points to. */
const NAME_LOOKUP_MS = 2_000;

/**
 * What a host name points to when that isn't public (32.23c), as the Nearzero host's resolver
 * sees it: the first address, and its kind, when every address it has is loopback, private,
 * shared or link-local. A name that points anywhere public, or can't be looked up, is null:
 * servers elsewhere may reach it, and setup's own check asks the server.
 */
export async function nameKind(
  resolve: ((host: string) => Promise<string[]>) | undefined,
  host: string,
): Promise<{ kind: Exclude<AddressKind, "public">; address: string } | null> {
  if (!resolve) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const addresses = await Promise.race([
    resolve(host).catch(() => [] as string[]),
    new Promise<string[]>((done) => {
      timer = setTimeout(() => done([]), NAME_LOOKUP_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  let first: { kind: Exclude<AddressKind, "public">; address: string } | null = null;
  for (const address of addresses) {
    const kind = addressKind(address);
    if (!kind) continue;
    if (kind === "public") return null;
    first ??= { kind, address };
  }
  return first;
}

/** The address servers' runners use, when setup would accept it (never plain, never unpinned IP). */
export async function usableRunnerLink(
  services: Pick<ControlServices, "runnerLink">,
): Promise<RunnerLinkAddress | null> {
  const link = await services.runnerLink().catch(() => null);
  return link && runnerMoveTarget.safeParse(link).success ? link : null;
}

/**
 * "Servers reach Nearzero at <address>", with a warning when servers may not (spec 32.14): an
 * address by its kind, a name by what it points to (32.23c).
 */
export async function controlAddressView(
  services: Pick<ControlServices, "runnerLink"> & Partial<Pick<ControlServices, "resolveHost">>,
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
  const line = controlAddressLine(target.url);
  const kind = hostKind(target.host);
  if (kind) {
    return {
      url: target.url,
      host: target.host,
      kind,
      line,
      warning: controlAddressWarning(target.host, kind),
    };
  }
  const named = await nameKind(services.resolveHost, target.host);
  return {
    url: target.url,
    host: target.host,
    kind: named?.kind ?? null,
    line,
    warning: named ? controlAddressWarning(target.host, named.kind, named.address) : null,
  };
}
