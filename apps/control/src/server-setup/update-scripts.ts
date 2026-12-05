import type { InitSystem } from "./parse.ts";
import { PATHS, STEP_PRELUDE } from "./scripts.ts";
import { shellQuote } from "./ssh.ts";

/**
 * The scripts that update a server's runner after an upgrade (spec 32.25). They run like setup's
 * steps (remoteCommand, bash, the step prelude, as root), and touch nothing but the runner's
 * binary and its process: Docker, the router, the runner's settings, its credential, the firewall
 * and SSH stay as setup left them.
 *
 * - stage: checks the uploaded runner against Nearzero's SHA-256, puts it beside the old one as
 *   `<binary>.new`, and checks that it runs here (`version`).
 * - switch: keeps the old binary as `<binary>.previous`, puts the new one in its place, and
 *   restarts the runner with the server's service manager (systemd, OpenRC, or none).
 * - rollback: puts `<binary>.previous` back and restarts the runner again.
 *
 * The paths are parameters so the tests can run the scripts under bash in a temporary folder,
 * with stand-ins for systemctl, rc-service and the processes; `NZ_PROC` points at another /proc.
 */

export interface RunnerPaths {
  runnerBinary: string;
  runnerLauncher: string;
  runnerLog: string;
  runnerPid: string;
}

export const RUNNER_PATHS: RunnerPaths = {
  runnerBinary: PATHS.runnerBinary,
  runnerLauncher: PATHS.runnerLauncher,
  runnerLog: PATHS.runnerLog,
  runnerPid: PATHS.runnerPid,
};

/** Exit codes the control plane reads. */
export const UPDATE_EXIT = {
  /** The upload doesn't match Nearzero's SHA-256: nothing was installed. */
  checksum: 45,
  /** The new runner doesn't run on this server (`version` failed): nothing was changed. */
  doesNotRun: 44,
  /** The staged runner is gone when it should be switched in. */
  notStaged: 46,
  /** There is no old runner to put back. */
  noPrevious: 47,
} as const;

function script(body: string): string {
  return `${STEP_PRELUDE}${body.trim()}\n`;
}

/** Checks the uploaded runner and puts it beside the old one, without touching the old one. */
export function stageRunnerScript(
  upload: string,
  sha256: string,
  paths: RunnerPaths = RUNNER_PATHS,
): string {
  const bin = shellQuote(paths.runnerBinary);
  const staged = shellQuote(`${paths.runnerBinary}.new`);
  const file = shellQuote(upload);
  return script(`
nz_doing "Checking the new runner's checksum"
got=$(nz_sha256 ${file})
if [ "$got" != ${shellQuote(sha256)} ]; then
  rm -f ${file}
  echo "The runner sent to the server has checksum $got, not ${sha256}, so it wasn't installed." >&2
  exit ${UPDATE_EXIT.checksum}
fi
nz_doing "Putting the new runner beside the old one"
install -m 0755 ${file} ${staged}
rm -f ${file}
nz_doing "Checking that the new runner runs on this server"
if ! said=$(${staged} version 2>&1); then
  rm -f ${staged}
  echo "The new runner doesn't run on this server: $said" >&2
  exit ${UPDATE_EXIT.doesNotRun}
fi
echo "new_version=$said"
if [ -f ${bin} ]; then
  echo "installed_sha256=$(nz_sha256 ${bin})"
else
  echo "installed_sha256="
fi
`);
}

