import { HOST_SERVER_ID } from "@nearzero/shared";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import { UNSEEN_NAMES, type WorkspaceAccess } from "../access/grants.ts";
import type { AccessTarget } from "../access/objects.ts";
import { accessOfPerson, volumeSharers } from "../backups/volumes.ts";
import type { Db } from "../db/database.ts";
import { isOurId, serviceTarget } from "../projects/objects.ts";
import { loadService } from "../services/records.ts";
import type { ControlServices } from "../services.ts";

/**
 * Who a notification channel sends for, and what of an event reaches it (spec 32.23a).
 *
 * A channel's person is whoever last set where it sends: its URL, address, chat or key. An event
 * goes to the channel only when that person may see what the event is about, and the event's
 * text then passes through their redaction, so a server they weren't given reads "another
 * server". Owners and admins see everything, so their channels get everything. A channel with no
 * known person sends for the workspace's owners; one whose person left the workspace sends
 * nothing until someone sets where it sends again.
 */

type Services = Pick<ControlServices, "db" | "objects">;
type Payload = Record<string, unknown>;

/** What an event is about, as far as who may get it. */
export type EventSubject =
  /**
   * A service's deploy or backup. `service` is null when it can't be found any more (then only
   * owners and admins get it); `sharers` are the other apps of a shared volume, every one of
   * which the person must see too; `destinationId` is a backup's destination.
   */
  | {
      kind: "service";
      service: AccessTarget | null;
      sharers: AccessTarget[];
      destinationId: string | null;
    }
  /** A server's alert or cleanup; "host" is the Nearzero host, whose stats are its admins'. */
  | { kind: "server"; id: string }
  /** The install itself (a restart): instance administrators only (spec 15.3, 22.2). */
  | { kind: "instance" }
  /** Anything else: owners and admins only. */
  | { kind: "other" };

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function idOf(value: unknown): string {
  return text((value as { id?: unknown } | null)?.id);
}

/** A service by id in this workspace, as an access target, or null. */
async function serviceById(db: Db, workspaceId: string, id: string) {
  if (!isOurId(id)) return null;
  return (await loadService(db, workspaceId, id)) ?? null;
}

/** Works out what an event is about, from the records it names (its payload as a fallback). */
export async function eventSubject(
  services: Services,
  workspaceId: string,
  event: string,
  payload: Payload,
): Promise<EventSubject> {
  const { db } = services;
  switch (event) {
    case "deploy.succeeded":
    case "deploy.failed": {
      const deploymentId = text(payload.deploymentId);
      const row = isOurId(deploymentId)
        ? await db
            .selectFrom("deployment")
            .select(["service_id", "project_id", "environment_id"])
            .where("id", "=", deploymentId)
            .where("workspace_id", "=", workspaceId)
            .executeTakeFirst()
        : undefined;
      let service: AccessTarget | null = null;
      if (row?.project_id && row.environment_id) {
        // A deleted service's deploy is still about its environment and project.
        service = {
          kind: "service",
          id: row.service_id ?? "",
          projectId: row.project_id,
          environmentId: row.environment_id,
        };
      } else {
        const found = await serviceById(db, workspaceId, idOf(payload.service));
        service = found ? serviceTarget(found) : null;
      }
      return { kind: "service", service, sharers: [], destinationId: null };
    }
    case "backup.database":
    case "backup.volume": {
      const runId = text(payload.runId);
      const run = isOurId(runId)
        ? await db
            .selectFrom("backup_run")
            .select(["service_id", "destination_id", "volume_name"])
            .where("id", "=", runId)
            .where("workspace_id", "=", workspaceId)
            .executeTakeFirst()
        : undefined;
      const found = await serviceById(db, workspaceId, run?.service_id ?? idOf(payload.service));
      const volume = run?.volume_name ?? (text(payload.volume) || null);
      // A volume other apps share is about every one of them (32.23a, 32.15).
      const sharers =
        found && event === "backup.volume" && volume
          ? (await volumeSharers(db, found, volume)).map(serviceTarget)
          : [];
      return {
        kind: "service",
        service: found ? serviceTarget(found) : null,
        sharers,
        destinationId: run?.destination_id ?? null,
      };
    }
    case "server.docker-cleanup":
    case "server.alert": {
      const id = idOf(payload.server);
      return id ? { kind: "server", id } : { kind: "other" };
    }
    case "nearzero.restart":
      return { kind: "instance" };
    default:
      return { kind: "other" };
  }
}

/** Whether a person may get an event about this subject. */
export function mayReceive(access: WorkspaceAccess, subject: EventSubject): boolean {
  switch (subject.kind) {
    case "service":
      if (!subject.service) return isWorkspaceAdmin(access.role);
      return access.sees(subject.service) && subject.sharers.every((sharer) => access.sees(sharer));
    case "server":
      // The Nearzero host's stats and cleanup are its administrators' (spec 22.2).
      return subject.id === HOST_SERVER_ID
        ? access.grants.isInstanceAdmin
        : access.seesServer(subject.id);
    case "instance":
      return access.grants.isInstanceAdmin;
    case "other":
      return isWorkspaceAdmin(access.role);
  }
}

/**
 * The event's payload as this person may read it: servers they weren't given read "another
 * server" (32.11), and a destination they weren't given is "Another destination" (32.13).
 */
export async function payloadFor(
  access: WorkspaceAccess,
  subject: EventSubject,
  payload: Payload,
): Promise<Payload> {
  const out = await access.redactServers(payload);
  if (subject.kind === "service" && typeof out.destination === "string") {
    const destination = subject.destinationId
      ? access.nameFor({ kind: "backup_destination", id: subject.destinationId }, out.destination)
      : isWorkspaceAdmin(access.role)
        ? out.destination
        : UNSEEN_NAMES.backup_destination;
    return { ...out, destination };
  }
  return out;
}

/** A channel's person: their access in the workspace, or "left" when they're no member. */
export type ChannelPerson = WorkspaceAccess | "left";

/** The workspace's owner, whom a channel or schedule with no known person goes by. */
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
 * The people channels send for, looked up once per pass: a channel's `sends_for`, or the
 * workspace's owners when it is null.
 */
export class ChannelPeople {
  readonly #people = new Map<string, Promise<ChannelPerson>>();

  constructor(private readonly services: Services) {}

  of(workspaceId: string, personId: string | null): Promise<ChannelPerson> {
    const key = `${workspaceId}:${personId ?? "owners"}`;
    let found = this.#people.get(key);
    if (!found) {
      found = (async () => {
        const id = personId ?? (await workspaceOwner(this.services.db, workspaceId));
        return (await accessOfPerson(this.services, workspaceId, id)) ?? "left";
      })();
      this.#people.set(key, found);
    }
    return found;
  }
}

/**
 * Shown on a channel whose person left: it sends nothing until someone sets where it sends
 * (changes it, or enters its secrets again), which makes them its person.
 */
export const PERSON_LEFT_REASON =
  "the person who set where this channel sends has left the workspace; change where it sends or enter its secrets again to take it over";
