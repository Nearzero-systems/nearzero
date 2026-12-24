import {
  accessPolicyRequestSchema,
  addMemberWithPasswordRequestSchema,
  changeRoleRequestSchema,
  createInvitationRequestSchema,
  memberAccessRequestSchema,
  resetTwoFactorRequestSchema,
  setMemberEmailRequestSchema,
  workspaceRoleRequestSchema,
} from "@nearzero/shared";
import { Hono } from "hono";
import {
  createPolicy,
  deletePolicy,
  listPolicies,
  memberAccessView,
  setMemberAccess,
  updatePolicy,
} from "../access/policies.ts";
import { workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import { accessServerOptions } from "../servers/servers.ts";
import type { ControlServices } from "../services.ts";
import {
  cancelInvitation,
  copyInvitationLink,
  createInvitation,
  listInvitations,
  resendInvitation,
} from "./invitations.ts";
import {
  addWithPassword,
  canSetMemberEmail,
  changeRole,
  listMembers,
  removeMember,
  resetMemberTwoFactor,
  setMemberEmail,
  stoppedNotices,
} from "./members.ts";
import { deleteRole, listRoles, saveRole } from "./roles.ts";
import { accessThingOptions } from "./scope-options.ts";

/**
 * Settings → Members & access for the active workspace (spec 04 4.5, 4.7): people, invitations,
 * access policies and each member's access. Owners and admins only.
 */
export function memberRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { db } = services;

  app.get("/workspace/members", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const members = await listMembers(services, actor);
    return c.json({
      members,
      count: members.length,
      canSetEmail: canSetMemberEmail(services, actor),
      canResetTwoFactor: actor.access.can("members.reset-two-factor"),
    });
  });

  app.post("/workspace/members", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, addMemberWithPasswordRequestSchema);
    return c.json(await addWithPassword(services, actor, input), 201);
  });

  app.patch("/workspace/members/:personId", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, changeRoleRequestSchema);
    await changeRole(services, actor, c.req.param("personId"), input.role, input.customRoleId);
    return c.json({ updated: true });
  });

  app.put("/workspace/members/:personId/email", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, setMemberEmailRequestSchema);
    const result = await setMemberEmail(services, actor, c.req.param("personId"), input.email);
    return c.json({
      ...result,
      message: result.changed
        ? `Email changed to ${result.member.person.email}. Their sessions were signed out.`
        : `${result.member.person.email} is confirmed.`,
    });
  });

  app.post("/workspace/members/:personId/reset-two-factor", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const { password } = await readBody(c, resetTwoFactorRequestSchema);
    const result = await resetMemberTwoFactor(
      services,
      actor,
      c.req.param("personId"),
      password || undefined,
    );
    return c.json({
      reset: true,
      sessionsEnded: result.sessionsEnded,
      message: `Two-factor sign-in is off for ${result.name}. They were signed out.`,
    });
  });

  // Says what stops with them (spec 32.28f): `stopped`, as the remover may see it.
  app.delete("/workspace/members/:personId", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const { stopped } = await removeMember(services, actor, c.req.param("personId"));
    return c.json({ removed: true, stopped });
  });

  // The bell's notices for owners and admins (spec 32.28f): channels and shared-volume backup
  // schedules that stopped because their person left, until someone takes them over.
  app.get("/workspace/stopped", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ stopped: await stoppedNotices(services, actor) });
  });

  app.get("/workspace/members/:personId/access", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await memberAccessView(services, actor, c.req.param("personId")));
  });

  app.put("/workspace/members/:personId/access", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, memberAccessRequestSchema);
    return c.json(await setMemberAccess(services, actor, c.req.param("personId"), input));
  });

  // The servers the member and policy access dialogs list (spec 4.7, 32.11).
  app.get("/workspace/access/servers", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ servers: await accessServerOptions(services, actor) });
  });

  // Backup destinations, notification channels, DNS zones and SSH keys, to give one by one
  // (spec 32.13).
  app.get("/workspace/access/things", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await accessThingOptions(services, actor));
  });

  app.get("/workspace/invitations", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await actor.access.require("invitations.manage");
    return c.json({ invitations: await listInvitations(db, actor.workspace.id) });
  });

  app.post("/workspace/invitations", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, createInvitationRequestSchema);
    return c.json(await createInvitation(services, actor, input), 201);
  });

  app.post("/workspace/invitations/:invitationId/resend", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await resendInvitation(services, actor, c.req.param("invitationId")));
  });

  app.get("/workspace/invitations/:invitationId/link", async (c) => {
    const actor = await workspaceActorFor(c, services);
    c.header("cache-control", "no-store");
    return c.json({ link: await copyInvitationLink(services, actor, c.req.param("invitationId")) });
  });

  app.delete("/workspace/invitations/:invitationId", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await cancelInvitation(services, actor, c.req.param("invitationId"));
    return c.json({ cancelled: true });
  });

  // The workspace's own roles (spec 51.9), given beside Admin and Member.
  app.get("/workspace/roles", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const roles = await listRoles(services, actor);
    return c.json({ roles, count: roles.length });
  });

  app.post("/workspace/roles", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, workspaceRoleRequestSchema);
    return c.json({ role: await saveRole(services, actor, null, input) }, 201);
  });

  app.put("/workspace/roles/:roleId", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, workspaceRoleRequestSchema);
    return c.json({ role: await saveRole(services, actor, c.req.param("roleId"), input) });
  });

  app.delete("/workspace/roles/:roleId", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await deleteRole(services, actor, c.req.param("roleId"));
    return c.json({ deleted: true });
  });

  app.get("/workspace/policies", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await actor.access.require("policies.manage");
    const policies = await listPolicies(db, actor.workspace.id);
    return c.json({ policies, count: policies.length });
  });

  app.post("/workspace/policies", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, accessPolicyRequestSchema);
    return c.json({ policy: await createPolicy(services, actor, input) }, 201);
  });

  app.put("/workspace/policies/:policyId", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, accessPolicyRequestSchema);
    return c.json({ policy: await updatePolicy(services, actor, c.req.param("policyId"), input) });
  });

  app.delete("/workspace/policies/:policyId", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({
      deleted: true,
      ...(await deletePolicy(services, actor, c.req.param("policyId"))),
    });
  });

  return app;
}
