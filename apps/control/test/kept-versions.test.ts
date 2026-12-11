import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { KEEP_VERSIONS_REFUSED } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { readAppSettings } from "../src/service-runtime/app-settings.ts";
import { type FakeCompose, installFakeCompose } from "./support/fake-compose.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { makeProject, makeService } from "./support/projects.ts";

/** Versions kept for rollback (spec 33.2, 33.2a): the deploy setting and its bounds. */

setDefaultTimeout(60_000);

let h: Harness;
let runner: FakeRunner;
let compose: FakeCompose;
let owner: Browser;
let stopBeats: () => void;

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  compose = installFakeCompose(runner);
  stopBeats = runner.keepAlive();
});

afterAll(async () => {
  stopBeats();
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, router_route, project, notification_outbox cascade`.execute(
    h.test.db,
  );
  runner.containers.clear();
  runner.images.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.commands.length = 0;
  compose.deploys.length = 0;
  compose.repository.clear();
  h.services.hostnameProviders = new HostnameProviders();
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

/** An app from an image: each deploy pulls it under its own tag, nearzero/<app>:<deployment>. */
async function app(keepVersions?: number) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings: { image: "nginx:alpine", servicePort: 80 },
  });
  const id = created.service.id as string;
  const saved = await owner.patch(`/services/${id}/deploy-settings`, {
    stabilitySeconds: 0,
    ...(keepVersions ? { keepVersions } : {}),
  });
  expect(saved.status).toBe(200);
  return { id, appName: created.service.appName as string };
}

/** A Compose stack from a repository with one built service and one pulled. */
async function stack(keepVersions: number) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "compose",
    name: "shop",
    settings: { format: "compose", composeFile: "services:\n  web:\n    image: nginx\n" },
  });
  const id = created.service.id as string;
  await h.test.db
    .updateTable("service")
    .set({
      settings: JSON.stringify({
        format: "compose",
        source: {
          type: "git",
          url: "https://git.example.test/acme/shop.git",
          branch: "main",
          composePath: "./deploy/compose.yml",
        },
      }),
    })
    .where("id", "=", id)
    .execute();
  compose.repository.set(
    "deploy/compose.yml",
    "services:\n  worker:\n    image: busybox\n  frontend:\n    build: ../web\n",
  );
  const saved = await owner.patch(`/services/${id}/deploy-settings`, {
    stabilitySeconds: 0,
    keepVersions,
  });
  expect(saved.status).toBe(200);
  return { id, appName: created.service.appName as string };
}

describe("Versions kept for rollback, the setting (33.2a)", () => {
  test("is 5 until saved, is saved like autodeploy, and is refused outside 1 to 20", async () => {
    const service = await app();
    const fresh = await owner.get(`/services/${service.id}`);
    expect(fresh.body.service.settings.deploy.keepVersions).toBe(5);

    for (const wrong of [0, 21, 2.5, "7", null]) {
      const refused = await owner.patch(`/services/${service.id}/deploy-settings`, {
        keepVersions: wrong,
      });
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toBe(KEEP_VERSIONS_REFUSED);
    }
    const saved = await owner.patch(`/services/${service.id}/deploy-settings`, {
      keepVersions: 12,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.service.settings.deploy).toEqual({
      autodeploy: true,
      cleanCache: false,
      stabilitySeconds: 0,
      keepVersions: 12,
    });
    // Saving another setting keeps it.
    const other = await owner.patch(`/services/${service.id}/deploy-settings`, {
      cleanCache: true,
    });
    expect(other.body.service.settings.deploy.keepVersions).toBe(12);
    for (const edge of [1, 20]) {
      const ok = await owner.patch(`/services/${service.id}/deploy-settings`, {
        keepVersions: edge,
      });
      expect(ok.body.service.settings.deploy.keepVersions).toBe(edge);
    }
  });

  test("Compose services have it too; databases don't", async () => {
    const stackService = await stack(3);
    const row = await h.test.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", stackService.id)
      .executeTakeFirstOrThrow();
    expect((row.settings.deploy as { keepVersions: number }).keepVersions).toBe(3);
    const { environments } = await makeProject(owner, "Data");
    const db = await makeService(owner, environments.development as string, {
      kind: "postgres",
      name: "db",
      settings: { password: "pg-pass-3323" },
    });
    const refused = await owner.patch(`/services/${db.service.id}/deploy-settings`, {
      keepVersions: 3,
    });
    expect(refused.status).toBe(409);
  });

  test("a hand-edited value is read within 1 to 20, and anything else as the default", () => {
    const keep = (value: unknown) =>
      readAppSettings({ deploy: { keepVersions: value } }).deploy.keepVersions;
    expect(keep(99)).toBe(20);
    expect(keep(0)).toBe(1);
    expect(keep(-3)).toBe(1);
    expect(keep(3.4)).toBe(3);
    expect(keep("8")).toBe(5);
    expect(keep(Number.NaN)).toBe(5);
    expect(readAppSettings({}).deploy.keepVersions).toBe(5);
  });
});
