import {
  AppError,
  alreadyTakenOverText,
  BACKUP_MESSAGES,
  BACKUP_RUN_LABELS,
  backupPrefix,
  type CreateScheduleRequest,
  describeSchedule,
  isDatabaseKind,
  keepWords,
  MYSQL_SYSTEM_DATABASES,
  nextRunAfter,
  parseCron,
  SCHEDULE_PRESETS,
  systemDatabaseMessage,
  timeZoneHint,
  type UpdateScheduleRequest,
  usableTimeZone,
} from "@nearzero/shared";
import { type Selectable, sql, type Updateable } from "kysely";
import type { WorkspaceAccess } from "../access/grants.ts";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { leftPeople, personFacts } from "../members/stopped.ts";
import { isOurId, serviceTarget } from "../projects/objects.ts";
import { readDatabaseSettings } from "../service-runtime/databases.ts";
import { loadService, type ServiceRow } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import {
  destinationChoices,
  destinationName,
  destinationRights,
  destinationTarget,
} from "./destinations.ts";
import { RunReaders } from "./readers.ts";
import {
  cancelWaitingRuns,
  latestRuns,
  type RequestedRun,
  type RunRow,
  type RunView,
  requestScheduleRun,
  runView,
} from "./runs.ts";
import { wakeScheduler } from "./scheduler-wake.ts";
import type { BackupScheduleKind, BackupScheduleTable } from "./tables.ts";
import {
  checkSharerRights,
  discoverVolumes,
  hiddenVolumes,
  type VolumeDiscovery,
  volumeSharers,
} from "./volumes.ts";

/**
 * Backup schedules of a service (spec 08 8.3 databases, 17.3 volumes) and the Backups panel's
 * state. A schedule names a destination of the same workspace (checked here and by the
 * database), a folder, a 5-field cron in the server's time zone, and how many files to keep.
 */

export type ScheduleRow = Selectable<BackupScheduleTable>;

/**
 * The database a database service dumps when its schedule names none: its own, with the type's
 * default filled in (null: libSQL, and MongoDB's every database).
 */
export function ownDatabase(
  row: Pick<ServiceRow, "kind" | "settings" | "app_name">,
): string | null {
  if (!isDatabaseKind(row.kind) || row.kind === "libsql" || row.kind === "redis") return null;
  return readDatabaseSettings(row.kind, row.settings, row.app_name).databaseName;
}

/** Backups of a database are dumps; Redis, apps and Compose back up volumes (spec 8.3, 17.3). */
export function backupKindOf(kind: ServiceRow["kind"]): BackupScheduleKind {
  return isDatabaseKind(kind) && kind !== "redis" ? "database" : "volume";
}

const SCHEDULE_NOT_FOUND =
  "This backup schedule doesn't exist in this workspace, or you don't have access to it.";

export interface ServiceContext {
  row: ServiceRow;
  projectName: string;
  environmentName: string;
}

/** The service, after checking the person may act on its backups (or restores). */
export async function serviceFor(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
  action: "service.backups" | "service.restore" = "service.backups",
): Promise<ServiceContext> {
  await actor.access.require(action, { kind: "service", id: serviceId });
  const row = await loadService(services.db, actor.workspace.id, serviceId);
  if (!row)
    throw new AppError("not_found", "This service doesn't exist in this workspace any more.");
  const names = await services.db
    .selectFrom("project as p")
    .innerJoin("environment as e", "e.project_id", "p.id")
    .select(["p.name as project", "e.name as environment"])
    .where("e.id", "=", row.environment_id)
    .executeTakeFirstOrThrow();
  return { row, projectName: names.project, environmentName: names.environment };
}

/** The server's time zone as its runner reported it (spec 08 8.3), or UTC. */
export async function serverTimeZone(db: Db, serverId: string | null): Promise<string> {
  return usableTimeZone(await reportedTimeZone(db, serverId));
}

/** The time zone the server's runner reported, or null before it has (or when it's unusable). */
export async function reportedTimeZone(db: Db, serverId: string | null): Promise<string | null> {
  let query = db.selectFrom("runner").select("system").orderBy("updated_at", "desc").limit(1);
  query =
    serverId === null
      ? query.where("server_id", "is", null)
      : query.where("server_id", "=", serverId);
  const row = await query.executeTakeFirst();
  const system = row?.system as { timeZone?: unknown } | null | undefined;
  const zone = typeof system?.timeZone === "string" ? system.timeZone : null;
  return zone && usableTimeZone(zone) === zone ? zone : null;
}

