/// <reference path="../text-imports.d.ts" />
import {
  alsoHostRemovalNote,
  CONTROL_PLANE_LABEL,
  compareVersions,
  FIREWALL_CLOSE_COMMANDS,
  firewallKeptLine,
  noSudoRemovalReason,
  refusedRemovalNote,
  SETUP_FIREWALLS,
  SETUP_PLUGIN_FILES,
  type ServerRemovalResult,
  type ServerUninstallAnswer,
  type SetupFirewall,
  type SetupPluginFile,
  UNINSTALL_COMMAND,
  unreachableRemovalNote,
} from "@nearzero/shared";
// The uninstaller itself, run on the server when its runner can't remove Nearzero (spec 32.28e):
// the published one and this one are the same file.
import uninstaller from "../../../../installer/uninstall.sh" with { type: "text" };
import type { Db } from "../db/database.ts";
import type { Logger } from "../log.ts";
import { HubStopping, RunnerCommandError } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";
import { AccessFailure, type ServerAccess, signIn } from "./connection.ts";
import { knownAppNames } from "./known-apps.ts";
import { remoteCommand } from "./scripts.ts";

/**
 * Deleting a server removes Nearzero from it (spec 32.28e), the way the host's uninstaller removes
 * it from a connected server (32.10, 32.23b): Nearzero's containers, volumes, networks and images,
 * what server setup recorded adding (firewall rules, Docker CLI plugins), its SSH configuration
 * backup, its Docker daemon log, and its folders and files. Docker, the docker group and anything
 * of the person's stay.
 *
 * - The runner does it (`server.uninstall`), once it is clear the server isn't the Nearzero host.
 * - When the runner can't (offline, too old to know the command, or it failed), Nearzero signs
 *   in over SSH, with the stored key and the recorded host key only, and runs the uninstaller of
 *   its own version with --server-delete, which removes nothing from the Nearzero host either.
 * - When neither works, the result names the command to run on the server.
 * - When Nearzero stops meanwhile (its runner hub goes, or the job is told to stop), nothing is
 *   decided: {@link RemovalInterrupted} is thrown, the job runs again once Nearzero is back, and
 *   it waits a while for a runner that was there a moment ago to reconnect (spec 32.29b).
 *
 * A server set up before 1.1.0-dev kept no record of what setup added: the Docker CLI plugins its
 * setup log shows Nearzero installed are removed by name, and the firewall rules for 80 and 443
 * stay, with the commands that close them for the firewall its log names.
 */

/** Seconds the runner waits after answering before it stops and removes its files. */
const RUNNER_DELAY_SECONDS = 5;
/** How long the runner may take: images and volumes of every app on it. */
const RUNNER_TIMEOUT_MS = 15 * 60_000;
/** How long the uninstaller over SSH may take. */
const SSH_TIMEOUT_MS = 20 * 60_000;
/**
 * How long a delete waits for its server's runner to reconnect after Nearzero restarted: runners
 * try again within 30 seconds (with jitter) once it is back.
 */
const RUNNER_RETURN_MS = 60_000;
/** A runner heard from this recently was there before Nearzero restarted, and comes back. */
const RUNNER_RECENT_MS = 2 * 60_000;
/**
 * The version that started recording what setup added (spec 32.23b): 1.1.0-dev already did, and
 * every later version, its pre-releases included, sorts at or after it (spec 32.29b).
 */
const RECORDING_SINCE = "1.1.0-dev";

/** What the setup logs of a server set up before 1.1.0-dev show Nearzero added there. */
export interface UnrecordedSetup {
  plugins: SetupPluginFile[];
  firewalls: SetupFirewall[];
}

const PLUGIN_NOTE = /^\s*Installed the (compose|buildx) plugin \S+\.$/;
const FIREWALL_NOTE = /^\s*Opened 80\/tcp, 443\/tcp and 443\/udp in (ufw|firewalld|iptables)\./;
const FIRST_LINE = /^Initializing server setup \(Nearzero (\S+)\)$/;

