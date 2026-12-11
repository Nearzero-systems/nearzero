import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { HOST_HAS_NO_SSH } from "../../src/agent/catalog/server-commands.ts";
import { configureServerSetup } from "../../src/server-setup/settings.ts";
import type {
  CommandResult,
  ExecOptions,
  SshConnector,
  SshSession,
  SshTarget,
} from "../../src/server-setup/ssh.ts";
import { generateKeyPair } from "../../src/ssh-keys/format.ts";
import type { Browser } from "../support/harness.ts";
import { setUpNamedOwner } from "../support/harness.ts";
import { addMember, makeProject, makeService } from "../support/projects.ts";
import {
  type AgentHarness,
  call,
  createAgentHarness,
  follow,
  savedEvents,
  saveModelKey,
  say,
  send,
  waitClosed,
} from "./support.ts";

/**
 * run_server_command (spec 34.2): a read runs at once; a change waits for the person to run the
 * exact command shown in a card; a dangerous one carries a warning; a refused one never reaches
 * the server. Secrets in the output never reach the model, every command is audited, and the
 * policies, the production rule and the Nearzero host's lack of SSH hold.
 */

setDefaultTimeout(400_000);

let a: AgentHarness;
let keyPair: { publicKey: string; privateKey: string };

// biome-ignore lint/suspicious/noExplicitAny: tests read whatever was saved.
type Saved = { type: string; data: any };

/** The fake server: what ran, as the person's command (the wrapper taken off). */
// Key-shaped test values are put together here so no whole one sits in the source.
const STRIPE_LIKE = ["sk", "live", "51HxQkLmNoPqRsTuVwXyZ0123"].join("_");
const GOOGLE_LIKE = `AI${"za"}SyA1234567890abcdefghijklmnopqrstuv`;

const ssh = {
  ran: [] as string[],
  scripts: [] as string[],
  users: [] as string[],
  answer: (command: string): { output: string; code: number } => ({
    output: `ran: ${command}\n`,
    code: 0,
  }),
};

/** The person's command inside the wrapper remoteScript builds (its nz_cmd='…' line). */
function commandIn(script: string): string {
  const match = /^nz_cmd=('(?:[^']|'"'"')*')$/m.exec(script);
  if (!match) throw new Error(`no command in:\n${script}`);
  return (match[1] as string).slice(1, -1).replaceAll(`'"'"'`, "'");
}

function connector(): SshConnector {
  return {
    async connect(target: SshTarget): Promise<SshSession> {
      ssh.users.push(target.user);
      return {
        fingerprint: "SHA256:agent-commands-test",
        close() {},
        async shell() {
          throw new Error("no shell in this test");
        },
        async exec(script: string, options: ExecOptions = {}): Promise<CommandResult> {
          ssh.scripts.push(script);
          const command = commandIn(script);
          ssh.ran.push(command);
          const { output, code } = ssh.answer(command);
          options.onData?.(output, "out");
          return { code, signal: null, stdout: output, stderr: "" };
        },
      };
    },
  };
}

beforeAll(async () => {
  a = await createAgentHarness("nz_srvcmd_");
  keyPair = await generateKeyPair("ed25519", "agent");
});

afterAll(async () => {
  await a.drop();
});

beforeEach(async () => {
  await a.reset();
  configureServerSetup(a.h.services, { connector: connector(), strictHostKeyChecking: false });
  ssh.ran = [];
  ssh.scripts = [];
  ssh.users = [];
  ssh.answer = (command) => ({ output: `ran: ${command}\n`, code: 0 });
});

async function owner() {
  const browser = await setUpNamedOwner(a.h);
  await saveModelKey(browser);
  return browser;
}

