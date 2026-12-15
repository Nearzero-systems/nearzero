import {
  AppError,
  BACKUP_HELPER_LABEL,
  BACKUP_MESSAGES,
  type BackupVolumesAnswer,
  backupFileVolume,
  isReservedVolume,
  NEARZERO_LABELS,
  type VolumeUserContainer,
} from "@nearzero/shared";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import { loadGrants, WorkspaceAccess } from "../access/grants.ts";
import { declaredVolumes } from "../compose-runtime/volumes.ts";
import type { Db } from "../db/database.ts";
import { serviceTarget } from "../projects/objects.ts";
import { targetOf } from "../runners/hub.ts";
import { mountVolume, readAppSettings } from "../service-runtime/app-settings.ts";
import type { ServiceRow } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { isInstanceAdmin, workspaceMayUseHost } from "../workspaces/workspaces.ts";

/**
 * Which named volumes a service mounts (spec 17.3, 24 P4): its saved mounts, the mounts of its
 * containers, and for Compose the volumes its own file declares plus those carrying the stack's
 * labels. Never chosen by name prefix. The answer says where each volume was found, so the page
 * can say so, and which inner Compose services use it.
 *
 * A volume is only ever the service's own (spec 17.3, 22.4 rules 1 and 4, 24 G1 to G3): never
 * one of Nearzero's own, never one another service on the same server keeps (its mounts, its data
 * volume, a stack's volumes), and for Compose never one the file declares `external` or names
 * outside the stack. Those are left out of the list with the reason, and refused by name, so a
 * saved file can't point a backup or a restore at the control plane's database or at another
 * service's data.
 */

export type VolumeSource = "mount" | "container" | "compose-file" | "label";

export const VOLUME_SOURCE_LABELS: Record<VolumeSource, string> = {
  mount: "Saved mount",
  container: "Mounted by its container",
  "compose-file": "Declared in the Compose file",
  label: "Labelled for this stack",
};

export interface ServiceVolume {
  name: string;
  sources: VolumeSource[];
  sourceLabels: string[];
  /** Compose: the inner services that use it (from the file and from container labels). */
  innerServices: string[];
  /** Where it is mounted inside the service's containers. */
  paths: string[];
  /**
   * Other apps of the workspace mount it too (31b G2-08): backing it up or restoring over it
   * needs the right to do so on every one of them (spec 32.15). They are never named here.
   */
  shared: boolean;
}

/** A volume the service touches but may not back up or restore over, and why. */
export interface ExcludedVolume {
  name: string;
  reason: string;
}

export interface VolumeDiscovery {
  volumes: ServiceVolume[];
  /** Volumes seen but left out: Nearzero's own, another service's, or outside the stack. */
  excluded: ExcludedVolume[];
  /** False when the server couldn't be asked; only saved mounts and the file are listed then. */
  checkedServer: boolean;
  note: string | null;
}

const COMPOSE_PROJECT = "com.docker.compose.project";
const COMPOSE_SERVICE = "com.docker.compose.service";
const COMPOSE_VOLUME = "com.docker.compose.volume";

/**
 * The named volumes a Compose stack declares, by the name Docker gives them, with the inner
 * services using each (spec 17.3): the Compose runtime's own list, so a pasted file and a
 * repository's file (as read at its last deploy or Preview) count alike. Labelled volumes on the
 * server are added by discoverVolumes.
 */
export function composeVolumes(
  row: Pick<ServiceRow, "settings" | "app_name">,
): { name: string; key: string; innerServices: string[] }[] {
  return declaredVolumes(row).map((volume) => ({
    name: volume.name,
    key: volume.key,
    innerServices: [...volume.innerServices].sort(),
  }));
}

/**
 * The stack's declared volumes that aren't its own (B1-03): `external` ones exist outside the
 * stack, and a `name:` outside `<app name>_…` / `<app name>-…` is a name any other stack (or the
 * server) can use. Both are refused for backups and restores.
 */
