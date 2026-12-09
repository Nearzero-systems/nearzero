import { type StoppedThing, volumeScheduleName } from "@nearzero/shared";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import type { WorkspaceAccess } from "../access/grants.ts";
import { hiddenVolumes, volumeSharers } from "../backups/volumes.ts";
import type { Db } from "../db/database.ts";
import { displayName } from "../identity/names.ts";
import { serviceTarget } from "../projects/objects.ts";
import { loadService, type ServiceRow } from "../services/records.ts";

/**
 * What runs for one person and stops when they leave the workspace (spec 32.23a, 32.28f): the
 * notification channels they set where to send (`sends_for`), and the backup schedules of a
 * volume other apps share that run with their rights (`runs_for`). Other schedules don't depend
 * on anyone's rights, so they keep running. Such a channel or schedule stops until someone takes
 * it over: it never goes on with somebody else's rights by itself.
 */

export interface PersonThing extends StoppedThing {
  personId: string;
  /** The person's name, or their email. */
  personName: string;
  /** A schedule's service's project and environment, for a link to it; null for a channel. */
  place: { projectId: string; environmentId: string } | null;
}

type Whose = { personIds: readonly string[] } | "left";

/** The people `ids` names, by name, and whether each is still a member of the workspace. */
export async function personFacts(
  db: Db,
  workspaceId: string,
  ids: readonly string[],
): Promise<Map<string, { name: string; member: boolean }>> {
  const out = new Map<string, { name: string; member: boolean }>();
  if (ids.length === 0) return out;
  const rows = await db
    .selectFrom("person as p")
    .leftJoin("membership as m", (join) =>
      join.onRef("m.person_id", "=", "p.id").on("m.workspace_id", "=", workspaceId),
    )
    .select(["p.id", "p.first_name", "p.last_name", "p.email", "m.person_id as member"])
    .where("p.id", "in", [...new Set(ids)])
    .execute();
  for (const row of rows) out.set(row.id, { name: displayName(row), member: row.member !== null });
  return out;
}

/** Whether a shared-volume schedule's volume is still shared with other apps. */
async function isShared(db: Db, service: ServiceRow, volume: string): Promise<boolean> {
  return (await volumeSharers(db, service, volume)).length > 0;
}

/**
 * The channels and shared-volume schedules that run for `whose`: the given people, or anyone who
 * left the workspace. With `viewer`, only what that person may see (32.13): owners and admins see
 * all of it; anyone else sees a channel they were given, and a schedule of a service they were
 * given whose volume they see every user of.
 */
export async function thingsRunningFor(
  db: Db,
  workspaceId: string,
  whose: Whose,
  viewer?: WorkspaceAccess,
): Promise<PersonThing[]> {
  if (whose !== "left" && whose.personIds.length === 0) return [];
  let channelQuery = db
    .selectFrom("notification_channel")
    .select(["id", "name", "sends_for"])
    .where("workspace_id", "=", workspaceId)
    .where("sends_for", "is not", null);
  let scheduleQuery = db
    .selectFrom("backup_schedule")
    .select(["id", "service_id", "volume_name", "runs_for"])
    .where("workspace_id", "=", workspaceId)
    .where("kind", "=", "volume")
    .where("volume_name", "is not", null)
    .where("runs_for", "is not", null);
  if (whose === "left") {
    channelQuery = channelQuery.where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("membership as m")
            .select("m.person_id")
            .whereRef("m.person_id", "=", "notification_channel.sends_for")
            .where("m.workspace_id", "=", workspaceId),
        ),
      ),
    );
    scheduleQuery = scheduleQuery.where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("membership as m")
            .select("m.person_id")
            .whereRef("m.person_id", "=", "backup_schedule.runs_for")
            .where("m.workspace_id", "=", workspaceId),
        ),
      ),
    );
  } else {
    channelQuery = channelQuery.where("sends_for", "in", [...whose.personIds]);
    scheduleQuery = scheduleQuery.where("runs_for", "in", [...whose.personIds]);
  }
  const [channels, schedules] = await Promise.all([
    channelQuery.orderBy("name").execute(),
    scheduleQuery.orderBy("created_at").execute(),
  ]);
  const named = await personFacts(db, workspaceId, [
    ...channels.map((row) => row.sends_for as string),
    ...schedules.map((row) => row.runs_for as string),
  ]);
  const admin = !viewer || isWorkspaceAdmin(viewer.role);
  const out: PersonThing[] = [];
  for (const row of channels) {
    if (!admin && !viewer?.can("channel.see", { kind: "notification_channel", id: row.id })) {
      continue;
    }
    const personId = row.sends_for as string;
    out.push({
      kind: "channel",
      id: row.id,
      name: row.name,
      serviceId: null,
      personId,
      personName: named.get(personId)?.name ?? "Someone",
      place: null,
    });
  }
  const services = new Map<string, Promise<ServiceRow | undefined>>();
  const hidden = new Map<string, Promise<Set<string>>>();
  for (const row of schedules) {
    let found = services.get(row.service_id);
    if (!found) {
      found = loadService(db, workspaceId, row.service_id);
      services.set(row.service_id, found);
    }
    const service = await found;
    const volume = row.volume_name as string;
    if (!service || !(await isShared(db, service, volume))) continue;
    if (!admin && viewer) {
      if (!viewer.sees(serviceTarget(service))) continue;
      let invisible = hidden.get(service.id);
      if (!invisible) {
        invisible = hiddenVolumes(db, service, viewer);
        hidden.set(service.id, invisible);
      }
      if ((await invisible).has(volume)) continue;
    }
    const personId = row.runs_for as string;
    out.push({
      kind: "schedule",
      id: row.id,
      name: volumeScheduleName(volume, service.name),
      serviceId: service.id,
      personId,
      personName: named.get(personId)?.name ?? "Someone",
      place: { projectId: service.project_id, environmentId: service.environment_id },
    });
  }
  return out;
}

/** The people `ids` names who are no longer members, by name (for "Stopped: <name> left …"). */
export async function leftPeople(
  db: Db,
  workspaceId: string,
  ids: readonly (string | null)[],
): Promise<Map<string, string>> {
  const wanted = ids.filter((id): id is string => id !== null);
  const found = await personFacts(db, workspaceId, wanted);
  const out = new Map<string, string>();
  for (const id of wanted) {
    const person = found.get(id);
    if (!person?.member) out.set(id, person?.name ?? "Someone");
  }
  return out;
}

/** A thing as the bell lists it: what it is, its name, where it shows and whose it was. */
export function stoppedView(
  thing: PersonThing,
): StoppedThing & { personName: string; place: PersonThing["place"] } {
  return {
    kind: thing.kind,
    id: thing.id,
    name: thing.name,
    serviceId: thing.serviceId,
    personName: thing.personName,
    place: thing.place,
  };
}