export function nextRunFor(cron: string, zone: string, after = Date.now()): Date | null {
  const parsed = parseCron(cron);
  if (!parsed.ok) return null;
  const next = nextRunAfter(parsed.cron, after, zone);
  return next === null ? null : new Date(next);
}

export interface ScheduleView {
  id: string;
  kind: BackupScheduleKind;
  enabled: boolean;
  stateLabel: "On" | "Paused";
  cron: string;
  scheduleText: string;
  preset: string | null;
  destination: { id: string; name: string } | null;
  folder: string;
  /** `<app name>[_<inner service>]/<folder>/`, where its files go. */
  prefix: string;
  keep: number | null;
  keepText: string;
  database: string | null;
  volume: string | null;
  innerService: string | null;
  stopService: boolean;
  nextRunAt: string | null;
  lastRun: RunView | null;
  /** A queued or running run, shown on the row until it ends. */
  openRun: RunView | null;
  lastRunText: string;
  /**
   * A shared volume's schedule whose person left the workspace (spec 32.28f): it fails until
   * someone takes it over. `name` is that person's.
   */
  stopped: { name: string } | null;
  /** Whether this person may take it over: it stopped and they may manage it. */
  canTakeOver: boolean;
}

export function scheduleView(
  row: ScheduleRow,
  appName: string,
  destinationName: string | null,
  runs: { last: RunView | null; open: RunView | null },
  viewer?: WorkspaceAccess,
  person: { stopped: { name: string } | null; canTakeOver: boolean } = {
    stopped: null,
    canTakeOver: false,
  },
): ScheduleView {
  const { last, open } = runs;
  const preset = SCHEDULE_PRESETS.find((item) => item.cron === row.cron)?.key ?? null;
  return {
    id: row.id,
    kind: row.kind,
    enabled: row.enabled,
    stateLabel: row.enabled ? "On" : "Paused",
    cron: row.cron,
    scheduleText: describeSchedule(row.cron),
    preset,
    destination: destinationName
      ? { id: row.destination_id, name: nameOf(viewer, row.destination_id, destinationName) }
      : null,
    folder: row.folder,
    prefix: backupPrefix(appName, row.folder, row.inner_service),
    keep: row.keep,
    keepText: keepWords(row.keep),
    database: row.database_name,
    volume: row.volume_name,
    innerService: row.inner_service,
    stopService: row.stop_service,
    nextRunAt: row.next_run_at ? new Date(row.next_run_at).toISOString() : null,
    lastRun: last,
    openRun: open,
    lastRunText: open
      ? BACKUP_RUN_LABELS[open.status]
      : last
        ? BACKUP_RUN_LABELS[last.status]
        : BACKUP_MESSAGES.notRunYet,
    stopped: person.stopped,
    canTakeOver: person.canTakeOver,
  };
}

/**
 * Whether a schedule stopped because its person left (spec 32.23a, 32.28f): a schedule of a
 * volume other apps share runs with its person's rights, so it fails while they're gone. Null
 * when it doesn't depend on anyone, or its person is still here.
 */
async function stoppedSchedules(
  db: Db,
  row: ServiceRow,
  schedules: readonly ScheduleRow[],
  viewer?: WorkspaceAccess,
): Promise<Map<string, { stopped: { name: string }; canTakeOver: boolean }>> {
  const out = new Map<string, { stopped: { name: string }; canTakeOver: boolean }>();
  // Said only to people who may manage the schedules (spec 32.28f), as Run now and Edit are.
  if (viewer && !viewer.can("destinations.use")) return out;
  const left = await leftPeople(
    db,
    row.workspace_id,
    schedules.map((schedule) => (schedule.kind === "volume" ? schedule.runs_for : null)),
  );
  for (const schedule of schedules) {
    const name = schedule.runs_for ? left.get(schedule.runs_for) : undefined;
    if (name === undefined || !schedule.volume_name) continue;
    const sharers = await volumeSharers(db, row, schedule.volume_name);
    if (sharers.length === 0) continue;
    // Taking it over makes it run with the person's own rights, so it needs what editing needs.
    const canTakeOver =
      viewer?.can("service.backups", serviceTarget(row)) === true &&
      sharers.every((sharer) => viewer.can("service.backups", serviceTarget(sharer)));
    out.set(schedule.id, { stopped: { name }, canTakeOver });
  }
  return out;
}

