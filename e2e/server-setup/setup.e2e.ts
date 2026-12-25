import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  deployWaitsForRunnerUpdate,
  noSudoRemovalReason,
  passwordlessSudoMessage,
  RUNNER_UPDATE_MESSAGES,
  refusedRemovalNote,
  runnerUpdateFailedMessage,
  runnerUpdateWaitingMessage,
  runnerUpdatingMessage,
  SETUP_MESSAGES,
  SETUP_STEPS,
  VALIDATION_VERDICTS,
  VERSION,
  wrongUserMessage,
} from "@nearzero/shared";
import { $ } from "bun";
import { ObjectRegistry } from "../../apps/control/src/access/objects.ts";
import { HostnameProviders } from "../../apps/control/src/deploys/hostnames.ts";
import { createJobCatalog } from "../../apps/control/src/jobs/catalog.ts";
import { JobQueue } from "../../apps/control/src/jobs/queue.ts";
import { JobWorker } from "../../apps/control/src/jobs/worker.ts";
import { silentLogger } from "../../apps/control/src/log.ts";
import { registerProjectObjects } from "../../apps/control/src/projects/objects.ts";
import { createLinkCertificate } from "../../apps/control/src/runners/link-certificate.ts";
import { serveRunnerLink } from "../../apps/control/src/runners/link-paths.ts";
import { socketServer, upgraderFor } from "../../apps/control/src/runners/sockets.ts";
import { configureServerSetup } from "../../apps/control/src/server-setup/settings.ts";
import { registerServerObjects } from "../../apps/control/src/servers/servers.ts";
import { generateKeyPair } from "../../apps/control/src/ssh-keys/format.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  setUpOwner,
} from "../../apps/control/test/support/harness.ts";
import { CONTROL_LISTEN, e2eName, eventually, PLATFORM } from "../runner/dind.ts";
import { describeServerDocker, serverDockerFrom } from "../test-docker.ts";

/**
 * Setting servers up over SSH (M6, spec 09 9.3–9.6), against test servers that run Docker inside
 * themselves:
 *
 *   until mkdir /tmp/nearzero-next-dind.lock 2>/dev/null; do sleep 10; done
 *   bun run --cwd e2e test:server-setup; rmdir /tmp/nearzero-next-dind.lock
 *
 * The control plane runs in this process on port 4210 with its job worker. The servers are
 * privileged containers reached over SSH on a published loopback port:
 * (a) Ubuntu 24.04 booting systemd that refuses root with the cloud image's message: adding it as
 *     root fails with the user hint, "Use ubuntu and run setup again" completes setup, the runner
 *     connects, the router runs as ubuntu, an app deploys and answers through a route the runner
 *     wrote, an app built from source with Railpack answers too (spec 32.24), running setup
 *     again keeps it serving, and deleting the server with its services
 *     leaves nothing of them or the runner behind; with ufw active, a deploy publishing ports
 *     opens them in ufw and a port no longer published is closed again, never touching the
 *     person's own rule (30b R2-13), a restart asked for in Nearzero shuts it down, and once it
 *     is back every app runs again, one Docker left down included (46.7), and a server task runs
 *     as ubuntu in /home/ubuntu (R3-28);
 * (b) Alpine without bash or an init system, as root, whose tasks run as root in /root; given an
 *     address it can't reach (its own loopback), setup stops before installing anything
 *     (spec 32.14), and with the real one BusyBox nc finds Nearzero;
 * (c) a user without passwordless sudo, who gets the exact fix;
 * (f) spec 32.28e: deleting a server removes Nearzero from it, Docker and the person's container
 *     staying: through its runner (the end of (a)), over SSH with the uninstaller of this
 *     version when the runner is stopped, and a server neither reaches is deleted with the
 *     command to run there in its result.
 * Servers reach the control plane only over its own TLS port (4211 here, 3443 on an install),
 * pinning the certificate's fingerprint that setup writes beside the address (spec 31 "Remote
 * runners are always encrypted", G3-01); a runner left with only a plain address doesn't connect
 * at all and says to run setup again, and nothing of it reaches the plain port (C4-02).
 * NZ1_E2E_KEEP=1 keeps the servers for a look afterwards.
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const WORK = join(ROOT, "e2e", ".work", `server-setup-${Date.now().toString(36)}`);
const PORT = 4210;
const CONTROL_FROM_SERVER = `http://host.docker.internal:${PORT}`;
/** The runner link's TLS port, which servers are given (an install's 3443). */
const LINK_PORT = 4211;
const LINK = createLinkCertificate(["127.0.0.1"]);
const ENCRYPTED_FROM_SERVER = `https://host.docker.internal:${LINK_PORT}`;
/** Runner requests that reached the plain port: none ever should (spec 31, C4-02). */
let plainRunnerRequests = 0;
const KEEP = process.env.NZ1_E2E_KEEP === "1";
const IMAGES = join(import.meta.dir, "images");
const ARCH = PLATFORM === "linux/arm64" ? "arm64" : "x64";

class TestServer {
  port = 0;
  otherPort = 0;
  constructor(
    readonly name: string,
    readonly image: string,
    readonly systemd: boolean,
  ) {}

  async start(): Promise<void> {
    await this.remove();
    // Docker's data folders are volumes, so the Docker inside isn't layered on this container's
    // own overlay filesystem (which can't hold another overlay).
    const flags = this.systemd ? ["--tmpfs", "/run", "--tmpfs", "/run/lock"] : [];
    // Two free loopback ports, chosen here (Docker can hand one port out twice).
    const first = freePort();
    const second = freePort([first]);
    await $`docker run -d --privileged --cgroupns=private --name ${this.name} --label nz1-e2e=true --add-host host.docker.internal:host-gateway -v /var/lib/docker -v /var/lib/containerd -p 127.0.0.1:${first}:22 -p 127.0.0.1:${second}:22 ${flags} ${this.image}`.quiet();
    // Two published ports, so two server records can point at one machine.
    const ports = (await $`docker port ${this.name} 22/tcp`.text())
      .trim()
      .split("\n")
      .map((line) => Number(line.split(":").at(-1)));
    this.port = ports[0] ?? 0;
    this.otherPort = ports[1] ?? this.port;
    await eventually(`${this.name} to accept SSH`, () => sshBanner(this.port), 60_000);
  }

  async remove(): Promise<void> {
    await $`docker rm --force --volumes ${this.name}`.quiet().nothrow();
  }

  async exec(command: string): Promise<{ code: number; out: string }> {
    const child = Bun.spawn(["docker", "exec", this.name, "sh", "-c", command], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, out: out + err };
  }

  async must(command: string): Promise<string> {
    const result = await this.exec(command);
    if (result.code !== 0)
      throw new Error(`"${command}" failed on ${this.name} (${result.code}):\n${result.out}`);
    return result.out;
  }

