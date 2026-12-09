import { UNINSTALL_APP_NAME } from "@nearzero/shared";
import type { Db } from "../db/database.ts";

/** At most this many names go with `server.uninstall` (its payload's limit). */
const MAX_APPS = 2_000;

/**
 * The apps Nearzero ran on a server, as the control plane knows them: the app names of its
 * services, of the deployments made there and of the services deleted from it (spec 32.28f).
 * `server.uninstall` takes them, so a pack cache named like Nearzero's goes only for one of these
 * (or for an app whose folder the runner has). Names that aren't an app name as Nearzero gives
 * them are left out, so the command's payload always parses.
 */
export async function knownAppNames(db: Db, serverId: string): Promise<string[]> {
  const [services, deployments, deleted] = await Promise.all([
    db.selectFrom("service").select("app_name").where("server_id", "=", serverId).execute(),
    db
      .selectFrom("deployment")
      .select("app_name")
      .distinct()
      .where("server_id", "=", serverId)
      .execute(),
    db
      .selectFrom("delete_run_item")
      .select("app_name")
      .distinct()
      .where("server_id", "=", serverId)
      .execute(),
  ]);
  const names = new Set<string>();
  for (const row of [...services, ...deployments, ...deleted]) {
    if (UNINSTALL_APP_NAME.test(row.app_name)) names.add(row.app_name);
  }
  return [...names].sort().slice(0, MAX_APPS);
}
