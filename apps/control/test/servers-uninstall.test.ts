import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { sql } from "kysely";
import { runCommand } from "../src/cli/commands.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { knownAppNames } from "../src/server-setup/known-apps.ts";
import {
  field,
  managedServers,
  serversUninstallCommand,
  UNINSTALL_SERVERS_JOB,
} from "../src/server-setup/uninstall-servers.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  fakeIo,
  type Harness,
  setUpNamedOwner,
} from "./support/harness.ts";

/**
 * The control plane's part of uninstalling the Nearzero host (spec 32.10): the command the
 * uninstaller runs lists the servers Nearzero manages, and `run` has each connected runner remove
 * Nearzero (`server.uninstall`), printing each server's result as it comes.
 */

setDefaultTimeout(120_000);

let h: Harness;
let owner: Browser;
let worker: JobWorker;
let removed: FakeRunner;
let failing: FakeRunner;
const ids: Record<string, string> = {};

async function addServer(name: string, address: string): Promise<string> {
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name });
  const key = await owner.post("/ssh-keys", {
    name,
    publicKey: generated.body.publicKey,
    privateKey: generated.body.privateKey,
  });
  const server = await owner.post("/servers", {
    name,
    sshKeyId: key.body.key.id,
    address,
    sshUser: "root",
  });
  expect(server.status).toBe(201);
  return server.body.server.id as string;
}

async function connected(serverId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const row = await h.test.db
      .selectFrom("runner")
      .select("connected_at")
      .where("server_id", "=", serverId)
      .executeTakeFirst();
    if (row?.connected_at) return;
    if (Date.now() > deadline) throw new Error("the runner's connection wasn't recorded");
    await Bun.sleep(10);
  }
}

beforeAll(async () => {
  h = await createHarness();
  owner = await setUpNamedOwner(h);
  ids.web = await addServer("web-1", "198.51.100.41");
  ids.db = await addServer("db-1", "198.51.100.42");
  ids.old = await addServer("old-1", "198.51.100.43");
  ids.fresh = await addServer("fresh-1", "198.51.100.44");
  // old-1 was set up once and its runner is gone; fresh-1 was never signed in to.
  await h.test.db
    .updateTable("server")
    .set({ host_key_fingerprint: "SHA256:old" })
    .where("id", "=", ids.old)
    .execute();
  await h.test.db
    .insertInto("runner")
    .values({
      server_id: ids.old,
      credential_hash: "1".repeat(64),
      connected_at: new Date(Date.now() - 3_600_000),
      last_seen_at: new Date(Date.now() - 3_600_000),
      disconnected_at: new Date(Date.now() - 3_600_000),
    })
    .execute();
  // The Nearzero host's own runner is never listed: the uninstaller removes it there.
  await FakeRunner.connect(h.test.db, h.services.runners);
  removed = await FakeRunner.connect(h.test.db, h.services.runners, ids.web);
  failing = await FakeRunner.connect(h.test.db, h.services.runners, ids.db);
  await connected(ids.web);
  await connected(ids.db);
  removed.extraHandlers.set("server.uninstall", async () => ({
    removed: { containers: 4, volumes: 2, networks: 2, images: 3, buildCache: 5, firewallRules: 0 },
    kept: ["the image nginx:alpine, which a container of yours uses"],
    files: "removing",
  }));
  failing.extraHandlers.set("server.uninstall", async () => {
    throw new Error("Docker didn't answer.");
  });
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "uninstall-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
});

afterAll(async () => {
  h?.services.runners.stop();
  await h?.drop();
});

