import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  alsoHostRemovalNote,
  FIREWALL_CLOSE_COMMANDS,
  firewallKeptLine,
  NEARZERO_LABELS,
  noSudoRemovalReason,
  refusedRemovalNote,
  SETUP_MESSAGES,
  UNINSTALL_COMMAND,
  unreachableRemovalNote,
} from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { healthWatch, watchHealth } from "../src/deploys/health-watch.ts";
import { requestDeploy } from "../src/deploys/queue.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { verifyCredential } from "../src/runners/credentials.ts";
import type { RunnerHub } from "../src/runners/hub.ts";
import { createRunnerHub } from "../src/runners/wiring.ts";
import { REMOVAL_JOB, removeServerJob } from "../src/server-setup/removal.ts";
import {
  fromRunnerAnswer,
  parseServerDeleteOutput,
  serverDeleteScript,
  unrecordedSetup,
} from "../src/server-setup/server-delete.ts";
import { configureServerSetup } from "../src/server-setup/settings.ts";
import {
  type CommandResult,
  type ExecOptions,
  type HostKeyPolicy,
  SshFailure,
  type SshSession,
  type SshTarget,
} from "../src/server-setup/ssh.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { runnerTeardown } from "../src/service-runtime/teardown.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { deleteServerNow, runRemovals } from "./support/server-delete.ts";

/**
 * Deleting a server removes Nearzero from it (spec 32.28e): its runner does it, or, when the
 * runner can't, the uninstaller of this version over SSH (the stored key and the recorded host
 * key only); when neither can, the server is deleted all the same and the result names the
 * command to run there. Nothing is ever removed from the Nearzero host's machine. The removal
 * itself runs against real servers in e2e/server-setup.
 */

setDefaultTimeout(60_000);

const FINGERPRINT = "SHA256:Zk0rbqH3s1Q6s3o8V5mJmQm2d2S0QjG4mS4nE3bVb8A";
const UBUNTU = `PRETTY_NAME="Ubuntu 24.04.3 LTS"\nID=ubuntu\nID_LIKE=debian\nVERSION_CODENAME=noble\n`;

/** The server SSH reaches, as these tests script it. */
const ssh = {
  /** "ok" signs in; "unreachable" never answers; "reject" refuses the key; "nosudo" signs in
   * but its user has no passwordless sudo. */
  mode: "ok" as "ok" | "unreachable" | "reject" | "nosudo",
  /** What the uninstaller answers: its output, exit code and errors. */
  uninstaller: { stdout: "", code: 0, stderr: "" },
  /** The uninstaller runs until it is stopped (the control plane stopping). */
  hang: false,
  /** Every sign-in, with the host key it expected. */
  connects: [] as { user: string; expected: string | null }[],
  /** Every script the uninstaller ran with (its first line). */
  runs: [] as string[],
};

function result(stdout: string, code = 0, stderr = ""): CommandResult {
  return { code, signal: null, stdout, stderr };
}

function connector() {
  return {
    async connect(target: SshTarget, policy: HostKeyPolicy): Promise<SshSession> {
      ssh.connects.push({ user: target.user, expected: policy.expected });
      if (ssh.mode === "unreachable") throw new SshFailure("unreachable", "connection refused");
      if (ssh.mode === "reject") throw new SshFailure("key_rejected", "refused");
      if (policy.expected && policy.expected !== FINGERPRINT) {
        throw new SshFailure("host_key_changed", "changed", FINGERPRINT);
      }
      return {
        fingerprint: FINGERPRINT,
        close() {},
        async shell() {
          throw new SshFailure("closed", "no pty");
        },
        async exec(command: string, options: ExecOptions = {}) {
          const input = typeof options.stdin === "string" ? options.stdin : "";
          if (command.startsWith("echo ::nz-ok::")) return result("::nz-ok::\n");
          if (command === "sudo -n true") {
            return ssh.mode === "nosudo"
              ? result("", 1, "sudo: a password is required")
              : result("");
          }
          if (input.includes("::os-release::begin")) {
            return result(
              `uid=0\nuser=root\narch=x86_64\nbash=/bin/bash\nsudo=/usr/bin/sudo\nsystemd=yes\nmem_kb=2000000\nswap_kb=0\ndisk_free_kb=40000000\n::os-release::begin\n${UBUNTU}::os-release::end\n`,
            );
          }
          if (input.startsWith("set -- --yes --server-delete")) {
            ssh.runs.push(input.slice(0, input.indexOf("\n")));
            if (ssh.hang) {
              return new Promise<CommandResult>((_, reject) => {
                options.signal?.addEventListener("abort", () =>
                  reject(new SshFailure("closed", "stopped")),
                );
              });
            }
            const { stdout, code, stderr } = ssh.uninstaller;
            return result(stdout, code, stderr);
          }
          return result("");
        },
      };
    },
  };
}

let harness: Harness;
let owner: Browser;
let keyId = "";
let runners: FakeRunner[] = [];

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  harness = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  configureServerSetup(harness.services, { connector: connector(), strictHostKeyChecking: true });
});

afterAll(async () => {
  harness?.services.runners.stop();
  await harness?.drop();
});

beforeEach(async () => {
  for (const runner of runners) runner.disconnect();
  runners = [];
  await harness.reset();
  await sql`truncate ssh_key, server, runner, server_setup_run, server_removal, job cascade`.execute(
    harness.test.db,
  );
  owner = await setUpNamedOwner(harness);
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "deploy" });
  const key = await owner.post("/ssh-keys", {
    name: "deploy",
    publicKey: generated.body.publicKey,
    privateKey: generated.body.privateKey,
  });
  keyId = key.body.key.id;
  ssh.mode = "ok";
  ssh.uninstaller = { stdout: "", code: 0, stderr: "" };
  ssh.hang = false;
  ssh.connects = [];
  ssh.runs = [];
});

