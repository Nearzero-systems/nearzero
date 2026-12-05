import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
import type { Browser } from "../support/harness.ts";
import { setUpNamedOwner } from "../support/harness.ts";
import {
  addMember,
  giveAccess,
  makeProject,
  makeService,
  workspaceIdOf,
} from "../support/projects.ts";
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
let workspaceId = "";
let keyId = "";
let nolimit = "";
let alphawebId = "";
const MIA_CAPABILITIES = [
  "ssh-keys.use",
  "servers.manage",
  "projects.delete",
  "services.delete",
] as const;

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
  workspaceId = await workspaceIdOf(owner);
  keyId = (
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
  nolimit = await server(workspaceId, "Nolimit", "198.51.100.61", keyId);
  await server(workspaceId, "Zulusrv", "198.51.100.62", keyId);
  const shop = await makeProject(owner, "shop");
  const development = shop.environments.development as string;
  const alphaweb = await makeService(owner, development, {
    kind: "redis",
    name: "alphaweb",
    serverId: nolimit,
  });
  await makeService(owner, development, { kind: "redis", name: "zuluweb", serverId: nolimit });
  alphawebId = alphaweb.service.id;
  mia = await addMember(a.h, owner, "mia@example.com", {
    capabilities: [...MIA_CAPABILITIES],
    scope: { serviceIds: [alphawebId], serverIds: [nolimit], sshKeyIds: [keyId] },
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

describe("the Agent names nothing Mia wasn't given in errors and logs (32.23a)", () => {
  test("add_port on a port zuluapp publishes says another service; a deploy error naming it reads the same", async () => {
    // Two apps on Nolimit, made after the server's count above: alphaapp is Mia's, zuluapp isn't.
    const tools = await makeProject(owner, "tools");
    const app = async (name: string) =>
      (
        await makeService(owner, tools.environments.development as string, {
          kind: "application",
          name,
          serverId: nolimit,
          settings: { image: "nginx:alpine", servicePort: 80 },
        })
      ).service as { id: string; appName: string };
    const alphaapp = await app("alphaapp");
    const zuluapp = await app("zuluapp");
    await giveAccess(a.h, owner, "mia@example.com", {
      capabilities: [...MIA_CAPABILITIES, "services.create"],
      scope: { serviceIds: [alphawebId, alphaapp.id], serverIds: [nolimit], sshKeyIds: [keyId] },
    });
    expect(
      (
        await owner.put(`/services/${zuluapp.id}/ports`, {
          ports: [{ publishedPort: 8080, containerPort: 80 }],
        })
      ).status,
    ).toBe(200);
    const conflict = (name: string) =>
      `Port 8080/TCP is already published by "${name}" on this server. Pick another port.`;

    const added = await step(mia, "add_port", {
      service: "alphaapp",
      containerPort: 80,
      publishedPort: 8080,
    });
    expect(added.finished?.data.state).toBe("failed");
    expect(added.finished?.data.reason).toBe(conflict("another service"));
    expect(added.results).not.toMatch(HIDDEN);
    expect(JSON.stringify(added.events)).not.toMatch(HIDDEN);

    // A deploy that found the conflict itself saved zuluapp's name, for whoever may read it.
    await a.db
      .insertInto("deployment")
      .values({
        workspace_id: workspaceId,
        service_id: alphaapp.id,
        project_id: tools.projectId,
        environment_id: tools.environments.development as string,
        service_kind: "application",
        service_name: "alphaapp",
        app_name: alphaapp.appName,
        project_name: "tools",
        environment_name: "development",
        server_id: nolimit,
        server_name: "Nolimit",
        trigger: "manual",
        status: "failed",
        error: conflict("zuluapp"),
        finished_at: new Date(),
      })
      .execute();
    const read = await step(mia, "read_deployment_log", { service: "alphaapp" });
    expect(read.finished?.data.state).toBe("succeeded");
    // Tool results are JSON, so the quotes in the sentence are escaped.
    const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
    expect(read.results).toContain(inJson(conflict("another service")));
    expect(read.results).not.toMatch(HIDDEN);
    expect(JSON.stringify(read.events)).not.toMatch(HIDDEN);
    const own = await step(owner, "read_deployment_log", { service: "alphaapp" });
    expect(own.results).toContain(inJson(conflict("zuluapp")));
  });
});
