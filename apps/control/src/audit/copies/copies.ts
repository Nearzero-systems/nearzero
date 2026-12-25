import {
  AppError,
  AUDIT_COPY_FOLDER,
  AUDIT_COPY_KIND_LABELS,
  AUDIT_COPY_KINDS,
  AUDIT_COPY_LIMIT,
  AUDIT_COPY_MESSAGES,
  type AuditCopyKind,
  auditCopyFolder,
  auditCopyFolderProblem,
  auditCopyHeader,
  auditCopyHeaderProblem,
  auditCopyNameProblem,
  auditCopyUrlProblem,
  DESTINATION_MESSAGES,
  PROVIDER_PRESETS,
} from "@nearzero/shared";
import { type Selectable, sql } from "kysely";
import { z } from "zod";
import { destinationChoices, loadDestination } from "../../backups/destinations.ts";
import { auditActor, type WorkspaceActor } from "../../http/actor.ts";
import { displayName } from "../../identity/names.ts";
import { isOurId } from "../../projects/objects.ts";
import { checkOutboundHost, OutboundRefused } from "../../security/outbound.ts";
import { randomToken } from "../../security/tokens.ts";
import type { ControlServices } from "../../services.ts";
import { recordAudit } from "../audit.ts";
import { AUDIT_AREAS, auditTitle } from "../events.ts";
import type { AuditEntry } from "../log.ts";
import { CopyFailure, type CopyTarget, sendTest, transportOf } from "./send.ts";
import type { AuditCopyTable } from "./tables.ts";
import { wakeAuditCopies } from "./wake.ts";
import "./tables.ts";

/**
 * Copies of the audit log (spec 52): the list a workspace's owners and admins see, and adding,
 * changing, testing and removing one, for the people who may change how long events are kept.
 * Signing secrets and extra headers are sealed (spec 23.4) and never read back.
 */

export type CopyRow = Selectable<AuditCopyTable>;

export interface AuditCopyView {
  id: string;
  kind: AuditCopyKind;
  name: string;
  /** Storage: where the files go. The destination is null once it can't be found. */
  destination: { id: string; name: string; bucket: string; providerLabel: string } | null;
  folder: string | null;
  /** Webhook: the address, and whether an extra header is saved (never the header). */
  url: string | null;
  hasHeader: boolean;
  /** "Offsite backups, in audit-log" or "logs.example.com". */
  where: string;
  eventsSent: number;
  lastSentAt: string | null;
  /** What went wrong on the last try, and since when it has been failing. */
  error: { message: string; since: string } | null;
  createdAt: string;
}

export interface AuditCopiesView {
  copies: AuditCopyView[];
  can: { change: boolean };
  /** Backup destinations a storage copy can go to, for people who can change copies. */
  destinations: { id: string; name: string; bucket: string; providerLabel: string }[];
  limit: number;
}

const secretContext = (workspaceId: string, id: string) =>
  `workspace:${workspaceId}:audit-copy:${id}:secret`;
const headerContext = (workspaceId: string, id: string) =>
  `workspace:${workspaceId}:audit-copy:${id}:header`;

const ruled = (problem: (value: string) => string | null, missing: string) =>
  z.string({ error: missing }).transform((value, context) => {
    const issue = problem(value);
    if (issue) {
      context.addIssue({ code: "custom", message: issue });
      return z.NEVER;
    }
    return value.trim();
  });

const nameField = ruled(auditCopyNameProblem, "Enter a name for this copy.");
const folderField = ruled(auditCopyFolderProblem, "Send the folder as text.").transform(
  auditCopyFolder,
);
const urlField = ruled(auditCopyUrlProblem, "Enter the address events are sent to.");
const headerField = ruled(auditCopyHeaderProblem, "Send the header as text.");
const destinationField = z
  .string({ error: "Pick a destination." })
  .refine(isOurId, { error: "Pick a destination." });

export const addCopySchema = z.discriminatedUnion(
  "kind",
  [
    z.object({
      kind: z.literal("storage"),
      name: nameField,
      destinationId: destinationField,
      folder: folderField.default(AUDIT_COPY_FOLDER),
    }),
    z.object({
      kind: z.literal("webhook"),
      name: nameField,
      url: urlField,
      header: headerField.optional(),
    }),
  ],
  { error: `Send kind as ${AUDIT_COPY_KINDS.join(" or ")}.` },
);
export type AddCopyInput = z.output<typeof addCopySchema>;

