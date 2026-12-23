import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  legacyFoundMessage,
  passwordlessSudoMessage,
  SETUP_MESSAGES,
  SETUP_STALLED_MS,
  SETUP_STEPS,
  SETUP_STOPPED_REPORTING_MS,
  VALIDATION_VERDICTS,
  wrongUserMessage,
} from "@nearzero/shared";
import { sql } from "kysely";
import { loadGrants, WorkspaceAccess } from "../src/access/grants.ts";
import { ObjectRegistry } from "../src/access/objects.ts";
import { serverSetupPort } from "../src/agent/adapters/server-setup.ts";
import { requireServerReady } from "../src/agent/catalog/common.ts";
import { readServerCapability } from "../src/agent/catalog/servers.ts";
import type { WorkspaceActor } from "../src/http/actor.ts";
import { controlSchedules, keepSchedules } from "../src/jobs/schedules.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { createLinkCertificate } from "../src/runners/link-certificate.ts";
import { serveRunnerLink } from "../src/runners/link-paths.ts";
import type { Socket, SocketHandler } from "../src/runners/sockets.ts";
import { carryOutSetup } from "../src/server-setup/job.ts";
import { setupBus } from "../src/server-setup/log.ts";
import { endStaleRuns } from "../src/server-setup/runs.ts";
import { configureServerSetup, setupSettings } from "../src/server-setup/settings.ts";
import {
  type CommandResult,
  type ExecOptions,
  type HostKeyPolicy,
  type ShellSize,
  SshFailure,
  type SshSession,
  type SshShell,
  type SshTarget,
} from "../src/server-setup/ssh.ts";
import {
  STALE_SWEEP_EVERY_MS,
  STALE_SWEEP_JOB,
  staleSweepJob,
} from "../src/server-setup/stale-sweep.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { generateKeyPair } from "../src/ssh-keys/format.ts";
import { isInstanceAdmin, resolveActiveWorkspace } from "../src/workspaces/workspaces.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember } from "./support/projects.ts";

/**
 * Setup runs over SSH against a scripted server (spec 09 9.2, 9.3, 9.6, 9.8): the failures a
 * person can act on, the wrong-user button, host keys, a failed step's sentence, the stalled
 * rule, the daily cleanup switch and deleting with services. The steps themselves run against
 * real servers in e2e/server-setup.
 */

const UBUNTU = `PRETTY_NAME="Ubuntu 24.04.3 LTS"\nID=ubuntu\nID_LIKE=debian\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n`;
const FINGERPRINT = "SHA256:Zk0rbqH3s1Q6s3o8V5mJmQm2d2S0QjG4mS4nE3bVb8A";

interface Script {
  /** What a sign-in as each user does. */
  users: Record<
    string,
    | {
        kind: "ok";
        sudo?: "works" | "password";
        release?: string;
        failStep?: { marker: string; code: number; stderr: string };
      }
    | { kind: "wrong_user"; asks: string }
    | { kind: "reject" }
    | { kind: "unreachable" }
  >;
  fingerprint: string;
  commands: string[];
  /** Interactive shells opened (the server Terminal): their sizes and what was typed. */
  shells: { user: string; sizes: ShellSize[]; typed: string; closed: boolean }[];
  /** Makes opening a shell fail after signing in. */
  shellRefused?: boolean;
  /** How many times each read-only probe ran: setup validation and the security audit. */
  probes: { validation: number; audit: number };
  /** What the audit probe answers. */
  audit?: string;
  /** Nearzero 0.1.x on the server (spec 32.10), and how often the uninstaller removed it. */
  legacy?: boolean;
  legacyRemovals?: number;
  /** What setup's check that the server reaches Nearzero answers, per address tried (32.14). */
  reach?: (host: string, port: number) => { rc: number; said?: string; ip?: string };
  /** The reach check's whole answer, when the check itself can't run there (32.23c). */
  reachRaw?: { stdout: string; code: number };
  /** Runs while the reach check is on its way, before it answers. */
  duringReach?: () => Promise<void>;
  /** Carries out step 6's join on this machine, as the server would (see joinOnThisMachine). */
  join?: (script: string) => Promise<CommandResult>;
  /** What host names point to, as the Nearzero host's resolver sees them. */
  names?: Record<string, string[]>;
  /** Every script setup sent, by its first meaningful line, in order. */
  scripts: string[];
}

const server: Script = {
  users: {},
  fingerprint: FINGERPRINT,
  commands: [],
  shells: [],
  probes: { validation: 0, audit: 0 },
  scripts: [],
};

/** A name for a script setup sent: what it is, as far as these tests care. */
function scriptName(command: string, input: string): string {
  if (command.includes("cat > /tmp/nearzero-runner.upload")) return "upload runner";
  if (input.includes("::os-release::begin")) return "facts";
  if (input.includes('echo "reach_tool=$nz_tool"')) return "reach";
  if (input.includes("command -v bash >/dev/null 2>&1; then exit 0; fi")) return "install bash";
  if (input.startsWith("set -- --list-0.1.x")) return "list 0.1.x";
  return input ? "step" : command;
}

/** A value in single quotes for sh, newlines and all. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Runs the reach check setup sent as the server would, under this machine's sh, so its answer is
 * the script's own: stand-ins for bash (with /dev/tcp), timeout and getent say what `server.reach`
 * gives for each address, as the real tools say it.
 */
async function reachAnswer(input: string): Promise<string> {
  const cases: string[] = [];
  const names: string[] = [];
  for (const [, , host = "", port] of input.matchAll(/^nz_try (\d+) '([^']*)' (\d+)/gm)) {
    const answer = server.reach?.(host, Number(port)) ?? { rc: 0 };
    cases.push(
      `${quoted(`${host}:${port}`)}) printf '%s' ${quoted(answer.said ?? "")} >&2; return ${answer.rc} ;;`,
    );
    if (answer.ip) names.push(`${quoted(host)}) echo ${quoted(`${answer.ip} ${host}`)} ;;`);
  }
  const standIns = [
    'timeout() { shift; "$@"; }',
    `bash() { case "$4:$5" in\n${cases.join("\n")}\nesac; return 0; }`,
    `getent() { case "$2" in\n${names.join("\n")}\n*) return 2 ;;\nesac; }`,
  ].join("\n");
  const dir = await mkdtemp(join(tmpdir(), "nz-setup-reach-"));
  try {
    await Bun.write(join(dir, "step"), input);
    const child = Bun.spawn(["sh", "-c", `${standIns}\n. "$NZ_DIR/step"`], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NZ_DIR: dir },
    });
    const out = await new Response(child.stdout).text();
    await child.exited;
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const RUNNER_MAIN = resolve(import.meta.dir, "..", "..", "..", "runner", "src", "main.ts");

/**
 * Step 6's join, carried out on this machine as the server carries it out: the runner settings the
 * script writes (its own printf line, into a file here), then, as the script does, those settings
 * and the one-time token in the environment and `nearzero-runner enroll`, which is the real runner
 * run from source. Its credential is saved in `stateDir`; Docker isn't asked.
 */
async function joinOnThisMachine(script: string, stateDir: string): Promise<CommandResult> {
  const settings = /^printf '%s\\n' .* > \/etc\/nearzero\/runner\.env\.new$/m.exec(script)?.[0];
  const token = /^export NEARZERO_RUNNER_JOIN_TOKEN=(.*)$/m.exec(script)?.[1];
  if (!settings || !token) throw new Error("step 6 didn't write the runner's settings and token");
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, "runner.env");
  const child = Bun.spawn(
    [
      "sh",
      "-c",
      [
        settings.replace(/> \/etc\/nearzero\/runner\.env\.new$/, `> ${quoted(file)}`),
        `export NEARZERO_RUNNER_JOIN_TOKEN=${token}`,
        "set -a",
        `. ${quoted(file)}`,
        "set +a",
        `export NEARZERO_RUNNER_STATE_DIR=${quoted(stateDir)}`,
        `export NEARZERO_DOCKER_SOCKET=${quoted(join(stateDir, "no-docker.sock"))}`,
        `exec ${quoted(process.execPath)} ${quoted(RUNNER_MAIN)} enroll`,
      ].join("\n"),
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: stateDir },
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return result(stdout, await child.exited, stderr);
}

/** A login shell that echoes each line as "$ <line>" and ends on "exit". */
function fakeShell(user: string, size: ShellSize): SshShell {
  const record = { user, sizes: [size], typed: "", closed: false };
  server.shells.push(record);
  const data: ((bytes: Uint8Array) => void)[] = [];
  const closers: ((code: number | null) => void)[] = [];
  const emit = (text: string) => {
    for (const listener of data) listener(new TextEncoder().encode(text));
  };
  const end = (code: number | null) => {
    if (record.closed) return;
    record.closed = true;
    for (const listener of closers) listener(code);
  };
  queueMicrotask(() => emit(`${user}@prod-1:~$ `));
  return {
    write(bytes) {
      record.typed += new TextDecoder().decode(bytes);
      const lines = record.typed.split("\r");
      const last = lines.at(-2);
      if (lines.length > 1 && last !== undefined) {
        if (last.trim() === "exit") end(0);
        else emit(`$ ${last}\r\n`);
      }
    },
    resize(next) {
      record.sizes.push(next);
    },
    onData(listener) {
      data.push(listener);
    },
    onClose(listener) {
      closers.push(listener);
    },
    close() {
      end(null);
    },
  };
}

const LEGACY_LIST = [
  "legacy=found",
  "legacy_name=nearzero-traefik",
  "legacy_name=nearzero-postgres",
  "legacy_name=nearzero-api",
  "legacy_name=blog-web-1",
  "legacy_name=its Swarm membership",
  "legacy_line=Containers: nearzero-api, nearzero-traefik, nearzero-postgres, blog-web-1",
  "legacy_line=Volumes: nearzero_postgres-data, blog_data",
  "legacy_line=Swarm: this server leaves the Swarm, which holds nothing else.",
  "",
].join("\n");

function result(stdout: string, code = 0, stderr = ""): CommandResult {
  return { code, signal: null, stdout, stderr };
}

