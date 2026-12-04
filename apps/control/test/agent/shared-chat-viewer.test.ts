import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
import type { Browser } from "../support/harness.ts";
import { personIdOf, setUpNamedOwner } from "../support/harness.ts";
import { addMember, makeProject, makeService, workspaceIdOf } from "../support/projects.ts";
import {
  type AgentHarness,
  call,
  createAgentHarness,
  follow,
  saveModelKey,
  say,
  send,
  waitClosed,
} from "./support.ts";

/**
 * Spec 32.23a: a chat shared with the workspace reaches another viewer only through that
 * viewer's redaction. The author's message, the model's words, the title and the files' names
 * name nothing the viewer wasn't given, of any kind, in any letter case, and the chat says at its
 * top that parts of it are hidden. Every hidden thing sits beside a given one: a hidden service
 * on the given server, a hidden server beside the given one, and so on.
 */

setDefaultTimeout(400_000);

/** Everything the member wasn't given, in any case. */
const HIDDEN = /zulu|superblocks|198\.51\.100\.32/i;

let a: AgentHarness;
let owner: Browser;
let member: Browser;
let admin: Browser;

async function key(workspaceId: string, name: string): Promise<string> {
  return (
    await a.db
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
      .executeTakeFirstOrThrow()
  ).id;
}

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
  const workspaceId = await workspaceIdOf(owner);
  const ownerId = await personIdOf(a.h, "owner@example.com");
  const alphaKey = await key(workspaceId, "Alphakey");
  const zuluKey = await key(workspaceId, "Zulukey");
  const nolimit = await server(workspaceId, "Nolimit", "198.51.100.31", alphaKey);
  await server(workspaceId, "Superblocks", "198.51.100.32", zuluKey);
  const alpha = await makeProject(owner, "alphaproj");
  const zulu = await makeProject(owner, "zuluproj");
  await makeService(owner, alpha.environments.development as string, {
    kind: "redis",
    name: "alphaweb",
    serverId: nolimit,
  });
  // A hidden service on the server the member was given, with an address of its own.
  const zuluweb = await makeService(owner, zulu.environments.development as string, {
    kind: "redis",
    name: "zuluweb",
    serverId: nolimit,
  });
  await a.db
    .insertInto("hostname")
    .values({
      workspace_id: workspaceId,
      host: "shop.example.org",
      source: "own",
      automatic: false,
      service_id: zuluweb.service.id,
      target: nolimit,
    })
    .execute();
  const given: Record<string, string> = {};
  for (const [table, name] of [
    ["backup_destination", "Alphadest"],
    ["backup_destination", "Zuludest"],
    ["notification_channel", "Alphachan"],
    ["notification_channel", "Zuluchan"],
    ["dns_zone", "alpha-zone.example.net"],
    ["dns_zone", "zulu-zone.example.net"],
  ] as const) {
    const values =
      table === "backup_destination"
        ? {
            workspace_id: workspaceId,
            name,
            provider: "minio" as const,
            endpoint: "https://store.example.com",
            bucket: `${name.toLowerCase()}-bucket`,
            region: "us-east-1",
            keys_sealed: "nzs1.x",
            created_by: ownerId,
          }
        : table === "notification_channel"
          ? {
              workspace_id: workspaceId,
              name,
              type: "webhook" as const,
              settings: JSON.stringify({ url: "https://hooks.example.com/x" }),
              events: ["deploy.failed"],
              created_by: ownerId,
            }
          : {
              workspace_id: workspaceId,
              name,
              admin_email: `hostmaster@${name}`,
              nameservers: [`ns1.${name}`, `ns2.${name}`],
              health: JSON.stringify({}),
              created_by: ownerId,
            };
    const row = await a.db
      .insertInto(table)
      .values(values as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    given[name] = row.id;
  }
  member = await addMember(a.h, owner, "mia@example.com", {
    capabilities: ["services.create"],
    scope: {
      projectIds: [alpha.projectId],
      serverIds: [nolimit],
      sshKeyIds: [alphaKey],
      backupDestinationIds: [given.Alphadest as string],
      notificationChannelIds: [given.Alphachan as string],
      dnsZoneIds: [given["alpha-zone.example.net"] as string],
    },
  });
  admin = await addMember(a.h, owner, "ada@example.com", { role: "admin" });
});

afterAll(async () => {
  await a.drop();
});

