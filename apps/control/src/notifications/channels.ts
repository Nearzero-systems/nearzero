import { createHash, timingSafeEqual } from "node:crypto";
import {
  AppError,
  alreadyTakenOverText,
  CHANNEL_TYPE_INFO,
  type ChannelSendsFor,
  type ChannelType,
  type ChannelValue,
  type CreateChannelRequest,
  checkChannel,
  createChannelRequestSchema,
  eventsText,
  lastFailureText,
  maskedUrl,
  NOTIFICATION_EVENTS,
  NOTIFICATION_MESSAGES,
  type NotificationEvent,
  type TestChannelRequest,
  testChannelRequestSchema,
  testFailedText,
  testSentText,
  type UpdateChannelRequest,
  updateChannelRequestSchema,
  WORKSPACE_EMAIL_KEY,
} from "@nearzero/shared";
import { sql } from "kysely";
import type { AccessTarget, ObjectRegistry } from "../access/objects.ts";
import { recordAudit } from "../audit/audit.ts";
import { workspaceOwner } from "../backups/volumes.ts";
import type { Db } from "../db/database.ts";
import { workspaceRoute } from "../email/transport.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { check } from "../http/validate.ts";
import { personFacts } from "../members/stopped.ts";
import { isOurId } from "../projects/objects.ts";
import { grantToCreator, refreshAccess } from "../projects/scope.ts";
import type { ControlServices } from "../services.ts";
import { firstWorkspaceId } from "../workspaces/workspaces.ts";
import { PERSON_LEFT_REASON } from "./audience.ts";
import { testMessage } from "./messages.ts";
import { checkDestinations, DeliveryError, deliver } from "./senders.ts";
import type { ChannelRow } from "./tables.ts";
import { claimTestMessages, testMessages } from "./test-limit.ts";
import { transportOf } from "./transport.ts";

/**
 * A workspace's notification channels (spec 15.1, 15.2): owners and admins, or people with
 * "Manage notification channels". Secrets are sealed and never sent back; blank fields on edit
 * keep them, and changing where a channel sends asks for them again.
 */

