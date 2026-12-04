import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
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
 * Spec 32.23a through the Agent: no counts of what isn't given. The key Mia was given signs in
 * to Nolimit, which she was given, and to Zulusrv, which she wasn't; zuluweb, a service she
 * wasn't given, runs beside her alphaweb on Nolimit in the same project. The Agent lists, refuses
 * and plans without naming, counting or hinting at Zulusrv or zuluweb; the owner gets names.
 */

setDefaultTimeout(400_000);

const HIDDEN = /zulu|198\.51\.100\.62/i;

// biome-ignore lint/suspicious/noExplicitAny: saved events are read as they were stored.
type Saved = { seq: number; type: string; data: any };

let a: AgentHarness;
let owner: Browser;
let mia: Browser;

async function server(workspaceId: string, name: string, address: string, keyId: string) {
  return (
    await a.db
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
      .executeTakeFirstOrThrow()
  ).id;
}

beforeAll(async () => {
  a = await createAgentHarness();
  owner = await setUpNamedOwner(a.h);
  await saveModelKey(owner);
  const saved = await owner.put("/workspace/agent-policies", {
    switches: {
      "servers.remove": true,
      "projects.delete-without-production": true,
      "ssh-keys.read": true,
    },
  });
  expect(saved.status).toBe(200);
  const workspaceId = await workspaceIdOf(owner);
  const keyId = (
    await a.db
      .insertInto("ssh_key")
      .values({
        workspace_id: workspaceId,
        name: "Alphakey",
        key_type: "ed25519",
        public_key: "ssh-ed25519 AAAA",
        fingerprint: "SHA256:alphakey",
        private_key_sealed: "nzs1.x",
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
  const nolimit = await server(workspaceId, "Nolimit", "198.51.100.61", keyId);
  await server(workspaceId, "Zulusrv", "198.51.100.62", keyId);
  const shop = await makeProject(owner, "shop");
  const development = shop.environments.development as string;
  const alphaweb = await makeService(owner, development, {
    kind: "redis",
    name: "alphaweb",
    serverId: nolimit,
  });
  await makeService(owner, development, { kind: "redis", name: "zuluweb", serverId: nolimit });
  mia = await addMember(a.h, owner, "mia@example.com", {
    capabilities: ["ssh-keys.use", "servers.manage", "projects.delete", "services.delete"],
    scope: { serviceIds: [alphaweb.service.id], serverIds: [nolimit], sshKeyIds: [keyId] },
  });
});

afterAll(async () => {
  await a.drop();
});

/** What the model was given back from its actions in the latest request. */
function toolResults(): string {
  const last = a.model.turns.at(-1)?.body;
  return (last?.messages ?? [])
    .filter((message: { role: string }) => message.role === "tool")
    .map((message: { content: string }) => message.content)
    .join("\n");
}

async function step(browser: Browser, tool: string, args: Record<string, unknown>) {
  a.model.queue.push(call(tool, args), say("Done."));
  const sent = await send(browser, `${tool} please`);
  await waitClosed(a.db, sent.turn.id);
  const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
  return {
    finished: events.find((event) => event.type === "step.finished"),
    events,
    results: toolResults(),
  };
}

describe("the Agent counts nothing Mia wasn't given (32.23a)", () => {
  test("list_ssh_keys names Nolimit only, with no sign of another server", async () => {
    const { results, events } = await step(mia, "list_ssh_keys", {});
    expect(results).toContain("Alphakey");
    expect(results).toContain("Nolimit");
    expect(results).not.toContain("alsoUsedByServersYouCantSee");
    expect(results).not.toMatch(HIDDEN);
    expect(JSON.stringify(events)).not.toMatch(HIDDEN);
    const own = await step(owner, "list_ssh_keys", {});
    expect(own.results).toContain("Zulusrv");
  });

  test("remove_server on Nolimit is refused in one sentence, naming and counting nothing", async () => {
    const { finished, events } = await step(mia, "remove_server", { server: "Nolimit" });
    expect(finished?.data.state).toBe("failed");
    expect(finished?.data.reason).toBe(ACCESS_MESSAGES.serverHasUngiven);
    expect(JSON.stringify(events)).not.toMatch(HIDDEN);
    expect(JSON.stringify(events)).not.toContain("other service");
    const own = await step(owner, "remove_server", { server: "Nolimit" });
    expect(own.finished?.data.reason).toBe(
      "Nolimit still has 2 services (alphaweb, zuluweb). Delete those services or move them to another server first.",
    );
  });

  test("delete_project on shop is refused with 32.23a's sentence, its plan never shown", async () => {
    const { finished, events, results } = await step(mia, "delete_project", { project: "shop" });
    expect(finished?.data.state).toBe("failed");
    expect(finished?.data.reason).toBe(ACCESS_MESSAGES.projectHasUngiven);
    expect(JSON.stringify(events)).not.toMatch(HIDDEN);
    expect(results).not.toMatch(HIDDEN);
    expect(events.some((event) => event.type === "form")).toBe(false);
  });
});