/**
 * Reads the setup logs of a server's runs from before 1.1.0-dev (by their first line; a run whose
 * version can't be read counts as one) for the plugins they installed and the firewall they opened
 * 80 and 443 in.
 */
export async function unrecordedSetup(db: Db, serverId: string): Promise<UnrecordedSetup> {
  const rows = await db
    .selectFrom("server_setup_log as l")
    .innerJoin("server_setup_run as r", "r.id", "l.run_id")
    .select(["l.run_id", "l.seq", "l.text"])
    .where("r.server_id", "=", serverId)
    .where((eb) =>
      eb.or([
        eb("l.text", "like", "Initializing server setup (Nearzero %"),
        eb("l.text", "like", "%Installed the % plugin %"),
        eb("l.text", "like", "%Opened 80/tcp, 443/tcp and 443/udp in %"),
      ]),
    )
    .orderBy("l.run_id")
    .orderBy("l.seq")
    .execute();
  const versions = new Map<string, string>();
  for (const row of rows) {
    const version = FIRST_LINE.exec(row.text)?.[1];
    if (version && !versions.has(row.run_id)) versions.set(row.run_id, version);
  }
  const plugins = new Set<SetupPluginFile>();
  const firewalls = new Set<SetupFirewall>();
  for (const row of rows) {
    const version = versions.get(row.run_id);
    const recorded =
      version !== undefined && (compareVersions(version, RECORDING_SINCE) ?? -1) >= 0;
    if (recorded) continue;
    const plugin = PLUGIN_NOTE.exec(row.text)?.[1];
    if (plugin) plugins.add(`docker-${plugin}` as SetupPluginFile);
    const firewall = FIREWALL_NOTE.exec(row.text)?.[1];
    if (firewall) firewalls.add(firewall as SetupFirewall);
  }
  return {
    plugins: SETUP_PLUGIN_FILES.filter((plugin) => plugins.has(plugin)),
    firewalls: SETUP_FIREWALLS.filter((firewall) => firewalls.has(firewall)),
  };
}

/** The uninstaller with the server delete's options (names are checked again on the server). */
export function serverDeleteScript(apps: readonly string[], plugins: readonly string[]): string {
  const words = ["--yes", "--server-delete"];
  const safeApps = apps.filter((app) => /^[a-z][a-z0-9-]{0,62}$/.test(app));
  const safePlugins = plugins.filter((plugin) =>
    (SETUP_PLUGIN_FILES as readonly string[]).includes(plugin),
  );
  if (safeApps.length > 0) words.push(`--apps=${safeApps.join(",")}`);
  if (safePlugins.length > 0) words.push(`--setup-plugins=${safePlugins.join(",")}`);
  return `set -- ${words.join(" ")}\n${uninstaller}`;
}

/** What the uninstaller wrote for the server delete (its nzu-delete… lines). */
export interface ServerDeleteOutput {
  status: "removed" | "none" | "host" | null;
  removed: string[];
  kept: string[];
  refused: string[];
}

export function parseServerDeleteOutput(out: string): ServerDeleteOutput {
  const parsed: ServerDeleteOutput = { status: null, removed: [], kept: [], refused: [] };
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
    const value = (prefix: string) => line.slice(prefix.length).trim();
    if (line === "nzu-delete=removed" || line === "nzu-delete=none" || line === "nzu-delete=host") {
      parsed.status = value("nzu-delete=") as ServerDeleteOutput["status"];
    } else if (line.startsWith("nzu-delete-removed=")) {
      const text = value("nzu-delete-removed=");
      if (text) parsed.removed.push(text);
    } else if (line.startsWith("nzu-delete-kept=")) {
      const text = value("nzu-delete-kept=");
      if (text) parsed.kept.push(text);
    } else if (line.startsWith("nzu-delete-refused=")) {
      const text = value("nzu-delete-refused=");
      if (text) parsed.refused.push(text);
    }
  }
  return parsed;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

