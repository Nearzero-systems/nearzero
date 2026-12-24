import {
  AppError,
  isEmailAddress,
  normalizeEmail,
  SSO_COOKIE,
  SSO_NOTE_COOKIE,
  safeLocalPath,
} from "@nearzero/shared";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { workspaceActorFor } from "../../http/actor.ts";
import { clientInfo } from "../../http/client.ts";
import type { AppEnv } from "../../http/context.ts";
import { readBody } from "../../http/validate.ts";
import { claimAttempts } from "../../identity/attempts.ts";
import { endSession, setSessionCookie } from "../../identity/sessions.ts";
import type { ControlServices } from "../../services.ts";
import {
  type ConnectionRow,
  connectionSchema,
  findConnection,
  removeConnection,
  requireConnection,
  requireSignInAddress,
  samlProvider,
  saveConnection,
  setConnectionEnabled,
  setSsoRequired,
  signInAddress,
  ssoView,
  startUrl,
} from "./connections.ts";
import { domainOf, type SsoProblem } from "./facts.ts";
import {
  answerOidc,
  asAppError,
  beginSignOn,
  collectSaml,
  FLOW_SECONDS,
  hasOpenFlow,
  receiveSaml,
  recordProblem,
  SignOnFailed,
  type SignOnOutcome,
  SSO_START_LIMIT,
} from "./flow.ts";
import { OidcError } from "./oidc.ts";
import { serviceProviderMetadata } from "./saml.ts";

/**
 * Single sign-on over HTTP (spec 49.4): its settings for administrators, and the addresses
 * browsers and identity providers open, which always answer with a page to go to. docs/api/
 * security.md documents each.
 */

/** What the sign-in page says (spec 49.5). */
function problemText(problem: SsoProblem, connection: ConnectionRow | null): string {
  switch (problem) {
    case "expired":
      return "That sign-in took too long. Try again.";
    case "not-member":
      return `Your account isn't in ${connection?.workspaceName ?? "this workspace"} yet. Ask an owner or admin to invite you.`;
    case "domain":
      return "Your address isn't at a domain this sign-in accepts.";
    case "turned-off":
      return "Your account was turned off by your identity provider.";
    case "other-account":
      return "Your address is linked to another account at your identity provider. Ask your administrator.";
    case "full":
      return `${connection?.workspaceName ?? "This workspace"} has no place for another member. Ask an owner or admin.`;
    case "unavailable":
      return "Single sign-on isn't available right now. Try again in a minute.";
    case "off":
      return "Single sign-on is turned off.";
    default:
      return "Your identity provider didn't confirm the sign-in. Try again, or ask your administrator.";
  }
}

const requiredSchema = z.object({
  required: z.boolean({ error: "Send required as true or false." }),
});
const enabledSchema = z.object({ enabled: z.boolean({ error: "Send enabled as true or false." }) });
const findSchema = z.object({ email: z.string({ error: "Enter your work email." }).max(320) });

