import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PUSH_DEPLOYS_PAUSED, VERSION } from "@nearzero/shared";
import { $ } from "bun";
import { ObjectRegistry } from "../../apps/control/src/access/objects.ts";
import { HostnameProviders } from "../../apps/control/src/deploys/hostnames.ts";
import { listenWait } from "../../apps/control/src/deploys/listen-check.ts";
import { registerDomainHostnames } from "../../apps/control/src/domains/hostname-provider.ts";
import { LookupError } from "../../apps/control/src/domains/settings.ts";
import { createJobCatalog } from "../../apps/control/src/jobs/catalog.ts";
import { JobQueue } from "../../apps/control/src/jobs/queue.ts";
import { JobWorker } from "../../apps/control/src/jobs/worker.ts";
import { silentLogger } from "../../apps/control/src/log.ts";
import { registerProjectObjects } from "../../apps/control/src/projects/objects.ts";
import { createLinkCertificate } from "../../apps/control/src/runners/link-certificate.ts";
import { serveRunnerLink } from "../../apps/control/src/runners/link-paths.ts";
import { socketServer, upgraderFor } from "../../apps/control/src/runners/sockets.ts";
import { registerServerObjects } from "../../apps/control/src/servers/servers.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  setUpOwner,
} from "../../apps/control/test/support/harness.ts";
import { parseListening } from "../../runner/src/docker/listening.ts";
import { CONTROL_LISTEN, DindHost, eventually, PLATFORM } from "../runner/dind.ts";

/**
 * The deploy engine suite (M3c), against a Docker-in-Docker host standing in for a server:
 *
 *   bun run --cwd e2e test:deploys          (NZ1_E2E_KEEP=1 keeps the host for a look afterwards)
 *
 * The control plane runs in this process on 127.0.0.1:4160 with its job worker; the runner,
 * compiled for linux, runs inside the host with the pinned builder tools, and a Git server over
 * HTTP serves a tiny Node app from a repository inside the host. The runner deploys: the app
 * with its Dockerfile, the same app with Railpack and with buildpacks (spec 32.24), a static site
 * from an uploaded .zip, nginx:alpine as an image, and a Postgres reached by its internal URL
 * from the app and by its public port from outside the app network. Then a failing build and a
 * crashing container leave
 * the old version serving, two webhook calls during a running build make exactly two deploys,
 * a cancel stops a build, a Nixpacks build that fails on its Node.js version is tried once more
 * with the next one (spec 32.15), and deleting the project leaves nothing behind on the host.
 * Traffic goes where an app listens (spec 32.27b): its PORT variable, the one other port it
 * listens on, or a failed deploy that leaves the old version serving when it listens only on
 * 127.0.0.1, never listens, or listens elsewhere than a typed port; a worker that never listens
 * still deploys and redeploys (32.29a). A deploy that would replace
 * an automatic hostname and fails its port check, or is cancelled during it, leaves the old
 * hostname, route and record serving the old version (spec 32.28b). "Redeploy this version"
 * (spec 33.2): back to an earlier version whose image is kept builds nothing and fails no
 * request in a loop through the switch, a push then waits for Resume, and the same rollback
 * after its image was removed builds it again from its commit.
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const WORK = join(ROOT, "e2e", ".work", `deploys-${Date.now().toString(36)}`);
const HOST = new DindHost("nz1-m3c-deploys");
const PORT = 4160;
/**
 * The runner link's own TLS port (an install's 3443): the server joins there with the
 * certificate's fingerprint, since a remote runner never uses plain HTTP (spec 31, C4-02).
 */
const LINK_PORT = 4169;
const LINK = createLinkCertificate(["127.0.0.1"]);
const CONTROL_FROM_HOST = `https://host.docker.internal:${LINK_PORT}`;
const KEEP = process.env.NZ1_E2E_KEEP === "1";
const ROUTER_IMAGE = "traefik:v3.7.18";
const REPO = join(WORK, "repo");
const GIT_URL = "http://127.0.0.1:8081/web.git";
/** A build variable's value that must never be on a command line or in an image (R2-05). */
const BUILD_SECRET = `nz-build-secret-${crypto.randomUUID().slice(0, 12)}`;
const PUBLIC_VALUE = `nz-public-${crypto.randomUUID().slice(0, 8)}`;

let harness: Harness;
let owner: Browser;
let server: ReturnType<typeof Bun.serve>;
let linkServer: ReturnType<typeof Bun.serve>;
let worker: JobWorker;
let serverId = "";
let projectId = "";
let environmentId = "";
const ids: Record<string, string> = {};

async function log(name: string, text: string): Promise<void> {
  await writeFile(join(WORK, `${name}.log`), text);
}

async function git(...args: string[]): Promise<string> {
  return (await $`git -C ${REPO} ${args}`.quiet().text()).trim();
}

const SERVER_JS = (version: string, extra = "") => `const http = require("node:http");
const net = require("node:net");
${extra}
http
  .createServer((req, res) => {
    if (req.url === "/db") {
      const url = new URL(process.env.DATABASE_URL);
      const socket = net.connect(Number(url.port), url.hostname, () => {
        socket.end();
        res.end("db reachable\\n");
      });
      socket.on("error", (error) => {
        res.statusCode = 500;
        res.end("db unreachable: " + error.message + "\\n");
      });
      return;
    }
    res.end("hello from ${version}\\n");
  })
  .listen(Number(process.env.PORT || 3000), () => console.log("listening on " + (process.env.PORT || 3000)));
`;

const DOCKERFILE = (extra = "") => `FROM node:24-alpine
WORKDIR /app
COPY . .
${extra}
EXPOSE 3000
CMD ["node", "server.js"]
`;

/** Writes the app's files, commits them, and publishes the repository to the Git server. */
async function commit(message: string, files: Record<string, string>): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(REPO, name, ".."), { recursive: true });
    await writeFile(join(REPO, name), content);
  }
  await git("add", "-A");
  await git(
    "-c",
    "user.name=E2E",
    "-c",
    "user.email=e2e@example.com",
    "commit",
    "-q",
    "-m",
    message,
  );
  const bare = join(WORK, "web.git");
  await rm(bare, { recursive: true, force: true });
  await $`git clone -q --bare ${REPO} ${bare}`.quiet();
  await HOST.must("rm -rf /srv/git/web.git && mkdir -p /srv/git");
  await HOST.copyIn(bare, "/srv/git/web.git");
  // docker cp keeps this machine's owner; the Git server runs as root and refuses other owners.
  await HOST.must("chown -R root:root /srv/git/web.git");
  return git("rev-parse", "HEAD");
}

async function curlHost(hostname: string, path = "/"): Promise<string> {
  return (await HOST.exec(`curl -s -m 10 -H 'Host: ${hostname}' http://127.0.0.1${path}`)).out;
}

/** Waits until the router answers `hostname` with `text` (it loads new route files in a moment). */
async function serves(hostname: string, text: string, path = "/"): Promise<string> {
  return eventually(
    `${hostname}${path} to answer "${text}"`,
    async () => {
      const body = await curlHost(hostname, path);
      return body.includes(text) ? body : null;
    },
    30_000,
  );
}

async function deployment(id: string) {
  return (await owner.get(`/deployments/${id}`)).body.deployment;
}

