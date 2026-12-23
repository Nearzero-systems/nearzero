import { HOST_SERVER_ID } from "@nearzero/shared";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import { UNSEEN_NAMES, type WorkspaceAccess } from "../access/grants.ts";
import type { AccessTarget } from "../access/objects.ts";
import { destinationWords, redactDeep, UNSEEN_WORDS, wordsRedactor } from "../access/redact.ts";
import { accessOfPerson, volumeSharers, workspaceOwner } from "../backups/volumes.ts";
import type { Db } from "../db/database.ts";
import { isOurId, serviceTarget } from "../projects/objects.ts";
import { loadService } from "../services/records.ts";
import type { ControlServices } from "../services.ts";

/**
 * Who a notification channel sends for, and what of an event reaches it (spec 32.23a).
 *
 * A channel's person is whoever last set where it sends: its URL, address, chat or key, changed
 * to a different value. Its name, events and looks never change its person, whoever changes them
 * (32.28f): the place it sends to stays its person's. An event goes to the channel only when that
 * person may see what the event is about, and the event's text then passes through their
 * redaction, so a server they weren't given reads "another server". Owners and admins see
 * everything, so their channels get everything. A channel with no known person sends for the
 * workspace's owners; one whose person left the workspace sends nothing until someone takes it
 * over or sets where it sends again.
 */

type Services = Pick<ControlServices, "db" | "objects">;
type Payload = Record<string, unknown>;

/** What names a backup's destination in its event's text (32.28f). */
export interface BackupDestinationWords {
  name: string;
  bucket: string | null;
  endpoint: string | null;
}

/** What an event is about, as far as who may get it. */
export type EventSubject =
  /**
   * A service's deploy or backup. `service` is null when it can't be found any more (then only
   * owners and admins get it); `sharers` are the other apps of a shared volume, every one of
   * which the person must see too; `destinationId` is a backup's destination, and `destination`
   * what names it (its name as the run recorded it, its bucket and endpoint while it exists).
   */
  | {
      kind: "service";
      service: AccessTarget | null;
      sharers: AccessTarget[];
      destinationId: string | null;
      destination?: BackupDestinationWords | null;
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
            .selectFrom("backup_run as r")
            .leftJoin("backup_destination as d", "d.id", "r.destination_id")
            .select([
              "r.service_id",
              "r.destination_id",
              "r.destination_name",
              "r.volume_name",
              "d.bucket",
              "d.endpoint",
            ])
            .where("r.id", "=", runId)
            .where("r.workspace_id", "=", workspaceId)
            .executeTakeFirst()
        : undefined;
      const found = await serviceById(db, workspaceId, run?.service_id ?? idOf(payload.service));
      const volume = run?.volume_name ?? (text(payload.volume) || null);
      // A volume other apps share is about every one of them (32.23a, 32.15).
      const sharers =
        found && event === "backup.volume" && volume
          ? (await volumeSharers(db, found, volume)).map(serviceTarget)
          : [];
      const name = run?.destination_name ?? text(payload.destination);
      return {
        kind: "service",
        service: found ? serviceTarget(found) : null,
        sharers,
        destinationId: run?.destination_id ?? null,
        destination: name
          ? { name, bucket: run?.bucket ?? null, endpoint: run?.endpoint ?? null }
          : null,
      };
    }
    case "server.docker-cleanup":
    case "server.alert":
    case "server.restart-needed": {
      const id = idOf(payload.server);
      return id ? { kind: "server", id } : { kind: "other" };
    }
    case "service.downtime": {
      const found = await serviceById(db, workspaceId, idOf(payload.service));
      return {
        kind: "service",
        service: found ? serviceTarget(found) : null,
        sharers: [],
        destinationId: null,
      };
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
 * server" (32.11), anything else they weren't given (a service publishing a port, in a failure
 * line) its own words (32.23a), and a destination they weren't given is "Another destination"
 * (32.13).
 */
export async function payloadFor(
  access: WorkspaceAccess,
  subject: EventSubject,
  payload: Payload,
): Promise<Payload> {
  const out = await access.redactText(payload);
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

/** Keys of a backup event's payload that hold ids, kept as they are. */
const ID_KEYS = new Set(["runId", "id"]);

/**
 * A backup event's payload with nothing that names a destination the person can't see (spec
 * 32.28f): every text of it, the free-text failure reason included, passes through the same
 * redaction as the backup run views (`RunReaders`), so the destination's name, bucket and endpoint
 * read "another destination" in path-style and virtual-hosted addresses alike. A backup whose
 * destination is gone is hidden from everyone but owners and admins, by the name it recorded.
 * Runs after {@link payloadFor}; other events pass unchanged.
 */
export function hideBackupDestination(
  access: WorkspaceAccess,
  subject: EventSubject,
  payload: Payload,
): Payload {
  if (subject.kind !== "service" || !subject.destination) return payload;
  const hidden = subject.destinationId
    ? !access.sees({ kind: "backup_destination", id: subject.destinationId })
    : !isWorkspaceAdmin(access.role);
  if (!hidden) return payload;
  const redact = wordsRedactor(
    destinationWords(subject.destination),
    UNSEEN_WORDS.backup_destination,
  );
  return redactDeep(payload, redact, (key) => ID_KEYS.has(key));
}

/** A channel's person: their access in the workspace, or "left" when they're no member. */
export type ChannelPerson = WorkspaceAccess | "left";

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
 * What 1.1.0 stored as a channel's last failure when its person had left. Since 32.28f the
 * channel's view says it stopped (`sendsFor.left`) and nothing stores this; a stored one is no
 * delivery failure, so the view leaves it out and Take over clears it.
 */
export const PERSON_LEFT_REASON =
  "the person who set where this channel sends has left the workspace; change where it sends or enter its secrets again to take it over";
