import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { join } from "node:path";
import {
  editionLabels,
  imageInfo,
  NEARZERO_LABELS,
  type ParsedCommandParams,
  PRIVATE_NETWORK,
  SCREENSHOT_MAX_BYTES,
  SCREENSHOT_TIMEOUT_MS,
  SCREENSHOT_WINDOW,
  type ScreenshotAnswer,
  type ScreenshotCommandKind,
  screenshotImage,
  VERSION,
} from "@nearzero/shared";
import { type CommandContext, CommandError } from "../commands.ts";
import { type DockerClient, DockerError } from "../docker/client.ts";
import type { Log } from "../log.ts";

/**
 * `site.screenshot` (spec 43): a picture of an app as a visitor sees it, for the console's
 * cards. commands.ts adds it to its table.
 *
 * The runner opens the app in a browser container of Nearzero's own image (the tag is the
 * runner's version), on the private network the app and the router share, at the container's
 * name and service port over plain HTTP. The name is pinned to the address the runner checked
 * (NEARZERO_SHOT_PIN), and the image's own gate lets the page reach that address and the public
 * internet's web ports only, never the router's private side, other apps, databases or this
 * machine's other ports (container/shot/shot.ts).
 * The browser runs a page nobody checked, so its container gets nothing more than that network:
 * no capabilities, no new privileges, an unprivileged user, a read-only root with a small /tmp,
 * a memory, process and CPU limit, and a hard time limit, after which it is killed and removed.
 * It carries Nearzero's labels (component "shot", never a service's), so cleanup knows it.
 *
 * Shots on one server run one at a time. An image that couldn't be pulled (before a release
 * publishes it) isn't tried again for a while. Every failure is an error the control plane
 * logs and drops; it never touches the app.
 */

type Handler<K extends ScreenshotCommandKind> = (
  params: ParsedCommandParams<K>,
  context: CommandContext,
) => Promise<unknown>;

/** The component label on browser containers, which cleanup removes when one is left over. */
export const SHOT_COMPONENT = "shot";
/** How long pulling the browser image may take. */
const PULL_TIMEOUT_MS = 5 * 60_000;
/** After a failed pull, how long the runner waits before trying the image again. */
const PULL_RETRY_AFTER_MS = 15 * 60_000;
/** The unprivileged user the browser runs as (the image's own). */
const SHOT_USER = "10001:10001";
/** How much of the browser's standard error is kept: its last line says what went wrong. */
const STDERR_KEPT = 4096;

