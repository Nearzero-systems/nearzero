import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hostKeyChangedMessage,
  passwordlessSudoMessage,
  RUNNER_UPDATE_MESSAGES,
  runnerUpdateFailedMessage,
  runnerUpdatingMessage,
  SETUP_MESSAGES,
  SETUP_STOPPED_REPORTING_MS,
  VERSION,
} from "@nearzero/shared";
import { sql } from "kysely";
import { loadGrants, WorkspaceAccess } from "../src/access/grants.ts";
import { ObjectRegistry } from "../src/access/objects.ts";
import { capabilityCatalog } from "../src/agent/catalog/index.ts";
import { listServersCapability, readServerCapability } from "../src/agent/catalog/servers.ts";
import { requestDeploy, startBuilding } from "../src/deploys/queue.ts";
import { DeferJob } from "../src/jobs/definition.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { loadServerAccess, openSession } from "../src/server-setup/connection.ts";
import {
  carryOutUpdate,
  RETRY_GAP_MS,
  RUNNER_UPDATE_JOB,
  sweepRunnerUpdates,
  workOnServer,
} from "../src/server-setup/runner-update.ts";
import { configureServerSetup } from "../src/server-setup/settings.ts";
import {
  type CommandResult,
  type ExecOptions,
  type HostKeyPolicy,
  SshFailure,
  type SshSession,
  type SshTarget,
} from "../src/server-setup/ssh.ts";
import { UPDATE_EXIT } from "../src/server-setup/update-scripts.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { generateKeyPair } from "../src/ssh-keys/format.ts";
import { isInstanceAdmin, resolveActiveWorkspace } from "../src/workspaces/workspaces.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
  truncating,
} from "./support/harness.ts";
import { makeProject, makeService } from "./support/projects.ts";

/**
 * Spec 32.25: servers' runners update themselves after an upgrade. Against the database, a fake
 * runner on the hub and a scripted SSH server: which servers are updated and when, waiting while
 * work runs and one at a time per workspace, work sent meanwhile waiting for the new runner, the
 * rollback, setup's messages for a changed host key and missing sudo, Update runner, the view
 * the console and the Agent read, and the audit trail. The scripts themselves are tested under
 * bash in runner-update-scripts.test.ts, and the whole update against real servers in
 * e2e/server-setup.
 */

setDefaultTimeout(60_000);

const OLD = "0.9.0-dev";
const FINGERPRINT = "SHA256:Zk0rbqH3s1Q6s3o8V5mJmQm2d2S0QjG4mS4nE3bVb8A";
const OTHER_KEY = "SHA256:AAAArbqH3s1Q6s3o8V5mJmQm2d2S0QjG4mS4nE3bVb8A";
const UBUNTU = `PRETTY_NAME="Ubuntu 24.04.3 LTS"\nID=ubuntu\nID_LIKE=debian\nVERSION_CODENAME=noble\n`;

interface FakeServer {
  fingerprint: string;
  sudo: "works" | "password";
  reject: boolean;
  /** What each command was, by its first meaningful line. */
  scripts: string[];
  uploaded: number;
  /** How many times Nearzero connected to it. */
  connects: number;
  onSwitch: () => Promise<void>;
  onRollback: () => Promise<void>;
  /** What putting the old runner back answers, when not its success. */
  rollbackAnswer: CommandResult | null;
}

const ssh: FakeServer = {
  fingerprint: FINGERPRINT,
  sudo: "works",
  reject: false,
  scripts: [],
  uploaded: 0,
  connects: 0,
  onSwitch: async () => {},
  onRollback: async () => {},
  rollbackAnswer: null,
};

function result(stdout: string, code = 0, stderr = ""): CommandResult {
  return { code, signal: null, stdout, stderr };
}

function named(command: string, input: string): string {
  if (command.includes("cat > /tmp/nearzero-runner.upload")) return "upload";
  if (input.includes("::os-release::begin")) return "facts";
  if (input.includes("Putting the new runner beside the old one")) return "stage";
  if (input.includes('nz_doing "Replacing the runner"')) return "switch";
  if (input.includes('nz_doing "Putting the old runner back"')) return "rollback";
  return input ? "other script" : command;
}

function connector() {
  return {
    async connect(target: SshTarget, policy: HostKeyPolicy): Promise<SshSession> {
      ssh.connects++;
      if (policy.expected && policy.expected !== ssh.fingerprint) {
        throw new SshFailure("host_key_changed", "changed", ssh.fingerprint);
      }
      if (ssh.reject) throw new SshFailure("key_rejected", "refused");
      return {
        fingerprint: ssh.fingerprint,
        close() {},
        async shell() {
          throw new SshFailure("closed", "no shells here");
        },
        async exec(command: string, options: ExecOptions = {}) {
          if (command.startsWith("echo ::nz-ok::")) return result("::nz-ok::\n");
          if (command === "sudo -n true") {
            return ssh.sudo === "password"
              ? result("", 1, "sudo: a password is required\n")
              : result("");
          }
          const input = typeof options.stdin === "string" ? options.stdin : "";
          const name = named(command, input);
          ssh.scripts.push(name);
          if (name === "facts") {
            return result(
              `uid=${target.user === "root" ? 0 : 1000}\nuser=${target.user}\narch=x86_64\nbash=/bin/bash\nsudo=/usr/bin/sudo\nsystemd=yes\nmem_kb=2000000\nswap_kb=0\ndisk_free_kb=40000000\n::os-release::begin\n${UBUNTU}::os-release::end\n`,
            );
          }
          if (name === "upload") {
            ssh.uploaded += options.stdin instanceof Uint8Array ? options.stdin.length : 0;
            return result("");
          }
          if (name === "stage") {
            return result(
              `::nz-doing::Checking the new runner's checksum\nnew_version=nearzero-runner ${VERSION}\ninstalled_sha256=${"1".repeat(64)}\n`,
            );
          }
          if (name === "switch") {
            await ssh.onSwitch();
            return result("::nz-note::The runner restarted.\n");
          }
          if (name === "rollback") {
            await ssh.onRollback();
            return ssh.rollbackAnswer ?? result("::nz-note::The old runner restarted.\n");
          }
          return result("");
        },
      };
    },
  };
}

