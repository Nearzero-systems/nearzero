import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { migrate } from "../src/db/migrate.ts";
import { createTestDatabase, MIGRATIONS_DIR, type TestDatabase } from "./support/database.ts";

/**
 * Migration 0989 (spec 32.27b): Create URL saved the service port of that moment on the
 * automatic hostname it made, so the hostname kept sending traffic there whatever port the app
 * later used. Those ports were saved implicitly and equal the service's saved port (3000 when
 * none is saved): they are cleared, so the hostname follows the service port. A port someone
 * chose, a custom domain's, or a Compose service's, is left alone.
 */

setDefaultTimeout(120_000);

let current: TestDatabase;
let folder = "";

beforeAll(async () => {
  current = await createTestDatabase();
  folder = await mkdtemp(join(tmpdir(), "nearzero-0989-"));
  for (const name of await readdir(MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && Number(name.slice(0, 4)) < 989)
      await copyFile(join(MIGRATIONS_DIR, name), join(folder, name));
  }
  await migrate(current.db, { directory: folder });
});

afterAll(async () => {
  await current?.drop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

async function one<T>(query: ReturnType<typeof sql<T>>): Promise<T> {
  const { rows } = await query.execute(current.db);
  return rows[0] as T;
}

let workspace = "";
let project = "";
let environment = "";
let count = 0;

async function service(kind: string, settings: Record<string, unknown>): Promise<string> {
  count++;
  const row = await one<{ id: string }>(sql`
    insert into service (workspace_id, project_id, environment_id, kind, name, app_name_base, app_name, settings)
    values (${workspace}, ${project}, ${environment}, ${kind}, ${`svc ${count}`}, ${`svc${count}`},
      ${`svc${count}-abc${count}`}, ${JSON.stringify(settings)}::jsonb)
    returning id`);
  return row.id;
}

async function hostname(
  serviceId: string,
  host: string,
  port: number | null,
  options: { automatic?: boolean; source?: string; compose?: string } = {},
): Promise<void> {
  await sql`
    insert into hostname (workspace_id, host, source, automatic, service_id, compose_service, port, target)
    values (${workspace}, ${host}, ${options.source ?? "platform"}, ${options.automatic ?? true},
      ${serviceId}, ${options.compose ?? null}, ${port}, 'host')`.execute(current.db);
}

describe("0989: automatic hostnames follow the service port", () => {
  test("ports saved implicitly are cleared; chosen ones stay", async () => {
    workspace = (
      await one<{ id: string }>(
        sql`insert into workspace (name, slug) values ('Acme', 'acme') returning id`,
      )
    ).id;
    project = (
      await one<{ id: string }>(
        sql`insert into project (workspace_id, name) values (${workspace}, 'Shop') returning id`,
      )
    ).id;
    environment = (
      await one<{ id: string }>(
        sql`insert into environment (workspace_id, project_id, name) values (${workspace}, ${project}, 'production') returning id`,
      )
    ).id;

    // The owner's Express app: Create URL saved 3000, the default, before the deploy found 5000.
    const express = await service("application", { servicePortAuto: true });
    await hostname(express, "brave-otter.apps.example.com", 3000);
    // Saved port 8080 on the service: a hostname with 8080 was saved implicitly, 9000 was chosen.
    const typed = await service("application", { servicePort: 8080 });
    await hostname(typed, "calm-heron.apps.example.com", 8080);
    await hostname(typed, "admin.apps.example.com", 9000);
    // A custom domain's port, and an automatic hostname that follows already, stay as they are.
    await hostname(typed, "shop.example.org", 8080, { automatic: false, source: "own" });
    await hostname(typed, "quick-fox.apps.example.com", null);
    // A saved service port that isn't a port counts as 3000, as the deploy reads it.
    const odd = await service("application", { servicePort: "3000" });
    await hostname(odd, "odd-duck.apps.example.com", 3000);
    // Compose services' ports are their inner services', never touched.
    const stack = await service("compose", {});
    await hostname(stack, "stack.apps.example.com", 3000, { compose: "web" });

    await migrate(current.db, { directory: MIGRATIONS_DIR });

    const ports = await sql<{ host: string; port: number | null }>`
      select host, port from hostname order by host`.execute(current.db);
    expect(ports.rows).toEqual([
      { host: "admin.apps.example.com", port: 9000 },
      { host: "brave-otter.apps.example.com", port: null },
      { host: "calm-heron.apps.example.com", port: null },
      { host: "odd-duck.apps.example.com", port: null },
      { host: "quick-fox.apps.example.com", port: null },
      { host: "shop.example.org", port: 8080 },
      { host: "stack.apps.example.com", port: 3000 },
    ]);
  });
});
