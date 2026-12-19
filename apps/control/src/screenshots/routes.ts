import { AppError } from "@nearzero/shared";
import { Hono } from "hono";
import { workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import type { ControlServices } from "../services.ts";
import { readScreenshotImage } from "./records.ts";

/**
 * GET /services/:serviceId/screenshot (spec 43): the newest screenshot of a service, for whoever
 * may see the service (a preview's, for whoever sees its app). Someone who can't see it is
 * answered as if it didn't exist.
 *
 * The console asks for it with `?v=<takenAt>`, so the address changes with every new screenshot
 * and the browser may keep each one for good; without `v` the browser asks again every time,
 * with the ETag. Never publicly cacheable: it is someone's app, behind their session.
 */
export function screenshotRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/services/:serviceId/screenshot", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const serviceId = c.req.param("serviceId");
    await actor.access.require("service.see", { kind: "service", id: serviceId });
    const image = await readScreenshotImage(services.db, actor.workspace.id, serviceId);
    if (!image) throw new AppError("not_found", "This service has no screenshot yet.");
    const etag = `"${image.takenAt.getTime().toString(36)}-${image.bytes.byteLength.toString(36)}"`;
    const headers = {
      etag,
      "cache-control":
        c.req.query("v") !== undefined
          ? "private, max-age=31536000, immutable"
          : "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
    };
    const asked = c.req.header("if-none-match");
    if (asked?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag)) {
      return c.body(null, 304, headers);
    }
    return c.body(new Uint8Array(image.bytes), 200, {
      ...headers,
      "content-type": image.contentType,
    });
  });

  return app;
}
