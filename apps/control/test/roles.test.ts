import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { EVERYDAY_RIGHT_KEYS, EVERYDAY_RIGHTS, type RolePermission } from "@nearzero/shared";
import { sql } from "kysely";
import { decide, type Grants } from "../src/access/evaluate.ts";
import { ACTIONS, type Action, type ActionRule } from "../src/access/matrix.ts";
import { type Browser, personIdOf, setUpNamedOwner } from "./support/harness.ts";
import {
  addMember,
  createProjectsHarness,
  giveAccess,
  makeProject,
  makeService,
  type ProjectsHarness,
} from "./support/projects.ts";

/** A workspace's own roles (spec 51.9): what they allow, who has them, and who may change them. */

setDefaultTimeout(120_000);

let p: ProjectsHarness;

beforeAll(async () => {
  p = await createProjectsHarness();
});
afterAll(async () => {
  await p.drop();
});
beforeEach(async () => {
  await p.reset();
});

async function makeRole(by: Browser, name: string, permissions: RolePermission[] = []) {
  const reply = await by.post("/workspace/roles", { name, permissions });
  expect(reply.status).toBe(201);
  return reply.body.role as { id: string; name: string; permissions: RolePermission[] };
}

function give(by: Browser, personId: string, role: string, customRoleId: string | null = null) {
  return by.patch(`/workspace/members/${personId}`, { role, customRoleId });
}

describe("what a role allows", () => {
  const target = { kind: "service", id: "s", projectId: "p", environmentId: "e" } as const;
  const grants = (permissions: RolePermission[] | null): Grants => ({
    personId: "x",
    role: "member",
    workspaceId: "w",
    isInstanceAdmin: false,
    customRole: permissions && { id: "r", name: "Viewer", permissions: new Set(permissions) },
    sources: [
      {
        policy: null,
        capabilities: new Set(),
        allProjects: true,
        allServers: false,
        allGitAccounts: false,
        projects: new Set(),
        environments: new Map(),
        services: new Map(),
        servers: new Set(),
        gitAccounts: new Set(),
        allBackupDestinations: false,
        backupDestinations: new Set(),
        allNotificationChannels: false,
        notificationChannels: new Set(),
        allDnsZones: false,
        dnsZones: new Set(),
        allSshKeys: false,
        sshKeys: new Set(),
      },
    ],
  });

  const RIGHTS: Record<string, Action> = {
    "services.deploy": "service.deploy",
    "services.variables": "service.variables",
    "services.hostnames": "service.hostnames",
    "services.backups": "service.backups",
    "services.restore": "service.restore",
    "services.tasks": "service.tasks",
  };

  test("every everyday right guards at least one action, and only known ones do", () => {
    const used = new Set(Object.values(ACTIONS).flatMap((rule: ActionRule) => rule.right ?? []));
    expect([...used].sort()).toEqual([...EVERYDAY_RIGHT_KEYS].sort());
  });

  for (const [right, action] of Object.entries(RIGHTS)) {
    test(`${action} needs ${right}`, () => {
      const others = EVERYDAY_RIGHT_KEYS.filter((key) => key !== right);
      expect(decide(grants(null), action, target).allowed).toBe(true);
      expect(decide(grants([right as RolePermission]), action, target).allowed).toBe(true);
      const refused = decide(grants(others), action, target);
      expect(refused.allowed).toBe(false);
      if (!refused.allowed) {
        expect(refused.hide).toBe(false);
        expect(refused.message).toContain("your role, Viewer, doesn't include it");
      }
    });
  }

  test("a read only role still sees what it is given, and nothing else", () => {
    expect(decide(grants([]), "service.see", target).allowed).toBe(true);
    expect(decide(grants([]), "service.deployments", target).allowed).toBe(true);
    const outside = decide({ ...grants([]), sources: [] }, "service.deploy", target);
    expect(outside.allowed).toBe(false);
    if (!outside.allowed) expect(outside.hide).toBe(true);
  });
});