async function addServer(browser: Browser, name = "prod-1", user = "ubuntu"): Promise<string> {
  const key = await browser.post("/ssh-keys", { name: `${name}-key`, ...keyPair });
  if (key.status !== 201) throw new Error(JSON.stringify(key.body));
  const created = await browser.post("/servers", {
    name,
    sshKeyId: key.body.key.id,
    address: "203.0.113.10",
    sshUser: user,
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  return created.body.server.id as string;
}

async function waitFor<T>(what: string, check: () => Promise<T | null | undefined>) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

async function nextForm(turnId: string) {
  return waitFor(`a form on ${turnId}`, async () => {
    const turn = await a.db
      .selectFrom("agent_turn")
      .select("state")
      .where("id", "=", turnId)
      .executeTakeFirst();
    const events = (await savedEvents(a.db, turnId)) as Saved[];
    if (turn && !["working", "waiting"].includes(turn.state)) {
      throw new Error(`the turn ended (${turn.state}) instead of asking`);
    }
    const form = events.filter((event) => event.type === "form.requested").at(-1);
    if (turn?.state !== "waiting" || !form) return null;
    // biome-ignore lint/suspicious/noExplicitAny: tests read whatever form was asked.
    return form.data as { formId: string; form: Record<string, any> };
  });
}

/** What the model was told by the last tool result it got. */
function lastToolResult(): string {
  const messages = (a.model.turns.at(-1)?.body.messages ?? []) as {
    role: string;
    content: string;
  }[];
  return messages.filter((message) => message.role === "tool").at(-1)?.content ?? "";
}

async function commandAudits() {
  return a.db
    .selectFrom("audit_event")
    .select(["action", "actor_kind", "target_kind", "details"])
    .where("action", "=", "agent.server-command")
    .orderBy("id")
    .execute();
}

describe("reading runs at once", () => {
  test("a read command runs over SSH as the server's user, and the model reads exit code and output as untrusted data", async () => {
    const browser = await owner();
    const serverId = await addServer(browser);
    ssh.answer = () => ({
      output: "Filesystem Size Used Avail Use% Mounted on\n/dev/vda1 40G 31G 9G 78% /\n",
      code: 0,
    });
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "df -h /",
        reason: "Check disk space",
      }),
      say("The disk is 78% full."),
    );
    const sent = await send(browser, "how full is the disk on prod-1?");
    const events = (await follow(a.h, browser, sent.turn.id)) as Saved[];
    expect(ssh.ran).toEqual(["df -h /"]);
    expect(ssh.users).toEqual(["ubuntu"]);
    // A non-interactive shell, standard input closed, a time limit on the server.
    const script = ssh.scripts[0] as string;
    expect(script).toContain("TERM=dumb");
    expect(script).toContain("PAGER=cat");
    expect(script).toContain("sleep 60; kill -TERM");
    expect(script).toContain('setsid "$nz_shell" -c "$nz_cmd" </dev/null 2>&1 &');
    expect(events.some((event) => event.type === "form.requested")).toBe(false);
    const result = lastToolResult();
    expect(result).toContain("Ran on prod-1 as ubuntu: df -h /");
    expect(result).toContain("Exit code 0.");
    expect(result).toContain('<untrusted_data source="output of the command on prod-1">');
    expect(result).toContain("/dev/vda1 40G 31G 9G 78% /");
    const row = events.find((event) => event.type === "step.finished");
    expect(row?.data).toMatchObject({
      state: "succeeded",
      label: "Ran a command",
      target: "prod-1",
    });
    const audits = await commandAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_kind: "agent", target_kind: "server" });
    expect(audits[0]?.details).toMatchObject({
      server: "prod-1",
      user: "ubuntu",
      command: "df -h /",
      kind: "read",
      exit: 0,
      ran: true,
      sessionId: sent.session.id,
    });
    // The host key the server showed is remembered, as for its Terminal.
    const server = await a.db
      .selectFrom("server")
      .select("host_key_fingerprint")
      .where("id", "=", serverId)
      .executeTakeFirstOrThrow();
    expect(server.host_key_fingerprint).toBe("SHA256:agent-commands-test");
  });

  test("secrets in the output never reach the model, the step row or the audit", async () => {
    const browser = await owner();
    await addServer(browser);
    ssh.answer = () => ({
      output: [
        "PATH=/usr/bin",
        "DATABASE_PASSWORD=hunter2-very-secret",
        `STRIPE_SECRET_KEY=${STRIPE_LIKE}`,
        '{"api_token": "tok-abcdefghijklmnop-0123"}',
        `GOOGLE=${GOOGLE_LIKE}`,
        "",
      ].join("\n"),
      code: 0,
    });
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "docker inspect web --format '{{json .Config.Env}}'",
        reason: "See the app's settings",
      }),
      say("Done."),
    );
    const sent = await send(browser, "what env does web run with on prod-1?");
    const events = (await follow(a.h, browser, sent.turn.id)) as Saved[];
    const everything = `${a.model.allText()}\n${JSON.stringify(events)}\n${JSON.stringify(await commandAudits())}`;
    for (const secret of [
      "hunter2-very-secret",
      STRIPE_LIKE,
      "tok-abcdefghijklmnop-0123",
      GOOGLE_LIKE,
    ]) {
      expect(everything).not.toContain(secret);
    }
    expect(lastToolResult()).toContain("DATABASE_PASSWORD=[hidden]");
    expect(lastToolResult()).toContain("PATH=/usr/bin");
  });

  test("long output reaches the model as its start and its end", async () => {
    const browser = await owner();
    await addServer(browser);
    const lines = Array.from({ length: 4_000 }, (_, index) => `line ${index + 1}`);
    ssh.answer = () => ({
      output: `${lines.join("\n")}\nERROR: the real problem is here\n`,
      code: 1,
    });
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "journalctl -u app --no-pager",
        reason: "Read the logs",
      }),
      say("Found it."),
    );
    const sent = await send(browser, "why does app crash on prod-1?");
    await waitClosed(a.db, sent.turn.id);
    const result = lastToolResult();
    expect(result).toContain("Exit code 1.");
    expect(result).toContain("line 1\n");
    expect(result).toContain("ERROR: the real problem is here");
    expect(result).toContain("characters cut");
    expect(result.length).toBeLessThan(12_000);
  });

  test("a command over its time limit says so, with the way to run long work", async () => {
    const browser = await owner();
    await addServer(browser);
    ssh.answer = () => ({ output: "Reading package lists...\n", code: 124 });
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "apt-cache policy",
        reason: "Check packages",
        timeoutSeconds: 30,
      }),
      say("It timed out."),
    );
    const sent = await send(browser, "check packages on prod-1");
    await waitClosed(a.db, sent.turn.id);
    expect(ssh.scripts[0]).toContain("sleep 30; kill -TERM");
    const result = lastToolResult();
    expect(result).toContain("Stopped after 30 s (its time limit).");
    expect(result).toContain("nohup");
  });
});

