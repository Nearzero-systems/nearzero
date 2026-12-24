import { AppError, unknownErrorMessage } from "@nearzero/shared";
import { type Context, Hono } from "hono";
import { sql } from "kysely";
import { recordAudit } from "../../audit/audit.ts";
import { auditActor, workspaceActorFor } from "../../http/actor.ts";
import { clientInfo } from "../../http/client.ts";
import type { AppEnv } from "../../http/context.ts";
import { hashToken, randomToken } from "../../security/tokens.ts";
import type { ControlServices } from "../../services.ts";
import {
  findConnection,
  requireConnection,
  requireSignInAddress,
  SCIM_PATH,
  signInAddress,
} from "../sso/connections.ts";
import { listOf, serviceProviderConfig, userResourceType, userSchema } from "./discovery.ts";
import { readFilter, readPage, readPatch, readUser, SCHEMAS, ScimError } from "./resource.ts";
import {
  createScimUser,
  deleteScimUser,
  listScimUsers,
  readScimUser,
  type ScimContext,
  updateScimUser,
} from "./users.ts";

/**
 * SCIM 2.0 over HTTP (spec 49.6): the addresses an identity provider calls with its token, and
 * the token's settings. docs/api/security.md documents both.
 */

const PREFIX = SCIM_PATH.replace("/api/v1", "");
const TOKEN_PREFIX = "nz_scim_";

function send(c: Context<AppEnv>, body: unknown, status: 200 | 201 = 200): Response {
  return c.body(JSON.stringify(body), status, { "content-type": "application/scim+json" });
}

async function readScimBody(c: Context<AppEnv>): Promise<unknown> {
  if (!/^application\/(scim\+)?json\b/i.test(c.req.header("content-type") ?? "")) {
    throw new ScimError(415, "Send the body as application/scim+json.");
  }
  try {
    return JSON.parse(await c.req.text());
  } catch {
    throw new ScimError(400, "The body is not valid JSON.", "invalidSyntax");
  }
}

/** The endpoints under /scim/v2, whose every answer is SCIM's. */
function protocol(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { db } = services;

  app.onError((error, c) => {
    const known = error instanceof ScimError ? error : null;
    if (!known) c.get("log").error("scim request failed", { error });
    const status = known?.status ?? 500;
    if (status === 401) c.header("www-authenticate", 'Bearer realm="Nearzero SCIM"');
    return c.body(
      JSON.stringify({
        schemas: [SCHEMAS.error],
        status: String(status),
        ...(known?.scimType ? { scimType: known.scimType } : {}),
        detail: known?.message ?? unknownErrorMessage(c.get("requestId")),
      }),
      status,
      { "content-type": "application/scim+json" },
    );
  });

  async function begin(c: Context<AppEnv>): Promise<ScimContext> {
    const token = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    const row = token
      ? await db
          .selectFrom("scim_token")
          .select(["connection_id", "last_used_at"])
          .where("token_hash", "=", hashToken(token))
          .executeTakeFirst()
      : undefined;
    const connection = row ? await findConnection(db, { id: row.connection_id }) : null;
    if (!row || !connection) {
      throw new ScimError(
        401,
        "This token isn't valid. Make a new one in Nearzero, in Settings → Sign-in & security.",
      );
    }
    if (!row.last_used_at || services.now() - row.last_used_at.getTime() > 60_000) {
      await db
        .updateTable("scim_token")
        .set({ last_used_at: sql<Date>`now()` })
        .where("connection_id", "=", connection.id)
        .execute();
    }
    const address = (await signInAddress(services)) ?? services.consoleUrl() ?? "";
    return {
      services,
      connection,
      base: `${address}${SCIM_PATH}`,
      actor: {
        kind: "system",
        label: `SCIM, ${connection.name}`,
        clientAddress: clientInfo(c, services.trustedProxies).address,
      },
    };
  }

  app.get("/ServiceProviderConfig", async (c) =>
    send(c, serviceProviderConfig((await begin(c)).base)),
  );
  app.get("/ResourceTypes", async (c) =>
    send(c, listOf([userResourceType((await begin(c)).base)])),
  );
  app.get("/ResourceTypes/User", async (c) => send(c, userResourceType((await begin(c)).base)));
  app.get("/Schemas", async (c) => send(c, listOf([userSchema((await begin(c)).base)])));
  app.get("/Schemas/:id", async (c) => {
    const { base } = await begin(c);
    if (c.req.param("id") !== SCHEMAS.user) throw new ScimError(404, "There is no such schema.");
    return send(c, userSchema(base));
  });

  app.get("/Users", async (c) => {
    const context = await begin(c);
    const page = readPage(c.req.query("startIndex"), c.req.query("count"));
    return send(c, await listScimUsers(context, readFilter(c.req.query("filter")), page));
  });
  app.post("/Users", async (c) => {
    const context = await begin(c);
    const user = await createScimUser(context, readUser(await readScimBody(c)));
    c.header("location", user.meta.location);
    return send(c, user, 201);
  });
  app.get("/Users/:id", async (c) =>
    send(c, await readScimUser(await begin(c), c.req.param("id"))),
  );
  app.put("/Users/:id", async (c) => {
    const context = await begin(c);
    const change = readUser(await readScimBody(c));
    return send(c, await updateScimUser(context, c.req.param("id"), change));
  });
  app.patch("/Users/:id", async (c) => {
    const context = await begin(c);
    const change = readPatch(await readScimBody(c));
    return send(c, await updateScimUser(context, c.req.param("id"), change));
  });
  app.delete("/Users/:id", async (c) => {
    await deleteScimUser(await begin(c), c.req.param("id"));
    return c.body(null, 204);
  });

  // Providers look for groups when they import; an empty list lets them carry on.
  app.get("/Groups", async (c) => {
    await begin(c);
    return send(c, listOf([]));
  });
  app.all("/Groups/*", async (c) => {
    await begin(c);
    throw new ScimError(501, "Nearzero doesn't read groups. Turn off group provisioning.");
  });
  app.post("/Groups", async (c) => {
    await begin(c);
    throw new ScimError(501, "Nearzero doesn't read groups. Turn off group provisioning.");
  });
  app.all("*", async (c) => {
    await begin(c);
    throw new ScimError(404, `There is no SCIM endpoint at ${c.req.method} ${c.req.path}.`);
  });
  return app;
}