const UNINSTALL_STEP = { what: "Remove Nearzero from the server", command: UNINSTALL_COMMAND };

/** The result of the runner's `server.uninstall` answer. */
export function fromRunnerAnswer(
  answer: ServerUninstallAnswer,
  server: string,
  plugins: readonly SetupPluginFile[],
): ServerRemovalResult {
  if (answer.nearzeroHost) return hostResult(server, "runner");
  const counts = answer.removed;
  const removed = [
    counts.containers > 0 ? plural(counts.containers, "container") : null,
    counts.volumes > 0 ? plural(counts.volumes, "volume") : null,
    counts.networks > 0 ? plural(counts.networks, "network") : null,
    counts.images > 0 ? plural(counts.images, "image") : null,
    counts.buildCache > 0 ? plural(counts.buildCache, "build cache record") : null,
    counts.firewallRules > 0
      ? `${plural(counts.firewallRules, "firewall rule")} for the ports apps published`
      : null,
    ...(answer.setupRemoved ?? []),
  ].filter((line): line is string => line !== null);
  const kept = [...answer.kept];
  const commands: ServerRemovalResult["commands"] = [];
  if (answer.files === "removing") {
    // A runner from before 32.28e removes what setup listed adding after it answered.
    if (answer.setupRemoved === undefined) {
      removed.push("what server setup listed adding (firewall rules, Docker CLI plugins)");
      for (const plugin of plugins) {
        kept.push(`the Docker CLI plugin ${plugin}, which this runner's version can't remove`);
      }
    }
    removed.push("the runner and its service, and Nearzero's folders and files");
  } else {
    kept.push(
      "the runner, its folders and files, and what server setup added, because the runner can't use sudo",
    );
    commands.push(UNINSTALL_STEP);
  }
  return { outcome: "removed", via: "runner", note: null, removed, kept, commands };
}

function hostResult(server: string, via: "runner" | "ssh"): ServerRemovalResult {
  return {
    outcome: "host",
    via,
    note: alsoHostRemovalNote(server),
    removed: [],
    kept: [],
    commands: [],
  };
}

function unreachableResult(server: string): ServerRemovalResult {
  return {
    outcome: "unreachable",
    via: null,
    note: unreachableRemovalNote(server),
    removed: [],
    kept: [],
    commands: [UNINSTALL_STEP],
  };
}

/** The result of the uninstaller run over SSH. */
export function fromUninstaller(
  output: ServerDeleteOutput,
  code: number | null,
  stderr: string,
  server: string,
): ServerRemovalResult {
  if (output.status === "host") return hostResult(server, "ssh");
  if (code === 0 && (output.status === "removed" || output.status === "none")) {
    return {
      outcome: "removed",
      via: "ssh",
      note: null,
      removed: output.removed,
      kept: output.kept,
      commands: [],
    };
  }
  const said = stderr
    .split(/\r?\n/)
    .map((line) => line.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ").trim())
    .filter(Boolean);
  const reason =
    output.refused.length > 0
      ? output.refused.join(" ")
      : (said.at(-1) ?? `The uninstaller stopped (exit code ${code ?? "unknown"}).`);
  return {
    outcome: "refused",
    via: "ssh",
    note: refusedRemovalNote(server, reason.slice(0, 1_000)),
    removed: output.removed,
    kept: output.kept,
    commands: [UNINSTALL_STEP],
  };
}

/** Whether Nearzero was ever on the server: setup signed in, or a runner joined. */
async function everThere(db: Db, server: ServerAccess): Promise<boolean> {
  if (server.hostKeyFingerprint) return true;
  const runner = await db
    .selectFrom("runner")
    .select("id")
    .where("server_id", "=", server.id)
    .executeTakeFirst();
  if (runner) return true;
  const run = await db
    .selectFrom("server_setup_run")
    .select("id")
    .where("server_id", "=", server.id)
    .executeTakeFirst();
  return run !== undefined;
}

/**
 * Nearzero stopped while it removed itself from a server being deleted (spec 32.29b): nothing is
 * recorded and the server's records stay, and the delete's job runs again once Nearzero is back.
 */
export class RemovalInterrupted extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      "Nearzero stopped while it removed itself from the server; the delete goes on once it is back.",
      options,
    );
    this.name = "RemovalInterrupted";
  }
}