let harness: Harness;
let owner: Browser;
let keyPair: { publicKey: string; privateKey: string };
let binaries = "";
const runners: FakeRunner[] = [];

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  harness = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: { objects, runnerControlUrl: "https://nearzero.example.com" },
  });
  keyPair = await generateKeyPair("ed25519", "update");
  // The runner this Nearzero carries, as the image keeps them: the binary and its SHA256SUMS.
  binaries = await mkdtemp(join(tmpdir(), "nz-runner-binaries-"));
  const bytes = new TextEncoder().encode(`#!/bin/sh\necho nearzero-runner ${VERSION}\n`);
  await writeFile(join(binaries, "nearzero-runner-linux-x64"), bytes);
  const sum = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  await writeFile(join(binaries, "SHA256SUMS"), `${sum}  nearzero-runner-linux-x64\n`);
}, 60_000);

afterAll(async () => {
  harness?.services.runners.stop();
  await harness?.drop();
  await rm(binaries, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const runner of runners.splice(0)) runner.disconnect();
  await harness.reset();
  await truncating(() =>
    sql`truncate ssh_key, server, runner, runner_join_token, server_setup_run, runner_update, deployment, project, job cascade`.execute(
      harness.test.db,
    ),
  );
  configureServerSetup(harness.services, {
    connector: connector(),
    strictHostKeyChecking: false,
    runnerBinariesDirectory: binaries,
    runnerBinariesVersion: VERSION,
    runnerUpdateWaitMs: 2 * 60_000,
  });
  Object.assign(ssh, {
    fingerprint: FINGERPRINT,
    sudo: "works",
    reject: false,
    scripts: [],
    uploaded: 0,
    connects: 0,
    onSwitch: async () => {},
    onRollback: async () => {},
    rollbackAnswer: null,
  });
  owner = await setUpNamedOwner(harness);
}, 30_000);

