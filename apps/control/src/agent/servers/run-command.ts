import { AccessFailure, openSession, type ServerAccess } from "../../server-setup/connection.ts";
import { SshFailure, shellQuote } from "../../server-setup/ssh.ts";
import type { ControlServices } from "../../services.ts";

/**
 * Runs one command on a server over SSH for the Agent (spec 34.2), the way the server's Terminal
 * signs in (the server's key, its recorded host key): a fresh connection per command, bash when
 * the server has it (sh otherwise), standard input closed, a non-interactive environment, output
 * and errors interleaved, and `timeout -k 5` on the server so a command over its limit is killed
 * together with what it started. Nothing here decides whether a command may run; the capability
 * does, before calling this.
 */

export const DEFAULT_COMMAND_SECONDS = 60;
export const MAX_COMMAND_SECONDS = 600;
/** The start of the output kept besides the server's last 256 KB. */
const HEAD_CHARS = 20_000;

export interface CommandRun {
  /** null when the connection ended without an exit status. */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** The output as it came, possibly with its middle left out when it was very long. */
  output: string;
  /** How many characters the command printed in all. */
  totalChars: number;
}

/** Why a command couldn't run at all: the sign-in failed or the server didn't answer. */
export class CommandNotRun extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandNotRun";
  }
}

/**
 * The script the SSH session runs: POSIX sh, whatever the user's login shell is. The command runs
 * in a session of its own (setsid), so when its time is up a watchdog stops it together with
 * everything it started (TERM, then KILL 5 seconds later) and the script exits 124. BusyBox's
 * timeout would stop only the shell, leaving its children holding the connection open; GNU
 * timeout and BusyBox timeout are only used where setsid is missing. `kill -TERM -<group>` is the
 * spelling dash, BusyBox and bash all accept (dash refuses `--` there, BusyBox `-s TERM -<group>`).
 */
export function remoteScript(command: string, timeoutSeconds: number): string {
  const quoted = shellQuote(command);
  const seconds = Math.max(1, Math.min(MAX_COMMAND_SECONDS, Math.round(timeoutSeconds)));
  return [
    "export TERM=dumb PAGER=cat SYSTEMD_PAGER= GIT_PAGER=cat MANPAGER=cat DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a",
    "if command -v bash >/dev/null 2>&1; then nz_shell=bash; else nz_shell=sh; fi",
    `nz_cmd=${quoted}`,
    "if command -v setsid >/dev/null 2>&1; then",
    "  nz_start=$(date +%s)",
    '  setsid "$nz_shell" -c "$nz_cmd" </dev/null 2>&1 &',
    "  nz_pid=$!",
    `  setsid sh -c 'sleep ${seconds}; kill -TERM "-$1" 2>/dev/null || exit 0; sleep 5; kill -KILL "-$1" 2>/dev/null' nz-watchdog "$nz_pid" </dev/null >/dev/null 2>&1 &`,
    "  nz_dog=$!",
    '  wait "$nz_pid"; nz_code=$?',
    '  kill -TERM "-$nz_dog" 2>/dev/null',
    `  if [ $(( $(date +%s) - nz_start )) -ge ${seconds} ]; then exit 124; fi`,
    '  exit "$nz_code"',
    "fi",
    `if timeout -k 5 1 true >/dev/null 2>&1; then exec timeout -k 5 ${seconds} "$nz_shell" -c "$nz_cmd" </dev/null 2>&1`,
    `elif command -v timeout >/dev/null 2>&1; then exec timeout ${seconds} "$nz_shell" -c "$nz_cmd" </dev/null 2>&1`,
    'else exec "$nz_shell" -c "$nz_cmd" </dev/null 2>&1; fi',
  ].join("\n");
}

export async function runOnServer(
  services: ControlServices,
  access: ServerAccess,
  command: string,
  timeoutSeconds: number,
  options: { signal?: AbortSignal; onLine?: (line: string) => void } = {},
): Promise<CommandRun> {
  if (!access.sshKeyId) {
    throw new CommandNotRun(
      `Nearzero has no SSH key for ${access.name}, so it can't sign in to it.`,
    );
  }
  let opened: Awaited<ReturnType<typeof openSession>>;
  try {
    opened = await openSession(services, access, options.signal);
  } catch (error) {
    // Its own words already name the server and say what to check.
    if (error instanceof AccessFailure) throw new CommandNotRun(error.failure.message);
    throw new CommandNotRun(`Couldn't sign in to ${access.name}: ${(error as Error).message}`);
  }
  const started = Date.now();
  let head = "";
  let total = 0;
  let partial = "";
  try {
    const result = await opened.session.exec(remoteScript(command, timeoutSeconds), {
      // The server's own timeout ends it first; this only guards a connection that went quiet.
      timeoutMs: (Math.min(MAX_COMMAND_SECONDS, timeoutSeconds) + 20) * 1_000,
      ...(options.signal ? { signal: options.signal } : {}),
      onData(text) {
        total += text.length;
        if (head.length < HEAD_CHARS) head += text.slice(0, HEAD_CHARS - head.length);
        if (options.onLine) {
          const lines = (partial + text).split("\n");
          partial = lines.pop() ?? "";
          const last = lines.reverse().find((line) => line.trim() !== "");
          if (last) options.onLine(last.trim());
        }
      },
    });
    const durationMs = Date.now() - started;
    const tail = result.stdout + result.stderr;
    const output =
      total <= tail.length ? tail : `${head}\n[… the middle of the output is left out …]\n${tail}`;
    const limitMs = Math.min(MAX_COMMAND_SECONDS, timeoutSeconds) * 1_000;
    const timedOut =
      result.code === 124 ||
      (result.code === null && durationMs >= limitMs) ||
      ((result.code === 137 || result.code === 143) && durationMs >= limitMs - 1_000);
    return { exitCode: result.code, timedOut, durationMs, output, totalChars: total };
  } catch (error) {
    if (!(error instanceof SshFailure)) throw error;
    throw new CommandNotRun(
      error.kind === "timeout"
        ? `${access.name} stopped answering, or something the command started in the background kept its output open. Background work needs its output redirected: nohup … > /tmp/name.log 2>&1 &.`
        : `The connection to ${access.name} ended while the command ran (${error.detail}).`,
    );
  } finally {
    opened.session.close();
  }
}
