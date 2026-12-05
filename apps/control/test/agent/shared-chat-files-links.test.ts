import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
import type { Browser } from "../support/harness.ts";
import { setUpNamedOwner } from "../support/harness.ts";
import { addMember, makeProject, makeService, workspaceIdOf } from "../support/projects.ts";
import { makePdf } from "./builders.ts";
import {
  type AgentHarness,
  createAgentHarness,
  follow,
  saveModelKey,
  say,
  send,
  waitClosed,
} from "./support.ts";

/**
 * Spec 32.23a, "Shared Agent chats follow the viewer": files attached to the chat, and links in
 * it, follow the same rule as its words. A text file reaches another viewer through their
 * redaction; an image or a PDF opens only for its author, owners and admins, and anyone else sees
 * its name, redacted, and why it doesn't open. A link to something the viewer wasn't given is
 * words only, redacted like any other; a link to what they were given stays a link.
 *
 * The chat is written by Bo, a member given everything, so the author, an admin and the owner
 * are three people. Mia was given alphaproj and the server Nolimit only: beside each hidden thing
 * (the server Superblocks, the project zuluproj with zuluweb at shop.example.org) stands a given
 * one (Nolimit, alphaproj with alphaweb at alpha.example.org).
 */

setDefaultTimeout(400_000);

let a: AgentHarness;
let owner: Browser;
let admin: Browser;
let bo: Browser;
let mia: Browser;
let alphaPage: string;
let zuluPage: string;
let chat: { sessionId: string; turnId: string; text: string; image: string; pdf: string };

/** Everything Mia wasn't given, in any case. */
const HIDDEN = /zulu|superblocks|198\.51\.100\.32|shop\.example\.org/i;

const NOT_THERE = "This file doesn't exist, or you can't open it.";
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const NOTES =
  "Superblocks (198.51.100.32) runs zuluweb: https://shop.example.org/cart\nalphaweb runs on Nolimit.\n";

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

async function upload(browser: Browser, name: string, bytes: Uint8Array, type: string) {
  const reply = await browser.request(
    "POST",
    `/agent/files?name=${encodeURIComponent(name)}`,
    bytes,
    {
      "content-type": type,
    },
  );
  expect(reply.status).toBe(201);
  return reply.body.file.id as string;
}

const ANSWER =
  "Open [the shop](https://shop.example.org/cart) or https://shop.example.org, and <https://shop.example.org/help>. " +
  "The alpha site is [here](https://alpha.example.org) and https://alpha.example.org/status.";

const MIA_ANSWER =
  "Open the shop or another service's address, and another service's address/help. " +
  "The alpha site is [here](https://alpha.example.org) and https://alpha.example.org/status.";

/** The author's own words, with links to pages in the console (the model's words carry no ids). */
const ASKED = () =>
  `Where do I look? [zuluweb's page](${zuluPage}), https://nz.example.com${zuluPage} and [alphaweb's page](${alphaPage}).`;

const MIA_ASKED = () =>
  `Where do I look? another service's page, nz.example.com${zuluPage} and [alphaweb's page](${alphaPage}).`;

beforeAll(async () => {
  a = await createAgentHarness();
  owner = await setUpNamedOwner(a.h);
  await saveModelKey(owner);
  const workspaceId = await workspaceIdOf(owner);
  const alphaKey = await key(workspaceId, "Alphakey");
  const zuluKey = await key(workspaceId, "Zulukey");
  const nolimit = await server(workspaceId, "Nolimit", "198.51.100.31", alphaKey);
  const superblocks = await server(workspaceId, "Superblocks", "198.51.100.32", zuluKey);
  const alpha = await makeProject(owner, "alphaproj");
  const zulu = await makeProject(owner, "zuluproj");
  const alphaEnv = alpha.environments.development as string;
  const zuluEnv = zulu.environments.development as string;
  const alphaweb = await makeService(owner, alphaEnv, {
    kind: "redis",
    name: "alphaweb",
    serverId: nolimit,
  });
  const zuluweb = await makeService(owner, zuluEnv, {
    kind: "redis",
    name: "zuluweb",
    serverId: superblocks,
  });
  for (const [host, serviceId, target] of [
    ["alpha.example.org", alphaweb.service.id, nolimit],
    ["shop.example.org", zuluweb.service.id, superblocks],
  ] as const) {
    await a.db
      .insertInto("hostname")
      .values({
        workspace_id: workspaceId,
        host,
        source: "own",
        automatic: false,
        service_id: serviceId,
        target,
      })
      .execute();
  }
  alphaPage = `/acme/dashboard/projects/${alpha.projectId}/${alphaEnv}/services/${alphaweb.service.id}`;
  zuluPage = `/acme/dashboard/projects/${zulu.projectId}/${zuluEnv}/services/${zuluweb.service.id}`;
  admin = await addMember(a.h, owner, "ada@example.com", { role: "admin" });
  bo = await addMember(a.h, owner, "bo@example.com", {
    scope: {
      projectIds: [alpha.projectId, zulu.projectId],
      serverIds: [nolimit, superblocks],
      sshKeyIds: [alphaKey, zuluKey],
    },
  });
  mia = await addMember(a.h, owner, "mia@example.com", {
    scope: { projectIds: [alpha.projectId], serverIds: [nolimit], sshKeyIds: [alphaKey] },
  });

  const text = await upload(
    bo,
    "superblocks-notes.txt",
    new TextEncoder().encode(NOTES),
    "text/plain",
  );
  const image = await upload(bo, "superblocks.png", PNG, "image/png");
  const pdf = await upload(
    bo,
    "zuluproj-guide.pdf",
    makePdf(["Superblocks setup"]),
    "application/pdf",
  );
  // The link to the hidden hostname comes in two pieces on the live stream.
  const [start, rest] = [ANSWER.slice(0, 22), ANSWER.slice(22)];
  a.model.queue.push(say(start, rest));
  const sent = await send(bo, ASKED(), undefined, { fileIds: [text, image, pdf] });
  await waitClosed(a.db, sent.turn.id);
  const shared = await bo.post(`/agent/sessions/${sent.session.id}/share`, { shared: true });
  expect(shared.status).toBe(200);
  chat = { sessionId: sent.session.id, turnId: sent.turn.id, text, image, pdf };
});