/** What is left out stays as it is. An empty header keeps the saved one; null removes it. */
export const changeCopySchema = z.object({
  name: nameField.optional(),
  destinationId: destinationField.optional(),
  folder: folderField.optional(),
  url: urlField.optional(),
  header: headerField.nullable().optional(),
});
export type ChangeCopyInput = z.output<typeof changeCopySchema>;

function duplicate(error: unknown): boolean {
  return (
    (error as { code?: string }).code === "23505" &&
    String((error as { constraint?: string }).constraint ?? "").includes("name")
  );
}

function duplicateName(name: string): AppError {
  const message = `A copy named ${name} already exists. Use another name.`;
  return new AppError("conflict", message, { fields: { name: message } });
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "the address";
  }
};

/** Everyone who reads the audit log sees its copies; changing them is for fewer people (52.5). */
async function requireChange(actor: WorkspaceActor): Promise<void> {
  await actor.access.require("audit.see");
  await actor.access.require("install-security.manage");
}

type Destinations = Map<string, { id: string; name: string; bucket: string; provider: string }>;

async function destinationsOf(
  services: ControlServices,
  workspaceId: string,
  rows: readonly CopyRow[],
): Promise<Destinations> {
  const ids = rows.flatMap((row) => (row.destination_id ? [row.destination_id] : []));
  if (ids.length === 0) return new Map();
  const found = await services.db
    .selectFrom("backup_destination")
    .select(["id", "name", "bucket", "provider"])
    .where("workspace_id", "=", workspaceId)
    .where("id", "in", ids)
    .execute();
  return new Map(found.map((row) => [row.id, row]));
}

function viewOf(row: CopyRow, destinations: Destinations): AuditCopyView {
  const destination = row.destination_id ? destinations.get(row.destination_id) : undefined;
  const where =
    row.kind === "webhook"
      ? hostOf(row.url ?? "")
      : destination
        ? `${destination.name}${row.folder ? `, in ${row.folder}` : ""}`
        : "A destination that was deleted";
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    destination: destination
      ? {
          id: destination.id,
          name: destination.name,
          bucket: destination.bucket,
          providerLabel:
            PROVIDER_PRESETS[destination.provider as keyof typeof PROVIDER_PRESETS]?.label ??
            destination.provider,
        }
      : null,
    folder: row.kind === "storage" ? (row.folder ?? "") : null,
    url: row.url,
    hasHeader: row.header_sealed !== null,
    where,
    eventsSent: Number(row.events_sent),
    lastSentAt: row.last_sent_at ? row.last_sent_at.toISOString() : null,
    error:
      row.failures > 0 && row.last_error
        ? {
            message: row.last_error,
            since: (row.failing_since ?? row.updated_at).toISOString(),
          }
        : null,
    createdAt: row.created_at.toISOString(),
  };
}

async function rowsOf(services: ControlServices, workspaceId: string): Promise<CopyRow[]> {
  return services.db
    .selectFrom("audit_copy")
    .selectAll()
    .where("workspace_id", "=", workspaceId)
    .orderBy("created_at")
    .orderBy("id")
    .execute();
}

async function rowOf(services: ControlServices, workspaceId: string, id: string): Promise<CopyRow> {
  const row = isOurId(id)
    ? await services.db
        .selectFrom("audit_copy")
        .selectAll()
        .where("id", "=", id)
        .where("workspace_id", "=", workspaceId)
        .executeTakeFirst()
    : undefined;
  if (!row) throw new AppError("not_found", AUDIT_COPY_MESSAGES.notFound);
  return row;
}

async function one(services: ControlServices, row: CopyRow): Promise<AuditCopyView> {
  return viewOf(row, await destinationsOf(services, row.workspace_id, [row]));
}