/** A destination's name as `viewer` may read it (32.13). */
const nameOf = destinationName;

export async function scheduleViews(
  db: Db,
  row: ServiceRow,
  viewer?: WorkspaceAccess,
): Promise<ScheduleView[]> {
  const schedules = await db
    .selectFrom("backup_schedule as s")
    .innerJoin("backup_destination as d", "d.id", "s.destination_id")
    .selectAll("s")
    .select("d.name as destination_name")
    .where("s.service_id", "=", row.id)
    .where("s.workspace_id", "=", row.workspace_id)
    .orderBy("s.created_at")
    .execute();
  const runs = await latestRuns(
    db,
    schedules.map((schedule) => schedule.id),
  );
  const stopped = await stoppedSchedules(db, row, schedules, viewer);
  // Each run's error as this person may read it (32.13, 32.23a); as stored without one.
  const readers = viewer ? new RunReaders(db, viewer) : null;
  const read = async (run: RunRow | null | undefined) =>
    !run ? null : readers ? readers.view(run) : runView(run);
  return Promise.all(
    schedules.map(async (schedule) => {
      const found = runs.get(schedule.id);
      return scheduleView(
        schedule,
        row.app_name,
        schedule.destination_name,
        {
          last: await read(found?.last),
          open: await read(found?.open),
        },
        viewer,
        stopped.get(schedule.id),
      );
    }),
  );
}

export interface BackupsPanel {
  kind: BackupScheduleKind;
  service: { id: string; name: string; appName: string; kind: ServiceRow["kind"] };
  schedules: ScheduleView[];
  /** Destinations this person may choose (empty without "Back up to …"). */
  destinations: { id: string; name: string; bucket: string; providerLabel: string }[];
  /** Whether the workspace has any destination at all. */
  hasDestinations: boolean;
  /** "Add a destination first" and what to do about it, or null. */
  notice: { text: string; action: "add-destination" | "ask-admin" | "ask-permission" } | null;
  timeZone: string;
  timeZoneHint: string;
  /** The database dumped by default (databases). */
  defaultDatabase: string | null;
  volumes: VolumeDiscovery | null;
  recentRestores: RunView[];
  can: {
    manage: boolean;
    restore: boolean;
    addDestination: boolean;
  };
}

export async function backupsPanel(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
): Promise<BackupsPanel> {
  const { row } = await serviceFor(services, actor, serviceId);
  const kind = backupKindOf(row.kind);
  const rights = destinationRights(actor);
  const [schedules, all, timeZone, discovered, restores, hidden] = await Promise.all([
    scheduleViews(services.db, row, actor.access),
    destinationChoices(services, actor),
    serverTimeZone(services.db, row.server_id),
    kind === "volume" ? discoverVolumes(services, row) : Promise.resolve(null),
    services.db
      .selectFrom("backup_run")
      .selectAll()
      .where("service_id", "=", row.id)
      .where("operation", "=", "restore")
      .orderBy("created_at", "desc")
      .limit(5)
      .execute(),
    hiddenVolumes(services.db, row, actor.access),
  ]);
  // A volume shared with an app this person wasn't given isn't theirs to see (32.23a).
  const volumes = discovered && hideVolumes(discovered, hidden);
  // "All" is only what this person was given (32.13): without the right to back up, that is
  // what they're told, since whether the workspace has destinations isn't theirs to know.
  let notice: BackupsPanel["notice"] = null;
  if (all.length === 0 && rights.manage) {
    notice = { text: BACKUP_MESSAGES.noDestination, action: "add-destination" };
  } else if (!rights.use) {
    notice = { text: BACKUP_MESSAGES.cantUseDestinations, action: "ask-permission" };
  } else if (all.length === 0) {
    notice = { text: BACKUP_MESSAGES.noDestination, action: "ask-admin" };
  }
  return {
    kind,
    service: { id: row.id, name: row.name, appName: row.app_name, kind: row.kind },
    schedules: schedules.filter((item) => !item.volume || !hidden.has(item.volume)),
    destinations: rights.use ? all : [],
    hasDestinations: all.length > 0,
    notice,
    timeZone,
    timeZoneHint: timeZoneHint(timeZone),
    defaultDatabase: kind === "database" ? ownDatabase(row) : null,
    volumes,
    recentRestores: await new RunReaders(services.db, actor.access).views(
      restores.filter((run) => !run.volume_name || !hidden.has(run.volume_name)),
    ),
    can: {
      manage: rights.use,
      restore: actor.access.can("service.restore", serviceTarget(row)),
      addDestination: rights.manage,
    },
  };
}