function connector() {
  return {
    async connect(target: SshTarget, policy: HostKeyPolicy): Promise<SshSession> {
      const user = server.users[target.user] ?? { kind: "reject" };
      if (user.kind === "unreachable") throw new SshFailure("unreachable", "connection refused");
      if (policy.expected && policy.expected !== server.fingerprint) {
        throw new SshFailure("host_key_changed", "changed", server.fingerprint);
      }
      if (!policy.expected && policy.strict) {
        throw new SshFailure("host_key_unknown", "unknown", server.fingerprint);
      }
      if (user.kind === "reject") throw new SshFailure("key_rejected", "refused");
      return {
        fingerprint: server.fingerprint,
        close() {},
        async shell(size: ShellSize) {
          if (server.shellRefused) throw new SshFailure("closed", "no pty");
          return fakeShell(target.user, size);
        },
        async exec(command: string, options: ExecOptions = {}) {
          server.commands.push(command);
          const sent = typeof options.stdin === "string" ? options.stdin : "";
          if (command !== "sudo -n true" && !command.startsWith("echo ::nz-ok::"))
            server.scripts.push(scriptName(command, sent));
          if (user.kind === "wrong_user") {
            return result(
              `Please login as the user "${user.asks}" rather than the user "${target.user}".\n\n`,
              142,
            );
          }
          if (command.startsWith("echo ::nz-ok::")) return result("::nz-ok::\n");
          if (command === "sudo -n true") {
            return user.sudo === "password"
              ? result("", 1, "sudo: a password is required\n")
              : result("");
          }
          const input = typeof options.stdin === "string" ? options.stdin : "";
          if (input.includes("::ban::begin")) {
            server.probes.audit++;
            return result(server.audit ?? "");
          }
          if (input.includes("router_dir_owner")) server.probes.validation++;
          if (input.includes("::os-release::begin")) {
            return result(
              `uid=${target.user === "root" ? 0 : 1000}\nuser=${target.user}\narch=x86_64\nbash=/bin/bash\nsudo=/usr/bin/sudo\nsystemd=yes\nmem_kb=2000000\nswap_kb=0\ndisk_free_kb=40000000\n::os-release::begin\n${user.release ?? UBUNTU}::os-release::end\n`,
            );
          }
          if (input.includes('echo "reach_tool=$nz_tool"')) {
            await server.duringReach?.();
            if (server.reachRaw) return result(server.reachRaw.stdout, server.reachRaw.code);
            return result(await reachAnswer(input));
          }
          // The uninstaller, which setup runs to find and remove Nearzero 0.1.x (spec 32.10).
          if (input.startsWith("set -- --list-0.1.x\n")) {
            return result(server.legacy ? LEGACY_LIST : "legacy=none\n");
          }
          if (input.startsWith("set -- --remove-0.1.x --only-0.1.x\n")) {
            server.legacy = false;
            server.legacyRemovals = (server.legacyRemovals ?? 0) + 1;
            options.onData?.("✓ Removed Nearzero 0.1.x\n", "out");
            return result("✓ Removed Nearzero 0.1.x\n");
          }
          if (server.join && input.includes("Joining Nearzero with a one-time token")) {
            const joined = await server.join(input);
            if (joined.stdout) options.onData?.(joined.stdout, "out");
            if (joined.stderr) options.onData?.(joined.stderr, "err");
            return joined;
          }
          if (user.failStep && input.includes(user.failStep.marker)) {
            options.onData?.("::nz-doing::Installing basic tools: jq\n", "out");
            options.onData?.(`${user.failStep.stderr}\n`, "err");
            options.onData?.(`::nz-failed::${user.failStep.code}::apt-get install -y jq\n`, "err");
            return result("", user.failStep.code, user.failStep.stderr);
          }
          options.onData?.("::nz-note::Nothing was left over.\n", "out");
          return result("");
        },
      };
    },
  };
}

// Each test signs an owner up (password hashing) and carries a run out against the database.
setDefaultTimeout(60_000);

let harness: Harness;
let owner: Browser;
let keyPair: { publicKey: string; privateKey: string };

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  harness = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: { objects, runnerControlUrl: "https://nearzero.example.com" },
  });
  configureServerSetup(harness.services, { connector: connector(), strictHostKeyChecking: false });
  keyPair = await generateKeyPair("ed25519", "setup");
}, 60_000);

afterAll(async () => {
  harness?.services.runners.stop();
  await harness?.drop();
});

beforeEach(async () => {
  await harness.reset();
  await sql`truncate ssh_key, server, runner, runner_join_token, server_setup_run, docker_cleanup, server_removal, job cascade`.execute(
    harness.test.db,
  );
  configureServerSetup(harness.services, { strictHostKeyChecking: false });
  server.users = {};
  server.fingerprint = FINGERPRINT;
  server.commands = [];
  server.shells = [];
  server.shellRefused = false;
  server.probes = { validation: 0, audit: 0 };
  server.audit = undefined;
  server.legacy = false;
  server.legacyRemovals = 0;
  server.reach = undefined;
  server.reachRaw = undefined;
  server.duringReach = undefined;
  server.join = undefined;
  server.names = {};
  harness.services.resolveHost = async (host) => {
    const found = server.names?.[host];
    if (!found) throw Object.assign(new Error(`${host} not found`), { code: "ENOTFOUND" });
    return found;
  };
  server.scripts = [];
  harness.services.runnerLinkSettings.outright = {
    url: "https://nearzero.example.com",
    fingerprint: null,
  };
  harness.services.runnerLinkSettings.pinned = null;
  owner = await setUpNamedOwner(harness);
}, 30_000);

