import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { NO_SERVER_ACCESS } from "../../src/agent/resolve.ts";
import { DeployLog } from "../../src/deploys/log.ts";
import { deployingLine } from "../../src/deploys/pipeline.ts";
import type { Browser } from "../support/harness.ts";
import { setUpNamedOwner } from "../support/harness.ts";
import { addMember, makeProject, makeService, workspaceIdOf } from "../support/projects.ts";
import {
  type AgentHarness,
  call,
  createAgentHarness,
  savedEvents,
  saveModelKey,
  say,
  send,
  waitClosed,
} from "./support.ts";

/**
 * Spec 32.11: the Agent stays inside a member's servers. A member given only Nolimit gets only
 * Nolimit from its server list, its server picker and its guided flows; naming Superblocks (or
 * any server that isn't theirs) is refused with "You don't have access to that server.", which
 * never says whether it exists; and a chat shared with them shows Superblocks' rows blanked.
 */

setDefaultTimeout(400_000);

const HIDDEN = "Superblocks";

let a: AgentHarness;

beforeAll(async () => {
  a = await createAgentHarness();
});

afterAll(async () => {
  await a.drop();
});

beforeEach(async () => {
  await a.reset();
});

type Saved = { seq: number; type: string; data: Record<string, unknown> };

async function readyServer(browser: Browser, name: string, address: string): Promise<string> {
  const workspaceId = await workspaceIdOf(browser);
  const key = await a.db
    .insertInto("ssh_key")
    .values({
      workspace_id: workspaceId,
      name: `${name}-key`,
      key_type: "ed25519",
      public_key: "ssh-ed25519 AAAA",
      fingerprint: `SHA256:${name}`,
      private_key_sealed: "nzs1.x",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const row = await a.db
    .insertInto("server")
    .values({
      workspace_id: workspaceId,
      name,
      address,
      ssh_user: "root",
      ssh_key_id: key.id,
      label: `${name.toLowerCase()}${Date.now().toString(36)}`,
      setup_state: "ready",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

/** An owner with Nolimit and Superblocks, and a member given only Nolimit and every project. */
async function world() {
  const owner = await setUpNamedOwner(a.h);
  await saveModelKey(owner);
  const nolimit = await readyServer(owner, "Nolimit", "198.51.100.31");
  const superblocks = await readyServer(owner, HIDDEN, "198.51.100.32");
  const project = await makeProject(owner, "shop");
  const member = await addMember(a.h, owner, "mia@example.com", {
    capabilities: ["services.create"],
    scope: { allProjects: true, serverIds: [nolimit] },
  });
  return { owner, member, nolimit, superblocks, project };
}

async function waitFor<T>(what: string, probe: () => Promise<T | null | undefined>, ms = 90_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

async function nextForm(turnId: string) {
  return waitFor(`a form on ${turnId}`, async () => {
    const turn = await a.db
      .selectFrom("agent_turn")
      .select(["state"])
      .where("id", "=", turnId)
      .executeTakeFirst();
    const events = (await savedEvents(a.db, turnId)) as Saved[];
    const form = events.filter((event) => event.type === "form.requested").at(-1);
    if (turn && !["working", "waiting"].includes(turn.state)) {
      throw new Error(`the turn ended (${turn.state}) instead of asking`);
    }
    if (turn?.state !== "waiting" || !form) return null;
    // biome-ignore lint/suspicious/noExplicitAny: tests read whatever form was asked.
    return form.data as { formId: string; form: Record<string, any> };
  });
}

async function steps(turnId: string): Promise<Record<string, unknown>[]> {
  return ((await savedEvents(a.db, turnId)) as Saved[])
    .filter((event) => event.type === "step.finished")
    .map((event) => event.data);
}

/** What the model was given back from its actions in the latest request. */
function toolResults(): string {
  const last = a.model.turns.at(-1)?.body;
  return (last?.messages ?? [])
    .filter((message: { role: string }) => message.role === "tool")
    .map((message: { content: string }) => message.content)
    .join("\n");
}

describe("the Agent's server list, picker and guided flows (32.11)", () => {
  test("list_servers and read_server offer only the member's servers", async () => {
    const { member, owner } = await world();
    a.model.queue.push(call("list_servers"), say("You have Nolimit."));
    const sent = await send(member, "which servers can I use?");
    await waitClosed(a.db, sent.turn.id);
    const [listed] = await steps(sent.turn.id);
    expect(listed).toMatchObject({ state: "succeeded", target: "1 server" });
    const result = toolResults();
    expect(result).toContain("Nolimit");
    expect(result).not.toContain(HIDDEN);
    expect(result).not.toContain("Nearzero host");

    // The owner still gets both, and the host.
    a.model.queue.push(call("list_servers"), say("Both."));
    const own = await send(owner, "which servers?");
    await waitClosed(a.db, own.turn.id);
    const [ownerListed] = await steps(own.turn.id);
    expect(ownerListed).toMatchObject({ state: "succeeded", target: "3 servers" });
    expect(toolResults()).toContain(HIDDEN);
  });

  test("the server picker of a guided create offers only Nolimit, and the service lands there", async () => {
    const { member, nolimit } = await world();
    a.model.queue.push(
      call("create_app_from_image", { project: "shop", name: "web", image: "nginx:1" }),
      say("Created web."),
    );
    const sent = await send(member, "run nginx as web in shop");
    const form = await nextForm(sent.turn.id);
    expect(form.form).toMatchObject({ kind: "picker", purpose: "server" });
    expect(form.form.options.map((option: { value: string }) => option.value)).toEqual([nolimit]);
    expect(JSON.stringify(form.form)).not.toContain(HIDDEN);
    const answered = await member.post(`/agent/turns/${sent.turn.id}/forms/${form.formId}`, {
      outcome: "chosen",
      option: nolimit,
    });
    expect(answered.status).toBe(202);
    await waitClosed(a.db, sent.turn.id);
    const created = await a.db
      .selectFrom("service")
      .select(["name", "server_id"])
      .where("name", "=", "web")
      .execute();
    expect(created).toEqual([{ name: "web", server_id: nolimit }]);
  });
});

describe("naming another server is refused (32.11)", () => {
  test('"deploy to Superblocks": every server action refuses with the same words, and nothing is made', async () => {
    const { member, superblocks } = await world();
    a.model.queue.push(
      call("create_app_from_image", {
        project: "shop",
        name: "web",
        image: "nginx:1",
        server: HIDDEN,
      }),
      call("read_server", { server: HIDDEN }),
      call("read_server", { server: superblocks }),
      call("read_server", { server: "198.51.100.32" }),
      // A server that doesn't exist at all gets the very same answer.
      call("read_server", { server: "Atlantis" }),
      call("create_task", { name: "clean", server: HIDDEN, schedule: "0 3 * * *" }),
      say("You don't have access to that server."),
    );
    const sent = await send(member, "deploy nginx to Superblocks");
    await waitClosed(a.db, sent.turn.id);
    const rows = await steps(sent.turn.id);
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row).toMatchObject({ state: "failed", reason: NO_SERVER_ACCESS });
    }
    expect(NO_SERVER_ACCESS).toBe("You don't have access to that server.");
    expect(await a.db.selectFrom("service").select("id").execute()).toEqual([]);
    expect(await a.db.selectFrom("task").select("id").execute()).toEqual([]);
    // What the model was told lists only the member's servers.
    const result = toolResults();
    expect(result).toContain("Nolimit");
    expect(result).not.toContain(superblocks);
    expect(result).not.toContain("198.51.100.32");
  });

  test("a service of theirs on Superblocks is theirs, but its server is never named", async () => {
    const { owner, member, superblocks, project } = await world();
    await makeService(owner, project.environments.development as string, {
      kind: "redis",
      name: "cache",
      serverId: superblocks,
    });
    a.model.queue.push(call("read_project", { project: "shop" }), say("shop has cache."));
    const sent = await send(member, "what's in shop?");
    await waitClosed(a.db, sent.turn.id);
    const [read] = await steps(sent.turn.id);
    expect(read).toMatchObject({ state: "succeeded" });
    const result = toolResults();
    expect(result).toContain("cache");
    expect(result).toContain("another server");
    expect(result).not.toContain(HIDDEN);
  });
});

describe("the Agent's log reading never names an unseen server (32.11)", () => {
  test("read_deployment_log of their service on Superblocks: not in what the model reads or the rows; the owner reads it", async () => {
    const { owner, member, superblocks, project } = await world();
    const environmentId = project.environments.development as string;
    const made = await makeService(owner, environmentId, {
      kind: "redis",
      name: "cache",
      serverId: superblocks,
    });
    const error = `Deployment failed: The runner on "${HIDDEN}" isn't connected, so Nearzero can't reach that server right now.`;
    const deployment = await a.db
      .insertInto("deployment")
      .values({
        workspace_id: await workspaceIdOf(owner),
        service_id: made.service.id,
        project_id: project.projectId,
        environment_id: environmentId,
        service_kind: "redis",
        service_name: "cache",
        app_name: "cache-x",
        project_name: "shop",
        environment_name: "development",
        server_id: superblocks,
        server_name: HIDDEN,
        trigger: "manual",
        status: "failed",
        error,
        finished_at: new Date(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const log = await DeployLog.open(a.db, deployment.id);
    log.line(
      deployingLine(
        { name: "cache", kind: "redis" },
        {
          project_name: "shop",
          environment_name: "development",
          server_name: HIDDEN,
          trigger: "manual",
        },
      ),
    );
    log.line(`Docker Compose 2.29 on ${HIDDEN}.`);
    log.line(error);
    await log.flush();

    a.model.queue.push(
      call("read_deployment_log", { service: "cache", project: "shop" }),
      call("follow_deployment", { service: "cache", project: "shop", seconds: 5 }),
      say(`The deploy of cache failed on ${HIDDEN}.`),
    );
    const sent = await send(member, "why did cache fail?");
    await waitClosed(a.db, sent.turn.id);
    const result = toolResults();
    expect(result).toContain("on another server, started by manual.");
    expect(result).toContain("Docker Compose 2.29 on another server.");
    expect(result).not.toContain(HIDDEN);
    const shown = JSON.stringify(await savedEvents(a.db, sent.turn.id));
    expect(shown).not.toContain(HIDDEN);
    const seen = JSON.stringify((await member.get(`/agent/sessions/${sent.session.id}`)).body);
    expect(seen).not.toContain(HIDDEN);

    a.model.queue.push(
      call("read_deployment_log", { service: "cache", project: "shop" }),
      say("It failed."),
    );
    const own = await send(owner, "why did cache fail?");
    await waitClosed(a.db, own.turn.id);
    expect(toolResults()).toContain(`on ${HIDDEN}, started by manual.`);
  });
});

describe("shared chats follow the viewer's access (32.11, spec 19.5)", () => {
  test("the owner's rows about Superblocks are blanked for the member; Nolimit's show", async () => {
    const { owner, member } = await world();
    a.model.queue.push(
      call("read_server", { server: "Nolimit" }),
      call("read_server", { server: HIDDEN }),
      call("list_servers"),
      say("Done."),
    );
    const sent = await send(owner, "look at my servers");
    await waitClosed(a.db, sent.turn.id);
    expect(
      (await owner.post(`/agent/sessions/${sent.session.id}/share`, { shared: true })).status,
    ).toBe(200);
    const own = JSON.stringify((await owner.get(`/agent/sessions/${sent.session.id}`)).body);
    expect(own).toContain(HIDDEN);

    const seen = await member.get(`/agent/sessions/${sent.session.id}`);
    expect(seen.status).toBe(200);
    const rows = seen.body.turns[0].events.filter(
      (event: { type: string }) => event.type === "step.finished",
    );
    expect(rows[0].data).toMatchObject({ label: "Read server", target: "Nolimit" });
    expect(rows[1].data).toMatchObject({ label: "Read server", target: "", result: null });
    expect(rows[2].data).toMatchObject({ label: "Listed servers", target: "", result: null });
    const events = JSON.stringify(seen.body.turns.map((turn: { events: unknown }) => turn.events));
    expect(events).not.toContain(HIDDEN);
  });
});
