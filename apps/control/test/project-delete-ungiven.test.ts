import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
import { type Browser, setUpNamedOwner } from "./support/harness.ts";
import {
  addMember,
  createProjectsHarness,
  makeProject,
  makeService,
  type ProjectsHarness,
  workspaceIdOf,
} from "./support/projects.ts";

/**
 * Spec 32.23a: a project's delete plan never lists or counts services the person wasn't given,
 * and deleting a project that holds any is refused with one sentence. The hidden service sits
 * beside a given one: zuluweb and alphaweb share the project's development environment and
 * its server. Mia, a member, may delete projects and was given alphaweb; Ada is an admin.
 */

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

interface World {
  owner: Browser;
  mia: Browser;
  ada: Browser;
  projectId: string;
}

async function world(scope: "service" | "project"): Promise<World> {
  const owner = await setUpNamedOwner(p.h);
  const serverId = p.servers.add(
    await workspaceIdOf(owner),
    "55555555-5555-4555-8555-555555555555",
  );
  const { projectId, environments } = await makeProject(owner, "Shop");
  const development = environments.development as string;
  const alphaweb = await makeService(owner, development, {
    kind: "redis",
    name: "alphaweb",
    serverId,
  });
  await makeService(owner, development, { kind: "redis", name: "zuluweb", serverId });
  const mia = await addMember(p.h, owner, "mia@example.com", {
    capabilities: ["projects.delete", "services.delete"],
    scope:
      scope === "service"
        ? { serviceIds: [alphaweb.service.id], serverIds: [serverId] }
        : { projectIds: [projectId], serverIds: [serverId] },
  });
  const ada = await addMember(p.h, owner, "ada@example.com", { role: "admin" });
  return { owner, mia, ada, projectId };
}

type Item = { name: string | null };

describe("a project's delete plan (32.23a)", () => {
  test("with a service Mia wasn't given: refused, and only alphaweb is listed or counted", async () => {
    const w = await world("service");
    const reply = await w.mia.get(`/projects/${w.projectId}/delete-plan`);
    expect(reply.status).toBe(200);
    const plan = reply.body.plan;
    expect(plan.canDelete).toBe(false);
    expect(plan.blockers).toEqual([ACCESS_MESSAGES.projectHasUngiven]);
    expect(plan.services.map((item: Item) => item.name)).toEqual(["alphaweb"]);
    expect(plan.counts).toMatchObject({ services: 1, noAccess: 0 });
    // Nothing names, counts or stands in for zuluweb.
    const text = JSON.stringify(plan);
    expect(text).not.toMatch(/zulu/i);
    expect(text).not.toContain("can't see");
    expect(text).not.toContain("2 services");
    expect(text).not.toContain('"name":null');

    const refused = await w.mia.post(`/projects/${w.projectId}/delete`, {
      fingerprint: plan.fingerprint,
      confirm: "Shop",
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(ACCESS_MESSAGES.projectHasUngiven);
    expect(await p.runJobs()).toBe(0);
    expect((await w.owner.get(`/projects/${w.projectId}`)).body.project.serviceCount).toBe(2);
  });

  test("the owner and Ada see both services and may delete; someone following it sees only what they were given", async () => {
    const w = await world("service");
    for (const reader of [w.owner, w.ada]) {
      const plan = (await reader.get(`/projects/${w.projectId}/delete-plan`)).body.plan;
      expect(plan.canDelete).toBe(true);
      expect(plan.blockers).toEqual([]);
      expect(plan.services.map((item: Item) => item.name).sort()).toEqual(["alphaweb", "zuluweb"]);
    }
    const plan = (await w.ada.get(`/projects/${w.projectId}/delete-plan`)).body.plan;
    const started = await w.ada.post(`/projects/${w.projectId}/delete`, {
      fingerprint: plan.fingerprint,
      confirm: "Shop",
    });
    expect(started.status).toBe(202);
    // Mia follows Ada's delete: alphaweb only, with counts of alphaweb only.
    const followed = await w.mia.get(`/delete-runs/${started.body.run.id}`);
    expect(followed.status).toBe(200);
    expect(followed.body.run.items.map((item: Item) => item.name)).toEqual(["alphaweb"]);
    expect(followed.body.run.counts).toEqual({
      waiting: 1,
      removing: 0,
      removed: 0,
      notRemoved: 0,
    });
    expect(JSON.stringify(followed.body)).not.toMatch(/zulu/i);
    // The owner follows both.
    const all = await w.owner.get(`/delete-runs/${started.body.run.id}`);
    expect(all.body.run.items.map((item: Item) => item.name).sort()).toEqual([
      "alphaweb",
      "zuluweb",
    ]);
  });

  test("given the whole project, Mia may delete it", async () => {
    const w = await world("project");
    const plan = (await w.mia.get(`/projects/${w.projectId}/delete-plan`)).body.plan;
    expect(plan.canDelete).toBe(true);
    expect(plan.services.map((item: Item) => item.name).sort()).toEqual(["alphaweb", "zuluweb"]);
    const started = await w.mia.post(`/projects/${w.projectId}/delete`, {
      fingerprint: plan.fingerprint,
      confirm: "Shop",
    });
    expect(started.status).toBe(202);
  });
});