/** Nearzero is stopping: its runners are gone, or the job was told to stop. */
function stopping(services: ControlServices, signal?: AbortSignal): boolean {
  return services.runners.stopping || signal?.aborted === true;
}

/**
 * Waits for the server's runner to reconnect when it was there a moment ago (heard from in the
 * last 2 minutes) or this delete runs again after Nearzero stopped: a runner reconnects by itself
 * once Nearzero is back, and it is the one to remove Nearzero (spec 32.29b). True once it is.
 */
async function runnerBack(
  services: ControlServices,
  serverId: string,
  options: { again: boolean; signal?: AbortSignal },
): Promise<boolean> {
  if (services.runners.connection(serverId)) return true;
  const seen = await services.db
    .selectFrom("runner")
    .select("last_seen_at")
    .where("server_id", "=", serverId)
    .where("revoked_at", "is", null)
    .where("last_seen_at", "is not", null)
    .orderBy("last_seen_at", "desc")
    .executeTakeFirst();
  if (!seen?.last_seen_at) return false;
  if (!options.again && Date.now() - seen.last_seen_at.getTime() > RUNNER_RECENT_MS) return false;
  const until = Date.now() + RUNNER_RETURN_MS;
  while (Date.now() < until && !stopping(services, options.signal)) {
    await Bun.sleep(250);
    if (services.runners.connection(serverId)) return true;
  }
  return false;
}

function reasonOf(error: unknown): string {
  if (error instanceof AccessFailure) return error.failure.message;
  return error instanceof Error ? error.message : String(error);
}

function readableAnswer(answer: unknown): answer is ServerUninstallAnswer {
  const value = answer as Partial<ServerUninstallAnswer> | null;
  return (
    typeof value === "object" &&
    value !== null &&
    (value.nearzeroHost === true ||
      (typeof value.removed === "object" &&
        value.removed !== null &&
        Array.isArray(value.kept) &&
        (value.files === "removing" || value.files === "no_rights")))
  );
}

/** Has the runner remove Nearzero; null when it can't, so the SSH path is tried. */
async function throughRunner(
  services: ControlServices,
  log: Logger,
  server: ServerAccess,
  apps: string[],
  setup: UnrecordedSetup,
): Promise<ServerRemovalResult | null> {
  // A runner that looks offline because Nearzero is stopping isn't one (spec 32.29b).
  if (services.runners.stopping) throw new RemovalInterrupted();
  if (!services.runners.connection(server.id)) return null;
  try {
    // The Nearzero host's machine keeps everything: checked here first, so a runner from before
    // its own check removes nothing there either.
    const listed = (await services.runners.command(
      server.id,
      "container.list",
      { all: true, labels: [CONTROL_PLANE_LABEL] },
      { timeoutMs: 60_000 },
    )) as unknown[];
    if (listed.length > 0) return hostResult(server.name, "runner");
    const answer = (await services.runners.command(
      server.id,
      "server.uninstall",
      { delaySeconds: RUNNER_DELAY_SECONDS, apps, setupPlugins: setup.plugins },
      { timeoutMs: RUNNER_TIMEOUT_MS },
    )) as ServerUninstallAnswer;
    if (!readableAnswer(answer)) throw new Error("The runner's answer wasn't one Nearzero reads.");
    return fromRunnerAnswer(answer, server.name, setup.plugins);
  } catch (error) {
    // Nearzero stopping took the answer away, not the runner: the delete runs again once it is
    // back, and doesn't go on over SSH (spec 32.29b).
    if (error instanceof HubStopping || services.runners.stopping) {
      throw new RemovalInterrupted({ cause: error });
    }
    const unsupported = error instanceof RunnerCommandError && error.runnerCode === "unsupported";
    log.info("the runner couldn't remove Nearzero from a deleted server; trying SSH", {
      server: server.name,
      reason: unsupported ? "too old for server.uninstall" : reasonOf(error),
    });
    return null;
  }
}

