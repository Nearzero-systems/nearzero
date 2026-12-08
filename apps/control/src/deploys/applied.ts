import { createHash } from "node:crypto";
import {
  PENDING_GROUPS,
  type PendingChanges,
  type PendingGroup,
  RELOAD_GROUPS,
} from "@nearzero/shared";
import type { AppMount, AppSettings, AppSource } from "../service-runtime/app-settings.ts";
import type { DatabaseSettings } from "../service-runtime/databases.ts";

/**
 * What a deploy applied (spec 32.27c), as one SHA-256 fingerprint of canonical JSON per group:
 * runtime variables, build variables, the source and build settings, ports, mounts, and the
 * settings a database applies on deploy. Only fingerprints are kept, never values. Pure: the
 * pipeline feeds it what it deployed with, the service's detail what is saved now, and the two
 * records are compared group by group.
 *
 * Each group holds only what a person saves. Whatever the pipeline itself writes into the
 * settings during a deploy is left out, or every deploy would look like a change:
 * - the service port when nobody typed one (`servicePortAuto`: the deploy works it out and saves
 *   what it found), and any other port field a deploy saves beside it;
 * - an upload's id (a copy gets an archive of its own at its first deploy), so an upload counts by
 *   its contents' hash;
 * - a provider connection's and repository's ids (a deleted connection clears its id), and the
 *   push settings (trigger, watch paths), which decide when to deploy, not what runs;
 * - a registry's "password saved" flag, volumes waiting to be deleted, the deploy settings
 *   (autodeploy, clean cache, stability window), and the PORT variable Nearzero adds.
 */

export type AppliedRecord = Partial<Record<PendingGroup, string>>;

/** JSON with object keys sorted at every level, so equal values always give equal text. */
export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) return "null";
  return JSON.stringify(value);
}

/** The group's fingerprint, bound to the service, so equal values elsewhere never match it. */
export function fingerprint(serviceId: string, group: PendingGroup, value: unknown): string {
  return createHash("sha256")
    .update(`nearzero applied ${group}\n${serviceId}\n${canonicalJson(value)}`)
    .digest("hex");
}

/** Where an app's code comes from, without anything a deploy or a connection change rewrites. */
export function sourceValue(source: AppSource | null): unknown {
  if (!source) return null;
  switch (source.type) {
    case "git":
      return {
        type: "git",
        url: source.url,
        branch: source.branch,
        buildPath: source.buildPath,
        sshKeyId: source.sshKeyId,
        submodules: source.submodules,
      };
    case "provider":
      return {
        type: "provider",
        provider: source.provider,
        repository: source.repository,
        branch: source.branch,
        buildPath: source.buildPath,
        submodules: source.submodules,
      };
    case "image":
      return {
        type: "image",
        image: source.image,
        registry: source.registry
          ? { address: source.registry.address, username: source.registry.username }
          : null,
      };
    case "upload":
      return {
        type: "upload",
        buildPath: source.buildPath,
        archive: source.upload?.sha256 ?? null,
      };
  }
}

/** The port a person typed in Settings, or null when each deploy works it out. */
export function typedServicePort(settings: AppSettings): number | null {
  return settings.servicePortAuto ? null : settings.servicePort;
}

function buildValue(settings: AppSettings): unknown {
  const source = settings.source;
  if (source?.type === "image") {
    // An image builds nothing; only its start command is Nearzero's to set.
    return { source: sourceValue(source), start: settings.commands.start };
  }
  const builder = settings.builder;
  // The Static builder, and Nixpacks with a publish folder, write the port into the image.
  const baked =
    builder.type === "static" || (builder.type === "nixpacks" && builder.publishDirectory !== "");
  return {
    source: sourceValue(source),
    builder,
    commands: settings.commands,
    bakedPort: baked ? typedServicePort(settings) : null,
  };
}

function portsValue(settings: AppSettings): unknown {
  return {
    mappings: settings.ports.map((port) => ({
      containerPort: port.containerPort,
      publishedPort: port.publishedPort,
      protocol: port.protocol,
      mode: port.mode,
    })),
    servicePort: typedServicePort(settings),
  };
}

function mountValue(mount: AppMount, files: Readonly<Record<string, string>>): unknown {
  switch (mount.type) {
    case "volume":
      return {
        type: "volume",
        name: mount.name,
        containerPath: mount.containerPath,
        volume: mount.volume ?? null,
        sharedFrom: mount.sharedFrom ?? null,
      };
    case "bind":
      return {
        type: "bind",
        hostPath: mount.hostPath,
        containerPath: mount.containerPath,
        readOnly: mount.readOnly,
      };
    case "file":
      return { type: "file", containerPath: mount.containerPath, content: files[mount.id] ?? null };
  }
}

