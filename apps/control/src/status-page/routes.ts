import { AppError, STATUS_PAGE_TEXT } from "@nearzero/shared";
import { Hono } from "hono";
import { z } from "zod";
import { workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import type { ControlServices } from "../services.ts";
import {
  checkStatusDomain,
  publicStatusByHost,
  publicStatusBySlug,
  removeStatusDomain,
  setStatusDomain,
  setStatusServices,
  statusPageView,
  updateStatusPage,
} from "./page.ts";

/**
 * The status page (spec 47.5): its settings for owners and admins, and the published page for
 * anyone, by address name or by its own domain. docs/api/status-page.md documents each endpoint.
 */

const pageSchema = z.object({
  title: z.string({ error: "Send the title as text." }).max(200).optional(),
  slug: z.string({ error: "Send the address name as text." }).max(100).optional(),
  published: z.boolean({ error: "Send published: true or false." }).optional(),
});
const domainSchema = z.object({
  hostname: z.string({ error: "Send the hostname as text." }).max(300),
});
const servicesSchema = z.object({
  services: z
    .array(
      z.object({
        serviceId: z.string({ error: "Send each serviceId as text." }).max(64),
        label: z.string().max(200).nullable().optional(),
      }),
      { error: "Send services as a list of { serviceId, label }." },
    )
    .max(200),
  known: z
    .array(z.string({ error: "Send known as a list of service ids." }).max(64))
    .max(200)
    .optional(),
});

function notFound(): never {
  throw new AppError("not_found", STATUS_PAGE_TEXT.notFound);
}

export function statusPageRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/status-page", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await statusPageView(services, actor));
  });

  app.put("/status-page", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, pageSchema);
    return c.json(await updateStatusPage(services, actor, input));
  });

  app.put("/status-page/services", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, servicesSchema);
    return c.json(await setStatusServices(services, actor, input.services, input.known));
  });

  app.put("/status-page/domain", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, domainSchema);
    return c.json(await setStatusDomain(services, actor, input));
  });

  app.delete("/status-page/domain", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await removeStatusDomain(services, actor));
  });

  app.post("/status-page/domain/check", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await checkStatusDomain(services, actor));
  });

  // ---- Public: no sign-in; a page that isn't published is a 404.

  app.get("/public/status/:name", async (c) => {
    const page = await publicStatusBySlug(services, c.req.param("name"));
    if (!page) notFound();
    c.header("cache-control", "no-store");
    return c.json({ page });
  });

  app.get("/public/status-by-host/:host", async (c) => {
    const found = await publicStatusByHost(services, c.req.param("host"));
    c.header("cache-control", "no-store");
    if (!found.page) {
      return c.json(
        {
          error: { code: "not_found", message: STATUS_PAGE_TEXT.notFound },
          statusDomain: found.statusDomain,
        },
        404,
      );
    }
    return c.json({ page: found.page, statusDomain: true });
  });

  return app;
}
