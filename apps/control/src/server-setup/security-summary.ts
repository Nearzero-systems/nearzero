import {
  SECURITY_WAITING_SHOWN_AFTER_MS,
  type SecurityUpdatesCheckView,
  type SecurityUpdatesSummary,
} from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import "./tables.ts";

/**
 * A server's stored security updates check (spec 46.4), read back, and the line its card shows
 * (46.3). Apart from security-updates.ts so the server list can read it without the jobs.
 */

export function storedCheck(value: unknown): Omit<SecurityUpdatesCheckView, "at"> | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<SecurityUpdatesCheckView>;
  if (typeof raw.automatic !== "boolean" || typeof raw.waiting !== "number") return null;
  const strings = (list: unknown) =>
    Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  return {
    system: typeof raw.system === "string" ? raw.system : null,
    family: raw.family === "apt" || raw.family === "dnf" ? raw.family : "other",
    unsupported: typeof raw.unsupported === "string" ? raw.unsupported : null,
    automatic: raw.automatic,
    ...(raw.managed === false ? { managed: false } : {}),
    waiting: raw.waiting,
    waitingPackages: strings(raw.waitingPackages),
    other: typeof raw.other === "number" ? raw.other : 0,
    restart: raw.restart === true,
    restartPackages: strings(raw.restartPackages),
    lastInstalledAt: typeof raw.lastInstalledAt === "string" ? raw.lastInstalledAt : null,
  };
}

/** The line on each server's card (46.3), for the servers given. */
export async function securitySummaries(
  db: Db,
  targets: string[],
  nowMs = Date.now(),
): Promise<Map<string, SecurityUpdatesSummary>> {
  const found = new Map<string, SecurityUpdatesSummary>();
  if (targets.length === 0) return found;
  const rows = await db
    .selectFrom("security_updates")
    .select(["target", "automatic", "check_result", "waiting_since"])
    .where("target", "in", targets)
    .execute();
  for (const row of rows) {
    const check = storedCheck(row.check_result);
    if (!check || check.unsupported) continue;
    const off = row.automatic === false || !check.automatic;
    const long =
      row.waiting_since !== null &&
      nowMs - row.waiting_since.getTime() >= SECURITY_WAITING_SHOWN_AFTER_MS;
    const waiting = check.waiting > 0 && (off || long) ? check.waiting : 0;
    if (check.restart || waiting > 0) found.set(row.target, { restart: check.restart, waiting });
  }
  return found;
}
