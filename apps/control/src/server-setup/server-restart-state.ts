import { NEARZERO_LABELS, SERVER_RESTART_TEXT, type ServerRestartView } from "@nearzero/shared";
import { sql } from "kysely";
import type { WorkspaceAccess } from "../access/grants.ts";
import type { Db } from "../db/database.ts";
import type { Logger } from "../log.ts";
import { serviceTarget } from "../projects/objects.ts";
import type { ControlServices } from "../services.ts";
import "./tables.ts";

/**
 * A server's restarts from Nearzero as they are stored (spec 46.7): whether one is going, which
 * containers are back, and what a reader is shown. Apart from server-restart.ts so the server
 * list, deploys and setup can read them without the job.
 */

/** A service's container that ran before a restart. */
export interface RestartContainer {
  id: string;
  service: string;
  /** It had a health check that passed, or none at all. */
  healthy: boolean;
  /** Swarm starts its own, as new containers. */
  swarm: boolean;
}

/** What is known of a container now: a `container.list` answer, or the runner's last state. */
export interface SeenContainer {
  id: string;
  state: string;
  status: string;
  labels: Record<string, string>;
}

/** Failing its health check, or not through its first one yet. */
const NOT_HEALTHY = /\((unhealthy|health: starting)\)/i;

function up(container: SeenContainer, healthy: boolean): boolean {
  return container.state === "running" && !(healthy && NOT_HEALTHY.test(container.status));
}

/**
 * The containers that ran before and aren't back up. One whose container is gone (Swarm makes new
 * ones, and so does a deploy) is back when its service runs another one in its place.
 */
export function stillDown(
  before: readonly RestartContainer[],
  now: readonly SeenContainer[],
): RestartContainer[] {
  const byId = new Map(now.map((item) => [item.id, item]));
  const known = new Set(before.map((item) => item.id));
  const spare = new Map<string, number>();
  for (const item of now) {
    const service = item.labels[NEARZERO_LABELS.service];
    if (!service || known.has(item.id) || !up(item, true)) continue;
    spare.set(service, (spare.get(service) ?? 0) + 1);
  }
  return before.filter((item) => {
    const same = byId.get(item.id);
    if (same && up(same, item.healthy)) return false;
    // A replacement counts for one that is gone, and for one a deploy left stopped behind it.
    const left = spare.get(item.service) ?? 0;
    if (left === 0) return true;
    spare.set(item.service, left - 1);
    return false;
  });
}

export function readContainers(value: unknown): RestartContainer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const raw = item as Partial<RestartContainer> | null;
    return typeof raw?.id === "string" && typeof raw.service === "string"
      ? [
          {
            id: raw.id,
            service: raw.service,
            healthy: raw.healthy !== false,
            swarm: raw.swarm === true,
          },
        ]
      : [];
  });
}

/** A restart nothing was heard from for this long, with its job gone, has stopped. */
const STALLED_MS = 10 * 60_000;

/**
 * Whether a server restarts now (deploys, setup and updates wait for it). One whose job is gone
 * holds nothing: it ends here first.
 */
export async function serverRestarting(db: Db, target: string, log?: Logger): Promise<boolean> {
  const row = await db
    .selectFrom("server_restart as r")
    .leftJoin("job as j", "j.id", "r.job_id")
    .select(["r.id", "r.updated_at", "j.state as job_state"])
    .where("r.target", "=", target)
    .where("r.state", "=", "running")
    .executeTakeFirst();
  if (!row) return false;
  const alive = row.job_state === "queued" || row.job_state === "running";
  if (alive || Date.now() - row.updated_at.getTime() < STALLED_MS) return true;
  await db
    .updateTable("server_restart")
    .set({
      state: "failed",
      failure_kind: "stalled",
      reason: SERVER_RESTART_TEXT.stalled,
      finished_at: new Date(),
      updated_at: new Date(),
    })
    .where("id", "=", row.id)
    .where("state", "=", "running")
    .execute();
  log?.warn("a server's restart stopped reporting", { target });
  return false;
}

/** A restart that couldn't be made is shown this long; the button is still there after it. */
const FAILURE_SHOWN_MS = 24 * 3_600_000;

/**
 * Each target's last restart, as `viewer` may see it: services they weren't given are neither
 * named nor counted (32.13). What is still down is compared with what runs now, so a service that
 * came back later, or that someone stopped or deleted since, leaves the list by itself.
 */
export async function restartViews(
  services: Pick<ControlServices, "db" | "runners">,
  targets: readonly string[],
  viewer?: WorkspaceAccess,
): Promise<Map<string, ServerRestartView>> {
  const found = new Map<string, ServerRestartView>();
  if (targets.length === 0) return found;
  const rows = await services.db
    .selectFrom("server_restart")
    .selectAll()
    .distinctOn("target")
    .where("target", "in", [...targets])
    .orderBy("target")
    .orderBy("created_at", "desc")
    .execute();
  if (rows.length === 0) return found;
  const ids = new Set(
    rows.flatMap((row) => readContainers(row.containers).map((item) => item.service)),
  );
  const placed =
    ids.size === 0
      ? []
      : await services.db
          .selectFrom("service")
          .select(["id", "name", "status", "server_id", "project_id", "environment_id"])
          .where(sql<boolean>`id::text = any(${sql.val([...ids])}::text[])`)
          .execute();
  const seen = new Map(
    placed
      .filter((service) => !viewer || viewer.can("service.see", serviceTarget(service)))
      .map((service) => [service.id, service]),
  );
  for (const row of rows) {
    const online = services.runners.isOnline(row.target);
    const away = row.state === "failed" && row.failure_kind === "no_return";
    // Back after all: its services are being checked (server-restart.ts, onServerBack).
    if (away && online) continue;
    const ended = row.finished_at?.getTime() ?? 0;
    if (row.state === "failed" && !away && Date.now() - ended > FAILURE_SHOWN_MS) continue;
    const now = online ? (services.runners.state(row.target)?.containers ?? null) : null;
    // Counted among all that ran before, so a service's others never stand in for the one down.
    const left = new Set(readContainers(row.down).map((item) => item.id));
    const before = readContainers(row.containers);
    const down = new Set(
      (now ? stillDown(before, now) : before)
        .filter((item) => left.has(item.id))
        .map((item) => item.service)
        .filter((id) => ["running", "failed"].includes(seen.get(id)?.status ?? "")),
    );
    found.set(row.target, {
      state: row.state === "running" ? "restarting" : row.state === "failed" ? "failed" : "done",
      step: row.state === "running" ? row.step : null,
      at: row.created_at.toISOString(),
      finishedAt: row.finished_at?.toISOString() ?? null,
      services: new Set(
        readContainers(row.containers)
          .map((item) => item.service)
          .filter((id) => seen.has(id)),
      ).size,
      down: [...down].map((id) => seen.get(id)?.name ?? "").sort((a, b) => a.localeCompare(b)),
      error: row.state === "failed" && !away ? row.reason : null,
      away,
    });
  }
  return found;
}