async function waitDeployment(id: string, timeoutMs = 900_000) {
  return eventually(
    `deployment ${id} to finish`,
    async () => {
      const view = await deployment(id);
      return ["queued", "building"].includes(view.status) ? null : view;
    },
    timeoutMs,
    2000,
  );
}

async function deployLog(id: string): Promise<string> {
  return (await owner.get(`/deployments/${id}/log?lines=all`)).body.text;
}

async function startDeploy(service: string): Promise<string> {
  const reply = await owner.post(`/services/${ids[service]}/deployments`, {});
  if (reply.status !== 202) throw new Error(JSON.stringify(reply.body));
  return reply.body.deployment.id;
}

async function deployAndWait(
  service: string,
  timeoutMs?: number,
): Promise<{ id: string; status: string; error: string | null }> {
  const id = await startDeploy(service);
  const done = await waitDeployment(id, timeoutMs);
  await log(`deploy-${service}-${id.slice(0, 8)}`, await deployLog(id));
  return done;
}

/**
 * How long one sample of the server's command lines may take. A sample that takes longer (a
 * `docker exec` that never returns) is killed and skipped, and the watcher carries on.
 */
const SAMPLE_TIMEOUT_MS = 5_000;

/**
 * Watches every process command line on the server while `run` goes, and answers the ones that
 * contained `secret` (spec 23.4, 30b R2-05: build variables never reach a command line).
 */
async function commandLinesWith<T>(
  secret: string,
  run: () => Promise<T>,
): Promise<{ result: T; seen: string[] }> {
  const seen: string[] = [];
  let finished = 0;
  let skipped = 0;
  // A signal, not a `let watching` flag: on Bun 1.3.10 a loop like this, which spawns a process
  // each time round, can go on reading the flag as true after it was set to false.
  const stop = new AbortController();
  const watcher = (async () => {
    while (!stop.signal.aborted) {
      try {
        const list = await HOST.exec("ps -eo args", {}, SAMPLE_TIMEOUT_MS);
        if (list.code !== 0) throw new Error(list.out);
        for (const line of list.out.split("\n")) if (line.includes(secret)) seen.push(line);
        finished++;
      } catch {
        skipped++;
      }
      await Bun.sleep(300);
    }
  })();
  let result: T;
  try {
    result = await run();
  } finally {
    stop.abort();
    // The sample under way ends within SAMPLE_TIMEOUT_MS; never wait much longer than that.
    await Promise.race([watcher, Bun.sleep(SAMPLE_TIMEOUT_MS + 2_000)]);
  }
  // It watched if more samples finished (`ps` answered) than were skipped (timed out or failed):
  // a stray hung sample is fine, but losing most of them leaves gaps a command line could slip
  // through, and with none finished it saw nothing at all.
  if (finished <= skipped)
    throw new Error(
      `The command lines weren't watched while the build ran: ${finished} samples finished and ${skipped} were skipped.${seen.length > 0 ? ` Lines with the secret: ${seen.join(" | ")}` : ""}`,
    );
  return { result, seen };
}

/** The image's configuration and history as text, to look for values in. */
async function imageText(image: string): Promise<string> {
  const config = await HOST.must(`docker image inspect --format '{{json .Config}}' ${image}`);
  const history = await HOST.must(`docker history --no-trunc --format '{{.CreatedBy}}' ${image}`);
  return `${config}\n${history}`;
}

async function createApp(name: string, settings: Record<string, unknown>): Promise<string> {
  const reply = await owner.post(`/environments/${environmentId}/services`, {
    kind: "application",
    name,
    serverId,
    settings,
  });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  ids[name] = reply.body.service.id;
  await owner.patch(`/services/${ids[name]}/deploy-settings`, { stabilitySeconds: 3 });
  return ids[name] as string;
}

/** The Git server here speaks plain HTTP, which the API refuses for people; set it directly. */
async function useLocalRepository(serviceId: string, buildPath = ""): Promise<void> {
  const row = await harness.test.db
    .selectFrom("service")
    .select("settings")
    .where("id", "=", serviceId)
    .executeTakeFirstOrThrow();
  await harness.test.db
    .updateTable("service")
    .set({
      settings: JSON.stringify({
        ...row.settings,
        source: {
          type: "git",
          url: GIT_URL,
          branch: "main",
          buildPath,
          sshKeyId: null,
          trigger: "push",
          watchPaths: [],
          submodules: false,
        },
      }),
    })
    .where("id", "=", serviceId)
    .execute();
}

beforeAll(async () => {
  await mkdir(WORK, { recursive: true });
  const target =
    PLATFORM === "linux/arm64" ? "bun-linux-arm64-musl" : "bun-linux-x64-musl-baseline";
  const arch = PLATFORM === "linux/arm64" ? "arm64" : "amd64";
  // The harness builds what it tests: the runner, the Git server, and the pinned builder tools.
  await $`bun build ${join(ROOT, "runner", "src", "main.ts")} --compile --target=${target} --outfile=${join(WORK, "nearzero-runner")}`.quiet();
  await $`bun build ${join(import.meta.dir, "git-http.ts")} --compile --target=${target} --outfile=${join(WORK, "git-http")}`.quiet();
  await $`bun ${join(ROOT, "runner", "tools", "install.ts")} --arch ${arch} --dest ${join(WORK, "builders")}`.quiet();

  await HOST.start();
  await HOST.must(
    "apk add --no-cache -q libstdc++ libgcc curl git git-daemon openssh-client >/dev/null",
  );
  await HOST.copyIn(join(WORK, "nearzero-runner"), "/usr/local/bin/nearzero-runner");
  await HOST.copyIn(join(WORK, "git-http"), "/usr/local/bin/git-http");
  await HOST.must("mkdir -p /usr/local/lib/nearzero");
  await HOST.copyIn(join(WORK, "builders"), "/usr/local/lib/nearzero/builders");
  await HOST.must(`docker pull -q ${ROUTER_IMAGE} >/dev/null`);

  // The app's repository, published to the Git server inside the host.
  await mkdir(REPO, { recursive: true });
  await $`git -C ${REPO} init -q -b main`.quiet();
  await HOST.must("mkdir -p /srv/git");
  await HOST.background("/usr/local/bin/git-http /srv/git 8081", "/var/log/git-http.log");
  ids.v1 = await commit("v1: the first page", {
    "server.js": SERVER_JS("v1"),
    Dockerfile: DOCKERFILE(),
    "package.json": `${JSON.stringify({ name: "tiny", version: "1.0.0", private: true, scripts: { start: "node server.js" } }, null, 2)}\n`,
    "package-lock.json": `${JSON.stringify({ name: "tiny", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "tiny", version: "1.0.0" } } }, null, 2)}\n`,
  });

  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  harness = await createHarness({
    extra: {
      objects,
      runnerControlUrl: CONTROL_FROM_HOST,
      runnerControlFingerprint: LINK.fingerprint,
    },
  });
  // Hostnames for the suite: <service name>.test.localhost, plain HTTP through the router.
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
    fetch: (request, bun) =>
      app.fetch(request, {
        peerAddress: bun.requestIP(request)?.address,
        upgrade: upgraderFor(bun),
      }),
  });
  linkServer = serveRunnerLink(harness.app, {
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
}, 1_800_000);