const ASKED = "What runs on Superblocks? Check ZULUPROJ, zuluweb and alphaweb.";
const ANSWER =
  "You have Nolimit and SUPERBLOCKS (198.51.100.32); zuluproj runs on superblocks with Zuluweb at shop.example.org. " +
  "Backups go to zuludest, alerts to ZULUCHAN, DNS lives in Zulu-Zone.example.net and Zulukey signs in. " +
  "alphaproj and alphaweb are on Nolimit, with Alphadest, Alphachan, alpha-zone.example.net and Alphakey.";

async function sharedChat(): Promise<{ sessionId: string; turnId: string }> {
  a.model.queue.push(call("list_servers"), say(ANSWER));
  const sent = await send(owner, ASKED);
  await waitClosed(a.db, sent.turn.id);
  const renamed = await owner.patch(`/agent/sessions/${sent.session.id}`, {
    title: "Superblocks and ZuluProj",
  });
  expect(renamed.status).toBe(200);
  const shared = await owner.post(`/agent/sessions/${sent.session.id}/share`, { shared: true });
  expect(shared.status).toBe(200);
  return { sessionId: sent.session.id, turnId: sent.turn.id };
}

describe("shared Agent chats follow the viewer (32.23a)", () => {
  test("a member reads the author's message, the model's words and the title redacted, with the notice on top", async () => {
    const { sessionId, turnId } = await sharedChat();
    const seen = await member.get(`/agent/sessions/${sessionId}`);
    expect(seen.status).toBe(200);
    const turn = seen.body.turns[0];
    expect(turn.message.text).toBe(
      "What runs on another server? Check another project, another service and alphaweb.",
    );
    expect(turn.answerText).toBe(
      "You have Nolimit and another server (another server's address); another project runs on another server with another service at another service's address. " +
        "Backups go to another destination, alerts to another channel, DNS lives in another DNS zone and another SSH key signs in. " +
        "alphaproj and alphaweb are on Nolimit, with Alphadest, Alphachan, alpha-zone.example.net and Alphakey.",
    );
    expect(seen.body.session.hiddenNotice).toBe(ACCESS_MESSAGES.sharedChatHidden);
    expect(seen.body.session.title).toBe("another server and another project");
    expect(JSON.stringify(seen.body)).not.toMatch(HIDDEN);
    // The list of shared chats, and the live stream, follow the viewer too.
    const list = await member.get("/agent/sessions");
    const listed = list.body.shared.find((item: { id: string }) => item.id === sessionId);
    expect(listed.title).toBe("another server and another project");
    expect(JSON.stringify(list.body)).not.toMatch(HIDDEN);
    const streamed = await follow(a.h, member, turnId);
    expect(streamed.some((event) => event.type === "text")).toBe(true);
    expect(JSON.stringify(streamed)).not.toMatch(HIDDEN);
  });

  test("an admin and the author read it as it was written, with no notice", async () => {
    const { sessionId } = await sharedChat();
    for (const reader of [admin, owner]) {
      const seen = await reader.get(`/agent/sessions/${sessionId}`);
      expect(seen.status).toBe(200);
      expect(seen.body.turns[0].message.text).toBe(ASKED);
      expect(seen.body.turns[0].answerText).toBe(ANSWER);
      expect(seen.body.session.title).toBe("Superblocks and ZuluProj");
      expect(seen.body.session.hiddenNotice ?? null).toBeNull();
    }
  });

  test("a step on something not given brings the notice even when no word names it; a chat about given things has none", async () => {
    a.model.queue.push(call("read_project", { project: "zuluproj" }), say("Done."));
    const hidden = await send(owner, "read it");
    await waitClosed(a.db, hidden.turn.id);
    await owner.post(`/agent/sessions/${hidden.session.id}/share`, { shared: true });
    const seenHidden = await member.get(`/agent/sessions/${hidden.session.id}`);
    expect(seenHidden.body.turns[0].answerText).toBe("Done.");
    expect(seenHidden.body.session.hiddenNotice).toBe(ACCESS_MESSAGES.sharedChatHidden);

    a.model.queue.push(call("read_project", { project: "alphaproj" }), say("alphaproj is fine."));
    const given = await send(owner, "read alphaproj");
    await waitClosed(a.db, given.turn.id);
    await owner.post(`/agent/sessions/${given.session.id}/share`, { shared: true });
    const seenGiven = await member.get(`/agent/sessions/${given.session.id}`);
    expect(seenGiven.body.turns[0].answerText).toBe("alphaproj is fine.");
    expect(seenGiven.body.session.hiddenNotice).toBeNull();
  });
});