export function composeOutsiders(
  row: Pick<ServiceRow, "settings" | "app_name">,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const volume of declaredVolumes(row)) {
    if (volume.external) {
      out.set(volume.name, BACKUP_MESSAGES.externalVolume);
      continue;
    }
    const own = `${row.app_name}_${volume.key}`;
    if (
      volume.name !== own &&
      !volume.name.startsWith(`${row.app_name}_`) &&
      !volume.name.startsWith(`${row.app_name}-`)
    ) {
      out.set(volume.name, BACKUP_MESSAGES.foreignNamedVolume);
    }
  }
  return out;
}

/** The volumes the service's saved settings name (apps' volume mounts, a database's data). */
export function savedVolumes(row: Pick<ServiceRow, "kind" | "app_name" | "settings">): string[] {
  const settings = row.settings ?? {};
  if (row.kind === "application") {
    return readAppSettings(settings).mounts.flatMap((mount) =>
      mount.type === "volume" ? [mountVolume(row.app_name, mount)] : [],
    );
  }
  if (row.kind === "compose") return [];
  const data = typeof settings.dataVolume === "string" ? settings.dataVolume : null;
  return [data ?? `${row.app_name}-data`];
}

/** Another app of the same workspace whose saved mounts name the volume too (31b G2-08). */
export interface VolumeSharer {
  id: string;
  project_id: string;
  environment_id: string;
}

/** What other services on the same server keep as theirs: exact names, and stacks' prefixes. */
export interface VolumeClaims {
  names: Set<string>;
  /** `<app name>_` of every other Compose stack: Compose names its volumes that way. */
  prefixes: string[];
  /**
   * Volumes this app shares with other apps of its workspace (spec 32.15): each one's other
   * users. Only an application's own saved mounts can be shared; nothing of a database, a stack or
   * another workspace ever is.
   */
  shared: Map<string, VolumeSharer[]>;
}

/**
 * The volumes every other service on this service's server keeps (any workspace: the Nearzero
 * host is shared). Only the names are used, to refuse them; nothing about those services is
 * shown. An app's volume that other apps of the same workspace mount too (a shared volume, 31b
 * G2-08) is listed in `shared` with those apps instead, for the rights check of spec 32.15.
 */
export async function otherServicesVolumes(
  db: Db,
  row: Pick<ServiceRow, "id" | "server_id"> & Partial<Pick<ServiceRow, "kind" | "workspace_id">>,
): Promise<VolumeClaims> {
  let query = db
    .selectFrom("service")
    .select(["id", "kind", "app_name", "settings", "workspace_id", "project_id", "environment_id"])
    .where("preview_of", "is", null)
    .where("id", "!=", row.id);
  query =
    row.server_id === null
      ? query.where("server_id", "is", null)
      : query.where("server_id", "=", row.server_id);
  const others = await query.execute();
  const names = new Set<string>();
  const prefixes: string[] = [];
  const shared = new Map<string, VolumeSharer[]>();
  for (const other of others) {
    const sharer =
      row.kind === "application" &&
      other.kind === "application" &&
      other.workspace_id === row.workspace_id;
    for (const name of savedVolumes(other)) {
      if (!sharer) {
        names.add(name);
        continue;
      }
      const list = shared.get(name) ?? [];
      if (!list.some((item) => item.id === other.id)) {
        list.push({
          id: other.id,
          project_id: other.project_id,
          environment_id: other.environment_id,
        });
      }
      shared.set(name, list);
    }
    if (other.kind === "compose") {
      prefixes.push(`${other.app_name}_`);
      const outsiders = composeOutsiders(other);
      for (const volume of declaredVolumes(other)) {
        // Another stack's external volumes aren't its own either; only what it creates counts.
        if (!outsiders.has(volume.name)) names.add(volume.name);
      }
    }
  }
  // A name anything else also keeps is that thing's, never shared.
  for (const name of names) shared.delete(name);
  for (const name of shared.keys()) {
    if (prefixes.some((prefix) => name.startsWith(prefix))) shared.delete(name);
  }
  return { names, prefixes, shared };
}

/**
 * Why the service may not use this volume, or null when it is the service's own. A volume it
 * shares with other apps (claims.shared) is its own too, but only when its own saved mounts name
 * it (`saved`): a container that merely mounts another app's volume doesn't make it so.
 */