/** The discovery without the volumes the person may not see (32.23a). */
function hideVolumes(discovery: VolumeDiscovery, hidden: ReadonlySet<string>): VolumeDiscovery {
  if (hidden.size === 0) return discovery;
  const volumes = discovery.volumes.filter((item) => !hidden.has(item.name));
  return {
    ...discovery,
    volumes,
    excluded: discovery.excluded.filter((item) => !hidden.has(item.name)),
    note:
      discovery.note ??
      (volumes.length === 0 && discovery.volumes.length > 0 ? BACKUP_MESSAGES.noVolumes : null),
  };
}

/**
 * A destination the person may back up to: one they were given (32.13), or `kept`, the one the
 * schedule already uses, which keeps working when they weren't given it.
 */
async function requireDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  destinationId: string,
  kept: string | null = null,
): Promise<{ id: string; name: string }> {
  await actor.access.require("destinations.use");
  const row = isOurId(destinationId)
    ? await services.db
        .selectFrom("backup_destination")
        .select(["id", "name"])
        .where("id", "=", destinationId)
        .where("workspace_id", "=", actor.workspace.id)
        .executeTakeFirst()
    : undefined;
  // Another workspace's destination is simply not there (spec 17.3, 22.4 rule 1), and neither
  // is one the person wasn't given (32.13).
  if (!row || (row.id !== kept && !actor.access.sees(destinationTarget(row.id)))) {
    throw new AppError("invalid_request", "Pick a destination from the list.", {
      fields: { destinationId: "Pick a destination from the list." },
    });
  }
  return row;
}

interface VolumeChoice {
  volume: string;
  innerService: string | null;
  stopService: boolean;
}

async function checkVolumeChoice(
  services: ControlServices,
  actor: WorkspaceActor,
  row: ServiceRow,
  volume: string | undefined,
  stopService: boolean,
): Promise<VolumeChoice> {
  if (!volume) {
    throw new AppError("invalid_request", "Pick a volume.", {
      fields: { volume: "Pick a volume." },
    });
  }
  // One shared with an app the person wasn't given is answered as one it doesn't mount (32.23a).
  if ((await hiddenVolumes(services.db, row, actor.access)).has(volume)) {
    throw new AppError("forbidden", BACKUP_MESSAGES.notMounted, {
      fields: { volume: BACKUP_MESSAGES.notMounted },
    });
  }
  const discovery = await discoverVolumes(services, row);
  const refused = discovery.excluded.find((item) => item.name === volume);
  if (refused) {
    throw new AppError("forbidden", refused.reason, { fields: { volume: refused.reason } });
  }
  const found = discovery.volumes.find((item) => item.name === volume);
  if (!found) {
    throw new AppError("forbidden", BACKUP_MESSAGES.notMounted, {
      fields: { volume: BACKUP_MESSAGES.notMounted },
    });
  }
  // A volume other apps share: the person must be able to back up every one of them (32.15).
  if (found.shared) {
    checkSharerRights(
      actor.access,
      await volumeSharers(services.db, row, volume),
      "service.backups",
    );
  }
  const inner =
    row.kind === "compose" && found.innerServices.length === 1 ? found.innerServices[0] : null;
  if (stopService && row.kind === "compose" && found.innerServices.length === 0) {
    throw new AppError("invalid_request", BACKUP_MESSAGES.composeCantStop, {
      fields: { stopService: BACKUP_MESSAGES.composeCantStop },
    });
  }
  return { volume, innerService: inner ?? null, stopService };
}

