import { Hono } from "hono";
import { workspaceActorFor } from "../../http/actor.ts";
import type { AppEnv } from "../../http/context.ts";
import { readBody } from "../../http/validate.ts";
import type { ControlServices } from "../../services.ts";
import {
  addCopy,
  addCopySchema,
  changeCopy,
  changeCopySchema,
  listCopies,
  newSecret,
  removeCopy,
  testCopy,
} from "./copies.ts";

/**
 * Copies of the audit log (spec 52). Everyone who reads the audit log sees them; changing them
 * is checked in copies.ts on every request. docs/api/security.md documents each endpoint.
 */
export function auditCopyRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/audit-copies", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await listCopies(services, actor));
  });

  app.post("/audit-copies", async (c) => {
    const actor = await workspaceActorFor(c, services);
    // Checked before the body is read, so a refusal never depends on what was sent.
    await actor.access.require("audit.see");
    await actor.access.require("install-security.manage");
    const input = await readBody(c, addCopySchema);
    return c.json(await addCopy(services, actor, input), 201);
  });

  app.patch("/audit-copies/:id", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await actor.access.require("audit.see");
    await actor.access.require("install-security.manage");
    const input = await readBody(c, changeCopySchema);
    return c.json(await changeCopy(services, actor, c.req.param("id"), input));
  });

  app.post("/audit-copies/:id/test", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await testCopy(services, actor, c.req.param("id")));
  });

  app.post("/audit-copies/:id/secret", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await newSecret(services, actor, c.req.param("id")));
  });

  app.delete("/audit-copies/:id", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await removeCopy(services, actor, c.req.param("id"));
    return c.body(null, 204);
  });

  return app;
}