export interface ShotDeps {
  docker: Pick<
    DockerClient,
    | "inspectContainer"
    | "imageExists"
    | "pullImage"
    | "noteBrought"
    | "listContainers"
    | "removeContainer"
  >;
  /** The environment the Docker CLI runs with (DOCKER_HOST, HOME, PATH). */
  env: Record<string, string>;
  log: Log;
  signal: AbortSignal;
  /** The image; the runner's own version's by default. */
  image?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * The arguments of `docker` that start one browser container. `pin` is the app's address on the
 * private network, which the browser uses for the container's name.
 */
export function shotArgs(name: string, image: string, url: string, pin: string): string[] {
  const labels = {
    [NEARZERO_LABELS.managed]: "true",
    [NEARZERO_LABELS.component]: SHOT_COMPONENT,
    ...editionLabels(),
  };
  return [
    "run",
    "--rm",
    "--name",
    name,
    "--pull",
    "never",
    // Only the app's own network: never the host's, never another.
    "--network",
    PRIVATE_NETWORK,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=256m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    SHOT_USER,
    "--memory",
    "512m",
    "--memory-swap",
    "512m",
    "--pids-limit",
    "256",
    "--cpus",
    "1",
    // The image goes to standard output only; nothing is kept in Docker's logs.
    "--log-driver",
    "none",
    "--env",
    `NEARZERO_SHOT_PIN=${pin}`,
    ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    image,
    url,
    String(SCREENSHOT_WINDOW.width),
    String(SCREENSHOT_WINDOW.height),
    String(SCREENSHOT_WINDOW.scale),
  ];
}

/** The last pull of an image that failed, by image. */
const failedPulls = new Map<string, number>();
/** Shots run one after another. */
let queue: Promise<unknown> = Promise.resolve();

/** For tests: forgets failed pulls. */
export function resetShots(): void {
  failedPulls.clear();
}

async function ensureShotImage(deps: ShotDeps, image: string): Promise<void> {
  if (await deps.docker.imageExists(image)) return;
  const failedAt = failedPulls.get(image);
  if (failedAt !== undefined && Date.now() - failedAt < PULL_RETRY_AFTER_MS) {
    throw new CommandError("failed", `${image} couldn't be pulled a moment ago.`);
  }
  try {
    await deps.docker.pullImage(image, {
      signal: AbortSignal.any([deps.signal, AbortSignal.timeout(PULL_TIMEOUT_MS)]),
      onProgress: () => {},
    });
  } catch (error) {
    // A cancelled command says nothing about the image: the next shot pulls it.
    if (deps.signal.aborted) throw new CommandError("cancelled", "The command was cancelled.");
    failedPulls.set(image, Date.now());
    throw new CommandError("failed", `${image} couldn't be pulled: ${(error as Error).message}`);
  }
  failedPulls.delete(image);
  await deps.docker.noteBrought(image);
}

/**
 * The app's container, checked: the service's own, running, on the private network. Answers its
 * address there, which the browser is pinned to.
 */
async function checkContainer(
  deps: ShotDeps,
  params: ParsedCommandParams<"site.screenshot">,
): Promise<string> {
  const details = await deps.docker.inspectContainer(params.container).catch((error: unknown) => {
    if (error instanceof DockerError && error.status === 404) {
      throw new CommandError("not_found", `${params.container} isn't on this server any more.`);
    }
    throw error;
  });
  if (details.Config.Labels?.[NEARZERO_LABELS.service] !== params.serviceId) {
    throw new CommandError("invalid", `${params.container} isn't this service's container.`);
  }
  if (!details.State.Running) {
    throw new CommandError("failed", `${params.container} isn't running.`);
  }
  const network = Object.hasOwn(details.NetworkSettings.Networks ?? {}, PRIVATE_NETWORK)
    ? details.NetworkSettings.Networks[PRIVATE_NETWORK]
    : undefined;
  if (!network) {
    throw new CommandError("failed", `${params.container} isn't on ${PRIVATE_NETWORK}.`);
  }
  if (isIP(network.IPAddress) === 0) {
    throw new CommandError("failed", `${params.container} has no address on ${PRIVATE_NETWORK}.`);
  }
  return network.IPAddress;
}

/**
 * Removes browser containers a stopped runner left behind; never fails. Only those older than a
 * shot may take: another runner on the same Docker (a server on the Nearzero host's machine) may
 * be taking one now.
 */
async function removeLeftovers(deps: ShotDeps, timeoutMs: number): Promise<void> {
  try {
    const left = await deps.docker.listContainers({
      all: true,
      labels: [`${NEARZERO_LABELS.component}=${SHOT_COMPONENT}`],
    });
    const before = Date.now() / 1000 - timeoutMs / 1000 - 60;
    for (const container of left) {
      if (container.Created > before) continue;
      await deps.docker.removeContainer(container.Id, { force: true }).catch(() => {});
    }
  } catch {
    // The next shot tries again.
  }
}

/** The last `keep` bytes of a stream, as text: a browser that writes without end can't fill memory. */
async function lastBytes(stream: ReadableStream<Uint8Array>, keep: number): Promise<string> {
  let kept = new Uint8Array(0);
  for await (const chunk of stream) {
    const joined = new Uint8Array(kept.byteLength + chunk.byteLength);
    joined.set(kept);
    joined.set(chunk, kept.byteLength);
    kept = joined.byteLength > keep ? joined.slice(joined.byteLength - keep) : joined;
  }
  return new TextDecoder().decode(kept);
}

/** Runs the browser container, reading at most `maxBytes` of its output, for `timeoutMs`. */
async function runShot(
  deps: ShotDeps,
  name: string,
  argv: string[],
  timeoutMs: number,
  maxBytes: number,
): Promise<Uint8Array> {
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn(["docker", ...argv], {
      env: deps.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new CommandError(
      "failed",
      `Docker's command line couldn't start: ${(error as Error).message}`,
    );
  }
  let stopped: "timeout" | "size" | "cancelled" | null = null;
  const stop = (why: "timeout" | "size" | "cancelled") => {
    if (stopped) return;
    stopped = why;
    child.kill("SIGKILL");
  };
  const timer = setTimeout(() => stop("timeout"), timeoutMs);
  const onAbort = () => stop("cancelled");
  deps.signal.addEventListener("abort", onAbort, { once: true });
  // Cancelled before it started: "abort" has already fired.
  if (deps.signal.aborted) onAbort();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stderr = lastBytes(child.stderr, STDERR_KEPT).catch(() => "");
  try {
    for await (const chunk of child.stdout) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        stop("size");
        break;
      }
      chunks.push(chunk);
    }
    const code = await child.exited;
    const said = (await stderr).trim().split("\n").at(-1)?.slice(0, 500) ?? "";
    if (stopped === "timeout") {
      throw new CommandError("timeout", `The screenshot took over ${timeoutMs / 1000} seconds.`);
    }
    if (stopped === "size") {
      throw new CommandError("failed", `The screenshot was over ${maxBytes} bytes.`);
    }
    if (stopped === "cancelled") throw new CommandError("cancelled", "The command was cancelled.");
    if (code !== 0) {
      throw new CommandError("failed", said || `The browser container ended with code ${code}.`);
    }
  } finally {
    clearTimeout(timer);
    deps.signal.removeEventListener("abort", onAbort);
    if (stopped) {
      // Killing the Docker CLI leaves the container running: remove it too.
      await deps.docker.removeContainer(name, { force: true }).catch(() => {});
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Takes the screenshot: checks, the image, then the browser container. */
export async function takeScreenshot(
  params: ParsedCommandParams<"site.screenshot">,
  deps: ShotDeps,
): Promise<ScreenshotAnswer> {
  const image = deps.image ?? screenshotImage(VERSION);
  const timeoutMs = deps.timeoutMs ?? SCREENSHOT_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? SCREENSHOT_MAX_BYTES;
  const pin = await checkContainer(deps, params);
  const turn = queue.then(async () => {
    // Cancelled while it waited its turn: its abort was before anyone listened.
    if (deps.signal.aborted) throw new CommandError("cancelled", "The command was cancelled.");
    await removeLeftovers(deps, timeoutMs);
    await ensureShotImage(deps, image);
    const name = `nearzero-shot-${randomBytes(6).toString("hex")}`;
    const url = `http://${params.container}:${params.port}/`;
    const started = Date.now();
    const argv = shotArgs(name, image, url, pin);
    const bytes = await runShot(deps, name, argv, timeoutMs, maxBytes);
    const info = imageInfo(bytes);
    if (!info)
      throw new CommandError("failed", "The browser answered something that isn't an image.");
    deps.log.debug("screenshot taken", {
      service: params.serviceId,
      bytes: bytes.byteLength,
      ms: Date.now() - started,
    });
    return { ...info, data: Buffer.from(bytes).toString("base64") };
  });
  queue = turn.catch(() => {});
  return turn;
}

/** The environment the Docker CLI runs with: Docker's socket and a home of its own. */
function cliEnv(context: CommandContext): Record<string, string> {
  const home = join(context.workDirectory, "home");
  return {
    DOCKER_HOST: `unix://${context.dockerSocket}`,
    HOME: home,
    DOCKER_CONFIG: join(home, ".docker"),
    PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  };
}

export const screenshotHandlers: { [K in ScreenshotCommandKind]: Handler<K> } = {
  "site.screenshot": (params, context) =>
    takeScreenshot(params, {
      docker: context.docker,
      env: cliEnv(context),
      log: context.log,
      signal: context.signal,
    }),
};