/**
 * MySQL and MariaDB never back up their own system database, or restore into it (it can't be
 * restored safely).
 */
export function checkDatabaseChoice(row: ServiceRow, database: string | null): void {
  if (row.kind !== "mysql" && row.kind !== "mariadb") return;
  const settings = row.settings ?? {};
  const effective =
    database ?? (typeof settings.databaseName === "string" ? settings.databaseName : row.kind);
  if (MYSQL_SYSTEM_DATABASES.includes(effective.toLowerCase())) {
    const message = systemDatabaseMessage(effective);
    throw new AppError("invalid_request", message, { fields: { database: message } });
  }
}

function folderTaken(error: unknown): boolean {
  return (
    (error as { code?: string }).code === "23505" &&
    String((error as { constraint?: string }).constraint ?? "").includes("prefix")
  );
}

/** Volumes may share a folder, one schedule per volume; databases have one per folder (G3-20). */
const FOLDER_TAKEN = (kind: "database" | "volume") => {
  const message =
    kind === "volume" ? BACKUP_MESSAGES.volumeFolderTaken : BACKUP_MESSAGES.folderTaken;
  return new AppError("conflict", message, { fields: { folder: message } });
};

export async function createSchedule(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
  input: CreateScheduleRequest,
): Promise<ScheduleView> {
  const { row } = await serviceFor(services, actor, serviceId);
  const destination = await requireDestination(services, actor, input.destinationId);
  const kind = backupKindOf(row.kind);
  const volume =
    kind === "volume"
      ? await checkVolumeChoice(services, actor, row, input.volume, input.stopService)
      : null;
  const zone = await serverTimeZone(services.db, row.server_id);
  const next = input.enabled ? nextRunFor(input.cron, zone) : null;
  const database =
    kind === "database" && row.kind !== "libsql" && input.database ? input.database : null;
  if (kind === "database") checkDatabaseChoice(row, database);
  let id: string;
  try {
    id = await services.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto("backup_schedule")
        .values({
          workspace_id: actor.workspace.id,
          service_id: row.id,
          destination_id: destination.id,
          kind,
          database_name: database,
          volume_name: volume?.volume ?? null,
          inner_service: volume?.innerService ?? null,
          stop_service: volume?.stopService ?? false,
          folder: input.folder,
          cron: input.cron,
          keep: input.keep,
          enabled: input.enabled,
          next_run_at: next,
          created_by: actor.personId,
          // It runs for whoever added it, until someone edits it (spec 32.23a).
          runs_for: actor.personId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await recordAudit(trx, services.log, auditActor(actor), {
        action: "backup-schedule.added",
        workspaceId: actor.workspace.id,
        target: { kind: "backup_schedule", id: inserted.id },
        details: {
          serviceId: row.id,
          destination: destination.name,
          folder: input.folder,
          cron: input.cron,
          keep: input.keep,
          volume: volume?.volume ?? null,
        },
      });
      return inserted.id;
    });
  } catch (error) {
    if (folderTaken(error)) throw FOLDER_TAKEN(kind);
    throw error;
  }
  if (next) await wakeScheduler(services.db, next);
  return oneSchedule(services.db, row, id, actor.access);
}

async function oneSchedule(
  db: Db,
  row: ServiceRow,
  id: string,
  viewer?: WorkspaceAccess,
): Promise<ScheduleView> {
  const view = (await scheduleViews(db, row, viewer)).find((item) => item.id === id);
  if (!view) throw new AppError("not_found", SCHEDULE_NOT_FOUND);
  return view;
}