afterAll(async () => {
  await HOST.exec("cat /var/log/nearzero-runner.log").then((result) => log("runner", result.out));
  await HOST.exec("cat /var/log/git-http.log").then((result) => log("git-http", result.out));
  await worker?.stop({ graceMs: 1000 }).catch(() => {});
  harness?.services.runners.stop();
  server?.stop(true);
  linkServer?.stop(true);
  await harness?.drop();
  if (KEEP) {
    console.log(`Kept ${HOST.name}; remove it with: docker rm -fv ${HOST.name}`);
    return;
  }
  await HOST.remove();
}, 300_000);

describe("deploying to a server through its runner", () => {
  test("the runner joins the server", async () => {
    const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "dind" });
    const key = await owner.post("/ssh-keys", {
      name: "dind",
      publicKey: generated.body.publicKey,
      privateKey: generated.body.privateKey,
    });
    const created = await owner.post("/servers", {
      name: "DinD server",
      sshKeyId: key.body.key.id,
      address: "127.0.0.1",
      port: 22,
      sshUser: "root",
    });
    expect(created.status).toBe(201);
    serverId = created.body.server.id;
    const join = await owner.post(`/servers/${serverId}/join-command`);
    await HOST.background(
      `/usr/local/bin/nearzero-runner join ${CONTROL_FROM_HOST} ${join.body.token} --fingerprint sha256:${LINK.fingerprint}`,
      "/var/log/nearzero-runner.log",
      {
        NEARZERO_RUNNER_STATE_DIR: "/var/lib/nearzero-runner",
        NEARZERO_ROUTER_DIR: "/etc/nearzero/router",
        NEARZERO_ROUTER_HOST_DIR: "/etc/nearzero/router",
        NEARZERO_ROUTER_IMAGE: ROUTER_IMAGE,
      },
    );
    await eventually(
      "the server to be ready",
      async () => (await owner.get(`/servers/${serverId}`)).body.server?.readiness === "ready",
      180_000,
      1000,
    );
    const project = await owner.post("/projects", { name: "Demo" });
    projectId = project.body.project.id;
    environmentId = project.body.environmentId;
  }, 300_000);

  test("a Node app from the Git repository goes live with its Dockerfile", async () => {
    await createApp("web", { servicePort: 3000 });
    await useLocalRepository(ids.web as string);
    const done = await deployAndWait("web");
    expect(done.status).toBe("active");
    const view = await deployment(done.id);
    expect(view.commit).toBe(ids.v1);
    expect(view.title).toBe("v1: the first page");
    expect(view.builder).toBe("dockerfile");
    const text = await deployLog(done.id);
    expect(text.split("\n")[0]).toBe(`Initializing deployment (Nearzero ${VERSION})`);
    expect(text).toContain("Automatic build: using the Dockerfile");
    expect(text).toContain("It's live at: http://web.test.localhost");
    const page = await eventually("the app to answer", async () => {
      const body = await curlHost("web.test.localhost");
      return body.includes("hello from v1") ? body : null;
    });
    expect(page).toContain("hello from v1");
  }, 1_200_000);

  test("the same app builds with Railpack", async () => {
    const id = await createApp("web-railpack", { servicePort: 3000 });
    await useLocalRepository(id);
    await owner.put(`/services/${id}/build`, { builder: { type: "railpack" } });
    // A first Railpack build downloads its builder images: give a slow network time.
    const done = await deployAndWait("web-railpack", 1_700_000);
    expect(done.status).toBe("active");
    expect((await deployment(done.id)).builder).toBe("railpack");
    const page = await eventually("the Railpack app to answer", async () => {
      const body = await curlHost("web-railpack.test.localhost");
      return body.includes("hello from v1") ? body : null;
    });
    expect(page).toContain("hello from v1");
  }, 1_800_000);

  test("the same app builds with buildpacks and carries Nearzero's labels (spec 32.24)", async () => {
    const id = await createApp("web-buildpacks", { servicePort: 3000 });
    await useLocalRepository(id);
    // Heroku's stack 24 builder is published for amd64 and arm64 (Paketo's for amd64 only, C2-11).
    await owner.put(`/services/${id}/build`, { builder: { type: "heroku", stack: "24" } });
    // A first buildpacks build pulls the builder and its run image: give a slow network time.
    const done = await deployAndWait("web-buildpacks", 1_700_000);
    expect(done.status).toBe("active");
    const view = await deployment(done.id);
    expect(view.builder).toBe("heroku");
    // The buildpacks leave labels off; the runner gives the image Nearzero's (spec 3.3, 32.22).
    const labels = JSON.parse(
      await HOST.must(`docker image inspect --format '{{json .Config.Labels}}' ${view.image}`),
    );
    expect(labels).toMatchObject({
      "dev.nearzero.managed": "true",
      "dev.nearzero.edition": "1",
      "dev.nearzero.service": id,
      "dev.nearzero.deployment": done.id,
    });
    // pack kept its caches in the service's own labelled volumes and made none of its own.
    expect((await HOST.must("docker volume ls -q --filter name=pack-cache-")).trim()).toBe("");
    const page = await eventually("the buildpacks app to answer", async () => {
      const body = await curlHost("web-buildpacks.test.localhost");
      return body.includes("hello from v1") ? body : null;
    });
    expect(page).toContain("hello from v1");
  }, 1_800_000);

  test("a static site from an uploaded .zip serves index.html for unknown paths", async () => {
    const id = await createApp("site", { servicePort: 8080 });
    await owner.put(`/services/${id}/build`, { builder: { type: "static", spa: true } });
    const folder = join(WORK, "site");
    await mkdir(join(folder, "assets"), { recursive: true });
    await writeFile(join(folder, "index.html"), "<h1>static site home</h1>\n");
    await writeFile(join(folder, "assets", "app.js"), "console.log('hi');\n");
    await $`cd ${folder} && zip -qr ../site.zip .`.quiet();
    const zip = new Uint8Array(await Bun.file(join(WORK, "site.zip")).arrayBuffer());
    const uploaded = await owner.request("POST", `/services/${id}/source/upload?deploy=1`, zip, {
      "content-type": "application/zip",
    });
    expect(uploaded.status).toBe(201);
    const done = await waitDeployment(uploaded.body.deployment.id);
    await log("deploy-site", await deployLog(done.id));
    expect(done.status).toBe("active");
    await serves("site.test.localhost", "static site home", "/some/deep/link");
    await serves("site.test.localhost", "console.log", "/assets/app.js");
  }, 1_200_000);

  test("an image (nginx:alpine) deploys as it is", async () => {
    await createApp("nginx", { image: "nginx:alpine", servicePort: 80 });
    const done = await deployAndWait("nginx");
    expect(done.status).toBe("active");
    await serves("nginx.test.localhost", "Welcome to nginx!");
  }, 600_000);

  test("nginx:alpine created without a port is live on the port its image declares (R2-01)", async () => {
    await createApp("nginx-auto", { image: "nginx:alpine" });
    const done = await deployAndWait("nginx-auto");
    expect(done.status).toBe("active");
    expect(await deployLog(done.id)).toContain("Service port 80: the image declares 80/tcp.");
    await serves("nginx-auto.test.localhost", "Welcome to nginx!");
  }, 600_000);

  /** A start command for node:24-alpine: a server answering `text`, listening as `listen` says. */
  const nodeServer = (text: string, listen: string) =>
    `node -e "require('http').createServer((q, s) => s.end('${text}')).listen(${listen}, () => console.log('${text} is listening'))"`;

  async function startCommand(service: string, start: string): Promise<void> {
    const saved = await owner.put(`/services/${ids[service]}/build`, {
      builder: { type: "automatic" },
      commands: { install: "", build: "", start },
    });
    expect(saved.status).toBe(200);
  }

  test("an Express-style app with PORT=5000, no EXPOSE and no typed port answers at its hostname (32.27b)", async () => {
    await createApp("port-var", { image: "node:24-alpine" });
    await owner.put(`/services/${ids["port-var"]}/variables`, { text: "PORT=5000\n" });
    await startCommand("port-var", nodeServer("port app v1", "process.env.PORT"));
    const done = await deployAndWait("port-var");
    expect(done.status).toBe("active");
    const text = await deployLog(done.id);
    expect(text).toContain("Service port 5000: your PORT variable.");
    expect(text).toContain("Waiting for the app to listen on port 5000…");
    await serves("port-var.test.localhost", "port app v1");
    // What the runner reads, and how: in a container's network namespace, with nothing in the
    // image. The helper it may start is gone again.
    const container = (
      await HOST.must(
        `docker ps --filter label=dev.nearzero.deployment=${done.id} --format '{{.ID}}' | head -n 1`,
      )
    ).trim();
    const answer = (await harness.services.runners.command(
      serverId,
      "container.listening",
      { id: container },
      { timeoutMs: 60_000 },
    )) as { readable: boolean; via?: string; sockets?: { port: number; address: string }[] };
    console.log(`container.listening read the sockets through: ${answer.via}`);
    expect(answer.readable).toBe(true);
    // Node listens on :: (every address, IPv6 and IPv4) where the container has IPv6, else 0.0.0.0.
    const everywhere = (sockets: { port: number; address: string }[] | undefined) =>
      (sockets ?? []).some(
        (socket) => socket.port === 5000 && ["::", "0.0.0.0"].includes(socket.address),
      );
    expect(everywhere(answer.sockets)).toBe(true);
    expect((await HOST.must("docker ps -aq --filter name=nearzero-router-listen")).trim()).toBe("");
    // The same tables as the server's own /proc has them for the container's process.
    const pid = (await HOST.must(`docker inspect --format '{{.State.Pid}}' ${container}`)).trim();
    const tables = await HOST.must(`cat /proc/${pid}/net/tcp /proc/${pid}/net/tcp6`);
    expect(parseListening(tables)).toEqual(answer.sockets ?? []);
    expect(everywhere(parseListening(tables))).toBe(true);
  }, 600_000);

  test("an app that listens only on 127.0.0.1 fails with how to fix it, and the old version keeps answering", async () => {
    await startCommand("port-var", nodeServer("port app v2", "process.env.PORT, '127.0.0.1'"));
    const done = await deployAndWait("port-var");
    expect(done.status).toBe("failed");
    expect(done.error).toBe(
      'The app listens on 127.0.0.1:5000, which only the container itself can reach. Make it listen on 0.0.0.0, for example app.listen(port, "0.0.0.0").',
    );
    // The failed deployment keeps its log and the container's last output.
    expect(await deployLog(done.id)).toContain("port app v2 is listening");
    await serves("port-var.test.localhost", "port app v1");
    expect(
      (await HOST.must(`docker ps -aq --filter label=dev.nearzero.deployment=${done.id}`)).trim(),
    ).toBe("");
  }, 600_000);

  test("an app that never listens fails after the wait, and the old version keeps answering", async () => {
    await startCommand("port-var", "echo 'port app v3 is warming up'; exec sleep 3600");
    const before = { ...listenWait };
    // Deploys wait 2 minutes; the suite waits 20 seconds.
    listenWait.timeoutMs = 20_000;
    let done: Awaited<ReturnType<typeof deployAndWait>>;
    try {
      done = await deployAndWait("port-var");
    } finally {
      Object.assign(listenWait, before);
    }
    expect(done.status).toBe("failed");
    expect(done.error).toBe(
      "The new version is running, but nothing accepts connections on port 5000 after 20 seconds, so visitors would get Bad Gateway. Check its logs: it may be stuck before it starts its server, or exit its server on an error.",
    );
    expect(await deployLog(done.id)).toContain("port app v3 is warming up");
    await serves("port-var.test.localhost", "port app v1");
  }, 600_000);

  test("a worker that never listens deploys and redeploys, and the log names its hostname (32.29a)", async () => {
    await createApp("worker", { image: "node:24-alpine" });
    await startCommand("worker", "echo 'worker started'; exec sleep 3600");
    const before = { ...listenWait };
    // Its first deploy waits for it to listen: 2 minutes in deploys, 15 seconds here.
    listenWait.timeoutMs = 15_000;
    let first: Awaited<ReturnType<typeof deployAndWait>>;
    try {
      first = await deployAndWait("worker");
    } finally {
      Object.assign(listenWait, before);
    }
    expect(first.status).toBe("active");
    const firstLog = await deployLog(first.id);
    expect(firstLog).toContain("Waiting for the app to listen on port 3000…");
    expect(firstLog).toContain(
      "Nothing in the new version accepts connections on port 3000, so worker.test.localhost answers Bad Gateway. That's expected for a worker or a bot: remove its hostname on Domains so it isn't given one.",
    );
    const runningOf = async (deploymentId: string) =>
      (
        await HOST.must(
          `docker ps -q --filter label=dev.nearzero.deployment=${deploymentId} --filter status=running`,
        )
      ).trim();
    expect(await runningOf(first.id)).not.toBe("");

    // Its redeploy isn't checked: the running version accepts no connections, so nobody waits,
    // even with the deploys' own 2 minutes.
    const reply = await owner.post(`/services/${ids.worker}/deployments`, { redeploy: true });
    expect(reply.status).toBe(202);
    const began = Date.now();
    const again = await waitDeployment(reply.body.deployment.id);
    await log("deploy-worker-redeploy", await deployLog(again.id));
    expect(again.status).toBe("active");
    expect(Date.now() - began).toBeLessThan(listenWait.timeoutMs);
    const againLog = await deployLog(again.id);
    expect(againLog).toContain(
      "The running version accepts no connections, so the new one isn't checked for a listening port.",
    );
    expect(againLog).not.toContain("Waiting for the app to listen");
    expect(await runningOf(again.id)).not.toBe("");
    expect(
      (await HOST.must(`docker ps -aq --filter label=dev.nearzero.deployment=${first.id}`)).trim(),
    ).toBe("");
  }, 600_000);

  test("a typed port the app doesn't listen on fails naming both", async () => {
    const typed = await owner.patch(`/services/${ids["port-var"]}`, {
      settings: { servicePort: 3000 },
    });
    expect(typed.status).toBe(200);
    await startCommand("port-var", nodeServer("port app v4", "process.env.PORT"));
    const done = await deployAndWait("port-var");
    expect(done.status).toBe("failed");
    expect(done.error).toBe(
      "port-var.test.localhost sends traffic to port 3000, but the app listens on 5000. Change the port in Settings (or that hostname's port on Domains) so they match.",
    );
    expect(await deployLog(done.id)).toContain(
      "Settings say port 3000, but your PORT variable is 5000, and the app gets PORT=5000. Traffic goes to 3000.",
    );
    await serves("port-var.test.localhost", "port app v1");
  }, 600_000);

  test("an app that listens on one other port, with none typed, gets its traffic there", async () => {
    await createApp("port-moved", { image: "node:24-alpine" });
    await startCommand("port-moved", nodeServer("moved app", "8080"));
    const done = await deployAndWait("port-moved");
    expect(done.status).toBe("active");
    expect(await deployLog(done.id)).toContain(
      "The app listens on 8080, not 3000, so traffic goes to 8080.",
    );
    await serves("port-moved.test.localhost", "moved app");
    const view = (await owner.get(`/services/${ids["port-moved"]}`)).body.service;
    expect(view.settings).toMatchObject({ servicePort: 8080, servicePortSource: "listening" });
  }, 600_000);

  test("a deploy that would replace an automatic hostname and fails its port check leaves the old one serving the old version; a cancelled check too (32.28b)", async () => {
    // This case uses the real domains provider: automatic hostnames under apps.localhost, which
    // the router serves over plain HTTP (a name no public authority issues for).
    const saved = {
      providers: harness.services.hostnameProviders,
      platformDomain: harness.services.domains.platformDomain,
      dns: harness.services.domains.dns,
    };
    const nowhere = async (name: string): Promise<never> => {
      throw new LookupError("not_found", `${name} doesn't exist`);
    };
    harness.services.domains.platformDomain = "apps.localhost";
    harness.services.domains.dns = {
      resolve4: nowhere,
      resolve6: nowhere,
      resolveCname: nowhere,
      resolveNs: nowhere,
      soaSerialAt: nowhere,
    };
    harness.services.hostnameProviders = new HostnameProviders();
    registerDomainHostnames(harness.services);
    const wait = { ...listenWait };
    try {
      const id = await createApp("named", { image: "node:24-alpine" });
      await startCommand("named", nodeServer("named v1", "process.env.PORT"));
      const first = await deployAndWait("named");
      expect(first.status).toBe("active");
      const rowsOf = () =>
        harness.test.db
          .selectFrom("hostname")
          .select(["host", "route_key", "replace_on_deploy", "zone_id"])
          .where("service_id", "=", id)
          .execute();
      const [old] = await rowsOf();
      expect(old?.host).toMatch(/^[a-z][a-z0-9]{7}\.[a-z0-9-]+\.apps\.localhost$/);
      const oldHost = old?.host as string;
      await serves(oldHost, "named v1");

      // The environment's default became a DNS zone while the server's runner was away, so the
      // next deploy replaces the hostname (spec 10.8).
      const workspaceId = (await owner.get("/workspace")).body.workspace.id as string;
      await harness.test.db
        .updateTable("server")
        .set({ public_ipv4: "203.0.113.77" })
        .where("id", "=", serverId)
        .execute();
      const zone = await harness.test.db
        .insertInto("dns_zone")
        .values({
          workspace_id: workspaceId,
          name: "named-zone.example.net",
          admin_email: "hostmaster@named-zone.example.net",
          nameservers: ["ns1.named-zone.example.net", "ns2.named-zone.example.net"],
          health: JSON.stringify({}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await harness.test.db
        .insertInto("environment_hostname_default")
        .values({
          workspace_id: workspaceId,
          environment_id: environmentId,
          source: "zone",
          zone_id: zone.id,
          prefix: "",
        })
        .execute();
      await harness.test.db
        .updateTable("hostname")
        .set({ replace_on_deploy: true })
        .where("service_id", "=", id)
        .execute();
      const routesOf = () =>
        harness.test.db
          .selectFrom("router_route")
          .select(["key", "spec"])
          .where("target", "=", serverId)
          .where("key", "like", `s-${id}-%`)
          .orderBy("key")
          .execute();
      const recordsOf = () =>
        harness.test.db
          .selectFrom("dns_record")
          .select(["name", "value"])
          .where("zone_id", "=", zone.id)
          .where("hostname_id", "is not", null)
          .execute();
      const before = { rows: await rowsOf(), routes: await routesOf(), records: await recordsOf() };
      expect(before.records).toEqual([]);
      const routeFiles = async () =>
        (await HOST.must("ls /etc/nearzero/router"))
          .split("\n")
          .filter((name) => name.includes(id))
          .sort();
      const filesBefore = await routeFiles();
      expect(filesBefore).toHaveLength(1);

      // A version that never listens fails its check: nothing of its hostnames changed.
      await startCommand("named", "echo 'named v2 is warming up'; exec sleep 3600");
      listenWait.timeoutMs = 15_000;
      const failed = await deployAndWait("named");
      expect(failed.status).toBe("failed");
      const failedLog = await deployLog(failed.id);
      expect(failedLog).toContain("Waiting for the app to listen on port 3000…");
      expect(failedLog).not.toContain("was replaced by");
      expect({
        rows: await rowsOf(),
        routes: await routesOf(),
        records: await recordsOf(),
      }).toEqual(before);
      expect(await routeFiles()).toEqual(filesBefore);
      await serves(oldHost, "named v1");

      // Cancelled while it waits for the app to listen: the same.
      listenWait.timeoutMs = 120_000;
      const cancelledId = await startDeploy("named");
      await eventually(
        "the deploy to wait for the app to listen",
        async () => (await deployLog(cancelledId)).includes("Waiting for the app to listen"),
        300_000,
        500,
      );
      const cancel = await owner.post(`/deployments/${cancelledId}/cancel`, {});
      expect(cancel.status).toBe(200);
      const cancelled = await waitDeployment(cancelledId, 120_000);
      expect(cancelled.status).toBe("cancelled");
      expect({
        rows: await rowsOf(),
        routes: await routesOf(),
        records: await recordsOf(),
      }).toEqual(before);
      expect(await routeFiles()).toEqual(filesBefore);
      await serves(oldHost, "named v1");
      expect(
        (
          await HOST.must(`docker ps -aq --filter label=dev.nearzero.deployment=${cancelledId}`)
        ).trim(),
      ).toBe("");

      // A version that listens replaces it, after its check.
      listenWait.timeoutMs = wait.timeoutMs;
      await startCommand("named", nodeServer("named v3", "process.env.PORT"));
      const done = await deployAndWait("named");
      expect(done.status).toBe("active");
      const text = await deployLog(done.id);
      const replaced = text.indexOf(`${oldHost} was replaced by named.named-zone.example.net`);
      expect(replaced).toBeGreaterThan(text.indexOf("Waiting for the app to listen on port 3000…"));
      expect((await rowsOf()).map((row) => row.host)).toEqual(["named.named-zone.example.net"]);
      expect(await recordsOf()).toEqual([{ name: "named", value: "203.0.113.77" }]);
      await serves("named.named-zone.example.net", "named v3");
    } finally {
      Object.assign(listenWait, wait);
      harness.services.hostnameProviders = saved.providers;
      harness.services.domains.platformDomain = saved.platformDomain;
      harness.services.domains.dns = saved.dns;
    }
  }, 900_000);

  test("a Postgres is reached by its internal URL from the app and by its public port from outside", async () => {
    const created = await owner.post(`/environments/${environmentId}/services`, {
      kind: "postgres",
      name: "db",
      serverId,
    });
    expect(created.status).toBe(201);
    ids.db = created.body.service.id;
    const publicPort = created.body.service.publicPort as number;
    const done = await deployAndWait("db");
    expect(done.status).toBe("active");
    const connection = (await owner.post(`/services/${ids.db}/connection/reveal`, {})).body
      .connection;
    expect(connection.internal.url).toStartWith("postgresql://postgres:");
    await owner.put(`/services/${ids.web}/variables`, {
      text: `DATABASE_URL=${connection.internal.url}\nAPI_TOKEN=${BUILD_SECRET}\n`,
    });
    // The build never had the values on a command line, and the image doesn't carry them
    // (30b R2-05); the app still gets them when it runs.
    const watched = await commandLinesWith(BUILD_SECRET, () => deployAndWait("web"));
    expect(watched.result.status).toBe("active");
    expect(watched.seen).toEqual([]);
    const webImage = (await deployment(watched.result.id)).image as string;
    expect(await imageText(webImage)).not.toContain(BUILD_SECRET);
    expect(
      await eventually("the app to reach the database", async () => {
        const body = await curlHost("web.test.localhost", "/db");
        return body.includes("db reachable") ? body : null;
      }),
    ).toContain("db reachable");
    // psql runs from the database's own image: the runner dropped the postgres:18 tag it pulled
    // (only the labelled copy is kept), and --pull never keeps pull messages out of the output.
    const psqlImage = (
      await HOST.must(
        `docker ps --filter label=dev.nearzero.service=${ids.db} --format '{{.Image}}' | head -n 1`,
      )
    ).trim();
    expect(psqlImage).toStartWith("nearzero/");
    const inside = await HOST.must(
      `docker run --rm --pull never --network nearzero-edge ${psqlImage} psql '${connection.internal.url}' -tAc 'select 40 + 2'`,
    );
    expect(inside.trim()).toBe("42");
    // From a container on Docker's default network (not the app network), through the server's
    // own address on that network and the public port.
    const gateway = (
      await HOST.must("docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'")
    ).trim();
    const outsideUrl = connection.internal.url.replace(
      `@${connection.internal.host}:5432/`,
      `@${gateway}:${publicPort}/`,
    );
    const outside = await HOST.must(
      `docker run --rm --pull never ${psqlImage} psql '${outsideUrl}' -tAc 'select 43'`,
    );
    expect(outside.trim()).toBe("43");
  }, 900_000);

  test("Nixpacks: a secret never reaches a command line or the image; a public name does reach the build (R2-05)", async () => {
    const id = await createApp("web-nixpacks", { servicePort: 3000 });
    await useLocalRepository(id);
    await owner.put(`/services/${id}/build`, { builder: { type: "nixpacks" } });
    await owner.put(`/services/${id}/variables`, {
      text: `API_TOKEN=${BUILD_SECRET}\nNEXT_PUBLIC_SITE=${PUBLIC_VALUE}\n`,
    });
    // A first Nixpacks build downloads Nix packages: give a slow network time.
    const watched = await commandLinesWith(BUILD_SECRET, () =>
      deployAndWait("web-nixpacks", 1_700_000),
    );
    expect(watched.result.status).toBe("active");
    expect(watched.seen).toEqual([]);
    const view = await deployment(watched.result.id);
    expect(view.builder).toBe("nixpacks");
    const text = await imageText(view.image as string);
    expect(text).not.toContain(BUILD_SECRET);
    expect(text).toContain(PUBLIC_VALUE);
    await serves("web-nixpacks.test.localhost", "hello from v1");
    const container = (
      await HOST.must(
        `docker ps --filter label=dev.nearzero.service=${id} --format '{{.ID}}' | head -n 1`,
      )
    ).trim();
    expect((await HOST.must(`docker exec ${container} printenv API_TOKEN`)).trim()).toBe(
      BUILD_SECRET,
    );
  }, 1_800_000);

  test("a failing build leaves the old version serving", async () => {
    await commit("v2: a broken build", {
      Dockerfile: DOCKERFILE("RUN echo 'about to fail' && false"),
    });
    const done = await deployAndWait("web");
    expect(done.status).toBe("failed");
    await serves("web.test.localhost", "hello from v1");
    expect(await deployLog(done.id)).toContain("The Docker build failed");
  }, 900_000);

  test("a container that crashes right after start fails with its output", async () => {
    await commit("v3: crashes at start", {
      Dockerfile: DOCKERFILE(),
      "server.js": SERVER_JS("v3", 'console.log("boom: SECRET_KEY is missing"); process.exit(3);'),
    });
    const done = await deployAndWait("web");
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/exited with code 3|restarted/);
    expect(await deployLog(done.id)).toContain("boom: SECRET_KEY is missing");
    await serves("web.test.localhost", "hello from v1");
  }, 900_000);

  test("two webhook calls during a running build produce exactly two deploys", async () => {
    await commit("v4: a slow build", {
      Dockerfile: DOCKERFILE("RUN sleep 25 && echo v4"),
      "server.js": SERVER_JS("v4"),
    });
    const hook = await owner.post(`/services/${ids.web}/webhook`, {});
    const path = new URL(hook.body.url).pathname;
    const before = (await owner.get(`/services/${ids.web}/deployments`)).body.deployments.length;
    const manual = await startDeploy("web");
    // The source is fetched before the next commit is published.
    await eventually(
      "the source to be fetched",
      async () => (await deployLog(manual)).includes("Checked out"),
      300_000,
    );
    const v5 = await commit("v5: the newest page", {
      Dockerfile: DOCKERFILE("RUN sleep 25 && echo v5"),
      "server.js": SERVER_JS("v5"),
    });
    const call = () =>
      fetch(`http://127.0.0.1:${PORT}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ref: "refs/heads/main", after: v5 }),
      }).then(async (response) => ({
        status: response.status,
        body: (await response.json()) as { deploymentId: string; replaced: boolean },
      }));
    const first = await call();
    await Bun.sleep(3000);
    const second = await call();
    expect(first.status).toBe(202);
    expect(second.body.replaced).toBe(true);
    expect(second.body.deploymentId).toBe(first.body.deploymentId);
    await waitDeployment(manual);
    const last = await waitDeployment(first.body.deploymentId);
    await log("deploy-web-webhook", await deployLog(last.id));
    const after = (await owner.get(`/services/${ids.web}/deployments`)).body.deployments;
    expect(after.length - before).toBe(2);
    expect(last.status).toBe("active");
    expect((await deployment(last.id)).commit).toBe(v5);
    ids.v5 = v5;
    await serves("web.test.localhost", "hello from v5");
  }, 1_200_000);

  test("cancel stops a building deployment within 10 seconds and the running version keeps serving", async () => {
    await commit("v6: a very slow build", {
      Dockerfile: DOCKERFILE("RUN sleep 120 && echo v6"),
      "server.js": SERVER_JS("v6"),
    });
    const id = await startDeploy("web");
    await eventually(
      "the build to start",
      async () => {
        const text = await deployLog(id);
        return text.includes("sleep 120") ? text : null;
      },
      300_000,
    );
    const asked = Date.now();
    const cancelled = await owner.post(`/deployments/${id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    const done = await waitDeployment(id, 30_000);
    expect(done.status).toBe("cancelled");
    expect(Date.now() - asked).toBeLessThan(10_000);
    await serves("web.test.localhost", "hello from v5");
    // No build process is left behind on the server.
    expect((await HOST.exec("ps aux | grep -c '[b]uildx build'")).out.trim()).toBe("0");
  }, 600_000);

  test("runtime logs stream the app's output, and Reload restarts it", async () => {
    const response = await harness.app.request(
      `/api/v1/services/${ids.web}/logs?tail=100&follow=0`,
      {
        headers: {
          cookie: [...owner.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
        },
      },
    );
    const text = await response.text();
    expect(text).toContain("event: output");
    expect(text).toContain("listening on 3000");
    // Reload applies saved settings without fetching or building (30b R2-02).
    const before = (await owner.get(`/services/${ids.web}/deployments`)).body.deployments.find(
      (item: { status: string }) => item.status === "active",
    );
    const variables = (await owner.post(`/services/${ids.web}/variables/reveal`, {})).body
      .text as string;
    await owner.put(`/services/${ids.web}/variables`, {
      text: `${variables.replace(/\n?$/, "\n")}GREETING=reloaded at ${Date.now()}\n`,
    });
    const asked = Date.now();
    const reloaded = await owner.post(`/services/${ids.web}/reload`, {});
    expect(reloaded.status).toBe(200);
    expect(reloaded.body.message).toContain("Reloading with the saved settings");
    const done = await waitDeployment(reloaded.body.deploymentId, 120_000);
    expect(Date.now() - asked).toBeLessThan(60_000);
    await log("deploy-web-reload", await deployLog(done.id));
    expect(done.status).toBe("active");
    const view = await deployment(done.id);
    expect(view.trigger).toBe("reload");
    expect(view.commit).toBe(before.commit);
    expect(view.image).toBe(before.image);
    const reloadLog = await deployLog(done.id);
    expect(reloadLog).not.toContain("Fetching");
    expect(reloadLog).not.toContain("Building with");
    const container = (
      await HOST.must(
        `docker ps --filter label=dev.nearzero.deployment=${done.id} --format '{{.ID}}' | head -n 1`,
      )
    ).trim();
    expect((await HOST.must(`docker exec ${container} printenv GREETING`)).trim()).toStartWith(
      "reloaded at",
    );
    await serves("web.test.localhost", "hello from v5");
  }, 300_000);

  test("Redeploy rebuilds the running commit, not the branch's newer one (R2-09)", async () => {
    // The branch's newest commit is v6 (its build was cancelled); v5 runs.
    const reply = await owner.post(`/services/${ids.web}/deployments`, { redeploy: true });
    expect(reply.status).toBe(202);
    const done = await waitDeployment(reply.body.deployment.id);
    await log("deploy-web-redeploy", await deployLog(done.id));
    expect(done.status).toBe("active");
    const view = await deployment(done.id);
    expect(view.trigger).toBe("redeploy");
    expect(view.commit).toBe(ids.v5);
    expect(await deployLog(done.id)).toContain("Redeploy: rebuilding commit");
    await serves("web.test.localhost", "hello from v5");
  }, 900_000);

  test("Redeploy this version: back to A with its image kept builds nothing and fails no request, and a push waits for Resume (spec 33.2)", async () => {
    // A is the v5 that runs now; B is a newer version.
    const before = (await owner.get(`/services/${ids.web}/deployments`)).body.deployments as {
      id: string;
      status: string;
    }[];
    const a = before.find((item) => item.status === "active");
    if (!a) throw new Error("No active deployment of web.");
    expect((await deployment(a.id)).commit).toBe(ids.v5);
    const v7 = await commit("v7: a newer page", {
      Dockerfile: DOCKERFILE(),
      "server.js": SERVER_JS("v7"),
    });
    const b = await deployAndWait("web");
    expect(b.status).toBe("active");
    expect((await deployment(b.id)).commit).toBe(v7);
    await serves("web.test.localhost", "hello from v7");
    expect((await deployment(a.id)).can.rollback).toBe(true);
    const kept = (await owner.get(`/services/${ids.web}/kept-versions`)).body as {
      versions: { deploymentId: string; present: boolean }[];
    };
    expect(kept.versions.find((item) => item.deploymentId === a.id)?.present).toBe(true);

    // A request loop runs through the switch: every answer is one version or the other.
    let looping = true;
    const answers: string[] = [];
    const loop = (async () => {
      while (looping) answers.push(await curlHost("web.test.localhost"));
    })();
    const started = await owner.post(`/deployments/${a.id}/rollback`, {});
    expect(started.status).toBe(202);
    const rollbackId = started.body.deployment.id as string;
    let done: Awaited<ReturnType<typeof waitDeployment>>;
    try {
      done = await waitDeployment(rollbackId);
      await serves("web.test.localhost", "hello from v5");
      await Bun.sleep(2_000);
    } finally {
      looping = false;
      await loop;
    }
    const text = await deployLog(rollbackId);
    await log(`deploy-web-rollback-${rollbackId.slice(0, 8)}`, text);
    await log("rollback-answers", answers.join("\n---\n"));
    expect(done.status).toBe("active");
    expect(answers.length).toBeGreaterThan(10);
    expect(answers.filter((body) => !/hello from v[57]/.test(body))).toEqual([]);
    const view = await deployment(rollbackId);
    expect(view.trigger).toBe("rollback");
    expect(view.commit).toBe(ids.v5);
    expect(view.rollbackOf?.id).toBe(a.id);
    expect(text).toContain(
      `Using the image built for ${(ids.v5 as string).slice(0, 7)}; nothing is rebuilt.`,
    );
    expect(text).not.toContain("Automatic build:");
    expect((await deployment(b.id)).status).toBe("previous");
    ids.rollbackTarget = a.id;

    // A push after the rollback deploys nothing until Resume.
    const v8 = await commit("v8: pushed after the rollback", {
      Dockerfile: DOCKERFILE(),
      "server.js": SERVER_JS("v8"),
    });
    const hook = (await owner.get(`/services/${ids.web}/webhook`)).body as { url: string };
    const push = () =>
      fetch(`http://127.0.0.1:${PORT}${new URL(hook.url).pathname}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ref: "refs/heads/main", after: v8 }),
      }).then(async (response) => ({
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      }));
    const count = async () =>
      (await owner.get(`/services/${ids.web}/deployments`)).body.deployments.length as number;
    const deploymentsBefore = await count();
    const paused = await push();
    expect(paused.status).toBe(200);
    expect(paused.body).toEqual({ deployed: false, message: PUSH_DEPLOYS_PAUSED });
    expect(await count()).toBe(deploymentsBefore);
    expect(
      (await owner.get(`/services/${ids.web}`)).body.service.pushDeploysPaused?.deploymentId,
    ).toBe(rollbackId);
    await serves("web.test.localhost", "hello from v5");
    const resumed = await owner.post(`/services/${ids.web}/push-deploys/resume`, {});
    expect(resumed.status).toBe(200);
    expect((await owner.get(`/services/${ids.web}`)).body.service.pushDeploysPaused).toBeNull();
    const pushed = await push();
    expect(pushed.status).toBe(202);
    const last = await waitDeployment(pushed.body.deploymentId as string);
    expect(last.status).toBe("active");
    expect((await deployment(last.id)).commit).toBe(v8);
    await serves("web.test.localhost", "hello from v8");
  }, 1_800_000);

  test("Redeploy this version after its image was cleaned up builds it again from its commit (spec 33.2)", async () => {
    const target = ids.rollbackTarget as string;
    const image = (await deployment(target)).image as string;
    expect(image).toBeTruthy();
    await HOST.must(`docker image rm -f ${image}`);
    const kept = (await owner.get(`/services/${ids.web}/kept-versions`)).body as {
      versions: { deploymentId: string; present: boolean }[];
    };
    expect(kept.versions.find((item) => item.deploymentId === target)?.present).toBe(false);
    expect((await deployment(target)).can.rollback).toBe(true);
    const started = await owner.post(`/deployments/${target}/rollback`, {});
    expect(started.status).toBe(202);
    const done = await waitDeployment(started.body.deployment.id);
    const text = await deployLog(done.id);
    await log(`deploy-web-rebuild-${done.id.slice(0, 8)}`, text);
    expect(done.status).toBe("active");
    expect(text).toContain(
      `The image for ${(ids.v5 as string).slice(0, 7)} was cleaned up, so it is built again.`,
    );
    expect(text).toContain("Automatic build: using the Dockerfile");
    expect((await deployment(done.id)).commit).toBe(ids.v5);
    await serves("web.test.localhost", "hello from v5");
    // The tests after this one push nothing, but leave the service as it was.
    expect((await owner.post(`/services/${ids.web}/push-deploys/resume`, {})).status).toBe(200);
  }, 1_200_000);

  test("everything the runner made carries Nearzero's labels, so uninstall finds it (spec 3.3)", async () => {
    const label = '{{index .Config.Labels "dev.nearzero.managed"}}';
    // Every service container runs an image labelled as Nearzero's.
    const containers = (await HOST.must("docker ps -aq --filter label=dev.nearzero.service"))
      .trim()
      .split("\n");
    expect(containers.length).toBeGreaterThanOrEqual(4);
    for (const id of containers) {
      const image = (await HOST.must(`docker inspect --format '{{.Config.Image}}' ${id}`)).trim();
      expect(image).toStartWith("nearzero/");
      expect((await HOST.must(`docker image inspect --format '${label}' ${image}`)).trim()).toBe(
        "true",
      );
    }
    // A pulled image that wasn't on the server before is kept only under Nearzero's name.
    expect((await HOST.exec("docker image inspect nginx:alpine")).code).not.toBe(0);
    // The BuildKit builder Railpack used and its cache volume: none with the containerd image
    // store, which new Docker installs use (Docker's own builder does Railpack's merges there).
    const builder = await HOST.must(
      "docker ps -a --filter label=dev.nearzero.component=builder --format '{{.Names}} {{.Label \"dev.nearzero.managed\"}}'",
    );
    const store = await HOST.must("docker info --format '{{json .DriverStatus}}'");
    if (store.includes("io.containerd.snapshotter")) {
      expect(builder.trim()).toBe("");
    } else {
      expect(builder.trim()).toBe("nearzero-buildkit true");
      const builderImage = (
        await HOST.must("docker inspect --format '{{.Config.Image}}' nearzero-buildkit")
      ).trim();
      expect(
        (await HOST.must(`docker image inspect --format '${label}' ${builderImage}`)).trim(),
      ).toBe("true");
      const volume = await HOST.must(
        "docker volume inspect --format '{{index .Labels \"dev.nearzero.managed\"}}' nearzero-buildkit-state",
      );
      expect(volume.trim()).toBe("true");
    }
    // The private network.
    const network = await HOST.must(
      "docker network inspect --format '{{index .Labels \"dev.nearzero.managed\"}}' nearzero-edge",
    );
    expect(network.trim()).toBe("true");
    // Every volume on the server is Nearzero's.
    const unlabelled = await HOST.must(
      `for v in $(docker volume ls -q); do [ "$(docker volume inspect --format '{{index .Labels "dev.nearzero.managed"}}' "$v")" = true ] || echo "$v"; done`,
    );
    expect(unlabelled.trim()).toBe("");
  }, 120_000);

  test("a Nixpacks build that fails on its Node.js version is tried once more with the next one (spec 32.15)", async () => {
    // A package of the app's own needs Node.js 22, and engine-strict is on: on the Node.js
    // Nixpacks picks by default (18) npm stops with EBADENGINE. Nothing comes from the network
    // but Nixpacks' own packages, so the failure is the same every time.
    await commit("node-retry: a package that needs Node.js 22", {
      "node-retry/package.json": `${JSON.stringify(
        {
          name: "node-retry",
          version: "1.0.0",
          private: true,
          scripts: { start: "node server.js" },
          dependencies: { "needs-node-22": "file:./needs-node-22" },
        },
        null,
        2,
      )}\n`,
      "node-retry/.npmrc": "engine-strict=true\n",
      "node-retry/needs-node-22/package.json": `${JSON.stringify(
        { name: "needs-node-22", version: "1.0.0", engines: { node: ">=22" } },
        null,
        2,
      )}\n`,
      "node-retry/server.js": SERVER_JS("node-retry"),
    });
    const id = await createApp("node-retry", { servicePort: 3000 });
    await useLocalRepository(id, "node-retry");
    await owner.put(`/services/${id}/build`, { builder: { type: "nixpacks" } });
    const done = await deployAndWait("node-retry", 1_700_000);
    const text = await deployLog(done.id);
    expect(text).toContain("The build failed on its Node.js version: npm needs Node.js >=22");
    expect(text).toContain(
      "Trying once more with Node.js 22, the next version Nixpacks supports (NIXPACKS_NODE_VERSION=22).",
    );
    expect(text).toContain("The build with Node.js 22 worked.");
    expect(done.status).toBe("active");
    await serves("node-retry.test.localhost", "hello from node-retry");
    const container = (
      await HOST.must(
        `docker ps --filter label=dev.nearzero.service=${id} --format '{{.ID}}' | head -n 1`,
      )
    ).trim();
    expect((await HOST.must(`docker exec ${container} node --version`)).trim()).toStartWith("v22.");
  }, 1_800_000);

  test("deleting the project leaves nothing of it on the server", async () => {
    const plan = await owner.get(`/projects/${projectId}/delete-plan`);
    expect(plan.status).toBe(200);
    const started = await owner.post(`/projects/${projectId}/delete`, {
      fingerprint: plan.body.plan.fingerprint,
      confirm: "Demo",
    });
    expect(started.status).toBe(202);
    const run = await eventually(
      "the delete to finish",
      async () => {
        const reply = await owner.get(`/delete-runs/${started.body.run.id}`);
        return reply.body.run.state === "running" ? null : reply.body.run;
      },
      300_000,
      1000,
    );
    await log("delete-run", JSON.stringify(run, null, 2));
    expect(run.state).toBe("succeeded");
    const containers = await HOST.must("docker ps -aq --filter label=dev.nearzero.service");
    expect(containers.trim()).toBe("");
    const volumes = await HOST.must("docker volume ls -q --filter label=dev.nearzero.service");
    expect(volumes.trim()).toBe("");
    // Only the shared BuildKit builder's image is left under Nearzero's name.
    const images = await HOST.must(
      "docker images --format '{{.Repository}}' | grep '^nearzero/' | grep -v '^nearzero/buildkit$' || true",
    );
    expect(images.trim()).toBe("");
    const folders = await HOST.must("ls -A /var/lib/nearzero-runner/work/apps 2>/dev/null || true");
    expect(folders.trim()).toBe("");
    const routes = await HOST.must("ls /etc/nearzero/router | grep '^route-s-' || true");
    expect(routes.trim()).toBe("");
    const rows = await harness.test.db.selectFrom("deployment").select("status").execute();
    expect(new Set(rows.map((row) => row.status))).toEqual(new Set(["removed"]));
  }, 600_000);
});