/** A server as a finished setup leaves it: a succeeded run and its recorded host key. */
async function setUpServer(
  name = "prod-1",
  options: { setUp?: boolean; user?: string } = {},
): Promise<string> {
  const key = await owner.post("/ssh-keys", { name: `${name}-key`, ...keyPair });
  const created = await owner.post("/servers", {
    name,
    sshKeyId: key.body.key.id,
    address: `203.0.113.${10 + (await harness.test.db.selectFrom("server").select("id").execute()).length}`,
    sshUser: options.user ?? "root",
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  const id = created.body.server.id as string;
  if (options.setUp !== false) {
    const row = await harness.test.db
      .selectFrom("server")
      .select(["workspace_id", "ssh_user"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await harness.test.db
      .insertInto("server_setup_run")
      .values({
        server_id: id,
        workspace_id: row.workspace_id,
        state: "succeeded",
        steps: "[]",
        ssh_user: row.ssh_user,
        finished_at: new Date(),
      })
      .execute();
    await harness.test.db
      .updateTable("server")
      .set({ setup_state: "ready", host_key_fingerprint: FINGERPRINT })
      .where("id", "=", id)
      .execute();
  }
  return id;
}

async function connect(serverId: string, version: string): Promise<FakeRunner> {
  const runner = await FakeRunner.connect(harness.test.db, harness.services.runners, serverId, {
    version,
  });
  runners.push(runner);
  return runner;
}

/** The fake runner on a server restarts as another version (what restarting it there does). */
async function restartAs(runner: FakeRunner, version: string): Promise<void> {
  runner.disconnect();
  runner.runnerVersion = version;
  await runner.reconnect();
}

async function updatesOf(serverId: string) {
  return harness.test.db
    .selectFrom("runner_update")
    .selectAll()
    .where("server_id", "=", serverId)
    .orderBy("created_at", "desc")
    .execute();
}

async function eventually<T>(what: string, check: () => Promise<T | null | undefined | false>) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** The update the runner's connection queued. */
async function queued(serverId: string) {
  return eventually("the update to be queued", async () => (await updatesOf(serverId))[0]);
}

const job = { id: 1, kind: RUNNER_UPDATE_JOB, payload: {}, attempt: 1, maxAttempts: 3 };

/** Carries the update out here (the job worker isn't running in these tests). */
async function carryOut(updateId: string): Promise<"done" | "deferred"> {
  try {
    await carryOutUpdate(harness.services, updateId, {
      signal: new AbortController().signal,
      job,
    });
    return "done";
  } catch (error) {
    if (error instanceof DeferJob) return "deferred";
    throw error;
  }
}

async function runnerOf(serverId: string) {
  return (await owner.get(`/servers/${serverId}`)).body.server.runner;
}

async function auditOf(serverId: string) {
  return harness.test.db
    .selectFrom("audit_event")
    .selectAll()
    .where("target_id", "=", serverId)
    .where("action", "like", "server.runner-update%")
    .orderBy("id")
    .execute();
}

async function ownerActor() {
  const person = await harness.test.db
    .selectFrom("person")
    .select("id")
    .where("email", "=", "owner@example.com")
    .executeTakeFirstOrThrow();
  const workspace = await resolveActiveWorkspace(harness.test.db, {
    id: crypto.randomUUID(),
    personId: person.id,
    activeWorkspaceId: null,
  });
  if (!workspace) throw new Error("no workspace");
  const isAdmin = await isInstanceAdmin(harness.test.db, person.id);
  return {
    personId: person.id,
    email: "owner@example.com",
    sessionId: "agent",
    clientAddress: "127.0.0.1",
    secure: false,
    userAgent: null,
    workspace,
    role: workspace.role,
    isInstanceAdmin: isAdmin,
    access: new WorkspaceAccess(
      harness.test.db,
      harness.services.objects,
      await loadGrants(harness.test.db, {
        personId: person.id,
        workspaceId: workspace.id,
        role: workspace.role,
        isInstanceAdmin: isAdmin,
      }),
    ),
  };
}

describe("which servers, and when (spec 32.25)", () => {
  test("an older runner connecting to a set-up server queues its update; nothing else does", async () => {
    const older = await setUpServer("older");
    await connect(older, OLD);
    const update = await queued(older);
    expect(update).toMatchObject({
      state: "waiting",
      from_version: OLD,
      to_version: VERSION,
      trigger: "connected",
    });
    const jobs = await harness.test.db
      .selectFrom("job")
      .select(["kind", "payload"])
      .where("kind", "=", RUNNER_UPDATE_JOB)
      .execute();
    expect(jobs.map((row) => row.payload)).toEqual([{ updateId: update.id }]);
    // The same version, a newer one, a server setup didn't set up, and one being set up.
    const same = await setUpServer("same");
    await connect(same, VERSION);
    const newer = await setUpServer("newer");
    await connect(newer, "9.0.0");
    const joined = await setUpServer("joined", { setUp: false });
    await connect(joined, OLD);
    const settingUp = await setUpServer("setting-up");
    await harness.test.db
      .insertInto("server_setup_run")
      .values({
        server_id: settingUp,
        workspace_id: update.workspace_id,
        state: "running",
        steps: "[]",
        ssh_user: "root",
      })
      .execute();
    await connect(settingUp, OLD);
    await Bun.sleep(200);
    for (const id of [same, newer, joined, settingUp]) expect(await updatesOf(id)).toEqual([]);
    // A second connection while one is queued doesn't queue another.
    await restartAs(runners[0] as FakeRunner, OLD);
    await Bun.sleep(100);
    expect(await updatesOf(older)).toHaveLength(1);
  });

  test("a failed update is tried again when the runner reconnects, and once a day, not sooner than 5 minutes", async () => {
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const first = await queued(id);
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "failed", reason: "x", finished_at: new Date() })
      .where("id", "=", first.id)
      .execute();
    // Reconnecting right after the failure (the rollback's own restart, say) waits.
    await restartAs(runner, OLD);
    await Bun.sleep(150);
    expect(await updatesOf(id)).toHaveLength(1);
    expect(await sweepRunnerUpdates(harness.services)).toBe(0);
    const earlier = new Date(Date.now() - RETRY_GAP_MS - 1_000);
    await harness.test.db
      .updateTable("runner_update")
      .set({ finished_at: earlier, created_at: earlier })
      .where("id", "=", first.id)
      .execute();
    await restartAs(runner, OLD);
    const second = await eventually("a retry", async () =>
      (await updatesOf(id)).find((row) => row.id !== first.id),
    );
    expect(second).toMatchObject({ state: "waiting", trigger: "connected" });
    // The daily retry: the newest failed again a while ago.
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "failed", reason: "x", finished_at: earlier })
      .where("id", "=", second.id)
      .execute();
    expect(await sweepRunnerUpdates(harness.services)).toBe(1);
    expect((await updatesOf(id))[0]).toMatchObject({ state: "waiting", trigger: "daily" });
  });
});