/** A schedule and its service, after checking backup rights on that service. */
async function scheduleFor(
  services: ControlServices,
  actor: WorkspaceActor,
  scheduleId: string,
): Promise<{ schedule: ScheduleRow; service: ServiceContext }> {
  if (!isOurId(scheduleId)) throw new AppError("not_found", SCHEDULE_NOT_FOUND);
  const schedule = await services.db
    .selectFrom("backup_schedule")
    .selectAll()
    .where("id", "=", scheduleId)
    .where("workspace_id", "=", actor.workspace.id)
    .executeTakeFirst();
  if (!schedule) throw new AppError("not_found", SCHEDULE_NOT_FOUND);
  let service: ServiceContext;
  try {
    service = await serviceFor(services, actor, schedule.service_id);
  } catch (error) {
    if (error instanceof AppError && error.code === "not_found") {
      throw new AppError("not_found", SCHEDULE_NOT_FOUND);
    }
    throw error;
  }
  // A schedule of a volume shared with an app the person wasn't given doesn't exist to them.
  if (
    schedule.volume_name &&
    (await hiddenVolumes(services.db, service.row, actor.access)).has(schedule.volume_name)
  ) {
    throw new AppError("not_found", SCHEDULE_NOT_FOUND);
  }
  return { schedule, service };
}

export async function updateSchedule(
  services: ControlServices,
  actor: WorkspaceActor,
  scheduleId: string,
  input: UpdateScheduleRequest,
): Promise<ScheduleView> {
  const { schedule, service } = await scheduleFor(services, actor, scheduleId);
  const { row } = service;
  // Changing anything about a schedule needs a destination the person can use (spec 17.5).
  const destination = await requireDestination(
    services,
    actor,
    input.destinationId ?? schedule.destination_id,
    schedule.destination_id,
  );
  const changes: Updateable<BackupScheduleTable> = {};
  if (destination.id !== schedule.destination_id) changes.destination_id = destination.id;
  if (input.folder !== undefined && input.folder !== schedule.folder) changes.folder = input.folder;
  if (input.cron !== undefined && input.cron !== schedule.cron) changes.cron = input.cron;
  if (input.keep !== undefined && input.keep !== schedule.keep) changes.keep = input.keep;
  if (input.enabled !== undefined && input.enabled !== schedule.enabled)
    changes.enabled = input.enabled;
  if (schedule.kind === "database" && input.database !== undefined && row.kind !== "libsql") {
    const database = input.database === "" ? null : input.database;
    if (database !== schedule.database_name) {
      checkDatabaseChoice(row, database);
      changes.database_name = database;
    }
  }
  if (
    schedule.kind === "volume" &&
    (input.volume !== undefined || input.stopService !== undefined)
  ) {
    const choice = await checkVolumeChoice(
      services,
      actor,
      row,
      input.volume ?? schedule.volume_name ?? undefined,
      input.stopService ?? schedule.stop_service,
    );
    if (choice.volume !== schedule.volume_name) changes.volume_name = choice.volume;
    if (choice.innerService !== schedule.inner_service) changes.inner_service = choice.innerService;
    if (choice.stopService !== schedule.stop_service) changes.stop_service = choice.stopService;
  } else if (schedule.kind === "volume" && schedule.volume_name && !pausesOnly(input)) {
    // Changing a shared volume's schedule needs the rights its choice needed; pausing doesn't.
    // Saving it unchanged takes it over (below), so that needs them too.
    await requireSharerRights(services, actor, row, schedule.volume_name);
  }
  // Editing a schedule makes the editor the person it runs for (spec 32.23a).
  if (schedule.runs_for !== actor.personId) changes.runs_for = actor.personId;
  const enabled = (changes.enabled as boolean | undefined) ?? schedule.enabled;
  const cron = (changes.cron as string | undefined) ?? schedule.cron;
  let next: Date | null = null;
  if (enabled) {
    next =
      changes.cron !== undefined || changes.enabled !== undefined || !schedule.next_run_at
        ? nextRunFor(cron, await serverTimeZone(services.db, row.server_id))
        : new Date(schedule.next_run_at);
  }
  if (Object.keys(changes).length > 0) {
    try {
      await services.db
        .updateTable("backup_schedule")
        .set({ ...changes, next_run_at: next, updated_at: sql<Date>`now()` })
        .where("id", "=", schedule.id)
        .where("workspace_id", "=", actor.workspace.id)
        .execute();
    } catch (error) {
      if (folderTaken(error))
        throw FOLDER_TAKEN(schedule.kind === "volume" ? "volume" : "database");
      throw error;
    }
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "backup-schedule.updated",
      workspaceId: actor.workspace.id,
      target: { kind: "backup_schedule", id: schedule.id },
      details: { serviceId: row.id, ...changes },
    });
    if (next) await wakeScheduler(services.db, next);
  }
  return oneSchedule(services.db, row, schedule.id, actor.access);
}