async function addServer(user = "root"): Promise<string> {
  const key = await owner.post("/ssh-keys", { name: "deploy", ...keyPair });
  const created = await owner.post("/servers", {
    name: "prod-1",
    sshKeyId: key.body.key.id,
    address: "203.0.113.10",
    sshUser: user,
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  return created.body.server.id;
}

/** Starts setup and carries the run out here (the job worker isn't running in these tests). */
async function runSetup(serverId: string, body: Record<string, unknown> = {}) {
  const started = await owner.post(`/servers/${serverId}/setup`, body);
  expect(started.status).toBe(202);
  const runId = started.body.setup.run.id as string;
  await carryOutSetup(harness.services, runId, {
    signal: new AbortController().signal,
    job: { id: 1, kind: "servers.setup", payload: {}, attempt: 1, maxAttempts: 2 },
  });
  return { started, setup: (await owner.get(`/servers/${serverId}/setup`)).body.setup };
}

/**
 * The run's job started this long ago, as a setup lane would have claimed it (the job worker
 * isn't running in these tests, so its job stays queued otherwise).
 */
async function jobStarted(runId: string, agoMs: number): Promise<void> {
  const run = await harness.test.db
    .selectFrom("server_setup_run")
    .select("job_id")
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  if (run.job_id === null) throw new Error("the run has no job");
  await harness.test.db
    .updateTable("job")
    .set({
      state: "running",
      attempts: 1,
      started_at: new Date(Date.now() - agoMs),
      locked_by: "test-worker",
      locked_until: new Date(Date.now() + 3_600_000),
    })
    .where("id", "=", run.job_id)
    .execute();
}

/** The audit records of runs that finished on a server, oldest first. */
async function setupFinishedAudits(serverId: string) {
  return harness.test.db
    .selectFrom("audit_event")
    .select(["actor_kind", "actor_label", "details"])
    .where("action", "=", "server.setup-finished")
    .where("target_id", "=", serverId)
    .orderBy("id")
    .execute();
}

describe("signing in (spec 9.3 Failure messages)", () => {
  test("a cloud image that refuses root: the hint, then the button switches user and runs again", async () => {
    server.users.root = { kind: "wrong_user", asks: "ubuntu" };
    server.users.ubuntu = {
      kind: "ok",
      failStep: {
        marker: "Installing basic tools",
        code: 100,
        stderr: "E: Unable to locate package jq",
      },
    };
    const id = await addServer("root");
    const first = await runSetup(id);
    expect(first.setup.run.state).toBe("failed");
    expect(first.setup.run.failure.kind).toBe("wrong_user");
    expect(first.setup.run.failure.message).toBe(wrongUserMessage("root", "ubuntu"));
    expect(first.setup.run.failure.suggestedUser).toBe("ubuntu");
    expect(first.setup.server.setupState).toBe("failed");
    // "Use ubuntu and run setup again"
    const second = await runSetup(id, { sshUser: "ubuntu" });
    expect(second.started.body.started).toBe(true);
    expect(second.setup.server.target).toBe("ubuntu@203.0.113.10:22");
    expect((await owner.get(`/servers/${id}`)).body.server.sshUser).toBe("ubuntu");
    // It got past signing in and stopped at step 2 with the spec's sentence.
    expect(second.setup.run.failure.message).toBe(
      "Setup stopped at step 2 (Install basic tools): Installing basic tools: jq. Cause: E: Unable to locate package jq (exit code 100)",
    );
    expect(second.setup.run.steps.slice(0, 3).map((step: { state: string }) => step.state)).toEqual(
      ["done", "failed", "waiting"],
    );
    // Every step ran as root through sudo -n, with input from /dev/null.
    const stepCommands = server.commands.filter((command) => command.includes("bash"));
    expect(stepCommands.length).toBeGreaterThan(0);
    for (const command of stepCommands)
      expect(command).toContain('sudo -n -- bash "$f" </dev/null');
    // The live log has numbered, titled steps.
    const log = (await owner.get(`/servers/${id}/setup/log`)).body.text as string;
    expect(log).toContain("Connecting to ubuntu@203.0.113.10:22");
    expect(log).toContain("[1/16] Clean up leftovers from an earlier run");
    expect(log).toContain("[2/16] Install basic tools");
  });

  test("no passwordless sudo gives the exact fix", async () => {
    server.users.deploy = { kind: "ok", sudo: "password" };
    const id = await addServer("deploy");
    const { setup } = await runSetup(id);
    expect(setup.run.failure.kind).toBe("sudo_missing");
    expect(setup.run.failure.message).toBe(passwordlessSudoMessage("deploy"));
    expect(setup.run.failure.fixCommand).toBe(
      "echo 'deploy ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/deploy",
    );
  });

  test("a rejected key and an unreachable server", async () => {
    server.users.root = { kind: "reject" };
    const id = await addServer("root");
    const rejected = await runSetup(id);
    expect(rejected.setup.run.failure.message).toBe(SETUP_MESSAGES.keyRejected);
    expect(rejected.setup.run.failure.hints.length).toBeGreaterThan(0);
    server.users.root = { kind: "unreachable" };
    const unreachable = await runSetup(id);
    expect(unreachable.setup.run.failure.kind).toBe("unreachable");
    expect(unreachable.setup.run.failure.message).toStartWith(
      "Couldn't connect to your server at 203.0.113.10:22 (connection refused).",
    );
    // The server is kept after a failure.
    expect((await owner.get(`/servers/${id}`)).status).toBe(200);
  });

  test("an unsupported system gets the spec's refusal", async () => {
    server.users.root = { kind: "ok", release: "ID=gentoo\nPRETTY_NAME=Gentoo\n" };
    const id = await addServer("root");
    const { setup } = await runSetup(id);
    expect(setup.run.failure.message).toBe(SETUP_MESSAGES.unsupportedSystem);
  });
});

describe("host keys (spec 9.2, 22.5)", () => {
  test("recorded on the first connection, then a changed key is refused", async () => {
    server.users.root = {
      kind: "ok",
      failStep: { marker: "Installing basic tools", code: 1, stderr: "stop here" },
    };
    const id = await addServer("root");
    await runSetup(id);
    expect((await owner.get(`/servers/${id}`)).body.server.hostKeyFingerprint).toBe(FINGERPRINT);
    const log = (await owner.get(`/servers/${id}/setup/log`)).body.text as string;
    expect(log).toContain(`Host key ${FINGERPRINT} (first connection: recorded`);
    server.fingerprint = "SHA256:Q2hhbmdlZEtleUNoYW5nZWRLZXlDaGFuZ2VkS2V5MTI";
    const changed = await runSetup(id);
    expect(changed.setup.run.failure.kind).toBe("host_key_changed");
    expect(changed.setup.run.failure.message).toContain(FINGERPRINT);
    // Forgetting the old key lets it sign in again.
    expect((await owner.request("DELETE", `/servers/${id}/host-key`)).status).toBe(200);
    const again = await runSetup(id);
    expect(again.setup.run.failure.kind).toBe("step_failed");
  });

  test("strict checking refuses an unknown key until it is trusted", async () => {
    configureServerSetup(harness.services, { strictHostKeyChecking: true });
    server.users.root = {
      kind: "ok",
      failStep: { marker: "Installing basic tools", code: 1, stderr: "stop here" },
    };
    const id = await addServer("root");
    const refused = await runSetup(id);
    expect(refused.setup.run.failure.kind).toBe("host_key_unknown");
    expect(refused.setup.run.failure.presentedFingerprint).toBe(FINGERPRINT);
    expect(server.commands).toEqual([]);
    const bad = await owner.post(`/servers/${id}/host-key/trust`, { fingerprint: "nope" });
    expect(bad.status).toBe(400);
    expect(
      (await owner.post(`/servers/${id}/host-key/trust`, { fingerprint: FINGERPRINT })).status,
    ).toBe(200);
    const trusted = await runSetup(id);
    expect(trusted.setup.run.failure.kind).toBe("step_failed");
  });
});

describe("runs (spec 9.3)", () => {
  test("a recent run is already running; a stalled one is retried", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const first = await owner.post(`/servers/${id}/setup`, {});
    expect(first.body.started).toBe(true);
    const again = await owner.post(`/servers/${id}/setup`, {});
    expect(again.body.started).toBe(false);
    expect(again.body.setup.notice).toBe(SETUP_MESSAGES.alreadyRunning);
    expect(again.body.setup.run.id).toBe(first.body.setup.run.id);
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ last_activity_at: new Date(Date.now() - SETUP_STALLED_MS - 1_000) })
      .execute();
    expect((await owner.get(`/servers/${id}/setup`)).body.setup.notice).toBe(
      SETUP_MESSAGES.stalledRetrying,
    );
    const retried = await owner.post(`/servers/${id}/setup`, {});
    expect(retried.body.started).toBe(true);
    expect(retried.body.setup.notice).toBe(SETUP_MESSAGES.stalledRetrying);
    expect(retried.body.setup.run.retriedStalled).toBe(true);
    expect(retried.body.setup.run.id).not.toBe(first.body.setup.run.id);
  });

  test("32.12: the notice speaks only of a run in progress; a run that stops, fails or finishes takes it along", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const first = await owner.post(`/servers/${id}/setup`, {});
    const runId = first.body.setup.run.id as string;
    // A run this request started needs no notice; a second look while it runs gets one.
    expect(first.body.setup.notice).toBeNull();
    expect((await owner.get(`/servers/${id}/setup`)).body.setup.notice).toBe(
      SETUP_MESSAGES.alreadyRunning,
    );
    for (const state of ["failed", "succeeded"] as const) {
      await harness.test.db
        .updateTable("server_setup_run")
        .set({ state, finished_at: new Date() })
        .where("id", "=", runId)
        .execute();
      const view = (await owner.get(`/servers/${id}/setup`)).body.setup;
      expect(view.run.state).toBe(state);
      expect(view.notice).toBeNull();
    }
    // A run that stops while being carried out (here: the server can't be reached) leaves no
    // notice behind.
    server.users.root = { kind: "unreachable" };
    const { setup } = await runSetup(id);
    expect(setup.run.state).toBe("failed");
    expect(setup.run.stateLine).toBe("Setup stopped.");
    expect(setup.notice).toBeNull();
  });

  test("a run can be on every one of the steps", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const row = await harness.test.db
      .selectFrom("server")
      .select("workspace_id")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const run = await harness.test.db
      .insertInto("server_setup_run")
      .values({
        server_id: id,
        workspace_id: row.workspace_id,
        steps: JSON.stringify([]),
        ssh_user: "root",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (let step = 1; step <= SETUP_STEPS.length; step++) {
      const saved = await harness.test.db
        .updateTable("server_setup_run")
        .set({ step })
        .where("id", "=", run.id)
        .returning("step")
        .executeTakeFirstOrThrow();
      expect(saved.step).toBe(step);
    }
  });

  test("C2-23: a setup the move runs itself isn't taken for stalled while it beats", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const row = await harness.test.db
      .selectFrom("server")
      .select("workspace_id")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    // As migration/move-job.ts makes it: a run with no job of its own, beating.
    const moving = await harness.test.db
      .insertInto("server_setup_run")
      .values({
        server_id: id,
        workspace_id: row.workspace_id,
        steps: JSON.stringify([]),
        ssh_user: "root",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const opened = await owner.post(`/servers/${id}/setup`, {});
    expect(opened.body.started).toBe(false);
    expect(opened.body.setup.notice).toBe(SETUP_MESSAGES.alreadyRunning);
    expect(opened.body.setup.run.id).toBe(moving.id);
    const kept = await harness.test.db
      .selectFrom("server_setup_run")
      .select("state")
      .where("id", "=", moving.id)
      .executeTakeFirstOrThrow();
    expect(kept.state).toBe("running");
    // Once it stops beating it is stalled, as any run is.
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ last_activity_at: new Date(Date.now() - SETUP_STALLED_MS - 1_000) })
      .where("id", "=", moving.id)
      .execute();
    expect((await owner.get(`/servers/${id}/setup`)).body.setup.notice).toBe(
      SETUP_MESSAGES.stalledRetrying,
    );
  });

  test("32.23c: a run that stops reporting for 10 minutes ends as failed; its banner goes and Run setup again comes back", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const first = await owner.post(`/servers/${id}/setup`, {});
    const runId = first.body.setup.run.id as string;
    const quiet = async (ms: number) => {
      await jobStarted(runId, ms);
      await harness.test.db
        .updateTable("server_setup_run")
        .set({ last_activity_at: new Date(Date.now() - ms) })
        .where("id", "=", runId)
        .execute();
    };
    // Nine quiet minutes: still running (stalled, so starting setup would retry it).
    await quiet(SETUP_STOPPED_REPORTING_MS - 60_000);
    const nine = (await owner.get(`/servers/${id}/setup`)).body.setup;
    expect(nine.run.state).toBe("running");
    expect(nine.notice).toBe(SETUP_MESSAGES.stalledRetrying);
    // Ten: reading the setup view ends it, and the dialog following it hears of it.
    const heard: string[] = [];
    const unsubscribe = setupBus.subscribe(id, (event) => {
      if (event.type === "run") heard.push(event.runId);
    });
    await quiet(SETUP_STOPPED_REPORTING_MS + 1_000);
    const view = (await owner.get(`/servers/${id}/setup`)).body.setup;
    unsubscribe();
    expect(view.run).toMatchObject({
      id: runId,
      state: "failed",
      stateLine: "Setup stopped.",
      failure: { kind: "stalled", message: "Setup stopped reporting." },
    });
    expect(view.run.failure.hints[0]).toContain("Run setup again");
    expect(view.notice).toBeNull();
    expect(view.server.setupState).toBe("failed");
    expect(heard).toEqual([runId]);
    // The server reads Failed with the reason, everywhere it shows.
    const shown = (await owner.get(`/servers/${id}`)).body.server;
    expect(shown.readiness).toBe("setup_failed");
    expect(shown.setup.error).toBe("Setup stopped reporting.");
    const log = (await owner.get(`/servers/${id}/setup/log`)).body.text as string;
    expect(log).toContain("Setup stopped reporting.");
    // Run setup again starts a new run, not a retry of a run that is still going.
    const again = await owner.post(`/servers/${id}/setup`, {});
    expect(again.body.started).toBe(true);
    expect(again.body.setup.notice).toBeNull();
    expect(again.body.setup.run.retriedStalled).toBe(false);
  });

  test("32.23c: a run ended as stopped reporting keeps its end when its setup fails later; the next run's server state stays", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const first = await owner.post(`/servers/${id}/setup`, {});
    const oldRun = first.body.setup.run.id as string;
    let newRun = "";
    // While the old run is still at work, it is ended as stopped reporting and setup is started
    // again; then the old run's own check fails.
    server.duringReach = async () => {
      server.duringReach = undefined;
      await jobStarted(oldRun, SETUP_STOPPED_REPORTING_MS + 1_000);
      await harness.test.db
        .updateTable("server_setup_run")
        .set({ last_activity_at: new Date(Date.now() - SETUP_STOPPED_REPORTING_MS - 1_000) })
        .where("id", "=", oldRun)
        .execute();
      expect(await endStaleRuns(harness.test.db, { serverId: id })).toBe(1);
      const again = await owner.post(`/servers/${id}/setup`, {});
      expect(again.body.started).toBe(true);
      newRun = again.body.setup.run.id;
    };
    server.reachRaw = { stdout: "", code: 97 };
    await carryOutSetup(harness.services, oldRun, {
      signal: new AbortController().signal,
      job: { id: 1, kind: "servers.setup", payload: {}, attempt: 1, maxAttempts: 2 },
    });
    expect(newRun).not.toBe("");
    const runs = await harness.test.db
      .selectFrom("server_setup_run")
      .select(["id", "state", "failure"])
      .execute();
    const byId = Object.fromEntries(runs.map((row) => [row.id, row]));
    expect(byId[oldRun]?.state).toBe("failed");
    const failure = byId[oldRun]?.failure;
    const ended = (typeof failure === "string" ? JSON.parse(failure) : failure) as {
      message?: string;
    } | null;
    expect(ended?.message).toBe("Setup stopped reporting.");
    expect(byId[newRun]?.state).toBe("running");
    const shown = (await owner.get(`/servers/${id}`)).body.server;
    // Without the check, the old run's failure would have marked the server Failed.
    expect(shown.readiness).toBe("setup_running");
    expect(shown.setup.error).toBeNull();
    // 32.28d: the old run's end is recorded once, by Nearzero; its job coming back late with
    // its own failure records nothing more.
    const audits = await setupFinishedAudits(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_kind: "system", actor_label: "Nearzero" });
    expect(audits[0]?.details).toMatchObject({ runId: oldRun, result: "failed" });
  });

  test("32.23c: ending runs that stopped reporting covers every server, and leaves working and finished runs alone", async () => {
    server.users.root = { kind: "ok" };
    const quietId = await addServer("root");
    const busyKey = await owner.post("/ssh-keys", { name: "other", ...keyPair });
    const busyId = (
      await owner.post("/servers", {
        name: "prod-2",
        sshKeyId: busyKey.body.key.id,
        address: "203.0.113.11",
        sshUser: "root",
      })
    ).body.server.id as string;
    const quietRun = (await owner.post(`/servers/${quietId}/setup`, {})).body.setup.run.id;
    const busyRun = (await owner.post(`/servers/${busyId}/setup`, {})).body.setup.run.id;
    const long = new Date(Date.now() - SETUP_STOPPED_REPORTING_MS - 60_000);
    await jobStarted(quietRun, SETUP_STOPPED_REPORTING_MS + 60_000);
    await jobStarted(busyRun, SETUP_STOPPED_REPORTING_MS + 60_000);
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ last_activity_at: long })
      .where("id", "=", quietRun)
      .execute();
    expect(await endStaleRuns(harness.test.db)).toBe(1);
    expect(await endStaleRuns(harness.test.db)).toBe(0);
    const states = await harness.test.db
      .selectFrom("server_setup_run")
      .select(["id", "state"])
      .execute();
    expect(Object.fromEntries(states.map((row) => [row.id, row.state]))).toEqual({
      [quietRun]: "failed",
      [busyRun]: "running",
    });
    expect((await owner.get(`/servers/${busyId}`)).body.server.readiness).toBe("setup_running");
    expect((await owner.get(`/servers/${quietId}`)).body.server.readiness).toBe("setup_failed");
    // A finished run that went quiet long ago stays as it finished.
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ state: "succeeded", finished_at: long, last_activity_at: long })
      .where("id", "=", busyRun)
      .execute();
    expect(await endStaleRuns(harness.test.db)).toBe(0);
  });

  test("32.23c: every read of a server's setup state ends a run that stopped reporting first", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const workspaceId = (
      await harness.test.db
        .selectFrom("server")
        .select("workspace_id")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).workspace_id;
    const ctx = {
      services: harness.services,
      actor: await actorOf("owner@example.com", workspaceId),
      signal: new AbortController().signal,
    } as never;
    /** Starts a run, then nothing is heard from it for over 10 minutes. */
    const quietRun = async (): Promise<string> => {
      const started = await owner.post(`/servers/${id}/setup`, {});
      expect(started.body.started).toBe(true);
      const runId = started.body.setup.run.id as string;
      await jobStarted(runId, SETUP_STOPPED_REPORTING_MS + 1_000);
      await harness.test.db
        .updateTable("server_setup_run")
        .set({ last_activity_at: new Date(Date.now() - SETUP_STOPPED_REPORTING_MS - 1_000) })
        .where("id", "=", runId)
        .execute();
      return runId;
    };
    /** The run ended as stopped reporting, and the server reads Failed with that reason. */
    const endedAsStopped = async (runId: string) => {
      const run = await harness.test.db
        .selectFrom("server_setup_run")
        .select(["state", "failure"])
        .where("id", "=", runId)
        .executeTakeFirstOrThrow();
      const failure = (typeof run.failure === "string" ? JSON.parse(run.failure) : run.failure) as {
        message?: string;
      } | null;
      expect({ state: run.state, message: failure?.message }).toEqual({
        state: "failed",
        message: SETUP_MESSAGES.stoppedReporting,
      });
      const row = await harness.test.db
        .selectFrom("server")
        .select(["setup_state", "setup_error"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ setup_state: "failed", setup_error: SETUP_MESSAGES.stoppedReporting });
    };
    // The server list.
    let runId = await quietRun();
    const listed = (await owner.get("/servers")).body.servers.find(
      (item: { id: string }) => item.id === id,
    );
    expect(listed.readiness).toBe("setup_failed");
    expect(listed.setup.error).toBe(SETUP_MESSAGES.stoppedReporting);
    await endedAsStopped(runId);
    // The server's details.
    runId = await quietRun();
    const detail = (await owner.get(`/servers/${id}`)).body.server;
    expect(detail.readiness).toBe("setup_failed");
    await endedAsStopped(runId);
    // The Agent reading the server.
    runId = await quietRun();
    const read = (await readServerCapability.run(ctx, { server: "prod-1" } as never)) as {
      result: { setup: { state: string; error: string | null } };
    };
    expect(read.result.setup).toMatchObject({
      state: "failed",
      error: SETUP_MESSAGES.stoppedReporting,
    });
    await endedAsStopped(runId);
    // The Agent's gate before creating or deploying: never "its setup is still running".
    runId = await quietRun();
    const refused = await requireServerReady(ctx, { id, name: "prod-1" }, "created").then(
      () => null,
      (error: Error) => error.message,
    );
    expect(refused).toContain("its setup failed");
    expect(refused).not.toContain("still running");
    await endedAsStopped(runId);
    // Starting setup again: the quiet run ends as stopped reporting, and the new run is no retry.
    runId = await quietRun();
    const again = await owner.post(`/servers/${id}/setup`, {});
    expect(again.body.started).toBe(true);
    expect(again.body.setup.notice).toBeNull();
    expect(again.body.setup.run.retriedStalled).toBe(false);
    const ended = await harness.test.db
      .selectFrom("server_setup_run")
      .select(["failure"])
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    const failure = (
      typeof ended.failure === "string" ? JSON.parse(ended.failure) : ended.failure
    ) as { message?: string } | null;
    expect(failure?.message).toBe(SETUP_MESSAGES.stoppedReporting);
  });

  test("32.28d: a run whose job waits for its turn isn't stalled; its 10 minutes start when its job starts", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const runId = (await owner.post(`/servers/${id}/setup`, {})).body.setup.run.id as string;
    const quiet = (ms: number) =>
      harness.test.db
        .updateTable("server_setup_run")
        .set({ last_activity_at: new Date(Date.now() - ms) })
        .where("id", "=", runId)
        .execute();
    const state = async () =>
      (
        await harness.test.db
          .selectFrom("server_setup_run")
          .select("state")
          .where("id", "=", runId)
          .executeTakeFirstOrThrow()
      ).state;
    // Queued behind another setup for half an hour: not stalled, whoever reads it.
    await quiet(3 * SETUP_STOPPED_REPORTING_MS);
    expect(await endStaleRuns(harness.test.db)).toBe(0);
    expect((await owner.get(`/servers/${id}/setup`)).body.setup.run.state).toBe("running");
    expect((await owner.get(`/servers/${id}`)).body.server.readiness).toBe("setup_running");
    // Its job started 9 minutes ago and nothing was heard since: still within its 10 minutes.
    await jobStarted(runId, SETUP_STOPPED_REPORTING_MS - 60_000);
    expect(await endStaleRuns(harness.test.db, { serverId: id })).toBe(0);
    expect(await state()).toBe("running");
    // Put back in the queue (Nearzero restarted mid-run): waiting again, so not stalled either.
    const { job_id: jobId } = await harness.test.db
      .selectFrom("server_setup_run")
      .select("job_id")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    await harness.test.db
      .updateTable("job")
      .set({
        state: "queued",
        started_at: new Date(Date.now() - 2 * SETUP_STOPPED_REPORTING_MS),
        locked_by: null,
        locked_until: null,
      })
      .where("id", "=", jobId as number)
      .execute();
    expect(await endStaleRuns(harness.test.db)).toBe(0);
    // Its job started 11 minutes ago with nothing heard: it stopped reporting.
    await jobStarted(runId, SETUP_STOPPED_REPORTING_MS + 60_000);
    expect(await endStaleRuns(harness.test.db)).toBe(1);
    expect(await state()).toBe("failed");
  });

  test("32.28d: a run Nearzero ends is recorded as server.setup-finished, failed, by Nearzero, once", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const runId = (await owner.post(`/servers/${id}/setup`, {})).body.setup.run.id as string;
    await jobStarted(runId, SETUP_STOPPED_REPORTING_MS + 1_000);
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ last_activity_at: new Date(Date.now() - SETUP_STOPPED_REPORTING_MS - 1_000) })
      .where("id", "=", runId)
      .execute();
    expect(await setupFinishedAudits(id)).toEqual([]);
    expect(await endStaleRuns(harness.test.db)).toBe(1);
    // Read again and again: it ended once, and is recorded once.
    expect(await endStaleRuns(harness.test.db)).toBe(0);
    await owner.get(`/servers/${id}/setup`);
    await owner.get("/servers");
    const audits = await setupFinishedAudits(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_kind: "system", actor_label: "Nearzero" });
    expect(audits[0]?.details).toEqual({
      runId,
      result: "failed",
      kind: "stalled",
      message: SETUP_MESSAGES.stoppedReporting,
    });
  });

  test("32.28d: a check every minute ends a run that stopped reporting with nobody reading, and books the next", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const runId = (await owner.post(`/servers/${id}/setup`, {})).body.setup.run.id as string;
    await jobStarted(runId, SETUP_STOPPED_REPORTING_MS + 60_000);
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ last_activity_at: new Date(Date.now() - SETUP_STOPPED_REPORTING_MS - 60_000) })
      .where("id", "=", runId)
      .execute();
    // The schedule keeper books the chain, once however often it asks.
    await keepSchedules(harness.test.db, silentLogger, controlSchedules());
    await keepSchedules(harness.test.db, silentLogger, controlSchedules());
    const sweeps = () =>
      harness.test.db
        .selectFrom("job")
        .select(["id", "run_at"])
        .where("kind", "=", STALE_SWEEP_JOB)
        .where("state", "=", "queued")
        .execute();
    expect(await sweeps()).toHaveLength(1);
    expect(staleSweepJob.lane).toBe("schedule");
    await harness.test.db.deleteFrom("job").where("kind", "=", STALE_SWEEP_JOB).execute();
    const check = () =>
      staleSweepJob.run({}, {
        db: harness.test.db,
        log: silentLogger,
        job: { id: 1, kind: STALE_SWEEP_JOB, payload: {}, attempt: 1, maxAttempts: 2 },
        signal: new AbortController().signal,
      } as never);
    // Nothing reads the server: the check alone ends the run, and the server reads Failed.
    await check();
    const run = await harness.test.db
      .selectFrom("server_setup_run")
      .select(["state", "failure"])
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    expect(run.state).toBe("failed");
    expect(run.failure).toMatchObject({
      kind: "stalled",
      message: SETUP_MESSAGES.stoppedReporting,
    });
    const shown = await harness.test.db
      .selectFrom("server")
      .select(["setup_state", "setup_error"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(shown).toEqual({ setup_state: "failed", setup_error: SETUP_MESSAGES.stoppedReporting });
    // The next check is booked about a minute later; checking again ends nothing more.
    const next = await sweeps();
    expect(next).toHaveLength(1);
    expect(next[0]?.run_at.getTime() ?? 0).toBeGreaterThan(
      Date.now() + STALE_SWEEP_EVERY_MS - 15_000,
    );
    await check();
    expect(await setupFinishedAudits(id)).toHaveLength(1);
  });

  test("32.28d: the check leaves a run whose job is still waiting for its turn", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const runId = (await owner.post(`/servers/${id}/setup`, {})).body.setup.run.id as string;
    // Queued for longer than 10 minutes behind other setups, never started.
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ last_activity_at: new Date(Date.now() - SETUP_STOPPED_REPORTING_MS - 60_000) })
      .where("id", "=", runId)
      .execute();
    await staleSweepJob.run({}, {
      db: harness.test.db,
      log: silentLogger,
      job: { id: 1, kind: STALE_SWEEP_JOB, payload: {}, attempt: 1, maxAttempts: 2 },
      signal: new AbortController().signal,
    } as never);
    const run = await harness.test.db
      .selectFrom("server_setup_run")
      .select("state")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    expect(run.state).toBe("running");
    expect(await setupFinishedAudits(id)).toEqual([]);
  });

  test("the host isn't set up over SSH, and members need the right", async () => {
    expect((await owner.post("/servers/host/setup", {})).status).toBe(400);
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const member = await addMemberThroughInvitation(harness, owner, "mia@example.com");
    expect((await member.post(`/servers/${id}/setup`, {})).status).toBe(404);
    expect((await member.get(`/servers/${id}/validation`)).status).toBe(404);
  });

  test("a bad user for the button is refused", async () => {
    const id = await addServer("root");
    const reply = await owner.post(`/servers/${id}/setup`, { sshUser: "1bad user" });
    expect(reply.status).toBe(400);
    expect(reply.body.error.fields.sshUser).toContain("32 characters");
  });
});

