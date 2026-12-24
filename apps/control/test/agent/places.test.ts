import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { AGENT_MESSAGES, type AgentPlace } from "@nearzero/shared";
import { guidedWords, placesNote } from "../../src/agent/places.ts";
import { type Browser, setUpNamedOwner } from "../support/harness.ts";
import { addMember, makeProject, workspaceIdOf } from "../support/projects.ts";
import {
  type AgentHarness,
  createAgentHarness,
  saveModelKey,
  say,
  send,
  waitClosed,
} from "./support.ts";

/**
 * Projects and servers attached to a message (spec 19.3, 51.6): they reach the model with the
 * message, stay on it after a reload, follow the viewer's access, and are written into a request
 * to deploy a repository so the guided steps deploy exactly there.
 */

setDefaultTimeout(400_000);

const place = (kind: AgentPlace["kind"], name: string, id: string = name): AgentPlace => ({
  kind,
  id,
  name,
});

describe("what the model and the guided steps read", () => {
  const LINK = "https://github.com/acme/web";

  test("the model is told exactly which ones, the Nearzero host by its name", () => {
    expect(placesNote([])).toBe("");
    expect(placesNote([place("server", "web-1")])).toBe(
      '[Attached to this message: the server "web-1". The message is about exactly this one, unless its words say otherwise.]',
    );
    expect(placesNote([place("project", "Shop"), place("server", "Nearzero host", "host")])).toBe(
      '[Attached to this message: the project "Shop", the Nearzero host. The message is about exactly these, unless its words say otherwise.]',
    );
  });

  test("a request to deploy a repository says where", () => {
    expect(guidedWords("hello", [])).toBe("hello");
    expect(
      guidedWords(`Deploy ${LINK}.`, [place("project", "shop"), place("server", "web-1")]),
    ).toBe(`Deploy ${LINK} in the shop project on the web-1 server`);
    expect(guidedWords(`deploy ${LINK}`, [place("server", "Nearzero host", "host")])).toBe(
      `deploy ${LINK} on the Nearzero host`,
    );
  });

  test("anything else with something attached is the model's", () => {
    const shop = place("project", "shop");
    expect(guidedWords("check the logs", [shop])).toBeNull();
    // Never read as "create a project called …" or a request to delete another one.
    expect(guidedWords("create a project", [shop])).toBeNull();
    expect(guidedWords("delete old-site", [shop])).toBeNull();
    // Two to choose from, a name a sentence can't carry, or words that say another place.
    expect(guidedWords(`deploy ${LINK}`, [shop, place("project", "blog")])).toBeNull();
    expect(guidedWords(`deploy ${LINK}`, [place("project", "My shop")])).toBeNull();
    expect(guidedWords(`deploy ${LINK} in the blog project`, [shop])).toBeNull();
  });
});

describe("a message with a project and a server attached", () => {
  let a: AgentHarness;
  let owner: Browser;
  let mia: Browser;
  let shop: string;
  let blog: string;
  let web1: string;

  beforeAll(async () => {
    a = await createAgentHarness();
    owner = await setUpNamedOwner(a.h);
    await saveModelKey(owner);
    shop = (await makeProject(owner, "Shop")).projectId;
    blog = (await makeProject(owner, "Blog")).projectId;
    const workspaceId = await workspaceIdOf(owner);
    const key = await a.db
      .insertInto("ssh_key")
      .values({
        workspace_id: workspaceId,
        name: "main",
        key_type: "ed25519",
        public_key: "ssh-ed25519 AAAA",
        fingerprint: "SHA256:main",
        private_key_sealed: "nzs1.x",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    web1 = (
      await a.db
        .insertInto("server")
        .values({
          workspace_id: workspaceId,
          name: "web-1",
          address: "198.51.100.31",
          ssh_user: "root",
          ssh_key_id: key.id,
          label: "web1",
          setup_state: "ready",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    mia = await addMember(a.h, owner, "mia@example.com", { scope: { projectIds: [blog] } });
  });

  afterAll(async () => {
    await a.drop();
  });

  const both = () => [
    { kind: "project", id: shop },
    { kind: "server", id: web1 },
  ];
  const shown = () => [place("project", "Shop", shop), place("server", "web-1", web1)];
  const lastWords = () => {
    const messages = a.model.turns.at(-1)?.body.messages as { role: string; content: string }[];
    return messages.findLast((message) => message.role === "user")?.content;
  };

  test("the model is told, and the message keeps them after a reload and a retry", async () => {
    a.model.queue.push(say("All well."));
    const sent = await send(owner, "is it healthy?", undefined, { places: both() });
    expect(sent.message).toMatchObject({ text: "is it healthy?", places: shown() });
    await waitClosed(a.db, sent.turn.id);
    expect(lastWords()).toBe(`is it healthy?\n\n${placesNote(shown())}`);
    const detail = await owner.get(`/agent/sessions/${sent.session.id}`);
    expect(detail.body.turns[0].message.places).toEqual(shown());

    a.model.queue.push(say("Still well."));
    const again = await send(owner, "", sent.session.id, { retryOf: sent.turn.id });
    expect(again.message).toMatchObject({ text: "is it healthy?", places: shown() });
    await waitClosed(a.db, again.turn.id);
  });

  test("something attached is enough to send, and names the session", async () => {
    a.model.queue.push(say("Here is Shop."));
    const sent = await send(owner, "", undefined, { places: [both()[0]] });
    await waitClosed(a.db, sent.turn.id);
    const { title } = await a.db
      .selectFrom("agent_session")
      .select("title")
      .where("id", "=", sent.session.id)
      .executeTakeFirstOrThrow();
    expect(title).toBeTruthy();
    expect(lastWords()).toContain('the project "Shop"');
  });

  test("one the person can't see, or that is gone, refuses the message", async () => {
    for (const places of [both(), [{ kind: "server", id: "host" }]]) {
      const refused = await mia.post("/agent/messages", { text: "look", places });
      expect(refused.status).toBe(400);
      expect(refused.body.error.fields.places).toBe(AGENT_MESSAGES.placeGone);
    }
    const gone = await owner.post("/agent/messages", {
      text: "look",
      places: [{ kind: "project", id: crypto.randomUUID() }],
    });
    expect(gone.body.error.fields.places).toBe(AGENT_MESSAGES.placeGone);
  });

  test("a shared chat never names one its viewer wasn't given", async () => {
    a.model.queue.push(say("Both are up."));
    const sent = await send(owner, "compare", undefined, {
      places: [...both(), { kind: "project", id: blog }],
    });
    await waitClosed(a.db, sent.turn.id);
    await owner.post(`/agent/sessions/${sent.session.id}/share`, { shared: true });
    const detail = await mia.get(`/agent/sessions/${sent.session.id}`);
    const [project, server, given] = detail.body.turns[0].message.places;
    expect(given).toEqual(place("project", "Blog", blog));
    for (const hidden of [project, server]) {
      expect(hidden.id).toBe("");
      expect(hidden.name).not.toMatch(/shop|web-1/i);
    }
  });
});
