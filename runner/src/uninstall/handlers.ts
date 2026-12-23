import { spawn } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTROL_PLANE_LABEL,
  isNearzeroPackCache,
  NEARZERO_LABELS,
  type ParsedCommandParams,
  packCacheApp,
  SETUP_PLUGIN_FILES,
  type ServerUninstallAnswer,
  type UninstallCommandKind,
} from "@nearzero/shared";
import { BUILD_CACHE_FILE, readBuildCacheRecord } from "../builds/build-cache.ts";
import { PULLED_IMAGES_FILE } from "../builds/pulled-images.ts";
import { type CommandContext, CommandError } from "../commands.ts";
import { DockerError } from "../docker/client.ts";
import { runCommand } from "../exec/command.ts";
import { firewallHandlers } from "../firewall/handlers.ts";
import { SETUP_ADDED_BLOCK } from "./setup-added.ts";

/**
 * `server.uninstall` (spec 32.10): the runner removes what Nearzero created on its server, then
 * itself. It finds everything by Nearzero's own labels and names, never by a broad pattern:
 *
 * - containers carrying `dev.nearzero.edition=1` (every app, database and Compose stack container,
 *   the router, a DNS server, the BuildKit container), with their anonymous volumes;
 * - the networks of the Compose stacks it deployed: projects named by those containers' and
 *   Nearzero's volumes' Compose labels, and by the stack folders in its work folder
 *   (`<work>/compose/<project>`, which only the runner writes);
 * - volumes and networks carrying `dev.nearzero.edition=1`, and the buildpacks launch caches
 *   pack named itself for Nearzero's images (`pack-cache-nearzero_<app>_….launch`, spec 32.24)
 *   when `<app>` is an app Nearzero ran here (a folder under its apps folder, or an app the
 *   control plane names, spec 32.28f), each unless a container that isn't Nearzero's uses it;
 *   one named like that for an app it doesn't know stays, and is listed as kept;
 * - images carrying `dev.nearzero.edition=1`, the images it recorded pulling for builds and the
 *   build cache records it recorded its builds making, each unless something else uses it;
 * - the firewall rules it added for published ports (firewall.json), by syncing with nothing
 *   published;
 * - after it answered, its service and files (FILES below), and what server setup added that
 *   doesn't carry Nearzero's name (the firewall rules for 80 and 443 it opened, the Docker CLI
 *   plugins it installed, as setup listed them), its SSH configuration backup and Nearzero's
 *   Docker daemon log (spec 32.23b), by a short script it starts outside its own service, so
 *   stopping the service doesn't stop the removal.
 *
 * What server setup added goes before it answers too, so the answer names it (`setupRemoved`,
 * spec 32.28e), and the removal script runs the list again, which also removes the SSH
 * configuration backup and the daemon log should anything have come back. Each rule and plugin is
 * removed once (spec 32.29b): the first pass marks the list's lines done, which the second skips,
 * and the plugins a setup from before 1.1.0-dev installed, which it kept no list of and the
 * control plane names (`setupPlugins`), go to the removal script only when the first pass
 * couldn't run.
 *
 * The router stops being kept first, so it isn't put back while this runs. The Nearzero host's
 * runner refuses: the uninstaller on the host removes it with everything else. A server's runner
 * on the same machine as the Nearzero host (a container carrying the control plane's label runs on
 * its Docker) removes nothing and says so (`nearzeroHost`, spec 32.28e).
 */

type Handler<K extends UninstallCommandKind> = (
  params: ParsedCommandParams<K>,
  context: CommandContext,
) => Promise<unknown>;

