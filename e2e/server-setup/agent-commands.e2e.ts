import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { $ } from "bun";
import { ObjectRegistry } from "../../apps/control/src/access/objects.ts";
import { classifyCommand } from "../../apps/control/src/agent/servers/classify.ts";
import { runOnServer } from "../../apps/control/src/agent/servers/run-command.ts";
import { registerProjectObjects } from "../../apps/control/src/projects/objects.ts";
import { loadServerAccess } from "../../apps/control/src/server-setup/connection.ts";
import { configureServerSetup } from "../../apps/control/src/server-setup/settings.ts";
import { registerServerObjects } from "../../apps/control/src/servers/servers.ts";
import { generateKeyPair } from "../../apps/control/src/ssh-keys/format.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  setUpOwner,
} from "../../apps/control/test/support/harness.ts";
import { e2eName, eventually } from "../runner/dind.ts";

/**
 * The Agent's commands on real servers (spec 34.2), over real SSH: one server with only BusyBox
 * (sh, BusyBox timeout), one with bash and GNU coreutils and a sudo user. Each command gets a
 * fresh connection, closed input, output and errors in one stream, its own exit code, and a time
 * limit on the server that stops it together with what it started.
 *
 *   NEARZERO_TEST_DATABASE_URL=… bun test ./server-setup/agent-commands.e2e.ts
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const WORK = join(ROOT, "e2e", ".work", `agent-commands-${Date.now().toString(36)}`);
const IMAGES = join(import.meta.dir, "images");

const GNU_DOCKERFILE = `FROM alpine:3.22
RUN apk add --no-cache openssh-server bash coreutils procps sudo \\
 && ssh-keygen -A \\
 && adduser -D -s /bin/bash deploy \\
 && sed -i 's/^deploy:!/deploy:*/' /etc/shadow \\
 && install -d -m 0700 -o deploy -g deploy /home/deploy/.ssh \\
 && echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/deploy \\
 && echo 'deploy ALL=(nobody) PASSWD: ALL' >> /etc/sudoers.d/deploy
