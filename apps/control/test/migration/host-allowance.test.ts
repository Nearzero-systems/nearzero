import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createBundle, type OpenedBundle, openBundle } from "../../src/migration/bundle.ts";
import { hostAllowanceDropped } from "../../src/migration/import-access.ts";
import { importBundle } from "../../src/migration/importer.ts";
import { richFixture } from "./fixture.ts";
import { createMigrationHarness, type MigrationHarness } from "./support.ts";

/**
 * Spec 32.29c, "The import report always mentions hostsAllowed": the line about the 0.1.x host
 * is decided after the import picks the install's first workspace, so it appears for every
 * workspace that was allowed on the host and isn't the install's first workspace. The rich
 * bundle's Acme (its first workspace) and Side Projects were both allowed there.
 */

const PASSPHRASE = "a passphrase of sixteen+ characters";

let h: MigrationHarness;
let bundle: OpenedBundle;
let homeId = "";
let ownerId = "";

const messages = (list: { message: string }[]) => list.map((item) => item.message);

beforeAll(async () => {
  h = await createMigrationHarness();
  const fixture = await richFixture();
  bundle = await openBundle(
    await createBundle(fixture.content, PASSPHRASE, { N: 2 ** 14 }),
    PASSPHRASE,
  );
  // This install's own first workspace, with its owner.
  ownerId = (
    await h.db
      .insertInto("person")
      .values({ email: "home-owner@example.org", first_name: "Hana", last_name: "Home" })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
  homeId = (
    await h.db
      .insertInto("workspace")
      .values({ name: "Home", slug: "home", created_by: ownerId })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
  await h.db
    .insertInto("membership")
    .values({ workspace_id: homeId, person_id: ownerId, role: "owner" })
    .execute();
  await h.db.insertInto("install_state").values({ first_workspace_id: homeId }).execute();
}, 120_000);

afterAll(async () => {
  await h?.drop();
});

describe("the import report and hostsAllowed (spec 32.29c)", () => {
  // Each import takes a few seconds, more than the default 5 seconds on a busy machine.
  test("an install that keeps its own first workspace: the bundle's first workspace gets the line too", async () => {
    // Something in it, so the install keeps it.
    await h.db.insertInto("project").values({ workspace_id: homeId, name: "Site" }).execute();
    try {
      const { report } = await importBundle(h.services, bundle, { dryRun: true, inPlace: false });
      expect(messages(report.install)).toContain(
        "This install already has its own first workspace, so Acme's admins don't administer Nearzero here.",
      );
      expect(messages(report.dropped)).toEqual(
        expect.arrayContaining([
          hostAllowanceDropped("Acme"),
          hostAllowanceDropped("Side Projects"),
        ]),
      );
    } finally {
      await h.db.deleteFrom("project").where("workspace_id", "=", homeId).execute();
    }
  }, 60_000);

  test("an install whose first workspace is still empty: the bundle's becomes the first and gets no line", async () => {
    const { report } = await importBundle(h.services, bundle, { dryRun: true, inPlace: false });
    expect(messages(report.install)).toContain(
      "Acme is now this install's first workspace, so its owners and admins administer Nearzero.",
    );
    expect(messages(report.dropped)).toContain(hostAllowanceDropped("Side Projects"));
    expect(messages(report.dropped)).not.toContain(hostAllowanceDropped("Acme"));
  }, 60_000);
});
