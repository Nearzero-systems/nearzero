import type { ServerUninstallAnswer } from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import type { ControlServices } from "../services.ts";
import { knownAppNames } from "./known-apps.ts";
import { unrecordedSetup } from "./server-delete.ts";
import type { ServerUninstallState } from "./tables.ts";

/**
 * Removing Nearzero from the servers it manages, when the Nearzero host is uninstalled
 * (spec 32.10). The uninstaller runs `nearzero-control servers-uninstall …` inside the control
 * plane's container, a process of its own that can't reach the runners, so:
 *
 * - `servers-uninstall list` prints each server Nearzero manages, connected or offline;
 * - `servers-uninstall run` writes one `server_uninstall` row per server and queues
 *   {@link UNINSTALL_SERVERS_JOB}. The running control plane picks it up and sends each connected
 *   runner `server.uninstall`, which removes what Nearzero created there and then the runner
 *   itself; the command prints each server's result as its row is filled in, and returns when
 *   every one has answered (or after {@link RUN_LIMIT_MS}).
 *
 * The lines are tab separated, for the uninstaller to read:
 *   server	<connected|offline>	<name>	<address>
 *   result	<removed|failed|offline>	<name>	<address>	<message>
 */

export const UNINSTALL_SERVERS_JOB = "servers.uninstall-nearzero";

export const SERVERS_UNINSTALL_USAGE = [
  "  servers-uninstall list    List the servers Nearzero manages, connected or offline (for the",
  "                            uninstaller)",
  "  servers-uninstall run     Remove Nearzero from each connected server and wait for each answer",
];

/** A runner counts as connected when it said so and was heard from lately. */
const SEEN_WITHIN_MS = 2 * 60_000;
/** How long one server's teardown may take: removing many images and volumes is slow. */
export const SERVER_TIMEOUT_MS = 15 * 60_000;
/** How long `run` waits for every answer. */
const RUN_LIMIT_MS = SERVER_TIMEOUT_MS + 2 * 60_000;
/** Seconds the runner waits after answering before it removes itself. */
const RUNNER_DELAY_SECONDS = 5;

export interface ManagedServer {
  id: string;
  name: string;
  address: string;
  connected: boolean;
}

/**
 * Tabs and line breaks would break the uninstaller's lines, and the uninstaller prints these
 * fields in a terminal, where an escape sequence or a direction mark in a server's name or a
 * runner's message would act (spec 32.23b): every control character goes.
 */
export function field(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
}

/**
 * Every server Nearzero manages, in every workspace: those with a runner (connected or not), and
 * those setup signed in to (so it may have left files there). A server never signed in to has
 * nothing of Nearzero's.
 */
export async function managedServers(db: Db, now = Date.now()): Promise<ManagedServer[]> {
  const rows = await db
    .selectFrom("server as s")
    .leftJoin("runner as r", (join) =>
      join.onRef("r.server_id", "=", "s.id").on("r.revoked_at", "is", null),
    )
    .select([
      "s.id",
      "s.name",
      "s.address",
      "s.host_key_fingerprint",
      "r.id as runner_id",
      "r.credential_hash",
      "r.connected_at",
      "r.disconnected_at",
      "r.last_seen_at",
    ])
    .orderBy("s.name")
    .orderBy("s.id")
    .execute();
  const servers = new Map<string, ManagedServer>();
  for (const row of rows) {
    if (!row.runner_id && !row.host_key_fingerprint) continue;
    const connected =
      row.credential_hash !== null &&
      row.connected_at !== null &&
      row.disconnected_at === null &&
      row.last_seen_at !== null &&
      now - new Date(row.last_seen_at).getTime() < SEEN_WITHIN_MS;
    const known = servers.get(row.id);
    servers.set(row.id, {
      id: row.id,
      name: field(row.name),
      address: field(row.address),
      connected: (known?.connected ?? false) || connected,
    });
  }
  return [...servers.values()];
}

/** What a runner's answer says, in a few words for the uninstaller's line. */
export function answerMessage(answer: ServerUninstallAnswer): string {
  // The same machine as the Nearzero host (spec 32.28e): its runner removed nothing, and the
  // uninstaller running there removes Nearzero with the host's.
  if (answer.nearzeroHost) {
    return "it is also the Nearzero host, so Nearzero is removed from it with the host";
  }
  return answer.kept.length > 0 ? `kept ${answer.kept.join("; ")}` : "";
}

const payload = z.object({ batchId: z.string().uuid() });

async function finish(
  db: Db,
  batchId: string,
  serverId: string,
  state: ServerUninstallState,
  message: string | null,
): Promise<void> {
  await db
    .updateTable("server_uninstall")
    .set({ state, message: message === null ? null : field(message), finished_at: new Date() })
    .where("batch_id", "=", batchId)
    .where("server_id", "=", serverId)
    .execute();
}