describe("only while nothing runs, one server at a time (spec 32.25)", () => {
  test("a deploy, a task run or a backup on the server: the update waits and stops nothing", async () => {
    const id = await setUpServer();
    await connect(id, OLD);
    const update = await queued(id);
    const workspaceId = update.workspace_id;
    const deployment = await harness.test.db
      .insertInto("deployment")
      .values({
        workspace_id: workspaceId,
        service_kind: "application",
        service_name: "web",
        app_name: "web",
        project_name: "Shop",
        environment_name: "production",
        server_id: id,
        server_name: "prod-1",
        status: "building",
        trigger: "manual",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(await workOnServer(harness.test.db, id)).toBe("a deploy");
    expect(await carryOut(update.id)).toBe("deferred");
    expect((await updatesOf(id))[0]).toMatchObject({ state: "waiting", waiting_for: "work" });
    expect(ssh.scripts).toEqual([]);
    expect((await runnerOf(id)).update).toMatchObject({
      state: "waiting",
      message: `The runner is updated to ${VERSION} once the work running on this server has finished.`,
    });
    // Nothing was stopped.
    expect(
      (
        await harness.test.db
          .selectFrom("deployment")
          .select("status")
          .where("id", "=", deployment.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("building");
    await harness.test.db.deleteFrom("deployment").execute();
    const task = await harness.test.db
      .insertInto("task")
      .values({
        workspace_id: workspaceId,
        name: "nightly",
        place: "server",
        server_id: id,
        shell: "bash",
        cron: "0 3 * * *",
        time_zone: "UTC",
        script: "echo hi",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await harness.test.db
      .insertInto("task_run")
      .values({ task_id: task.id, status: "running", trigger: "manual" })
      .execute();
    expect(await workOnServer(harness.test.db, id)).toBe("a task run");
    expect(await carryOut(update.id)).toBe("deferred");
    await harness.test.db.deleteFrom("task_run").execute();
    await harness.test.db
      .insertInto("backup_run")
      .values({
        workspace_id: workspaceId,
        operation: "restore",
        kind: "database",
        service_kind: "postgres",
        service_name: "db",
        app_name: "db",
        project_name: "Shop",
        environment_name: "production",
        server_id: id,
        destination_name: "S3",
        status: "running",
        trigger: "manual",
      })
      .execute();
    expect(await workOnServer(harness.test.db, id)).toBe("a restore");
    expect(await carryOut(update.id)).toBe("deferred");
    expect(ssh.scripts).toEqual([]);
    await harness.test.db.deleteFrom("backup_run").execute();
    expect(await workOnServer(harness.test.db, id)).toBeNull();
  });

  test("work the runner is carrying out for Nearzero counts too", async () => {
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const update = await queued(id);
    runner.holdBuilds();
    const opened = await harness.services.runners.openStream(id, "app.build", {
      tags: ["web:1"],
      labels: {},
    } as never);
    const build = opened.done.catch(() => null);
    await eventually("the build to reach the runner", async () =>
      harness.services.runners.workInProgress(id).includes("app.build"),
    );
    expect(await carryOut(update.id)).toBe("deferred");
    expect((await updatesOf(id))[0]).toMatchObject({ state: "waiting", waiting_for: "work" });
    runner.releaseBuilds();
    await build;
  });

  test("one server at a time per workspace", async () => {
    const first = await setUpServer("first");
    const second = await setUpServer("second");
    await connect(first, OLD);
    await connect(second, OLD);
    const a = await queued(first);
    const b = await queued(second);
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "running", started_at: new Date() })
      .where("id", "=", a.id)
      .execute();
    expect(await carryOut(b.id)).toBe("deferred");
    expect((await updatesOf(second))[0]).toMatchObject({
      state: "waiting",
      waiting_for: "workspace",
    });
    // The database itself refuses a second running update in the workspace.
    await expect(
      harness.test.db
        .updateTable("runner_update")
        .set({ state: "running" })
        .where("id", "=", b.id)
        .execute(),
    ).rejects.toThrow();
  });
});

describe("work started during an update waits for the new runner (spec 32.25)", () => {
  test("held work goes to the new runner once it is connected; reads don't wait", async () => {
    const id = await setUpServer("held", { setUp: false });
    const runner = await connect(id, OLD);
    const hub = harness.services.runners;
    const release = hub.holdWork(id);
    let done = false;
    const work = hub
      .command(id, "volume.create", { name: "data", labels: {} } as never)
      .then(() => {
        done = true;
      });
    // A read goes at once.
    await hub.command(id, "volume.list", {} as never);
    await Bun.sleep(300);
    expect(done).toBe(false);
    expect(runner.commandsOf("volume.create")).toEqual([]);
    // The runner restarts as the new one; the hold ends: the work runs there, it doesn't fail.
    await restartAs(runner, VERSION);
    release();
    await work;
    expect(done).toBe(true);
    expect(runner.commandsOf("volume.create")).toHaveLength(1);
    expect(hub.isHeld(id)).toBe(false);
  });

  test("a deploy started during the update stays queued, then starts", async () => {
    const id = await setUpServer();
    await connect(id, OLD);
    const update = await queued(id);
    const { environments } = await makeProject(owner, "Shop");
    const created = await makeService(owner, environments.development as string, {
      kind: "application",
      name: "web",
      settings: { servicePort: 3000 },
    });
    await harness.test.db
      .updateTable("service")
      .set({ server_id: id })
      .where("id", "=", created.service.id)
      .execute();
    const deploy = await requestDeploy(harness.test.db, {
      serviceId: created.service.id,
      workspaceId: update.workspace_id,
      trigger: "manual",
      requestedBy: null,
    });
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "running", started_at: new Date() })
      .where("id", "=", update.id)
      .execute();
    expect(await startBuilding(harness.test.db, deploy.deployment.id)).toEqual({
      start: false,
      serverBusy: { serverName: "prod-1", runnerUpdate: VERSION },
    });
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "succeeded", finished_at: new Date() })
      .where("id", "=", update.id)
      .execute();
    expect(await startBuilding(harness.test.db, deploy.deployment.id)).toMatchObject({
      start: true,
    });
  });

  test("32.23c: a setup run that stopped reporting holds no update back; it ends first", async () => {
    const quietSince = new Date(Date.now() - SETUP_STOPPED_REPORTING_MS - 1_000);
    const quietRun = async (serverId: string) => {
      const row = await harness.test.db
        .selectFrom("server")
        .select("workspace_id")
        .where("id", "=", serverId)
        .executeTakeFirstOrThrow();
      return (
        await harness.test.db
          .insertInto("server_setup_run")
          .values({
            server_id: serverId,
            workspace_id: row.workspace_id,
            state: "running",
            steps: "[]",
            ssh_user: "root",
            last_activity_at: quietSince,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    };
    const stateOf = async (runId: string) =>
      (
        await harness.test.db
          .selectFrom("server_setup_run")
          .select("state")
          .where("id", "=", runId)
          .executeTakeFirstOrThrow()
      ).state;
    // An older runner connecting queues its update, as with no setup run at all.
    const connecting = await setUpServer("connecting");
    const first = await quietRun(connecting);
    await connect(connecting, OLD);
    expect(await queued(connecting)).toMatchObject({ state: "waiting", trigger: "connected" });
    expect(await stateOf(first)).toBe("failed");
    // A queued update whose turn comes isn't kept waiting for it.
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const update = await queued(id);
    const second = await quietRun(id);
    ssh.onSwitch = async () => {
      await restartAs(runner, VERSION);
    };
    expect(await carryOut(update.id)).toBe("done");
    expect(await stateOf(second)).toBe("failed");
  });

  test("setup doesn't start while the runner is being updated", async () => {
    const id = await setUpServer();
    await connect(id, OLD);
    const update = await queued(id);
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "running", started_at: new Date() })
      .where("id", "=", update.id)
      .execute();
    const refused = await owner.post(`/servers/${id}/setup`, {});
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(RUNNER_UPDATE_MESSAGES.setupWhileUpdating);
  });
});

describe("the update over SSH (spec 32.25 How)", () => {
  test("the new runner connects: only the runner is replaced, and the audit says Nearzero did it", async () => {
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const update = await queued(id);
    let during: unknown = null;
    ssh.onSwitch = async () => {
      during = await runnerOf(id);
      await restartAs(runner, VERSION);
    };
    expect(await carryOut(update.id)).toBe("done");
    // Signed in, read the facts, sent the binary, staged it, switched: nothing else of setup.
    expect(ssh.scripts).toEqual(["facts", "upload", "stage", "switch"]);
    expect(ssh.uploaded).toBeGreaterThan(0);
    expect(during).toMatchObject({
      update: { state: "running", message: runnerUpdatingMessage(VERSION) },
      canUpdate: false,
    });
    const view = await runnerOf(id);
    expect(view).toMatchObject({
      state: "online",
      version: VERSION,
      nearzeroVersion: VERSION,
      outdated: false,
      update: null,
      canUpdate: false,
    });
    expect((await updatesOf(id))[0]).toMatchObject({ state: "succeeded" });
    const audit = await auditOf(id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_kind: "system",
      actor_person_id: null,
      actor_label: "Nearzero",
      action: "server.runner-update-finished",
    });
    expect(audit[0]?.details).toMatchObject({
      server: "prod-1",
      from: OLD,
      to: VERSION,
      result: "updated",
    });
    expect(harness.services.runners.isHeld(id)).toBe(false);
  });

  test("a new runner that never connects: the old one is put back and keeps working", async () => {
    configureServerSetup(harness.services, { runnerUpdateWaitMs: 600 });
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const update = await queued(id);
    ssh.onSwitch = async () => runner.disconnect();
    ssh.onRollback = async () => restartAs(runner, OLD);
    expect(await carryOut(update.id)).toBe("done");
    expect(ssh.scripts).toEqual(["facts", "upload", "stage", "switch", "rollback"]);
    const message = runnerUpdateFailedMessage(OLD, VERSION, RUNNER_UPDATE_MESSAGES.neverConnected);
    expect((await updatesOf(id))[0]).toMatchObject({
      state: "failed",
      failure_kind: "never_connected",
      reason: RUNNER_UPDATE_MESSAGES.neverConnected,
    });
    expect(await runnerOf(id)).toMatchObject({
      state: "online",
      version: OLD,
      outdated: true,
      update: { state: "failed", message },
      canUpdate: true,
    });
    expect((await auditOf(id))[0]?.details).toMatchObject({
      from: OLD,
      to: VERSION,
      result: "failed",
      kind: "never_connected",
    });
    // Its own restart doesn't start another update at once.
    await Bun.sleep(150);
    expect(await updatesOf(id)).toHaveLength(1);
    // Once Nearzero carries another runner, the failure's words (which name Nearzero's version)
    // are no longer shown; the runner is still older, so Update runner stays.
    configureServerSetup(harness.services, { runnerBinariesVersion: "9.9.9" });
    expect(await runnerOf(id)).toMatchObject({ outdated: true, update: null, canUpdate: true });
  });

  test("a changed host key is never accepted: the update stops and says so", async () => {
    const id = await setUpServer();
    await connect(id, OLD);
    const update = await queued(id);
    ssh.fingerprint = OTHER_KEY;
    expect(await carryOut(update.id)).toBe("done");
    expect(ssh.scripts).toEqual([]);
    const reason = hostKeyChangedMessage(FINGERPRINT, OTHER_KEY);
    expect((await updatesOf(id))[0]).toMatchObject({
      state: "failed",
      failure_kind: "host_key_changed",
      reason,
    });
    const view = await runnerOf(id);
    expect(view.update.message).toBe(runnerUpdateFailedMessage(OLD, VERSION, reason));
    expect(view.state).toBe("online");
    // The recorded key stays.
    const row = await harness.test.db
      .selectFrom("server")
      .select("host_key_fingerprint")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.host_key_fingerprint).toBe(FINGERPRINT);
  });

  test("no passwordless sudo, or a refused key: setup's words, and the old runner keeps working", async () => {
    const id = await setUpServer("prod-1", { user: "deploy" });
    await connect(id, OLD);
    const update = await queued(id);
    ssh.sudo = "password";
    expect(await carryOut(update.id)).toBe("done");
    expect(ssh.scripts).toEqual([]);
    expect(await runnerOf(id)).toMatchObject({
      state: "online",
      version: OLD,
      update: {
        state: "failed",
        reason: passwordlessSudoMessage("deploy"),
        message: runnerUpdateFailedMessage(OLD, VERSION, passwordlessSudoMessage("deploy")),
      },
      canUpdate: true,
    });
    // Update runner tries again now; this time the key is refused.
    ssh.sudo = "works";
    ssh.reject = true;
    const pressed = await owner.post(`/servers/${id}/runner/update`, {});
    expect(pressed.status).toBe(202);
    expect(pressed.body.runner.update).toMatchObject({ state: "waiting" });
    const again = (await updatesOf(id))[0] as { id: string; trigger: string };
    expect(again.trigger).toBe("manual");
    expect(await carryOut(again.id)).toBe("done");
    expect((await runnerOf(id)).update.message).toBe(
      `This server's runner is ${OLD} and Nearzero is ${VERSION}. Updating it failed: ${SETUP_MESSAGES.keyRejected}`,
    );
  });
});

