import { AppError, deviceText } from "@nearzero/shared";
import { sql } from "kysely";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { type Actor, auditActor } from "../http/actor.ts";
import type { ControlServices } from "../services.ts";
import { endOtherSessions } from "./sessions.ts";

/** Profile's "Where you're signed in" (spec 49.3): the account's sessions, and ending them. */

export interface SessionListItem {
  id: string;
  /** The session making the request. */
  current: boolean;
  /** "Chrome on macOS", or "Unknown browser". */
  device: string;
  address: string | null;
  /** "Password", or the single sign-on connection's name. */
  signedInWith: string;
  createdAt: string;
  lastUsedAt: string;
}

export async function listSessions(db: Db, actor: Actor): Promise<SessionListItem[]> {
  const rows = await db
    .selectFrom("person_session as s")
    .leftJoin("sso_connection as c", "c.id", "s.sso_connection_id")
    .select([
      "s.id",
      "s.user_agent",
      "s.client_address",
      "s.signed_in_with",
      "s.created_at",
      "s.last_used_at",
      "c.name as connection_name",
    ])
    .where("s.person_id", "=", actor.personId)
    .where("s.expires_at", ">", sql<Date>`now()`)
    .orderBy("s.last_used_at", "desc")
    .orderBy("s.created_at", "desc")
    .execute();
  return rows
    .map((row) => ({
      id: row.id,
      current: row.id === actor.sessionId,
      device: deviceText(row.user_agent ?? "") || "Unknown browser",
      address: row.client_address,
      signedInWith:
        row.signed_in_with === "sso" ? (row.connection_name ?? "Single sign-on") : "Password",
      createdAt: row.created_at.toISOString(),
      lastUsedAt: row.last_used_at.toISOString(),
    }))
    .sort((a, b) => Number(b.current) - Number(a.current));
}

/** Signs one other session of the person's own account out. */
export async function endOwnSession(
  services: ControlServices,
  actor: Actor,
  sessionId: string,
): Promise<void> {
  if (sessionId === actor.sessionId) {
    throw new AppError("conflict", "This is the session you're using. Use Log out to end it.");
  }
  const ended = await services.db
    .deleteFrom("person_session")
    .where(sql<boolean>`id::text = ${sessionId}`)
    .where("person_id", "=", actor.personId)
    .returning(["user_agent"])
    .executeTakeFirst();
  // Already gone is what the person wanted.
  if (!ended) return;
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "auth.session-ended",
    target: { kind: "person", id: actor.personId },
    details: { device: deviceText(ended.user_agent ?? "") || "Unknown browser" },
  });
}

export async function endOwnOtherSessions(
  services: ControlServices,
  actor: Actor,
): Promise<number> {
  const ended = await endOtherSessions(services.db, actor.personId, actor.sessionId);
  if (ended > 0) {
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "auth.session-ended",
      target: { kind: "person", id: actor.personId },
      details: { all: true, sessions: ended },
    });
  }
  return ended;
}