/** What server setup puts on a server (apps/control/src/server-setup/scripts.ts PATHS). */
export const SERVER_FILES = {
  folders: [
    "/etc/nearzero",
    "/var/lib/nearzero-runner",
    "/var/lib/nearzero",
    "/usr/local/lib/nearzero",
  ],
  files: [
    "/usr/local/bin/nearzero-runner",
    // The runner an update kept, and one an update left half-way (spec 32.25).
    "/usr/local/bin/nearzero-runner.previous",
    "/usr/local/bin/nearzero-runner.new",
    "/var/log/nearzero-runner.log",
    "/run/nearzero-runner.pid",
  ],
  systemdUnit: "/etc/systemd/system/nearzero-runner.service",
  openrcService: "/etc/init.d/nearzero-runner",
  /** Automatic security updates (spec 46.2): the server goes back to its own settings. */
  securityUnit: "nearzero-security-updates",
  securityFiles: [
    "/etc/systemd/system/nearzero-security-updates.timer",
    "/etc/systemd/system/nearzero-security-updates.service",
    "/etc/apt/apt.conf.d/zz-nearzero-security-updates",
    "/etc/needrestart/conf.d/52nearzero.conf",
  ],
  pidFile: "/run/nearzero-runner.pid",
} as const;

const EDITION = `${NEARZERO_LABELS.edition}=1`;
const COMPOSE_PROJECT = "com.docker.compose.project";
/** A Compose project name as the runner writes them (runner-protocol's compose.up rule). */
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** The plugin names the block takes, as one shell word list (SETUP_PLUGIN_FILES only). */
function pluginList(plugins: readonly string[] = []): string {
  return plugins
    .filter((plugin) => (SETUP_PLUGIN_FILES as readonly string[]).includes(plugin))
    .join(" ");
}

/**
 * Removes what server setup added, now, and prints each thing it removed on a line of its own
 * (spec 32.28e): the same block the removal script and the uninstaller run.
 */
export function setupAddedScript(options: { setupPlugins?: readonly string[] } = {}): string {
  return `#!/bin/sh
# Nearzero: removes what server setup added to this server (spec 32.23b, 32.28e).
exec </dev/null 2>/dev/null
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
${SETUP_ADDED_BLOCK}NZU_SETUP_PLUGINS='${pluginList(options.setupPlugins)}'
nzu_remove_setup_added
printf '%s' "$NZU_SETUP_REMOVED" | while IFS= read -r line; do
  [ -z "$line" ] || printf 'nzu-setup-removed=%s\n' "$line"
done
rm -f "$0"
`;
}

/** The shell script that removes the runner's service and files after it answered. */
export function removalScript(options: {
  delaySeconds: number;
  runnerPid: number;
  setupPlugins?: readonly string[];
}): string {
  const { folders, files, systemdUnit, openrcService, pidFile } = SERVER_FILES;
  const { securityUnit, securityFiles } = SERVER_FILES;
  return `#!/bin/sh
# Nearzero: removes the runner's service and files from this server (spec 32.10).
exec </dev/null >/dev/null 2>&1
sleep ${Math.max(0, Math.floor(options.delaySeconds))}
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl disable --now nearzero-runner.service
  systemctl disable --now ${securityUnit}.timer
  systemctl stop ${securityUnit}.service
  rm -f ${systemdUnit}
fi
rm -f ${securityFiles.join(" ")}
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload
fi
if [ -f ${openrcService} ]; then
  rc-service nearzero-runner stop
  rc-update del nearzero-runner default
  rm -f ${openrcService}
fi
for pid in $(cat ${pidFile} 2>/dev/null) ${Math.floor(options.runnerPid)}; do
  case "$pid" in ''|*[!0-9]*) continue ;; esac
  [ "$pid" -gt 1 ] || continue
  kill "$pid" 2>/dev/null || continue
  n=0
  while kill -0 "$pid" 2>/dev/null && [ "$n" -lt 15 ]; do sleep 1; n=$((n + 1)); done
  kill -9 "$pid" 2>/dev/null
done
${SETUP_ADDED_BLOCK}NZU_SETUP_PLUGINS='${pluginList(options.setupPlugins)}'
nzu_remove_setup_added
rm -rf ${folders.join(" ")}
rm -f ${files.join(" ")}
rm -f "$0"
`;
}