afterAll(async () => {
  await a.drop();
});

interface ShownFile {
  id: string;
  name: string;
  kind: string;
  url: string | null;
  notice: string | null;
}

async function filesFor(viewer: Browser): Promise<Map<string, ShownFile>> {
  const seen = await viewer.get(`/agent/sessions/${chat.sessionId}`);
  expect(seen.status).toBe(200);
  const files = seen.body.turns[0].message.files as ShownFile[];
  return new Map(files.map((file) => [file.id, file]));
}

const decoded = (body: ArrayBuffer) => new TextDecoder().decode(body);

describe("files attached to a shared chat follow the viewer (32.23a)", () => {
  test("another member opens the text file through their redaction; an image or PDF shows only its name and why", async () => {
    const files = await filesFor(mia);
    const text = files.get(chat.text);
    expect(text?.name).toBe("another server-notes.txt");
    expect(text?.url).toBe(`/api/v1/agent/files/${chat.text}`);
    expect(text?.notice ?? null).toBeNull();
    for (const [id, name] of [
      [chat.image, "another server.png"],
      [chat.pdf, "another project-guide.pdf"],
    ] as const) {
      expect(files.get(id)).toMatchObject({
        name,
        url: null,
        notice: ACCESS_MESSAGES.fileOnlyForAuthor,
      });
    }
    expect(JSON.stringify([...files.values()])).not.toMatch(HIDDEN);

    const opened = await mia.get(`/agent/files/${chat.text}`);
    expect(opened.status).toBe(200);
    expect(decoded(opened.body)).toBe(
      "another server (another server's address) runs another service: another service's address/cart\nalphaweb runs on Nolimit.\n",
    );
    expect(opened.headers.get("content-disposition")).toBe(
      'attachment; filename="another server-notes.txt"',
    );
  });

  test("a direct request for someone else's image or PDF answers as if it doesn't exist", async () => {
    const nowhere = await mia.get("/agent/files/00000000-0000-4000-8000-000000000000");
    expect(nowhere.status).toBe(404);
    expect(nowhere.body.error.message).toBe(NOT_THERE);
    for (const id of [chat.image, chat.pdf]) {
      const asked = await mia.get(`/agent/files/${id}`);
      expect(asked.status).toBe(404);
      expect(asked.body.error).toMatchObject({
        code: nowhere.body.error.code,
        message: NOT_THERE,
      });
    }
  });

  test("the author, an admin and the owner open every file as it was attached", async () => {
    for (const viewer of [bo, admin, owner]) {
      const files = await filesFor(viewer);
      expect(files.get(chat.text)).toMatchObject({
        name: "superblocks-notes.txt",
        url: `/api/v1/agent/files/${chat.text}`,
      });
      expect(files.get(chat.image)).toMatchObject({
        name: "superblocks.png",
        url: `/api/v1/agent/files/${chat.image}`,
      });
      expect(files.get(chat.image)?.notice ?? null).toBeNull();
      expect(files.get(chat.pdf)).toMatchObject({
        name: "zuluproj-guide.pdf",
        url: `/api/v1/agent/files/${chat.pdf}`,
      });
      const text = await viewer.get(`/agent/files/${chat.text}`);
      expect(decoded(text.body)).toBe(NOTES);
      const image = await viewer.get(`/agent/files/${chat.image}`);
      expect(image.status).toBe(200);
      expect(new Uint8Array(image.body)).toEqual(PNG);
      expect((await viewer.get(`/agent/files/${chat.pdf}`)).status).toBe(200);
    }
  });
});

describe("links in a shared chat follow the viewer (32.23a)", () => {
  test("a link to a hidden hostname or a console page of a hidden project is words only; a given one stays a link", async () => {
    const seen = await mia.get(`/agent/sessions/${chat.sessionId}`);
    expect(seen.body.turns[0].answerText).toBe(MIA_ANSWER);
    expect(seen.body.turns[0].message.text).toBe(MIA_ASKED());
    expect(JSON.stringify(seen.body)).not.toMatch(HIDDEN);
    expect(JSON.stringify(seen.body)).not.toContain(`(${zuluPage})`);
    expect(JSON.stringify(seen.body)).not.toContain("https://nz.example.com");
  });

  test("the live stream draws the same words, even with a link split across pieces", async () => {
    const streamed = await follow(a.h, mia, chat.turnId);
    const words = streamed
      .filter((event) => event.type === "text")
      .map((event) => event.data.delta)
      .join("");
    expect(words).toBe(MIA_ANSWER);
    expect(JSON.stringify(streamed)).not.toMatch(HIDDEN);
  });

  test("the author, an admin and the owner read every link as written, saved and live", async () => {
    for (const viewer of [bo, admin, owner]) {
      const seen = await viewer.get(`/agent/sessions/${chat.sessionId}`);
      expect(seen.body.turns[0].answerText).toBe(ANSWER);
      expect(seen.body.turns[0].message.text).toBe(ASKED());
      const streamed = await follow(a.h, viewer, chat.turnId);
      expect(
        streamed
          .filter((event) => event.type === "text")
          .map((event) => event.data.delta)
          .join(""),
      ).toBe(ANSWER);
    }
  });
});