describe("servers-uninstall (spec 32.10)", () => {
  test("list names every server Nearzero manages, connected or offline, and no other", async () => {
    const io = fakeIo([]);
    expect(await runCommand(["servers-uninstall", "list"], h.services, io)).toBe(0);
    expect(io.output).toEqual([
      "server\tconnected\tdb-1\t198.51.100.42",
      "server\toffline\told-1\t198.51.100.43",
      "server\tconnected\tweb-1\t198.51.100.41",
    ]);
    const servers = await managedServers(h.test.db);
    expect(servers.map((server) => server.name)).not.toContain("fresh-1");
  });

  test("a runner not heard from lately counts as offline", async () => {
    const later = Date.now() + 10 * 60_000;
    const servers = await managedServers(h.test.db, later);
    expect(servers.every((server) => !server.connected)).toBe(true);
  });

  test("run has each connected runner remove Nearzero and prints each result", async () => {
    const io = fakeIo([]);
    const code = await serversUninstallCommand(["run"], h.services, io, {
      pollMs: 1,
      // The control plane's worker runs the job meanwhile.
      sleep: async () => {
        while (await worker.runOnce()) {}
      },
    });
    expect(code).toBe(0);
    expect(io.output[0]).toBe("result\toffline\told-1\t198.51.100.43\t");
    expect(io.output.slice(1).sort()).toEqual([
      "result\tfailed\tdb-1\t198.51.100.42\tDocker didn't answer.",
      "result\tremoved\tweb-1\t198.51.100.41\tkept the image nginx:alpine, which a container of yours uses",
    ]);
    expect(removed.commands.filter((command) => command.kind === "server.uninstall")).toEqual([
      { kind: "server.uninstall", params: { delaySeconds: 5, apps: [], setupPlugins: [] } },
    ]);
    const rows = await h.test.db.selectFrom("server_uninstall").selectAll().execute();
    expect(rows.map((row) => [row.server_name, row.state]).sort()).toEqual([
      ["db-1", "failed"],
      ["web-1", "removed"],
    ]);
    const job = await h.test.db
      .selectFrom("job")
      .select(["state", "max_attempts"])
      .where("kind", "=", UNINSTALL_SERVERS_JOB)
      .executeTakeFirstOrThrow();
    expect(job.max_attempts).toBe(1);
    const audit = await h.test.db
      .selectFrom("audit_event")
      .select("action")
      .where("action", "=", "command.servers-uninstall")
      .execute();
    expect(audit).toHaveLength(1);
  });

  test("a runner that can't use sudo counts as failed: its files stay", async () => {
    removed.extraHandlers.set("server.uninstall", async () => ({
      removed: {
        containers: 0,
        volumes: 0,
        networks: 0,
        images: 0,
        buildCache: 0,
        firewallRules: 0,
      },
      kept: [],
      files: "no_rights",
    }));
    failing.disconnect();
    const io = fakeIo([]);
    await serversUninstallCommand(["run"], h.services, io, {
      pollMs: 1,
      sleep: async () => {
        while (await worker.runOnce()) {}
      },
    });
    expect(io.output).toContain(
      "result\tfailed\tweb-1\t198.51.100.41\tits apps and data are gone, but its runner can't use sudo, so the runner and its files stay",
    );
  });

  test("an answer that never comes is reported as failed when the wait ends", async () => {
    let release = () => {};
    removed.extraHandlers.set(
      "server.uninstall",
      () => new Promise((resolve) => (release = () => resolve({}))),
    );
    const io = fakeIo([]);
    let rounds = 0;
    await serversUninstallCommand(["run"], h.services, io, {
      pollMs: 1,
      limitMs: 50,
      sleep: async () => {
        rounds += 1;
        void worker.runOnce();
        await Bun.sleep(20);
      },
    });
    release();
    expect(rounds).toBeGreaterThan(0);
    expect(io.output.find((line) => line.includes("web-1"))).toBe(
      "result\tfailed\tweb-1\t198.51.100.41\tit didn't answer in time, so it may be partly removed",
    );
  });

  test("names, addresses and messages lose their control characters, for the terminal (32.23b)", () => {
    expect(field("web\u001b[2J-1\u0007\tbox\r\n")).toBe("web [2J-1 box");
    expect(field("\u202eevil\u2066name\u0085")).toBe("evil name");
    expect(field("db-1")).toBe("db-1");
  });

  test("the uninstaller's own query, for when the control plane is down, lists the same servers (32.23b)", async () => {
    const uninstaller = await Bun.file(
      join(import.meta.dir, "..", "..", "..", "installer", "uninstall.sh"),
    ).text();
    const query = /^NZU_SERVERS_SQL="([^"]+)"$/m.exec(uninstaller)?.[1];
    expect(query).toBeDefined();
    await h.test.db
      .updateTable("server")
      .set({ name: "old\u001b]0;owned\u0007-1" })
      .where("id", "=", ids.old ?? "")
      .execute();
    try {
      const rows = await sql.raw<{ name: string; address: string }>(query ?? "").execute(h.test.db);
      const servers = await managedServers(h.test.db);
      expect(rows.rows.map((row) => [row.name, row.address])).toEqual(
        servers.map((server) => [server.name, server.address]),
      );
      expect(rows.rows.map((row) => row.name)).toEqual(["db-1", "old ]0;owned -1", "web-1"]);
    } finally {
      await h.test.db
        .updateTable("server")
        .set({ name: "old-1" })
        .where("id", "=", ids.old ?? "")
        .execute();
    }
  });

  test("32.28f: the apps Nearzero ran on a server go with server.uninstall, and only that server's", async () => {
    const workspace = await h.test.db
      .selectFrom("server")
      .select("workspace_id")
      .where("id", "=", ids.web ?? "")
      .executeTakeFirstOrThrow();
    const project = await h.test.db
      .insertInto("project")
      .values({ workspace_id: workspace.workspace_id, name: "uninstall-apps" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const environment = await h.test.db
      .insertInto("environment")
      .values({
        workspace_id: workspace.workspace_id,
        project_id: project.id,
        name: "development",
        is_default: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const service = (name: string, serverId: string) => ({
      workspace_id: workspace.workspace_id,
      project_id: project.id,
      environment_id: environment.id,
      kind: "redis" as const,
      name,
      app_name_base: name,
      app_name: `${name}-abc123`,
      server_id: serverId,
      settings: "{}",
    });
    await h.test.db
      .insertInto("service")
      .values([service("cache", ids.web ?? ""), service("elsewhere", ids.db ?? "")])
      .execute();
    // A deployment there whose service is gone still names an app Nearzero ran there.
    await h.test.db
      .insertInto("deployment")
      .values({
        workspace_id: workspace.workspace_id,
        service_id: null,
        project_id: null,
        environment_id: null,
        service_kind: "application",
        service_name: "gone",
        app_name: "gone-q1w2e3",
        project_name: "uninstall-apps",
        environment_name: "development",
        server_id: ids.web ?? "",
        server_name: "web-1",
        trigger: "manual",
        requested_by: null,
        requested_commit: null,
        requested_tag: null,
        commit_hash: null,
        builder: null,
        framework: null,
        image: null,
        container_name: null,
        error: null,
        cancel_requested_at: null,
        job_id: null,
      })
      .execute();
    expect(await knownAppNames(h.test.db, ids.web ?? "")).toEqual(["cache-abc123", "gone-q1w2e3"]);
    removed.commands.length = 0;
    removed.extraHandlers.set("server.uninstall", async () => ({
      removed: {
        containers: 0,
        volumes: 0,
        networks: 0,
        images: 0,
        buildCache: 0,
        firewallRules: 0,
      },
      kept: [],
      files: "removing",
    }));
    try {
      await serversUninstallCommand(["run"], h.services, fakeIo([]), {
        pollMs: 1,
        sleep: async () => {
          while (await worker.runOnce()) {}
        },
      });
      expect(removed.commands.filter((command) => command.kind === "server.uninstall")).toEqual([
        {
          kind: "server.uninstall",
          params: { delaySeconds: 5, apps: ["cache-abc123", "gone-q1w2e3"], setupPlugins: [] },
        },
      ]);
    } finally {
      await h.test.db.deleteFrom("deployment").execute();
      await h.test.db.deleteFrom("service").execute();
    }
  });

  test("anything else prints its usage", async () => {
    const io = fakeIo([]);
    expect(await runCommand(["servers-uninstall"], h.services, io)).toBe(1);
    expect(io.errors[0]).toContain("servers-uninstall list|run");
  });
});