export interface AppliedAppInput {
  serviceId: string;
  /** The settings the deploy read, with the source it used (a copy's adopted one included). */
  settings: AppSettings;
  /** The person's runtime variables, resolved; never the PORT Nearzero adds. */
  runtime: Readonly<Record<string, string>>;
  /** The variables a build receives; null when the source builds nothing (an image). */
  build: Readonly<Record<string, string>> | null;
  /** File mount contents, by mount id. */
  files: Readonly<Record<string, string>>;
}

/** What an application's deploy applies (or would apply, from what is saved now). */
export function applicationApplied(input: AppliedAppInput): AppliedRecord {
  const { serviceId, settings } = input;
  const record: AppliedRecord = {
    variables: fingerprint(serviceId, "variables", input.runtime),
    build: fingerprint(serviceId, "build", buildValue(settings)),
    ports: fingerprint(serviceId, "ports", portsValue(settings)),
    mounts: fingerprint(
      serviceId,
      "mounts",
      settings.mounts.map((mount) => mountValue(mount, input.files)),
    ),
  };
  if (input.build !== null && settings.source?.type !== "image") {
    record.buildVariables = fingerprint(serviceId, "buildVariables", input.build);
  }
  return record;
}

export interface AppliedDatabaseInput {
  serviceId: string;
  settings: DatabaseSettings;
  /** The service's public port (Make public), a column of its own. */
  publicPort: number | null;
  runtime: Readonly<Record<string, string>>;
}

/** What a database's deploy applies. */
export function databaseApplied(input: AppliedDatabaseInput): AppliedRecord {
  const { serviceId, settings } = input;
  return {
    variables: fingerprint(serviceId, "variables", input.runtime),
    ports: fingerprint(serviceId, "ports", { publicPort: input.publicPort }),
    database: fingerprint(serviceId, "database", {
      image: settings.image,
      port: settings.port,
      dataVolume: settings.dataVolume,
      databaseName: settings.databaseName,
      user: settings.user,
      replicaSet: settings.replicaSet,
      nodeRole: settings.nodeRole,
      primaryUrl: settings.primaryUrl,
      namespaces: settings.namespaces,
    }),
  };
}

/**
 * A Reload's record: the groups it applies (runtime variables, ports, mounts) from what it ran
 * with, the others carried over from the version it restarted. A group the restarted version
 * didn't record stays unrecorded.
 */
export function reloadApplied(now: AppliedRecord, restarted: AppliedRecord | null): AppliedRecord {
  const record: AppliedRecord = {};
  for (const group of PENDING_GROUPS) {
    const value = RELOAD_GROUPS.includes(group) ? now[group] : restarted?.[group];
    if (value !== undefined) record[group] = value;
  }
  return record;
}

const HEX = /^[0-9a-f]{64}$/;

/** A stored record, or null when there is none (a deployment from before 32.27c). */
export function readApplied(value: unknown): AppliedRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const stored = value as Record<string, unknown>;
  const record: AppliedRecord = {};
  for (const group of PENDING_GROUPS) {
    const item = stored[group];
    if (typeof item === "string" && HEX.test(item)) record[group] = item;
  }
  return record;
}

/**
 * The groups whose saved state differs from what the running version applied. Only groups both
 * records have count: one the running version never recorded can't be compared (a Reload of a
 * version from before 32.27c), and a source change shows as the build group anyway.
 */
export function comparePending(
  applied: AppliedRecord,
  current: AppliedRecord,
  options: { reloadable: boolean },
): PendingChanges {
  const groups = PENDING_GROUPS.filter(
    (group) =>
      applied[group] !== undefined &&
      current[group] !== undefined &&
      applied[group] !== current[group],
  );
  return {
    groups,
    reloadApplies:
      options.reloadable &&
      groups.length > 0 &&
      groups.every((group) => RELOAD_GROUPS.includes(group)),
  };
}

/**
 * A running version from before 32.27c has no record: variables count as waiting when they were
 * saved after it started, and the other groups don't count. An app that builds may have baked
 * them in, so its build variables count too, and a Reload isn't offered for them.
 */
export function fallbackPending(input: {
  variablesSavedSince: boolean;
  builds: boolean;
  reloadable: boolean;
}): PendingChanges {
  if (!input.variablesSavedSince) return { groups: [], reloadApplies: false };
  const groups: PendingGroup[] = input.builds ? ["variables", "buildVariables"] : ["variables"];
  return { groups, reloadApplies: input.reloadable && !input.builds };
}
