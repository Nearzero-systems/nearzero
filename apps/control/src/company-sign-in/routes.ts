import { Hono } from "hono";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import { auditActor, workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import { sessionIdleHours } from "../identity/sessions.ts";
import type { ControlServices } from "../services.ts";
import { accessReport } from "./access-report.ts";
import { setSessionLength, setTwoFactorRequired, twoFactorCoverage } from "./settings.ts";

/**
 * Settings → Sign-in & security (spec 49.2) for the active workspace's owners and admins.
 * docs/api/security.md documents each endpoint.
 */

const twoFactorSchema = z.object({
  required: z.boolean({ error: "Send required as true or false." }),
});

const sessionLengthSchema = z.object({ hours: z.number({ error: "Send hours as a number." }) });

export function companySignInRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { db, log } = services;

  app.get("/workspace/security", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await actor.access.require("security.manage");
    const [twoFactor, hours] = await Promise.all([
      twoFactorCoverage(services, actor),
      sessionIdleHours(db),
    ]);
    return c.json({
      twoFactor,
      sessions: { hours, canChange: actor.access.can("install-security.manage") },
    });
  });

  app.put("/workspace/security/two-factor", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const { required } = await readBody(c, twoFactorSchema);
    const twoFactor = await setTwoFactorRequired(services, actor, required);
    return c.json({
      twoFactor,
      message: required
        ? `Everyone in ${actor.workspace.name} now needs two-factor sign-in`
        : "Two-factor sign-in is optional again",
    });
  });

  app.put("/workspace/security/sessions", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const { hours } = await readBody(c, sessionLengthSchema);
    const result = await setSessionLength(services, actor, hours);
    return c.json({
      ...result,
      message:
        result.ended > 0
          ? `Saved. ${result.ended} ${result.ended === 1 ? "session was" : "sessions were"} signed out.`
          : "Saved",
    });
  });

  app.get("/workspace/security/access-report", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const report = await accessReport(services, actor);
    await recordAudit(db, log, auditActor(actor), {
      action: "security.access-report-downloaded",
      workspaceId: actor.workspace.id,
      details: { members: report.members, invitations: report.invitations },
    });
    const day = new Date(services.now()).toISOString().slice(0, 10);
    return new Response(report.csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="access-report-${actor.workspace.slug}-${day}.csv"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });

  return app;
}