/** An update that only pauses the schedule. */
function pausesOnly(input: UpdateScheduleRequest): boolean {
  return (
    input.enabled === false &&
    Object.entries(input).every(([key, value]) => value === undefined || key === "enabled")
  );
}

/** The rights check of spec 32.15 for a volume this service may share with other apps. */
async function requireSharerRights(
  services: ControlServices,
  actor: WorkspaceActor,
  row: ServiceRow,
  volume: string,
): Promise<void> {
  checkSharerRights(actor.access, await volumeSharers(services.db, row, volume), "service.backups");
}

/**
 * Take over (spec 32.28f): makes the person who confirms it the schedule's person, without
 * changing anything else. Only for a shared volume's schedule whose person left the workspace,
 * by someone who may edit it: it then runs with their rights, so they need those an edit needs.
 * When someone else took it over between the read and the write (two managers clicking at once),
 * nothing changes, nothing is recorded, and the answer is 409 "<name> already took this over."
 * with whoever has it now (spec 32.29c): a member of this workspace, whose name the schedule's
 * view shows anyone who may manage it.
 */
export async function takeOverSchedule(
  services: ControlServices,
  actor: WorkspaceActor,
  scheduleId: string,
): Promise<ScheduleView> {
  const { schedule, service } = await scheduleFor(services, actor, scheduleId);
  const { row } = service;
  await requireDestination(services, actor, schedule.destination_id, schedule.destination_id);
  const left =
    schedule.kind === "volume" && schedule.volume_name && schedule.runs_for
      ? (await leftPeople(services.db, row.workspace_id, [schedule.runs_for])).get(
          schedule.runs_for,
        )
      : undefined;
  if (
    left === undefined ||
    !schedule.volume_name ||
    (await volumeSharers(services.db, row, schedule.volume_name)).length === 0
  ) {
    throw new AppError("conflict", BACKUP_MESSAGES.schedulePersonStillHere);
  }
  await requireSharerRights(services, actor, row, schedule.volume_name);
  const taken = await services.db
    .updateTable("backup_schedule")
    .set({ runs_for: actor.personId, updated_at: sql<Date>`now()` })
    .where("id", "=", schedule.id)
    .where("workspace_id", "=", actor.workspace.id)
    .where("runs_for", "=", schedule.runs_for as string)
    .executeTakeFirst();
  if (Number(taken.numUpdatedRows) === 0) {
    const now = (await scheduleFor(services, actor, scheduleId)).schedule.runs_for;
    // Their own second click, sent at once with the first: it's theirs, as asked.
    if (now === actor.personId) return oneSchedule(services.db, row, schedule.id, actor.access);
    const name = now
      ? (await personFacts(services.db, row.workspace_id, [now])).get(now)?.name
      : undefined;
    throw new AppError("conflict", alreadyTakenOverText(name ?? "Someone else"));
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "backup-schedule.taken-over",
    workspaceId: actor.workspace.id,
    target: { kind: "backup_schedule", id: schedule.id },
    details: { serviceId: row.id, volume: schedule.volume_name, from: left },
  });
  return oneSchedule(services.db, row, schedule.id, actor.access);
}

export async function deleteSchedule(
  services: ControlServices,
  actor: WorkspaceActor,
  scheduleId: string,
): Promise<{ deleted: true; message: string }> {
  const { schedule, service } = await scheduleFor(services, actor, scheduleId);
  await services.db.transaction().execute(async (trx) => {
    await cancelWaitingRuns(trx, schedule.id);
    await trx
      .deleteFrom("backup_schedule")
      .where("id", "=", schedule.id)
      .where("workspace_id", "=", actor.workspace.id)
      .execute();
    await recordAudit(trx, services.log, auditActor(actor), {
      action: "backup-schedule.deleted",
      workspaceId: actor.workspace.id,
      target: { kind: "backup_schedule", id: schedule.id },
      details: { serviceId: service.row.id, folder: schedule.folder },
    });
  });
  return { deleted: true, message: BACKUP_MESSAGES.scheduleDeleted };
}

