import { sql } from "kysely";
import { csvField } from "../audit/log.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import { displayName } from "../identity/names.ts";
import { listInvitations } from "../members/invitations.ts";
import type { ControlServices } from "../services.ts";

/**
 * The access report (spec 49.8): one row for each member and each pending invitation of a
 * workspace, for the access reviews companies do every quarter.
 */

const HEADER = [
  "Name",
  "Email",
  "Status",
  "Role",
  "Access policies",
  "Direct access",
  "Two-factor",
  "Signs in with",
  "Managed by SCIM",
  "Joined or invited",
  "Last active",
];

const ROLE_WORDS = { owner: "Owner", admin: "Admin", member: "Member" } as const;

export async function accessReport(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<{ csv: string; members: number; invitations: number }> {
  await actor.access.require("security.manage");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const [people, policies, connections, invitations] = await Promise.all([
    db
      .selectFrom("membership as m")
      .innerJoin("person as p", "p.id", "m.person_id")
      .leftJoin("workspace_role as r", "r.id", "m.custom_role_id")
      .select([
        "r.name as custom_role",
        "p.id",
        "p.email",
        "p.first_name",
        "p.last_name",
        "p.password_hash",
        "m.role",
        "m.created_at",
        sql<boolean>`exists (select 1 from member_access d where d.workspace_id = m.workspace_id and d.person_id = p.id)`.as(
          "direct",
        ),
        sql<boolean>`exists (select 1 from two_factor t where t.person_id = p.id and t.enabled_at is not null)`.as(
          "two_factor",
        ),
        sql<boolean>`exists (
          select 1 from scim_user u join sso_connection c on c.id = u.connection_id
          where u.person_id = p.id and c.workspace_id = m.workspace_id
        )`.as("scim"),
        // The sign-in record stays when a session ends, so someone signed out still has a date.
        sql<Date | null>`greatest(
          (select max(s.last_used_at) from person_session s where s.person_id = p.id),
          (select max(e.occurred_at) from audit_event e where e.actor_person_id = p.id and e.action = 'auth.sign-in')
        )`.as("last_active"),
      ])
      .where("m.workspace_id", "=", workspaceId)
      .orderBy(sql`case m.role when 'owner' then 0 when 'admin' then 1 else 2 end`)
      .orderBy("p.email")
      .execute(),
    db
      .selectFrom("policy_attachment as a")
      .innerJoin("access_policy as pol", "pol.id", "a.policy_id")
      .select(["a.person_id", "pol.name"])
      .where("a.workspace_id", "=", workspaceId)
      .orderBy("pol.name")
      .execute(),
    db
      .selectFrom("sso_identity as i")
      .innerJoin("sso_connection as c", "c.id", "i.connection_id")
      .innerJoin("membership as m", "m.person_id", "i.person_id")
      .select(["i.person_id", "c.name"])
      .where("m.workspace_id", "=", workspaceId)
      .orderBy("c.name")
      .execute(),
    listInvitations(db, workspaceId),
  ]);
  const rows: (string | null)[][] = people.map((person) => {
    const everything = person.role !== "member";
    const sso = connections.filter((item) => item.person_id === person.id).map((item) => item.name);
    const ways = [
      ...(person.password_hash ? ["Password"] : []),
      ...sso.map((name) => `Single sign-on (${name})`),
    ];
    return [
      displayName(person),
      person.email,
      "Member",
      person.custom_role ?? ROLE_WORDS[person.role],
      everything
        ? "Everything"
        : policies
            .filter((item) => item.person_id === person.id)
            .map((item) => item.name)
            .join("; "),
      !everything && person.direct ? "Yes" : "No",
      person.two_factor ? "On" : "Off",
      ways.join("; "),
      person.scim ? "Yes" : "No",
      person.created_at.toISOString(),
      person.last_active?.toISOString() ?? null,
    ];
  });
  for (const invitation of invitations) {
    rows.push([
      null,
      invitation.email,
      invitation.state === "expired" ? "Invitation expired" : "Invited",
      invitation.customRole?.name ?? ROLE_WORDS[invitation.role],
      invitation.role === "admin"
        ? "Everything"
        : invitation.policies.map((policy) => policy.name).join("; "),
      "No",
      null,
      null,
      "No",
      invitation.createdAt,
      null,
    ]);
  }
  const csv = [HEADER, ...rows].map((row) => `${row.map(csvField).join(",")}\r\n`).join("");
  return { csv: `\uFEFF${csv}`, members: people.length, invitations: invitations.length };
}