CMD ["/usr/sbin/sshd", "-D", "-e"]
`;

class SshContainer {
  port = 0;
  constructor(
    readonly name: string,
    readonly image: string,
    readonly user: string,
  ) {}

  async start(publicKey: string): Promise<void> {
    await this.remove();
    await $`docker run -d --name ${this.name} --label nz1-e2e=true -p 127.0.0.1::22 ${this.image}`.quiet();
    this.port = Number(
      (await $`docker port ${this.name} 22/tcp`.text()).trim().split("\n")[0]?.split(":").at(-1),
    );
    const home = this.user === "root" ? "/root" : `/home/${this.user}`;
    await this.must(
      `mkdir -p ${home}/.ssh && printf '%s\\n' '${publicKey}' > ${home}/.ssh/authorized_keys && chown -R ${this.user} ${home}/.ssh && chmod 600 ${home}/.ssh/authorized_keys`,
    );
    await eventually(`${this.name} to accept SSH`, () => sshGreets(this.port), 60_000);
  }

  async remove(): Promise<void> {
    await $`docker rm --force --volumes ${this.name}`.quiet().nothrow();
  }

  async must(command: string): Promise<string> {
    const result = await $`docker exec ${this.name} sh -c ${command}`.quiet().nothrow();
    if (result.exitCode !== 0)
      throw new Error(`"${command}" failed on ${this.name}: ${result.stderr}`);
    return result.stdout.toString();
  }
}

/** True once something on the port greets like an SSH server (Docker's proxy accepts sooner). */
function sshGreets(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    setTimeout(() => finish(false), 3_000);
    Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        data(socket, data) {
          finish(new TextDecoder().decode(data).startsWith("SSH-"));
          socket.end();
        },
        error: () => finish(false),
        close: () => finish(false),
      },
    }).catch(() => finish(false));
  });
}

const BUSYBOX = new SshContainer(
  e2eName("nz1-agentcmd-busybox"),
  e2eName("nz1-agentcmd-busybox"),
  "root",
);
const GNU = new SshContainer(e2eName("nz1-agentcmd-gnu"), e2eName("nz1-agentcmd-gnu"), "deploy");

let harness: Harness;
let owner: Browser;
const serverIds: Record<string, string> = {};

beforeAll(async () => {
  await mkdir(join(WORK, "gnu"), { recursive: true });
  await writeFile(join(WORK, "gnu", "Dockerfile"), GNU_DOCKERFILE);
  await $`docker build -q -t ${BUSYBOX.image} ${join(IMAGES, "alpine")}`.quiet();
  await $`docker build -q -t ${GNU.image} ${join(WORK, "gnu")}`.quiet();
  const keys = await generateKeyPair("ed25519", "agent-commands");
  await Promise.all([BUSYBOX.start(keys.publicKey), GNU.start(keys.publicKey)]);

  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  harness = await createHarness({ extra: { objects } });
  configureServerSetup(harness.services, { strictHostKeyChecking: false });
  owner = await setUpOwner(harness);
  const key = await owner.post("/ssh-keys", { name: "agent", ...keys });
  for (const box of [BUSYBOX, GNU]) {
    const reply = await owner.post("/servers", {
      name: box.name,
      sshKeyId: key.body.key.id,
      address: "127.0.0.1",
      port: box.port,
      sshUser: box.user,
    });
    if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
    serverIds[box.name] = reply.body.server.id;
  }
}, 600_000);

afterAll(async () => {
  harness?.services.runners.stop();
  await harness?.drop();
  if (process.env.NZ1_E2E_KEEP !== "1") {
    await Promise.all([BUSYBOX.remove(), GNU.remove()]);
    await rm(WORK, { recursive: true, force: true });
  }
}, 120_000);

async function run(box: SshContainer, command: string, seconds = 20) {
  const access = await loadServerAccess(harness.services.db, serverIds[box.name] as string);
  if (!access) throw new Error("no server");
  return runOnServer(harness.services, access, command, seconds);
}

for (const box of [BUSYBOX, GNU]) {
  describe(`${box === BUSYBOX ? "BusyBox sh" : "bash and GNU coreutils"} over SSH`, () => {
    test("output and errors in one stream, in order, with the command's exit code", async () => {
      const done = await run(box, "echo one; echo two >&2; echo three; exit 7");
      expect(done.exitCode).toBe(7);
      expect(done.timedOut).toBe(false);
      expect(done.output).toBe("one\ntwo\nthree\n");
    });

    test("quotes and expansions reach the server as written", async () => {
      const done = await run(box, `printf '%s|' "a b" 'c$HOME' "it's"; echo`);
      expect(done.output).toBe("a b|c$HOME|it's|\n");
    });

    test("input is closed, so a command waiting for it ends at once", async () => {
      const done = await run(box, "cat; read line; echo after");
      expect(done.output).toBe("after\n");
      expect(done.durationMs).toBeLessThan(10_000);
    });

    test("a command over its limit is stopped", async () => {
      const started = Date.now();
      const done = await run(box, "echo started; sleep 60; echo never", 3);
      expect(done.timedOut).toBe(true);
      expect(done.output).toContain("started");
      expect(done.output).not.toContain("never");
      expect(Date.now() - started).toBeLessThan(20_000);
    });

    test("very long output keeps its start and its end", async () => {
      const done = await run(box, "seq 1 400000");
      expect(done.totalChars).toBeGreaterThan(2_000_000);
      expect(done.output.startsWith("1\n2\n3\n")).toBe(true);
      expect(done.output.trimEnd().endsWith("400000")).toBe(true);
      expect(done.output).toContain("the middle of the output is left out");
    });
  });
}

describe("bash, GNU timeout and sudo", () => {
  test("the shell is bash where the server has it", async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    const done = await run(GNU, 'echo "${BASH_VERSION:+bash}"');
    expect(done.output.trim()).toBe("bash");
  });

  test("a stopped command takes what it started with it", async () => {
    const done = await run(GNU, "sleep 311 & sleep 312 & sleep 313", 2);
    expect(done.timedOut).toBe(true);
    const left = await run(GNU, "pgrep -f 'sleep 31[123]' || echo none");
    expect(left.output.trim()).toBe("none");
  });

  test("work started with nohup outlives the command, as the hint says", async () => {
    const started = await run(GNU, "nohup sh -c 'sleep 2; echo finished' > /tmp/nz-job.log 2>&1 &");
    expect(started.exitCode).toBe(0);
    expect(started.durationMs).toBeLessThan(10_000);
    await Bun.sleep(3_000);
    expect((await run(GNU, "cat /tmp/nz-job.log")).output).toBe("finished\n");
  });

  test("sudo -n works for a user with passwordless sudo, and the classifier reads it as a read", async () => {
    const command = "sudo -n cat /etc/sudoers.d/deploy";
    expect(classifyCommand(command).kind).toBe("read");
    const done = await run(GNU, command);
    expect(done.exitCode).toBe(0);
    expect(done.output).toContain("deploy ALL=(ALL) NOPASSWD:ALL");
  });

  test("sudo that needs a password fails at once instead of waiting for one", async () => {
    const done = await run(GNU, "sudo -u nobody true");
    expect(done.exitCode).not.toBe(0);
    expect(done.timedOut).toBe(false);
    expect(done.durationMs).toBeLessThan(10_000);
    expect(done.output).toMatch(/sudo: (a terminal is required|a password is required)/);
  });

  test("without a terminal, a program asking for one fails fast instead of hanging", async () => {
    const done = await run(GNU, "test -t 0 && echo terminal || echo no-terminal");
    expect(done.output.trim()).toBe("no-terminal");
  });
});
