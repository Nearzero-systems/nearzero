import { AppError, SESSION_COOKIE, SESSION_DAYS } from "@nearzero/shared";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { sql } from "kysely";
import type { Db } from "../db/database.ts";
import type { SignInMethod } from "../db/schema.ts";
import { clientInfo } from "../http/client.ts";
import type { AppEnv } from "../http/context.ts";
import { hashToken, randomToken } from "../security/tokens.ts";
import type { ControlServices } from "../services.ts";

/**
 * Sessions (spec 04 4.1): an opaque random token in an HttpOnly, SameSite=Lax cookie that is
 * Secure only when the browser reached the console over HTTPS (spec 21.9). The database keeps
 * only the token's hash. A session ends after 7 days without activity, or the time an
 * administrator chose (spec 49.2), and is renewed on use. It remembers how it began, because a
 * workspace can ask for single sign-on (spec 49.4).
 */

const DEFAULT_IDLE_HOURS = SESSION_DAYS * 24;
/** When a session used now ends, by the install's setting. */
const NEXT_EXPIRY = sql<Date>`now() + make_interval(hours => coalesce((select session_idle_hours from install_state), ${DEFAULT_IDLE_HOURS})::integer)`;

export async function sessionIdleHours(db: Db): Promise<number> {
  const row = await db.selectFrom("install_state").select("session_idle_hours").executeTakeFirst();
  return row?.session_idle_hours ?? DEFAULT_IDLE_HOURS;
}
/** A session is renewed at most this often, so every request doesn't write. */
const RENEW_EVERY_SECONDS = 10 * 60;

export interface SessionContext {
  id: string;
  personId: string;
  activeWorkspaceId: string | null;
  signedInWith: SignInMethod;
  /** The single sign-on connection it came through, while that connection exists. */
  ssoConnectionId: string | null;
}

export interface NewSession {
  personId: string;
  clientAddress: string;
  userAgent: string | null;
  activeWorkspaceId?: string | null;
  /** Set when the session began at an identity provider. */
  ssoConnectionId?: string;
}

export async function createSession(
  db: Db,
  input: NewSession,
): Promise<{ id: string; token: string }> {
  const token = randomToken(32);
  const row = await db
    .insertInto("person_session")
    .values({
      person_id: input.personId,
      token_hash: hashToken(token),
      active_workspace_id: input.activeWorkspaceId ?? null,
      client_address: input.clientAddress,
      user_agent: input.userAgent?.slice(0, 400) ?? null,
      expires_at: NEXT_EXPIRY,
      signed_in_with: input.ssoConnectionId ? "sso" : "password",
      sso_connection_id: input.ssoConnectionId ?? null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { id: row.id, token };
}

export async function setSessionCookie(
  c: Context<AppEnv>,
  db: Db,
  token: string,
  secure: boolean,
): Promise<void> {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure,
    maxAge: (await sessionIdleHours(db)) * 60 * 60,
  });
}

export function clearSessionCookie(c: Context<AppEnv>, secure: boolean): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure, httpOnly: true, sameSite: "Lax" });
}

/** Reads the session cookie on every request; renews a live session, forgets a dead one. */
export function sessionMiddleware(services: ControlServices): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set("session", undefined);
    const token = getCookie(c, SESSION_COOKIE);
    if (token && token.length <= 128) {
      const row = await services.db
        .selectFrom("person_session")
        .select([
          "id",
          "person_id",
          "active_workspace_id",
          "signed_in_with",
          "sso_connection_id",
          sql<boolean>`last_used_at < now() - make_interval(secs => ${RENEW_EVERY_SECONDS}::double precision)`.as(
            "due_for_renewal",
          ),
        ])
        .where("token_hash", "=", hashToken(token))
        .where("expires_at", ">", sql<Date>`now()`)
        .executeTakeFirst();
      const secure = clientInfo(c, services.trustedProxies).secure;
      if (row) {
        c.set("session", {
          id: row.id,
          personId: row.person_id,
          activeWorkspaceId: row.active_workspace_id,
          signedInWith: row.signed_in_with,
          ssoConnectionId: row.sso_connection_id,
        });
        if (row.due_for_renewal) {
          await services.db
            .updateTable("person_session")
            .set({
              last_used_at: sql<Date>`now()`,
              expires_at: NEXT_EXPIRY,
            })
            .where("id", "=", row.id)
            .execute();
          await setSessionCookie(c, services.db, token, secure);
        }
      } else {
        clearSessionCookie(c, secure);
      }
    }
    await next();
  };
}

/** The signed-in person's session, or a refusal that tells them to sign in. */
export function requireSession(c: Context<AppEnv>): SessionContext {
  const session = c.get("session");
  if (!session) {
    throw new AppError("unauthenticated", "Your session has ended. Sign in again to continue.");
  }
  return session;
}

export async function endSession(db: Db, sessionId: string): Promise<void> {
  await db.deleteFrom("person_session").where("id", "=", sessionId).execute();
}

/** Signs out every session of an account except, optionally, the one making the change. */
export async function endOtherSessions(
  db: Db,
  personId: string,
  keepSessionId: string | null,
): Promise<number> {
  let query = db.deleteFrom("person_session").where("person_id", "=", personId);
  if (keepSessionId) query = query.where("id", "!=", keepSessionId);
  const result = await query.executeTakeFirst();
  return Number(result.numDeletedRows);
}