export function ownershipProblem(
  name: string,
  claims: VolumeClaims,
  outsiders: ReadonlyMap<string, string>,
  saved: ReadonlySet<string> = new Set(),
): string | null {
  if (isReservedVolume(name)) return BACKUP_MESSAGES.reservedVolume;
  const outsider = outsiders.get(name);
  if (outsider) return outsider;
  if (claims.names.has(name) || claims.prefixes.some((prefix) => name.startsWith(prefix))) {
    return BACKUP_MESSAGES.foreignVolume;
  }
  if (claims.shared.has(name) && !saved.has(name)) return BACKUP_MESSAGES.foreignVolume;
  return null;
}

/** Asks the service's server which volumes its containers mount and carry labels for. */
export async function askServer(
  services: ControlServices,
  row: Pick<ServiceRow, "id" | "kind" | "app_name" | "server_id">,
  volumes: string[],
  timeoutMs = 8_000,
): Promise<BackupVolumesAnswer> {
  const containerLabels = [[`${NEARZERO_LABELS.service}=${row.id}`]];
  const volumeLabels = [[`${NEARZERO_LABELS.service}=${row.id}`]];
  if (row.kind === "compose") {
    containerLabels.push([`${COMPOSE_PROJECT}=${row.app_name}`]);
    volumeLabels.push([`${COMPOSE_PROJECT}=${row.app_name}`]);
  }
  return (await services.runners.command(
    targetOf(row.server_id),
    "backup.volumes",
    { containerLabels, volumeLabels, volumes },
    { timeoutMs },
  )) as BackupVolumesAnswer;
}

export async function discoverVolumes(
  services: ControlServices,
  row: ServiceRow,
): Promise<VolumeDiscovery> {
  const found = new Map<string, ServiceVolume>();
  const note = (name: string, source: VolumeSource, inner: string[] = [], path?: string) => {
    const entry = found.get(name) ?? {
      name,
      sources: [],
      sourceLabels: [],
      innerServices: [],
      paths: [],
      shared: false,
    };
    if (!entry.sources.includes(source)) {
      entry.sources.push(source);
      entry.sourceLabels.push(VOLUME_SOURCE_LABELS[source]);
    }
    for (const service of inner) {
      if (!entry.innerServices.includes(service)) entry.innerServices.push(service);
    }
    if (path && !entry.paths.includes(path)) entry.paths.push(path);
    found.set(name, entry);
  };
  const saved = new Set(savedVolumes(row));
  for (const name of saved) note(name, "mount");
  if (row.kind === "compose") {
    for (const volume of composeVolumes(row)) {
      note(volume.name, "compose-file", volume.innerServices);
    }
  }
  let checkedServer = false;
  let message: string | null = null;
  try {
    const answer = await askServer(services, row, []);
    checkedServer = true;
    for (const container of answer.containers) {
      const inner = container.labels[COMPOSE_SERVICE];
      for (const mount of container.mounts) {
        note(mount.name, "container", inner ? [inner] : [], mount.destination);
      }
    }
    // A labelled volume's users are found through the file or the containers' labels.
    for (const volume of answer.volumes) note(volume.name, "label");
  } catch (error) {
    message =
      error instanceof AppError
        ? `Only the saved mounts are listed. ${error.message}`
        : "Only the saved mounts are listed. The server didn't answer.";
  }
  const claims = await otherServicesVolumes(services.db, row);
  const outsiders = row.kind === "compose" ? composeOutsiders(row) : new Map<string, string>();
  const volumes: ServiceVolume[] = [];
  const excluded: ExcludedVolume[] = [];
  for (const volume of found.values()) {
    const problem = ownershipProblem(volume.name, claims, outsiders, saved);
    if (problem) excluded.push({ name: volume.name, reason: problem });
    else {
      volumes.push({
        ...volume,
        innerServices: volume.innerServices.sort(),
        shared: claims.shared.has(volume.name),
      });
    }
  }
  volumes.sort((a, b) => a.name.localeCompare(b.name));
  excluded.sort((a, b) => a.name.localeCompare(b.name));
  if (volumes.length === 0 && !message) {
    message = row.kind === "compose" ? BACKUP_MESSAGES.noComposeVolumes : BACKUP_MESSAGES.noVolumes;
  }
  return { volumes, excluded, checkedServer, note: message };
}