/** The run fields a schedule's runs carry. */
export async function scheduleRunInput(
  db: Db,
  schedule: ScheduleRow,
  service: ServiceContext,
  trigger: "schedule" | "manual",
  requestedBy: string | null,
) {
  const destination = await db
    .selectFrom("backup_destination")
    .select("name")
    .where("id", "=", schedule.destination_id)
    .executeTakeFirstOrThrow();
  return {
    workspaceId: schedule.workspace_id,
    scheduleId: schedule.id,
    serviceId: service.row.id,
    operation: "backup" as const,
    kind: schedule.kind,
    serviceKind: service.row.kind,
    serviceName: service.row.name,
    appName: service.row.app_name,
    projectName: service.projectName,
    environmentName: service.environmentName,
    serverId: service.row.server_id,
    destinationId: schedule.destination_id,
    destinationName: destination.name,
    databaseName:
      schedule.kind === "database" ? (schedule.database_name ?? ownDatabase(service.row)) : null,
    volumeName: schedule.volume_name,
    fileKey: null,
    trigger,
    dueAt: null,
    requestedBy,
    // A copy with the service stopped never overlaps another one, or a restore (R3-48).
    exclusive: schedule.kind === "volume" && schedule.stop_service,
  };
}

/** Run now (spec 08 8.3): starts in the background and answers at once. */
export async function runScheduleNow(
  services: ControlServices,
  actor: WorkspaceActor,
  scheduleId: string,
  requestKey: string | null = null,
): Promise<{ run: RunView; message: string; replaced: boolean; waiting: boolean }> {
  const { schedule, service } = await scheduleFor(services, actor, scheduleId);
  await requireDestination(services, actor, schedule.destination_id, schedule.destination_id);
  if (schedule.kind === "volume" && schedule.volume_name) {
    await requireSharerRights(services, actor, service.row, schedule.volume_name);
  }
  // A retried request (a proxy or a client after a timeout) gets the run it already started.
  const repeated = async () => {
    if (!requestKey) return null;
    const row = await services.db
      .selectFrom("backup_run")
      .selectAll()
      .where("schedule_id", "=", schedule.id)
      .where("request_key", "=", requestKey)
      .executeTakeFirst();
    return row
      ? {
          run: await new RunReaders(services.db, actor.access).view(row),
          message: BACKUP_MESSAGES.runStarted,
          replaced: false,
          waiting: false,
        }
      : null;
  };
  const earlier = await repeated();
  if (earlier) return earlier;
  const input = {
    ...(await scheduleRunInput(services.db, schedule, service, "manual", actor.personId)),
    requestKey,
  };
  let requested: RequestedRun;
  try {
    requested = await services.db.transaction().execute((trx) => requestScheduleRun(trx, input));
  } catch (error) {
    const again = (error as { code?: string }).code === "23505" ? await repeated() : null;
    if (again) return again;
    throw error;
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "backup.run-requested",
    workspaceId: actor.workspace.id,
    target: { kind: "backup_run", id: requested.run.id },
    details: { scheduleId: schedule.id, serviceId: service.row.id },
  });
  return {
    run: await new RunReaders(services.db, actor.access).view(requested.run),
    message: requested.waiting
      ? BACKUP_MESSAGES.runQueued
      : requested.replaced
        ? BACKUP_MESSAGES.runReplaced
        : BACKUP_MESSAGES.runStarted,
    replaced: requested.replaced,
    waiting: requested.waiting,
  };
}

/** For the job: the schedule and service of a run, without a person (the scheduler's own). */
export async function loadScheduleContext(
  db: Db,
  scheduleId: string,
): Promise<{ schedule: ScheduleRow; service: ServiceContext } | null> {
  const schedule = await db
    .selectFrom("backup_schedule")
    .selectAll()
    .where("id", "=", scheduleId)
    .executeTakeFirst();
  if (!schedule) return null;
  const row = await loadService(db, schedule.workspace_id, schedule.service_id);
  if (!row) return null;
  const names = await db
    .selectFrom("project as p")
    .innerJoin("environment as e", "e.project_id", "p.id")
    .select(["p.name as project", "e.name as environment"])
    .where("e.id", "=", row.environment_id)
    .executeTakeFirstOrThrow();
  return {
    schedule,
    service: { row, projectName: names.project, environmentName: names.environment },
  };
}
