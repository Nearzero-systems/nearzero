import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { VERSION } from "@nearzero/shared";
import { $ } from "bun";
import {
  ensureLocalImage,
  HOST,
  inHost,
  mustInHost,
  PLATFORM,
  plain,
  pushToHostRegistry,
  REGISTRY_IMAGE,
  removeHost,
  startHost,
  TerminalSession,
} from "../install/host.ts";
import { eventually } from "../runner/dind.ts";

/**
 * One uninstall removes everything (spec 32.10), against Docker-in-Docker machines:
 *
 *   until mkdir /tmp/nearzero-next-dind.lock 2>/dev/null; do sleep 10; done
 *   bun run --cwd e2e test:uninstall; rmdir /tmp/nearzero-next-dind.lock
 *
 * (NZ1_E2E_PREBUILT=1 tests an image built from this checkout just before; NZ1_E2E_KEEP=1 keeps
 * both machines.) The Nearzero host is a Docker-in-Docker container running the real install.sh;
 * the server is the setup suite's Alpine image (SSH as root, Docker inside), on a network the
 * two share. In order:
 * 1. The server carries stand-in 0.1.x leftovers (containers named as 0.1.x's, its router holding
 *    port 80, a Swarm with a service in its stack) beside the person's own container, volume and
 *    image. Setup stops at step 3 naming 0.1.x and removes nothing; "Remove 0.1.x from this
 *    server" (POST /servers/:id/setup/remove-legacy) removes it and setup finishes.
 * 2. An app with a volume and a Postgres database are deployed on the host and on the server, and
 *    both carry build cache records: one of the person's, made first, and one of Nearzero's (as
 *    the runner records its builds' records). Both also carry a buildpacks cache that pack named
 *    itself for a Nearzero image, as builds before 32.24 left, and one of the person's own.
 * 3. `uninstall.sh --yes` on the host: it removes Nearzero from the server first (its runner's
 *    `server.uninstall`) and waits, then from the host.
 * 4. On both: `docker ps -a`, `docker volume ls`, `docker network ls`, the images, the build cache
 *    and the folders show nothing of Nearzero's, and the person's things are all there.
 * 5. A fresh install on the host succeeds with no manual step.
 * Then what spec 32.23b adds, each on these real machines:
 * - the server has a firewall of its own (iptables, with its own rule for port 80) before setup:
 *   setup writes down only the rules it adds (443/tcp and 443/udp) and the Docker CLI plugins
 *   it installs, and the runner's teardown removes exactly those, Setup's SSH configuration
 *   backup, Nearzero's Docker daemon log and /var/lib/nearzero; Docker and its group stay;
 * - 0.1.x's leftovers include a volume no container uses and an /opt/nearzero without .env, and
 *   both go, while the person's unused volume stays;
 * - with the control plane and its database stopped, `uninstall.sh --yes` on the host reads the
 *   servers from the database (starting it alone) and names each with the command to run there;
 *   on the server, whose setup stopped early, that command removes /var/lib/nearzero, and the
 *   runner a 32.25 update kept or left half-way (`nearzero-runner.previous` and `.new`);
 * - the server joins a Swarm (a docker:29-dind manager) running 0.1.x's service: while a
 *   service of the person's runs there it stays in the Swarm; then it leaves it, and only then
 *   docker_gwbridge goes. The manager, its other server gone, leaves the Swarm in its turn.
 * Logs go to e2e/.work/uninstall-…/.
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const WORK = join(ROOT, "e2e", ".work", `uninstall-${Date.now().toString(36)}`);
const IMAGE = process.env.NZ1_E2E_IMAGE ?? "nz1-nearzero:e2e-uninstall";
const HOST_IMAGE = `localhost:5000/nz1/nearzero:${VERSION}`;
const NETWORK = "nz1-e2e-uninstall-net";
const SERVER = "nz1-e2e-uninstall-server";
const SERVER_IMAGE = "nz1-e2e-uninstall-alpine:test";
const PERSON_IMAGE = "alpine:3.22";
const OWNER = "owner@nz1-e2e.example.com";
const KEEP = process.env.NZ1_E2E_KEEP === "1";
const LABEL = "dev.nearzero.edition=1";
const LEGACY_CONTAINERS = ["nearzero-traefik", "nearzero-postgres", "nearzero-api"];
const JAR = "/root/nz1/cookies";
const MANAGER = "nz1-e2e-uninstall-manager";
const MANAGER_IMAGE = "docker:29-dind";
const COMMAND = "curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash";
/** pack 0.40's name for a cache of nearzero/<app>:<deployment>, as builds before 32.24 left. */
const PACK_OURS = "pack-cache-nearzero_web-old-k3x9q2_1a2b3c4d-0123456789ab.launch";
/** The app it was for, built from source there (the runner's folder for it says so, 32.28f). */
const PACK_APP = "web-old-k3x9q2";
/** Named like Nearzero's, for an app Nearzero never ran there: it stays, listed as kept (32.28f). */
const PACK_UNKNOWN = "pack-cache-nearzero_web-gone-q1w2e3_1a2b3c4d-0123456789ab.launch";
/** pack's name for a cache of the person's own image, nz1-mine:latest. */
const PACK_THEIRS = "pack-cache-nz1-mine_latest-0123456789ab.launch";

let hostIp = "";
let serverIp = "";
let password = "";
let serverId = "";
const cache = {
  host: { person: [] as string[], ours: [] as string[] },
  server: { person: [] as string[], ours: [] as string[] },
};

async function log(name: string, text: string): Promise<void> {
  await writeFile(join(WORK, `${name}.log`), text);
}