export interface ChannelView {
  id: string;
  name: string;
  type: ChannelType;
  typeLabel: string;
  events: NotificationEvent[];
  eventsText: string;
  /** Fields that may be shown again. */
  settings: Record<string, ChannelValue>;
  /** Which secrets are saved (never their values); provider webhooks show their host. */
  secrets: Record<string, { saved: boolean; hint: string | null }>;
  readable: boolean;
  lastDeliveryAt: string | null;
  lastFailure: string | null;
  lastFailureAt: string | null;
  /**
   * Who it sends for (spec 32.23a, 32.28f): whoever last set where it sends, or the workspace's
   * owner when nobody is known. `left`: that person is no longer in the workspace, so it sends
   * nothing until someone takes it over.
   */
  sendsFor: ChannelSendsFor;
  /** Whether this person may take it over: its person left and they may manage it (32.28f). */
  canTakeOver: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelList {
  channels: ChannelView[];
  total: number;
  can: { create: boolean; update: boolean; delete: boolean };
  /** The events this workspace can subscribe to ("Nearzero restart" only in the first). */
  events: NotificationEvent[];
}

export function channelTarget(id: string): AccessTarget {
  return { kind: "notification_channel", id };
}

/** Channels are given one by one in the access dialogs (spec 32.13). */
export function registerChannelObjects(registry: ObjectRegistry): void {
  if (registry.has("notification_channel")) return;
  registry.register("notification_channel", {
    async resolve(db: Db, workspaceId, ids) {
      const wanted = ids.filter(isOurId);
      if (wanted.length === 0) return [];
      const rows = await db
        .selectFrom("notification_channel")
        .select("id")
        .where("workspace_id", "=", workspaceId)
        .where("id", "in", wanted)
        .execute();
      return rows.map((row) => channelTarget(row.id));
    },
  });
}

function context(id: string): string {
  return `notification-channel:${id}`;
}

/**
 * Fields that only change how a channel's messages look. Every other field says where it sends
 * (a URL, an address, a chat or a key), and whoever changes one to a different value becomes the
 * channel's person: it then sends only what they may see (spec 32.23a, 32.28f, audience.ts).
 */
const LOOKS_ONLY: Partial<Record<ChannelType, readonly string[]>> = {
  discord: ["decoration"],
  email: ["from"],
  resend: ["from"],
  gotify: ["priority", "decoration"],
  ntfy: ["priority"],
  mattermost: ["username"],
  pushover: ["priority", "retry", "expire"],
};

/** A field's value as compared: a channel saved before the workspace-email switch has its own. */
function comparable(key: string, value: unknown): string {
  if (key === WORKSPACE_EMAIL_KEY) return JSON.stringify(value === true);
  return JSON.stringify(value ?? null);
}

/** Whether two secrets are the same, compared in constant time and never logged or returned. */
function sameSecret(a: unknown, b: unknown): boolean {
  const digest = (value: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(value ?? null))
      .digest();
  return timingSafeEqual(digest(a), digest(b));
}

type ChannelValues = {
  settings: Record<string, ChannelValue>;
  secrets: Record<string, ChannelValue>;
};

/**
 * Whether an edit changes where the channel sends (spec 32.28f): a URL, an address, a chat or a
 * key, set to a different value than the saved one. A secret typed again with the same value
 * changes nothing; name, events and looks never count.
 */
export function setsWhereItSends(
  type: ChannelType,
  before: ChannelValues,
  after: ChannelValues,
): boolean {
  const looks = LOOKS_ONLY[type] ?? [];
  return CHANNEL_TYPE_INFO[type].fields.some((field) => {
    if (looks.includes(field.key)) return false;
    if (field.secret) return !sameSecret(before.secrets[field.key], after.secrets[field.key]);
    return (
      comparable(field.key, before.settings[field.key]) !==
      comparable(field.key, after.settings[field.key])
    );
  });
}

export function openSecrets(
  services: ControlServices,
  row: Pick<ChannelRow, "id" | "secrets_sealed">,
): { ok: true; secrets: Record<string, ChannelValue> } | { ok: false } {
  if (!row.secrets_sealed) return { ok: true, secrets: {} };
  const opened = services.secrets.open(row.secrets_sealed, context(row.id));
  if (!opened.ok) return { ok: false };
  try {
    return { ok: true, secrets: JSON.parse(opened.value) as Record<string, ChannelValue> };
  } catch {
    return { ok: false };
  }
}

/**
 * A channel's settings as shown. An email or Resend channel says whether it sends with the
 * workspace's email settings; one saved before that choice existed has its own (spec 32.23a).
 */
function shownSettings(row: ChannelRow): Record<string, ChannelValue> {
  const settings = { ...((row.settings ?? {}) as Record<string, ChannelValue>) };
  if (CHANNEL_TYPE_INFO[row.type].fields.some((field) => field.key === WORKSPACE_EMAIL_KEY)) {
    settings[WORKSPACE_EMAIL_KEY] = settings[WORKSPACE_EMAIL_KEY] === true;
  }
  return settings;
}

/** The people a list of channels sends for: their names, and whether they're still members. */
interface ChannelPeople {
  /** The workspace's owner, whom a channel with no known person sends for. */
  owner: string | null;
  people: Map<string, { name: string; member: boolean }>;
}

async function channelPeople(
  db: Db,
  workspaceId: string,
  rows: readonly Pick<ChannelRow, "sends_for">[],
): Promise<ChannelPeople> {
  const owner = rows.some((row) => row.sends_for === null)
    ? await workspaceOwner(db, workspaceId)
    : null;
  const ids = [...rows.map((row) => row.sends_for), owner].filter((id) => id !== null);
  return { owner, people: await personFacts(db, workspaceId, ids as string[]) };
}

/** Who a channel sends for, as this person reads it (spec 32.28f). */
function sendsForOf(
  row: Pick<ChannelRow, "sends_for">,
  actor: WorkspaceActor,
  found: ChannelPeople,
): ChannelSendsFor {
  const id = row.sends_for ?? found.owner;
  if (!id) return { you: false, name: null, left: false };
  const person = found.people.get(id);
  return {
    you: id === actor.personId,
    name: person?.name ?? null,
    // Only a known person can leave: a channel with none sends for the owners (32.23a).
    left: row.sends_for !== null && person?.member !== true,
  };
}

function view(
  services: ControlServices,
  actor: WorkspaceActor,
  row: ChannelRow,
  found: ChannelPeople,
): ChannelView {
  const opened = openSecrets(services, row);
  const secrets: ChannelView["secrets"] = {};
  for (const field of CHANNEL_TYPE_INFO[row.type].fields) {
    if (!field.secret) continue;
    const value = opened.ok ? opened.secrets[field.key] : undefined;
    const saved =
      value !== undefined && !(Array.isArray(value) && value.length === 0) && value !== "";
    secrets[field.key] = {
      saved: opened.ok ? saved : Boolean(row.secrets_sealed),
      hint:
        saved && field.secretUrl && typeof value === "string"
          ? maskedUrl(value)
          : saved && field.kind === "headers" && Array.isArray(value)
            ? `${value.length} saved`
            : null,
    };
  }
  const events = (row.events ?? []).filter((event): event is NotificationEvent =>
    (NOTIFICATION_EVENTS as readonly string[]).includes(event),
  );
  const sendsFor = sendsForOf(row, actor, found);
  // A channel whose person left says so by `sendsFor`; the reason 1.1.0 stored for it is no
  // delivery failure.
  const failure =
    row.last_failure && row.last_failure !== PERSON_LEFT_REASON ? row.last_failure : null;
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    typeLabel: CHANNEL_TYPE_INFO[row.type].label,
    events,
    eventsText: eventsText(events),
    settings: shownSettings(row),
    secrets,
    readable: opened.ok,
    lastDeliveryAt: row.last_delivery_at ? new Date(row.last_delivery_at).toISOString() : null,
    lastFailure: failure ? lastFailureText(failure) : null,
    lastFailureAt:
      failure && row.last_failure_at ? new Date(row.last_failure_at).toISOString() : null,
    sendsFor,
    canTakeOver: sendsFor.left && actor.access.can("channel.manage", channelTarget(row.id)),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function allowedEvents(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<NotificationEvent[]> {
  const first = await firstWorkspaceId(services.db);
  return NOTIFICATION_EVENTS.filter(
    (event) => event !== "nearzero.restart" || first === actor.workspace.id,
  );
}

async function requireChannels(actor: WorkspaceActor): Promise<void> {
  await actor.access.require("notifications.manage");
}

export async function listChannels(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<ChannelList> {
  await requireChannels(actor);
  // Only the channels the person was given (32.13).
  const rows = (
    await services.db
      .selectFrom("notification_channel")
      .selectAll()
      .where("workspace_id", "=", actor.workspace.id)
      .orderBy(sql`lower(name)`)
      .execute()
  ).filter((row) => actor.access.can("channel.see", channelTarget(row.id)));
  const found = await channelPeople(services.db, actor.workspace.id, rows);
  return {
    channels: rows.map((row) => view(services, actor, row, found)),
    total: rows.length,
    can: { create: true, update: true, delete: true },
    events: await allowedEvents(services, actor),
  };
}

/**
 * A channel's version as read: when it last changed, to the microsecond (a JavaScript Date keeps
 * only milliseconds), so a save can apply only to the channel it was worked out from (32.29c).
 */
const VERSION = sql<string>`(extract(epoch from updated_at) * 1000000)::bigint::text`;

async function channelFor(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<ChannelRow & { version: string }> {
  if (!isOurId(id)) throw new AppError("not_found", NOTIFICATION_MESSAGES.notFound);
  const row = await services.db
    .selectFrom("notification_channel")
    .selectAll()
    .select(VERSION.as("version"))
    .where("id", "=", id)
    .where("workspace_id", "=", actor.workspace.id)
    .executeTakeFirst();
  if (!row) throw new AppError("not_found", NOTIFICATION_MESSAGES.notFound);
  // One they weren't given is "not found" like one that doesn't exist (32.13).
  actor.access.check("channel.manage", channelTarget(row.id), NOTIFICATION_MESSAGES.notFound);
  return row;
}

export async function getChannel(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<ChannelView> {
  const row = await channelFor(services, actor, id);
  return view(services, actor, row, await channelPeople(services.db, actor.workspace.id, [row]));
}

function refuse(problems: Record<string, string>): void {
  const keys = Object.keys(problems);
  if (keys.length === 0) return;
  const fields: Record<string, string> = {};
  for (const key of keys) fields[`fields.${key}`] = problems[key] as string;
  throw new AppError("invalid_request", problems[keys[0] as string] as string, { fields });
}

async function checkEvents(
  services: ControlServices,
  actor: WorkspaceActor,
  events: NotificationEvent[],
) {
  const allowed = await allowedEvents(services, actor);
  if (events.some((event) => !allowed.includes(event))) {
    throw new AppError("invalid_request", NOTIFICATION_MESSAGES.restartOnlyFirst, {
      fields: { events: NOTIFICATION_MESSAGES.restartOnlyFirst },
    });
  }
  return [...new Set(events)];
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string })?.code === "23505";
}

/** A channel pointed at a private or internal address is for instance administrators (B1-20). */
async function refuseInternal(
  services: ControlServices,
  actor: WorkspaceActor,
  type: ChannelType,
  checked: { settings: Record<string, ChannelValue>; secrets: Record<string, ChannelValue> },
): Promise<void> {
  const problem = await checkDestinations(
    transportOf(services),
    type,
    checked.settings,
    checked.secrets,
    { allowInternal: actor.isInstanceAdmin },
  );
  if (!problem) return;
  const field = CHANNEL_TYPE_INFO[type].fields.find(
    (item) => item.kind === "url" || (type === "email" && item.key === "host"),
  );
  throw new AppError("invalid_request", problem, {
    fields: field ? { [`fields.${field.key}`]: problem } : {},
  });
}

export async function createChannel(
  services: ControlServices,
  actor: WorkspaceActor,
  input: CreateChannelRequest,
): Promise<ChannelView> {
  await requireChannels(actor);
  const request = check(createChannelRequestSchema, input);
  const checked = checkChannel(request.type, request.fields);
  refuse(checked.problems);
  await refuseInternal(services, actor, request.type, checked);
  const events = await checkEvents(services, actor, request.events);
  const id = crypto.randomUUID();
  try {
    await services.db
      .insertInto("notification_channel")
      .values({
        id,
        workspace_id: actor.workspace.id,
        name: request.name,
        type: request.type,
        settings: JSON.stringify(checked.settings),
        secrets_sealed:
          Object.keys(checked.secrets).length > 0
            ? services.secrets.seal(JSON.stringify(checked.secrets), context(id))
            : null,
        events,
        created_by: actor.personId,
        // It sends what its creator may see (spec 32.23a).
        sends_for: actor.personId,
        internal_allowed: actor.isInstanceAdmin,
      })
      .execute();
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError("conflict", NOTIFICATION_MESSAGES.nameTaken, {
        fields: { name: NOTIFICATION_MESSAGES.nameTaken },
      });
    }
    throw error;
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "notification-channel.created",
    workspaceId: actor.workspace.id,
    target: { kind: "notification_channel", id },
    details: { name: request.name, type: request.type, events },
  });
  // A member who adds a channel has it (32.13).
  if (await grantToCreator(services.db, actor, [channelTarget(id)])) {
    await refreshAccess(services, actor);
  }
  return getChannel(services, actor, id);
}

export async function updateChannel(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  input: UpdateChannelRequest,
): Promise<ChannelView> {
  const row = await channelFor(services, actor, id);
  const request = check(updateChannelRequestSchema, input);
  const patch: Record<string, unknown> = {};
  let repointed = false;
  if (request.fields !== undefined) {
    const opened = openSecrets(services, row);
    const saved = {
      settings: (row.settings ?? {}) as Record<string, ChannelValue>,
      secrets: opened.ok ? opened.secrets : {},
    };
    const checked = checkChannel(row.type, request.fields, saved);
    refuse(checked.problems);
    // Only a real change of where it sends repoints it (spec 32.28f). That makes this person the
    // channel's, so it then sends only what they may see (32.23a); it starts with a clean slate,
    // and may reach private and internal addresses only when an instance administrator set it
    // (B1-20). A save that leaves where it sends as it was keeps all three.
    repointed = setsWhereItSends(row.type, saved, checked);
    if (repointed) {
      await refuseInternal(services, actor, row.type, checked);
      patch.last_failure = null;
      patch.last_failure_at = null;
      patch.internal_allowed = actor.isInstanceAdmin;
      patch.sends_for = actor.personId;
    }
    patch.settings = JSON.stringify(checked.settings);
    patch.secrets_sealed =
      Object.keys(checked.secrets).length > 0
        ? services.secrets.seal(JSON.stringify(checked.secrets), context(row.id))
        : null;
  }
  // Its name and events never change its person, whoever changes them (32.28f): the place it
  // sends to stays its person's, and gets only what they may see.
  if (request.events !== undefined)
    patch.events = await checkEvents(services, actor, request.events);
  if (request.name !== undefined) patch.name = request.name;
  // Everything above was worked out from the channel as read. It applies only to that channel:
  // a save in between (a repoint, a Take over) would otherwise mix with it, such as its new
  // person with its old address (spec 32.29c).
  let saved: bigint;
  try {
    const result = await services.db
      .updateTable("notification_channel")
      .set({ ...patch, updated_at: sql<Date>`now()` })
      .where("id", "=", row.id)
      .where(VERSION, "=", row.version)
      .executeTakeFirst();
    saved = result.numUpdatedRows;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError("conflict", NOTIFICATION_MESSAGES.nameTaken, {
        fields: { name: NOTIFICATION_MESSAGES.nameTaken },
      });
    }
    throw error;
  }
  if (saved === 0n) {
    // Deleted meanwhile: "not found", as for any channel that isn't there.
    await channelFor(services, actor, row.id);
    throw new AppError("conflict", NOTIFICATION_MESSAGES.changedWhileEditing);
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "notification-channel.updated",
    workspaceId: actor.workspace.id,
    target: { kind: "notification_channel", id: row.id },
    details: { name: request.name ?? row.name, changed: Object.keys(request), repointed },
  });
  return getChannel(services, actor, row.id);
}