/** Stops the runner and starts it again with the server's service manager. */
export function restartRunner(init: InitSystem, paths: RunnerPaths = RUNNER_PATHS): string {
  if (init === "systemd") return "systemctl restart nearzero-runner";
  if (init === "openrc") {
    return `if rc-service nearzero-runner status >/dev/null 2>&1; then rc-service nearzero-runner restart >/dev/null; else rc-service nearzero-runner start >/dev/null; fi`;
  }
  // No init system: the runner setup started directly, from its pid file, and any other runner
  // process (found by its command line); the runner finishes what it was doing within 15
  // seconds of SIGTERM, so it gets 25 before it is killed.
  const bin = paths.runnerBinary;
  const pidFile = shellQuote(paths.runnerPid);
  return `nz_runner_pids() {
  local pids="" p d c
  if [ -f ${pidFile} ]; then
    p=$(cat ${pidFile} 2>/dev/null || true)
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then pids="$p"; fi
  fi
  for d in "\${NZ_PROC:-/proc}"/[0-9]*; do
    [ -r "$d/cmdline" ] || continue
    c=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null || true)
    case "$c" in
      ${shellQuote(`${bin} run`)}|${shellQuote(`${bin} run `)}*)
        p=\${d##*/}
        case " $pids " in *" $p "*) ;; *) pids="$pids $p" ;; esac
        ;;
    esac
  done
  echo $pids
}
old=$(nz_runner_pids)
if [ -n "$old" ]; then
  kill $old 2>/dev/null || true
  waited=0
  alive="$old"
  while [ -n "$alive" ] && [ "$waited" -lt 25 ]; do
    sleep 1
    waited=$((waited + 1))
    alive=""
    for p in $old; do
      if kill -0 "$p" 2>/dev/null; then alive="$alive $p"; fi
    done
  done
  if [ -n "$alive" ]; then kill -9 $alive 2>/dev/null || true; fi
fi
if nz_has setsid; then
  setsid nohup ${shellQuote(paths.runnerLauncher)} >>${shellQuote(paths.runnerLog)} 2>&1 </dev/null &
else
  nohup ${shellQuote(paths.runnerLauncher)} >>${shellQuote(paths.runnerLog)} 2>&1 </dev/null &
fi
printf '%s\\n' "$!" > ${pidFile}`;
}

/** Keeps the old runner as `.previous`, puts the staged one in its place, and restarts it. */
export function switchRunnerScript(
  sha256: string,
  init: InitSystem,
  paths: RunnerPaths = RUNNER_PATHS,
): string {
  const bin = shellQuote(paths.runnerBinary);
  const staged = shellQuote(`${paths.runnerBinary}.new`);
  const previous = shellQuote(`${paths.runnerBinary}.previous`);
  const keeping = shellQuote(`${paths.runnerBinary}.previous.tmp`);
  return script(`
nz_doing "Replacing the runner"
if [ ! -f ${staged} ]; then
  echo "The new runner isn't on the server any more." >&2
  exit ${UPDATE_EXIT.notStaged}
fi
if [ -f ${bin} ] && [ "$(nz_sha256 ${bin})" = ${shellQuote(sha256)} ]; then
  rm -f ${staged}
  nz_note "This runner was already in place; restarting it."
else
  if [ -f ${bin} ]; then
    cp -p ${bin} ${keeping}
    mv -f ${keeping} ${previous}
    nz_note "Kept the old runner as ${paths.runnerBinary}.previous."
  fi
  mv -f ${staged} ${bin}
  nz_note "Installed $(${bin} version)."
fi
nz_doing "Restarting the runner"
${restartRunner(init, paths)}
nz_note "The runner restarted."
`);
}

/** Puts the old runner back after the new one didn't connect, and restarts it. */
export function rollbackRunnerScript(init: InitSystem, paths: RunnerPaths = RUNNER_PATHS): string {
  const bin = shellQuote(paths.runnerBinary);
  const previous = shellQuote(`${paths.runnerBinary}.previous`);
  return script(`
nz_doing "Putting the old runner back"
if [ ! -f ${previous} ]; then
  echo "There is no old runner on the server to put back." >&2
  exit ${UPDATE_EXIT.noPrevious}
fi
mv -f ${previous} ${bin}
nz_note "Put back $(${bin} version 2>/dev/null || echo "the old runner")."
nz_doing "Restarting the old runner"
${restartRunner(init, paths)}
nz_note "The old runner restarted."
`);
}