describe("changes wait for the person", () => {
  test("a change shows the exact command; nothing runs until Run command, then it runs once", async () => {
    const browser = await owner();
    await addServer(browser);
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "sudo systemctl restart nginx",
        reason: "Restart nginx so it picks up the new config",
      }),
    );
    const sent = await send(browser, "restart nginx on prod-1");
    const form = await nextForm(sent.turn.id);
    expect(form.form).toEqual({
      kind: "server_command",
      server: "prod-1",
      user: "ubuntu",
      command: "sudo systemctl restart nginx",
      reason: "Restart nginx so it picks up the new config",
      risk: "change",
      warning: null,
    });
    expect(ssh.ran).toEqual([]);

    a.model.queue.push(say("nginx restarted."));
    const answered = await browser.post(`/agent/turns/${sent.turn.id}/forms/${form.formId}`, {
      outcome: "run",
    });
    expect(answered.status).toBe(202);
    await waitClosed(a.db, sent.turn.id);
    expect(ssh.ran).toEqual(["sudo systemctl restart nginx"]);
    expect(lastToolResult()).toContain("Exit code 0.");
    const audits = await commandAudits();
    expect(audits.map((row) => row.details)).toMatchObject([
      { command: "sudo systemctl restart nginx", kind: "change", ran: true },
    ]);
    // The answer shows in the chat as the person's words, and the command gets its own row.
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(JSON.stringify(events)).toContain("Run it");
    const rows = events
      .filter((event) => event.type === "step.finished")
      .map((event) => event.data);
    expect(rows.at(-1)).toMatchObject({
      state: "succeeded",
      label: "Ran a command",
      target: "prod-1",
    });
    expect(rows.at(-1)?.result).toContain("$ sudo systemctl restart nginx");
    expect(rows.at(-1)?.result).toContain("[exit 0 · ");
  });

  test("Don't run: nothing reaches the server, and the model is told to ask instead", async () => {
    const browser = await owner();
    await addServer(browser);
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "apt-get install -y htop",
        reason: "Install htop",
      }),
    );
    const sent = await send(browser, "install htop on prod-1");
    const form = await nextForm(sent.turn.id);
    a.model.queue.push(say("OK, I won't."));
    await browser.post(`/agent/turns/${sent.turn.id}/forms/${form.formId}`, { outcome: "skip" });
    await waitClosed(a.db, sent.turn.id);
    expect(ssh.ran).toEqual([]);
    expect(lastToolResult()).toContain("chose not to run it");
    expect(await commandAudits()).toEqual([]);
    // Only the row that asked: nothing ran, so nothing says it did.
    const rows = ((await savedEvents(a.db, sent.turn.id)) as Saved[]).filter(
      (event) => event.type === "step.finished",
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("Ran a command");
  });

  test("a dangerous command carries its warning", async () => {
    const browser = await owner();
    await addServer(browser);
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "sudo rm -rf /var/www/old",
        reason: "Free space",
      }),
    );
    const sent = await send(browser, "delete the old site on prod-1");
    const form = await nextForm(sent.turn.id);
    expect(form.form).toMatchObject({ kind: "server_command", risk: "dangerous" });
    expect(form.form.warning).toContain("can't be undone");
    expect(ssh.ran).toEqual([]);
  });

  test("a refused command never reaches the server", async () => {
    const browser = await owner();
    await addServer(browser);
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "sudo systemctl stop nearzero-runner",
        reason: "Stop it",
      }),
      say("I can't do that."),
    );
    const sent = await send(browser, "stop the nearzero runner on prod-1");
    const events = (await follow(a.h, browser, sent.turn.id)) as Saved[];
    expect(ssh.ran).toEqual([]);
    expect(events.some((event) => event.type === "form.requested")).toBe(false);
    const row = events.find((event) => event.type === "step.finished");
    expect(row?.data.state).toBe("failed");
    expect(lastToolResult()).toContain("cut Nearzero off this server");
  });

  test("a command with a secret in it is refused before anything runs", async () => {
    const browser = await owner();
    await addServer(browser);
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command:
          "curl -H 'Authorization: Bearer sk-or-v1-0123456789abcdef0123456789abcdef' https://api.example.com",
        reason: "Call the API",
      }),
      say("Refused."),
    );
    const sent = await send(browser, "call the api from prod-1");
    await waitClosed(a.db, sent.turn.id);
    expect(ssh.ran).toEqual([]);
    expect(lastToolResult()).toContain("looks like it contains a password, token or key");
  });
});