async function uninstallOne(
  services: ControlServices,
  batchId: string,
  serverId: string,
): Promise<void> {
  const db = services.db;
  if (!services.runners.connection(serverId)) {
    await finish(db, batchId, serverId, "offline", null);
    return;
  }
  await db
    .updateTable("server_uninstall")
    .set({ state: "removing" })
    .where("batch_id", "=", batchId)
    .where("server_id", "=", serverId)
    .execute();
  try {
    const answer = (await services.runners.command(
      serverId,
      "server.uninstall",
      // The apps Nearzero ran there, whose pack caches are its own (spec 32.28f), and the
      // plugins a setup before 1.1.0-dev installed there (spec 32.28e).
      {
        delaySeconds: RUNNER_DELAY_SECONDS,
        apps: await knownAppNames(db, serverId),
        setupPlugins: (await unrecordedSetup(db, serverId)).plugins,
      },
      { timeoutMs: SERVER_TIMEOUT_MS },
    )) as ServerUninstallAnswer;
    if (answer.files === "no_rights") {
      await finish(
        db,
        batchId,
        serverId,
        "failed",
        "its apps and data are gone, but its runner can't use sudo, so the runner and its files stay",
      );
      return;
    }
    await finish(db, batchId, serverId, "removed", answerMessage(answer) || null);
  } catch (error) {
    await finish(
      db,
      batchId,
      serverId,
      "failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** The control plane's side: each server of the batch, at the same time. */
export function uninstallServersJob(services: ControlServices) {
  return defineJob({
    kind: UNINSTALL_SERVERS_JOB,
    payload,
    // Never again by itself: a runner that answered has removed itself.
    maxAttempts: 1,
    lane: "delete",
    async run({ batchId }) {
      const rows = await services.db
        .selectFrom("server_uninstall")
        .select("server_id")
        .where("batch_id", "=", batchId)
        .where("state", "=", "waiting")
        .execute();
      await Promise.all(rows.map((row) => uninstallOne(services, batchId, row.server_id)));
    },
  });
}

export interface UninstallIo {
  out(line: string): void;
  err(line: string): void;
}

export interface RunOptions {
  /** Between reads of the batch's rows. */
  pollMs?: number;
  limitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** `servers-uninstall list|run`; the exit code. */
export async function serversUninstallCommand(
  args: readonly string[],
  services: ControlServices,
  io: UninstallIo,
  options: RunOptions = {},
): Promise<number> {
  const [action] = args;
  if (action === "list") {
    for (const server of await managedServers(services.db)) {
      io.out(
        ["server", server.connected ? "connected" : "offline", server.name, server.address].join(
          "\t",
        ),
      );
    }
    return 0;
  }
  if (action !== "run") {
    io.err("Usage: nearzero-control servers-uninstall list|run");
    return 1;
  }
  const servers = await managedServers(services.db);
  const batchId = crypto.randomUUID();
  for (const server of servers.filter((one) => !one.connected)) {
    io.out(["result", "offline", server.name, server.address, ""].join("\t"));
  }
  const connected = servers.filter((one) => one.connected);
  if (connected.length === 0) return 0;
  await services.db
    .insertInto("server_uninstall")
    .values(
      connected.map((server) => ({
        batch_id: batchId,
        server_id: server.id,
        server_name: server.name,
        address: server.address,
      })),
    )
    .execute();
  await recordAudit(
    services.db,
    services.log,
    { kind: "command", label: "nearzero uninstall" },
    {
      action: "command.servers-uninstall",
      target: { kind: "server-uninstall", id: batchId },
      details: { servers: connected.map((server) => server.name) },
    },
  );
  await new JobQueue(services.db, { workerId: "control-cli" }).enqueue({
    kind: UNINSTALL_SERVERS_JOB,
    payload: { batchId },
    maxAttempts: 1,
    idempotencyKey: `servers-uninstall:${batchId}`,
  });
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = Date.now() + (options.limitMs ?? RUN_LIMIT_MS);
  const told = new Set<string>();
  for (;;) {
    const rows = await services.db
      .selectFrom("server_uninstall")
      .select(["server_id", "server_name", "address", "state", "message"])
      .where("batch_id", "=", batchId)
      .execute();
    for (const row of rows) {
      if (told.has(row.server_id)) continue;
      if (row.state === "waiting" || row.state === "removing") continue;
      told.add(row.server_id);
      io.out(["result", row.state, row.server_name, row.address, row.message ?? ""].join("\t"));
    }
    if (told.size >= rows.length) return 0;
    if (Date.now() >= deadline) {
      for (const row of rows) {
        if (told.has(row.server_id)) continue;
        io.out(
          [
            "result",
            "failed",
            row.server_name,
            row.address,
            "it didn't answer in time, so it may be partly removed",
          ].join("\t"),
        );
      }
      // Nobody waits for them any more: a late answer changes nothing.
      await services.db
        .updateTable("server_uninstall")
        .set({ state: "failed", message: "no answer in time", finished_at: sql<Date>`now()` })
        .where("batch_id", "=", batchId)
        .where("state", "in", ["waiting", "removing"])
        .execute();
      return 0;
    }
    await sleep(options.pollMs ?? 1000);
  }
}