describe("the server must reach Nearzero, checked first (spec 32.14)", () => {
  const PIN = "c".repeat(64);
  // Runs that pass the check end at step 2 here (the steps run against real servers in e2e).
  const STOP_AT_STEP_2 = {
    kind: "ok" as const,
    failStep: { marker: "Installing basic tools", code: 1, stderr: "stop here" },
  };

  function linkAt(url: string, fingerprint: string | null = PIN): void {
    harness.services.runnerLinkSettings.outright = { url, fingerprint };
  }

  async function logOf(id: string): Promise<string> {
    return (await owner.get(`/servers/${id}/setup/log`)).body.text as string;
  }

  test("the check runs before anything is installed or uploaded, bash included", async () => {
    server.users.root = {
      ...STOP_AT_STEP_2,
      // Alpine without bash: setup would install bash first, after the check.
      release: 'PRETTY_NAME="Alpine Linux v3.22"\nID=alpine\n',
    };
    linkAt("https://203.0.113.7:3443");
    const id = await addServer("root");
    const passed = await runSetup(id);
    expect(passed.setup.run.step).toBe(2);
    expect(server.scripts.slice(0, 2)).toEqual(["facts", "reach"]);
    // Nothing that installs or uploads came before it.
    const reachAt = server.scripts.indexOf("reach");
    expect(server.scripts.indexOf("step")).toBeGreaterThan(reachAt);
    expect(await logOf(id)).toContain(
      "Checking that this server reaches Nearzero at https://203.0.113.7:3443\nThis server reaches Nearzero at 203.0.113.7:3443.",
    );

    // When it fails, setup stops at once: nothing after the check.
    server.scripts = [];
    server.reach = () => ({ rc: 124 });
    const stopped = await runSetup(id);
    expect(stopped.setup.run.state).toBe("failed");
    expect(stopped.setup.run.failure.kind).toBe("nearzero_unreachable");
    expect(stopped.setup.run.step).toBeNull();
    expect(
      stopped.setup.run.steps.every((step: { state: string }) => step.state === "waiting"),
    ).toBe(true);
    expect(server.scripts).toEqual(["facts", "reach"]);
    expect(server.scripts).not.toContain("install bash");
    expect(server.scripts).not.toContain("upload runner");
    expect(stopped.setup.run.failure.message).toBe(
      "Setup stopped before installing anything: this server couldn't reach Nearzero at https://203.0.113.7:3443 (TCP 3443: no answer within 5 seconds). A firewall or security group is blocking TCP 3443, or nothing answers there. Allow 3443/tcp from this server in the Nearzero host's firewall and in its cloud provider's security group, then run setup again.",
    );
    expect(await logOf(id)).toContain(stopped.setup.run.failure.message);
  });

  test("each kind of address gets its own reason, ending with what to do", async () => {
    server.users.root = STOP_AT_STEP_2;
    server.reach = () => ({ rc: 1, said: "bash: connect: Connection refused" });
    const id = await addServer("root");
    const cases: [string, string][] = [
      ["https://127.0.0.1:3443", "127.0.0.1 is this server itself, not the Nearzero host"],
      ["https://[::1]:3443", "::1 is this server itself"],
      ["https://10.20.30.40:3443", "10.20.30.40 is a private address, so this server must be on"],
      ["https://[fd00::7]:3443", "fd00::7 is a private address"],
      ["https://100.64.3.4:3443", "100.64.3.4 is a shared address (carrier-grade NAT)"],
      ["https://169.254.9.9:3443", "169.254.9.9 is a link-local address"],
      ["https://[fe80::9]:3443", "fe80::9 is a link-local address"],
      ["https://198.51.100.20:3443", "A firewall or security group is blocking TCP 3443"],
    ];
    for (const [url, reason] of cases) {
      linkAt(url);
      const { setup } = await runSetup(id);
      const message = setup.run.failure.message as string;
      expect(setup.run.failure.kind, url).toBe("nearzero_unreachable");
      expect(message, url).toStartWith(
        `Setup stopped before installing anything: this server couldn't reach Nearzero at ${url} (TCP 3443: the connection was refused).`,
      );
      expect(message, url).toContain(reason);
      expect(message.toLowerCase(), url).toEndWith("run setup again.");
    }
  });

  test("a name goes by what the server resolved it to, or says the server couldn't look it up", async () => {
    server.users.root = STOP_AT_STEP_2;
    const id = await addServer("root");
    linkAt("https://nearzero.example.com", null);
    // What bash on Ubuntu 24.04 says, word for word (server-reach.test.ts has every tool's).
    server.reach = () => ({
      rc: 1,
      said: "nz-reach: connect: Connection refused\nnz-reach: line 1: /dev/tcp/nearzero.example.com/443: Connection refused\n",
      ip: "192.168.5.5",
    });
    const privateName = await runSetup(id);
    expect(privateName.setup.run.failure.message).toContain(
      "nearzero.example.com is a private address",
    );
    // A name this server can't look up: bash says so, then that the redirection failed.
    server.reach = () => ({
      rc: 1,
      said: "nz-reach: line 1: nearzero.example.com: Name or service not known\nnz-reach: line 1: /dev/tcp/nearzero.example.com/443: Invalid argument\n",
    });
    const unknown = await runSetup(id);
    expect(unknown.setup.run.failure.message).toContain(
      "(TCP 443: its name couldn't be looked up). This server couldn't look up nearzero.example.com.",
    );
    expect(unknown.setup.run.failure.message).not.toContain("firewall");
  });

  test("32.23c: when the check itself can't run there, setup stops and says why; it never goes on", async () => {
    server.users.root = STOP_AT_STEP_2;
    linkAt("https://203.0.113.7:3443");
    const id = await addServer("root");
    const cases: [{ stdout: string; code: number }, string][] = [
      [
        { stdout: "", code: 97 },
        "because setup couldn't save the check in the server's temporary folder (is /tmp full or read-only?). Free some space in /tmp or make it writable, then run setup again.",
      ],
      [
        { stdout: "reach_tool=none\nreach_why=no_tool\n", code: 0 },
        "because the server has neither bash nor nc to open a connection with. Install bash or netcat (nc) on the server, then run setup again.",
      ],
      [
        { stdout: "reach_tool=none\nreach_why=no_dev_tcp\n", code: 0 },
        "because the server's bash was built without /dev/tcp, and the server has no nc. Install netcat (nc) on the server, then run setup again.",
      ],
      [
        { stdout: "", code: 2 },
        "because the check gave no answer (exit code 2). Run setup again; if it stops here again, check that the SSH user can run sh.",
      ],
    ];
    for (const [answer, why] of cases) {
      server.scripts = [];
      server.reachRaw = answer;
      const { setup } = await runSetup(id);
      expect(setup.run.state, why).toBe("failed");
      expect(setup.run.failure.kind, why).toBe("reach_unchecked");
      expect(setup.run.failure.message, why).toBe(
        `Setup stopped before installing anything: it couldn't check that this server reaches Nearzero at https://203.0.113.7:3443, ${why}`,
      );
      // Nothing after the check: nothing installed or uploaded.
      expect(server.scripts, why).toEqual(["facts", "reach"]);
      expect(await logOf(id)).toContain(setup.run.failure.message);
    }
  });

  test("a loopback address that answers is allowed (a tunnel), and so is the link port the runner falls back to", async () => {
    server.users.root = STOP_AT_STEP_2;
    const id = await addServer("root");
    linkAt("https://127.0.0.1:3443");
    const tunnel = await runSetup(id);
    expect(tunnel.setup.run.failure.kind).toBe("step_failed");
    expect(tunnel.setup.run.step).toBe(2);
    expect(await logOf(id)).toContain(
      "This server reaches Nearzero at 127.0.0.1:3443, its own loopback address (through a tunnel, for example).",
    );

    // The console's domain doesn't answer from here, but Nearzero's own link port does.
    linkAt("https://nearzero.example.com", null);
    harness.services.runnerLinkSettings.pinned = { port: 3443, fingerprint: PIN };
    harness.services.runnerLinkSettings.publicIp = "203.0.113.7";
    server.reach = (host) => (host === "nearzero.example.com" ? { rc: 124 } : { rc: 0 });
    const fallback = await runSetup(id);
    expect(fallback.setup.run.step).toBe(2);
    expect(await logOf(id)).toContain(
      "This server doesn't reach nearzero.example.com:443 (no answer within 5 seconds); it reaches Nearzero's own link port at https://203.0.113.7:3443, which the runner uses instead.",
    );
    // Neither answers: the message names the address, and that the link port didn't answer either.
    server.reach = () => ({ rc: 124 });
    const neither = await runSetup(id);
    expect(neither.setup.run.failure.message).toContain(
      "Its own link port at https://203.0.113.7:3443 didn't answer either.",
    );

    // On to the join: the console's domain is a name this server can't look up, the link port
    // answers, and the runner joins through it, pinned to its certificate, as its connection does
    // (what the check passed on is what the runner uses). Setup goes past step 6; this test stops
    // it at step 8.
    const certificate = createLinkCertificate(["127.0.0.1"]);
    const linkPort = serveRunnerLink(harness.app, {
      hostname: "127.0.0.1",
      port: 0,
      certificate: certificate.certificate,
      key: certificate.key,
      idleTimeoutSeconds: 30,
    });
    const work = await mkdtemp(join(tmpdir(), "nz-setup-join-"));
    const binaries = join(work, "runners");
    const state = join(work, "state");
    const binariesBefore = setupSettings(harness.services).runnerBinariesDirectory;
    try {
      // Setup only sends the runner here; the join below runs the real one from source.
      const sent = new TextEncoder().encode("a runner for this test to send\n");
      await mkdir(binaries);
      await Bun.write(join(binaries, "nearzero-runner-linux-x64"), sent);
      await Bun.write(
        join(binaries, "SHA256SUMS"),
        `${new Bun.CryptoHasher("sha256").update(sent).digest("hex")}  nearzero-runner-linux-x64\n`,
      );
      configureServerSetup(harness.services, { runnerBinariesDirectory: binaries });
      linkAt("https://nearzero.invalid", null);
      const port = linkPort.port ?? 0;
      harness.services.runnerLinkSettings.pinned = { port, fingerprint: certificate.fingerprint };
      harness.services.runnerLinkSettings.publicIp = "127.0.0.1";
      const linkUrl = `https://127.0.0.1:${port}`;
      server.users.root = {
        kind: "ok",
        failStep: { marker: "Creating Nearzero's folders", code: 1, stderr: "stop here" },
      };
      server.reach = (host) =>
        host === "nearzero.invalid"
          ? {
              rc: 1,
              said: "nz-reach: line 1: nearzero.invalid: Name or service not known\nnz-reach: line 1: /dev/tcp/nearzero.invalid/443: Invalid argument\n",
            }
          : { rc: 0 };
      server.join = (script) => joinOnThisMachine(script, state);
      const joined = await runSetup(id);
      const log = await logOf(id);
      expect(log).toContain(
        `This server doesn't reach nearzero.invalid:443 (its name couldn't be looked up); it reaches Nearzero's own link port at ${linkUrl}, which the runner uses instead.`,
      );
      expect(server.scripts).toContain("upload runner");
      expect({ step: joined.setup.run.step, failure: joined.setup.run.failure.message }).toEqual({
        step: 8,
        failure: expect.stringContaining("stop here"),
      });
      expect(log).toContain(
        `Joined Nearzero as "prod-1" through its link port at ${linkUrl}, as https://nearzero.invalid didn't answer.`,
      );
      // The credential it saved is the one Nearzero issued for this server.
      const credential = (await readFile(join(state, "credential"), "utf8")).trim();
      const check = await harness.app.request("/api/v1/runner/check", {
        headers: { authorization: `Bearer ${credential}` },
      });
      expect(check.status).toBe(200);
      expect(((await check.json()) as { serverId: string }).serverId).toBe(id);
    } finally {
      linkPort.stop(true);
      configureServerSetup(harness.services, { runnerBinariesDirectory: binariesBefore });
      await rm(work, { recursive: true, force: true });
      harness.services.runnerLinkSettings.publicIp = null;
      harness.services.runnerLinkSettings.pinned = null;
    }
  });

  test("the setup view and Add server say where servers reach Nearzero, with a warning when they may not", async () => {
    server.users.root = STOP_AT_STEP_2;
    const id = await addServer("root");
    linkAt("https://10.20.30.40:3443");
    const view = (await owner.get(`/servers/${id}/setup`)).body.setup.controlAddress;
    expect(view).toMatchObject({
      url: "https://10.20.30.40:3443",
      kind: "private",
      line: "Servers reach Nearzero at https://10.20.30.40:3443",
    });
    expect(view.warning).toStartWith("10.20.30.40 is a private address");
    const added = await owner.get("/servers/control-address");
    expect(added.status).toBe(200);
    expect(added.body.controlAddress).toEqual(view);
    linkAt("https://nearzero.example.com", null);
    server.names = { "nearzero.example.com": ["203.0.113.7"] };
    expect((await owner.get("/servers/control-address")).body.controlAddress).toMatchObject({
      url: "https://nearzero.example.com",
      warning: null,
    });
    // 32.23c: a name that points to a private address gets the private-address warning.
    linkAt("https://nz.internal", null);
    server.names = { "nz.internal": ["10.20.30.41"] };
    const named = (await owner.get(`/servers/${id}/setup`)).body.setup.controlAddress;
    expect(named).toMatchObject({ url: "https://nz.internal", kind: "private" });
    expect(named.warning).toStartWith(
      "nz.internal points to 10.20.30.41, a private address: only servers on the same network",
    );
    expect((await owner.get("/servers/control-address")).body.controlAddress).toEqual(named);
  });

  test("GET /servers/control-address: who may add servers; refused without the right, and the right is the active workspace's", async () => {
    linkAt("https://203.0.113.7:3443");
    expect((await owner.get("/servers/control-address")).status).toBe(200);
    const member = await addMemberThroughInvitation(harness, owner, "mia@example.com");
    const refused = await member.get("/servers/control-address");
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).not.toContain("203.0.113.7");
    // Given servers.manage (which adds servers), she may ask.
    const personId = await personIdOf(harness, "mia@example.com");
    const scope = {
      allProjects: false,
      projectIds: [],
      environmentIds: [],
      serviceIds: [],
      allServers: false,
      serverIds: [],
      allGitAccounts: false,
      gitAccountIds: [],
    };
    const given = await owner.put(`/workspace/members/${personId}/access`, {
      policyIds: [],
      capabilities: ["servers.manage"],
      scope,
    });
    expect(given.status).toBe(200);
    const allowed = await member.get("/servers/control-address");
    expect(allowed.status).toBe(200);
    expect(allowed.body.controlAddress.url).toBe("https://203.0.113.7:3443");
    // Another workspace: a member there without the right is refused, whatever Acme gives.
    const team = await owner.post("/workspaces", { name: "Team Two" });
    expect(team.status).toBe(201);
    await owner.post(`/workspaces/${team.body.workspace.id}/switch`);
    const other = await addMemberThroughInvitation(harness, owner, "sam@example.com");
    expect((await other.get("/servers/control-address")).status).toBe(403);
  });
});