describe("the old runner put back, or not (spec 32.25)", () => {
  test("no copy of the old runner on the server: the failure says it wasn't put back, and why", async () => {
    configureServerSetup(harness.services, { runnerUpdateWaitMs: 600 });
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const update = await queued(id);
    ssh.onSwitch = async () => runner.disconnect();
    ssh.rollbackAnswer = result(
      "",
      UPDATE_EXIT.noPrevious,
      "There is no old runner on the server to put back.\n",
    );
    expect(await carryOut(update.id)).toBe("done");
    expect(ssh.scripts).toEqual(["facts", "upload", "stage", "switch", "rollback"]);
    const reason =
      "The new runner didn't connect within 2 minutes, and the old runner couldn't be put back. The server has no copy of the old runner. Run setup again from the server's page to install the runner";
    expect((await updatesOf(id))[0]).toMatchObject({
      state: "failed",
      failure_kind: "rollback_failed",
      reason,
    });
    const view = await runnerOf(id);
    expect(view.update.message).toBe(
      `This server's runner is ${OLD} and Nearzero is ${VERSION}. Updating it failed: ${reason}.`,
    );
    expect(view.update.message).not.toContain("was put back");
    expect((await auditOf(id))[0]?.details).toMatchObject({
      result: "failed",
      kind: "rollback_failed",
      reason,
    });
  });

  test("signing in again to put the old runner back fails: the failure says so, with setup's words", async () => {
    configureServerSetup(harness.services, { runnerUpdateWaitMs: 600 });
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const update = await queued(id);
    ssh.onSwitch = async () => runner.disconnect();
    // The connection drops while the runner restarts, and the server refuses the key after.
    ssh.onRollback = async () => {
      ssh.reject = true;
      throw new SshFailure("closed", "the connection dropped");
    };
    expect(await carryOut(update.id)).toBe("done");
    expect(ssh.scripts).toEqual(["facts", "upload", "stage", "switch", "rollback"]);
    expect(ssh.connects).toBe(2);
    const reason = `The new runner didn't connect within 2 minutes, and the old runner couldn't be put back. Signing in again failed: ${SETUP_MESSAGES.keyRejected} Run setup again from the server's page to install the runner`;
    expect((await updatesOf(id))[0]).toMatchObject({
      state: "failed",
      failure_kind: "rollback_failed",
      reason,
    });
    expect((await runnerOf(id)).update.message).toBe(
      `This server's runner is ${OLD} and Nearzero is ${VERSION}. Updating it failed: ${reason}.`,
    );
  });
});

