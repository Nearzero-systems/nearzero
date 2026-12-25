import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { RUNNER_PROTOCOL_MIN_SUPPORTED, RUNNER_PROTOCOL_VERSION, VERSION } from "@nearzero/shared";
import { FakeRunner } from "../../control/test/support/fake-runner.ts";
import { type AddedServer, type AddServerOptions, addServer } from "./servers.ts";
import type { ApiSession } from "./stack.ts";

/**
 * A pretend runner for the console's browser checks (the sweep and the end-to-end flows): it
 * enrolls with a one-time join token, connects over the real runner WebSocket, and answers every
 * command with the control plane's own test runner (apps/control/test/support/fake-runner.ts),
 * which speaks the real protocol against a small pretend Docker. Deploys then run end to end
 * without Docker.
 * - connectFakeHost: the Nearzero host's runner, with the token the control plane leaves in its
 *   handoff folder. Only services from before spec 32.21 run on the host.
 * - addFakeServer and joinFakeServer: a server that is ready for deployments, where new services
 *   go (spec 32.21), joined with its join command as a real server is.
 */

const ROOT = resolve(import.meta.dir, "..", "test-artifacts", "stack");

/**
 * A fresh handoff folder for one stack (no spaces: the control plane's rule), with a name of its
 * own even when two stacks start in the same millisecond.
 */
export async function handoffFolder(label: string): Promise<string> {
  const own = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const folder = join(ROOT, `handoff-${label}-${own}`);
  await mkdir(folder, { recursive: true });
  return folder;
}

export interface FakeHost {
  runner: FakeRunner;
  /** Drops the link, as a server going down does, and connects again after `awayMs`. */
  restart(awayMs: number): Promise<void>;
  close(): Promise<void>;
}

/** A server joined by the pretend runner. */
export interface FakeServer extends FakeHost {
  id: string;
  name: string;
}

async function joinToken(folder: string): Promise<string> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const token = (await readFile(join(folder, "host-join-token"), "utf8")).trim();
      if (token) return token;
    } catch {
      // Not written yet.
    }
    await Bun.sleep(200);
  }
  throw new Error(`The control plane left no host join token in ${folder}.`);
}

/**
 * Enrolls with a join token and connects. A server's runner always reaches Nearzero encrypted
 * (spec 31), and one seen on plain HTTP gets no work (C4-05): the test stack's plain port is told
 * so, as the router says it for HTTPS. The host's runner connects locally.
 */
async function connectRunner(
  controlUrl: string,
  token: string,
  remote: boolean,
): Promise<FakeHost> {
  const enrolled = await fetch(`${controlUrl}/api/v1/runner/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      joinToken: token,
      runnerVersion: VERSION,
      protocol: RUNNER_PROTOCOL_VERSION,
      minProtocol: RUNNER_PROTOCOL_MIN_SUPPORTED,
    }),
  });
  if (!enrolled.ok) throw new Error(`Enrolling the fake runner failed: ${await enrolled.text()}`);
  const { credential } = (await enrolled.json()) as { credential: string };

  const url = new URL("/api/v1/runner/connect", controlUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let welcomed = false;
  let deliver: ((frame: string) => void) | null = null;
  const open = async (): Promise<WebSocket> => {
    const link = new WebSocket(url.toString(), {
      headers: {
        authorization: `Bearer ${credential}`,
        ...(remote ? { "x-forwarded-proto": "https" } : {}),
      },
    } as unknown as string[]);
    await new Promise<void>((done, fail) => {
      link.addEventListener("open", () => done(), { once: true });
      link.addEventListener("error", () => fail(new Error("The fake runner couldn't connect.")), {
        once: true,
      });
    });
    link.addEventListener("message", (event) => {
      const frame =
        typeof event.data === "string"
          ? event.data
          : new TextDecoder().decode(event.data as ArrayBuffer);
      if (frame.includes('"type":"welcome"')) welcomed = true;
      deliver?.(frame);
    });
    return link;
  };
  let socket = await open();
  // The test runner talks to a hub; this one forwards over the socket instead.
  const hub = {
    attach(link: { send(frame: string): void; close(): void }) {
      deliver = (frame) => link.send(frame);
      return {
        message: (frame: string) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(frame);
        },
        closed: () => socket.close(),
      };
    },
    isOnline: () => welcomed,
  };
  const db = {
    insertInto: () => ({
      values: () => ({
        returning: () => ({ executeTakeFirstOrThrow: async () => ({ id: "fake-runner" }) }),
      }),
    }),
  };
  const runner = await FakeRunner.connect(db as never, hub as never, null);
  // What a real runner answers on a server whose router has nothing of its own yet.
  runner.extraHandlers.set("certificates.status", async () => ({
    readable: true,
    error: null,
    certificates: [],
    uploaded: [],
    attempts: [],
    holds: [],
    backoff: [],
    checkedAt: Date.now(),
  }));
  runner.extraHandlers.set("router.files", async () => ({ files: [], mainSettings: null }));
  // The link counts as dead after 35 s of silence: a heartbeat every 10 s, as the runner sends.
  let seq = 0;
  const beat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "heartbeat", seq: seq++, at: Date.now() }));
    }
  }, 10_000);
  return {
    runner,
    async restart(awayMs) {
      welcomed = false;
      runner.disconnect();
      await Bun.sleep(awayMs);
      socket = await open();
      await runner.reconnect();
    },
    async close() {
      clearInterval(beat);
      socket.close();
    },
  };
}

export async function connectFakeHost(controlUrl: string, folder: string): Promise<FakeHost> {
  const link = await connectRunner(controlUrl, await joinToken(folder), false);
  return {
    runner: link.runner,
    restart: link.restart,
    async close() {
      await link.close();
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/**
 * Joins a server with the pretend runner through its one-time join command, and waits until the
 * server is ready for deployments: a server that joined is marked ready once its runner connects
 * with every check passing.
 */
export async function joinFakeServer(
  controlUrl: string,
  api: ApiSession,
  server: Pick<AddedServer, "id" | "name">,
): Promise<FakeServer> {
  const join = await api.call<{ token: string }>("POST", `/servers/${server.id}/join-command`);
  const link = await connectRunner(controlUrl, join.token, true);
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const view = await api.call<{ server: { readiness: string } }>(
        "GET",
        `/servers/${server.id}`,
      );
      if (view.server.readiness === "ready") break;
      if (Date.now() > deadline) {
        throw new Error(`${server.name} never became ready (${view.server.readiness}).`);
      }
      await Bun.sleep(300);
    }
  } catch (error) {
    await link.close();
    throw error;
  }
  return { ...link, id: server.id, name: server.name };
}

/** A new server, ready for deployments, whose runner is the pretend one. */
export async function addFakeServer(
  controlUrl: string,
  api: ApiSession,
  options: AddServerOptions = {},
): Promise<FakeServer> {
  return joinFakeServer(controlUrl, api, await addServer(api, options));
}