export interface UninstallDeps {
  /** The runner's user id (0 is root). */
  uid: () => number;
  /** Runs a program to its end and says whether it worked (sudo -n true, systemd-run …). */
  run: (argv: readonly string[]) => Promise<boolean>;
  /** Starts a program that outlives the runner and its service. */
  detach: (argv: readonly string[]) => Promise<boolean>;
  /** Writes the removal script and answers its path. */
  writeScript: (text: string) => Promise<string>;
  /** Runs a program to its end and answers what it printed, or null when it failed. */
  capture: (argv: readonly string[]) => Promise<string | null>;
  /** Whether systemd runs this server (its services are stopped with their whole group). */
  systemd: () => Promise<boolean>;
  /** Removes the firewall rules Nearzero added (firewall.sync with nothing published). */
  firewall: (context: CommandContext) => Promise<unknown>;
  pid: number;
}

export const systemDeps: UninstallDeps = {
  uid: () => process.getuid?.() ?? 0,
  run: async (argv) => {
    const result = await runCommand({ argv, timeoutMs: 30_000 }).catch(() => null);
    return result?.exitCode === 0;
  },
  detach: (argv) =>
    new Promise((resolve) => {
      try {
        const child = spawn(argv[0] as string, argv.slice(1), {
          detached: true,
          stdio: "ignore",
          env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
        });
        child.once("error", () => resolve(false));
        child.once("spawn", () => {
          child.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    }),
  writeScript: async (text) => {
    const path = join(tmpdir(), `nearzero-uninstall-${crypto.randomUUID().slice(0, 12)}.sh`);
    await writeFile(path, text, { mode: 0o700 });
    return path;
  },
  capture: async (argv) => {
    const result = await runCommand({ argv, timeoutMs: 120_000 }).catch(() => null);
    return result?.exitCode === 0 ? result.output : null;
  },
  systemd: async () =>
    readdir("/run/systemd/system")
      .then(() => true)
      .catch(() => false),
  firewall: (context) => firewallHandlers["firewall.sync"]({}, context),
  pid: process.pid,
};

function what(error: unknown): string {
  return error instanceof DockerError
    ? error.message
    : ((error as Error)?.message ?? String(error));
}

/** Nearzero's Compose projects: from its labelled containers and volumes, and its stack folders. */
async function stackProjects(context: CommandContext): Promise<string[]> {
  const projects = new Set<string>();
  for (const container of await context.docker.listContainers({ all: true, labels: [EDITION] })) {
    const project = container.Labels?.[COMPOSE_PROJECT];
    if (project) projects.add(project);
  }
  for (const volume of await context.docker.listVolumes([EDITION])) {
    const project = volume.Labels?.[COMPOSE_PROJECT];
    if (project) projects.add(project);
  }
  const folders = await readdir(join(context.workDirectory, "compose"), {
    withFileTypes: true,
  }).catch(() => []);
  for (const folder of folders) if (folder.isDirectory()) projects.add(folder.name);
  return [...projects].filter((project) => PROJECT_NAME.test(project)).sort();
}

/** The apps whose folders are in the work folder (`<work>/apps/<app>`, one per app it built). */
async function appFolders(context: CommandContext): Promise<string[]> {
  const entries = await readdir(join(context.workDirectory, "apps"), {
    withFileTypes: true,
  }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function readLines(path: string): Promise<string[]> {
  return (await readFile(path, "utf8").catch(() => ""))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[^\s]+$/.test(line));
}

/** What `server.uninstall` is given; its lists may be left out, as an older control plane does. */
export type UninstallParams = Pick<ParsedCommandParams<"server.uninstall">, "delaySeconds"> &
  Partial<Omit<ParsedCommandParams<"server.uninstall">, "delaySeconds">>;

export async function uninstallServer(
  params: UninstallParams,
  context: CommandContext,
  deps: UninstallDeps = systemDeps,
): Promise<ServerUninstallAnswer> {
  if (context.containerized) {
    throw new CommandError(
      "invalid",
      "This is the Nearzero host's runner: the uninstaller on the host removes it with everything else.",
    );
  }
  const { docker } = context;
  const removed = {
    containers: 0,
    volumes: 0,
    networks: 0,
    images: 0,
    buildCache: 0,
    firewallRules: 0,
  };
  const kept: string[] = [];

  // The same machine as the Nearzero host: everything stays (spec 32.28e).
  const controlPlane = await docker.listContainers({ all: true, labels: [CONTROL_PLANE_LABEL] });
  if (controlPlane.length > 0) {
    context.log.info("this server is the Nearzero host too, so nothing was removed");
    return { removed, kept, files: "kept", nearzeroHost: true };
  }

  // Nothing is put back from here on: the router isn't kept any more.
  await context.router.retire();
  // Read before anything goes: what the runner recorded, and the stacks' projects.
  const pulled = await readLines(join(context.workDirectory, PULLED_IMAGES_FILE));
  const cache = await readBuildCacheRecord(join(context.workDirectory, BUILD_CACHE_FILE));
  const projects = await stackProjects(context);
  // The apps Nearzero ran here, whose pack caches are its own (spec 32.28f).
  const apps = new Set([...(params.apps ?? []), ...(await appFolders(context))]);

  for (const container of await docker.listContainers({ all: true, labels: [EDITION] })) {
    const name = (container.Names?.[0] ?? container.Id).replace(/^\//, "");
    try {
      // With its anonymous volumes; named ones go below, by their label.
      await docker.removeContainer(container.Id, { force: true });
      removed.containers++;
    } catch (error) {
      if (error instanceof DockerError && error.status === 404) continue;
      kept.push(`the container ${name} (${what(error)})`);
    }
  }

  for (const project of projects) {
    for (const network of await docker.listNetworks([`${COMPOSE_PROJECT}=${project}`])) {
      try {
        await docker.removeNetwork(network.Id);
        removed.networks++;
      } catch (error) {
        if (error instanceof DockerError && error.status === 404) continue;
        kept.push(`the network ${network.Name}, which something else still uses`);
      }
    }
  }
  for (const network of await docker.listNetworks([EDITION])) {
    try {
      await docker.removeNetwork(network.Id);
      removed.networks++;
    } catch (error) {
      if (error instanceof DockerError && error.status === 404) continue;
      kept.push(`the network ${network.Name}, which something else still uses`);
    }
  }

  for (const volume of await docker.listVolumes([EDITION])) {
    try {
      await docker.removeVolume(volume.Name);
      removed.volumes++;
    } catch (error) {
      if (error instanceof DockerError && error.status === 404) continue;
      kept.push(`the volume ${volume.Name}, which something else still uses`);
    }
  }
  // The buildpacks caches pack named itself, without labels, for Nearzero's images (spec 32.24):
  // matched by the exact name pack gives them, so a person's own pack caches stay, and only for
  // an app Nearzero ran here (spec 32.28f).
  for (const volume of await docker.listVolumes([])) {
    if (!isNearzeroPackCache(volume.Name)) continue;
    if (!packCacheApp(volume.Name, apps)) {
      kept.push(
        `the volume ${volume.Name}, named like a build cache of Nearzero's but for an app Nearzero didn't run on this server`,
      );
      continue;
    }
    try {
      await docker.removeVolume(volume.Name);
      removed.volumes++;
    } catch (error) {
      if (error instanceof DockerError && error.status === 404) continue;
      kept.push(
        error instanceof DockerError && error.status === 409
          ? `the volume ${volume.Name}, which a container that isn't Nearzero's uses`
          : `the volume ${volume.Name} (${what(error)})`,
      );
    }
  }

  // Images: Nearzero's own (labelled), then those it recorded pulling, unless a container uses one.
  const images = await docker.listImages({ labels: [EDITION] });
  for (const image of images) {
    const label = image.RepoTags?.[0] ?? image.Id.slice(0, 19);
    if ((await docker.containersUsing(image.Id)).length > 0) {
      kept.push(`the image ${label}, which a container that isn't Nearzero's uses`);
      continue;
    }
    try {
      // Every tag of it goes: they are all Nearzero's.
      await docker.removeImage(image.Id, true);
      removed.images++;
    } catch (error) {
      if (error instanceof DockerError && error.status === 404) continue;
      kept.push(`the image ${label} (${what(error)})`);
    }
  }
  for (const reference of pulled) {
    if (!(await docker.imageExists(reference).catch(() => false))) continue;
    if ((await docker.containersUsing(reference)).length > 0) {
      kept.push(`the image ${reference}, which a container that isn't Nearzero's uses`);
      continue;
    }
    try {
      await docker.removeImage(reference);
      removed.images++;
    } catch (error) {
      if (error instanceof DockerError && error.status === 404) continue;
      kept.push(`the image ${reference} (${what(error)})`);
    }
  }

  // The build cache its builds made. A record another one builds on goes after it, so a few
  // rounds; a record something still uses stays.
  let left = cache;
  for (let round = 0; round < 5 && left.length > 0; round++) {
    const present = new Set(await docker.buildCacheIds().catch(() => left));
    left = left.filter((id) => present.has(id));
    const before = left.length;
    for (const id of left) await docker.pruneBuildCacheRecord(id).catch(() => {});
    const after = new Set(await docker.buildCacheIds().catch(() => left));
    removed.buildCache += left.filter((id) => !after.has(id)).length;
    left = left.filter((id) => after.has(id));
    if (left.length === before) break;
  }
  if (left.length > 0) {
    kept.push(
      `${left.length} build cache record${left.length === 1 ? "" : "s"} that another build still uses`,
    );
  }

  // The firewall rules it added: nothing is published any more, so they all go.
  const firewall = (await deps.firewall(context).catch(() => null)) as {
    removed?: unknown[];
    notRemoved?: unknown[];
  } | null;
  removed.firewallRules = firewall?.removed?.length ?? 0;
  if ((firewall?.notRemoved?.length ?? 0) > 0) {
    kept.push("some firewall rules Nearzero added, which couldn't be removed");
  }

  // What server setup added, now, so the answer names it; then its files and itself, after this
  // answer is on its way. Both need root.
  const prefix = await rootPrefix(deps);
  if (prefix === null) {
    context.log.info("removed Nearzero from this server", { ...removed, kept: kept.length });
    return { removed, kept, files: "no_rights" };
  }
  const setupPlugins = params.setupPlugins ?? [];
  const said = await deps.capture([
    ...prefix,
    "/bin/sh",
    await deps.writeScript(setupAddedScript({ setupPlugins })),
  ]);
  const setupRemoved = (said ?? "")
    .split("\n")
    .filter((line) => line.startsWith("nzu-setup-removed="))
    .map((line) => line.slice("nzu-setup-removed=".length).trim())
    .filter(Boolean);
  if (said === null) kept.push("some of what server setup added, which couldn't be removed");
  // The plugins it named went above, so the removal script names them only when that couldn't
  // run: a plugin of the person's own under the same name stays (spec 32.29b).
  const files = await scheduleRemoval(
    params.delaySeconds,
    deps,
    prefix,
    said === null ? setupPlugins : [],
  );
  context.log.info("removed Nearzero from this server", { ...removed, kept: kept.length, files });
  return { removed, kept, files, setupRemoved };
}

/** What runs a program as root: nothing as root, sudo -n when it works, else null. */
async function rootPrefix(deps: UninstallDeps): Promise<string[] | null> {
  if (deps.uid() === 0) return [];
  return (await deps.run(["sudo", "-n", "true"])) ? ["sudo", "-n", "--"] : null;
}

async function scheduleRemoval(
  delaySeconds: number,
  deps: UninstallDeps,
  prefix: string[],
  setupPlugins: readonly string[],
): Promise<ServerUninstallAnswer["files"]> {
  const script = await deps.writeScript(
    removalScript({ delaySeconds, runnerPid: deps.pid, setupPlugins }),
  );
  // Under systemd the script runs as a unit of its own: stopping the runner's service stops
  // everything in its group, the script too if it were started from here.
  if (await deps.systemd()) {
    const unit = `nearzero-runner-removal-${Date.now().toString(36)}`;
    // systemd-run answers once the unit started, so its exit code says whether it did.
    if (
      await deps.run([
        ...prefix,
        "systemd-run",
        "--unit",
        unit,
        "--collect",
        "--quiet",
        "/bin/sh",
        script,
      ])
    ) {
      return "removing";
    }
  }
  return (await deps.detach([...prefix, "setsid", "/bin/sh", script])) ||
    (await deps.detach([...prefix, "/bin/sh", script]))
    ? "removing"
    : "no_rights";
}

export const uninstallHandlers: { [K in UninstallCommandKind]: Handler<K> } = {
  "server.uninstall": async (params, context) => uninstallServer(params, context),
};