export function ssoRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { db } = services;

  const client = (c: Context<AppEnv>) => clientInfo(c, services.trustedProxies);
  const context = (c: Context<AppEnv>) => ({
    client: client(c),
    userAgent: c.req.header("user-agent") ?? null,
  });
  const cameThrough = (c: Context<AppEnv>) => c.get("session")?.ssoConnectionId ?? null;

  function rememberBrowser(c: Context<AppEnv>, token: string): void {
    setCookie(c, SSO_COOKIE, token, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: client(c).secure,
      maxAge: FLOW_SECONDS,
    });
  }

  /** Back to the sign-in page, with a sentence it shows once. */
  function toSignIn(c: Context<AppEnv>, message: string, next?: string | null): Response {
    setCookie(c, SSO_NOTE_COOKIE, message, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: client(c).secure,
      maxAge: 60,
    });
    const safe = safeLocalPath(next);
    return c.redirect(safe ? `/sign-in?next=${encodeURIComponent(safe)}` : "/sign-in", 303);
  }

  const securityPage = (slug: string) => `/${slug}/dashboard/settings/security#single-sign-on`;

  function stopped(c: Context<AppEnv>, error: unknown): Response {
    if (!(error instanceof SignOnFailed)) throw error;
    const { flow, problem } = error;
    if (flow?.purpose === "test") {
      return c.redirect(securityPage(flow.connection.workspaceSlug), 303);
    }
    return toSignIn(c, problemText(problem, flow?.connection ?? null), flow?.nextPath);
  }

  async function arrived(c: Context<AppEnv>, outcome: SignOnOutcome): Promise<Response> {
    if (outcome.kind === "tested") return c.redirect(securityPage(outcome.workspaceSlug), 303);
    const previous = c.get("session");
    if (previous) await endSession(db, previous.id);
    const { secure } = client(c);
    deleteCookie(c, SSO_COOKIE, { path: "/", secure });
    await setSessionCookie(c, db, outcome.token, secure);
    // "/" sends people on: an unfinished step first, then the Agent of their workspace.
    return c.redirect(safeLocalPath(outcome.nextPath) ?? "/", 303);
  }

  // ---- The sign-in page

  /** What the sign-in page offers: one button, a question for the address, or nothing. */
  app.get("/sso/options", async (c) => {
    const address = await signInAddress(services);
    const rows = address
      ? await db
          .selectFrom("sso_connection")
          .select(["id", "name"])
          .where("enabled", "=", true)
          .limit(2)
          .execute()
      : [];
    const [only] = rows;
    if (!address || !only) return c.json({ choice: "none" });
    return rows.length > 1
      ? c.json({ choice: "by-email" })
      : c.json({ choice: "one", name: only.name, url: startUrl(address, only.id) });
  });

  /** Which connection an address signs in with. Says nothing about whether it has an account. */
  app.post("/sso/find", async (c) => {
    const { email: typed } = await readBody(c, findSchema);
    const email = normalizeEmail(typed);
    if (!isEmailAddress(email)) {
      const message = "Enter your work email.";
      throw new AppError("invalid_request", message, { fields: { email: message } });
    }
    const domain = domainOf(email);
    const address = await signInAddress(services);
    const row = address
      ? await db
          .selectFrom("sso_domain as d")
          .innerJoin("sso_connection as c", "c.id", "d.connection_id")
          .select(["c.id", "c.name"])
          .where("d.domain", "=", domain)
          .where("c.enabled", "=", true)
          .executeTakeFirst()
      : undefined;
    if (!address || !row) {
      const message = `Single sign-on isn't set up for ${domain}.`;
      throw new AppError("not_found", message, { fields: { email: message } });
    }
    return c.json({
      name: row.name,
      url: `${startUrl(address, row.id)}&email=${encodeURIComponent(email)}`,
    });
  });

  app.get("/sso/start", async (c) => {
    const id = c.req.query("connection") ?? "";
    const next = safeLocalPath(c.req.query("next"));
    const [connection, address] = await Promise.all([
      findConnection(db, { id }),
      signInAddress(services),
    ]);
    if (!connection?.enabled || !address) return toSignIn(c, problemText("off", null), next);
    const subject = client(c).address;
    if (!(await claimAttempts(db, [{ limit: SSO_START_LIMIT, subject }]))) {
      return toSignIn(c, "Too many sign-ins from your network. Try again in a few minutes.", next);
    }
    const browserToken = getCookie(c, SSO_COOKIE) ?? null;
    if (c.req.query("unasked") && (await hasOpenFlow(services, connection.id, browserToken))) {
      await recordProblem(
        services,
        connection,
        context(c),
        "The response doesn't say which request it answers (no InResponseTo). Start sign-ins from Nearzero, and let your identity provider answer requests.",
      );
      return toSignIn(c, problemText("not-confirmed", connection), next);
    }
    try {
      const hint = normalizeEmail(c.req.query("email") ?? "");
      const begun = await beginSignOn(services, {
        connection,
        purpose: "sign-in",
        address,
        nextPath: next,
        loginHint: isEmailAddress(hint) ? hint : null,
        browserToken,
      });
      rememberBrowser(c, begun.browserToken);
      return c.redirect(begun.url, 303);
    } catch (error) {
      if (!(error instanceof OidcError)) throw error;
      await recordProblem(services, connection, context(c), error.message);
      return toSignIn(
        c,
        problemText(error.unavailable ? "unavailable" : "not-confirmed", connection),
        next,
      );
    }
  });

  // ---- Where providers send people back

  app.get("/sso/oidc/callback", async (c) => {
    try {
      const outcome = await answerOidc(
        services,
        {
          state: c.req.query("state") ?? null,
          code: c.req.query("code") ?? null,
          error: c.req.query("error") ?? null,
          errorDescription: c.req.query("error_description") ?? null,
          issuer: c.req.query("iss") ?? null,
          browserToken: getCookie(c, SSO_COOKIE) ?? null,
        },
        context(c),
      );
      return await arrived(c, outcome);
    } catch (error) {
      return stopped(c, error);
    }
  });

  app.get("/sso/saml/:workspaceId/metadata", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const address = await signInAddress(services);
    if (!address || !/^[0-9a-f-]{36}$/.test(workspaceId)) {
      throw new AppError("not_found", "Single sign-on isn't set up here.");
    }
    return new Response(serviceProviderMetadata(samlProvider(address, workspaceId)), {
      headers: {
        "content-type": "application/samlmetadata+xml; charset=utf-8",
        "x-content-type-options": "nosniff",
      },
    });
  });

  app.post("/sso/saml/:workspaceId/acs", async (c) => {
    try {
      const type = c.req.header("content-type") ?? "";
      const form = /^application\/x-www-form-urlencoded\b/i.test(type)
        ? new URLSearchParams(await c.req.text())
        : null;
      const arrival = await receiveSaml(
        services,
        c.req.param("workspaceId"),
        form?.get("SAMLResponse") ?? "",
        context(c),
      );
      // 303 makes the browser's next request a GET, which carries its cookies again.
      if (arrival.kind === "ticket") {
        return c.redirect(
          `${arrival.address}/api/v1/sso/saml/finish?ticket=${encodeURIComponent(arrival.ticket)}`,
          303,
        );
      }
      return c.redirect(`/api/v1/sso/start?connection=${arrival.connection.id}&unasked=1`, 303);
    } catch (error) {
      return stopped(c, error);
    }
  });

  app.get("/sso/saml/finish", async (c) => {
    try {
      const outcome = await collectSaml(
        services,
        {
          ticket: c.req.query("ticket") ?? null,
          browserToken: getCookie(c, SSO_COOKIE) ?? null,
        },
        context(c),
      );
      return await arrived(c, outcome);
    } catch (error) {
      return stopped(c, error);
    }
  });

  // ---- Settings → Sign-in & security

  app.get("/workspace/security/sso", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await ssoView(services, actor, cameThrough(c)));
  });

  app.put("/workspace/security/sso", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, connectionSchema);
    const { turnedOff } = await saveConnection(services, actor, input);
    return c.json({
      ...(await ssoView(services, actor, cameThrough(c))),
      message: turnedOff
        ? "Saved. Single sign-on is off until you test the new provider and turn it on."
        : "Saved",
    });
  });

  app.delete("/workspace/security/sso", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const removed = await removeConnection(services, actor);
    return c.json({ message: `Removed ${removed.name}` });
  });

  app.put("/workspace/security/sso/enabled", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const { enabled } = await readBody(c, enabledSchema);
    const connection = await setConnectionEnabled(services, actor, enabled);
    return c.json({
      ...(await ssoView(services, actor, cameThrough(c))),
      message: enabled
        ? `People can now sign in with ${connection.name}`
        : `Sign-in with ${connection.name} is off`,
    });
  });

  app.put("/workspace/security/sso/required", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const { required } = await readBody(c, requiredSchema);
    await setSsoRequired(services, actor, required, cameThrough(c));
    return c.json({
      ...(await ssoView(services, actor, cameThrough(c))),
      message: required
        ? `Everyone but the owner now signs in to ${actor.workspace.name} with single sign-on`
        : "Single sign-on is optional again",
    });
  });

  app.post("/workspace/security/sso/test", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const connection = await requireConnection(services, actor);
    const address = await requireSignInAddress(services);
    const begun = await beginSignOn(services, {
      connection,
      purpose: "test",
      personId: actor.personId,
      address,
      browserToken: getCookie(c, SSO_COOKIE) ?? null,
    }).catch(asAppError);
    await db
      .updateTable("sso_connection")
      .set({ test_started_at: new Date(services.now()) })
      .where("id", "=", connection.id)
      .execute();
    rememberBrowser(c, begun.browserToken);
    return c.json({ url: begun.url });
  });

  return app;
}
