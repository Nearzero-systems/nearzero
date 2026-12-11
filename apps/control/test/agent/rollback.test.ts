import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { ROLLBACK_NO_DATABASES, ROLLBACK_ONLY_PREVIOUS } from "@nearzero/shared";
import { timeAgo } from "../../src/agent/catalog/deploys.ts";
import type { Browser } from "../support/harness.ts";
import { setUpNamedOwner } from "../support/harness.ts";
import { makeProject, makeService } from "../support/projects.ts";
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
 * "roll back web" (spec 33.2, 33.2a): the Agent finds the last good version, names it with its
 * commit and time, asks in a form, and then uses the same action as the console's button; the
 * model follows the deployment. A database, or a service with no earlier version, gets the API's
 * words. resume_push_deploys resumes paused push deploys.
 */

setDefaultTimeout(400_000);

let a: AgentHarness;

beforeAll(async () => {
  a = await createAgentHarness("nz_rollback_");
});

afterAll(async () => {
  await a.drop();
});

beforeEach(async () => {
  await a.reset();
});

// biome-ignore lint/suspicious/noExplicitAny: tests read whatever was saved.
type Saved = { type: string; data: any };

async function owner() {
  const browser = await setUpNamedOwner(a.h);
  await saveModelKey(browser);
  return browser;
}

async function waitFor<T>(what: string, check: () => Promise<T | null | undefined>) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

async function nextForm(turnId: string) {
  return waitFor(`a form on ${turnId}`, async () => {
    const turn = await a.db
      .selectFrom("agent_turn")
      .select("state")
      .where("id", "=", turnId)
      .executeTakeFirst();
    const events = (await savedEvents(a.db, turnId)) as Saved[];
    if (turn && !["working", "waiting"].includes(turn.state)) {
      throw new Error(`the turn ended (${turn.state}) instead of asking`);
    }
    const form = events.filter((event) => event.type === "form.requested").at(-1);
    if (turn?.state !== "waiting" || !form) return null;
    // biome-ignore lint/suspicious/noExplicitAny: tests read whatever form was asked.
    return form.data as { formId: string; form: Record<string, any> };
  });
}