async function onServer(command: string, stdin?: string): Promise<{ code: number; out: string }> {
  const child = Bun.spawn(["docker", "exec", "-i", SERVER, "sh", "-c", command], {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out: plain(out + err) };
}

async function mustOnServer(command: string, stdin?: string): Promise<string> {
  const result = await onServer(command, stdin);
  if (result.code !== 0)
    throw new Error(`"${command}" failed on ${SERVER} (${result.code}):\n${result.out}`);
  return result.out;
}

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

/** The console's API on the host, signed in as the owner (a cookie jar inside the host). */
async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const result = await inHost(
    `curl -sS -c ${JAR} -b ${JAR} -X ${method} ${body === undefined ? "" : "-H 'content-type: application/json' --data @-"} -w '\\n%{http_code}' http://127.0.0.1:4321/api/v1${path}`,
    body === undefined ? {} : { stdin: JSON.stringify(body) },
  );
  const all = result.out.trimEnd().split("\n");
  const status = Number(all.pop());
  const text = all.join("\n");
  return { status, body: (text ? JSON.parse(text) : {}) as T };
}

async function must<T = Record<string, unknown>>(method: string, path: string, body?: unknown) {
  const reply = await api<T>(method, path, body);
  if (reply.status >= 400) {
    throw new Error(`${method} ${path} → ${reply.status}: ${JSON.stringify(reply.body)}`);
  }
  return reply.body;
}

/** The ids of the build cache records Docker holds, read from its API. */
async function cacheIds(run: (command: string) => Promise<string>): Promise<string[]> {
  return lines(
    await run(
      "curl -sS --unix-socket /var/run/docker.sock 'http://localhost/system/df?type=build-cache' | jq -r '(.BuildCache // [])[].ID'",
    ),
  );
}

/** Builds a one-step image with BuildKit and answers the cache records it made. */
async function buildMaking(
  run: (command: string) => Promise<string>,
  tag: string,
  text: string,
): Promise<string[]> {
  const before = new Set(await cacheIds(run));
  await run(
    `printf 'FROM ${PERSON_IMAGE}\\nRUN echo ${text} > /made-by\\n' | DOCKER_BUILDKIT=1 docker build -q -t ${tag} - >/dev/null`,
  );
  return (await cacheIds(run)).filter((id) => !before.has(id));
}

/** Loads an image of this machine's Docker into the server's. */
async function loadIntoServer(image: string): Promise<void> {
  await ensureLocalImage(image);
  const save = Bun.spawn(["docker", "save", image], { stdout: "pipe", stderr: "pipe" });
  const load = Bun.spawn(["docker", "exec", "-i", SERVER, "docker", "load", "-q"], {
    stdin: save.stdout,
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await load.exited) !== 0 || (await save.exited) !== 0) {
    throw new Error(
      `Loading ${image} into ${SERVER} failed: ${await new Response(load.stderr).text()}`,
    );
  }
}

