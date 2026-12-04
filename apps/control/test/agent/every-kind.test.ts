import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Capability } from "@nearzero/shared";
import type { Browser } from "../support/harness.ts";
import { personIdOf, setUpNamedOwner } from "../support/harness.ts";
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
 * Spec 32.13, the Agent's side of the acceptance matrix: a member given one Alpha thing of every
 * kind the Agent can reach (projects and their services, servers, SSH keys, Git accounts) gets
 * only the Alpha ones from the Agent's lists and pickers, and naming a Zulu one gets the very
 * answer a name that exists nowhere gets. Nothing the Agent tells the model, stores or shows
 * names a Zulu thing. A new member with the same capabilities gets nothing; the owner gets both.
 * The Agent has no actions on backup destinations, notification channels or DNS zones (it
 * points to the console for those), so their lists are covered by access-every-kind.test.ts.
 */

setDefaultTimeout(400_000);

const HIDDEN = /zulu/i;

const CAPABILITIES: Capability[] = [
  "projects.create",
  "services.create",
  "environments.create",
  "servers.manage",
  "git.connect-own",
  "ssh-keys.use",
  "ssh-keys.manage",
];

let a: AgentHarness;
let owner: Browser;
let member: Browser;
let fresh: Browser;

type Saved = { seq: number; type: string; data: Record<string, unknown> };