/**
 * Take over (spec 32.28f): makes the person who confirms it the channel's person, without
 * changing anything else. Only for a channel whose person left the workspace, by someone who may
 * manage it; the console asks first, as it then sends what they may see to where the other
 * person set it. When someone else took it over between the read and the write (two managers
 * clicking at once), nothing changes, nothing is recorded, and the answer is 409 "<name> already
 * took this over." with whoever has it now (spec 32.29c): a member of this workspace, whose name
 * the channel's view shows anyone who may manage it.
 */
export async function takeOverChannel(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<ChannelView> {
  const row = await channelFor(services, actor, id);
  const found = await channelPeople(services.db, actor.workspace.id, [row]);
  const before = sendsForOf(row, actor, found);
  if (!before.left) throw new AppError("conflict", NOTIFICATION_MESSAGES.personStillHere);
  const taken = await services.db
    .updateTable("notification_channel")
    .set({
      sends_for: actor.personId,
      // The reason 1.1.0 stored for a channel whose person left isn't a delivery failure.
      ...(row.last_failure === PERSON_LEFT_REASON
        ? { last_failure: null, last_failure_at: null }
        : {}),
      updated_at: sql<Date>`now()`,
    })
    .where("id", "=", row.id)
    .where("sends_for", "=", row.sends_for as string)
    .executeTakeFirst();
  if (Number(taken.numUpdatedRows) === 0) {
    const now = await channelFor(services, actor, row.id);
    const after = sendsForOf(
      now,
      actor,
      await channelPeople(services.db, actor.workspace.id, [now]),
    );
    // Their own second click, sent at once with the first: it's theirs, as asked.
    if (after.you) return getChannel(services, actor, row.id);
    throw new AppError("conflict", alreadyTakenOverText(after.name ?? "Someone else"));
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "notification-channel.taken-over",
    workspaceId: actor.workspace.id,
    target: { kind: "notification_channel", id: row.id },
    details: { name: row.name, from: before.name },
  });
  return getChannel(services, actor, row.id);
}

