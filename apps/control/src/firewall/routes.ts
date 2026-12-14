import {
  FIREWALL_MESSAGES,
  firewallDraftRequestSchema,
  firewallRevisionRequestSchema,
  firewallStrictRequestSchema,
} from "@nearzero/shared";
import { Hono } from "hono";
import { workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import { resolveTarget } from "../servers/targets.ts";
import type { ControlServices } from "../services.ts";
import {
  discardFirewallDraft,
  firewallView,
  publishFirewall,
  saveFirewallDraft,
  setStrictMode,
} from "./firewall.ts";

/**
 * Infrastructure → Firewall (spec 37.2): `/servers/:id/firewall`, where the id is a server's or
 * "host". Reading needs the server (the host: instance administrators); every change needs its
 * manage rights. docs/api/firewall.md documents each one.
 */
export function firewallRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  const target = async (c: Parameters<typeof workspaceActorFor>[0], id: string) => {
    const actor = await workspaceActorFor(c, services);
    return { actor, target: await resolveTarget(services, actor, id, "server.see") };
  };

  app.get("/servers/:id/firewall", async (c) => {
    const { actor, target: on } = await target(c, c.req.param("id"));
    return c.json({ firewall: await firewallView(services, actor, on) });
  });

  app.put("/servers/:id/firewall/draft", async (c) => {
    const { actor, target: on } = await target(c, c.req.param("id"));
    const input = await readBody(c, firewallDraftRequestSchema);
    await saveFirewallDraft(services, actor, on, input.revision, input.config);
    return c.json({
      firewall: await firewallView(services, actor, on),
      message: FIREWALL_MESSAGES.saved,
    });
  });

  app.delete("/servers/:id/firewall/draft", async (c) => {
    const { actor, target: on } = await target(c, c.req.param("id"));
    const input = await readBody(c, firewallRevisionRequestSchema);
    await discardFirewallDraft(services, actor, on, input.revision);
    return c.json({
      firewall: await firewallView(services, actor, on),
      message: FIREWALL_MESSAGES.discarded,
    });
  });

  app.post("/servers/:id/firewall/publish", async (c) => {
    const { actor, target: on } = await target(c, c.req.param("id"));
    const input = await readBody(c, firewallRevisionRequestSchema);
    const { restarting } = await publishFirewall(services, actor, on, input.revision);
    const view = await firewallView(services, actor, on);
    return c.json({
      firewall: view,
      restarting,
      message: restarting
        ? FIREWALL_MESSAGES.publishedRestarting
        : !view.applyError
          ? FIREWALL_MESSAGES.published
          : view.applyError === FIREWALL_MESSAGES.offline
            ? FIREWALL_MESSAGES.publishedOffline
            : `Published, but not applied yet: ${view.applyError}`,
    });
  });

  app.post("/servers/:id/firewall/strict", async (c) => {
    const { actor, target: on } = await target(c, c.req.param("id"));
    const input = await readBody(c, firewallStrictRequestSchema);
    await setStrictMode(services, actor, on, input.minutes);
    return c.json({
      firewall: await firewallView(services, actor, on),
      message: input.minutes === null ? FIREWALL_MESSAGES.strictOff : FIREWALL_MESSAGES.strictOn,
    });
  });

  return app;
}
