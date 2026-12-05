import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createBundle, openBundle } from "../../src/migration/bundle.ts";
import { importBundle } from "../../src/migration/importer.ts";
import { richFixture } from "./fixture.ts";
import { createMigrationHarness, type MigrationHarness } from "./support.ts";

/**
 * Where moved services may run (spec 22.4 rule 1, 24 G3, 29.5), in one import of the rich bundle
 * with three changes:
 * - a service of one workspace that names another workspace's server is refused (B1-61): the
 *   database stopped refusing it in migration 0153, so the importer checks it;
 * - an app that ran on the 0.1.x host with bind mounts isn't put on the Nearzero host, even by
 *   the in-place import, so nothing of it is approved there and its workspace isn't allowed
 *   there (32.21, 32.23b);
 * - a pasted Compose stack with privileged options, on a server, carries no host approval.
 */

const PASSPHRASE = "a passphrase of sixteen+ characters";
const STACK_FILE =
  'services:\n  grafana:\n    image: grafana/grafana\n    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]\n';

let h: MigrationHarness;
let messages: { refused: string[]; changed: string[] };

beforeAll(async () => {
  h = await createMigrationHarness();
  const fixture = await richFixture();
  const services = fixture.content.records["services.jsonl"] as {
    ref: string;
    name: string;
    appName: string;
    place: unknown;
    settings: Record<string, unknown>;
  }[];
  const find = (ref: string) => {
    const record = services.find((item) => item.ref === ref);
    if (!record) throw new Error(`The fixture has no ${ref}.`);
    return record;
  };
  // The attack: wsp_side's tool claims wsp_acme's server.
  const tool = find("svc_tool");
  // An app on the 0.1.x host with the Docker socket, in the same workspace as tool.
  services.push({
    ...structuredClone(tool),
    ref: "svc_agent",
    name: "agent",
    appName: "agent-q1q2q3",
    settings: {
      ...tool.settings,
      mounts: [
        {
          type: "Host folder",
          containerPath: "/var/run/docker.sock",
          hostPath: "/var/run/docker.sock",
        },
      ],
    },
  } as never);
  tool.place = { serverRef: "srv_prod" };
  const stack = find("svc_stack");
  stack.settings = { ...stack.settings, composeFile: STACK_FILE };
  const bundle = await openBundle(
    await createBundle(fixture.content, PASSPHRASE, { N: 2 ** 14 }),
    PASSPHRASE,
  );
  const result = await importBundle(h.services, bundle, { dryRun: false, inPlace: true });
  messages = {
    refused: result.report.notImported.map((item: { message: string }) => item.message),
    changed: result.report.changed.map((item: { message: string }) => item.message),
  };
}, 120_000);

afterAll(async () => {
  await h?.drop();
});

async function service(name: string) {
  return h.db
    .selectFrom("service")
    .select(["id", "app_name", "settings", "server_id"])
    .where("name", "=", name)
    .executeTakeFirst();
}

describe("services and the workspace of their server (B1-61)", () => {
  test("a service of one workspace pointing at another workspace's server is refused", async () => {
    expect(messages.refused).toContainEqual(
      expect.stringContaining("its server belongs to another workspace."),
    );
    expect(await service("tool")).toBeUndefined();
    const placed = await h.db
      .selectFrom("service as s")
      .innerJoin("server as v", "v.id", "s.server_id")
      .select(["s.workspace_id", "v.workspace_id as server_workspace"])
      .execute();
    expect(placed.length).toBeGreaterThan(0);
    for (const row of placed) expect(row.workspace_id).toBe(row.server_workspace);
  });
});

describe("services that ran on the 0.1.x host, in place on it (32.21, 32.23b)", () => {
  test("an app with bind mounts isn't put on the Nearzero host, nor approved there", async () => {
    expect(messages.refused).toContain(
      "Service agent: it ran on the 0.1.x host, and an import never puts a service on the Nearzero host. Add it again on one of your servers.",
    );
    expect(messages.changed.join("\n")).not.toContain("on the Nearzero host are kept");
    expect(await service("agent")).toBeUndefined();
    expect(
      await h.db.selectFrom("service").select("id").where("server_id", "is", null).execute(),
    ).toEqual([]);
    expect(await h.db.selectFrom("host_approval").select("service_id").execute()).toEqual([]);
    // Its workspace isn't allowed onto the host because of it.
    const side = await h.db
      .selectFrom("workspace")
      .select("id")
      .where("slug", "=", "side")
      .executeTakeFirstOrThrow();
    expect(
      await h.db
        .selectFrom("host_allowed_workspace")
        .select("workspace_id")
        .where("workspace_id", "=", side.id)
        .execute(),
    ).toEqual([]);
  });

  test("a pasted Compose stack with privileged options on a server carries no host approval", async () => {
    const row = await service("monitoring");
    if (!row) throw new Error("monitoring wasn't imported.");
    expect(row.server_id).not.toBeNull();
    expect(messages.changed.join("\n")).not.toContain("privileged options on the Nearzero host");
    expect(await h.db.selectFrom("compose_stack").select("service_id").execute()).toEqual([]);
  });
});