/** Whether a container belongs to this service (by its labels, spec 22.4 rule 4). */
export function belongsTo(
  container: Pick<VolumeUserContainer, "labels">,
  row: Pick<ServiceRow, "id" | "kind" | "app_name">,
): boolean {
  if (container.labels[NEARZERO_LABELS.service] === row.id) return true;
  return row.kind === "compose" && container.labels[COMPOSE_PROJECT] === row.app_name;
}

export interface VolumeCheck {
  volume: ServiceVolume;
  /** Every container using the volume, this service's and any other's. */
  users: VolumeUserContainer[];
  /** Containers using it that are neither this service's nor an app's it shares the volume with. */
  others: VolumeUserContainer[];
  /** The other apps that share the volume (spec 32.15); empty for a volume of its own alone. */
  sharers: VolumeSharer[];
  /** Containers of those apps using it. */
  sharerContainers: VolumeUserContainer[];
  /** The volume isn't on the server yet (only when the check allows it). */
  missing: boolean;
  /**
   * The labels a volume made for a restore gets: the ones the deploy gives it, so the service's
   * next deploy uses it as its own.
   */
  createLabels: Record<string, string>;
}

/**
 * Checks, on the server, that this service mounts the volume (spec 17.3: "the service must
 * actually mount the volume"), that it is the service's own, and who else uses it. A volume that
 * isn't on the server yet is refused unless `allowMissing` (a restore, R3-52) and the service's
 * own settings or file name it.
 */
export async function checkVolume(
  services: ControlServices,
  row: ServiceRow,
  volume: string,
  options: { allowMissing?: boolean } = {},
): Promise<VolumeCheck> {
  const discovery = await discoverVolumes(services, row);
  const refused = discovery.excluded.find((item) => item.name === volume);
  if (refused)
    throw new AppError("forbidden", refused.reason, { fields: { volume: refused.reason } });
  const entry = discovery.volumes.find((item) => item.name === volume);
  if (!entry) throw new AppError("forbidden", BACKUP_MESSAGES.notMounted);
  const answer = await askServer(services, row, [volume], 15_000);
  const missing = answer.missing.includes(volume);
  const declared = entry.sources.includes("mount") || entry.sources.includes("compose-file");
  if (missing && !(options.allowMissing && declared)) {
    throw new AppError(
      "conflict",
      `The volume ${volume} doesn't exist on the server yet. Deploy the service first.`,
    );
  }
  const users = answer.users[volume] ?? [];
  // A helper of one of this service's own backups or restores is Nearzero's work for it, not
  // another service (C1-11): a resumed run, or a second schedule of the volume, meets it.
  const helperRuns = [
    ...new Set(
      users.flatMap((container) => {
        const run = container.labels[BACKUP_HELPER_LABEL];
        return run && /^[0-9a-f-]{36}$/.test(run) ? [run] : [];
      }),
    ),
  ];
  const ownRuns = new Set(
    helperRuns.length === 0
      ? []
      : (
          await services.db
            .selectFrom("backup_run")
            .select("id")
            .where("id", "in", helperRuns)
            .where("service_id", "=", row.id)
            .execute()
        ).map((run) => run.id),
  );
  const sharers = entry.shared
    ? ((await otherServicesVolumes(services.db, row)).shared.get(volume) ?? [])
    : [];
  const sharerIds = new Set(sharers.map((sharer) => sharer.id));
  const sharerContainers = users.filter((container) =>
    sharerIds.has(container.labels[NEARZERO_LABELS.service] ?? ""),
  );
  const others = users.filter(
    (container) =>
      !belongsTo(container, row) &&
      !sharerContainers.includes(container) &&
      !ownRuns.has(container.labels[BACKUP_HELPER_LABEL] ?? ""),
  );
  const createLabels: Record<string, string> = {
    [NEARZERO_LABELS.service]: row.id,
    [NEARZERO_LABELS.edition]: "1",
  };
  if (row.kind === "compose") {
    const key = composeVolumes(row).find((item) => item.name === volume)?.key;
    if (key) {
      createLabels[COMPOSE_PROJECT] = row.app_name;
      createLabels[COMPOSE_VOLUME] = key;
    }
  }
  return { volume: entry, users, others, sharers, sharerContainers, missing, createLabels };
}

