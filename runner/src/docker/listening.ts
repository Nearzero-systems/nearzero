import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { endianness } from "node:os";
import { join } from "node:path";
import {
  type ListeningAnswer,
  type ListeningSocket,
  NEARZERO_LABELS,
  ROUTER_CONTAINER,
} from "@nearzero/shared";
import type { DockerClient } from "./client.ts";

/**
 * Which TCP ports a container listens on, and on which addresses (spec 32.27b): a deploy moves
 * traffic to a new version only once something in it accepts connections where the routes send
 * them. Nothing is needed in the app's image.
 *
 * - **From the host.** A runner set up on a server runs in the server's own process namespace, so
 *   the container's main process is /proc/<pid> there, and /proc/<pid>/net/tcp and tcp6 are the
 *   tables of the container's network namespace.
 * - **Through a helper.** The Nearzero host's runner runs in a container of its own and can't see
 *   the host's processes. It starts a short-lived helper container from the router's image (on
 *   the server already, with cat) that joins the app container's network namespace and prints
 *   /proc/net/tcp and tcp6, which are then that namespace's tables. It runs with no capabilities,
 *   a read-only root filesystem and nothing mounted, and is removed afterwards.
 * - Otherwise the answer says why the sockets couldn't be read, and the deploy goes on without
 *   the check.
 *
 * The tables' format (Linux's net/ipv4/tcp_ipv4.c and net/ipv6/tcp_ipv6.c): a header line, then
 * one line per socket whose second field is the local address and port and whose fourth is the
 * state in hex, 0A for LISTEN. The port is 4 hex digits in network order, so it reads directly.
 * An IPv4 address is one 32-bit word printed in the kernel's own byte order (on x86 and arm64,
 * little-endian: 127.0.0.1 is 0100007F); an IPv6 address is four such words. A socket bound to an
 * IPv4-mapped address (::ffff:127.0.0.1) is in tcp6.
 */

/** The state of a listening socket in /proc/net/tcp (include/net/tcp_states.h, TCP_LISTEN). */
const LISTEN_STATE = 0x0a;

function bytesOfWord(hex: string, little: boolean): number[] {
  const bytes = [0, 2, 4, 6].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return little ? bytes.reverse() : bytes;
}

function ipv6Text(bytes: number[]): string {
  const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff;
  if (mapped && bytes[11] === 0xff) return `::ffff:${bytes.slice(12).join(".")}`;
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) {
    groups.push((((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0)).toString(16));
  }
  // The longest run of two or more zero groups becomes "::" (RFC 5952).
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < groups.length; ) {
    if (groups[start] !== "0") {
      start++;
      continue;
    }
    let end = start;
    while (end < groups.length && groups[end] === "0") end++;
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end;
  }
  if (bestLength < 2) return groups.join(":");
  return `${groups.slice(0, bestStart).join(":")}::${groups.slice(bestStart + bestLength).join(":")}`;
}

/** An address as /proc/net/tcp or tcp6 prints it, as text; null when it isn't one. */
export function procAddress(hex: string, little = endianness() === "LE"): string | null {
  if (!/^[0-9A-Fa-f]+$/.test(hex)) return null;
  if (hex.length === 8) return bytesOfWord(hex, little).join(".");
  if (hex.length === 32) {
    const bytes: number[] = [];
    for (let at = 0; at < 32; at += 8) bytes.push(...bytesOfWord(hex.slice(at, at + 8), little));
    return ipv6Text(bytes);
  }
  return null;
}

/**
 * The listening sockets in /proc/net/tcp and tcp6 text (one table, or both one after the other),
 * each port and address once, by port. Lines that aren't sockets (headers, a cat error) are
 * skipped.
 */
export function parseListening(text: string, little = endianness() === "LE"): ListeningSocket[] {
  const seen = new Map<string, ListeningSocket>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const local = fields[1];
    const state = fields[3];
    if (!/^\d+:$/.test(fields[0] ?? "") || !local || !state) continue;
    if (!/^[0-9A-Fa-f]{2}$/.test(state) || Number.parseInt(state, 16) !== LISTEN_STATE) continue;
    const colon = local.lastIndexOf(":");
    const portHex = local.slice(colon + 1);
    if (colon < 0 || !/^[0-9A-Fa-f]{4}$/.test(portHex)) continue;
    const port = Number.parseInt(portHex, 16);
    const address = procAddress(local.slice(0, colon), little);
    if (port === 0 || address === null) continue;
    seen.set(`${address} ${port}`, { port, address });
  }
  return [...seen.values()].sort(
    (a, b) => a.port - b.port || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
  );
}