/** A server setup signed in to (its host key recorded), as a finished setup leaves it. */
async function addServer(
  name = "edge-1",
  options: { signedIn?: boolean; user?: string; address?: string } = {},
): Promise<string> {
  const added = await owner.post("/servers", {
    name,
    sshKeyId: keyId,
    address: options.address ?? "198.51.100.61",
    sshUser: options.user ?? "root",
  });
  expect(added.status).toBe(201);
  const id = added.body.server.id as string;
  if (options.signedIn !== false) {
    await harness.test.db
      .updateTable("server")
      .set({ host_key_fingerprint: FINGERPRINT, setup_state: "ready" })
      .where("id", "=", id)
      .execute();
  }
  return id;
}

async function connect(serverId: string): Promise<FakeRunner> {
  const runner = await FakeRunner.connect(harness.test.db, harness.services.runners, serverId);
  runners.push(runner);
  for (let i = 0; i < 200 && !harness.services.runners.connection(serverId); i++)
    await Bun.sleep(5);
  return runner;
}

/** What the runner was asked while the server was removed (not what it gets when it connects). */
function removalCommands(runner: FakeRunner) {
  return runner.commands.filter(
    (command) => command.kind === "container.list" || command.kind === "server.uninstall",
  );
}

/** A setup run of the given version, whose log holds these lines after its first. */
async function setupRun(serverId: string, version: string, lines: string[]): Promise<void> {
  const workspace = await harness.test.db
    .selectFrom("server")
    .select("workspace_id")
    .where("id", "=", serverId)
    .executeTakeFirstOrThrow();
  const run = await harness.test.db
    .insertInto("server_setup_run")
    .values({
      server_id: serverId,
      workspace_id: workspace.workspace_id,
      state: "succeeded",
      steps: JSON.stringify([]),
      ssh_user: "root",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const text = [`Initializing server setup (Nearzero ${version})`, ...lines];
  await harness.test.db
    .insertInto("server_setup_log")
    .values(text.map((line, index) => ({ run_id: run.id, seq: index + 1, text: line })))
    .execute();
}

const ANSWER = {
  removed: { containers: 4, volumes: 2, networks: 1, images: 3, buildCache: 5, firewallRules: 1 },
  kept: ["the image nginx:mine, which a container that isn't Nearzero's uses"],
  files: "removing",
  setupRemoved: ["the ufw rule allowing 80/tcp", "the Docker CLI plugin docker-compose"],
};

describe("deleting a server removes Nearzero from it (spec 32.28e)", () => {
  test("its runner removes Nearzero, then the server's records go; the result lists both", async () => {
    const id = await addServer();
    const runner = await connect(id);
    runner.extraHandlers.set("server.uninstall", async () => ANSWER);
    const deleted = await deleteServerNow(harness, owner, id);
    expect(deleted.status).toBe(202);
    expect(deleted.body.message).toBe(SETUP_MESSAGES.removalStartedEmpty);
    expect(deleted.removal).toMatchObject({
      state: "succeeded",
      message: SETUP_MESSAGES.serverDeleted,
      items: [],
      uninstall: {
        outcome: "removed",
        via: "runner",
        note: null,
        removed: [
          "4 containers",
          "2 volumes",
          "1 network",
          "3 images",
          "5 build cache records",
          "1 firewall rule for the ports apps published",
          "the ufw rule allowing 80/tcp",
          "the Docker CLI plugin docker-compose",
          "the runner and its service, and Nearzero's folders and files",
        ],
        kept: ["the image nginx:mine, which a container that isn't Nearzero's uses"],
        commands: [],
      },
    });
    // It looked for the Nearzero host's containers first, then asked the runner.
    expect(removalCommands(runner).map((command) => command.kind)).toEqual([
      "container.list",
      "server.uninstall",
    ]);
    expect(removalCommands(runner)[0]?.params).toEqual({
      all: true,
      labels: ["dev.nearzero.component=control"],
    });
    expect(removalCommands(runner)[1]?.params).toEqual({
      delaySeconds: 5,
      apps: [],
      setupPlugins: [],
    });
    // SSH wasn't needed; the server and its runner's credential are gone.
    expect(ssh.connects).toEqual([]);
    expect((await owner.get(`/servers/${id}`)).status).toBe(404);
    expect(await verifyCredential(harness.test.db, "0".repeat(64))).toBeNull();
    const audit = await harness.test.db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", "server.deleted")
      .executeTakeFirstOrThrow();
    expect(audit.details).toMatchObject({
      withServices: false,
      nearzero: "removed",
      via: "runner",
    });
  });

  test("a runner too old for server.uninstall: the uninstaller of this version runs over SSH", async () => {
    const id = await addServer();
    const runner = await connect(id);
    runner.extraHandlers.set("server.uninstall", async () => {
      throw Object.assign(new Error("Unknown command."), { code: "unsupported" });
    });
    ssh.uninstaller = {
      stdout: [
        "  Removing Nearzero and what it deployed...",
        "nzu-delete=removed",
        "nzu-delete-removed=Nearzero's containers, volumes, networks and images, and the build cache its builds made",
        "nzu-delete-removed=the Docker CLI plugin docker-buildx",
        "nzu-delete-removed=the runner and its service, and Nearzero's folders and files",
        "nzu-delete-kept=the image nginx:mine, which was on this server before Nearzero, or something else still uses it",
        "",
      ].join("\n"),
      code: 0,
      stderr: "",
    };
    // Set up before 1.1.0, which kept no record: its log names the plugin and the firewall.
    await setupRun(id, "1.0.4", [
      "  Installed the buildx plugin 0.29.1.",
      "  Opened 80/tcp, 443/tcp and 443/udp in ufw.",
    ]);
    const deleted = await deleteServerNow(harness, owner, id);
    expect(deleted.removal).toMatchObject({
      state: "succeeded",
      message: SETUP_MESSAGES.serverDeleted,
      uninstall: {
        outcome: "removed",
        via: "ssh",
        removed: [
          "Nearzero's containers, volumes, networks and images, and the build cache its builds made",
          "the Docker CLI plugin docker-buildx",
          "the runner and its service, and Nearzero's folders and files",
        ],
        kept: [
          "the image nginx:mine, which was on this server before Nearzero, or something else still uses it",
          firewallKeptLine("ufw"),
        ],
        commands: [
          {
            what: "Close 80/tcp, 443/tcp and 443/udp in ufw",
            command: FIREWALL_CLOSE_COMMANDS.ufw,
          },
        ],
      },
    });
    // The recorded host key only, and the plugin by name.
    expect(ssh.connects).toEqual([{ user: "root", expected: FINGERPRINT }]);
    expect(ssh.runs).toEqual(["set -- --yes --server-delete --setup-plugins=docker-buildx"]);
    expect((await owner.get(`/servers/${id}`)).status).toBe(404);
  });

  test("an offline runner: SSH; the uninstaller there refusing is reported, and the server still goes", async () => {
    const id = await addServer();
    await harness.test.db
      .insertInto("runner")
      .values({ server_id: id, credential_hash: "1".repeat(64) })
      .execute();
    ssh.uninstaller = {
      stdout:
        "nzu-delete-refused=Docker is installed but isn't running, so Nearzero's containers, volumes and images can't be removed, and nothing was.\nnzu-delete-refused=Start Docker (for example: sudo systemctl start docker), then run this uninstaller again.\n",
      code: 1,
      stderr: "Docker is installed but isn't running…\n",
    };
    const deleted = await deleteServerNow(harness, owner, id);
    const note = refusedRemovalNote(
      "edge-1",
      "Docker is installed but isn't running, so Nearzero's containers, volumes and images can't be removed, and nothing was. Start Docker (for example: sudo systemctl start docker), then run this uninstaller again.",
    );
    expect(note).toEndWith(`To remove it later, run this on the server: ${UNINSTALL_COMMAND}`);
    expect(deleted.removal).toMatchObject({
      state: "succeeded",
      message: `${SETUP_MESSAGES.serverDeleted}. ${note}`,
      uninstall: {
        outcome: "refused",
        via: "ssh",
        note,
        commands: [{ what: "Remove Nearzero from the server", command: UNINSTALL_COMMAND }],
      },
    });
    expect((await owner.get(`/servers/${id}`)).status).toBe(404);
  });

  test("SSH signs in but its user has no passwordless sudo: it is deleted, and the result says so", async () => {
    const id = await addServer("edge-1", { user: "ubuntu" });
    ssh.mode = "nosudo";
    const deleted = await deleteServerNow(harness, owner, id);
    const note = refusedRemovalNote("edge-1", noSudoRemovalReason("ubuntu"));
    expect(note).toBe(
      "Nearzero couldn't remove itself from edge-1: the user \"ubuntu\" has no passwordless sudo there, so the uninstaller couldn't run. To remove it later, run this on the server: curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash",
    );
    expect(deleted.removal).toMatchObject({
      state: "succeeded",
      message: `${SETUP_MESSAGES.serverDeleted}. ${note}`,
      uninstall: { outcome: "refused", via: "ssh", note, removed: [], kept: [] },
    });
    // It signed in, and the uninstaller never ran.
    expect(ssh.connects).toHaveLength(1);
    expect(ssh.runs).toEqual([]);
    expect((await owner.get(`/servers/${id}`)).status).toBe(404);
  });

  test("neither the runner nor SSH reaches it: it is deleted, and the result names the command", async () => {
    const id = await addServer();
    ssh.mode = "unreachable";
    const deleted = await deleteServerNow(harness, owner, id);
    expect(unreachableRemovalNote("edge-1")).toBe(
      "Couldn't reach edge-1 to remove Nearzero from it. To remove it later, run this on the server: curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash",
    );
    expect(deleted.removal).toMatchObject({
      state: "succeeded",
      message: `${SETUP_MESSAGES.serverDeleted}. ${unreachableRemovalNote("edge-1")}`,
      uninstall: { outcome: "unreachable", via: null, removed: [], kept: [] },
    });
    expect(ssh.connects).toHaveLength(1);
    expect((await owner.get(`/servers/${id}`)).status).toBe(404);
  });

  test("SSH uses the recorded host key only: without one, it isn't tried", async () => {
    const id = await addServer("edge-1", { signedIn: false });
    // A runner that joined with the join command, now offline: Nearzero was there.
    await harness.test.db
      .insertInto("runner")
      .values({ server_id: id, credential_hash: "2".repeat(64) })
      .execute();
    const deleted = await deleteServerNow(harness, owner, id);
    expect(deleted.removal).toMatchObject({ uninstall: { outcome: "unreachable" } });
    expect(ssh.connects).toEqual([]);
    // No host key was recorded on the way.
    expect(
      await harness.test.db.selectFrom("server").select("id").where("id", "=", id).execute(),
    ).toEqual([]);
  });

  test("a server setup never signed in to, with no runner: nothing is tried", async () => {
    const id = await addServer("edge-1", { signedIn: false });
    const deleted = await deleteServerNow(harness, owner, id);
    expect(deleted.removal).toMatchObject({
      state: "succeeded",
      message: SETUP_MESSAGES.serverDeleted,
      uninstall: { outcome: "nothing", via: null, removed: [], kept: [], commands: [] },
    });
    expect(ssh.connects).toEqual([]);
  });

  test("the Nearzero host's machine keeps everything: its runner is never asked to remove", async () => {
    const id = await addServer();
    const runner = await connect(id);
    runner.containers.set("control-1", {
      id: "control-1",
      name: "nearzero-control",
      image: "ghcr.io/nearzero/control:1.1.3",
      labels: { "dev.nearzero.component": "control", "dev.nearzero.edition": "1" },
      env: {},
      state: "running",
      exitCode: 0,
      startedAt: new Date().toISOString(),
      restartCount: 0,
      output: "",
      ports: [],
      files: [],
      mounts: [],
      createdAt: Date.now(),
    });
    const deleted = await deleteServerNow(harness, owner, id);
    expect(deleted.removal).toMatchObject({
      state: "succeeded",
      message: `${SETUP_MESSAGES.serverDeleted}. ${alsoHostRemovalNote("edge-1")}`,
      uninstall: { outcome: "host", via: "runner", removed: [], kept: [] },
    });
    expect(alsoHostRemovalNote("edge-1")).toBe(
      "edge-1 is also the Nearzero host, so nothing was removed from it.",
    );
    expect(removalCommands(runner).map((command) => command.kind)).toEqual(["container.list"]);
    expect(ssh.connects).toEqual([]);
  });

  test("the uninstaller over SSH finds the Nearzero host there: nothing removed, and said", async () => {
    const id = await addServer();
    ssh.uninstaller = {
      stdout:
        "This server is also the Nearzero host, so nothing was removed from it.\nnzu-delete=host\n",
      code: 0,
      stderr: "",
    };
    const deleted = await deleteServerNow(harness, owner, id);
    expect(deleted.removal).toMatchObject({
      message: `${SETUP_MESSAGES.serverDeleted}. ${alsoHostRemovalNote("edge-1")}`,
      uninstall: { outcome: "host", via: "ssh" },
    });
  });

  test("a job that runs again goes on to the records: Nearzero isn't removed twice", async () => {
    const id = await addServer();
    const runner = await connect(id);
    runner.extraHandlers.set("server.uninstall", async () => ANSWER);
    const started = await owner.delete(`/servers/${id}`);
    expect(started.status).toBe(202);
    // As if an earlier attempt removed Nearzero and stopped before the records went.
    const written = {
      outcome: "removed",
      via: "runner",
      note: null,
      removed: ["x"],
      kept: [],
      commands: [],
    };
    await harness.test.db
      .updateTable("server_removal")
      .set({ uninstall: JSON.stringify(written) })
      .where("server_id", "=", id)
      .execute();
    await runRemovals(harness);
    expect(runner.commands.filter((command) => command.kind === "server.uninstall")).toEqual([]);
    const followed = (await owner.get(`/servers/${id}/removal`)).body.removal;
    expect(followed).toMatchObject({ state: "succeeded", uninstall: written });
  });

  test("with services, the tick is still needed, and they go before Nearzero does", async () => {
    const id = await addServer();
    const runner = await connect(id);
    runner.extraHandlers.set("server.uninstall", async () => ANSWER);
    const project = await owner.post("/projects", { name: "shop" });
    const service = await owner.post(`/environments/${project.body.environmentId}/services`, {
      kind: "redis",
      name: "cache",
      serverId: id,
    });
    expect(service.status).toBe(201);
    const refused = await owner.delete(`/servers/${id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("Server has active services, please delete them first");
    const deleted = await deleteServerNow(harness, owner, id, "?deleteServices=true");
    expect(deleted.body.message).toBe(SETUP_MESSAGES.removalStarted);
    expect(deleted.removal).toMatchObject({
      state: "succeeded",
      items: [{ name: "cache", state: "removed" }],
      uninstall: { outcome: "removed", via: "runner" },
    });
    // The service's app is one Nearzero ran there, for its pack caches (32.28f).
    const asked = runner.commands.find((command) => command.kind === "server.uninstall");
    expect(asked?.params.apps).toEqual([service.body.service.appName]);
    const kinds = removalCommands(runner).map((command) => command.kind);
    expect(kinds.lastIndexOf("container.list")).toBeLessThan(kinds.indexOf("server.uninstall"));
  });
});

describe("a delete interrupted by a restart runs again (spec 32.29b)", () => {
  /** The removal's job, as the control plane's worker keeps it. */
  async function removalJob() {
    return harness.test.db
      .selectFrom("job")
      .select(["state", "attempts"])
      .where("kind", "=", REMOVAL_JOB)
      .executeTakeFirstOrThrow();
  }

  /** What a person following the delete sees, and whether the server is still there. */
  async function followed(id: string) {
    const removal = (await owner.get(`/servers/${id}/removal`)).body.removal;
    const server = await harness.test.db
      .selectFrom("server")
      .select("id")
      .where("id", "=", id)
      .executeTakeFirst();
    const deleted = await harness.test.db
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", "server.deleted")
      .execute();
    return { removal, there: server !== undefined, deleted: deleted.length };
  }

  /** Makes the job's next attempt due now, as its backoff ending would. */
  async function dueNow(): Promise<void> {
    await harness.test.db
      .updateTable("job")
      .set({ run_at: sql<Date>`now()` })
      .where("kind", "=", REMOVAL_JOB)
      .execute();
  }

  /** Runs the test with a runner hub of its own, which it may stop as the control plane does. */
  async function withOwnHub(use: (hub: RunnerHub) => Promise<void>): Promise<void> {
    const services = harness.services as { runners: RunnerHub };
    const kept = services.runners;
    const hub = createRunnerHub(harness.test.db, silentLogger, () => harness.services);
    services.runners = hub;
    try {
      await use(hub);
    } finally {
      services.runners = kept;
      hub.stop();
    }
  }

  test("stopping while the runner removes Nearzero records nothing; the job runs again and finishes", async () => {
    const id = await addServer();
    // Were SSH tried, it would find the server unreachable.
    ssh.mode = "unreachable";
    await withOwnHub(async (hub) => {
      const runner = await FakeRunner.connect(harness.test.db, hub, id);
      runners.push(runner);
      for (let i = 0; i < 200 && !hub.connection(id); i++) await Bun.sleep(5);
      let asked = () => {};
      const reached = new Promise<void>((resolve) => {
        asked = resolve;
      });
      runner.extraHandlers.set("server.uninstall", () => {
        asked();
        return new Promise(() => {});
      });
      expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
      const ran = runRemovals(harness);
      await reached;
      hub.stop();
      await ran;
    });
    const stopped = await followed(id);
    expect(stopped.removal).toMatchObject({ state: "running", uninstall: null });
    expect(stopped.there).toBe(true);
    expect(stopped.deleted).toBe(0);
    expect(ssh.connects).toEqual([]);
    expect(await removalJob()).toEqual({ state: "queued", attempts: 1 });

    // Nearzero is back, and so is the runner: the delete goes on from where it was.
    await harness.test.db.deleteFrom("runner").where("server_id", "=", id).execute();
    const back = await connect(id);
    back.extraHandlers.set("server.uninstall", async () => ANSWER);
    await dueNow();
    await runRemovals(harness);
    const done = await followed(id);
    expect(done.removal).toMatchObject({
      state: "succeeded",
      message: SETUP_MESSAGES.serverDeleted,
      uninstall: { outcome: "removed", via: "runner" },
    });
    expect(done.there).toBe(false);
    expect(done.deleted).toBe(1);
    expect(ssh.connects).toEqual([]);
  });

  test("stopping while its services are removed records nothing; the job runs again and finishes", async () => {
    const id = await addServer();
    ssh.mode = "unreachable";
    const project = await owner.post("/projects", { name: "shop" });
    const made = await owner.post(`/environments/${project.body.environmentId}/services`, {
      kind: "redis",
      name: "cache",
      serverId: id,
    });
    const serviceId = made.body.service.id as string;
    // It ran once, so its teardown asks the runner.
    await harness.test.db
      .updateTable("service")
      .set({ status: "stopped" })
      .where("id", "=", serviceId)
      .execute();
    await withOwnHub(async (hub) => {
      const runner = await FakeRunner.connect(harness.test.db, hub, id);
      runners.push(runner);
      for (let i = 0; i < 200 && !hub.connection(id); i++) await Bun.sleep(5);
      let asked = () => {};
      const reached = new Promise<void>((resolve) => {
        asked = resolve;
      });
      runner.extraHandlers.set("container.list", () => {
        asked();
        return new Promise(() => {});
      });
      expect((await owner.delete(`/servers/${id}?deleteServices=true`)).status).toBe(202);
      const ran = runRemovals(harness);
      await reached;
      hub.stop();
      await ran;
    });
    const stopped = await followed(id);
    expect(stopped.removal).toMatchObject({
      state: "running",
      uninstall: null,
      items: [{ name: "cache", state: "removing", reason: null }],
    });
    expect(stopped.there).toBe(true);
    expect(await removalJob()).toEqual({ state: "queued", attempts: 1 });
    const service = await harness.test.db
      .selectFrom("service")
      .select("deleting_run_id")
      .where("id", "=", serviceId)
      .executeTakeFirst();
    expect(service?.deleting_run_id).not.toBeNull();

    // Nearzero is back, and so is the runner: the service goes, then Nearzero, then the server.
    await harness.test.db.deleteFrom("runner").where("server_id", "=", id).execute();
    const back = await connect(id);
    back.extraHandlers.set("server.uninstall", async () => ANSWER);
    await dueNow();
    await runRemovals(harness);
    const done = await followed(id);
    expect(done.removal).toMatchObject({
      state: "succeeded",
      items: [{ name: "cache", state: "removed" }],
      uninstall: { outcome: "removed", via: "runner" },
    });
    expect(done.there).toBe(false);
  });

  test("stopping while the uninstaller runs over SSH records nothing; the job runs again", async () => {
    const id = await addServer();
    ssh.hang = true;
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
    const worker = new JobWorker({
      db: harness.test.db,
      queue: new JobQueue(harness.test.db, { workerId: "removal-worker" }),
      definitions: [removeServerJob(harness.services, runnerTeardown(harness.services))],
      log: silentLogger,
      pollIntervalMs: 20,
    });
    worker.start();
    for (let i = 0; i < 500 && ssh.runs.length === 0; i++) await Bun.sleep(10);
    expect(ssh.runs).toHaveLength(1);
    // The control plane stops: the job's grace runs out, and it is told to stop.
    await worker.stop({ graceMs: 50 });
    const stopped = await followed(id);
    expect(stopped.removal).toMatchObject({ state: "running", uninstall: null });
    expect(stopped.there).toBe(true);
    expect(stopped.deleted).toBe(0);
    expect(await removalJob()).toEqual({ state: "queued", attempts: 1 });

    ssh.hang = false;
    ssh.uninstaller = { stdout: "nzu-delete=removed\n", code: 0, stderr: "" };
    await dueNow();
    await runRemovals(harness);
    const done = await followed(id);
    expect(done.removal).toMatchObject({
      state: "succeeded",
      uninstall: { outcome: "removed", via: "ssh" },
    });
    expect(done.there).toBe(false);
    expect(ssh.runs).toHaveLength(2);
  });

  test("a runner that can't be asked because Nearzero is stopping isn't taken for an unreachable server", async () => {
    // Joined with the join command: no host key, so SSH can't be tried either.
    const id = await addServer("edge-1", { signedIn: false });
    await withOwnHub(async (hub) => {
      const runner = await FakeRunner.connect(harness.test.db, hub, id);
      runners.push(runner);
      expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
      hub.stop();
      await runRemovals(harness);
    });
    const stopped = await followed(id);
    expect(stopped.removal).toMatchObject({ state: "running", uninstall: null });
    expect(stopped.there).toBe(true);
    expect(await removalJob()).toEqual({ state: "queued", attempts: 1 });
  });

  test("after a restart, a runner that was connected before is waited for before SSH", async () => {
    const id = await addServer("edge-1", { signedIn: false });
    await withOwnHub(async (hub) => {
      const runner = await FakeRunner.connect(harness.test.db, hub, id);
      runners.push(runner);
      runner.extraHandlers.set("server.uninstall", async () => ANSWER);
      // Heard from just before Nearzero (this hub) started; not connected again yet. The hub
      // records the disconnect itself first, so that is waited for before backdating it.
      runner.disconnect();
      for (let i = 0; i < 400; i++) {
        const row = await harness.test.db
          .selectFrom("runner")
          .select("disconnected_at")
          .where("server_id", "=", id)
          .executeTakeFirst();
        if (row?.disconnected_at && !hub.connection(id)) break;
        await Bun.sleep(5);
      }
      await harness.test.db
        .updateTable("runner")
        .set({ last_seen_at: new Date(hub.startedAt - 5_000) })
        .where("server_id", "=", id)
        .execute();
      expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
      const ran = runRemovals(harness);
      await Bun.sleep(300);
      await runner.reconnect();
      await ran;
    });
    expect((await followed(id)).removal).toMatchObject({
      state: "succeeded",
      uninstall: { outcome: "removed", via: "runner" },
    });
  });

  test("a runner that went away while Nearzero ran isn't waited for", async () => {
    const id = await addServer();
    const runner = await connect(id);
    runner.disconnect();
    for (let i = 0; i < 200 && harness.services.runners.connection(id); i++) await Bun.sleep(5);
    ssh.uninstaller = { stdout: "nzu-delete=removed\n", code: 0, stderr: "" };
    const started = Date.now();
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
    await runRemovals(harness);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect((await followed(id)).removal).toMatchObject({
      state: "succeeded",
      uninstall: { outcome: "removed", via: "ssh" },
    });
  });
});

describe("a server can't be deleted while it's being set up or its runner updated (spec 32.29b)", () => {
  async function workspaceOf(id: string): Promise<string> {
    const row = await harness.test.db
      .selectFrom("server")
      .select("workspace_id")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return row.workspace_id;
  }

  async function removals(id: string) {
    return harness.test.db
      .selectFrom("server_removal")
      .select("state")
      .where("server_id", "=", id)
      .execute();
  }

  test("setup running: 409 with how to go on, and nothing starts", async () => {
    const id = await addServer();
    const run = await harness.test.db
      .insertInto("server_setup_run")
      .values({
        server_id: id,
        workspace_id: await workspaceOf(id),
        state: "running",
        steps: "[]",
        ssh_user: "root",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const path of [`/servers/${id}`, `/servers/${id}?deleteServices=true`]) {
      const refused = await owner.delete(path);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toBe(
        "edge-1 is being set up. Wait for setup to finish, then delete it.",
      );
    }
    expect(await removals(id)).toEqual([]);

    // Once setup has finished, the delete goes ahead.
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ state: "succeeded", finished_at: new Date() })
      .where("id", "=", run.id)
      .execute();
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
  });

  test("a setup run that stopped reporting doesn't keep the delete out", async () => {
    const id = await addServer();
    await harness.test.db
      .insertInto("server_setup_run")
      .values({
        server_id: id,
        workspace_id: await workspaceOf(id),
        state: "running",
        steps: "[]",
        ssh_user: "root",
        last_activity_at: new Date(Date.now() - 24 * 60 * 60_000),
      })
      .execute();
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
  });

  test("its runner being updated: 409, and nothing starts", async () => {
    const id = await addServer();
    const update = await harness.test.db
      .insertInto("runner_update")
      .values({
        server_id: id,
        workspace_id: await workspaceOf(id),
        from_version: "1.0.0-dev",
        to_version: "1.1.0-dev",
        trigger: "connected",
        state: "running",
        started_at: new Date(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const refused = await owner.delete(`/servers/${id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(
      "edge-1's runner is being updated. Wait for it to finish, then delete it.",
    );
    expect(await removals(id)).toEqual([]);

    // One that only waits its turn doesn't: the delete goes ahead, and the update keeps waiting.
    await harness.test.db
      .updateTable("runner_update")
      .set({ state: "waiting", started_at: null })
      .where("id", "=", update.id)
      .execute();
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
  });

  test("while it is being deleted, setup and a runner update don't start", async () => {
    const id = await addServer();
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
    const setup = await owner.post(`/servers/${id}/setup`, {});
    expect(setup.status).toBe(409);
    expect(setup.body.error.message).toBe("edge-1 is being deleted.");
    const runs = await harness.test.db
      .selectFrom("server_setup_run")
      .select("id")
      .where("server_id", "=", id)
      .execute();
    expect(runs).toEqual([]);
  });
});

describe("nothing new lands on a server being deleted (spec 32.29b)", () => {
  async function servicesOf(environmentId: string) {
    return harness.test.db
      .selectFrom("service")
      .select(["name", "server_id"])
      .where("environment_id", "=", environmentId)
      .orderBy("name")
      .execute();
  }

  test("creating a service on it answers 409; on another server it goes ahead", async () => {
    const id = await addServer();
    const other = await addServer("edge-2", { address: "198.51.100.62" });
    const project = await owner.post("/projects", { name: "shop" });
    const environment = project.body.environmentId as string;
    expect((await owner.delete(`/servers/${id}`)).status).toBe(202);
    for (const kind of ["redis", "postgres"]) {
      const refused = await owner.post(`/environments/${environment}/services`, {
        kind,
        name: `${kind}-1`,
        serverId: id,
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toBe("edge-1 is being deleted.");
    }
    expect(await servicesOf(environment)).toEqual([]);
    const elsewhere = await owner.post(`/environments/${environment}/services`, {
      kind: "redis",
      name: "cache",
      serverId: other,
    });
    expect(elsewhere.status).toBe(201);
  });

  test("a service created as the delete starts waits for it, then is refused", async () => {
    const id = await addServer();
    const project = await owner.post("/projects", { name: "shop" });
    const environment = project.body.environmentId as string;
    const workspaceId = (
      await harness.test.db
        .selectFrom("server")
        .select("workspace_id")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).workspace_id;
    let commit = () => {};
    const go = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let locked = () => {};
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // A delete starting: it holds the server's row while it records the removal.
    const removal = harness.test.db.transaction().execute(async (trx) => {
      await trx.selectFrom("server").select("id").where("id", "=", id).forUpdate().execute();
      locked();
      await go;
      const job = await new JobQueue(trx, { workerId: "test" }).enqueue({
        kind: REMOVAL_JOB,
        payload: { removalId: "00000000-0000-4000-8000-000000000000" },
        maxAttempts: 10,
      });
      await trx
        .insertInto("server_removal")
        .values({ workspace_id: workspaceId, server_id: id, server_name: "edge-1", job_id: job.id })
        .execute();
    });
    await holding;
    let answered: number | null = null;
    const create = owner
      .post(`/environments/${environment}/services`, { kind: "redis", name: "cache", serverId: id })
      .then((reply) => {
        answered = reply.status;
        return reply;
      });
    let early: number | null = null;
    try {
      await Bun.sleep(300);
      early = answered;
    } finally {
      commit();
      await removal;
    }
    // It waited for the delete to be recorded.
    expect(early).toBeNull();
    const refused = await create;
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("edge-1 is being deleted.");
    expect(await servicesOf(environment)).toEqual([]);
  });

  test("a new environment doesn't copy services onto it, and says so", async () => {
    const id = await addServer();
    const other = await addServer("edge-2", { address: "198.51.100.62" });
    const project = await owner.post("/projects", { name: "shop" });
    const environment = project.body.environmentId as string;
    for (const [name, serverId] of [
      ["cache", id],
      ["queue", other],
    ] as const) {
      const made = await owner.post(`/environments/${environment}/services`, {
        kind: "redis",
        name,
        serverId,
      });
      expect(made.status).toBe(201);
    }
    expect((await owner.delete(`/servers/${id}?deleteServices=true`)).status).toBe(202);
    const created = await owner.post(`/projects/${project.body.project.id}/environments`, {
      name: "staging",
    });
    expect(created.status).toBe(201);
    expect(created.body.copiedServices).toBe(1);
    expect(created.body.notCopied).toEqual([
      { name: "cache", reason: "edge-1 is being deleted, so cache wasn't copied." },
    ]);
    expect(await servicesOf(created.body.environment.id)).toEqual([
      { name: "queue", server_id: other },
    ]);
  });

  test("deploys to it are refused, wherever they come from", async () => {
    const id = await addServer();
    const project = await owner.post("/projects", { name: "shop" });
    const made = await owner.post(`/environments/${project.body.environmentId}/services`, {
      kind: "redis",
      name: "cache",
      serverId: id,
    });
    const serviceId = made.body.service.id as string;
    expect((await owner.delete(`/servers/${id}?deleteServices=true`)).status).toBe(202);
    const refused = await owner.post(`/services/${serviceId}/deployments`, {});
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("edge-1 is being deleted.");
    // A service its teardown couldn't remove is no longer marked as being deleted, while the
    // server's delete still runs: it isn't deployed either, from the console or anywhere else.
    await harness.test.db
      .updateTable("service")
      .set({ deleting_run_id: null })
      .where("id", "=", serviceId)
      .execute();
    const again = await owner.post(`/services/${serviceId}/deployments`, {});
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe("edge-1 is being deleted.");
    const { workspace_id: workspaceId } = await harness.test.db
      .selectFrom("service")
      .select("workspace_id")
      .where("id", "=", serviceId)
      .executeTakeFirstOrThrow();
    await expect(
      requestDeploy(harness.test.db, {
        serviceId,
        workspaceId,
        trigger: "push",
        requestedBy: null,
      }),
    ).rejects.toThrow("edge-1 is being deleted.");
    expect(
      await harness.test.db
        .selectFrom("deployment")
        .select("id")
        .where("service_id", "=", serviceId)
        .execute(),
    ).toEqual([]);
  });
});

describe("the health watch goes on past a service it can't replace (spec 32.29b)", () => {
  test("a service on a server being deleted is skipped; the others are still replaced", async () => {
    const gone = await addServer();
    const kept = await addServer("edge-2", { address: "198.51.100.62" });
    const project = await owner.post("/projects", { name: "shop" });
    const environmentId = project.body.environmentId as string;
    const services: Record<string, string> = {};
    for (const [name, serverId] of [
      ["web-a", gone],
      ["web-b", kept],
    ] as const) {
      const made = await owner.post(`/environments/${environmentId}/services`, {
        kind: "application",
        name,
        serverId,
        settings: { image: "nginx:alpine", servicePort: 80 },
      });
      expect(made.status).toBe(201);
      const serviceId = made.body.service.id as string;
      services[name] = serviceId;
      const service = await harness.test.db
        .selectFrom("service")
        .select(["workspace_id", "project_id", "app_name"])
        .where("id", "=", serviceId)
        .executeTakeFirstOrThrow();
      // It runs there, and its live container fails its health check.
      const deployment = await harness.test.db
        .insertInto("deployment")
        .values({
          workspace_id: service.workspace_id,
          service_id: serviceId,
          project_id: service.project_id,
          environment_id: environmentId,
          service_kind: "application",
          service_name: name,
          app_name: service.app_name,
          project_name: "shop",
          environment_name: "development",
          server_id: serverId,
          server_name: serverId === gone ? "edge-1" : "edge-2",
          status: "active",
          trigger: "manual",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const runner = await connect(serverId);
      runner.containers.set(`c-${name}`, {
        id: `c-${name}`,
        name: `${service.app_name}-1`,
        image: "nginx:alpine",
        labels: {
          [NEARZERO_LABELS.service]: serviceId,
          [NEARZERO_LABELS.deployment]: deployment.id,
        },
        env: {},
        state: "running",
        exitCode: 0,
        startedAt: new Date().toISOString(),
        restartCount: 0,
        output: "",
        ports: [],
        files: [],
        statusText: "Up 1 hour (unhealthy)",
        createdAt: Date.now(),
      });
      await runner.sendState();
    }
    // edge-1's delete runs; its service's teardown didn't remove it, so it is no longer marked
    // as being deleted while the delete still runs, and a Reload of it is refused.
    expect((await owner.delete(`/servers/${gone}?deleteServices=true`)).status).toBe(202);
    await harness.test.db
      .updateTable("service")
      .set({ deleting_run_id: null })
      .where("id", "=", services["web-a"] as string)
      .execute();
    const saved = { ...healthWatch };
    healthWatch.graceMs = 0;
    try {
      expect(await watchHealth(harness.services)).toEqual({
        replaced: [services["web-b"] as string],
        reported: [],
      });
    } finally {
      Object.assign(healthWatch, saved);
    }
    const reloads = await harness.test.db
      .selectFrom("deployment")
      .select("service_id")
      .where("trigger", "=", "reload")
      .execute();
    expect(reloads).toEqual([{ service_id: services["web-b"] as string }]);
  });
});

describe("what the removal reads and writes (spec 32.28e)", () => {
  test("only setups before 1.1.0-dev count: 1.1.0-dev and later recorded what they added (32.29b)", async () => {
    const id = await addServer();
    await setupRun(id, "1.0.0", [
      "  Installed the compose plugin 2.39.1.",
      "  Opened 80/tcp, 443/tcp and 443/udp in iptables. Save the rules with your distribution's tool to keep them after a reboot.",
    ]);
    // 1.0 was released as 1.0.0-dev: it kept no record either.
    await setupRun(id, "1.0.0-dev", ["  Installed the buildx plugin 0.29.1."]);
    await setupRun(id, "1.1.0-dev", [
      "  Installed the buildx plugin 0.29.1.",
      "  Opened 80/tcp, 443/tcp and 443/udp in ufw.",
    ]);
    await setupRun(id, "1.1.2", [
      "  Installed the buildx plugin 0.29.1.",
      "  Opened 80/tcp, 443/tcp and 443/udp in firewalld.",
    ]);
    expect(await unrecordedSetup(harness.test.db, id)).toEqual({
      plugins: ["docker-compose", "docker-buildx"],
      firewalls: ["iptables"],
    });
  });

  test("32.29b: a server set up by 1.1.0-dev gets no close-yourself commands; one set up by 1.0.x does", async () => {
    const recorded = await addServer("edge-1");
    const older = await addServer("edge-2", { address: "198.51.100.62" });
    for (const id of [recorded, older]) {
      const runner = await connect(id);
      runner.extraHandlers.set("server.uninstall", async () => ANSWER);
    }
    const opened = "  Opened 80/tcp, 443/tcp and 443/udp in ufw.";
    await setupRun(recorded, "1.1.0-dev", [opened]);
    await setupRun(older, "1.0.4", [opened]);
    const fromRecorded = await deleteServerNow(harness, owner, recorded);
    // What it recorded was removed: nothing is left for the person to close.
    expect(fromRecorded.removal).toMatchObject({
      state: "succeeded",
      uninstall: { outcome: "removed", via: "runner", kept: ANSWER.kept, commands: [] },
    });
    const fromOlder = await deleteServerNow(harness, owner, older);
    expect(fromOlder.removal).toMatchObject({
      state: "succeeded",
      uninstall: {
        outcome: "removed",
        via: "runner",
        kept: [...ANSWER.kept, firewallKeptLine("ufw")],
        commands: [
          {
            what: "Close 80/tcp, 443/tcp and 443/udp in ufw",
            command: FIREWALL_CLOSE_COMMANDS.ufw,
          },
        ],
      },
    });
  });

  test("the uninstaller is this version's, with only names it takes", () => {
    const script = serverDeleteScript(
      ["web-abc123", "Bad Name", "x;rm -rf /", "shop-q1w2e3"],
      ["docker-compose", "../../etc/passwd"],
    );
    expect(script.split("\n")[0]).toBe(
      "set -- --yes --server-delete --apps=web-abc123,shop-q1w2e3 --setup-plugins=docker-compose",
    );
    expect(script).toContain("\nNZU_SERVER_DELETE=0\n");
    expect(script).toEndWith('\nmain "$@"\n');
  });

  test("the uninstaller's lines are read; anything else it says is not", () => {
    expect(
      parseServerDeleteOutput(
        "noise\nnzu-delete=removed\nnzu-delete-removed=a\u001b[2J thing\nnzu-delete-kept=b\nnzu-delete=other\n",
      ),
    ).toEqual({ status: "removed", removed: ["a [2J thing"], kept: ["b"], refused: [] });
  });

  test("a runner that can't use sudo: its files stay, with the command", () => {
    const result = fromRunnerAnswer(
      {
        removed: {
          containers: 1,
          volumes: 0,
          networks: 0,
          images: 0,
          buildCache: 0,
          firewallRules: 0,
        },
        kept: [],
        files: "no_rights",
      },
      "edge-1",
      [],
    );
    expect(result.removed).toEqual(["1 container"]);
    expect(result.kept).toEqual([
      "the runner, its folders and files, and what server setup added, because the runner can't use sudo",
    ]);
    expect(result.commands).toEqual([
      { what: "Remove Nearzero from the server", command: UNINSTALL_COMMAND },
    ]);
  });

  test("a runner from before 32.28e removes setup's list after answering, and not the old plugins", () => {
    const result = fromRunnerAnswer(
      {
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
      },
      "edge-1",
      ["docker-compose"],
    );
    expect(result.removed).toEqual([
      "what server setup listed adding (firewall rules, Docker CLI plugins)",
      "the runner and its service, and Nearzero's folders and files",
    ]);
    expect(result.kept).toEqual([
      "the Docker CLI plugin docker-compose, which this runner's version can't remove",
    ]);
  });
});