export async function listCopies(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<AuditCopiesView> {
  await actor.access.require("audit.see");
  const change = actor.access.can("install-security.manage");
  const rows = await rowsOf(services, actor.workspace.id);
  const destinations = await destinationsOf(services, actor.workspace.id, rows);
  return {
    copies: rows.map((row) => viewOf(row, destinations)),
    can: { change },
    destinations: change ? await destinationChoices(services, actor) : [],
    limit: AUDIT_COPY_LIMIT,
  };
}

/** The destination a storage copy may go to: one of the workspace's that the person can see. */
async function pickedDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<{ id: string; name: string; endpoint: string }> {
  const row = await services.db
    .selectFrom("backup_destination")
    .select(["id", "name", "endpoint"])
    .where("id", "=", id)
    .where("workspace_id", "=", actor.workspace.id)
    .executeTakeFirst();
  if (!row || !actor.access.can("destination.see", { kind: "backup_destination", id })) {
    const message = "That destination doesn't exist any more. Pick another one.";
    throw new AppError("invalid_request", message, { fields: { destinationId: message } });
  }
  return row;
}

/** Refuses an address on a private network to anyone who may not send there (B1-20). */
async function checkAddress(
  services: ControlServices,
  actor: WorkspaceActor,
  url: string,
): Promise<void> {
  try {
    await checkOutboundHost(hostOf(url), services.resolveHost, actor.isInstanceAdmin);
  } catch (error) {
    // A name that doesn't resolve right now is let through: the send checks it again.
    if (!(error instanceof OutboundRefused) || error.kind !== "internal") return;
    const message = `${hostOf(url)} is a private or internal address. Only an administrator of this server can send audit events there.`;
    throw new AppError("invalid_request", message, { fields: { url: message } });
  }
}

export async function addCopy(
  services: ControlServices,
  actor: WorkspaceActor,
  input: AddCopyInput,
): Promise<{ copy: AuditCopyView; secret: string | null; message: string }> {
  await requireChange(actor);
  const workspaceId = actor.workspace.id;
  const existing = await rowsOf(services, workspaceId);
  if (existing.length >= AUDIT_COPY_LIMIT) {
    throw new AppError("conflict", AUDIT_COPY_MESSAGES.limit);
  }
  const id = crypto.randomUUID();
  const shared = {
    id,
    workspace_id: workspaceId,
    name: input.name,
    internal_allowed: actor.isInstanceAdmin,
    install_events: actor.isInstanceAdmin && actor.workspace.first,
    created_by: actor.personId,
  };
  let secret: string | null = null;
  let values: Parameters<ReturnType<typeof services.db.insertInto<"audit_copy">>["values"]>[0];
  let to: string;
  if (input.kind === "storage") {
    const destination = await pickedDestination(services, actor, input.destinationId);
    values = {
      ...shared,
      kind: "storage",
      destination_id: destination.id,
      folder: input.folder,
      endpoint_seen: destination.endpoint,
    };
    to = `${destination.name}${input.folder ? `, in ${input.folder}` : ""}`;
  } else {
    await checkAddress(services, actor, input.url);
    secret = `nzas_${randomToken(32)}`;
    values = {
      ...shared,
      kind: "webhook",
      url: input.url,
      secret_sealed: services.secrets.seal(secret, secretContext(workspaceId, id)),
      header_sealed: input.header
        ? services.secrets.seal(input.header, headerContext(workspaceId, id))
        : null,
    };
    to = hostOf(input.url);
  }
  let row: CopyRow;
  try {
    row = await services.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto("audit_copy")
        .values(values)
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordAudit(trx, services.log, auditActor(actor), {
        action: "audit-copy.added",
        workspaceId,
        target: { kind: "audit_copy", id },
        details: { name: input.name, sentTo: AUDIT_COPY_KIND_LABELS[input.kind], where: to },
      });
      return inserted;
    });
  } catch (error) {
    if (duplicate(error)) throw duplicateName(input.name);
    throw error;
  }
  await wakeAuditCopies(services.db);
  return { copy: await one(services, row), secret, message: "Copy added" };
}