describe("no recorded host key: the update doesn't connect (spec 32.25)", () => {
  const SENTENCE = `This server's runner is ${OLD} and Nearzero is ${VERSION}. Updating it failed: This server's host key isn't recorded, so Nearzero didn't connect to it. Run setup again from the server's page: setup records the host key.`;

  async function hostKey(id: string) {
    return (
      await harness.test.db
        .selectFrom("server")
        .select("host_key_fingerprint")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).host_key_fingerprint;
  }

  test("after Forget host key, neither the automatic update nor Update runner connects; setup records the key again", async () => {
    const id = await setUpServer();
    expect((await owner.delete(`/servers/${id}/host-key`)).status).toBe(200);
    await connect(id, OLD);
    const update = await queued(id);
    expect(await carryOut(update.id)).toBe("done");
    expect(ssh.connects).toBe(0);
    expect(ssh.scripts).toEqual([]);
    expect((await updatesOf(id))[0]).toMatchObject({
      state: "failed",
      failure_kind: "host_key_not_recorded",
    });
    expect((await runnerOf(id)).update.message).toBe(SENTENCE);
    expect(await hostKey(id)).toBeNull();

    const pressed = await owner.post(`/servers/${id}/runner/update`, {});
    expect(pressed.status).toBe(202);
    const again = (await updatesOf(id))[0] as { id: string; trigger: string };
    expect(again.trigger).toBe("manual");
    expect(await carryOut(again.id)).toBe("done");
    expect(ssh.connects).toBe(0);
    expect((await runnerOf(id)).update.message).toBe(SENTENCE);
    expect(await hostKey(id)).toBeNull();

    // Setup's sign-in still records the host key on its first contact.
    const access = await loadServerAccess(harness.test.db, id);
    if (!access) throw new Error("no server");
    const opened = await openSession(harness.services, access);
    opened.session.close();
    expect(opened.recordedNow).toBe(true);
    expect(await hostKey(id)).toBe(FINGERPRINT);
  });

  test("a new address forgets the host key: the update doesn't connect", async () => {
    const id = await setUpServer();
    const moved = await owner.patch(`/servers/${id}`, { address: "203.0.113.99" });
    expect(moved.status).toBe(200);
    expect(moved.body.server.hostKeyFingerprint).toBeNull();
    await connect(id, OLD);
    const update = await queued(id);
    expect(await carryOut(update.id)).toBe("done");
    expect(ssh.connects).toBe(0);
    expect((await runnerOf(id)).update.message).toBe(SENTENCE);
  });
});