/** An image app "web" with version A (previous, two days old) and version B (active). */
async function webWithHistory(browser: Browser) {
  const { environments } = await makeProject(browser, "shop");
  const created = await makeService(browser, environments.development as string, {
    kind: "application",
    name: "web",
    settings: { image: "nginx:alpine", servicePort: 80 },
  });
  const service = created.service as {
    id: string;
    appName: string;
    projectId: string;
    environmentId: string;
  };
  const workspace = await a.db.selectFrom("workspace").select("id").executeTakeFirstOrThrow();
  const base = {
    workspace_id: workspace.id,
    service_id: service.id,
    project_id: service.projectId,
    environment_id: service.environmentId,
    service_kind: "application" as const,
    service_name: "web",
    app_name: service.appName,
    project_name: "shop",
    environment_name: "development",
    server_name: "Nearzero host",
    trigger: "manual" as const,
  };
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000 - 60_000);
  const versionA = await a.db
    .insertInto("deployment")
    .values({
      ...base,
      status: "previous",
      title: "Fix checkout totals",
      commit_hash: "4f2a91c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6",
      image: `nearzero/${service.appName}:aaaaaaaa`,
      source: JSON.stringify({ type: "image", repository: "nginx:alpine" }),
      created_at: twoDaysAgo,
      finished_at: twoDaysAgo,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await a.db
    .insertInto("deployment")
    .values({
      ...base,
      status: "active",
      title: "Break checkout",
      commit_hash: "9".repeat(40),
      finished_at: new Date(),
    })
    .execute();
  return { service, versionA: versionA.id };
}

describe("rollback_service (spec 33.2a)", () => {
  test("names the last good version and its time, asks, then rolls back as the button does", async () => {
    const browser = await owner();
    const { service, versionA } = await webWithHistory(browser);
    a.model.queue.push(call("rollback_service", { service: "web" }));
    const sent = await send(browser, "roll back web");
    const form = await nextForm(sent.turn.id);
    expect(form.form).toEqual({
      kind: "picker",
      purpose: "confirm",
      title:
        'Roll web back to 4f2a91c "Fix checkout totals", deployed 2 days ago? Your current variables and settings are kept.',
      options: [
        { value: "rollback", label: "Roll back" },
        { value: "cancel", label: "Cancel" },
      ],
      searchable: false,
    });
    // Nothing happens before the person says so.
    const before = await a.db
      .selectFrom("deployment")
      .select("id")
      .where("trigger", "=", "rollback")
      .execute();
    expect(before).toEqual([]);

    a.model.queue.push(say("Rolling back."));
    const answered = await browser.post(`/agent/turns/${sent.turn.id}/forms/${form.formId}`, {
      outcome: "chosen",
      option: "rollback",
      label: "Roll back",
    });
    expect(answered.status).toBe(202);
    await waitClosed(a.db, sent.turn.id);
    const rows = await a.db
      .selectFrom("deployment")
      .select(["trigger", "rollback_of", "title", "requested_by", "status"])
      .where("service_id", "=", service.id)
      .where("trigger", "=", "rollback")
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      trigger: "rollback",
      rollback_of: versionA,
      title: "Rolled back to 4f2a91c",
      status: "queued",
    });
    expect(rows[0]?.requested_by).not.toBeNull();
    // The model got the result, with the step to follow it.
    const toolMessages = (a.model.turns.at(-1)?.body.messages ?? []).filter(
      (message: { role: string }) => message.role === "tool",
    );
    expect(toolMessages.at(-1)?.content).toContain("Follow it with follow_deployment");
    expect(toolMessages.at(-1)?.content).toContain("Rollback started");
    const audit = await a.db
      .selectFrom("audit_event")
      .select("action")
      .where("action", "in", ["service.rollback-requested", "agent.rollback-service"])
      .orderBy("id")
      .execute();
    expect(audit.map((row) => row.action)).toEqual([
      "service.rollback-requested",
      "agent.rollback-service",
    ]);
  });

  test("Cancel changes nothing; a commit picks the version; no earlier version gets the API's words", async () => {
    const browser = await owner();
    const { service } = await webWithHistory(browser);
    a.model.queue.push(call("rollback_service", { service: "web", version: "4f2a" }));
    const sent = await send(browser, "rollback web to 4f2a");
    const form = await nextForm(sent.turn.id);
    expect(form.form.title).toStartWith('Roll web back to 4f2a91c "Fix checkout totals"');
    a.model.queue.push(say("Kept as it is."));
    await browser.post(`/agent/turns/${sent.turn.id}/forms/${form.formId}`, {
      outcome: "chosen",
      option: "cancel",
      label: "Cancel",
    });
    await waitClosed(a.db, sent.turn.id);
    const toolMessages = (a.model.turns.at(-1)?.body.messages ?? []).filter(
      (message: { role: string }) => message.role === "tool",
    );
    expect(toolMessages.at(-1)?.content).toContain("chose not to roll web back");
    const rollbacks = await a.db
      .selectFrom("deployment")
      .select("id")
      .where("service_id", "=", service.id)
      .where("trigger", "=", "rollback")
      .execute();
    expect(rollbacks).toEqual([]);

    // The active version is no earlier version.
    a.model.queue.push(
      call("rollback_service", { service: "web", version: "9999999" }),
      say("No."),
    );
    const active = await send(browser, "roll back web to 9999999", sent.session.id);
    await waitClosed(a.db, active.turn.id);
    const refused = ((await savedEvents(a.db, active.turn.id)) as Saved[]).find(
      (event) => event.type === "step.finished",
    );
    expect(refused?.data.state).toBe("failed");
    expect(refused?.data.reason).toBe(ROLLBACK_ONLY_PREVIOUS);
  });

  test("a database has no rollback", async () => {
    const browser = await owner();
    const { environments } = await makeProject(browser, "data");
    await makeService(browser, environments.development as string, {
      kind: "postgres",
      name: "db",
      settings: { password: "pg-pass-1234" },
    });
    a.model.queue.push(call("rollback_service", { service: "db" }), say("Databases can't."));
    const sent = await send(browser, "roll back db");
    await waitClosed(a.db, sent.turn.id);
    const row = ((await savedEvents(a.db, sent.turn.id)) as Saved[]).find(
      (event) => event.type === "step.finished",
    );
    expect(row?.data.state).toBe("failed");
    expect(row?.data.reason).toBe(ROLLBACK_NO_DATABASES);
  });

  test("resume_push_deploys clears the pause", async () => {
    const browser = await owner();
    const { service, versionA } = await webWithHistory(browser);
    await a.db
      .updateTable("service")
      .set({ push_paused_by: versionA })
      .where("id", "=", service.id)
      .execute();
    a.model.queue.push(call("resume_push_deploys", { service: "web" }), say("Resumed."));
    const sent = await send(browser, "resume push deploys of web");
    await waitClosed(a.db, sent.turn.id);
    const row = await a.db
      .selectFrom("service")
      .select("push_paused_by")
      .where("id", "=", service.id)
      .executeTakeFirstOrThrow();
    expect(row.push_paused_by).toBeNull();
    const step = ((await savedEvents(a.db, sent.turn.id)) as Saved[]).find(
      (event) => event.type === "step.finished",
    );
    expect(step?.data).toMatchObject({ state: "succeeded", label: "Resumed push deploys" });
  });

  test("times read as people say them", () => {
    const now = Date.parse("2026-12-11T12:00:00Z");
    expect(timeAgo(new Date(now - 20_000), now)).toBe("just now");
    expect(timeAgo(new Date(now - 60_000), now)).toBe("1 minute ago");
    expect(timeAgo(new Date(now - 5 * 3_600_000), now)).toBe("5 hours ago");
    expect(timeAgo(new Date(now - 49 * 3_600_000), now)).toBe("2 days ago");
  });
});