/** The other apps a volume of this app is shared with (spec 32.15), from saved settings only. */
export async function volumeSharers(
  db: Db,
  row: Pick<ServiceRow, "id" | "server_id" | "kind" | "workspace_id" | "app_name" | "settings">,
  volume: string,
): Promise<VolumeSharer[]> {
  if (row.kind !== "application" || !savedVolumes(row).includes(volume)) return [];
  return (await otherServicesVolumes(db, row)).shared.get(volume) ?? [];
}

/**
 * The volumes this service shares with other apps that the viewer may not see every user of
 * (spec 32.23a): to them such a volume doesn't exist anywhere in backups (the Backups tab, its
 * schedules, runs, run logs and the restore picker), so neither its name nor the other app shows.
 * Owners and admins see every app, so nothing is hidden from them.
 */
export async function hiddenVolumes(
  db: Db,
  row: Pick<ServiceRow, "id" | "server_id" | "kind" | "workspace_id">,
  access: WorkspaceAccess,
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (row.kind !== "application" || isWorkspaceAdmin(access.role)) return hidden;
  for (const [volume, sharers] of (await otherServicesVolumes(db, row)).shared) {
    if (sharers.some((sharer) => !access.sees(serviceTarget(sharer)))) hidden.add(volume);
  }
  return hidden;
}

/** Whether a backup file's name is one of these volumes' (`<volume>-<time>.tar.gz`, G3-20). */
export function isFileOfVolumes(name: string, volumes: ReadonlySet<string>): boolean {
  const volume = backupFileVolume(name);
  return volume !== null && volumes.has(volume);
}

/**
 * A volume other apps share may be backed up (or restored over) only by someone who may back up
 * (or restore) every app that uses it (spec 32.15, 31b G2-08). The refusal never names the
 * others: the person may not be able to see them (spec 22.4 rule 3, 32.11).
 */
export function checkSharerRights(
  access: WorkspaceAccess,
  sharers: readonly VolumeSharer[],
  action: "service.backups" | "service.restore",
): void {
  for (const sharer of sharers) {
    if (access.can(action, serviceTarget(sharer))) continue;
    const message =
      action === "service.restore"
        ? BACKUP_MESSAGES.sharedVolumeRestoreRights
        : BACKUP_MESSAGES.sharedVolumeBackupRights;
    throw new AppError("forbidden", message, { fields: { volume: message } });
  }
}

/**
 * The workspace's owner, whom a notification channel or a backup schedule with no known person
 * goes by (spec 32.23a).
 */
export async function workspaceOwner(db: Db, workspaceId: string): Promise<string | null> {
  const row = await db
    .selectFrom("membership")
    .select("person_id")
    .where("workspace_id", "=", workspaceId)
    .where("role", "=", "owner")
    .orderBy("created_at")
    .limit(1)
    .executeTakeFirst();
  return row?.person_id ?? null;
}

/**
 * The access of the person a background run acts for (spec 32.15): who asked for it, or who set
 * up its schedule. Null when there is no such person or they've left the workspace.
 */
export async function accessOfPerson(
  services: Pick<ControlServices, "db" | "objects">,
  workspaceId: string,
  personId: string | null,
): Promise<WorkspaceAccess | null> {
  if (!personId) return null;
  const { db } = services;
  const member = await db
    .selectFrom("membership")
    .select("role")
    .where("workspace_id", "=", workspaceId)
    .where("person_id", "=", personId)
    .executeTakeFirst();
  if (!member) return null;
  const [instanceAdmin, hostAllowed] = await Promise.all([
    isInstanceAdmin(db, personId),
    workspaceMayUseHost(db, workspaceId),
  ]);
  const grants = await loadGrants(db, {
    personId,
    workspaceId,
    role: member.role,
    isInstanceAdmin: instanceAdmin,
    hostAllowed,
  });
  return new WorkspaceAccess(db, services.objects, grants);
}