async function key(workspaceId: string, name: string): Promise<string> {
  const row = await a.db
    .insertInto("ssh_key")
    .values({
      workspace_id: workspaceId,
      name,
      key_type: "ed25519",
      public_key: "ssh-ed25519 AAAA",
      fingerprint: `SHA256:${name}`,
      private_key_sealed: "nzs1.x",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function server(workspaceId: string, name: string, address: string, keyId: string) {
  const row = await a.db
    .insertInto("server")
    .values({
      workspace_id: workspaceId,
      name,
      address,
      ssh_user: "root",
      ssh_key_id: keyId,
      label: `${name.toLowerCase()}${Date.now().toString(36)}`,
      setup_state: "ready",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function gitAccount(workspaceId: string, ownerId: string, name: string): Promise<string> {
  const row = await a.db
    .insertInto("git_provider")
    .values({
      workspace_id: workspaceId,
      owner_person_id: ownerId,
      kind: "gitea",
      name,
      shared: false,
      status: "ready",
      settings: JSON.stringify({ baseUrl: `https://${name.toLowerCase()}.example.com` }) as never,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

beforeAll(async () => {
  a = await createAgentHarness();
  owner = await setUpNamedOwner(a.h);
  await saveModelKey(owner);
  // Reading SSH keys is off for the Agent by default (spec 19.9).
  const policies = await owner.put("/workspace/agent-policies", {
    switches: { "ssh-keys.read": true },
  });
  expect(policies.status).toBe(200);
  const workspaceId = await workspaceIdOf(owner);
  const ownerId = await personIdOf(a.h, "owner@example.com");
  const alphaKey = await key(workspaceId, "Alphakey");
  await key(workspaceId, "Zulukey");
  const alphaServer = await server(workspaceId, "Alphasrv", "198.51.100.51", alphaKey);
  const zuluKey = (
    await a.db.selectFrom("ssh_key").select("id").where("name", "=", "Zulukey").execute()
  )[0]?.id as string;
  await server(workspaceId, "Zulusrv", "198.51.100.52", zuluKey);
  const alpha = await makeProject(owner, "alphaproj");
  const zulu = await makeProject(owner, "zuluproj");
  await makeService(owner, alpha.environments.development as string, {
    kind: "redis",
    name: "alphaweb",
    serverId: alphaServer,
  });
  await makeService(owner, zulu.environments.development as string, {
    kind: "redis",
    name: "zuluweb",
    serverId: alphaServer,
  });
  const alphaGit = await gitAccount(workspaceId, ownerId, "Alphagit");
  await gitAccount(workspaceId, ownerId, "Zulugit");
  member = await addMember(a.h, owner, "mia@example.com", {
    capabilities: CAPABILITIES,
    scope: {
      projectIds: [alpha.projectId],
      serverIds: [alphaServer],
      sshKeyIds: [alphaKey],
      gitAccountIds: [alphaGit],
    },
  });
  fresh = await addMember(a.h, owner, "nia@example.com", { capabilities: CAPABILITIES });
});

afterAll(async () => {
  await a.drop();
});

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

const LISTS = [
  call("list_projects"),
  call("list_servers"),
  call("list_ssh_keys"),
  call("list_git_providers"),
  call("list_tasks"),
];

/** The lists, each with the Alpha name it must show. */
const SHOWN = ["alphaproj", "Alphasrv", "Alphakey", "Alphagit"];

describe("the Agent's lists show exactly what was given (32.13)", () => {
  test("a member given Alpha of each kind gets Alpha and never Zulu", async () => {
    a.model.queue.push(...LISTS, say("Here is what you have."));
    const sent = await send(member, "what do I have?");
    await waitClosed(a.db, sent.turn.id);
    const rows = await steps(sent.turn.id);
    expect(rows).toHaveLength(LISTS.length);
    for (const row of rows) expect(row).toMatchObject({ state: "succeeded" });
    const results = toolResults();
    for (const name of SHOWN) expect(results).toContain(name);
    expect(results).not.toMatch(HIDDEN);
    // Nothing the turn stored, for the chat or its history, names Zulu either.
    expect(JSON.stringify(await savedEvents(a.db, sent.turn.id))).not.toMatch(HIDDEN);
  });

  test("a new member with the same capabilities gets nothing", async () => {
    a.model.queue.push(...LISTS, say("Nothing yet."));
    const sent = await send(fresh, "what do I have?");
    await waitClosed(a.db, sent.turn.id);
    const results = toolResults();
    expect(results).not.toMatch(HIDDEN);
    expect(results).not.toMatch(/alpha/i);
  });

  test("the owner gets both", async () => {
    a.model.queue.push(...LISTS, say("Both."));
    const sent = await send(owner, "what is there?");
    await waitClosed(a.db, sent.turn.id);
    const results = toolResults();
    for (const name of [...SHOWN, "zuluproj", "Zulusrv", "Zulukey", "Zulugit"]) {
      expect(results).toContain(name);
    }
  });
});

describe("naming what wasn't given gets the answer a name that exists nowhere gets (32.13)", () => {
  /** Each action twice: once naming Zulu, once naming something that doesn't exist. */
  const CASES: [string, (name: string) => Record<string, unknown>, string, string][] = [
    ["read_project", (name) => ({ project: name }), "zuluproj", "nowhereproj"],
    ["find_service", (name) => ({ service: name }), "zuluweb", "nowhereweb"],
    ["read_server", (name) => ({ server: name }), "Zulusrv", "Nowheresrv"],
    [
      "add_server",
      (name) => ({ name: "mine", address: "198.51.100.59", sshUser: "root", sshKey: name }),
      "Zulukey",
      "Nowherekey",
    ],
  ];

  for (const [action, input, zulu, nowhere] of CASES) {
    test(`${action}`, async () => {
      a.model.queue.push(call(action, input(zulu)), call(action, input(nowhere)), say("No."));
      const sent = await send(member, `use ${zulu}`);
      await waitClosed(a.db, sent.turn.id);
      const [named, missing] = await steps(sent.turn.id);
      expect(named?.state).toBe("failed");
      expect(missing?.state).toBe("failed");
      // The same words, but for the name the person typed.
      expect(JSON.stringify(named?.reason).replaceAll(zulu, nowhere)).toBe(
        JSON.stringify(missing?.reason),
      );
      // What the model was told lists only Alpha things as the choices.
      expect(toolResults().replaceAll(zulu, "")).not.toMatch(HIDDEN);
    });
  }
});