async function install(name: string): Promise<string> {
  const result = await inHost("cat /root/nz1/install.sh | bash", {
    env: { NEARZERO_ADMIN_EMAIL: OWNER, NEARZERO_IMAGE: HOST_IMAGE, NEARZERO_PUBLIC_IP: hostIp },
  });
  await log(name, result.out);
  if (result.code !== 0) throw new Error(`The install failed (${result.code}):\n${result.out}`);
  const found = /Password\s+([A-Za-z0-9]{24}) \(shown once/.exec(result.out)?.[1];
  if (!found) throw new Error(`The install printed no password:\n${result.out}`);
  return found;
}

interface SetupRun {
  state: string;
  step: number | null;
  failure: {
    kind: string;
    message: string;
    legacy?: { names: string[]; lines: string[] } | null;
  } | null;
}

async function setupFinished(): Promise<SetupRun> {
  return eventually(
    "setup to finish",
    async () => {
      const view = await must<{ setup: { run: SetupRun | null } }>(
        "GET",
        `/servers/${serverId}/setup`,
      );
      const run = view.setup.run;
      return run && run.state !== "running" ? run : null;
    },
    30 * 60_000,
    3000,
  );
}

async function setupLog(name: string): Promise<void> {
  const reply = await api<{ text: string }>("GET", `/servers/${serverId}/setup/log`);
  await log(name, reply.body.text ?? JSON.stringify(reply.body));
}

async function deploy(
  environmentId: string,
  name: string,
  body: Record<string, unknown>,
  onHost = false,
) {
  const created = await must<{ service: { id: string } }>(
    "POST",
    `/environments/${environmentId}/services`,
    { name, ...body },
  );
  const id = created.service.id;
  if (onHost) {
    // A service from before spec 32.21, when new services could still go on the host: the API
    // refuses that now, so it is moved there directly in Nearzero's database.
    await mustInHost(
      `docker exec nearzero1-postgres psql -q -U nearzero -d nearzero -c "update service set server_id = null where id = '${id}'"`,
    );
  }
  if (body.kind === "application") {
    await must("PATCH", `/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
    await must("PUT", `/services/${id}/mounts`, {
      mounts: [
        {
          type: "volume",
          id: `m${name.replace(/[^a-z0-9]/g, "")}`,
          name: "html",
          containerPath: "/usr/share/nginx/html",
        },
      ],
    });
  }
  const started = await must<{ deployment: { id: string } }>(
    "POST",
    `/services/${id}/deployments`,
    {},
  );
  const done = await eventually(
    `${name} to deploy`,
    async () => {
      const view = await must<{ deployment: { status: string } }>(
        "GET",
        `/deployments/${started.deployment.id}`,
      );
      return ["queued", "building"].includes(view.deployment.status) ? null : view.deployment;
    },
    20 * 60_000,
    3000,
  );
  const text = await api<{ text: string }>(
    "GET",
    `/deployments/${started.deployment.id}/log?lines=all`,
  );
  await log(`deploy-${name}`, text.body.text ?? "");
  expect(done.status).toBe("active");
}

beforeAll(async () => {
  await mkdir(WORK, { recursive: true });
  if (process.env.NZ1_E2E_PREBUILT !== "1") {
    await $`docker build --platform ${PLATFORM} -t ${IMAGE} ${ROOT}`.quiet();
  }
  await $`docker rm --force --volumes ${SERVER} ${MANAGER}`.quiet().nothrow();
  await $`docker network rm ${NETWORK}`.quiet().nothrow();
  await $`docker network create --label nz1-e2e=true ${NETWORK}`.quiet();

  // The Nearzero host.
  await startHost();
  await $`docker network connect ${NETWORK} ${HOST}`.quiet();
  hostIp = (
    await $`docker inspect --format ${`{{(index .NetworkSettings.Networks "${NETWORK}").IPAddress}}`} ${HOST}`.text()
  ).trim();
  await mustInHost("apk add --no-cache -q bash curl util-linux-misc openssl jq >/dev/null");
  await mustInHost(
    `docker run -d --name nz1-registry --restart always -p 127.0.0.1:5000:5000 ${REGISTRY_IMAGE} >/dev/null`,
  );
  await pushToHostRegistry(IMAGE, HOST_IMAGE);
  await mustInHost("mkdir -p /root/nz1");
  for (const file of ["installer/install.sh", "installer/uninstall.sh"]) {
    await $`docker cp ${join(ROOT, file)} ${HOST}:/root/nz1/`.quiet();
  }

  // The server: Alpine with SSH as root and Docker already installed (setup keeps it).
  await $`docker build -q -t ${SERVER_IMAGE} ${join(ROOT, "e2e", "server-setup", "images", "alpine")}`.quiet();
  await $`docker run -d --privileged --cgroupns=private --name ${SERVER} --label nz1-e2e=true --network ${NETWORK} -v /var/lib/docker -v /var/lib/containerd ${SERVER_IMAGE}`.quiet();
  serverIp = (
    await $`docker inspect --format ${`{{(index .NetworkSettings.Networks "${NETWORK}").IPAddress}}`} ${SERVER}`.text()
  ).trim();
  await mustOnServer("apk add --no-cache -q docker docker-cli-buildx curl jq bash >/dev/null");
  await mustOnServer("(dockerd >/var/log/dockerd.log 2>&1 &) ; true");
  await eventually(
    "the server's Docker",
    async () => (await onServer("docker info >/dev/null 2>&1")).code === 0,
    90_000,
  );
  await loadIntoServer(PERSON_IMAGE);
}, 3_600_000);

afterAll(async () => {
  if (KEEP) {
    console.log(
      `Kept ${HOST}, ${SERVER} and ${MANAGER}; remove them with: docker rm -fv ${HOST} ${SERVER} ${MANAGER} && docker network rm ${NETWORK}`,
    );
    return;
  }
  await removeHost();
  await $`docker rm --force --volumes ${SERVER} ${MANAGER}`.quiet().nothrow();
  await $`docker network rm ${NETWORK}`.quiet().nothrow();
  if (process.env.NZ1_E2E_PREBUILT !== "1") await $`docker image rm ${IMAGE}`.quiet().nothrow();
  await $`docker image rm ${SERVER_IMAGE}`.quiet().nothrow();
}, 300_000);

describe("installing, with a server that still has 0.1.x (spec 32.10)", () => {
  test("Nearzero installs on the host", async () => {
    password = await install("1-install");
    await must("POST", "/auth/sign-in", { email: OWNER, password });
    await must("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
    await must("POST", "/onboarding/skip-invitations", {});
  }, 1_800_000);

  test("the server: 0.1.x's leftovers beside the person's own things", async () => {
    const run = (name: string, flags: string) =>
      `docker run -d --name ${name} --restart unless-stopped ${flags} ${PERSON_IMAGE} sleep 1d >/dev/null`;
    await mustOnServer(
      [
        "docker swarm init --advertise-addr eth0 >/dev/null",
        "docker network create nearzero-traefik-control >/dev/null",
        run("nearzero-traefik", "--network nearzero-traefik-control -p 80:8080"),
        run("nearzero-postgres", "-v nearzero_nearzero-postgres:/data"),
        run(
          "nearzero-api",
          "--label com.docker.compose.project=nearzero --label com.docker.compose.project.working_dir=/opt/nearzero",
        ),
        `docker service create --detach --no-resolve-image --name nearzero_api --label com.docker.stack.namespace=nearzero ${PERSON_IMAGE} sleep 1d >/dev/null`,
        // 0.1.x's Redis data, which no container uses any more, and its folder without its
        // settings file: only its containers' Compose labels say it worked there (32.23b).
        "docker volume create --label com.docker.compose.project=nearzero nearzero_nearzero-redis >/dev/null",
        "mkdir -p /opt/nearzero/traefik && echo '{}' > /opt/nearzero/traefik/acme.json",
        // The person's own, a volume no container uses among them.
        run("nz1-mine", "-v nz1-mine-data:/data"),
        "docker volume create --label com.docker.compose.project=mine nz1-mine-unused >/dev/null",
        "mkdir -p /srv/mine && echo mine > /srv/mine/notes.txt",
      ].join(" && "),
    );
    // The person's firewall: everything in is dropped but SSH, replies and their own rule for
    // port 80. Setup opens 443 and writes down only that (32.23b).
    await mustOnServer(
      [
        "iptables -A INPUT -i lo -j ACCEPT",
        "iptables -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
        "iptables -A INPUT -p tcp --dport 22 -j ACCEPT",
        "iptables -A INPUT -p tcp --dport 80 -j ACCEPT",
        "iptables -A INPUT -j DROP",
      ].join(" && "),
    );
    // The Swarm service's task is running here before anything is compared.
    await eventually(
      "the Swarm service's task",
      async () =>
        (
          await onServer("docker ps -q --filter label=com.docker.swarm.service.name=nearzero_api")
        ).out.trim() !== "",
      120_000,
      1000,
    );
    const generated = await must<{ publicKey: string; privateKey: string }>(
      "POST",
      "/ssh-keys/generate",
      {
        type: "ed25519",
        name: "deploy",
      },
    );
    const key = await must<{ key: { id: string } }>("POST", "/ssh-keys", {
      name: "deploy",
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
    });
    await mustOnServer(
      "cat >> /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys",
      `${generated.publicKey.trim()}\n`,
    );
    const server = await must<{ server: { id: string } }>("POST", "/servers", {
      name: "edge-1",
      sshKeyId: key.key.id,
      address: serverIp,
      sshUser: "root",
    });
    serverId = server.server.id;
  }, 600_000);

  test("setup stops at step 3 naming 0.1.x, and removes nothing", async () => {
    const containersBefore = lines(await mustOnServer("docker ps -a --format '{{.Names}}'"));
    await must("POST", `/servers/${serverId}/setup`, {});
    const run = await setupFinished();
    await setupLog("2-setup-stops");
    expect(run.state).toBe("failed");
    expect(run.step).toBe(3);
    expect(run.failure?.kind).toBe("legacy_found");
    expect(run.failure?.message).toStartWith(
      "Setup stopped at step 3 (Check ports 80 and 443): This server still has Nearzero 0.1.x (nearzero-traefik, ",
    );
    expect(run.failure?.legacy?.lines.join("\n")).toContain("nearzero-postgres");
    expect(run.failure?.legacy?.names).not.toContain("nz1-mine");
    expect(lines(await mustOnServer("docker ps -a --format '{{.Names}}'"))).toEqual(
      containersBefore,
    );
  }, 1_800_000);

  test("Remove 0.1.x from this server removes it, and setup finishes", async () => {
    const started = await api("POST", `/servers/${serverId}/setup/remove-legacy`, {});
    expect(started.status).toBe(202);
    const run = await setupFinished();
    await setupLog("3-setup-after-removal");
    expect(run.failure).toBeNull();
    expect(run.state).toBe("succeeded");
    const names = lines(await mustOnServer("docker ps -a --format '{{.Names}}'"));
    for (const legacy of LEGACY_CONTAINERS) expect(names).not.toContain(legacy);
    expect(names).toContain("nz1-mine");
    expect(names).toContain("nearzero-router");
    expect((await mustOnServer("docker info --format '{{.Swarm.LocalNodeState}}'")).trim()).toBe(
      "inactive",
    );
    expect(lines(await mustOnServer("docker volume ls -q"))).toContain("nz1-mine-data");
    expect(lines(await mustOnServer("docker volume ls -q"))).not.toContain(
      "nearzero_nearzero-postgres",
    );
    // 32.23b: the volume no container used and /opt/nearzero without .env went; the person's
    // unused volume stayed.
    expect(lines(await mustOnServer("docker volume ls -q"))).not.toContain(
      "nearzero_nearzero-redis",
    );
    expect(lines(await mustOnServer("docker volume ls -q"))).toContain("nz1-mine-unused");
    expect((await onServer("test -e /opt/nearzero")).code).not.toBe(0);
  }, 2_400_000);

  test("setup wrote down what it added, and only that (32.23b)", async () => {
    const record = lines(await mustOnServer("cat /var/lib/nearzero/setup-added"));
    const rules = await mustOnServer("iptables -S INPUT");
    const made = {
      backup: (await onServer("test -e /etc/ssh/sshd_config.nearzero-backup")).code === 0,
      log: (await onServer("test -e /var/log/nearzero-dockerd.log")).code === 0,
      plugins: await mustOnServer("ls /usr/local/lib/docker/cli-plugins 2>/dev/null || true"),
    };
    await log("3b-setup-added", `${record.join("\n")}\n\n${rules}\nmade: ${JSON.stringify(made)}`);
    expect(record).toContain("firewall iptables 443/tcp");
    expect(record).toContain("firewall iptables 443/udp");
    // The person's own rule for port 80 was there first.
    expect(record).not.toContain("firewall iptables 80/tcp");
    expect(rules).toMatch(/-p tcp -m tcp --dport 443 -j ACCEPT/);
    expect(rules).toMatch(/-p udp -m udp --dport 443 -j ACCEPT/);
    // The server had buildx (the person's, from Alpine's package) but no Compose plugin, so
    // setup installed Compose, in folders it made, and wrote those down; buildx it left alone.
    expect(record).toContain("cli-plugin docker-compose");
    expect(record).not.toContain("cli-plugin docker-buildx");
    expect(record).toContain("folder /usr/local/lib/docker/cli-plugins");
    // Every plugin setup wrote down is on the server, and every one it installed is written down.
    for (const line of record.filter((one) => one.startsWith("cli-plugin "))) {
      expect(made.plugins).toContain(line.slice("cli-plugin ".length));
    }
    for (const plugin of lines(made.plugins)) expect(record).toContain(`cli-plugin ${plugin}`);
    // Setup hardens SSH and starts Docker itself only on some systems; where it didn't here,
    // what it leaves there is put in place as it leaves it, so its removal shows too.
    if (!made.backup) {
      await mustOnServer("cp -p /etc/ssh/sshd_config /etc/ssh/sshd_config.nearzero-backup");
    }
    if (!made.log)
      await mustOnServer("echo 'dockerd started by setup' > /var/log/nearzero-dockerd.log");
  }, 120_000);
});

describe("apps, databases and volumes on both", () => {
  test("an app with a volume and a Postgres deploy on the host and on the server", async () => {
    const project = await must<{ project: { id: string }; environmentId: string }>(
      "POST",
      "/projects",
      {
        name: "Shop",
        description: "",
      },
    );
    const environment = project.environmentId;
    await deploy(
      environment,
      "web-host",
      { kind: "application", serverId, settings: { image: "nginx:alpine", servicePort: 80 } },
      true,
    );
    await deploy(environment, "db-host", { kind: "postgres", serverId }, true);
    await deploy(environment, "web-edge", {
      kind: "application",
      serverId,
      settings: { image: "nginx:alpine", servicePort: 80 },
    });
    await deploy(environment, "db-edge", { kind: "postgres", serverId });
    const hostVolumes = lines(await mustInHost(`docker volume ls -q --filter label=${LABEL}`));
    const serverVolumes = lines(await mustOnServer(`docker volume ls -q --filter label=${LABEL}`));
    expect(hostVolumes.some((name) => name.includes("html"))).toBe(true);
    expect(serverVolumes.some((name) => name.includes("html"))).toBe(true);
    await log(
      "4-deployed",
      `host:\n${await mustInHost("docker ps -a; docker volume ls")}\nserver:\n${await mustOnServer("docker ps -a; docker volume ls; docker images")}`,
    );
  }, 3_600_000);

  test("build cache records: the person's first, then Nearzero's, recorded as its runner does", async () => {
    const host = (command: string) => mustInHost(command);
    const server = (command: string) => mustOnServer(command);
    // The host's own base image for the person's builds: the registry's, which has a shell.
    await mustInHost(`docker tag ${REGISTRY_IMAGE} ${PERSON_IMAGE}`);
    cache.host.person = await buildMaking(host, "nz1-mine-build", "person");
    cache.host.ours = await buildMaking(host, "nz1-nearzero-build", "nearzero");
    await mustInHost(`docker image rm nz1-nearzero-build >/dev/null`);
    await mustInHost(
      `dir=$(docker volume inspect --format '{{.Mountpoint}}' nearzero-runner-state) && mkdir -p "$dir/work" && printf '%s\\n' ${cache.host.ours.join(" ")} >> "$dir/work/build-cache"`,
    );
    cache.server.person = await buildMaking(server, "nz1-mine-build", "person");
    cache.server.ours = await buildMaking(server, "nz1-nearzero-build", "nearzero");
    await mustOnServer("docker image rm nz1-nearzero-build >/dev/null");
    await mustOnServer(
      `mkdir -p /var/lib/nearzero-runner/work && printf '%s\\n' ${cache.server.ours.join(" ")} >> /var/lib/nearzero-runner/work/build-cache`,
    );
    for (const side of [cache.host, cache.server]) {
      expect(side.person.length).toBeGreaterThan(0);
      expect(side.ours.length).toBeGreaterThan(0);
    }
  }, 600_000);

  test("pack's own caches: one a Nearzero image's build left before 32.24, one of the person's", async () => {
    // The app's folder in each runner's work folder, as its builds from source left it.
    await mustInHost(
      `dir=$(docker volume inspect --format '{{.Mountpoint}}' nearzero-runner-state) && mkdir -p "$dir/work/apps/${PACK_APP}"`,
    );
    await mustOnServer(`mkdir -p /var/lib/nearzero-runner/work/apps/${PACK_APP}`);
    for (const run of [(command: string) => mustInHost(command), mustOnServer]) {
      await run(`docker volume create ${PACK_OURS} >/dev/null`);
      await run(`docker volume create ${PACK_THEIRS} >/dev/null`);
      await run(`docker volume create ${PACK_UNKNOWN} >/dev/null`);
      // No label: only the name says whose it is.
      expect(await run(`docker volume inspect --format '{{json .Labels}}' ${PACK_OURS}`)).toMatch(
        /^(null|\{\})\n$/,
      );
      const volumes = lines(await run("docker volume ls -q"));
      expect(volumes).toContain(PACK_OURS);
      expect(volumes).toContain(PACK_THEIRS);
      expect(volumes).toContain(PACK_UNKNOWN);
    }
  }, 120_000);
});

describe("one uninstall on the host (spec 32.10)", () => {
  let out = "";

  test("its question says the data goes and names backup-db; no keeps everything", async () => {
    const session = new TerminalSession("cat /root/nz1/uninstall.sh | bash");
    await session.expect(
      "This deletes Nearzero and everything it deployed on this server, data included",
    );
    await session.expect(
      "To keep a copy of Nearzero's database, answer N and run first: sudo nearzero backup-db",
    );
    await session.expect("Remove Nearzero? [y/N] ");
    session.type("n");
    expect(await session.exit(120_000)).toBe(1);
    await log("5-uninstall-asked", session.output);
    expect(session.output).toContain("Nothing was removed.");
    expect(await mustInHost("docker inspect --format '{{.State.Running}}' nearzero-control")).toBe(
      "true\n",
    );
    expect((await onServer("test -f /usr/local/bin/nearzero-runner")).code).toBe(0);
  }, 300_000);

  test("removes Nearzero from the server first, waiting for it, then from the host", async () => {
    const result = await inHost("cat /root/nz1/uninstall.sh | bash -s -- --yes");
    out = result.out;
    await log("5-uninstall", out);
    expect(result.code).toBe(0);
    expect(out).toContain("Nearzero manages these servers:");
    expect(out).toContain(`edge-1 (${serverIp})`);
    expect(out).toContain(`✓ Removed Nearzero from edge-1 (${serverIp})`);
    // The server's runner and the host's uninstaller each keep the cache of an app they don't
    // know, and say so (32.28f).
    expect(out).toContain(
      `kept the volume ${PACK_UNKNOWN}, named like a build cache of Nearzero's but for an app Nearzero didn't run on this server`,
    );
    expect(out).toContain(
      `These volumes are named like build caches pack made for Nearzero, but for apps Nearzero\ndidn't run here, so they were kept:\n  ${PACK_UNKNOWN}\n`,
    );
    expect(out).toContain("✓ Removed Nearzero");
    expect(out).not.toContain("Nearzero is still on these servers:");
  }, 1_800_000);

  test("the host: nothing of Nearzero's in docker ps, volumes, networks, images, build cache or folders", async () => {
    expect(lines(await mustInHost("docker ps -a --format '{{.Names}}'"))).toEqual(["nz1-registry"]);
    const volumes = lines(await mustInHost("docker volume ls --format '{{.Name}} {{.Labels}}'"));
    for (const volume of volumes) {
      // Listed as its name alone: lines() trims the empty labels' space away.
      if (volume.split(" ")[0] === PACK_UNKNOWN) continue;
      expect(volume).not.toMatch(/nearzero|html|postgres/);
    }
    expect(lines(await mustInHost(`docker volume ls -q --filter label=${LABEL}`))).toEqual([]);
    // pack's cache for a Nearzero image goes; the person's own pack cache stays (32.24), and so
    // does one named like Nearzero's for an app Nearzero didn't run there (32.28f).
    expect(lines(await mustInHost("docker volume ls -q"))).not.toContain(PACK_OURS);
    expect(lines(await mustInHost("docker volume ls -q"))).toContain(PACK_THEIRS);
    expect(lines(await mustInHost("docker volume ls -q"))).toContain(PACK_UNKNOWN);
    expect(lines(await mustInHost("docker network ls --format '{{.Name}}'"))).toEqual([
      "bridge",
      "host",
      "none",
    ]);
    const images = await mustInHost("docker images --format '{{.Repository}}:{{.Tag}}'");
    await log(
      "6-host-after",
      `${images}\n${await mustInHost("docker ps -a; docker volume ls; docker network ls")}`,
    );
    expect(images).not.toMatch(/nearzero|traefik|postgres|nginx/);
    expect(lines(await mustInHost(`docker images -q --filter label=${LABEL}`))).toEqual([]);
    expect(images).toContain("nz1-mine-build");
    const left = await cacheIds((command) => mustInHost(command));
    for (const id of cache.host.ours) expect(left).not.toContain(id);
    for (const id of cache.host.person) expect(left).toContain(id);
    expect(
      (await inHost("ls -d /opt/nearzero /etc/nearzero /usr/local/bin/nearzero")).code,
    ).not.toBe(0);
  }, 300_000);

  test("the server: the same, and its runner is gone", async () => {
    // The runner removes its files a few seconds after it answered.
    await eventually(
      "the runner's files to go",
      async () =>
        (
          await onServer(
            "ls -d /etc/nearzero /var/lib/nearzero-runner /usr/local/bin/nearzero-runner 2>/dev/null",
          )
        ).out.trim() === "",
      120_000,
      2000,
    );
    expect(
      (
        await onServer(
          "ls -d /etc/nearzero /var/lib/nearzero-runner /var/lib/nearzero /usr/local/lib/nearzero /usr/local/bin/nearzero-runner /var/log/nearzero-runner.log",
        )
      ).code,
    ).not.toBe(0);
    expect((await onServer("pgrep -f nearzero-runner")).out.trim()).toBe("");
    expect(lines(await mustOnServer("docker ps -a --format '{{.Names}}'"))).toEqual(["nz1-mine"]);
    // The person's volumes stay, the one no container uses (32.23b) and their own pack cache
    // included; pack's cache for a Nearzero image goes (32.24); one named like it for an app
    // Nearzero didn't run there stays (32.28f).
    expect(lines(await mustOnServer("docker volume ls -q"))).toEqual(
      ["nz1-mine-data", "nz1-mine-unused", PACK_THEIRS, PACK_UNKNOWN].sort(),
    );
    expect(lines(await mustOnServer("docker network ls --format '{{.Name}}'"))).toEqual([
      "bridge",
      "host",
      "none",
    ]);
    const images = await mustOnServer("docker images --format '{{.Repository}}:{{.Tag}}'");
    await log(
      "7-server-after",
      `${images}\n${await mustOnServer("docker ps -a; docker volume ls; docker network ls")}`,
    );
    expect(images).not.toMatch(/nearzero|traefik|postgres|nginx/);
    expect(lines(await mustOnServer(`docker images -q --filter label=${LABEL}`))).toEqual([]);
    expect(images).toContain(PERSON_IMAGE);
    expect(images).toContain("nz1-mine-build");
    const left = await cacheIds((command) => mustOnServer(command));
    for (const id of cache.server.ours) expect(left).not.toContain(id);
    for (const id of cache.server.person) expect(left).toContain(id);
    expect(await mustOnServer("cat /srv/mine/notes.txt")).toBe("mine\n");
  }, 300_000);

  test("the server: what setup added went with it, and only that (32.23b)", async () => {
    for (const path of [
      "/var/lib/nearzero",
      "/etc/ssh/sshd_config.nearzero-backup",
      "/var/log/nearzero-dockerd.log",
      "/usr/local/lib/docker/cli-plugins/docker-compose",
      "/usr/local/lib/docker/cli-plugins",
    ]) {
      expect({ path, there: (await onServer(`test -e ${path}`)).code === 0 }).toEqual({
        path,
        there: false,
      });
    }
    const rules = await mustOnServer("iptables -S INPUT");
    await log("7b-server-firewall-after", rules);
    expect(rules).not.toContain("--dport 443");
    // The person's own rules stay, their rule for port 80 included.
    expect(rules).toMatch(/-p tcp -m tcp --dport 80 -j ACCEPT/);
    expect(rules).toMatch(/-p tcp -m tcp --dport 22 -j ACCEPT/);
    expect(rules).toContain("-A INPUT -j DROP");
    // Docker, its group, the person's buildx plugin and the SSH settings stay.
    expect((await onServer("docker info >/dev/null && getent group docker")).code).toBe(0);
    expect((await onServer("docker buildx version")).code).toBe(0);
    expect((await onServer("test -f /etc/ssh/sshd_config")).code).toBe(0);
  }, 120_000);

  test("a fresh install then succeeds with no manual step", async () => {
    const again = await install("8-install-again");
    expect(again).not.toBe(password);
    const signIn = await api("POST", "/auth/sign-in", { email: OWNER, password: again });
    expect(signIn.status).toBe(200);
    expect(await mustInHost("docker inspect --format '{{.State.Running}}' nearzero-control")).toBe(
      "true\n",
    );
  }, 1_800_000);
});

