import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
import { HIDDEN, type HiddenBeside, hiddenBeside } from "./support/hidden-beside.ts";

/**
 * Spec 32.23a: an environment's default domain moves every automatic hostname in it, so only
 * someone who sees every service there may change it, and the hostnames counted are only theirs.
 * staging holds alphaweb, given to Mia, and zuluweb, not given; qa is all hers.
 */

setDefaultTimeout(120_000);

let w: HiddenBeside;

beforeAll(async () => {
  w = await hiddenBeside();
}, 180_000);

afterAll(async () => {
  w?.harness.services.runners.stop();
  await w?.harness.drop();
}, 60_000);

/** An automatic hostname on the platform domain, as a deploy leaves it. */
async function automatic(serviceId: string, name: string): Promise<void> {
  await w.harness.test.db
    .insertInto("hostname")
    .values({
      workspace_id: w.workspaceId,
      host: `${name}.s1.apps.example.com`,
      source: "platform",
      automatic: true,
      service_id: serviceId,
      target: w.nolimit,
      dns: null as never,
    })
    .execute();
}

async function stagingState() {
  const [saved, hostnames] = await Promise.all([
    w.harness.test.db
      .selectFrom("environment_hostname_default")
      .select(["source", "zone_id", "prefix"])
      .where("environment_id", "=", w.staging)
      .executeTakeFirst(),
    w.harness.test.db
      .selectFrom("hostname")
      .select(["host", "replace_on_deploy"])
      .where("service_id", "in", [w.alphaweb, w.zuluweb])
      .orderBy("host")
      .execute(),
  ]);
  return { saved: saved ?? null, hostnames };
}

describe("an environment's default domain is changed only by someone who sees every service in it (32.23a)", () => {
  test("Mia can't change staging's, and nothing of zuluweb's moves or is counted; the owner can", async () => {
    await automatic(w.alphaweb, "alphaweb");
    await automatic(w.zuluweb, "zuluweb");
    await automatic(w.betaweb, "betaweb");
    const before = await stagingState();
    expect(before.saved).toBeNull();
    expect(before.hostnames.map((row) => row.replace_on_deploy)).toEqual([false, false]);

    const refused = await w.mia.put(`/domains/defaults/${w.staging}`, {
      source: w.alphaZone,
      prefix: "",
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(ACCESS_MESSAGES.environmentDefaultHasUngiven);
    expect(refused.body.error.message).not.toMatch(/\d/);
    expect(JSON.stringify(refused.body)).not.toMatch(HIDDEN);
    // Nothing changed: not the default, not a hostname.
    expect(await stagingState()).toEqual(before);

    // qa is all hers: saved, and only betaweb's hostname is counted.
    const saved = await w.mia.put(`/domains/defaults/${w.qa}`, {
      source: w.alphaZone,
      prefix: "",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.message).toBe("Saved. 1 automatic hostname updates on the next deploy.");

    // The owner sees both of staging's services, and is told about both.
    const owned = await w.owner.put(`/domains/defaults/${w.staging}`, {
      source: w.alphaZone,
      prefix: "",
    });
    expect(owned.status).toBe(200);
    expect(owned.body.message).toBe("Saved. 2 automatic hostnames update on the next deploy.");
  });
});