export async function deleteChannel(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<void> {
  const row = await channelFor(services, actor, id);
  await services.db.deleteFrom("notification_channel").where("id", "=", row.id).execute();
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "notification-channel.deleted",
    workspaceId: actor.workspace.id,
    target: { kind: "notification_channel", id: row.id },
    details: { name: row.name, type: row.type },
  });
}

/** "Test notification": checks the fields and sends a test (spec 15.2). */
export async function testChannel(
  services: ControlServices,
  actor: WorkspaceActor,
  input: TestChannelRequest & { name?: string },
): Promise<{ ok: boolean; message: string }> {
  await requireChannels(actor);
  const request = check(testChannelRequestSchema, input);
  let saved: Parameters<typeof checkChannel>[2] = null;
  let name = typeof input.name === "string" ? input.name : "";
  if (request.channelId) {
    const row = await channelFor(services, actor, request.channelId);
    if (row.type !== request.type) {
      throw new AppError(
        "invalid_request",
        "A channel's type can't change. Add a new channel instead.",
      );
    }
    const opened = openSecrets(services, row);
    saved = {
      settings: (row.settings ?? {}) as Record<string, ChannelValue>,
      secrets: opened.ok ? opened.secrets : {},
    };
    name ||= row.name;
  }
  const checked = checkChannel(request.type, request.fields, saved);
  refuse(checked.problems);
  // Claimed before anything is sent; over the limit nothing is (spec 32.28f).
  const limited = await claimTestMessages(
    services.db,
    actor.personId,
    testMessages(request.type, checked.settings),
  );
  if (limited) return { ok: false, message: limited };
  try {
    await deliver(
      transportOf(services),
      request.type,
      checked.settings,
      checked.secrets,
      testMessage(name),
      {
        // Only instance administrators reach private and internal addresses (B1-20).
        allowInternal: actor.isInstanceAdmin,
        // An email channel on the workspace's email settings (spec 32.23a, 32.7).
        workspaceMail: () => workspaceRoute(services, actor.workspace.id),
      },
    );
    return { ok: true, message: testSentText(request.type) };
  } catch (error) {
    const reason = error instanceof DeliveryError ? error.message : "the message couldn't be sent";
    return { ok: false, message: testFailedText(reason) };
  }
}