describe("uninstalling with the control plane down (spec 32.23b)", () => {
  test("a server whose setup stopped early is one Nearzero manages", async () => {
    await must("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
    await must("POST", "/onboarding/skip-invitations", {});
    // The person's own container holds port 80, so setup stops at step 3 (after its first step
    // made /var/lib/nearzero); the person's own firewall is gone by now.
    await mustOnServer(
      `iptables -F INPUT && docker run -d --name nz1-port80 -p 80:80 ${PERSON_IMAGE} sleep 1d >/dev/null`,
    );
    const generated = await must<{ publicKey: string; privateKey: string }>(
      "POST",
      "/ssh-keys/generate",
      { type: "ed25519", name: "deploy-2" },
    );
    const key = await must<{ key: { id: string } }>("POST", "/ssh-keys", {
      name: "deploy-2",
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
    });
    await mustOnServer("cat >> /root/.ssh/authorized_keys", `${generated.publicKey.trim()}\n`);
    const server = await must<{ server: { id: string } }>("POST", "/servers", {
      name: "edge-2",
      sshKeyId: key.key.id,
      address: serverIp,
      sshUser: "root",
    });
    serverId = server.server.id;
    await must("POST", `/servers/${serverId}/setup`, {});
    const run = await setupFinished();
    await setupLog("9-setup-stops-early");
    expect(run.state).toBe("failed");
    expect(run.step).toBe(3);
    expect((await onServer("test -d /var/lib/nearzero")).code).toBe(0);
    expect((await onServer("test -e /usr/local/bin/nearzero-runner")).code).not.toBe(0);
  }, 1_800_000);

  test("on the host: the servers are read from the database, started alone, and named with the command", async () => {
    await mustInHost("docker stop nearzero-control nearzero1-postgres >/dev/null");
    const result = await inHost("cat /root/nz1/uninstall.sh | bash -s -- --yes");
    await log("9-uninstall-control-plane-down", result.out);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      [
        "Nearzero's control plane isn't running, so it can't remove Nearzero from the servers it manages:",
        `  edge-2 (${serverIp})`,
        `To remove Nearzero from one, run this on that server: ${COMMAND}`,
      ].join("\n"),
    );
    expect(result.out).toContain("✓ Removed Nearzero\n");
    expect(result.out).toContain(`Nearzero is still on these servers:\n  edge-2 (${serverIp})\n`);
    expect(lines(await mustInHost("docker ps -a --format '{{.Names}}'"))).toEqual(["nz1-registry"]);
    expect(lines(await mustInHost(`docker volume ls -q --filter label=${LABEL}`))).toEqual([]);
  }, 900_000);

  test("on the server: that command removes /var/lib/nearzero, and nothing of the person's", async () => {
    await $`docker cp ${join(ROOT, "installer", "uninstall.sh")} ${SERVER}:/root/uninstall.sh`.quiet();
    // The runner a 32.25 update kept, and one it left half-way, as root's (spec 32.25).
    const kept = ["/usr/local/bin/nearzero-runner.previous", "/usr/local/bin/nearzero-runner.new"];
    await mustOnServer(
      kept.map((path) => `printf 'runner' > ${path} && chmod 0755 ${path}`).join(" && "),
    );
    const result = await onServer("bash /root/uninstall.sh --yes");
    await log("9-uninstall-server-stopped-early", result.out);
    expect(result.code).toBe(0);
    expect(result.out).toContain("✓ Removed Nearzero\n");
    expect((await onServer("test -e /var/lib/nearzero")).code).not.toBe(0);
    const left: string[] = [];
    for (const path of kept) if ((await onServer(`test -e ${path}`)).code === 0) left.push(path);
    expect(left).toEqual([]);
    const names = lines(await mustOnServer("docker ps -a --format '{{.Names}}'"));
    expect(names).toEqual(["nz1-mine", "nz1-port80"]);
    await mustOnServer("docker rm -fv nz1-port80 >/dev/null");
  }, 600_000);
});