describe("Nearzero 0.1.x on the server (spec 32.10)", () => {
  // The runs end at step 4 here (the steps after it run against real servers in e2e).
  const STOP_AT_STEP_4 = {
    kind: "ok" as const,
    failStep: { marker: "Downloading rclone", code: 1, stderr: "stop here" },
  };

  async function carryOut(runId: string) {
    await carryOutSetup(harness.services, runId, {
      signal: new AbortController().signal,
      job: { id: 1, kind: "servers.setup", payload: {}, attempt: 1, maxAttempts: 2 },
    });
  }

  test("setup stops at step 3 and names it; Remove 0.1.x removes it and setup goes on", async () => {
    server.users.root = STOP_AT_STEP_4;
    server.legacy = true;
    const id = await addServer("root");
    const { setup } = await runSetup(id);
    expect(setup.run.state).toBe("failed");
    expect(setup.run.step).toBe(3);
    expect(setup.run.failure.kind).toBe("legacy_found");
    expect(setup.run.failure.message).toBe(
      `Setup stopped at step 3 (Check ports 80 and 443): ${legacyFoundMessage([
        "nearzero-traefik",
        "nearzero-postgres",
        "nearzero-api",
        "blog-web-1",
        "its Swarm membership",
      ])}`,
    );
    expect(setup.run.failure.message).toStartWith(
      "Setup stopped at step 3 (Check ports 80 and 443): This server still has Nearzero 0.1.x (nearzero-traefik, nearzero-postgres, nearzero-api, …).",
    );
    expect(setup.run.failure.legacy.lines).toEqual([
      "Containers: nearzero-api, nearzero-traefik, nearzero-postgres, blog-web-1",
      "Volumes: nearzero_postgres-data, blog_data",
      "Swarm: this server leaves the Swarm, which holds nothing else.",
    ]);
    // Nothing was removed before the person said so.
    expect(server.legacyRemovals).toBe(0);
    // Running setup again plainly stops at the same place.
    const again = await runSetup(id);
    expect(again.setup.run.failure.kind).toBe("legacy_found");
    expect(server.legacyRemovals).toBe(0);

    const removal = await owner.post(`/servers/${id}/setup/remove-legacy`, {});
    expect(removal.status).toBe(202);
    expect(removal.body.started).toBe(true);
    await carryOut(removal.body.setup.run.id);
    expect(server.legacyRemovals).toBe(1);
    const after = (await owner.get(`/servers/${id}/setup`)).body.setup;
    expect(after.run.failure?.kind).not.toBe("legacy_found");
    expect(after.run.steps[2].state).toBe("done");
    expect(after.run.step).toBe(4);
    const log = (await owner.get(`/servers/${id}/setup/log?run=${removal.body.setup.run.id}`)).body;
    expect(JSON.stringify(log)).toContain("Removed Nearzero 0.1.x from this server.");
    const audit = await harness.test.db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "server.setup-started")
      .orderBy("occurred_at", "desc")
      .executeTakeFirstOrThrow();
    expect(audit.details).toMatchObject({ removeLegacy: true });
  });

  test("Remove 0.1.x needs setup to have found it, the right, and the workspace's server", async () => {
    server.users.root = STOP_AT_STEP_4;
    const id = await addServer("root");
    // Never found: nothing to remove.
    expect((await owner.post(`/servers/${id}/setup/remove-legacy`, {})).status).toBe(409);
    await runSetup(id);
    expect((await owner.post(`/servers/${id}/setup/remove-legacy`, {})).status).toBe(409);
    server.legacy = true;
    await runSetup(id);
    // A member who may only see the server is refused; one without it learns nothing.
    const viewer = await addMember(harness, owner, "vera@example.com", {
      scope: { serverIds: [id] },
    });
    expect((await viewer.get(`/servers/${id}/setup`)).status).toBe(200);
    expect((await viewer.post(`/servers/${id}/setup/remove-legacy`, {})).status).toBe(403);
    const member = await addMemberThroughInvitation(harness, owner, "mia@example.com");
    expect((await member.post(`/servers/${id}/setup/remove-legacy`, {})).status).toBe(404);
    // Another workspace's server, stopped the same way, is not found even for an owner.
    const other = await harness.test.db
      .insertInto("workspace")
      .values({ name: "Elsewhere", slug: "elsewhere" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const copied = await sql<{ id: string }>`
      with key as (
        insert into ssh_key
        select (jsonb_populate_record(null::ssh_key, to_jsonb(k) || jsonb_build_object(
          'id', gen_random_uuid(), 'workspace_id', ${other.id}::uuid))).*
        from ssh_key k limit 1
        returning id
      )
      insert into server
      select (jsonb_populate_record(null::server, to_jsonb(s) || jsonb_build_object(
        'id', gen_random_uuid(), 'workspace_id', ${other.id}::uuid,
        'ssh_key_id', (select id from key), 'label', 'elsewhere-1'))).*
      from server s where s.id = ${id}::uuid
      returning id`.execute(harness.test.db);
    const theirs = copied.rows[0]?.id as string;
    await sql`
      insert into server_setup_run (server_id, workspace_id, steps, ssh_user, state, step, failure)
      select ${theirs}::uuid, ${other.id}::uuid, steps, ssh_user, state, step, failure
      from server_setup_run where server_id = ${id}::uuid
      order by started_at desc limit 1`.execute(harness.test.db);
    expect((await owner.post(`/servers/${theirs}/setup/remove-legacy`, {})).status).toBe(404);
    // Nothing was removed by any of these.
    expect(server.legacyRemovals).toBe(0);
    expect((await owner.post(`/servers/${id}/setup/remove-legacy`, {})).status).toBe(202);
  });
});

describe("looking at a server (spec 9.4, R3-06)", () => {
  async function markReady(id: string) {
    await harness.test.db
      .updateTable("server")
      .set({ setup_state: "ready" })
      .where("id", "=", id)
      .execute();
  }

  test("opening a set-up server's details checks it again unless the stored check is under a minute old", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    // Not set up yet: the details show what is stored, and nothing signs in.
    const before = await owner.get(`/servers/${id}/validation?fresh=1`);
    expect(before.status).toBe(200);
    expect(before.body.validation).toBeNull();
    expect(server.probes.validation).toBe(0);

    await markReady(id);
    // Set up but never checked over SSH (it joined with the join command): not signed in to.
    expect((await owner.get(`/servers/${id}/validation?fresh=1`)).body.validation).toBeNull();
    expect(server.probes.validation).toBe(0);
    // Checked a while ago, as setup does when it finishes.
    expect((await owner.post(`/servers/${id}/validation`, {})).status).toBe(200);
    expect(server.probes.validation).toBe(1);
    await harness.test.db
      .updateTable("server_inspection")
      .set({ validation_at: new Date(Date.now() - 5 * 60_000) })
      .where("server_id", "=", id)
      .execute();
    const opened = await owner.get(`/servers/${id}/validation?fresh=1`);
    expect(opened.status).toBe(200);
    expect(server.probes.validation).toBe(2);
    expect(Date.now() - Date.parse(opened.body.validation.checkedAt)).toBeLessThan(10_000);
    // Under a minute old: shown as it is.
    const again = await owner.get(`/servers/${id}/validation?fresh=1`);
    expect(again.body.validation.checkedAt).toBe(opened.body.validation.checkedAt);
    expect(server.probes.validation).toBe(2);
    // The plain read never checks.
    await harness.test.db
      .updateTable("server_inspection")
      .set({ validation_at: new Date(Date.now() - 61_000) })
      .where("server_id", "=", id)
      .execute();
    expect((await owner.get(`/servers/${id}/validation`)).body.validation.checkedAt).toBe(
      opened.body.validation.checkedAt,
    );
    expect(server.probes.validation).toBe(2);
    // A minute old: checked again when the details open.
    const later = await owner.get(`/servers/${id}/validation?fresh=1`);
    expect(server.probes.validation).toBe(3);
    expect(later.body.validation.checkedAt).not.toBe(opened.body.validation.checkedAt);
    // A server that can't be signed in to says so, instead of showing the old result as current.
    server.users.root = { kind: "unreachable" };
    await harness.test.db
      .updateTable("server_inspection")
      .set({ validation_at: new Date(Date.now() - 61_000) })
      .where("server_id", "=", id)
      .execute();
    const unreachable = await owner.get(`/servers/${id}/validation?fresh=1`);
    expect(unreachable.status).toBe(200);
    expect(unreachable.body.validation.ok).toBe(false);
    expect(unreachable.body.validation.verdict).toStartWith(
      "Nearzero could not confirm every mandatory server check. Couldn't connect to your server",
    );
  });

  test("anyone who can see a server may check it again and run the audit; changing it needs manage rights", async () => {
    server.users.root = { kind: "ok" };
    server.audit =
      "::ufw::begin\nStatus: active\nDefault: deny (incoming), allow (outgoing), disabled (routed)\n::ufw::end\n::ban::begin\nfail2ban=active\nfail2ban_boot=yes\nfail2ban_jails=recidive\n::ban::end\n";
    const id = await addServer("root");
    await markReady(id);
    const viewer = await addMember(harness, owner, "vera@example.com", {
      scope: { serverIds: [id] },
    });
    expect((await viewer.get(`/servers/${id}`)).status).toBe(200);

    const checked = await viewer.post(`/servers/${id}/validation`, {});
    expect(checked.status).toBe(200);
    expect(checked.body.validation.verdict).toBeString();
    expect(server.probes.validation).toBe(1);
    const opened = await viewer.get(`/servers/${id}/validation?fresh=1`);
    expect(opened.status).toBe(200);
    // The check a moment ago is fresh enough.
    expect(server.probes.validation).toBe(1);

    const audit = await viewer.post(`/servers/${id}/security-audit`, {});
    expect(audit.status).toBe(200);
    expect(server.probes.audit).toBe(1);
    const ban = audit.body.audit.items.find((item: { id: string }) => item.id === "intrusion_ban");
    expect(ban).toMatchObject({
      state: "attention",
      value: "fail2ban running, but its SSH jail is off",
    });
    expect((await viewer.get(`/servers/${id}/security-audit`)).body.audit.checkedAt).toBe(
      audit.body.audit.checkedAt,
    );

    // Changing anything still needs the server's manage rights.
    expect((await viewer.patch(`/servers/${id}`, { name: "renamed" })).status).toBe(403);
    expect((await viewer.post(`/servers/${id}/setup`, {})).status).toBe(403);
    expect((await viewer.put(`/servers/${id}/docker-cleanup`, { enabled: true })).status).toBe(403);
    // Someone who can't see it learns nothing.
    const stranger = await addMemberThroughInvitation(harness, owner, "sam@example.com");
    expect((await stranger.post(`/servers/${id}/validation`, {})).status).toBe(404);
    expect((await stranger.get(`/servers/${id}/validation?fresh=1`)).status).toBe(404);
    expect((await stranger.post(`/servers/${id}/security-audit`, {})).status).toBe(404);
    expect(server.probes).toEqual({ validation: 1, audit: 1 });

    // The Agent's validate_server and security_audit follow the same rule.
    const serverRow = await harness.test.db
      .selectFrom("server")
      .select("workspace_id")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const asViewer = await actorOf("vera@example.com", serverRow.workspace_id);
    const validated = (await serverSetupPort.validate(harness.services, asViewer, id)) as {
      verdict: string;
    };
    expect(validated.verdict).toBeString();
    const audited = (await serverSetupPort.audit(harness.services, asViewer, id)) as {
      items: { id: string }[];
    };
    expect(audited.items.map((item) => item.id)).toContain("intrusion_ban");
    expect(server.probes).toEqual({ validation: 2, audit: 2 });
  });

  test("32.23c: the stored verdict names the badge's state: after Run setup again fails before validation, during a run and with the runner away", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    // An earlier setup finished and checked everything: setup stores its verdict before the
    // server is marked Ready, so it says "ready for deployments".
    const checks = [
      { id: "docker", label: "Docker", mandatory: true, state: "version", value: "29.1.2" },
      { id: "network", label: "Private network", mandatory: true, state: "ready", value: "ok" },
      { id: "swap", label: "Swap", mandatory: false, state: "not_ready", value: "None" },
    ];
    const stored = {
      checkedAt: new Date().toISOString(),
      checks,
      ok: true,
      verdict: VALIDATION_VERDICTS.ready,
    };
    await harness.test.db
      .insertInto("server_inspection")
      .values({ server_id: id, validation: JSON.stringify(stored), validation_at: new Date() })
      .execute();
    const shown = async () => {
      const opened = (await owner.get(`/servers/${id}/validation?fresh=1`)).body.validation;
      const plain = (await owner.get(`/servers/${id}/validation`)).body.validation;
      expect(plain).toEqual(opened);
      expect(opened.checks).toEqual(checks);
      expect(opened.checkedAt).toBe(stored.checkedAt);
      return opened.verdict as string;
    };
    // Run setup again, and SSH refuses the key: it stops before validation.
    server.users.root = { kind: "reject" };
    await runSetup(id);
    const failed = (await owner.get(`/servers/${id}`)).body.server;
    expect(failed.readiness).toBe("setup_failed");
    const reason = (failed.setup.error as string).replace(/\.$/, "");
    expect(await shown()).toBe(
      `Nearzero reports this server as Failed (${reason}). Finish setup before deploying.`,
    );
    // A run going: Setting up, never "ready for deployments".
    server.users.root = { kind: "ok" };
    await owner.post(`/servers/${id}/setup`, {});
    expect((await owner.get(`/servers/${id}`)).body.server.readiness).toBe("setup_running");
    expect(await shown()).toBe(
      "Nearzero reports this server as Setting up (setup is still running). Finish setup before deploying.",
    );
    // Set up, but its runner isn't connected: Not reporting, with nothing to finish.
    await harness.test.db
      .updateTable("server_setup_run")
      .set({ state: "succeeded", finished_at: new Date() })
      .where("server_id", "=", id)
      .where("state", "=", "running")
      .execute();
    await markReady(id);
    expect((await owner.get(`/servers/${id}`)).body.server.readiness).toBe("inactive");
    expect(await shown()).toBe(
      "Nearzero reports this server as Not reporting (its runner isn't connected).",
    );
    // Nothing was signed in to for any of it: the stored checks were shown, re-worded.
    expect(server.probes.validation).toBe(0);
  });
});