export function scimRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { db } = services;
  app.route(PREFIX, protocol(services));

  /** Turns SCIM on, or replaces its token. The token is shown this once. */
  app.post("/workspace/security/scim/token", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const connection = await requireConnection(services, actor);
    const address = await requireSignInAddress(services);
    const token = `${TOKEN_PREFIX}${randomToken()}`;
    const replaced = await db.transaction().execute(async (trx) => {
      const old = await trx
        .deleteFrom("scim_token")
        .where("connection_id", "=", connection.id)
        .executeTakeFirst();
      await trx
        .insertInto("scim_token")
        .values({
          connection_id: connection.id,
          token_hash: hashToken(token),
          created_by: actor.personId,
        })
        .execute();
      return Number(old.numDeletedRows) > 0;
    });
    await recordAudit(db, services.log, auditActor(actor), {
      action: replaced ? "scim.key-replaced" : "scim.turned-on",
      workspaceId: connection.workspaceId,
      details: { name: connection.name },
    });
    return c.json({
      token,
      url: `${address}${SCIM_PATH}`,
      message: replaced ? "The old token stopped working" : "SCIM provisioning is on",
    });
  });

  /** Off: the token stops working and nobody is managed any more. Everyone stays. */
  app.delete("/workspace/security/scim", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const connection = await requireConnection(services, actor);
    const off = await db.transaction().execute(async (trx) => {
      const token = await trx
        .deleteFrom("scim_token")
        .where("connection_id", "=", connection.id)
        .executeTakeFirst();
      await trx.deleteFrom("scim_user").where("connection_id", "=", connection.id).execute();
      return Number(token.numDeletedRows) > 0;
    });
    if (!off) throw new AppError("not_found", "SCIM provisioning is already off.");
    await recordAudit(db, services.log, auditActor(actor), {
      action: "scim.turned-off",
      workspaceId: connection.workspaceId,
      details: { name: connection.name },
    });
    return c.json({ message: "SCIM provisioning is off" });
  });
  return app;
}