describe("an update that stopped doesn't hold the server (spec 32.25)", () => {
  async function heldDeploy(id: string, workspaceId: string) {
    const { environments } = await makeProject(owner, "Shop");
    const created = await makeService(owner, environments.development as string, {
      kind: "application",
      name: "web",
      settings: { servicePort: 3000 },
    });
    await harness.test.db
      .updateTable("service")
      .set({ server_id: id })
      .where("id", "=", created.service.id)
      .execute();
    const deploy = await requestDeploy(harness.test.db, {
      serviceId: created.service.id,
      workspaceId,
      trigger: "manual",
      requestedBy: null,
    });
    return deploy.deployment.id as string;
  }

  /** The update as its job left it after running out of attempts mid-update, 16 minutes ago. */
  async function stall(update: { id: string; job_id: number | null }) {
    await harness.test.db
      .updateTable("job")
      .set({ state: "failed" })
      .where("id", "=", update.job_id as number)
      .execute();
    await harness.test.db
      .updateTable("runner_update")
      .set({
        state: "running",
        started_at: new Date(Date.now() - 20 * 60_000),
        updated_at: new Date(Date.now() - 16 * 60_000),
      })
      .where("id", "=", update.id)
      .execute();
  }

  test("a deploy held by an update that stopped reporting starts once that update is ended, without the daily sweep", async () => {
    const id = await setUpServer();
    await connect(id, OLD);
    const update = await queued(id);
    await stall(update);
    const deploy = await heldDeploy(id, update.workspace_id);
    expect(await startBuilding(harness.test.db, deploy)).toMatchObject({ start: true });
    expect((await updatesOf(id))[0]).toMatchObject({ state: "failed", failure_kind: "stalled" });
    expect((await auditOf(id)).at(-1)?.details).toMatchObject({
      result: "failed",
      kind: "stalled",
    });
  });

  test("setup isn't refused because of it", async () => {
    const id = await setUpServer();
    await connect(id, OLD);
    await stall(await queued(id));
    const started = await owner.post(`/servers/${id}/setup`, {});
    expect(started.status).toBe(202);
    expect((await updatesOf(id))[0]).toMatchObject({ state: "failed", failure_kind: "stalled" });
  });

  test("another server's update doesn't wait for it (one at a time per workspace)", async () => {
    const id = await setUpServer();
    const other = await setUpServer("prod-2");
    await connect(id, OLD);
    const otherRunner = await connect(other, OLD);
    await stall(await queued(id));
    const next = await queued(other);
    ssh.onSwitch = async () => restartAs(otherRunner, VERSION);
    expect(await carryOut(next.id)).toBe("done");
    expect((await updatesOf(other))[0]).toMatchObject({ state: "succeeded" });
    expect((await updatesOf(id))[0]).toMatchObject({ state: "failed", failure_kind: "stalled" });
  });

  test("a runner that connects at the version the update was going to ends that update as done", async () => {
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const update = await queued(id);
    // The job gave up in the middle of the update; the new runner came up anyway.
    await harness.test.db
      .updateTable("job")
      .set({ state: "failed" })
      .where("id", "=", update.job_id as number)
      .execute();
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "running", started_at: new Date(), updated_at: new Date() })
      .where("id", "=", update.id)
      .execute();
    const deploy = await heldDeploy(id, update.workspace_id);
    expect(await startBuilding(harness.test.db, deploy)).toMatchObject({
      start: false,
      serverBusy: { runnerUpdate: VERSION },
    });
    // An older runner connecting again doesn't end it.
    await restartAs(runner, OLD);
    await Bun.sleep(200);
    expect((await updatesOf(id))[0]).toMatchObject({ state: "running" });
    await restartAs(runner, VERSION);
    // The connection ends the update on its own: its row says so first, then the audit trail.
    await eventually(
      "the update to end and be recorded",
      async () =>
        (await updatesOf(id))[0]?.state === "succeeded" &&
        (await auditOf(id)).some((row) => row.action === "server.runner-update-finished"),
    );
    expect((await auditOf(id)).at(-1)?.details).toMatchObject({
      result: "updated",
      runnerVersion: VERSION,
    });
    expect(await startBuilding(harness.test.db, deploy)).toMatchObject({ start: true });
  });
});