describe("who and where", () => {
  test("the Nearzero host has no SSH from here", async () => {
    const browser = await owner();
    a.model.queue.push(
      call("run_server_command", {
        server: "Nearzero host",
        command: "uptime",
        reason: "Check load",
      }),
      say("Not possible."),
    );
    const sent = await send(browser, "uptime of the host?");
    await waitClosed(a.db, sent.turn.id);
    expect(ssh.ran).toEqual([]);
    expect(lastToolResult()).toContain(HOST_HAS_NO_SSH.slice(0, 60));
  });

  test("a member who can see the server but not manage it is refused, and nothing runs", async () => {
    const browser = await owner();
    const serverId = await addServer(browser);
    const member = await addMember(a.h, browser, "mia@example.com", {
      capabilities: ["services.create"],
      scope: { allProjects: true, serverIds: [serverId] },
    });
    a.model.queue.push(
      call("run_server_command", { server: "prod-1", command: "uptime", reason: "Check load" }),
      say("You can't run commands there."),
    );
    const sent = await send(member, "what's the load on prod-1?");
    const events = (await follow(a.h, member, sent.turn.id)) as Saved[];
    expect(ssh.ran).toEqual([]);
    expect(events.find((event) => event.type === "step.finished")?.data.state).toBe("failed");
    // The same words as the server's Terminal gives them.
    expect(lastToolResult()).toContain("open its terminal");
    expect(lastToolResult()).toContain("Add and remove servers");
    expect(await commandAudits()).toEqual([]);
  });

  test("with changing commands switched off, reads still run and a change asks for permission", async () => {
    const browser = await owner();
    await addServer(browser);
    await browser.put("/workspace/agent-policies", { switches: { "servers.commands": false } });
    a.model.queue.push(
      call("run_server_command", { server: "prod-1", command: "uptime", reason: "Check load" }),
      call("run_server_command", { server: "prod-1", command: "sudo reboot", reason: "Reboot" }),
      say("I need permission to change servers."),
    );
    const sent = await send(browser, "reboot prod-1 if the load is high");
    const events = (await follow(a.h, browser, sent.turn.id)) as Saved[];
    expect(ssh.ran).toEqual(["uptime"]);
    const card = events.find((event) => event.type === "permission.needed");
    expect(card?.data).toMatchObject({ policy: "servers.commands", production: false });
  });

  test("with read-only commands switched off, nothing runs", async () => {
    const browser = await owner();
    await addServer(browser);
    await browser.put("/workspace/agent-policies", {
      switches: { "servers.commands-read": false },
    });
    a.model.queue.push(
      call("run_server_command", { server: "prod-1", command: "uptime", reason: "Check load" }),
      say("I need permission."),
    );
    const sent = await send(browser, "load on prod-1?");
    const events = (await follow(a.h, browser, sent.turn.id)) as Saved[];
    expect(ssh.ran).toEqual([]);
    expect(events.find((event) => event.type === "permission.needed")?.data).toMatchObject({
      policy: "servers.commands-read",
    });
  });

  test("a change on a server running production services needs the production policy", async () => {
    const browser = await owner();
    const serverId = await addServer(browser);
    const { environments } = await makeProject(browser, "shop", ["production"]);
    const created = await makeService(browser, environments.production as string, {
      kind: "application",
      name: "web",
      settings: { image: "nginx:alpine", servicePort: 80 },
    });
    await a.db
      .updateTable("service")
      .set({ server_id: serverId })
      .where("id", "=", (created.service as { id: string }).id)
      .execute();
    a.model.queue.push(
      call("run_server_command", {
        server: "prod-1",
        command: "docker ps",
        reason: "List containers",
      }),
      call("run_server_command", {
        server: "prod-1",
        command: "sudo systemctl restart nginx",
        reason: "Restart",
      }),
      say("I need the production permission."),
    );
    const sent = await send(browser, "restart nginx on prod-1");
    const events = (await follow(a.h, browser, sent.turn.id)) as Saved[];
    // Reading a production server is fine; changing it isn't, by default.
    expect(ssh.ran).toEqual(["docker ps"]);
    expect(events.find((event) => event.type === "permission.needed")?.data).toMatchObject({
      policy: "production",
      production: true,
    });
  });
});