export async function changeCopy(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  input: ChangeCopyInput,
): Promise<{ copy: AuditCopyView; message: string }> {
  await requireChange(actor);
  const workspaceId = actor.workspace.id;
  const current = await rowOf(services, workspaceId, id);
  const set: Record<string, unknown> = {};
  const changed: string[] = [];
  if (input.name !== undefined && input.name !== current.name) {
    set.name = input.name;
    changed.push("name");
  }
  if (current.kind === "storage") {
    if (input.url !== undefined || input.header !== undefined) {
      throw new AppError("invalid_request", "A storage copy has no address or header.");
    }
    const destinationId = input.destinationId ?? current.destination_id;
    if (destinationId) {
      const destination = await pickedDestination(services, actor, destinationId);
      if (destination.id !== current.destination_id) {
        set.destination_id = destination.id;
        changed.push("destination");
      }
      // Saving again lets the copy reach where the destination points now (52.3).
      set.endpoint_seen = destination.endpoint;
    }
    if (input.folder !== undefined && input.folder !== (current.folder ?? "")) {
      set.folder = input.folder;
      changed.push("folder");
    }
  } else {
    if (input.destinationId !== undefined || input.folder !== undefined) {
      throw new AppError("invalid_request", "A webhook copy has no destination or folder.");
    }
    if (input.url !== undefined && input.url !== current.url) {
      await checkAddress(services, actor, input.url);
      set.url = input.url;
      changed.push("address");
    }
    if (input.header === null && current.header_sealed !== null) {
      set.header_sealed = null;
      changed.push("extra header");
    } else if (typeof input.header === "string" && input.header !== "") {
      set.header_sealed = services.secrets.seal(input.header, headerContext(workspaceId, id));
      changed.push("extra header");
    }
  }
  set.internal_allowed = actor.isInstanceAdmin;
  set.install_events = actor.isInstanceAdmin && actor.workspace.first;
  let row: CopyRow;
  try {
    row = await services.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable("audit_copy")
        // A changed copy is tried again at once, wherever it was in its waits.
        .set({ ...set, updated_at: sql`now()`, next_attempt_at: sql`now()` })
        .where("id", "=", id)
        .where("workspace_id", "=", workspaceId)
        .returningAll()
        .executeTakeFirst();
      if (!updated) throw new AppError("not_found", AUDIT_COPY_MESSAGES.notFound);
      if (changed.length > 0) {
        await recordAudit(trx, services.log, auditActor(actor), {
          action: "audit-copy.changed",
          workspaceId,
          target: { kind: "audit_copy", id },
          details: { name: updated.name, changed },
        });
      }
      return updated;
    });
  } catch (error) {
    if (duplicate(error)) throw duplicateName(input.name ?? current.name);
    throw error;
  }
  await wakeAuditCopies(services.db);
  return { copy: await one(services, row), message: "Copy saved" };
}