describe("Update runner (spec 32.25)", () => {
  test("only people who may set the server up; only when the runner is older and nothing runs", async () => {
    const id = await setUpServer();
    const runner = await connect(id, OLD);
    const update = await queued(id);
    // Already queued.
    const busy = await owner.post(`/servers/${id}/runner/update`, {});
    expect(busy.status).toBe(409);
    expect(busy.body.error.message).toBe(RUNNER_UPDATE_MESSAGES.alreadyRunning);
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "failed", reason: "x", finished_at: new Date() })
      .where("id", "=", update.id)
      .execute();
    const member = await addMemberThroughInvitation(harness, owner, "mia@example.com");
    expect([403, 404]).toContain((await member.post(`/servers/${id}/runner/update`, {})).status);
    expect((await owner.post("/servers/host/runner/update", {})).status).toBe(400);
    const pressed = await owner.post(`/servers/${id}/runner/update`, {});
    expect(pressed.status).toBe(202);
    const audit = await auditOf(id);
    expect(audit.map((row) => [row.action, row.actor_kind])).toEqual([
      ["server.runner-update-requested", "person"],
    ]);
    // Up to date: nothing to do.
    await harness.test.db.deleteFrom("runner_update").execute();
    await restartAs(runner, VERSION);
    const current = await owner.post(`/servers/${id}/runner/update`, {});
    expect(current.status).toBe(409);
    expect(current.body.error.message).toBe(RUNNER_UPDATE_MESSAGES.notNeeded);
    expect(await runnerOf(id)).toMatchObject({ canUpdate: false, outdated: false });
  });
});

describe("a server being deleted isn't updated (spec 32.29b)", () => {
  test("its runner connecting or Update runner queues nothing while the delete runs", async () => {
    const id = await setUpServer();
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
    await connect(id, OLD);
    await Bun.sleep(200);
    expect(await updatesOf(id)).toEqual([]);
    const pressed = await owner.post(`/servers/${id}/runner/update`, {});
    expect(pressed.status).toBe(409);
    expect(pressed.body.error.message).toBe("prod-1 is being deleted.");
    expect(await updatesOf(id)).toEqual([]);
  });

  test("one queued before the delete waits for it, and touches nothing", async () => {
    const id = await setUpServer();
    await connect(id, OLD);
    const update = await queued(id);
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
    expect(await workOnServer(harness.test.db, id)).toBe("the server's delete");
    expect(await carryOut(update.id)).toBe("deferred");
    expect((await updatesOf(id))[0]).toMatchObject({ state: "waiting", waiting_for: "work" });
    expect(ssh.scripts).toEqual([]);
  });
});

describe("the Agent reports updates and can't start one (spec 32.25)", () => {
  test("its server answers carry the runner's version and a failed update", async () => {
    const id = await setUpServer();
    await connect(id, OLD);
    const update = await queued(id);
    await harness.test.db
      .updateTable("runner_update")
      .set({
        state: "failed",
        reason: SETUP_MESSAGES.keyRejected,
        failure_kind: "key_rejected",
        finished_at: new Date(),
      })
      .where("id", "=", update.id)
      .execute();
    const ctx = {
      services: harness.services,
      actor: await ownerActor(),
      signal: new AbortController().signal,
    } as never;
    const read = (await readServerCapability.run(ctx, { server: "prod-1" } as never)) as {
      result: { runner: Record<string, unknown> };
    };
    const message = runnerUpdateFailedMessage(OLD, VERSION, SETUP_MESSAGES.keyRejected);
    expect(read.result.runner).toMatchObject({
      version: OLD,
      nearzeroVersion: VERSION,
      olderThanNearzero: true,
      update: {
        state: "failed",
        from: OLD,
        to: VERSION,
        message,
        reason: SETUP_MESSAGES.keyRejected,
        nextStep: RUNNER_UPDATE_MESSAGES.agentNextStep,
      },
    });
    const list = (await listServersCapability.run(ctx, {} as never)) as {
      result: { servers: Record<string, unknown>[] };
    };
    expect(list.result.servers[0]).toMatchObject({
      runnerVersion: OLD,
      runnerUpdate: { state: "failed", message },
    });
    // No capability starts an update.
    for (const capability of capabilityCatalog()) {
      expect(`${capability.name} ${capability.description}`).not.toMatch(
        /update[_ ]runner|runner[_ ]update/i,
      );
    }
  });
});
