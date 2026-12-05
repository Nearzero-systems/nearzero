import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
import { HIDDEN, type HiddenBeside, hiddenBeside } from "./support/hidden-beside.ts";

/**
 * Spec 32.23a: a workspace's first DNS zone becomes the default of every environment without a
 * saved one, and the automatic hostnames that follow it move into it at once (R3-13). So only
 * someone who sees every service whose automatic hostname would move may connect it, and the
 * hostnames counted are only theirs. alphaweb, given to Mia, and zuluweb, not given, share
 * staging, which has no saved default; the workspace has no zone yet.
 */

setDefaultTimeout(120_000);

let w: HiddenBeside;

beforeAll(async () => {
  w = await hiddenBeside();
  // The fixture's zone goes, so the next one connected is the workspace's first.
  await w.harness.test.db.deleteFrom("dns_zone").where("id", "=", w.alphaZone).execute();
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

async function state() {
  const [zones, hostnames] = await Promise.all([
    w.harness.test.db
      .selectFrom("dns_zone")
      .select("name")
      .where("workspace_id", "=", w.workspaceId)
      .execute(),
    w.harness.test.db
      .selectFrom("hostname")
      .select(["host", "zone_id", "replace_on_deploy"])
      .where("workspace_id", "=", w.workspaceId)
      .orderBy("host")
      .execute(),
  ]);
  return { zones, hostnames };
}

const connect = (domain: string) => ({ domain, adminEmail: `hostmaster@${domain}` });

describe("the first DNS zone is connected only by someone who sees every service it moves (32.23a)", () => {
  test("Mia can't, and nothing changes; Ada can, and is told about both hostnames", async () => {
    await automatic(w.alphaweb, "alphaweb");
    await automatic(w.zuluweb, "zuluweb");
    const before = await state();
    expect(before.zones).toEqual([]);

    const refused = await w.mia.post("/domains/zones", connect("mia-zone.example.net"));
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(ACCESS_MESSAGES.firstZoneHasUngiven);
    expect(refused.body.error.message).not.toMatch(/\d/);
    expect(JSON.stringify(refused.body)).not.toMatch(HIDDEN);
    // Nothing changed: no zone, no hostname marked to move.
    expect(await state()).toEqual(before);

    const connected = await w.ada.post("/domains/zones", connect("ada-zone.example.net"));
    expect(connected.status).toBe(201);
    expect(connected.body.message).toBe(
      "DNS zone connected. 2 automatic hostnames move into ada-zone.example.net at the next deploy, once their servers answer.",
    );
  });

  test("with only alphaweb's hostname to move, Mia connects it and is told about hers", async () => {
    await w.harness.test.db
      .deleteFrom("dns_zone")
      .where("workspace_id", "=", w.workspaceId)
      .execute();
    await w.harness.test.db.deleteFrom("hostname").where("service_id", "=", w.zuluweb).execute();
    await w.harness.test.db.updateTable("hostname").set({ replace_on_deploy: false }).execute();
    const connected = await w.mia.post("/domains/zones", connect("mia-zone.example.net"));
    expect(connected.status).toBe(201);
    expect(connected.body.message).toBe(
      "DNS zone connected. 1 automatic hostname moves into mia-zone.example.net at the next deploy, once its server answers.",
    );
  });

  test("a zone that isn't the first moves nothing, so Mia connects it beside zuluweb", async () => {
    await automatic(w.zuluweb, "zuluweb");
    const connected = await w.mia.post("/domains/zones", connect("second-zone.example.net"));
    expect(connected.status).toBe(201);
    expect(connected.body.message).toBe("DNS zone connected");
  });
});