  async write(path: string, text: string, owner = "root"): Promise<void> {
    const child = Bun.spawn(
      [
        "docker",
        "exec",
        "-i",
        this.name,
        "sh",
        "-c",
        `cat > ${path} && chmod 600 ${path} && chown ${owner}:${owner} ${path}`,
      ],
      {
        stdin: new TextEncoder().encode(text),
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    if ((await child.exited) !== 0) throw new Error(`writing ${path} on ${this.name} failed`);
  }
}

/** A loopback port nothing listens on right now. */
function freePort(not: number[] = []): number {
  for (;;) {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    if (!not.includes(port)) return port;
  }
}

/** True once something on the port greets like an SSH server. */
async function sshBanner(port: number): Promise<boolean> {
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

const UBUNTU = new TestServer(e2eName("nz1-m6-ubuntu-a"), e2eName("nz1-m6-ubuntu"), true);
const ALPINE = new TestServer(e2eName("nz1-m6-alpine-b"), e2eName("nz1-m6-alpine"), false);

let harness: Harness;
let owner: Browser;
let server: ReturnType<typeof Bun.serve>;
let linkServer: ReturnType<typeof Bun.serve>;
let worker: JobWorker;
let keyId = "";
const ids: Record<string, string> = {};

async function log(name: string, text: string): Promise<void> {
  await writeFile(join(WORK, `${name}.log`), text);
}

async function buildRunners(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const sums: string[] = [];
  const targets =
    ARCH === "arm64"
      ? [
          ["bun-linux-arm64", "nearzero-runner-linux-arm64"],
          ["bun-linux-arm64-musl", "nearzero-runner-linux-arm64-musl"],
        ]
      : [
          ["bun-linux-x64-baseline", "nearzero-runner-linux-x64"],
          ["bun-linux-x64-musl-baseline", "nearzero-runner-linux-x64-musl"],
        ];
  for (const [target, file] of targets) {
    const out = join(dir, file as string);
    await $`bun build ${join(ROOT, "runner", "src", "main.ts")} --compile --target=${target} --outfile=${out}`.quiet();
    const digest = new Bun.CryptoHasher("sha256")
      .update(await Bun.file(out).arrayBuffer())
      .digest("hex");
    sums.push(`${digest}  ${file}`);
  }
  await Bun.write(join(dir, "SHA256SUMS"), `${sums.join("\n")}\n`);
}

async function setup(id: string) {
  return (await owner.get(`/servers/${id}/setup`)).body.setup;
}

/** Starts setup (optionally as another user) and waits for the run to end. */
async function runSetup(id: string, body: Record<string, unknown> = {}, timeoutMs = 1_500_000) {
  const started = await owner.post(`/servers/${id}/setup`, body);
  if (started.status !== 202) throw new Error(JSON.stringify(started.body));
  const runId = started.body.setup.run.id as string;
  const done = await eventually(
    `setup on ${id} to finish`,
    async () => {
      const view = await setup(id);
      return view.run?.id === runId && view.run.state !== "running" ? view : null;
    },
    timeoutMs,
    2_000,
  );
  const text = (await owner.get(`/servers/${id}/setup/log?run=${runId}`)).body.text as string;
  await log(`setup-${id.slice(0, 8)}-${runId.slice(0, 8)}`, text);
  return { view: done, log: text };
}

async function addServer(
  name: string,
  host: TestServer,
  user: string,
  port = host.port,
): Promise<string> {
  const reply = await owner.post("/servers", {
    name,
    sshKeyId: keyId,
    address: "127.0.0.1",
    port,
    sshUser: user,
  });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  ids[name] = reply.body.server.id;
  return reply.body.server.id;
}

async function curl(host: TestServer, hostname: string): Promise<string> {
  return (await host.exec(`curl -s -m 10 -H 'Host: ${hostname}' http://127.0.0.1/`)).out;
}

async function deployNginx(serverId: string, name: string): Promise<void> {
  const project = await owner.post("/projects", { name: `${name}-project` });
  if (project.status !== 201) throw new Error(JSON.stringify(project.body));
  const created = await owner.post(`/environments/${project.body.environmentId}/services`, {
    kind: "application",
    name,
    serverId,
    settings: { image: "nginx:alpine", servicePort: 80 },
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  ids[name] = created.body.service.id;
  await owner.patch(`/services/${ids[name]}/deploy-settings`, { stabilitySeconds: 3 });
  const started = await owner.post(`/services/${ids[name]}/deployments`, {});
  if (started.status !== 202) throw new Error(JSON.stringify(started.body));
  const deploymentId = started.body.deployment.id as string;
  const done = await eventually(
    `the ${name} deployment`,
    async () => {
      const view = (await owner.get(`/deployments/${deploymentId}`)).body.deployment;
      return ["queued", "building"].includes(view.status) ? null : view;
    },
    600_000,
    2_000,
  );
  await log(
    `deploy-${name}`,
    (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text,
  );
  expect(done.status).toBe("active");
}

/** Deploys a service again and answers its status and log. */
async function redeploy(serviceId: string, name: string): Promise<{ status: string; log: string }> {
  const started = await owner.post(`/services/${serviceId}/deployments`, {});
  if (started.status !== 202) throw new Error(JSON.stringify(started.body));
  const deploymentId = started.body.deployment.id as string;
  const done = await eventually(
    `the ${name} deployment`,
    async () => {
      const view = (await owner.get(`/deployments/${deploymentId}`)).body.deployment;
      return ["queued", "building"].includes(view.status) ? null : view;
    },
    600_000,
    2_000,
  );
  const text = (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text as string;
  await log(`deploy-${name}-${deploymentId.slice(0, 8)}`, text);
  return { status: done.status, log: text };
}

/** An nginx app on the server publishing these ports, deployed. */
async function appWithPorts(serverId: string, name: string, ports: unknown[]) {
  const project = await owner.post("/projects", { name: `${name}-project` });
  if (project.status !== 201) throw new Error(JSON.stringify(project.body));
  const created = await owner.post(`/environments/${project.body.environmentId}/services`, {
    kind: "application",
    name,
    serverId,
    settings: { image: "nginx:alpine", servicePort: 80 },
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  const id = created.body.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 3 });
  const saved = await owner.put(`/services/${id}/ports`, { ports });
  if (saved.status !== 200) throw new Error(JSON.stringify(saved.body));
  return { id, ...(await redeploy(id, name)) };
}

/** Deletes a service and waits for its removal to finish; answers the removal's items. */
async function deleteService(id: string, name: string) {
  const started = await owner.post(`/services/${id}/delete`, { confirm: name });
  if (started.status !== 202) throw new Error(JSON.stringify(started.body));
  return eventually(
    `${name} to be deleted`,
    async () => {
      const run = (await owner.get(`/delete-runs/${started.body.run.id}`)).body.run;
      return run && run.state !== "running" ? run : null;
    },
    300_000,
    2_000,
  );
}

/** Waits for a server's delete to end, and answers its removal (spec 9.6, 32.28e). */
async function removalOf(id: string) {
  const removal = await eventually(
    "the server's removal",
    async () => {
      const view = (await owner.get(`/servers/${id}/removal`)).body.removal;
      return view && view.state !== "running" ? view : null;
    },
    600_000,
    2_000,
  );
  await log(`removal-${id.slice(0, 8)}`, JSON.stringify(removal, null, 2));
  return removal;
}

/** Nothing of Nearzero is left on the server; Docker, its group and the person's container stay. */
async function nothingOfNearzeroOn(host: TestServer): Promise<void> {
  await eventually(
    "Nearzero's files to go",
    async () =>
      (
        await host.exec(
          "ls -d /etc/nearzero /var/lib/nearzero-runner /var/lib/nearzero /usr/local/lib/nearzero /usr/local/bin/nearzero-runner /etc/systemd/system/nearzero-runner.service 2>/dev/null",
        )
      ).out.trim() === "",
    120_000,
    2_000,
  );
  for (const kind of ["ps -a", "volume ls", "network ls", "images"]) {
    expect({
      kind,
      left: (await host.must(`docker ${kind} -q --filter label=dev.nearzero.edition=1`)).trim(),
    }).toEqual({ kind, left: "" });
  }
  expect((await host.must("docker ps -a --format '{{.Names}}'")).trim().split("\n")).toEqual([
    "nz1-mine",
  ]);
  expect((await host.must("docker inspect nz1-mine --format '{{.State.Running}}'")).trim()).toBe(
    "true",
  );
  expect((await host.exec("docker image inspect nginx:alpine")).code).toBe(0);
  expect((await host.exec("getent group docker")).code).toBe(0);
  expect(await runnerProcesses(host)).toBe(0);
  expect(
    (await host.exec("ls /etc/ssh/sshd_config.nearzero-backup /var/log/nearzero-dockerd.log")).code,
  ).not.toBe(0);
  // The firewall rules setup added go; the person's own stay.
  const ufw = await host.must("ufw status");
  expect(ufw).not.toMatch(/^(80\/tcp|443\/tcp|443\/udp)\s/m);
  expect(ufw).toMatch(/^22\/tcp\s+ALLOW\s+Anywhere\s*$/m);
  expect(ufw).toMatch(/^7000\/tcp\s+ALLOW\s+Anywhere\s*$/m);
}

/** A container of the person's own, on the image the apps here use, which must stay. */
async function personsContainer(host: TestServer): Promise<void> {
  await host.must(
    "docker inspect nz1-mine >/dev/null 2>&1 || docker run -d --name nz1-mine --restart unless-stopped nginx:alpine >/dev/null",
  );
}

/** Runs a server task now and answers the finished run with its log. */
async function runTask(serverId: string, name: string, script: string) {
  const created = await owner.post("/tasks", {
    name,
    place: "server",
    serverId,
    shell: "bash",
    cron: "0 0 1 1 *",
    timeZone: "UTC",
    script,
    enabled: false,
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  // The syntax check ran on the server, as its user.
  expect(created.body.check.syntax).toBe("checked");
  const started = await owner.post(`/tasks/${created.body.task.id}/run`, {});
  if (started.status !== 202) throw new Error(JSON.stringify(started.body));
  const run = await eventually(
    `the ${name} task to finish`,
    async () => {
      const view = (await owner.get(`/task-runs/${started.body.run.id}`)).body.run;
      // Queued, then running: both are open (C1-09).
      return view && !view.open ? view : null;
    },
    120_000,
    1_000,
  );
  await log(`task-${name}`, `${run.status}\n${run.log ?? ""}`);
  return run as { status: string; log: string; error: string | null };
}

beforeAll(async () => {
  await mkdir(WORK, { recursive: true });
  await buildRunners(join(WORK, "runners"));
  const keys = await generateKeyPair("ed25519", "server-setup-e2e");
  // The test servers' images (Dockerfiles beside this file).
  await $`docker build -q -t ${UBUNTU.image} ${join(IMAGES, "ubuntu")}`.quiet();
  await $`docker build -q -t ${ALPINE.image} ${join(IMAGES, "alpine")}`.quiet();

  // One at a time: Docker Desktop can hand two containers the same free port at once.
  await UBUNTU.start();
  await ALPINE.start();
  const cloudRefusal =
    'no-port-forwarding,no-agent-forwarding,no-X11-forwarding,command="echo \'Please login as the user \\"ubuntu\\" rather than the user \\"root\\".\';echo;sleep 1;exit 142" ';
  await UBUNTU.write("/root/.ssh/authorized_keys", `${cloudRefusal}${keys.publicKey}\n`);
  await UBUNTU.write("/home/ubuntu/.ssh/authorized_keys", `${keys.publicKey}\n`, "ubuntu");
  await UBUNTU.write("/home/nosudo/.ssh/authorized_keys", `${keys.publicKey}\n`, "nosudo");
  await ALPINE.write("/root/.ssh/authorized_keys", `${keys.publicKey}\n`);
  // A host firewall like a hardened cloud server's: SSH and the person's own 7000/tcp allowed,
  // everything else coming in refused (30b R2-13).
  await UBUNTU.must(
    "ufw allow 22/tcp >/dev/null && ufw allow 7000/tcp >/dev/null && ufw --force enable",
  );
  // As on a cloud image, unattended-upgrade-shutdown waits idle (C2-06).
  await eventually(
    "unattended-upgrade-shutdown to run",
    async () => (await UBUNTU.exec("ps -e -o comm= | grep -qx unattended-upgr")).code === 0,
    60_000,
  );

  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  // No address set outright: the control plane gives servers its own TLS port with the
  // certificate's fingerprint, as an install without a domain does.
  harness = await createHarness({
    extra: {
      objects,
      runnerLinkPort: { port: LINK_PORT, fingerprint: LINK.fingerprint },
      publicIp: "host.docker.internal",
    },
  });
  configureServerSetup(harness.services, {
    runnerBinariesDirectory: join(WORK, "runners"),
    runnerWaitMs: 8 * 60_000,
    metricsWaitMs: 30_000,
  });
  harness.services.hostnameProviders = new HostnameProviders();
  harness.services.hostnameProviders.register("e2e", async (request) => {
    const row = await harness.test.db
      .selectFrom("service")
      .select("name")
      .where("id", "=", request.serviceId)
      .executeTakeFirstOrThrow();
    return {
      routes: [{ host: `${row.name}.test.localhost`, path: "/", port: request.port, https: false }],
      notes: [`${row.name}.test.localhost routes here.`],
    };
  });
  const app = harness.app;
  server = Bun.serve({
    hostname: CONTROL_LISTEN,
    port: PORT,
    idleTimeout: 120,
    websocket: socketServer,
    fetch: (request, bun) => {
      if (new URL(request.url).pathname.startsWith("/api/v1/runner/")) {
        plainRunnerRequests++;
      }
      return app.fetch(request, {
        peerAddress: bun.requestIP(request)?.address,
        upgrade: upgraderFor(bun),
      });
    },
  });
  linkServer = serveRunnerLink(app, {
    hostname: CONTROL_LISTEN,
    port: LINK_PORT,
    certificate: LINK.certificate,
    key: LINK.key,
    idleTimeoutSeconds: 120,
  });
  worker = new JobWorker({
    db: harness.test.db,
    queue: new JobQueue(harness.test.db, { workerId: "e2e-worker" }),
    definitions: createJobCatalog(harness.services),
    log: silentLogger,
    pollIntervalMs: 250,
  });
  worker.start();
  owner = await setUpOwner(harness);
  const key = await owner.post("/ssh-keys", { name: "e2e", ...keys });
  keyId = key.body.key.id;
}, 900_000);

afterAll(async () => {
  for (const host of [UBUNTU, ALPINE]) {
    await host
      .exec(
        "journalctl -u nearzero-runner --no-pager 2>/dev/null || cat /var/log/nearzero-runner.log 2>/dev/null",
      )
      .then((result) => log(`${host.name}-runner`, result.out))
      .catch(() => {});
  }
  await worker?.stop({ graceMs: 1000 }).catch(() => {});
  harness?.services.runners.stop();
  server?.stop(true);
  linkServer?.stop(true);
  await harness?.drop();
  if (KEEP) {
    console.log(
      `Kept ${UBUNTU.name} and ${ALPINE.name}; remove them with: docker rm -fv ${UBUNTU.name} ${ALPINE.name}`,
    );
    return;
  }
  await Promise.all([UBUNTU.remove(), ALPINE.remove()]);
}, 300_000);

describe("(a) a cloud image that refuses root", () => {
  test("adding it as root fails with the user hint", async () => {
    const id = await addServer("cloud-1", UBUNTU, "root");
    const { view } = await runSetup(id);
    expect(view.run.state).toBe("failed");
    expect(view.run.failure.kind).toBe("wrong_user");
    expect(view.run.failure.message).toBe(wrongUserMessage("root", "ubuntu"));
    expect(view.run.failure.suggestedUser).toBe("ubuntu");
    expect(view.server.hostKeyFingerprint).toMatch(/^SHA256:/);
  }, 120_000);

  test("(c) a user without passwordless sudo gets the exact fix", async () => {
    // The same machine under another name: each server needs its own address and port.
    const id = await addServer("no-sudo", UBUNTU, "nosudo", UBUNTU.otherPort);
    const { view } = await runSetup(id);
    expect(view.run.failure.kind).toBe("sudo_missing");
    expect(view.run.failure.message).toBe(passwordlessSudoMessage("nosudo"));
    expect(view.run.failure.fixCommand).toBe(
      "echo 'nosudo ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/nosudo",
    );
    // Deleting it: SSH signs in, but its user can't use sudo, so nothing was removed and the
    // result says why (spec 32.28e); nothing of Nearzero was there yet either.
    expect((await owner.request("DELETE", `/servers/${id}`)).status).toBe(202);
    const removal = await removalOf(id);
    expect(removal).toMatchObject({
      state: "succeeded",
      uninstall: { outcome: "refused", via: "ssh" },
      message: `Server deleted. ${refusedRemovalNote("no-sudo", noSudoRemovalReason("nosudo"))}`,
    });
  }, 300_000);

  test("Use ubuntu and run setup again: setup completes and the runner connects", async () => {
    const id = ids["cloud-1"] as string;
    const { view, log: text } = await runSetup(id, { sshUser: "ubuntu" });
    if (view.run.state !== "succeeded")
      throw new Error(`${view.run.failure?.message}\n\n${text.slice(-4000)}`);
    for (const [index, title] of SETUP_STEPS.entries())
      expect(text).toContain(`[${index + 1}/${SETUP_STEPS.length}] ${title}`);
    expect(text).toContain("Setup Server: ✅");
    // Spec 32.14: bash's /dev/tcp checked first that the server reaches Nearzero.
    expect(text).toContain(`This server reaches Nearzero at host.docker.internal:${LINK_PORT}.`);
    // C2-06: Ubuntu's idle unattended-upgrade-shutdown made every package install wait 5 minutes.
    expect(text).not.toContain("Another package job is running");
    expect(text).not.toMatch(/nzj1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{16,}/);
    const record = (await owner.get(`/servers/${id}`)).body.server;
    expect(record.sshUser).toBe("ubuntu");
    expect(record.readiness).toBe("ready");
    expect(record.runner.state).toBe("online");
    const validation = (await owner.get(`/servers/${id}/validation`)).body.validation;
    expect(validation.verdict).toBe(VALIDATION_VERDICTS.ready);
    expect(
      validation.checks.find((item: { id: string }) => item.id === "router").value,
    ).toStartWith("Running as ubuntu");
  }, 1_600_000);

  test("G3-01: the runner reaches Nearzero only over the TLS port, pinned to its certificate", async () => {
    const settings = await UBUNTU.must("cat /etc/nearzero/runner.env");
    expect(settings).toContain(`NEARZERO_CONTROL_URL='${ENCRYPTED_FROM_SERVER}'`);
    expect(settings).toContain(`NEARZERO_CONTROL_FINGERPRINT='sha256:${LINK.fingerprint}'`);
    expect(settings).not.toContain("http://");
    // Nothing of the runner's (enrolling, checking, connecting) went to the plain port.
    expect(plainRunnerRequests).toBe(0);
    const row = await harness.test.db
      .selectFrom("runner")
      .select(["link_url", "link_problem"])
      .where("server_id", "=", ids["cloud-1"] as string)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ link_url: ENCRYPTED_FROM_SERVER, link_problem: null });
  }, 60_000);

  test("C4-02: a runner left with only a plain address doesn't connect at all, and says to run setup again", async () => {
    const id = ids["cloud-1"] as string;
    const hub = harness.services.runners;
    const before = plainRunnerRequests;
    await UBUNTU.must("cp -p /etc/nearzero/runner.env /etc/nearzero/runner.env.keep");
    // As an older setup wrote it: the API's plain port, no fingerprint, nothing saved.
    await UBUNTU.must(
      `sed -i -e "s|^NEARZERO_CONTROL_URL=.*|NEARZERO_CONTROL_URL='${CONTROL_FROM_SERVER}'|" -e '/^NEARZERO_CONTROL_FINGERPRINT=/d' /etc/nearzero/runner.env && rm -f /var/lib/nearzero-runner/control-link.json && systemctl restart nearzero-runner`,
    );
    try {
      await eventually("the runner to go", async () => !hub.isOnline(id), 60_000);
      const said = await eventually(
        "the runner to say why it won't start",
        async () => {
          const log = await UBUNTU.exec("journalctl -u nearzero-runner --no-pager -n 50");
          return log.out.includes("plain http://") ? log.out : null;
        },
        60_000,
        1_000,
      );
      expect(said).toContain("run setup again on the server");
      await Bun.sleep(5_000);
      // Its credential never went to the plain port, and it didn't come back online.
      expect(plainRunnerRequests).toBe(before);
      expect(hub.isOnline(id)).toBe(false);
    } finally {
      // What running setup again writes: the encrypted address and its fingerprint.
      await UBUNTU.must(
        "mv -f /etc/nearzero/runner.env.keep /etc/nearzero/runner.env && systemctl restart nearzero-runner",
      );
    }
    await eventually(
      "the runner to come back on the encrypted link",
      async () => hub.isOnline(id),
      120_000,
    );
    expect(await hub.command(id, "router.files", {})).toHaveProperty("files");
    expect(plainRunnerRequests).toBe(before);
  }, 600_000);

  test("on the server: the router runs as ubuntu, the runner is a service, SSH takes keys only", async () => {
    const uid = (await UBUNTU.must("id -u ubuntu")).trim();
    expect(
      (await UBUNTU.must("docker inspect nearzero-router --format '{{.Config.User}}'")).trim(),
    ).toStartWith(`${uid}:`);
    expect((await UBUNTU.must("stat -c %U /etc/nearzero/router")).trim()).toBe("ubuntu");
    // The router, as ubuntu with every capability dropped, can keep its Let's Encrypt
    // certificates (B2-02): the certificates volume is ubuntu's, not root's.
    expect(
      (await UBUNTU.must("docker exec nearzero-router stat -c '%u %a' /certificates")).trim(),
    ).toBe(`${uid} 700`);
    await UBUNTU.must(
      "docker exec nearzero-router sh -c 'touch /certificates/.check && rm /certificates/.check'",
    );
    expect((await UBUNTU.must("systemctl is-enabled nearzero-runner")).trim()).toBe("enabled");
    expect((await UBUNTU.must("stat -c '%U %a' /var/lib/nearzero-runner/credential")).trim()).toBe(
      "root 600",
    );
    expect(await UBUNTU.must("id -nG ubuntu")).toContain("docker");
    const sshd = await UBUNTU.must(
      "sshd -T 2>/dev/null | grep -E '^(passwordauthentication|permitrootlogin) '",
    );
    expect(sshd).toContain("passwordauthentication no");
    // sshd -T names prohibit-password by its older alias.
    expect(sshd).toMatch(/permitrootlogin (prohibit-password|without-password)/);
    // G3-02: what applies to the setup user, as 0.1.x set it, over the image's own
    // PasswordAuthentication yes in sshd_config.d.
    const applied = await UBUNTU.must("sshd -T -C user=ubuntu,host=localhost,addr=127.0.0.1");
    for (const line of [
      "authenticationmethods publickey",
      "maxauthtries 3",
      "logingracetime 30",
      "passwordauthentication no",
      "kbdinteractiveauthentication no",
      "allowagentforwarding no",
      "x11forwarding no",
      "allowtcpforwarding local",
      "gatewayports no",
      "permittunnel no",
      "permituserenvironment no",
    ])
      expect(applied.split("\n")).toContain(line);
  }, 60_000);

  test("an app deploys there and answers through a route the runner wrote", async () => {
    await deployNginx(ids["cloud-1"] as string, "nginx");
    const files = await UBUNTU.must("ls -l /etc/nearzero/router");
    expect(files).toContain("route-");
    await eventually(
      "nginx to answer through the router",
      async () => (await curl(UBUNTU, "nginx.test.localhost")).includes("Welcome to nginx!"),
      60_000,
    );
  }, 900_000);

  test("32.24: an app built from source with Railpack deploys there and answers", async () => {
    // This server's Docker is the one setup installed, as on people's servers (spec 32.22).
    const docker = serverDockerFrom(await UBUNTU.must("docker info --format '{{json .}}'"));
    console.log(`Ubuntu server (Docker from setup): ${describeServerDocker(docker)}`);
    const project = await owner.post("/projects", { name: "railpack-project" });
    if (project.status !== 201) throw new Error(JSON.stringify(project.body));
    const created = await owner.post(`/environments/${project.body.environmentId}/services`, {
      kind: "application",
      name: "railpack",
      serverId: ids["cloud-1"],
      settings: { servicePort: 3000 },
    });
    if (created.status !== 201) throw new Error(JSON.stringify(created.body));
    const id = created.body.service.id as string;
    await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 3 });
    await owner.put(`/services/${id}/build`, { builder: { type: "railpack" } });
    // The deploys suite's tiny Node app, uploaded as a .zip.
    const folder = join(WORK, "railpack-app");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "server.js"),
      'require("node:http").createServer((req, res) => res.end("hello from railpack\\n")).listen(Number(process.env.PORT || 3000));\n',
    );
    const pkg = { name: "tiny", version: "1.0.0", private: true };
    await writeFile(
      join(folder, "package.json"),
      `${JSON.stringify({ ...pkg, scripts: { start: "node server.js" } }, null, 2)}\n`,
    );
    await writeFile(
      join(folder, "package-lock.json"),
      `${JSON.stringify({ ...pkg, lockfileVersion: 3, requires: true, packages: { "": { name: "tiny", version: "1.0.0" } } }, null, 2)}\n`,
    );
    await $`cd ${folder} && zip -qr ../railpack-app.zip .`.quiet();
    const zip = new Uint8Array(await Bun.file(join(WORK, "railpack-app.zip")).arrayBuffer());
    const uploaded = await owner.request("POST", `/services/${id}/source/upload?deploy=1`, zip, {
      "content-type": "application/zip",
    });
    if (uploaded.status !== 201) throw new Error(JSON.stringify(uploaded.body));
    const deploymentId = uploaded.body.deployment.id as string;
    // A first Railpack build downloads its builder images: give a slow network time.
    const done = await eventually(
      "the Railpack deployment",
      async () => {
        const view = (await owner.get(`/deployments/${deploymentId}`)).body.deployment;
        return ["queued", "building"].includes(view.status) ? null : view;
      },
      1_700_000,
      2_000,
    );
    const text = (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text;
    await log("deploy-railpack", text);
    if (done.status !== "active") throw new Error(`${done.error}\n\n${text.slice(-4000)}`);
    expect(done.builder).toBe("railpack");
    await eventually(
      "the Railpack app to answer through the router",
      async () => (await curl(UBUNTU, "railpack.test.localhost")).includes("hello from railpack"),
      60_000,
    );
    // Removed again, so the server's own removal below finds only the image app.
    expect((await deleteService(id, "railpack")).state).toBe("succeeded");
  }, 1_800_000);

  test("running setup again keeps the app serving and the router in place", async () => {
    const id = ids["cloud-1"] as string;
    const routerBefore = (
      await UBUNTU.must("docker inspect nearzero-router --format '{{.Id}}'")
    ).trim();
    const appBefore = (
      await UBUNTU.must("docker ps --filter label=dev.nearzero.service --format '{{.ID}}'")
    ).trim();
    const { view } = await runSetup(id);
    expect(view.run.state).toBe("succeeded");
    expect((await UBUNTU.must("docker inspect nearzero-router --format '{{.Id}}'")).trim()).toBe(
      routerBefore,
    );
    expect(
      (
        await UBUNTU.must("docker ps --filter label=dev.nearzero.service --format '{{.ID}}'")
      ).trim(),
    ).toBe(appBefore);
    expect(await curl(UBUNTU, "nginx.test.localhost")).toContain("Welcome to nginx!");
  }, 1_600_000);

  test("R2-13: with ufw active, a published port is opened and closed again; the person's own rule stays", async () => {
    const id = ids["cloud-1"] as string;
    const app = await appWithPorts(id, "ports", [
      { containerPort: 9000, publishedPort: 9000, protocol: "udp" },
      { containerPort: 7000, publishedPort: 7000, protocol: "tcp" },
    ]);
    expect(app.status).toBe("active");
    expect(app.log).toContain("ufw: allowed 9000/udp");
    expect(app.log).toContain("ufw: 7000/tcp is already allowed");
    expect(app.log).toContain(
      "If this server is behind a cloud firewall or security group, allow 7000/tcp, 9000/udp there too.",
    );
    const opened = await UBUNTU.must("ufw status");
    expect(opened).toMatch(/^9000\/udp\s+ALLOW\s+Anywhere\s+# nearzero\s*$/m);
    expect(opened).toMatch(/^7000\/tcp\s+ALLOW\s+Anywhere\s*$/m);

    // No longer published: Nearzero's rule goes, the person's 7000/tcp stays.
    expect(
      (
        await owner.put(`/services/${app.id}/ports`, {
          ports: [{ containerPort: 7000, publishedPort: 7000, protocol: "tcp" }],
        })
      ).status,
    ).toBe(200);
    const narrowed = await redeploy(app.id, "ports");
    expect(narrowed.status).toBe("active");
    expect(narrowed.log).toContain(
      "ufw: removed the rule Nearzero added for 9000/udp, which nothing on this server publishes any more",
    );
    const closed = await UBUNTU.must("ufw status");
    expect(closed).not.toContain("9000/udp");
    expect(closed).toMatch(/^7000\/tcp\s+ALLOW\s+Anywhere\s*$/m);
    expect(closed).toMatch(/^80\/tcp\s+ALLOW\s+Anywhere\s*$/m);

    // Deleting a service takes the rules Nearzero added for it along, and says so.
    const other = await appWithPorts(id, "ports-two", [
      { containerPort: 9000, publishedPort: 9000, protocol: "udp" },
    ]);
    expect(other.log).toContain("ufw: allowed 9000/udp");
    const removal = await deleteService(other.id, "ports-two");
    expect(removal.state).toBe("succeeded");
    expect(JSON.stringify(removal.items)).toContain(
      "ufw: removed the rule Nearzero added for 9000/udp",
    );
    expect(await UBUNTU.must("ufw status")).not.toContain("9000/udp");
    expect((await deleteService(app.id, "ports")).state).toBe("succeeded");
    expect(await UBUNTU.must("ufw status")).toMatch(/^7000\/tcp\s+ALLOW\s+Anywhere\s*$/m);
  }, 1_200_000);

  test("46.7: Restart restarts the server, waits for it, and starts the app Docker didn't bring back", async () => {
    const id = ids["cloud-1"] as string;
    const docker = serverDockerFrom(await UBUNTU.must("docker info --format '{{json .}}'"));
    console.log(`Test server: ${describeServerDocker(docker)}`);
    const quiet = await appWithPorts(id, "quiet", []);
    expect(quiet.status).toBe("active");
    const container = (
      await UBUNTU.must(`docker ps -q --filter label=dev.nearzero.service=${quiet.id}`)
    ).trim();
    // Docker leaves this one down after a restart: only Nearzero can bring it back.
    await UBUNTU.must(`docker update --restart=no ${container}`);
    const boot = () => UBUNTU.must("cut -d' ' -f22 /proc/1/stat");
    const before = await boot();
    const state = async () =>
      (await $`docker inspect ${UBUNTU.name} --format ${"{{.State.Status}}"}`.text()).trim();
    const lastRestart = async () =>
      (await owner.get(`/servers/${id}/security-updates`)).body.updates.lastRestart;

    const asked = await owner.post(`/servers/${id}/restart`, {});
    if (asked.status !== 202) throw new Error(JSON.stringify(asked.body));
    expect(asked.body.updates.lastRestart).toMatchObject({ state: "restarting" });
    // systemd shuts the server down by itself. This one is a container, which stops there; a real
    // machine starts again, so the test starts it.
    await eventually("the server to go down", async () => (await state()) === "exited", 180_000);
    expect(await lastRestart()).toMatchObject({ state: "restarting", step: "waiting" });
    await $`docker start ${UBUNTU.name}`.quiet();

    const ended = await eventually(
      "the restart to end",
      async () => {
        const last = await lastRestart();
        return last?.state === "restarting" ? null : last;
      },
      600_000,
      2_000,
    );
    expect(ended).toMatchObject({ state: "done", services: 2, down: [], error: null, away: false });
    expect(await boot()).not.toBe(before);
    expect(
      (await UBUNTU.must(`docker inspect ${container} --format '{{.State.Running}}'`)).trim(),
    ).toBe("true");
    for (const name of ["nginx", "quiet"]) {
      await eventually(
        `${name} to answer after the restart`,
        async () => (await curl(UBUNTU, `${name}.test.localhost`)).includes("Welcome to nginx!"),
        60_000,
      );
    }
    expect((await deleteService(quiet.id, "quiet")).state).toBe("succeeded");
  }, 1_200_000);

  test("R3-28: a server task runs as ubuntu, from its home, with its groups", async () => {
    const run = await runTask(
      ids["cloud-1"] as string,
      "whoami",
      'id -un; pwd; echo "$HOME $USER $LOGNAME $SHELL"; id -nG; echo "$PATH"; touch ~/nz-task-file',
    );
    if (run.status !== "succeeded") throw new Error(`${run.error}\n${run.log}`);
    const lines = run.log.split("\n");
    expect(lines[0]).toBe("ubuntu");
    expect(lines[1]).toBe("/home/ubuntu");
    expect(lines[2]).toBe("/home/ubuntu ubuntu ubuntu /bin/bash");
    expect(lines[3]?.split(" ")).toContain("docker");
    expect(lines[4]?.split(":")).toEqual(
      expect.arrayContaining(["/usr/local/bin", "/usr/local/sbin"]),
    );
    expect((await UBUNTU.must("stat -c %U /home/ubuntu/nz-task-file")).trim()).toBe("ubuntu");
  }, 300_000);

  test("the security audit reads the server", async () => {
    const audit = (await owner.post(`/servers/${ids["cloud-1"]}/security-audit`, {})).body.audit;
    expect(audit.error).toBeNull();
    const byId = Object.fromEntries(audit.items.map((item: { id: string }) => [item.id, item]));
    expect(byId.ssh_password.state).toBe("good");
    expect(byId.ssh_root.state).toBe("good");
    expect(byId.intrusion_ban.state).toBe("attention");
  }, 120_000);

  test("deleting it with its services removes Nearzero from it; Docker and the person's container stay (32.28e)", async () => {
    const id = ids["cloud-1"] as string;
    await personsContainer(UBUNTU);
    const refused = await owner.request("DELETE", `/servers/${id}`);
    expect(refused.status).toBe(409);
    const started = await owner.request("DELETE", `/servers/${id}?deleteServices=true`);
    expect(started.status).toBe(202);
    const removal = await removalOf(id);
    expect(removal.state).toBe("succeeded");
    expect(removal.message).toBe("Server deleted");
    expect(removal.items.map((item: { state: string }) => item.state)).toEqual(["removed"]);
    // Its runner removed Nearzero, and said what went: setup's firewall rules among it.
    expect(removal.uninstall).toMatchObject({ outcome: "removed", via: "runner", commands: [] });
    for (const rule of ["80/tcp", "443/tcp", "443/udp"]) {
      expect(removal.uninstall.removed).toContain(`the ufw rule allowing ${rule}`);
    }
    expect(removal.uninstall.removed).toContain(
      "the runner and its service, and Nearzero's folders and files",
    );
    expect((await owner.get(`/servers/${id}`)).status).toBe(404);
    expect(
      (
        await UBUNTU.must("docker ps -a --filter label=dev.nearzero.service --format '{{.ID}}'")
      ).trim(),
    ).toBe("");
    // The runner removes its service and files a few seconds after it answered.
    await nothingOfNearzeroOn(UBUNTU);
    expect((await UBUNTU.exec("systemctl is-enabled nearzero-runner")).out.trim()).not.toBe(
      "enabled",
    );
    expect((await UBUNTU.exec("test -e /var/lib/nearzero-runner/credential")).code).not.toBe(0);
  }, 900_000);
});

describe("(b) Alpine without bash or an init system", () => {
  let alpineId = "";
  test("32.14: an address the server can't reach stops setup first, before bash or anything else", async () => {
    // As an install would give servers its loopback address: inside the server, 127.0.0.1 is
    // the server itself, where nothing listens on the link port.
    const { outright, pinned } = harness.services.runnerLinkSettings;
    harness.services.runnerLinkSettings.outright = {
      url: `https://127.0.0.1:${LINK_PORT}`,
      fingerprint: LINK.fingerprint,
    };
    harness.services.runnerLinkSettings.pinned = null;
    try {
      alpineId = await addServer("alpine-1", ALPINE, "root");
      const { view, log: text } = await runSetup(alpineId, {}, 300_000);
      expect(view.run.state).toBe("failed");
      expect(view.run.failure.kind).toBe("nearzero_unreachable");
      expect(view.run.step).toBeNull();
      expect(view.run.failure.message).toStartWith(
        `Setup stopped before installing anything: this server couldn't reach Nearzero at https://127.0.0.1:${LINK_PORT} (TCP ${LINK_PORT}: `,
      );
      expect(view.run.failure.message).toContain(
        "127.0.0.1 is this server itself, not the Nearzero host",
      );
      expect(text).toContain(
        `Checking that this server reaches Nearzero at https://127.0.0.1:${LINK_PORT}`,
      );
      expect(text).not.toContain("Installing bash first");
      // Nothing was installed or uploaded: still no bash, no runner, no upload left in /tmp.
      expect((await ALPINE.exec("command -v bash")).code).not.toBe(0);
      expect(
        (await ALPINE.exec("ls /tmp/nearzero-runner.upload.* /usr/local/bin/nearzero-runner")).code,
      ).not.toBe(0);
    } finally {
      harness.services.runnerLinkSettings.outright = outright;
      harness.services.runnerLinkSettings.pinned = pinned;
    }
  }, 600_000);

  test("G3-02: a Match block that turns passwords back on for the setup user fails step 14, keeping the old configuration", async () => {
    await ALPINE.must(
      "printf '%s\\n' 'Match User root' '  PasswordAuthentication yes' >> /etc/ssh/sshd_config",
    );
    const before = await ALPINE.must("sha256sum /etc/ssh/sshd_config");
    alpineId ||= await addServer("alpine-1", ALPINE, "root");
    const { view, log: text } = await runSetup(alpineId);
    // Without bash, BusyBox nc checked that the server reaches Nearzero (spec 32.14).
    expect(text).toContain(`This server reaches Nearzero at host.docker.internal:${LINK_PORT}.`);
    // The first run on this server: bash comes first, and there is no init system.
    expect(text).toContain("Installing bash first");
    expect(text).toContain("no init system");
    expect(view.run.state).toBe("failed");
    expect(view.run.failure?.message).toStartWith("Setup stopped at step 14 (Harden SSH)");
    expect(text).toContain(
      "SSH would still let root sign in without a key: a later part of the SSH configuration (often a Match block) sets PasswordAuthentication for root. The old configuration was kept.",
    );
    expect(await ALPINE.must("sha256sum /etc/ssh/sshd_config")).toBe(before);
    expect(
      (await ALPINE.must("grep -c 'Nearzero: begin' /etc/ssh/sshd_config || true")).trim(),
    ).toBe("0");
    // Without it, the run below goes through.
    await ALPINE.must("sed -i '/^Match User root$/,$d' /etc/ssh/sshd_config");
  }, 1_800_000);

  test("setup installs bash first and completes as root", async () => {
    const fresh = !alpineId;
    const id = alpineId || (await addServer("alpine-1", ALPINE, "root"));
    const { view, log: text } = await runSetup(id);
    if (view.run.state !== "succeeded")
      throw new Error(`${view.run.failure?.message}\n\n${text.slice(-4000)}`);
    // After the G3-02 run above, bash is there already; the server still has no init system.
    if (fresh) expect(text).toContain("Installing bash first");
    expect(text).toContain("no init system");
    const record = (await owner.get(`/servers/${id}`)).body.server;
    expect(record.readiness).toBe("ready");
    expect(
      (await ALPINE.must("docker inspect nearzero-router --format '{{.Config.User}}'")).trim(),
    ).toStartWith("0:");
    await deployNginx(id, "alpine-nginx");
    await eventually(
      "nginx on Alpine",
      async () => (await curl(ALPINE, "alpine-nginx.test.localhost")).includes("Welcome to nginx!"),
      60_000,
    );
    // R3-28: a server set up as root runs its tasks as root, in /root.
    const run = await runTask(id, "alpine-whoami", "id -un; pwd");
    if (run.status !== "succeeded") throw new Error(`${run.error}\n${run.log}`);
    expect(run.log.split("\n").slice(0, 2)).toEqual(["root", "/root"]);
  }, 1_800_000);
});

describe("(f) spec 32.28e: deleting a server removes Nearzero from it", () => {
  afterAll(async () => {
    // (d) sets the same machine up again, as it was before.
    await UBUNTU.exec("docker rm -fv nz1-mine >/dev/null 2>&1");
  }, 120_000);

  test("its runner stopped: Nearzero signs in over SSH and runs the uninstaller of its own version", async () => {
    const id = await addServer("cloud-3", UBUNTU, "ubuntu");
    const { view, log: text } = await runSetup(id);
    if (view.run.state !== "succeeded")
      throw new Error(`${view.run.failure?.message}\n\n${text.slice(-4000)}`);
    await personsContainer(UBUNTU);
    await UBUNTU.must("systemctl stop nearzero-runner");
    await eventually(
      "the runner to be offline",
      async () => !harness.services.runners.connection(id),
      60_000,
      1_000,
    );
    const started = await owner.request("DELETE", `/servers/${id}`);
    expect(started.status).toBe(202);
    expect(started.body.message).toBe(SETUP_MESSAGES.removalStartedEmpty);
    const removal = await removalOf(id);
    expect(removal).toMatchObject({
      state: "succeeded",
      message: "Server deleted",
      uninstall: { outcome: "removed", via: "ssh", commands: [] },
    });
    for (const line of [
      "Nearzero's containers, volumes, networks and images, and the build cache its builds made",
      "the ufw rule allowing 80/tcp",
      "the runner and its service, and Nearzero's folders and files",
    ]) {
      expect(removal.uninstall.removed).toContain(line);
    }
    expect((await owner.get(`/servers/${id}`)).status).toBe(404);
    await nothingOfNearzeroOn(UBUNTU);
  }, 1_800_000);

  test("a server neither its runner nor SSH reaches is deleted, and its result names the command", async () => {
    // Nothing listens on this port; setup signed in once and a runner joined, so Nearzero was
    // there.
    const id = await addServer("gone-1", UBUNTU, "root", freePort([UBUNTU.port, UBUNTU.otherPort]));
    await harness.test.db
      .updateTable("server")
      .set({ host_key_fingerprint: "SHA256:Zk0rbqH3s1Q6s3o8V5mJmQm2d2S0QjG4mS4nE3bVb8A" })
      .where("id", "=", id)
      .execute();
    await harness.test.db
      .insertInto("runner")
      .values({ server_id: id, credential_hash: "3".repeat(64) })
      .execute();
    expect((await owner.request("DELETE", `/servers/${id}`)).status).toBe(202);
    const removal = await removalOf(id);
    expect(removal).toMatchObject({
      state: "succeeded",
      message:
        "Server deleted. Couldn't reach gone-1 to remove Nearzero from it. To remove it later, run this on the server: curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash",
      uninstall: { outcome: "unreachable", via: null, removed: [], kept: [] },
    });
    expect((await owner.get(`/servers/${id}`)).status).toBe(404);
  }, 300_000);
});

/**
 * (d) Spec 32.25: a set-up server whose runner is older than Nearzero's is updated over SSH,
 * replacing only the runner. The older runner is this source built with an older VERSION, for
 * these tests only (the release build is unchanged); "upgrading Nearzero" is carrying the current
 * runners again, and the runner reconnecting is what Nearzero restarting does to it.
 */
describe("(d) spec 32.25: servers' runners update themselves after an upgrade", () => {
  const OLD = "0.9.0-e2e";
  /** A "new" runner that starts and never connects. */
  const SILENT = "9.9.9-e2e";
  /** Times from the database and from this process are compared with this much leeway. */
  const CLOCKS_MS = 1_000;
  const current = join(WORK, "runners");
  const older = join(WORK, "runners-older");
  const silent = join(WORK, "runners-silent");
  /** What setup writes that an update must leave alone (besides the router and the apps). */
  const SETUP_FILES = [
    "/etc/nearzero/runner.env",
    "/usr/local/lib/nearzero/runner-launch",
    "/etc/ssh/sshd_config",
  ];

  beforeAll(async () => {
    await buildRunnersAs(older, OLD);
    await writeSilentRunners(silent, SILENT);
  }, 900_000);

  afterAll(() => {
    carry(current, VERSION);
  });

  test("Ubuntu, systemd: an older runner connects to the upgraded Nearzero and is updated over SSH; only the runner changes, and the app answers every request", async () => {
    const hub = harness.services.runners;
    carry(older, OLD);
    const id = await addServer("cloud-2", UBUNTU, "ubuntu");
    const { view, log: text } = await runSetup(id);
    if (view.run.state !== "succeeded")
      throw new Error(`${view.run.failure?.message}\n\n${text.slice(-4000)}`);
    expect(await runnerVersionOn(UBUNTU)).toBe(`nearzero-runner ${OLD}`);
    expect(await runnerOf(id)).toMatchObject({ state: "online", version: OLD, outdated: false });
    await deployNginx(id, "steady");
    await eventually(
      "steady to answer through the router",
      async () => (await curl(UBUNTU, "steady.test.localhost")).includes("Welcome to nginx!"),
      60_000,
    );
    const late = await createApp(id, "late");
    const routerBefore = await routerId(UBUNTU);
    const appBefore = await serviceContainer(UBUNTU, ids.steady as string);
    const filesBefore = await UBUNTU.must(
      `sha256sum ${[...SETUP_FILES, "/etc/systemd/system/nearzero-runner.service"].join(" ")}`,
    );
    const runsBefore = await setupRuns(id);
    const stop = await requestLoop(UBUNTU, "steady.test.localhost");

    // Nearzero is upgraded: it carries this source's runner, and restarting drops every runner's
    // connection; the runner connects again and is found older.
    carry(current, VERSION);
    hub.disconnect(id);
    const deploymentId = await deployWhileUpdating(id, late);
    const update = await updateEnded(id, null);
    expect(update).toMatchObject({
      state: "succeeded",
      trigger: "connected",
      from_version: OLD,
      to_version: VERSION,
    });

    // The runner reports the new version; the old binary is kept beside it.
    expect(await runnerOf(id)).toMatchObject({
      state: "online",
      version: VERSION,
      outdated: false,
      update: null,
      canUpdate: false,
    });
    expect(await runnerVersionOn(UBUNTU)).toBe(`nearzero-runner ${VERSION}`);
    expect(await runnerVersionOn(UBUNTU, "/usr/local/bin/nearzero-runner.previous")).toBe(
      `nearzero-runner ${OLD}`,
    );
    expect((await UBUNTU.exec("test -e /usr/local/bin/nearzero-runner.new")).code).not.toBe(0);
    expect((await UBUNTU.must("systemctl is-active nearzero-runner")).trim()).toBe("active");
    expect(update.log).toContain("Signed in as ubuntu");
    expect(update.log).toContain(`The new runner connected (version ${VERSION}).`);

    // The deploy asked for during the update waited for it, then ran.
    const deployed = await deploymentEnded(deploymentId, "late");
    expect(deployed.status).toBe("active");
    expect(deployed.log).toContain(deployWaitsForRunnerUpdate("cloud-2", VERSION));
    expect(deployed.started_at?.getTime() ?? 0).toBeGreaterThanOrEqual(
      (update.finished_at?.getTime() ?? Number.POSITIVE_INFINITY) - CLOCKS_MS,
    );

    // The app answered every request, and the router and the app are the same containers.
    expectEveryRequestAnswered(await stop());
    expect(await routerId(UBUNTU)).toBe(routerBefore);
    expect(await serviceContainer(UBUNTU, ids.steady as string)).toBe(appBefore);

    // Nothing else of setup ran.
    expect(
      await UBUNTU.must(
        `sha256sum ${[...SETUP_FILES, "/etc/systemd/system/nearzero-runner.service"].join(" ")}`,
      ),
    ).toBe(filesBefore);
    expect(await setupRuns(id)).toBe(runsBefore);
    expect(update.log).not.toMatch(/\[\d+\/\d+\]/);
    for (const title of SETUP_STEPS) expect(update.log).not.toContain(title);

    // The audit trail: done by Nearzero, with the server and both versions.
    const audit = await harness.test.db
      .selectFrom("audit_event")
      .selectAll()
      .where("target_id", "=", id)
      .where("action", "like", "server.runner-update%")
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "server.runner-update-finished",
      actor_kind: "system",
      actor_label: "Nearzero",
    });
    expect(audit[0]?.details).toMatchObject({
      server: "cloud-2",
      from: OLD,
      to: VERSION,
      result: "updated",
    });
  }, 1_800_000);

  /** Puts the kept older runner back by hand and waits for it to connect. */
  async function olderAgain(host: TestServer, serverId: string, restart: string): Promise<void> {
    carry(older, OLD);
    await host.must(
      "cp -p /usr/local/bin/nearzero-runner.previous /usr/local/bin/nearzero-runner.e2e && mv -f /usr/local/bin/nearzero-runner.e2e /usr/local/bin/nearzero-runner",
    );
    await host.must(restart);
    await eventually(
      "the older runner to connect",
      async () => {
        const runner = await runnerOf(serverId);
        return runner.state === "online" && runner.version === OLD;
      },
      120_000,
      1_000,
    );
  }

  test("Ubuntu: a refused SSH login fails with setup's words and Update runner; the old runner keeps working, and Update runner then updates it", async () => {
    const hub = harness.services.runners;
    const id = ids["cloud-2"] as string;
    await olderAgain(UBUNTU, id, "systemctl restart nearzero-runner");
    const before = await lastUpdate(id);
    let failedId: string | null = null;
    await UBUNTU.must(
      "mv /home/ubuntu/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys.e2e-off",
    );
    try {
      carry(current, VERSION);
      hub.disconnect(id);
      const failed = await updateEnded(id, before, 180_000);
      failedId = failed.id;
      expect(failed).toMatchObject({
        state: "failed",
        trigger: "connected",
        failure_kind: "key_rejected",
        reason: SETUP_MESSAGES.keyRejected,
      });
      expect(await runnerOf(id)).toMatchObject({
        state: "online",
        version: OLD,
        outdated: true,
        canUpdate: true,
        update: {
          state: "failed",
          message: runnerUpdateFailedMessage(OLD, VERSION, SETUP_MESSAGES.keyRejected),
        },
      });
      // The old runner keeps working.
      expect(await runnerVersionOn(UBUNTU)).toBe(`nearzero-runner ${OLD}`);
      expect(await hub.command(id, "router.files", {})).toHaveProperty("files");
      expect(await curl(UBUNTU, "steady.test.localhost")).toContain("Welcome to nginx!");
    } finally {
      await UBUNTU.must(
        "mv /home/ubuntu/.ssh/authorized_keys.e2e-off /home/ubuntu/.ssh/authorized_keys",
      );
    }
    const pressed = await owner.post(`/servers/${id}/runner/update`, {});
    expect(pressed.status).toBe(202);
    const update = await updateEnded(id, failedId);
    expect(update).toMatchObject({ state: "succeeded", trigger: "manual", to_version: VERSION });
    expect(await runnerOf(id)).toMatchObject({ version: VERSION, update: null, canUpdate: false });
    expect(await runnerVersionOn(UBUNTU)).toBe(`nearzero-runner ${VERSION}`);
  }, 900_000);

  test("Ubuntu: a server busy with a deploy is updated only after the deploy", async () => {
    const id = ids["cloud-2"] as string;
    await olderAgain(UBUNTU, id, "systemctl restart nearzero-runner");
    const late = ids.late as string;
    await owner.patch(`/services/${late}/deploy-settings`, { stabilitySeconds: 45 });
    const started = await owner.post(`/services/${late}/deployments`, {});
    if (started.status !== 202) throw new Error(JSON.stringify(started.body));
    const deploymentId = started.body.deployment.id as string;
    await eventually(
      "the deploy to check that the new container stays up",
      async () =>
        (
          (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text as string
        ).includes("checking that it stays up"),
      300_000,
      1_000,
    );

    // Upgraded while the deploy runs: the update waits for it.
    const before = await lastUpdate(id);
    carry(current, VERSION);
    const pressed = await owner.post(`/servers/${id}/runner/update`, {});
    expect(pressed.status).toBe(202);
    const waiting = await eventually(
      "the update to wait for the deploy",
      async () => {
        const runner = await runnerOf(id);
        return runner.update?.state === "waiting" && runner.update.waitingFor === "work"
          ? runner
          : null;
      },
      60_000,
      500,
    );
    expect(waiting.update.message).toBe(runnerUpdateWaitingMessage(VERSION, "work"));
    expect(await runnerVersionOn(UBUNTU)).toBe(`nearzero-runner ${OLD}`);

    const deployed = await deploymentEnded(deploymentId, "late-slow");
    expect(deployed.status).toBe("active");
    const update = await updateEnded(id, before);
    expect(update.state).toBe("succeeded");
    expect(update.started_at?.getTime() ?? 0).toBeGreaterThanOrEqual(
      (deployed.finished_at?.getTime() ?? Number.POSITIVE_INFINITY) - CLOCKS_MS,
    );
    expect(await runnerOf(id)).toMatchObject({ version: VERSION, update: null });
    await owner.patch(`/services/${late}/deploy-settings`, { stabilitySeconds: 3 });
  }, 900_000);

  test("Alpine, no init: a server that was off during the upgrade is updated when it is back; only the runner changes, and the app answers every request", async () => {
    const hub = harness.services.runners;
    const id = ids["alpine-1"] as string;
    carry(older, OLD);
    const { view, log: text } = await runSetup(id);
    if (view.run.state !== "succeeded")
      throw new Error(`${view.run.failure?.message}\n\n${text.slice(-4000)}`);
    expect(text).toContain("no init system");
    await eventually(
      "the older runner to connect",
      async () => (await runnerOf(id)).version === OLD,
      120_000,
      1_000,
    );
    await eventually(
      "alpine-nginx to answer",
      async () => (await curl(ALPINE, "alpine-nginx.test.localhost")).includes("Welcome to nginx!"),
      60_000,
    );
    const late = await createApp(id, "alpine-late");
    const routerBefore = await routerId(ALPINE);
    const appBefore = await serviceContainer(ALPINE, ids["alpine-nginx"] as string);
    const filesBefore = await ALPINE.must(`sha256sum ${SETUP_FILES.join(" ")}`);
    const runsBefore = await setupRuns(id);
    const updatesBefore = (await updatesOf(id)).length;
    const before = await lastUpdate(id);
    const stop = await requestLoop(ALPINE, "alpine-nginx.test.localhost");

    // Off: its runner stops (the apps keep running in Docker).
    await ALPINE.must("kill $(cat /run/nearzero-runner.pid)");
    await eventually("the runner to go", async () => !hub.isOnline(id), 60_000);
    // Nearzero is upgraded meanwhile: nothing can reach this server's runner.
    carry(current, VERSION);
    await Bun.sleep(3_000);
    expect(await updatesOf(id)).toHaveLength(updatesBefore);

    // Back: the runner starts as setup starts it without an init system.
    await $`docker exec -d ${ALPINE.name} sh -c ${"setsid nohup /usr/local/lib/nearzero/runner-launch >>/var/log/nearzero-runner.log 2>&1 </dev/null & echo $! > /run/nearzero-runner.pid"}`.quiet();
    const deploymentId = await deployWhileUpdating(id, late);
    const update = await updateEnded(id, before);
    expect(update).toMatchObject({
      state: "succeeded",
      trigger: "connected",
      from_version: OLD,
      to_version: VERSION,
    });
    expect(update.log).toContain("no init system");
    expect(await runnerOf(id)).toMatchObject({ state: "online", version: VERSION, update: null });
    expect(await runnerVersionOn(ALPINE)).toBe(`nearzero-runner ${VERSION}`);
    expect(await runnerVersionOn(ALPINE, "/usr/local/bin/nearzero-runner.previous")).toBe(
      `nearzero-runner ${OLD}`,
    );
    // One runner runs, the one in the pid file.
    const pid = (await ALPINE.must("cat /run/nearzero-runner.pid")).trim();
    expect((await ALPINE.exec(`kill -0 ${pid}`)).code).toBe(0);
    expect(await runnerProcesses(ALPINE)).toBe(1);

    const deployed = await deploymentEnded(deploymentId, "alpine-late");
    expect(deployed.status).toBe("active");
    expect(deployed.log).toContain(deployWaitsForRunnerUpdate("alpine-1", VERSION));
    expect(deployed.started_at?.getTime() ?? 0).toBeGreaterThanOrEqual(
      (update.finished_at?.getTime() ?? Number.POSITIVE_INFINITY) - CLOCKS_MS,
    );

    expectEveryRequestAnswered(await stop());
    expect(await routerId(ALPINE)).toBe(routerBefore);
    expect(await serviceContainer(ALPINE, ids["alpine-nginx"] as string)).toBe(appBefore);
    expect(await ALPINE.must(`sha256sum ${SETUP_FILES.join(" ")}`)).toBe(filesBefore);
    expect(await setupRuns(id)).toBe(runsBefore);
    for (const title of SETUP_STEPS) expect(update.log).not.toContain(title);
  }, 1_800_000);

  test("Alpine: a new runner that never connects: the old one is put back after 2 minutes and keeps working", async () => {
    const hub = harness.services.runners;
    const id = ids["alpine-1"] as string;
    const routerBefore = await routerId(ALPINE);
    const before = await lastUpdate(id);
    const stop = await requestLoop(ALPINE, "alpine-nginx.test.localhost");
    carry(silent, SILENT);
    try {
      const pressed = await owner.post(`/servers/${id}/runner/update`, {});
      expect(pressed.status).toBe(202);
      const update = await updateEnded(id, before, 600_000);
      expect(update).toMatchObject({
        state: "failed",
        failure_kind: "never_connected",
        reason: RUNNER_UPDATE_MESSAGES.neverConnected,
        from_version: VERSION,
        to_version: SILENT,
      });
      expect(update.log).toContain(`The new runner says: nearzero-runner ${SILENT}.`);
      expect(
        (update.finished_at?.getTime() ?? 0) - (update.switched_at?.getTime() ?? 0),
      ).toBeGreaterThanOrEqual(120_000);
      expect(await runnerOf(id)).toMatchObject({
        state: "online",
        version: VERSION,
        outdated: true,
        canUpdate: true,
        update: {
          state: "failed",
          message: runnerUpdateFailedMessage(
            VERSION,
            SILENT,
            RUNNER_UPDATE_MESSAGES.neverConnected,
          ),
        },
      });
      // The old runner is back in its place, running, and keeps working.
      expect(await runnerVersionOn(ALPINE)).toBe(`nearzero-runner ${VERSION}`);
      expect((await ALPINE.exec("test -e /usr/local/bin/nearzero-runner.previous")).code).not.toBe(
        0,
      );
      expect((await ALPINE.exec("test -e /usr/local/bin/nearzero-runner.new")).code).not.toBe(0);
      expect(await runnerProcesses(ALPINE)).toBe(1);
      expect(await hub.command(id, "router.files", {})).toHaveProperty("files");
      expectEveryRequestAnswered(await stop());
      expect(await routerId(ALPINE)).toBe(routerBefore);
    } finally {
      carry(current, VERSION);
    }
    // Nearzero no longer carries a newer runner: nothing is said about the failed update.
    expect(await runnerOf(id)).toMatchObject({ outdated: false, update: null, canUpdate: false });
  }, 900_000);
});

/**
 * (e) Spec 32.25, a rehearsal of the owner's server: set up, running the 1.0.0-dev runner on
 * Docker 29 with the containerd image store, where Railpack deploys fail with "The build didn't
 * leave an image named nearzero/…" (the runner bug 32.22 fixed). The runner is the real one,
 * built from this repository's v1.0.0-dev tag as that tag's Dockerfile builds it (tag-runner.ts,
 * cached in NZ1_E2E_TAG_RUNNERS or e2e/.work/tag-runners). Until the upgrade Nearzero carries the
 * tag's runner, as Nearzero 1.0.0-dev did; upgrading it is carrying this source's runner, VERSION,
 * which is newer. To run it alone:
 *
 *   bun run --cwd e2e test:server-setup -t "owner rehearsal"
 */
describe("(e) owner rehearsal (spec 32.25): the 1.0.0-dev runner on Docker 29 is updated by itself, and Railpack deploys work again", () => {
  const TAG = "v1.0.0-dev";
  const TAG_VERSION = "1.0.0-dev";
  const OWNER = new TestServer(e2eName("nz1-m6-ubuntu-e"), UBUNTU.image, true);
  const tagRunners = join(
    resolve(process.env.NZ1_E2E_TAG_RUNNERS ?? join(ROOT, "e2e", ".work", "tag-runners")),
    TAG,
  );
  const tagBinary = join(tagRunners, `nearzero-runner-linux-${ARCH}`);
  const current = join(WORK, "runners");
  const APP_TEXT = "hello from the owner's app";
  let tagSha = "";
  let serverId = "";
  let appId = "";

  beforeAll(async () => {
    const built =
      await $`bun ${join(import.meta.dir, "tag-runner.ts")} ${TAG} ${ARCH} glibc ${tagRunners}`
        .cwd(ROOT)
        .nothrow()
        .quiet();
    if (built.exitCode !== 0) {
      throw new Error(`Building ${TAG}'s runner failed:\n${built.stdout}${built.stderr}`);
    }
    tagSha = new Bun.CryptoHasher("sha256")
      .update(await Bun.file(tagBinary).arrayBuffer())
      .digest("hex");
    await OWNER.start();
    const key = await harness.test.db
      .selectFrom("ssh_key")
      .select("public_key")
      .where("id", "=", keyId)
      .executeTakeFirstOrThrow();
    await OWNER.write("/home/ubuntu/.ssh/authorized_keys", `${key.public_key}\n`, "ubuntu");
  }, 900_000);

  afterAll(async () => {
    carry(current, VERSION);
    await OWNER.exec("journalctl -u nearzero-runner --no-pager")
      .then((result) => log(`${OWNER.name}-runner`, result.out))
      .catch(() => {});
    if (KEEP) {
      console.log(`Kept ${OWNER.name}; remove it with: docker rm -fv ${OWNER.name}`);
      return;
    }
    await OWNER.remove();
  }, 300_000);

  test("the owner's server: set up on Docker 29 with the containerd image store, running the 1.0.0-dev runner built from the v1.0.0-dev tag", async () => {
    carry(current, VERSION);
    serverId = await addServer("owner-1", OWNER, "ubuntu");
    const { view, log: text } = await runSetup(serverId);
    if (view.run.state !== "succeeded")
      throw new Error(`${view.run.failure?.message}\n\n${text.slice(-4000)}`);
    expect((await OWNER.must("docker version --format '{{.Server.Version}}'")).trim()).toStartWith(
      "29.",
    );
    expect(await OWNER.must("docker info --format '{{json .DriverStatus}}'")).toContain(
      "io.containerd.snapshotter.v1",
    );

    // Nearzero as it was before the upgrade: 1.0.0-dev, carrying the tag's runner.
    carry(tagRunners, TAG_VERSION);
    // The tag's runner, put where setup puts the runner and restarted as setup restarts it.
    const before = Date.now();
    await $`docker cp ${tagBinary} ${OWNER.name}:/tmp/nearzero-runner.tag`.quiet();
    await OWNER.must(
      "install -m 0755 /tmp/nearzero-runner.tag /usr/local/bin/nearzero-runner.tag && mv -f /usr/local/bin/nearzero-runner.tag /usr/local/bin/nearzero-runner && rm -f /tmp/nearzero-runner.tag && systemctl restart nearzero-runner",
    );
    const connected = await eventually(
      "the 1.0.0-dev runner to connect",
      async () => {
        const connection = hub().connection(serverId);
        return connection && connection.connectedAt > before ? connection : null;
      },
      120_000,
      500,
    );
    expect(connected).toMatchObject({ runnerVersion: TAG_VERSION, protocol: 1 });
    expect((await OWNER.must("sha256sum /usr/local/bin/nearzero-runner")).split(" ")[0]).toBe(
      tagSha,
    );
    expect(await runnerVersionOn(OWNER)).toBe(`nearzero-runner ${TAG_VERSION}`);
    // Nearzero still carries 1.0.0-dev here: nothing updates it yet.
    await Bun.sleep(2_000);
    expect(await updatesOf(serverId)).toEqual([]);
  }, 1_800_000);

  test("a Railpack deploy fails as on the owner's server: \"The build didn't leave an image named nearzero/…\"", async () => {
    const project = await owner.post("/projects", { name: "owner-app-project" });
    if (project.status !== 201) throw new Error(JSON.stringify(project.body));
    const created = await owner.post(`/environments/${project.body.environmentId}/services`, {
      kind: "application",
      name: "owner-app",
      serverId,
      settings: { servicePort: 3000 },
    });
    if (created.status !== 201) throw new Error(JSON.stringify(created.body));
    appId = created.body.service.id as string;
    ids["owner-app"] = appId;
    await owner.patch(`/services/${appId}/deploy-settings`, { stabilitySeconds: 3 });

    // A small Node app on a known framework (Hono) without a Dockerfile: the automatic builder
    // picks Railpack.
    const folder = join(WORK, "owner-app");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "package.json"),
      `${JSON.stringify(
        {
          name: "owner-app",
          version: "1.0.0",
          private: true,
          scripts: { start: "node server.js" },
          dependencies: { hono: "4.6.14" },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      join(folder, "server.js"),
      `const http = require("node:http");\nhttp\n  .createServer((request, response) => {\n    response.writeHead(200, { "content-type": "text/plain" });\n    response.end(${JSON.stringify(`${APP_TEXT}\n`)});\n  })\n  .listen(Number(process.env.PORT) || 3000, "0.0.0.0");\n`,
    );
    await $`cd ${folder} && zip -qr ../owner-app.zip .`.quiet();
    const zip = new Uint8Array(await Bun.file(join(WORK, "owner-app.zip")).arrayBuffer());
    const uploaded = await owner.request("POST", `/services/${appId}/source/upload?deploy=1`, zip, {
      "content-type": "application/zip",
    });
    expect(uploaded.status).toBe(201);
    const done = await deploymentEnded(
      uploaded.body.deployment.id,
      `owner-app-${TAG_VERSION}`,
      1_700_000,
    );
    // The builder is recorded only for a build that finished; the log says which one ran.
    expect(done.log).toContain("Automatic build: using railpack (detected Hono)");
    expect(done.status).toBe("failed");
    expect(done.log).toContain("The build didn't leave an image named nearzero/");
    expect(hub().connection(serverId)?.runnerVersion).toBe(TAG_VERSION);
  }, 1_800_000);

  test("Nearzero is upgraded: the runner is updated by itself (not with Update runner) and reports the new version", async () => {
    carry(current, VERSION);
    // Restarting Nearzero drops every runner's connection; this one connects again, older.
    hub().disconnect(serverId);
    const update = await updateEnded(serverId, null);
    expect(update).toMatchObject({
      state: "succeeded",
      trigger: "connected",
      requested_by: null,
      from_version: TAG_VERSION,
      to_version: VERSION,
    });
    expect(hub().connection(serverId)).toMatchObject({ runnerVersion: VERSION, protocol: 1 });
    expect(await runnerOf(serverId)).toMatchObject({
      state: "online",
      version: VERSION,
      outdated: false,
      update: null,
    });
    expect(await runnerVersionOn(OWNER)).toBe(`nearzero-runner ${VERSION}`);
    // The 1.0.0-dev runner is kept beside it.
    expect(
      (await OWNER.must("sha256sum /usr/local/bin/nearzero-runner.previous")).split(" ")[0],
    ).toBe(tagSha);
  }, 900_000);

  test("the same app deploys again with Railpack and serves", async () => {
    const started = await owner.post(`/services/${appId}/deployments`, {});
    if (started.status !== 202) throw new Error(JSON.stringify(started.body));
    const done = await deploymentEnded(
      started.body.deployment.id,
      `owner-app-${VERSION}`,
      1_700_000,
    );
    if (done.status !== "active") throw new Error(done.log.slice(-4000));
    expect(done.log).toContain("Automatic build: using railpack (detected Hono)");
    expect(done.builder).toBe("railpack");
    expect(done.log).not.toContain("The build didn't leave an image named");
    const page = await eventually(
      "the owner's app to answer through the router",
      async () => {
        const body = await curl(OWNER, "owner-app.test.localhost");
        return body.includes(APP_TEXT) ? body : null;
      },
      120_000,
    );
    expect(page).toContain(APP_TEXT);
  }, 1_800_000);
});

function hub() {
  return harness.services.runners;
}

// ---- Helpers of (d) and (e), spec 32.25

/** What this Nearzero carries: the runners in this folder, which are this version. */
function carry(directory: string, version: string): void {
  configureServerSetup(harness.services, {
    runnerBinariesDirectory: directory,
    runnerBinariesVersion: version,
  });
}

async function runnerOf(serverId: string) {
  return (await owner.get(`/servers/${serverId}`)).body.server.runner;
}

async function updatesOf(serverId: string) {
  return harness.test.db
    .selectFrom("runner_update")
    .selectAll()
    .where("server_id", "=", serverId)
    .orderBy("created_at", "desc")
    .execute();
}

async function setupRuns(serverId: string): Promise<number> {
  const rows = await harness.test.db
    .selectFrom("server_setup_run")
    .select("id")
    .where("server_id", "=", serverId)
    .execute();
  return rows.length;
}

/** The server's newest update so far, so the next one can be told from it. */
async function lastUpdate(serverId: string): Promise<string | null> {
  return (await updatesOf(serverId))[0]?.id ?? null;
}

/** Waits for an update newer than `previous` to end, keeps its log, and answers it. */
async function updateEnded(serverId: string, previous: string | null, timeoutMs = 300_000) {
  const row = await eventually(
    "the runner update to end",
    async () => {
      const [latest] = await updatesOf(serverId);
      // The new runner connecting can end the update before the update job has saved its log
      // (it saves it last), so the log is waited for too.
      return latest &&
        latest.id !== previous &&
        ["succeeded", "failed"].includes(latest.state) &&
        latest.log
        ? latest
        : null;
    },
    timeoutMs,
    1_000,
  );
  await log(`runner-update-${row.id.slice(0, 8)}`, row.log);
  return row;
}

async function runnerVersionOn(host: TestServer, file = "/usr/local/bin/nearzero-runner") {
  return (await host.must(`${file} version`)).trim();
}

async function routerId(host: TestServer): Promise<string> {
  return (await host.must("docker inspect nearzero-router --format '{{.Id}}'")).trim();
}

async function serviceContainer(host: TestServer, serviceId: string): Promise<string> {
  return (
    await host.must(`docker ps --filter label=dev.nearzero.service=${serviceId} --format '{{.ID}}'`)
  ).trim();
}

/** An nginx app on the server, created but not deployed. */
async function createApp(serverId: string, name: string): Promise<string> {
  const project = await owner.post("/projects", { name: `${name}-project` });
  if (project.status !== 201) throw new Error(JSON.stringify(project.body));
  const created = await owner.post(`/environments/${project.body.environmentId}/services`, {
    kind: "application",
    name,
    serverId,
    settings: { image: "nginx:alpine", servicePort: 80 },
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  ids[name] = created.body.service.id;
  await owner.patch(`/services/${ids[name]}/deploy-settings`, { stabilitySeconds: 3 });
  return created.body.service.id as string;
}

async function deploymentEnded(deploymentId: string, name: string, timeoutMs = 600_000) {
  const done = await eventually(
    `the ${name} deployment`,
    async () => {
      const view = (await owner.get(`/deployments/${deploymentId}`)).body.deployment;
      return ["queued", "building"].includes(view.status) ? null : view;
    },
    timeoutMs,
    2_000,
  );
  const text = (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text as string;
  await log(`deploy-${name}-${deploymentId.slice(0, 8)}`, text);
  const row = await harness.test.db
    .selectFrom("deployment")
    .select(["started_at", "finished_at"])
    .where("id", "=", deploymentId)
    .executeTakeFirstOrThrow();
  return {
    status: done.status as string,
    builder: done.builder as string | null,
    log: text,
    ...row,
  };
}

/**
 * Once the server's runner update runs, starts a deploy of the service (spec 32.25 "Work
 * started during an update waits for the new runner and then runs"); answers the deployment.
 */
async function deployWhileUpdating(serverId: string, serviceId: string): Promise<string> {
  const running = await eventually(
    "the runner update to run",
    async () => {
      const runner = await runnerOf(serverId);
      return runner.update?.state === "running" ? runner : null;
    },
    300_000,
    100,
  );
  const started = await owner.post(`/services/${serviceId}/deployments`, {});
  if (started.status !== 202) throw new Error(JSON.stringify(started.body));
  // Asked for while the runner was being replaced, which the card and the Overview said.
  expect((await updatesOf(serverId))[0]?.state).toBe("running");
  expect(running.update.message).toBe(runnerUpdatingMessage(VERSION));
  expect(running.canUpdate).toBe(false);
  return started.body.deployment.id as string;
}

/**
 * Asks the app for its page from the server itself every 0.2 seconds until stopped; the stop
 * answers every request's HTTP status.
 */
async function requestLoop(host: TestServer, hostname: string) {
  await host.must("rm -f /tmp/nz-loop.log /tmp/nz-loop.stop /tmp/nz-loop.done");
  const loop = `while [ ! -e /tmp/nz-loop.stop ]; do curl -s -o /dev/null -m 5 -w '%{http_code}\\n' -H 'Host: ${hostname}' http://127.0.0.1/ >> /tmp/nz-loop.log; sleep 0.2; done; touch /tmp/nz-loop.done`;
  await $`docker exec -d ${host.name} sh -c ${loop}`.quiet();
  await eventually(
    "the request loop to start",
    async () => (await host.exec("test -s /tmp/nz-loop.log")).code === 0,
    30_000,
  );
  return async (): Promise<string[]> => {
    await host.must("touch /tmp/nz-loop.stop");
    await eventually(
      "the request loop to stop",
      async () => (await host.exec("test -e /tmp/nz-loop.done")).code === 0,
      30_000,
    );
    return (await host.must("cat /tmp/nz-loop.log")).trim().split("\n");
  };
}

function expectEveryRequestAnswered(codes: string[]): void {
  expect(codes.length).toBeGreaterThan(20);
  expect(codes.filter((code) => code !== "200")).toEqual([]);
}

/** How many runner processes run on the server, the real one or the never-connecting one. */
async function runnerProcesses(host: TestServer): Promise<number> {
  // The path is in a variable so this command's own line doesn't match.
  const listed = await host.must(
    'b=/usr/local/bin/nearzero-runner; for d in /proc/[0-9]*; do c=$(tr \'\\000\' \' \' < $d/cmdline 2>/dev/null); case "$c" in *"$b run"*) echo "$c" ;; esac; done',
  );
  return listed.split("\n").filter((line) => line.trim() !== "").length;
}

/**
 * Spec 32.25: this source's runners reporting another version, for these tests only
 * (versioned-runner.ts). The release build is unchanged.
 */
async function buildRunnersAs(dir: string, version: string): Promise<void> {
  const built =
    await $`bun ${join(import.meta.dir, "versioned-runner.ts")} ${dir} ${version} ${ARCH}`
      .cwd(ROOT)
      .nothrow()
      .quiet();
  if (built.exitCode !== 0) {
    throw new Error(`Building the ${version} runners failed:\n${built.stdout}${built.stderr}`);
  }
}

/** A "runner" that says its version and otherwise just sleeps: it never connects. */
async function writeSilentRunners(dir: string, version: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const text = `#!/bin/sh\ncase "$1" in\n  version) echo "nearzero-runner ${version}" ;;\n  *) while :; do sleep 5; done ;;\nesac\n`;
  const sums: string[] = [];
  for (const file of [
    "nearzero-runner-linux-x64",
    "nearzero-runner-linux-x64-musl",
    "nearzero-runner-linux-arm64",
    "nearzero-runner-linux-arm64-musl",
  ]) {
    await Bun.write(join(dir, file), text);
    sums.push(`${new Bun.CryptoHasher("sha256").update(text).digest("hex")}  ${file}`);
  }
  await Bun.write(join(dir, "SHA256SUMS"), `${sums.join("\n")}\n`);
}