/** The person as the Agent acts for them, in the given workspace. */
async function actorOf(email: string, workspaceId: string): Promise<WorkspaceActor> {
  const person = await harness.test.db
    .selectFrom("person")
    .select("id")
    .where("email", "=", email)
    .executeTakeFirstOrThrow();
  const workspace = await resolveActiveWorkspace(harness.test.db, {
    id: crypto.randomUUID(),
    personId: person.id,
    activeWorkspaceId: workspaceId,
  });
  if (!workspace) throw new Error("no workspace");
  const admin = await isInstanceAdmin(harness.test.db, person.id);
  const grants = await loadGrants(harness.test.db, {
    personId: person.id,
    workspaceId: workspace.id,
    role: workspace.role,
    isInstanceAdmin: admin,
  });
  return {
    personId: person.id,
    email,
    sessionId: "agent",
    clientAddress: "127.0.0.1",
    secure: false,
    userAgent: null,
    workspace,
    role: workspace.role,
    isInstanceAdmin: admin,
    access: new WorkspaceAccess(harness.test.db, harness.services.objects, grants),
  };
}

describe("daily Docker cleanup switch (spec 9.4)", () => {
  test("off by default for servers, on for the host; switches and is audited", async () => {
    const id = await addServer("root");
    const view = (await owner.get(`/servers/${id}/docker-cleanup`)).body.cleanup;
    expect(view.enabled).toBe(false);
    expect(view.defaultEnabled).toBe(false);
    expect(view.description).toBe(
      "Removes unused images and build cache every day at 23:50 server time. Versions kept for rollback stay.",
    );
    const on = await owner.put(`/servers/${id}/docker-cleanup`, { enabled: true });
    expect(on.body.cleanup.enabled).toBe(true);
    expect(on.body.cleanup.nextRunAt).toMatch(/T23:50:00/);
    const host = (await owner.get("/servers/host/docker-cleanup")).body.cleanup;
    expect(host.enabled).toBe(true);
    expect(host.defaultEnabled).toBe(true);
  });
});