describe("making and changing roles", () => {
  test("an owner makes, changes and deletes one; the list says who has it", async () => {
    const owner = await setUpNamedOwner(p.h);
    const role = await makeRole(owner, "Viewer", ["projects.create", "services.deploy"]);
    // Kept in the catalog's order, everyday rights first.
    expect(role.permissions).toEqual(["services.deploy", "projects.create"]);

    const changed = await owner.put(`/workspace/roles/${role.id}`, {
      name: "Reader",
      description: "Looks around",
      permissions: [],
    });
    expect(changed.body.role).toMatchObject({
      name: "Reader",
      description: "Looks around",
      permissions: [],
      holders: [],
      invitations: 0,
    });
    expect((await owner.delete(`/workspace/roles/${role.id}`)).status).toBe(200);
    expect((await owner.get("/workspace/roles")).body).toEqual({ roles: [], count: 0 });
    expect((await owner.delete(`/workspace/roles/${role.id}`)).status).toBe(404);
  });

  test("names: required, unlike the built-in ones, and one of each", async () => {
    const owner = await setUpNamedOwner(p.h);
    await makeRole(owner, "Viewer");
    const refused = async (name: string) =>
      (await owner.post("/workspace/roles", { name })).body.error.fields.name;
    expect(await refused(" ")).toBe("Enter a name for the role.");
    expect(await refused("admin")).toBe("Nearzero already has a role with this name.");
    expect(await refused("VIEWER")).toBe('There is already a role called "VIEWER".');
    const unknown = await owner.post("/workspace/roles", { name: "X", permissions: ["all"] });
    expect(unknown.status).toBe(400);
  });

  test("members can't see or change roles, whatever their role allows", async () => {
    const owner = await setUpNamedOwner(p.h);
    const member = await addMember(p.h, owner, "mia@example.com");
    const everything = [...EVERYDAY_RIGHT_KEYS, "projects.create", "projects.delete"] as const;
    const role = await makeRole(owner, "Lead", [...everything]);
    const mia = await personIdOf(p.h, "mia@example.com");
    expect((await give(owner, mia, "member", role.id)).status).toBe(200);
    expect((await member.get("/workspace/roles")).status).toBe(403);
    expect((await member.post("/workspace/roles", { name: "Mine" })).status).toBe(403);
    const self = await give(member, mia, "admin");
    expect(self.status).toBe(403);
  });

  test("another workspace's role is unknown here", async () => {
    const owner = await setUpNamedOwner(p.h);
    await addMember(p.h, owner, "mia@example.com");
    const mia = await personIdOf(p.h, "mia@example.com");
    const other = await p.h.test.db
      .insertInto("workspace")
      .values({ name: "Other", slug: "other" } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    const foreign = await p.h.test.db
      .insertInto("workspace_role")
      .values({ workspace_id: other.id, name: "Foreign", created_by: null })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect((await give(owner, mia, "member", foreign.id)).status).toBe(409);
    expect((await owner.put(`/workspace/roles/${foreign.id}`, { name: "Y" })).status).toBe(404);
    expect((await owner.delete(`/workspace/roles/${foreign.id}`)).status).toBe(404);
  });
});

describe("having a role", () => {
  test("it takes effect at once, and is cleared by becoming an admin", async () => {
    const owner = await setUpNamedOwner(p.h);
    const member = await addMember(p.h, owner, "mia@example.com");
    const mia = await personIdOf(p.h, "mia@example.com");
    const viewer = await makeRole(owner, "Viewer");
    expect((await give(owner, mia, "member", viewer.id)).status).toBe(200);

    const seen = async () => (await member.get("/workspace")).body;
    expect((await seen()).can.agent).toBe(false);
    // With no Agent, Projects is where they start, even before they're given one.
    expect((await seen()).can.projects).toBe(true);
    expect((await member.get("/agent")).status).toBe(403);

    await owner.put(`/workspace/roles/${viewer.id}`, {
      name: "Viewer",
      permissions: ["agent.use", "projects.create"],
    });
    expect((await seen()).can.agent).toBe(true);
    expect((await seen()).capabilities).toEqual(["projects.create"]);

    const access = await owner.get(`/workspace/members/${mia}/access`);
    expect(access.body.customRole).toMatchObject({ id: viewer.id, name: "Viewer" });
    expect(access.body.effective.capabilities).toEqual([
      { key: "projects.create", from: ["Viewer"] },
    ]);

    const listed = (await owner.get("/workspace/members")).body.members.find(
      (row: { person: { id: string } }) => row.person.id === mia,
    );
    expect(listed).toMatchObject({ role: "member", customRole: { name: "Viewer" } });

    expect((await give(owner, mia, "admin", viewer.id)).status).toBe(400);
    expect((await give(owner, mia, "admin")).status).toBe(200);
    expect((await owner.get("/workspace/roles")).body.roles[0].holders).toEqual([]);
  });

  test("a read only person sees their project's services and can't change them", async () => {
    const owner = await setUpNamedOwner(p.h);
    const member = await addMember(p.h, owner, "mia@example.com");
    const mia = await personIdOf(p.h, "mia@example.com");
    const project = await makeProject(owner, "Shop");
    const service = await makeService(owner, project.environments.development ?? "", {
      kind: "application",
      name: "web",
    });
    const viewer = await makeRole(owner, "Viewer");
    await give(owner, mia, "member", viewer.id);
    await giveAccess(p.h, owner, "mia@example.com", { scope: { projectIds: [project.projectId] } });
    const id = service.service.id;
    const page = await member.get(`/services/${id}`);
    expect(page.status).toBe(200);
    expect(page.body.service.can ?? page.body.can).toMatchObject({
      deploy: false,
      variables: false,
      backups: false,
      hostnames: false,
    });
    const variables = await member.get(`/services/${id}/variables`);
    expect(variables.status).toBe(403);
    expect(variables.body.error.message).toContain("your role, Viewer, doesn't include it");
  });

  test("a role with deploys and without variables can't read shared values either", async () => {
    const owner = await setUpNamedOwner(p.h);
    const member = await addMember(p.h, owner, "mia@example.com");
    const mia = await personIdOf(p.h, "mia@example.com");
    const project = await makeProject(owner, "Shop");
    const environmentId = project.environments.development ?? "";
    await makeService(owner, environmentId, { kind: "application", name: "web" });
    await giveAccess(p.h, owner, "mia@example.com", { scope: { projectIds: [project.projectId] } });
    const page = `/environments/${environmentId}/variables`;
    expect((await member.get(page)).body.can.reveal).toBe(true);
    const deployer = await makeRole(owner, "Deployer", ["services.deploy"]);
    await give(owner, mia, "member", deployer.id);
    expect((await member.get(page)).body.can).toEqual({ edit: false, reveal: false });
    const shown = await member.post(`${page}/reveal`);
    expect(shown.status).toBe(403);
    expect(shown.body.error.message).toContain("You can see the names.");
  });

  test("invitations carry it, and joining gives it", async () => {
    const owner = await setUpNamedOwner(p.h);
    const viewer = await makeRole(owner, "Viewer");
    const invited = await owner.post("/workspace/invitations", {
      email: "noah@example.com",
      role: "member",
      customRoleId: viewer.id,
    });
    expect(invited.status).toBe(201);
    expect(invited.body.invitation.customRole).toEqual({ id: viewer.id, name: "Viewer" });
    expect(p.h.outside.lastEmailTo("noah@example.com")?.text).toContain(
      "You'll join with the role Viewer.",
    );
    const asAdmin = await owner.post("/workspace/invitations", {
      email: "ivy@example.com",
      role: "admin",
      customRoleId: viewer.id,
    });
    expect(asAdmin.status).toBe(400);

    // The person holding the invitation would fall back to a wider role, so it stays.
    const refused = await owner.delete(`/workspace/roles/${viewer.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(
      "1 invitation has this role. Give them another role first.",
    );
  });

  test("a role someone has can't be deleted; an old invitation's can", async () => {
    const owner = await setUpNamedOwner(p.h);
    await addMember(p.h, owner, "mia@example.com");
    const mia = await personIdOf(p.h, "mia@example.com");
    const viewer = await makeRole(owner, "Viewer");
    await give(owner, mia, "member", viewer.id);
    const held = await owner.delete(`/workspace/roles/${viewer.id}`);
    expect(held.body.error.message).toBe("1 person has this role. Give them another role first.");
    await give(owner, mia, "member");

    await owner.post("/workspace/invitations", {
      email: "late@example.com",
      role: "member",
      customRoleId: viewer.id,
    });
    await p.h.test.db
      .updateTable("invitation")
      .set({ expires_at: sql<Date>`now() - interval '30 days'` })
      .where("email", "=", "late@example.com")
      .execute();
    expect((await owner.delete(`/workspace/roles/${viewer.id}`)).status).toBe(200);
    const left = await p.h.test.db
      .selectFrom("invitation")
      .select(["status", "custom_role_id"])
      .where("email", "=", "late@example.com")
      .executeTakeFirstOrThrow();
    expect(left).toEqual({ status: "cancelled", custom_role_id: null });
  });

  test("a workspace goes with its roles, people who have one included", async () => {
    const owner = await setUpNamedOwner(p.h);
    const side = (await owner.post("/workspaces", { name: "Side" })).body.workspace;
    await owner.post(`/workspaces/${side.id}/switch`);
    await addMember(p.h, owner, "mia@example.com");
    const viewer = await makeRole(owner, "Viewer");
    const mia = await personIdOf(p.h, "mia@example.com");
    expect((await give(owner, mia, "member", viewer.id)).status).toBe(200);
    expect((await owner.delete("/workspace")).status).toBe(200);
    const left = await p.h.test.db.selectFrom("workspace_role").select("id").execute();
    expect(left).toEqual([]);
  });

  test("the audit log says which role it was", async () => {
    const owner = await setUpNamedOwner(p.h);
    await addMember(p.h, owner, "mia@example.com");
    const mia = await personIdOf(p.h, "mia@example.com");
    const viewer = await makeRole(owner, "Viewer");
    await give(owner, mia, "member", viewer.id);
    const rows = await p.h.test.db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "in", ["role.created", "member.role-changed"])
      .orderBy("id")
      .execute();
    expect(rows).toMatchObject([
      { action: "role.created", details: { name: "Viewer", permissions: [] } },
      { action: "member.role-changed", details: { from: "member", to: "Viewer" } },
    ]);
  });
});

test("every right has words of its own", () => {
  for (const right of Object.values(EVERYDAY_RIGHTS)) {
    expect(right.label.length).toBeGreaterThan(5);
    expect(right.hint.endsWith(".")).toBe(true);
  }
});