/** Runs the uninstaller over SSH; null when the server can't be reached that way. */
async function throughSsh(
  services: ControlServices,
  log: Logger,
  server: ServerAccess,
  apps: string[],
  setup: UnrecordedSetup,
  signal?: AbortSignal,
): Promise<ServerRemovalResult | null> {
  // Only the host key recorded when setup signed in: never one seen for the first time now.
  if (!server.hostKeyFingerprint) return null;
  try {
    const { session, sudo, facts } = await signIn(services, server, signal);
    try {
      if (!facts.hasBash) {
        return fromUninstaller(
          {
            status: null,
            removed: [],
            kept: [],
            refused: ["bash isn't installed there, and the uninstaller needs it."],
          },
          null,
          "",
          server.name,
        );
      }
      const result = await session.exec(remoteCommand({ shell: "bash", sudo }), {
        stdin: serverDeleteScript(apps, setup.plugins),
        timeoutMs: SSH_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
      return fromUninstaller(
        parseServerDeleteOutput(result.stdout),
        result.code,
        result.stderr,
        server.name,
      );
    } finally {
      session.close();
    }
  } catch (error) {
    // Stopped because Nearzero is stopping, not because the server is out of reach (32.29b).
    if (signal?.aborted) throw new RemovalInterrupted({ cause: error });
    // Signed in, but without sudo the uninstaller can't run: say that, not "couldn't reach".
    if (error instanceof AccessFailure && error.failure.kind === "sudo_missing") {
      return {
        outcome: "refused",
        via: "ssh",
        note: refusedRemovalNote(server.name, noSudoRemovalReason(server.user)),
        removed: [],
        kept: [],
        commands: [UNINSTALL_STEP],
      };
    }
    log.info("couldn't sign in to remove Nearzero from a deleted server", {
      server: server.name,
      reason: reasonOf(error),
    });
    return null;
  }
}

/**
 * Removes Nearzero from a server being deleted, before its records go: its runner, else the
 * uninstaller over SSH, else the command for the person to run there. Throws
 * {@link RemovalInterrupted} when Nearzero stops before there is an answer (spec 32.29b).
 * `again`: the delete's job runs again (Nearzero stopped during an earlier attempt).
 */
export async function removeNearzeroFrom(
  services: ControlServices,
  log: Logger,
  server: ServerAccess,
  options: { signal?: AbortSignal; again?: boolean } = {},
): Promise<ServerRemovalResult> {
  const { db } = services;
  const { signal } = options;
  if (!(await everThere(db, server))) {
    return { outcome: "nothing", via: null, note: null, removed: [], kept: [], commands: [] };
  }
  if (stopping(services, signal)) throw new RemovalInterrupted();
  const [apps, setup] = await Promise.all([
    knownAppNames(db, server.id),
    unrecordedSetup(db, server.id),
  ]);
  await runnerBack(services, server.id, {
    again: options.again === true,
    ...(signal ? { signal } : {}),
  });
  const result =
    (await throughRunner(services, log, server, apps, setup)) ??
    (await throughSsh(services, log, server, apps, setup, signal));
  // Neither could be asked because Nearzero is stopping: that isn't "couldn't reach".
  if (!result && stopping(services, signal)) throw new RemovalInterrupted();
  if (!result) return unreachableResult(server.name);
  // The web ports a setup before 1.1.0-dev opened stay: whether it added them is unknown.
  if (result.outcome === "removed") {
    for (const firewall of setup.firewalls) {
      result.kept.push(firewallKeptLine(firewall));
      result.commands.push({
        what: `Close 80/tcp, 443/tcp and 443/udp in ${firewall}`,
        command: FIREWALL_CLOSE_COMMANDS[firewall],
      });
    }
  }
  return result;
}