describe("deleting a server with services (spec 9.6)", () => {
  test("refused without the choice; with it, the services go first", async () => {
    const id = await addServer("root");
    const project = await owner.post("/projects", { name: "shop" });
    const environmentId = project.body.environmentId;
    const service = await owner.post(`/environments/${environmentId}/services`, {
      kind: "application",
      name: "web",
      serverId: id,
      settings: { image: "nginx:alpine", servicePort: 80 },
    });
    expect(service.status).toBe(201);
    const refused = await owner.request("DELETE", `/servers/${id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("Server has active services, please delete them first");
    const started = await owner.request("DELETE", `/servers/${id}?deleteServices=true`);
    expect(started.status).toBe(202);
    expect(started.body.removal.items.map((item: { name: string }) => item.name)).toEqual(["web"]);
    const followed = await owner.get(`/servers/${id}/removal`);
    expect(followed.body.removal.state).toBe("running");
    // B1-48: a member without access to the server learns nothing of it, or of its services.
    const member = await addMemberThroughInvitation(harness, owner, "nosy@example.com");
    const nosy = await member.get(`/servers/${id}/removal`);
    expect(nosy.status).toBe(404);
    expect(JSON.stringify(nosy.body)).not.toContain("web");
  });
});

describe("the server Terminal: an SSH shell (spec 9.1, 22.3)", () => {
  interface FakeSocket {
    frames: (string | Uint8Array)[];
    closed: { code: number; reason: string } | null;
    send(frame: string | Uint8Array): void;
    close(code: number, reason: string): void;
  }

  /** Opens /servers/:id/terminal as `who`, catching the WebSocket handler the route gives. */
  async function openTerminal(who: Browser, serverId: string, query = "cols=100&rows=30") {
    let handler: SocketHandler | null = null;
    const cookie = [...who.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await harness.app.request(
      `/api/v1/servers/${serverId}/terminal?${query}`,
      { headers: { cookie, upgrade: "websocket" } },
      {
        peerAddress: "127.0.0.1",
        upgrade: (_request: Request, given: SocketHandler) => {
          handler = given;
          return true;
        },
      },
    );
    const socket: FakeSocket = {
      frames: [],
      closed: null,
      send(frame) {
        this.frames.push(frame);
      },
      close(code, reason) {
        this.closed = { code, reason };
      },
    };
    return { response, handler: handler as SocketHandler | null, socket };
  }

  const text = (socket: FakeSocket) =>
    socket.frames
      .map((frame) => (typeof frame === "string" ? frame : new TextDecoder().decode(frame)))
      .join("");

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  }

  test("signs in with the server's key and bridges a login shell to the socket", async () => {
    server.users.ubuntu = { kind: "ok" };
    const id = await addServer("ubuntu");
    const { response, handler, socket } = await openTerminal(owner, id);
    expect(response.status).toBe(200);
    if (!handler) throw new Error("no WebSocket handler");
    const live = socket as unknown as Socket;
    handler.open?.(live);
    await until(() => text(socket).includes("ubuntu@prod-1:~$"));
    expect(socket.frames).toContain(JSON.stringify({ type: "status", connected: true }));
    expect(server.shells[0]?.sizes[0]).toEqual({ cols: 100, rows: 30 });
    // The host key is recorded on the first sign-in, as setup does.
    expect((await owner.get(`/servers/${id}`)).body.server.hostKeyFingerprint).toBe(FINGERPRINT);

    handler.message?.(live, new TextEncoder().encode("uptime\r"));
    handler.message?.(live, JSON.stringify({ type: "resize", cols: 5000, rows: 0 }));
    await until(() => text(socket).includes("$ uptime"));
    expect(server.shells[0]?.sizes[1]).toEqual({ cols: 1000, rows: 1 });

    handler.message?.(live, JSON.stringify({ type: "input", data: "exit\r" }));
    await until(() => socket.closed !== null);
    expect(socket.frames.at(-1)).toBe(JSON.stringify({ type: "exit", exitCode: 0, error: null }));
    expect(socket.closed).toEqual({ code: 1000, reason: "exited" });

    const audit = await harness.test.db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", "terminal.opened")
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({ ssh: true, user: "ubuntu" });
  });

  test("a sign-in or shell problem ends the session with the reason people can act on", async () => {
    server.users.root = { kind: "reject" };
    const id = await addServer("root");
    const rejected = await openTerminal(owner, id);
    rejected.handler?.open?.(rejected.socket as unknown as Socket);
    await until(() => rejected.socket.closed !== null);
    const exit = JSON.parse(rejected.socket.frames.at(-1) as string);
    expect(exit).toEqual({ type: "exit", exitCode: null, error: SETUP_MESSAGES.keyRejected });

    server.users.root = { kind: "ok" };
    server.shellRefused = true;
    const refused = await openTerminal(owner, id);
    refused.handler?.open?.(refused.socket as unknown as Socket);
    await until(() => refused.socket.closed !== null);
    expect(JSON.parse(refused.socket.frames.at(-1) as string).error).toContain(
      "Signed in to prod-1, but it didn't open a shell (no pty)",
    );
  });

  test("closing the socket ends the shell", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const { handler, socket } = await openTerminal(owner, id);
    handler?.open?.(socket as unknown as Socket);
    await until(() => server.shells.length === 1);
    handler?.close?.(socket as unknown as Socket, 1000, "");
    expect(server.shells[0]?.closed).toBe(true);
  });

  test("needs the server's manage rights, a WebSocket, and isn't offered for the host", async () => {
    server.users.root = { kind: "ok" };
    const id = await addServer("root");
    const member = await addMemberThroughInvitation(harness, owner, "member@example.com");
    const refused = await openTerminal(member, id);
    expect(refused.handler).toBeNull();
    expect([403, 404]).toContain(refused.response.status);
    const plain = await owner.get(`/servers/${id}/terminal`);
    expect(plain.status).toBe(400);
    expect(plain.body.error.message).toBe("Open the terminal with a WebSocket.");
    const host = await openTerminal(owner, "host");
    expect(host.response.status).toBe(400);
    expect(host.handler).toBeNull();
  });
});
