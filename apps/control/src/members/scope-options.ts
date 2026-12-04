import { channelTypeLabel, PROVIDER_PRESETS } from "@nearzero/shared";
import { sql } from "kysely";
import type {} from "../backups/tables.ts";
import type {} from "../domains/tables.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import type {} from "../notifications/tables.ts";
import type { ControlServices } from "../services.ts";

/** One thing the access dialogs list (spec 32.13). */
export interface ScopeThingOption {
  id: string;
  name: string;
  detail: string;
}

export interface ScopeThingOptions {
  backupDestinations: ScopeThingOption[];
  notificationChannels: ScopeThingOption[];
  dnsZones: ScopeThingOption[];
  sshKeys: ScopeThingOption[];
}

/**
 * The backup destinations, notification channels, DNS zones and SSH keys the member and policy
 * access dialogs list, one by one (spec 32.13). Only for people who manage members: they list
 * every one of the workspace so each can be given.
 */
export async function accessThingOptions(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<ScopeThingOptions> {
  await actor.access.require("members.manage");
  const workspaceId = actor.workspace.id;
  const [destinations, channels, zones, keys] = await Promise.all([
    services.db
      .selectFrom("backup_destination")
      .select(["id", "name", "provider", "bucket"])
      .where("workspace_id", "=", workspaceId)
      .orderBy(sql`lower(name)`)
      .execute(),
    services.db
      .selectFrom("notification_channel")
      .select(["id", "name", "type"])
      .where("workspace_id", "=", workspaceId)
      .orderBy(sql`lower(name)`)
      .execute(),
    services.db
      .selectFrom("dns_zone")
      .select(["id", "name"])
      .where("workspace_id", "=", workspaceId)
      .orderBy("name")
      .execute(),
    services.db
      .selectFrom("ssh_key")
      .select(["id", "name", "key_type"])
      .where("workspace_id", "=", workspaceId)
      .orderBy(sql`lower(name)`)
      .execute(),
  ]);
  return {
    backupDestinations: destinations.map((row) => ({
      id: row.id,
      name: row.name,
      detail: `${PROVIDER_PRESETS[row.provider]?.label ?? row.provider} · ${row.bucket}`,
    })),
    notificationChannels: channels.map((row) => ({
      id: row.id,
      name: row.name,
      detail: channelTypeLabel(row.type),
    })),
    dnsZones: zones.map((row) => ({ id: row.id, name: row.name, detail: "" })),
    sshKeys: keys.map((row) => ({
      id: row.id,
      name: row.name,
      detail: row.key_type === "rsa" ? "RSA" : "Ed25519",
    })),
  };
}
