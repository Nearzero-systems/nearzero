import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { volumeSharers } from "../../src/backups/volumes.ts";
import type { Browser } from "../support/harness.ts";
import { setUpNamedOwner } from "../support/harness.ts";
import { addMember, makeProject, makeService } from "../support/projects.ts";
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
 * The Agent keeps shared volumes shared (spec 32.23a): adding a mount through the Agent saves the
 * app's other mounts as they were, so a volume shared from another app stays shared, the same as
 * when the mount is added in the console (31b G2-08).
 */

setDefaultTimeout(400_000);

let a: AgentHarness;

beforeAll(async () => {
  a = await createAgentHarness("nz_agent_mounts_");
});

afterAll(async () => {
  await a.drop();
});

beforeEach(async () => {
  await a.reset();
});

// biome-ignore lint/suspicious/noExplicitAny: tests read whatever was saved.
type Saved = { seq: number; type: string; data: any };

async function owner(): Promise<Browser> {
  const browser = await setUpNamedOwner(a.h);
  await saveModelKey(browser);
  return browser;
}

/** web keeps "uploads"; worker mounts it at /data from the console, as web's (G2-08). */
async function sharedPair(browser: Browser) {
  const { environments } = await makeProject(browser, "shop");
  const app = async (name: string) =>
    (
      await makeService(browser, environments.development as string, {
        kind: "application",
        name,
        settings: { image: "nginx:alpine", servicePort: 80 },
      })
    ).service as { id: string; appName: string };
  const web = await app("web");
  const worker = await app("worker");
  const api = await app("api");
  expect(
    (
      await browser.put(`/services/${web.id}/mounts`, {
        mounts: [{ type: "volume", name: "uploads", containerPath: "/uploads" }],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await browser.put(`/services/${worker.id}/mounts`, {
        mounts: [{ type: "volume", name: "uploads", of: web.id, containerPath: "/data" }],
      })
    ).status,
  ).toBe(200);
  return { web, worker, api, volume: `${web.appName}-uploads` };
}

/** The Agent adds a "cache" volume to worker, for this person. */
async function agentAddsCache(browser: Browser): Promise<void> {
  a.model.queue.push(
    call("add_mount", {
      service: "worker",
      type: "volume",
      name: "cache",
      containerPath: "/cache",
    }),
    say("Added."),
  );
  const sent = await send(browser, "add a cache volume at /cache to worker");
  await waitClosed(a.db, sent.turn.id);
  const steps = ((await savedEvents(a.db, sent.turn.id)) as Saved[])
    .filter((event) => event.type === "step.finished")
    .map((event) => [event.data.state, event.data.reason]);
  expect(steps).toEqual([["succeeded", null]]);
}

async function savedMounts(serviceId: string) {
  const row = await a.db
    .selectFrom("service")
    .select("settings")
    .where("id", "=", serviceId)
    .executeTakeFirstOrThrow();
  return (row.settings as { mounts: Record<string, unknown>[] }).mounts;
}

describe("the Agent keeps shared volumes shared (spec 32.23a)", () => {
  test("adding a mount through the Agent leaves another app's volume shared, as the console does", async () => {
    const browser = await owner();
    const pair = await sharedPair(browser);
    await agentAddsCache(browser);

    // worker still mounts web's volume as web's, beside its new volume of its own.
    const shared = {
      type: "volume",
      id: expect.any(String),
      name: "uploads",
      containerPath: "/data",
      volume: pair.volume,
      sharedFrom: pair.web.id,
    };
    const cache = {
      type: "volume",
      id: expect.any(String),
      name: "cache",
      containerPath: "/cache",
    };
    expect(await savedMounts(pair.worker.id)).toEqual([shared, cache]);
    const view = await browser.get(`/services/${pair.worker.id}`);
    expect(view.body.service.settings.mounts).toEqual([shared, cache]);

    // web still shares it with worker (spec 32.15's rights check reads this).
    const web = await a.db
      .selectFrom("service")
      .select(["id", "server_id", "kind", "workspace_id", "app_name", "settings"])
      .where("id", "=", pair.web.id)
      .executeTakeFirstOrThrow();
    expect((await volumeSharers(a.db, web, pair.volume)).map((item) => item.id)).toEqual([
      pair.worker.id,
    ]);
    // Another app is offered web's volume as web's, and worker's own; never web's as worker's.
    expect((await browser.get(`/services/${pair.api.id}/shareable-volumes`)).body.volumes).toEqual([
      { serviceId: pair.web.id, serviceName: "web", name: "uploads", containerPath: "/uploads" },
      { serviceId: pair.worker.id, serviceName: "worker", name: "cache", containerPath: "/cache" },
    ]);

    // Removing the shared mount later never queues web's data for deletion (G2-08).
    const removed = await browser.put(`/services/${pair.worker.id}/mounts`, {
      mounts: [{ ...view.body.service.settings.mounts[1] }],
      deleteVolumeData: ["uploads"],
    });
    expect(removed.status).toBe(200);
    expect(removed.body.notes).toEqual(["Deploy to apply the change."]);
    const after = await a.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", pair.worker.id)
      .executeTakeFirstOrThrow();
    expect((after.settings as { pendingVolumeRemovals?: string[] }).pendingVolumeRemovals).toEqual(
      [],
    );
  });

  test("a member given only worker: the Agent keeps web's volume shared and hidden from them", async () => {
    const browser = await owner();
    const pair = await sharedPair(browser);
    const member = await addMember(a.h, browser, "sam@example.com", {
      capabilities: ["services.create"],
      scope: { serviceIds: [pair.worker.id] },
    });
    const names = async (who: Browser) =>
      (
        (await who.get(`/services/${pair.worker.id}`)).body.service.settings.mounts as {
          name: string;
        }[]
      ).map((mount) => mount.name);
    expect(await names(member)).toEqual([]);

    await agentAddsCache(member);

    expect(await savedMounts(pair.worker.id)).toEqual([
      {
        type: "volume",
        id: expect.any(String),
        name: "cache",
        containerPath: "/cache",
      },
      {
        type: "volume",
        id: expect.any(String),
        name: "uploads",
        containerPath: "/data",
        volume: pair.volume,
        sharedFrom: pair.web.id,
      },
    ]);
    // The member sees only what they were given; the owner sees both, the shared one as web's.
    expect(await names(member)).toEqual(["cache"]);
    expect(await names(browser)).toEqual(["cache", "uploads"]);
  });
});