/** Whether the text is a /proc/net/tcp table (its header names the local address). */
function looksLikeTable(text: string): boolean {
  return /\bsl\s+local_address\b/.test(text);
}

/** The listening sockets of the process `pid`'s network namespace, from a /proc; null if unread. */
export async function procListening(
  procRoot: string,
  pid: number,
  little = endianness() === "LE",
): Promise<ListeningSocket[] | null> {
  const folder = join(procRoot, String(pid), "net");
  const tcp = await readFile(join(folder, "tcp"), "utf8").catch(() => null);
  if (tcp === null || !looksLikeTable(tcp)) return null;
  // A kernel without IPv6 has no tcp6.
  const tcp6 = await readFile(join(folder, "tcp6"), "utf8").catch(() => "");
  return parseListening(`${tcp}\n${tcp6}`, little);
}

/** What the helper runs: both tables, tcp6 failing quietly into the output when it is missing. */
export const LISTENING_HELPER_COMMAND = ["cat", "/proc/net/tcp", "/proc/net/tcp6"] as const;

/**
 * The helper container: the router's image, in the app container's network namespace (its
 * /proc/net is then the app's), with every capability dropped, a read-only root filesystem, no
 * new privileges and nothing mounted. It only reads two files everyone may read.
 */
export function listeningHelperConfig(image: string, containerId: string): Record<string, unknown> {
  return {
    Image: image,
    User: "0:0",
    Entrypoint: [...LISTENING_HELPER_COMMAND],
    Cmd: [],
    Labels: { [NEARZERO_LABELS.managed]: "true" },
    AttachStdin: false,
    OpenStdin: false,
    Tty: false,
    HostConfig: {
      NetworkMode: `container:${containerId}`,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
    },
  };
}

/** How long the helper may take, start to end. */
const HELPER_TIMEOUT_MS = 30_000;

async function helperListening(
  docker: DockerClient,
  image: string,
  containerId: string,
): Promise<ListeningSocket[]> {
  const name = `${ROUTER_CONTAINER}-listen-${randomBytes(4).toString("hex")}`;
  await docker.createContainer(name, listeningHelperConfig(image, containerId));
  try {
    await docker.startContainer(name);
    await docker.waitContainer(name, "not-running", AbortSignal.timeout(HELPER_TIMEOUT_MS));
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of await docker.logs(name, {
      follow: false,
      tail: "all",
      timestamps: false,
      signal: AbortSignal.timeout(HELPER_TIMEOUT_MS),
    })) {
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    if (!looksLikeTable(text)) {
      const said = text.trim().split("\n")[0]?.slice(0, 300) ?? "";
      throw new Error(said ? `it printed "${said}"` : "it printed nothing");
    }
    return parseListening(text);
  } finally {
    await docker.removeContainer(name, { force: true }).catch(() => {});
  }
}

function sentence(text: string): string {
  const trimmed = text.trim().replace(/[.\s]+$/, "");
  return trimmed ? `${trimmed}.` : "no reason given.";
}

/**
 * The container's listening TCP sockets: from the host's /proc when this runner shares the
 * server's process namespace, else through the helper container, else why neither worked. A
 * container that doesn't exist is Docker's 404, thrown as for any other container command.
 */
export async function containerListening(
  docker: DockerClient,
  options: { id: string; containerized: boolean; image: string; procRoot?: string },
): Promise<ListeningAnswer> {
  const details = await docker.inspectContainer(options.id);
  if (!details.State.Running) {
    return { readable: false, reason: "The container isn't running." };
  }
  const pid = details.State.Pid ?? 0;
  // A runner in a container of its own has its own process numbers: /proc/<pid> there would be
  // another process, so it never reads it.
  if (!options.containerized && pid > 0) {
    const sockets = await procListening(options.procRoot ?? "/proc", pid);
    if (sockets) return { readable: true, via: "namespace", sockets };
  }
  if (!(await docker.imageExists(options.image).catch(() => false))) {
    return {
      readable: false,
      reason: `The router's image (${options.image}) isn't on this server, so the helper that reads them can't run.`,
    };
  }
  try {
    const sockets = await helperListening(docker, options.image, details.Id);
    return { readable: true, via: "helper", sockets };
  } catch (error) {
    return {
      readable: false,
      reason: `The helper that reads them couldn't: ${sentence((error as Error)?.message ?? String(error))}`,
    };
  }
}
