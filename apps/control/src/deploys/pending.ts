import { isDatabaseKind, type PendingChanges } from "@nearzero/shared";
import { sql } from "kysely";
import type { Db } from "../db/database.ts";
import { type AppSecrets, readAppSettings } from "../service-runtime/app-settings.ts";
import { readDatabaseSettings } from "../service-runtime/databases.ts";
import { type ServiceRow, secretsContext } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { variablesForTargets } from "../variables/deploy.ts";
import {
  type AppliedRecord,
  applicationApplied,
  comparePending,
  databaseApplied,
  fallbackPending,
  readApplied,
  reloadApplied,
} from "./applied.ts";

/**
 * "Changes waiting" (spec 32.27c) against the database: a deploy records what it applied, and a
 * service's detail compares what is saved now with what its running version applied.
 */

/** The version a service's traffic goes to now (or went to before it was stopped). */
async function runningRecord(db: Db, serviceId: string, except?: string) {
  let query = db
    .selectFrom("deployment")
    .select(["id", "status", "applied", "started_at", "created_at"])
    .where("service_id", "=", serviceId)
    .where("status", "in", ["active", "not_running"]);
  if (except) query = query.where("id", "!=", except);
  return query.orderBy("finished_at", "desc").limit(1).executeTakeFirst();
}

/**
 * Saves what a successful deploy applied on its deployment. A Reload records the groups it
 * applies and carries the others over from the version it restarted, which is still the running
 * one while the Reload ends.
 */
export async function recordApplied(
  db: Db,
  deployment: { id: string; service_id: string | null; trigger: string },
  applied: AppliedRecord,
): Promise<void> {
  let record = applied;
  if (deployment.trigger === "reload" && deployment.service_id) {
    const restarted = await runningRecord(db, deployment.service_id, deployment.id);
    record = reloadApplied(applied, readApplied(restarted?.applied ?? null));
  }
  await db
    .updateTable("deployment")
    .set({ applied: JSON.stringify(record) })
    .where("id", "=", deployment.id)
    .execute();
}

/**
 * What waits for a deploy on an application or a database: null while it was never deployed,
 * while a deploy is queued or runs, when its variables (or the file mounts' contents) can't be
 * read or a reference is broken (the Variables tab says why), and for other kinds. It opens the
 * service's variables as the Variables tab does, so only a service's detail asks for it.
 */
export async function pendingChanges(
  services: ControlServices,
  row: ServiceRow,
): Promise<PendingChanges | null> {
  const { db } = services;
  const application = row.kind === "application";
  if (!application && !isDatabaseKind(row.kind)) return null;
  if (row.status === "deploying") return null;
  const open = await db
    .selectFrom("deployment")
    .select("id")
    .where("service_id", "=", row.id)
    .where("status", "in", ["queued", "building"])
    .limit(1)
    .executeTakeFirst();
  if (open) return null;
  const running = await runningRecord(db, row.id);
  if (!running) return null;

  const settings = application ? readAppSettings(row.settings) : null;
  const builds = settings !== null && settings.source !== null && settings.source.type !== "image";
  const resolved = await variablesForTargets(
    db,
    services.secrets,
    row.id,
    builds ? ["runtime", "build"] : ["runtime"],
  );
  const values = (index: number): Record<string, string> | null => {
    const result = resolved[index];
    if (!result?.ok) return null;
    return Object.fromEntries(result.variables.map((variable) => [variable.name, variable.value]));
  };
  const runtime = values(0);
  const build = builds ? values(1) : null;
  if (runtime === null || (builds && build === null)) return null;

  const applied = readApplied(running.applied);
  if (applied === null) {
    // A version from before 32.27c: variables saved after it started count as waiting.
    const since = running.started_at ?? running.created_at;
    const later = await db
      .selectFrom("variable_set")
      .select("id")
      .where("workspace_id", "=", row.workspace_id)
      .where((eb) =>
        eb.or([eb("service_id", "=", row.id), eb("environment_id", "=", row.environment_id)]),
      )
      .where("updated_at", ">", since)
      .limit(1)
      .executeTakeFirst();
    return fallbackPending({
      variablesSavedSince: Boolean(later),
      builds,
      reloadable: application,
    });
  }

  let current: AppliedRecord;
  if (settings) {
    let files: Record<string, string> = {};
    if (settings.mounts.some((mount) => mount.type === "file")) {
      const sealed = await db
        .selectFrom("service")
        .select("secrets_sealed")
        .where("id", "=", row.id)
        .executeTakeFirst();
      if (sealed?.secrets_sealed) {
        const opened = services.secrets.open(sealed.secrets_sealed, secretsContext(row.id));
        if (!opened.ok) return null;
        files = (JSON.parse(opened.value) as AppSecrets).files ?? {};
      }
    }
    current = applicationApplied({ serviceId: row.id, settings, runtime, build, files });
  } else {
    current = databaseApplied({
      serviceId: row.id,
      settings: readDatabaseSettings(
        row.kind as Parameters<typeof readDatabaseSettings>[0],
        row.settings,
        row.app_name,
      ),
      publicPort: row.public_port,
      runtime,
    });
  }
  return comparePending(applied, current, { reloadable: application });
}

/**
 * How many applications and databases in an environment have a running (or stopped) version:
 * they get the environment's shared variables on their next deploy.
 */
export async function deployedServicesIn(db: Db, environmentId: string): Promise<number> {
  const row = await db
    .selectFrom("service as s")
    .select(sql<number>`count(*)::int`.as("count"))
    .where("s.preview_of", "is", null)
    .where("s.environment_id", "=", environmentId)
    .where("s.kind", "!=", "compose")
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("deployment as d")
          .select("d.id")
          .whereRef("d.service_id", "=", "s.id")
          .where("d.status", "in", ["active", "not_running"]),
      ),
    )
    .executeTakeFirst();
  return row?.count ?? 0;
}

/** Which of these services have had a deploy succeed, whatever became of that version. */
export async function deployedAmong(db: Db, serviceIds: readonly string[]): Promise<Set<string>> {
  if (serviceIds.length === 0) return new Set();
  const rows = await db
    .selectFrom("deployment")
    .select("service_id")
    .distinct()
    .where("service_id", "in", [...serviceIds])
    .where("status", "in", ["active", "not_running", "previous"])
    .execute();
  return new Set(rows.flatMap((row) => (row.service_id ? [row.service_id] : [])));
}

/** Whether a service has a running (or stopped) version. */
export async function hasDeployedVersion(db: Db, serviceId: string): Promise<boolean> {
  const row = await db
    .selectFrom("deployment")
    .select("id")
    .where("service_id", "=", serviceId)
    .where("status", "in", ["active", "not_running"])
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}
