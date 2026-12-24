import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { setupBus } from "../src/server-setup/log.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { generateKeyPair } from "../src/ssh-keys/format.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import { type Browser, createHarness, type Harness, setUpNamedOwner } from "./support/harness.ts";

setDefaultTimeout(60_000);

/**
 * One live state for a server (spec 32.1): the setup events stream the server dialog follows
 * also carries the server's own view, on open and whenever its readiness can change: a setup
 * run's state, its runner connecting (which marks a joined server ready) or going away. The
 * console paints the Servers list from the same events, so a server whose setup finished reads
 * Ready everywhere without a reload. Before 1.1 the stream said nothing about the server, and
 * the list kept saying "Setup needed".
 */

let harness: Harness;
let owner: Browser;
let ed25519: { publicKey: string; privateKey: string };

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  harness = await createHarness({ extra: { objects } });
  ed25519 = await generateKeyPair("ed25519", "test");
}, 60_000);

afterAll(async () => {
  harness?.services.runners.stop();
  await harness.drop();
});

beforeEach(async () => {
  await harness.reset();
  await sql`truncate ssh_key, server, runner, runner_join_token, server_setup_run cascade`.execute(
    harness.test.db,
  );
  owner = await setUpNamedOwner(harness);
}, 30_000);

interface StreamEvent {
  type: string;
  data: Record<string, unknown>;
}

/** Reads a server's setup events as they come, until told to stop. */
async function openStream(serverId: string) {
  const headers = new Headers();
  headers.set("cookie", [...owner.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
  const controller = new AbortController();
  const response = await harness.app.request(
    `/api/v1/servers/${serverId}/setup/events`,
    { headers, signal: controller.signal },
    { peerAddress: "127.0.0.1" },
  );
  expect(response.status).toBe(200);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: StreamEvent[] = [];
  let buffer = "";
  let reading: Promise<void> | null = null;
  const pump = async () => {
    const next = await reader.read();
    if (next.done) return;
    buffer += decoder.decode(next.value, { stream: true });
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end < 0) break;
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let type = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) type = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trim());
      }
      if (data.length > 0) events.push({ type, data: JSON.parse(data.join("\n")) });
    }
  };
  /** Waits for the first event that matches, reading as needed; answers its place. */
  const wait = async (
    what: string,
    matches: (event: StreamEvent) => boolean,
    timeoutMs: number,
  ) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const at = events.findIndex(matches);
      if (at >= 0) return at;
      if (Date.now() > deadline) {
        throw new Error(`no ${what} event; got ${JSON.stringify(events.map((e) => e.type))}`);
      }
      reading ??= pump().finally(() => {
        reading = null;
      });
      await Promise.race([reading, Bun.sleep(50)]);
    }
  };
  /** Waits for the next `server` event that matches, reading as needed. */
  const server = async (readiness: string, timeoutMs = 5_000) => {
    const at = await wait(
      `"${readiness}" server`,
      (event) =>
        event.type === "server" &&
        (event.data.server as { readiness?: string } | undefined)?.readiness === readiness,
      timeoutMs,
    );
    return events[at]?.data.server as { id: string; readiness: string };
  };
  /** Where the first `run` event in this state is in the stream, reading as needed. */
  const run = (state: string, timeoutMs = 5_000) =>
    wait(
      `"${state}" run`,
      (event) =>
        event.type === "run" &&
        (event.data.run as { state?: string } | null | undefined)?.state === state,
      timeoutMs,
    );
  const close = async () => {
    controller.abort();
    await reader.cancel().catch(() => {});
  };
  return { events, server, run, close };
}

async function addServer(): Promise<string> {
  const key = await owner.post("/ssh-keys", { name: "deploy", ...ed25519 });
  const created = await owner.post("/servers", {
    name: "nolimit",
    sshKeyId: key.body.key.id,
    address: "203.0.113.50",
    sshUser: "ubuntu",
  });
  expect(created.status).toBe(201);
  return created.body.server.id as string;
}

describe("the server's live state on its setup events stream (spec 32.1)", () => {
  test("the stream opens with the server's view, then follows its runner: ready, then not reporting", async () => {
    const serverId = await addServer();
    const stream = await openStream(serverId);
    try {
      const first = await stream.server("setup_needed");
      expect(first.id).toBe(serverId);
      // The runner joins and passes its checks: the server is marked ready, and says so here.
      const runner = await FakeRunner.connect(harness.test.db, harness.services.runners, serverId);
      const ready = await stream.server("ready");
      expect(ready).toMatchObject({ id: serverId, readiness: "ready", setup: { state: "ready" } });
      expect((await owner.get(`/servers/${serverId}`)).body.server.readiness).toBe("ready");
      // It goes away: the same stream says Not reporting (inactive).
      runner.disconnect();
      await stream.server("inactive");
    } finally {
      await stream.close();
    }
  });

  test("a finished setup run brings the server's new view with it", async () => {
    const serverId = await addServer();
    const stream = await openStream(serverId);
    try {
      await stream.server("setup_needed");
      // A run that finishes: the job marks the run and the server, then tells the bus.
      const { workspace_id } = await harness.test.db
        .selectFrom("server")
        .select("workspace_id")
        .where("id", "=", serverId)
        .executeTakeFirstOrThrow();
      const run = await harness.test.db
        .insertInto("server_setup_run")
        .values({
          server_id: serverId,
          workspace_id,
          state: "succeeded",
          step: 15,
          steps: JSON.stringify([]),
          ssh_user: "ubuntu",
          finished_at: new Date(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await harness.test.db
        .updateTable("server")
        .set({ setup_state: "ready", setup_finished_at: new Date() })
        .where("id", "=", serverId)
        .execute();
      // Set up, with no runner yet: Not reporting, until it connects. The server's new view
      // comes first, so its badge has changed by the time the run reads as ended (32.23c).
      setupBus.emit(serverId, { type: "run", runId: run.id });
      await stream.server("inactive");
      const ended = await stream.run("succeeded");
      const view = stream.events.findIndex(
        (event) =>
          event.type === "server" &&
          (event.data.server as { readiness?: string } | undefined)?.readiness === "inactive",
      );
      expect(view).toBeLessThan(ended);
      await FakeRunner.connect(harness.test.db, harness.services.runners, serverId);
      await stream.server("ready");
    } finally {
      await stream.close();
    }
  });
});