export async function removeCopy(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<void> {
  await requireChange(actor);
  const workspaceId = actor.workspace.id;
  const current = await rowOf(services, workspaceId, id);
  await services.db.transaction().execute(async (trx) => {
    await trx
      .deleteFrom("audit_copy")
      .where("id", "=", id)
      .where("workspace_id", "=", workspaceId)
      .execute();
    await recordAudit(trx, services.log, auditActor(actor), {
      action: "audit-copy.removed",
      workspaceId,
      target: { kind: "audit_copy", id },
      details: { name: current.name, eventsSent: Number(current.events_sent) },
    });
  });
}

export async function newSecret(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<{ secret: string; message: string }> {
  await requireChange(actor);
  const workspaceId = actor.workspace.id;
  const current = await rowOf(services, workspaceId, id);
  if (current.kind !== "webhook") {
    throw new AppError("invalid_request", "Only a webhook copy has a signing secret.");
  }
  const secret = `nzas_${randomToken(32)}`;
  await services.db.transaction().execute(async (trx) => {
    await trx
      .updateTable("audit_copy")
      .set({
        secret_sealed: services.secrets.seal(secret, secretContext(workspaceId, id)),
        updated_at: sql`now()`,
      })
      .where("id", "=", id)
      .where("workspace_id", "=", workspaceId)
      .execute();
    await recordAudit(trx, services.log, auditActor(actor), {
      action: "audit-copy.secret-changed",
      workspaceId,
      target: { kind: "audit_copy", id },
      details: { name: current.name },
    });
  });
  return { secret, message: "New secret made" };
}

/**
 * What a copy is sent to, with its keys or its secret opened. A copy that can't be sent as it
 * is (its destination is gone, a secret can't be read any more) fails with the reason.
 */
export async function targetOf(services: ControlServices, row: CopyRow): Promise<CopyTarget> {
  if (row.kind === "storage") {
    if (!row.destination_id) {
      throw new CopyFailure("Its backup destination was deleted. Edit the copy and pick another.");
    }
    let loaded: Awaited<ReturnType<typeof loadDestination>>;
    try {
      loaded = await loadDestination(services, row.workspace_id, row.destination_id);
    } catch (error) {
      if (error instanceof AppError && error.code === "conflict") {
        throw new CopyFailure(DESTINATION_MESSAGES.keysUnreadable);
      }
      if (error instanceof AppError && error.code === "not_found") {
        throw new CopyFailure(
          "Its backup destination was deleted. Edit the copy and pick another.",
        );
      }
      throw error;
    }
    return {
      kind: "storage",
      destination: loaded.runner,
      folder: row.folder ?? "",
      // A private address is reached only where an administrator saw it (52.3): once someone
      // points the destination elsewhere, the copy is saved again first.
      allowInternal: row.internal_allowed && row.endpoint_seen === loaded.runner.endpoint,
    };
  }
  const unreadable =
    "Its signing secret can't be read any more (the install's secret changed). Make a new secret.";
  const secret = row.secret_sealed
    ? services.secrets.open(row.secret_sealed, secretContext(row.workspace_id, row.id))
    : null;
  if (!secret?.ok) throw new CopyFailure(unreadable);
  let header: { name: string; value: string } | null = null;
  if (row.header_sealed) {
    const opened = services.secrets.open(
      row.header_sealed,
      headerContext(row.workspace_id, row.id),
    );
    header = opened.ok ? auditCopyHeader(opened.value) : null;
    if (!header) {
      throw new CopyFailure(
        "Its extra header can't be read any more (the install's secret changed). Edit the copy and type it again.",
      );
    }
  }
  return {
    kind: "webhook",
    url: row.url ?? "",
    secret: secret.value,
    header,
    allowInternal: row.internal_allowed,
  };
}

export interface TestAnswer {
  ok: boolean;
  message: string;
}

/** Sends one line now and says whether it arrived (52.4). The line says it is a test. */
export async function testCopy(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<TestAnswer> {
  await requireChange(actor);
  const workspaceId = actor.workspace.id;
  const row = await rowOf(services, workspaceId, id);
  const person = await services.db
    .selectFrom("person")
    .select(["email", "first_name", "last_name"])
    .where("id", "=", actor.personId)
    .executeTakeFirst();
  const now = new Date(services.now());
  const entry: AuditEntry = {
    id: "test",
    at: now.toISOString(),
    action: "audit-copy.tested",
    title: auditTitle("audit-copy.tested"),
    summary: `Sent a test to the audit log copy ${row.name}`,
    area: "security",
    areaLabel: AUDIT_AREAS.security,
    actor: {
      kind: "person",
      personId: actor.personId,
      name: person ? displayName(person) : actor.email,
      email: actor.email,
    },
    target: { kind: "audit_copy", id: row.id, name: row.name },
    address: actor.clientAddress,
    details: [],
  };
  let answer: TestAnswer;
  try {
    const target = await targetOf(services, row);
    const file = await sendTest(transportOf(services), row.id, target, entry, now);
    answer = {
      ok: true,
      message: file
        ? `Sent. Look for ${file} in the bucket.`
        : `Sent. ${hostOf(row.url ?? "")} accepted it.`,
    };
  } catch (error) {
    if (!(error instanceof CopyFailure)) throw error;
    answer = { ok: false, message: error.message };
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "audit-copy.tested",
    workspaceId,
    target: { kind: "audit_copy", id },
    details: {
      name: row.name,
      arrived: answer.ok,
      ...(answer.ok ? {} : { reason: answer.message }),
    },
  });
  if (answer.ok && row.failures > 0) {
    // What works now is tried again at once, not after the rest of its wait (52.4).
    await services.db
      .updateTable("audit_copy")
      .set({ next_attempt_at: sql`now()` })
      .where("id", "=", id)
      .execute();
    await wakeAuditCopies(services.db);
  }
  return answer;
}