describe("a server in a Swarm for 0.1.x (spec 32.23b)", () => {
  let managerIp = "";
  const onManager = async (command: string): Promise<string> => {
    const child = Bun.spawn(["docker", "exec", "-i", MANAGER, "sh", "-c", command], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if ((await child.exited) !== 0)
      throw new Error(`"${command}" failed on ${MANAGER}:\n${out}${err}`);
    return out;
  };
  const tasksHere = async (service: string) =>
    (
      await mustOnServer(`docker ps -q --filter label=com.docker.swarm.service.name=${service}`)
    ).trim();

  test("the server joins a manager's Swarm, which runs 0.1.x's service and the person's there", async () => {
    await $`docker run -d --privileged --pull missing --name ${MANAGER} --label nz1-e2e=true --network ${NETWORK} -e DOCKER_TLS_CERTDIR= ${MANAGER_IMAGE}`.quiet();
    managerIp = (
      await $`docker inspect --format ${`{{(index .NetworkSettings.Networks "${NETWORK}").IPAddress}}`} ${MANAGER}`.text()
    ).trim();
    await eventually(
      "the manager's Docker",
      async () => {
        try {
          await onManager("docker info >/dev/null 2>&1");
          return true;
        } catch {
          return false;
        }
      },
      90_000,
    );
    const save = Bun.spawn(["docker", "save", PERSON_IMAGE], { stdout: "pipe" });
    const load = Bun.spawn(["docker", "exec", "-i", MANAGER, "docker", "load", "-q"], {
      stdin: save.stdout,
      stdout: "ignore",
    });
    expect(await load.exited).toBe(0);
    await onManager(`docker swarm init --advertise-addr ${managerIp} >/dev/null`);
    const token = (await onManager("docker swarm join-token -q worker")).trim();
    await mustOnServer(`docker swarm join --token ${token} ${managerIp}:2377 >/dev/null`);
    await onManager(
      [
        "docker network create --driver overlay --attachable nearzero-network >/dev/null",
        `docker service create --detach --no-resolve-image --name nearzero_api --label com.docker.stack.namespace=nearzero --constraint node.role==worker --network nearzero-network --mount type=volume,source=nearzero_api-data,target=/data ${PERSON_IMAGE} sleep 1d >/dev/null`,
        `docker service create --detach --no-resolve-image --name nz1-mine-svc --constraint node.role==worker ${PERSON_IMAGE} sleep 1d >/dev/null`,
      ].join(" && "),
    );
    await eventually(
      "both services' tasks on the server",
      async () =>
        (await tasksHere("nearzero_api")) !== "" && (await tasksHere("nz1-mine-svc")) !== "",
      180_000,
      1000,
    );
    expect(lines(await mustOnServer("docker network ls --format '{{.Name}}'"))).toContain(
      "docker_gwbridge",
    );
  }, 600_000);

  test("while the person's service runs there, the server stays in the Swarm", async () => {
    const result = await onServer("bash /root/uninstall.sh --remove-0.1.x");
    await log("10-worker-stays", result.out);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "This server stays in its Swarm, which runs services here that aren't Nearzero 0.1.x's: 0.1.x's Swarm services are removed on the Swarm's manager.",
    );
    // 0.1.x's task stays with it, run by the manager, and is named.
    expect(result.out).toMatch(
      /^ {2}the Swarm tasks nearzero_api\.1\.\w+, which the Swarm's manager runs here until 0\.1\.x's services are removed there$/m,
    );
    expect((await mustOnServer("docker info --format '{{.Swarm.LocalNodeState}}'")).trim()).toBe(
      "active",
    );
    expect(lines(await mustOnServer("docker network ls --format '{{.Name}}'"))).toContain(
      "docker_gwbridge",
    );
    expect(await tasksHere("nz1-mine-svc")).not.toBe("");
  }, 600_000);

  test("with only 0.1.x's there, it leaves the Swarm, and only then docker_gwbridge goes", async () => {
    await onManager("docker service rm nz1-mine-svc >/dev/null");
    await eventually(
      "the person's task to go",
      async () => (await tasksHere("nz1-mine-svc")) === "",
      120_000,
      1000,
    );
    const result = await onServer("bash /root/uninstall.sh --remove-0.1.x");
    await log("10-worker-leaves", result.out);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "  Swarm: this server leaves the Swarm it joined for Nearzero 0.1.x, which runs nothing else here. Docker's docker_gwbridge network goes with it.\n",
    );
    expect(result.out).toContain("✓ Removed Nearzero 0.1.x");
    expect((await mustOnServer("docker info --format '{{.Swarm.LocalNodeState}}'")).trim()).toBe(
      "inactive",
    );
    const networks = lines(await mustOnServer("docker network ls --format '{{.Name}}'"));
    expect(networks).not.toContain("docker_gwbridge");
    expect(networks).not.toContain("nearzero-network");
    const volumes = lines(await mustOnServer("docker volume ls -q"));
    expect(volumes).not.toContain("nearzero_api-data");
    expect(volumes).toContain("nz1-mine-data");
    expect(lines(await mustOnServer("docker ps -a --format '{{.Names}}'"))).toEqual(["nz1-mine"]);
  }, 600_000);

  test("the manager, its other server gone, leaves the Swarm too", async () => {
    // The manager notices the server left after a few missed heartbeats; until then it counts
    // as another server, and the manager stays in its Swarm.
    await eventually(
      "the manager to see the server down",
      async () =>
        (await onManager("docker node ls --format '{{.Self}} {{.Status}}'"))
          .split("\n")
          .filter((line) => line.startsWith("false "))
          .every((line) => line === "false Down"),
      120_000,
      1000,
    );
    // The uninstaller runs on the server against the manager's Docker (no bash there): only
    // Docker's answers matter for this part.
    const result = await onServer(
      `DOCKER_HOST=tcp://${managerIp}:2375 bash /root/uninstall.sh --remove-0.1.x`,
    );
    await log("10-manager-leaves", result.out);
    expect(result.code).toBe(0);
    expect(result.out).toContain("  Swarm services: nearzero_api\n");
    expect(result.out).toContain(
      "  Swarm: this server leaves the Swarm, which holds nothing else. Docker's docker_gwbridge network goes with it.\n",
    );
    expect((await onManager("docker info --format '{{.Swarm.LocalNodeState}}'")).trim()).toBe(
      "inactive",
    );
    expect(lines(await onManager("docker network ls --format '{{.Name}}'"))).toEqual([
      "bridge",
      "host",
      "none",
    ]);
  }, 600_000);
});
