import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEARZERO_LABELS } from "@nearzero/shared";
import {
  BUILD_CACHE_FILE,
  readBuildCacheRecord,
  recordBuildCache,
  withBuildCacheRecorded,
} from "../src/builds/build-cache.ts";
import { type CommandContext, CommandError, handlerFor } from "../src/commands.ts";
import { missingImages, recordNewImages } from "../src/compose/handlers.ts";
import { type DockerClient, DockerError } from "../src/docker/client.ts";
import { silentLog } from "../src/log.ts";
import { Router } from "../src/router/router.ts";
import {
  removalScript,
  SERVER_FILES,
  setupAddedScript,
  type UninstallDeps,
  uninstallServer,
} from "../src/uninstall/handlers.ts";
import { SETUP_ADDED_BLOCK, scriptBlock } from "../src/uninstall/setup-added.ts";

/**
 * `server.uninstall` (spec 32.10) against a pretend Docker: it removes what carries Nearzero's
 * label, the networks of its Compose stacks, what it recorded pulling and the build cache it
 * recorded making, and nothing else; then it starts the removal of its own files outside its
 * service.
 */

const EDITION = { [NEARZERO_LABELS.edition]: "1", [NEARZERO_LABELS.managed]: "true" };
const PROJECT = "com.docker.compose.project";

interface Thing {
  id: string;
  name: string;
  labels: Record<string, string>;
  image?: string;
  /** Networks and volumes something else still uses refuse to go. */
  inUse?: boolean;
}

function pretendDocker() {
  const containers: Thing[] = [
    { id: "c1", name: "web-abc123", labels: EDITION, image: "nearzero/web:1" },
    {
      id: "c2",
      name: "shop-db-1",
      labels: { ...EDITION, [PROJECT]: "shop" },
      image: "postgres:16",
    },
    { id: "c3", name: "nearzero-router", labels: EDITION, image: "traefik:v3" },
    { id: "c4", name: "mine", labels: { [PROJECT]: "mine" }, image: "nginx:mine" },
  ];
  const networks: Thing[] = [
    { id: "n1", name: "nearzero-edge", labels: EDITION },
    { id: "n2", name: "shop_default", labels: { [PROJECT]: "shop" } },
    { id: "n3", name: "blog_default", labels: { [PROJECT]: "blog" } },
    { id: "n4", name: "mine_default", labels: { [PROJECT]: "mine" } },
    { id: "n5", name: "bridge", labels: {} },
  ];
  const volumes: Thing[] = [
    { id: "v1", name: "shop_data", labels: { ...EDITION, [PROJECT]: "shop" } },
    { id: "v2", name: "nearzero-web-uploads", labels: EDITION },
    { id: "v3", name: "mine_data", labels: { [PROJECT]: "mine" } },
  ];
  const images: Thing[] = [
    { id: "sha256:i1", name: "nearzero/web:1", labels: EDITION },
    { id: "sha256:i2", name: "nearzero/shared:1", labels: EDITION },
    { id: "sha256:i3", name: "paketobuildpacks/builder:base", labels: {} },
    { id: "sha256:i4", name: "nginx:mine", labels: {} },
    { id: "sha256:i5", name: "postgres:16", labels: {} },
  ];
  let cache = ["aaa111", "bbb222", "ccc333", "mine999"];
  /** Records a newer one builds on: they go only after it. */
  const parentOf: Record<string, string> = { aaa111: "bbb222" };
  const calls: string[] = [];
  const has = (thing: Thing, wanted: string[]) =>
    wanted.every((label) => {
      const [key, value] = label.split("=");
      return thing.labels[key as string] === value;
    });
  const docker = {
    async listContainers(options: { all?: boolean; labels?: string[] }) {
      return containers
        .filter((one) => has(one, options.labels ?? []))
        .map((one) => ({ Id: one.id, Names: [`/${one.name}`], Labels: one.labels }));
    },
    async removeContainer(id: string, options: { force?: boolean }) {
      calls.push(`rm container ${id}${options.force ? " --force" : ""}`);
      const index = containers.findIndex((one) => one.id === id);
      if (index < 0) throw new DockerError(404, "no such container");
      containers.splice(index, 1);
    },
    async listNetworks(labels: string[]) {
      return networks
        .filter((one) => has(one, labels))
        .map((one) => ({ Id: one.id, Name: one.name, Labels: one.labels }));
    },
    async removeNetwork(id: string) {
      calls.push(`rm network ${id}`);
      const index = networks.findIndex((one) => one.id === id);
      if (networks[index]?.inUse) throw new DockerError(403, "network has active endpoints");
      networks.splice(index, 1);
    },
    async listVolumes(labels: string[]) {
      return volumes
        .filter((one) => has(one, labels))
        .map((one) => ({ Name: one.name, Labels: one.labels }));
    },
    async removeVolume(name: string) {
      calls.push(`rm volume ${name}`);
      const index = volumes.findIndex((one) => one.name === name);
      if (volumes[index]?.inUse) throw new DockerError(409, "volume is in use");
      volumes.splice(index, 1);
    },
    async listImages(options: { labels?: string[] }) {
      return images
        .filter((one) => has(one, options.labels ?? []))
        .map((one) => ({ Id: one.id, RepoTags: [one.name], Labels: one.labels }));
    },
    async imageExists(reference: string) {
      return images.some((one) => one.name === reference || one.id === reference);
    },
    async containersUsing(image: string) {
      const named = images.find((one) => one.id === image || one.name === image)?.name;
      return containers.filter((one) => one.image === named).map((one) => one.id);
    },
    async removeImage(reference: string, force = false) {
      calls.push(`rm image ${reference}${force ? " --force" : ""}`);
      const index = images.findIndex((one) => one.id === reference || one.name === reference);
      if (index < 0) throw new DockerError(404, "no such image");
      images.splice(index, 1);
    },
    async buildCacheIds() {
      return [...cache];
    },
    async pruneBuildCacheRecord(id: string) {
      calls.push(`prune cache ${id}`);
      if (
        Object.entries(parentOf).some(([parent, child]) => parent === id && cache.includes(child))
      )
        return { SpaceReclaimed: 0 };
      cache = cache.filter((one) => one !== id);
      return { SpaceReclaimed: 1 };
    },
  };
  return {
    docker,
    calls,
    containers,
    networks,
    volumes,
    images,
    get cache() {
      return cache;
    },
  };
}

let work = "";
let retired = 0;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "nz1-uninstall-"));
  retired = 0;
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

function context(world: ReturnType<typeof pretendDocker>, containerized = false): CommandContext {
  return {
    docker: world.docker,
    router: {
      retire: async () => {
        retired++;
      },
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    workDirectory: work,
    dockerSocket: "/var/run/docker.sock",
    containerized,
    buildersDir: join(work, "builders"),
    controlFetch: async () => new Response(null),
    signal: new AbortController().signal,
    stream: null,
  } as unknown as CommandContext;
}

function deps(overrides: Partial<UninstallDeps> = {}, setupSays = "") {
  const ran: string[][] = [];
  const detached: string[][] = [];
  const scripts: string[] = [];
  const captured: string[][] = [];
  const value: UninstallDeps = {
    uid: () => 0,
    run: async (argv) => {
      ran.push([...argv]);
      return true;
    },
    detach: async (argv) => {
      detached.push([...argv]);
      return true;
    },
    writeScript: async (text) => {
      scripts.push(text);
      return "/tmp/nearzero-uninstall-test.sh";
    },
    capture: async (argv) => {
      captured.push([...argv]);
      return setupSays;
    },
    systemd: async () => true,
    firewall: async () => ({ removed: [{ port: 8080 }], notRemoved: [] }),
    pid: 4242,
    ...overrides,
  };
  return { value, ran, detached, scripts, captured };
}

async function recorded(world: ReturnType<typeof pretendDocker>) {
  await writeFile(join(work, "pulled-images"), "paketobuildpacks/builder:base\nnginx:mine\n");
  await recordBuildCache(join(work, BUILD_CACHE_FILE), ["aaa111", "bbb222", "ccc333"]);
  // A stack deployed earlier whose containers are gone, and a folder that isn't a project name.
  await mkdir(join(work, "compose", "blog"), { recursive: true });
  await mkdir(join(work, "compose", "Not A Project"), { recursive: true });
  return world;
}

describe("server.uninstall (spec 32.10)", () => {
  test("removes what Nearzero created, found by its labels and records, and nothing else", async () => {
    const world = await recorded(pretendDocker());
    const { value, ran, scripts } = deps();
    const answer = await uninstallServer({ delaySeconds: 5 }, context(world), value);
    expect(retired).toBe(1);
    // Containers: its own, with their anonymous volumes; never the person's.
    expect(world.containers.map((one) => one.name)).toEqual(["mine"]);
    expect(world.calls).toContain("rm container c1 --force");
    // Networks: its own, and its stacks' (shop by a container, blog by its folder).
    expect(world.networks.map((one) => one.name)).toEqual(["mine_default", "bridge"]);
    // Volumes: those carrying its label.
    expect(world.volumes.map((one) => one.name)).toEqual(["mine_data"]);
    // Images: its own and the builder it pulled; nginx:mine, a recorded pull the person's
    // container uses, and postgres:16, never recorded, stay.
    expect(world.images.map((one) => one.name)).toEqual(["nginx:mine", "postgres:16"]);
    // Build cache: what it recorded, the record another builds on after it; never the person's.
    expect(world.cache).toEqual(["mine999"]);
    expect(world.calls.filter((call) => call.startsWith("prune cache"))).not.toContain(
      "prune cache mine999",
    );
    expect(answer).toEqual({
      removed: {
        containers: 3,
        volumes: 2,
        networks: 3,
        images: 3,
        buildCache: 3,
        firewallRules: 1,
      },
      kept: ["the image nginx:mine, which a container that isn't Nearzero's uses"],
      files: "removing",
      setupRemoved: [],
    });
    // Its files go after it answered, in a unit of their own (stopping its service would stop
    // a child of it).
    expect(scripts[1]).toBe(removalScript({ delaySeconds: 5, runnerPid: 4242, setupPlugins: [] }));
    expect(ran).toHaveLength(1);
    expect(ran[0]?.slice(0, 2)).toEqual(["systemd-run", "--unit"]);
    expect(ran[0]?.slice(-2)).toEqual(["/bin/sh", "/tmp/nearzero-uninstall-test.sh"]);
  });

  test("a network or volume something else still uses stays, and is named", async () => {
    const world = pretendDocker();
    (world.networks[0] as Thing).inUse = true;
    (world.volumes[1] as Thing).inUse = true;
    const answer = await uninstallServer({ delaySeconds: 0 }, context(world), deps().value);
    expect(answer.kept).toContain("the network nearzero-edge, which something else still uses");
    expect(answer.kept).toContain(
      "the volume nearzero-web-uploads, which something else still uses",
    );
  });

  test("the buildpacks caches pack named itself for Nearzero's apps here go; the person's stay (32.24, 32.28f)", async () => {
    const world = pretendDocker();
    const inUse = "pack-cache-nearzero_blog-q1w2e3_0badf00d-00112233aabb.launch";
    const unknown = "pack-cache-nearzero_other-z9y8x7_1a2b3c4d-0123456789ab.launch";
    world.volumes.push(
      { id: "p1", name: "pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.launch", labels: {} },
      {
        id: "p2",
        name: "pack-cache-nearzero_shop-c_o_nsole-x1y2z3_deadbeef-ba9876543210.launch",
        labels: {},
      },
      { id: "p3", name: inUse, labels: {}, inUse: true },
      { id: "p4", name: "pack-cache-myapp_latest-0123456789ab.launch", labels: {} },
      { id: "p5", name: "pack-cache-nearzero_web_latest-0123456789ab.launch", labels: {} },
      // Nearzero's runners never made build or kaniko caches: such names aren't its.
      {
        id: "p6",
        name: "pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.build",
        labels: {},
      },
      // Named like Nearzero's, for an app Nearzero never ran here.
      { id: "p7", name: unknown, labels: {} },
    );
    // web-abc123 was built here (its folder); the control plane names the other two.
    await mkdir(join(work, "apps", "web-abc123"), { recursive: true });
    const answer = await uninstallServer(
      { delaySeconds: 0, apps: ["shop-console-x1y2z3", "blog-q1w2e3"] },
      context(world),
      deps().value,
    );
    expect(world.volumes.map((one) => one.name)).toEqual([
      "mine_data",
      inUse,
      "pack-cache-myapp_latest-0123456789ab.launch",
      "pack-cache-nearzero_web_latest-0123456789ab.launch",
      "pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.build",
      unknown,
    ]);
    // Its two labelled volumes and two of pack's; the one a container uses is named, and so is
    // the one whose app Nearzero doesn't know.
    expect(answer.removed.volumes).toBe(4);
    expect(answer.kept).toContain(
      `the volume ${inUse}, which a container that isn't Nearzero's uses`,
    );
    expect(answer.kept).toContain(
      `the volume ${unknown}, named like a build cache of Nearzero's but for an app Nearzero didn't run on this server`,
    );
    expect(answer.kept.join("\n")).not.toContain(".build");
  });

  test("32.28f: with no app known, no pack cache is taken for Nearzero's", async () => {
    const world = pretendDocker();
    const ours = "pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.launch";
    world.volumes.push({ id: "p1", name: ours, labels: {} });
    const answer = await uninstallServer({ delaySeconds: 0 }, context(world), deps().value);
    expect(world.volumes.map((one) => one.name)).toContain(ours);
    expect(world.calls).not.toContain(`rm volume ${ours}`);
    expect(answer.kept.some((line) => line.startsWith(`the volume ${ours}, named like`))).toBe(
      true,
    );
  });

  test("32.28e: what setup added goes before it answers, and the answer names it", async () => {
    const world = pretendDocker();
    const { value, scripts, captured } = deps(
      {},
      "nzu-setup-removed=the ufw rule allowing 80/tcp\nnoise\nnzu-setup-removed=the Docker CLI plugin docker-compose\n",
    );
    const answer = await uninstallServer(
      { delaySeconds: 0, setupPlugins: ["docker-compose"] },
      context(world),
      value,
    );
    expect(answer.setupRemoved).toEqual([
      "the ufw rule allowing 80/tcp",
      "the Docker CLI plugin docker-compose",
    ]);
    // Run as root, now, before the removal script that runs after the answer.
    expect(captured).toEqual([["/bin/sh", "/tmp/nearzero-uninstall-test.sh"]]);
    expect(scripts[0]).toBe(setupAddedScript({ setupPlugins: ["docker-compose"] }));
    expect(scripts[0]).toContain(SETUP_ADDED_BLOCK);
    expect(scripts[0]).toContain("NZU_SETUP_PLUGINS='docker-compose'\nnzu_remove_setup_added\n");
    // The plugins a setup before 1.1.0-dev installed went then: the removal script leaves them
    // (spec 32.29b), unless that couldn't run.
    expect(scripts[1]).toContain("NZU_SETUP_PLUGINS=''\nnzu_remove_setup_added\n");
    const failed = deps({ capture: async () => null });
    await uninstallServer(
      { delaySeconds: 0, setupPlugins: ["docker-compose"] },
      context(pretendDocker()),
      failed.value,
    );
    expect(failed.scripts[1]).toContain(
      "NZU_SETUP_PLUGINS='docker-compose'\nnzu_remove_setup_added\n",
    );
    const parsed = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(scripts[0]) });
    expect(parsed.exitCode).toBe(0);
  });

  test("32.28e: only the plugins setup installs are ever named to the script", () => {
    const script = setupAddedScript({
      setupPlugins: ["docker-buildx", "../../bin/sh", "docker-compose'; rm -rf /"],
    });
    expect(script).toContain("NZU_SETUP_PLUGINS='docker-buildx'\n");
    expect(removalScript({ delaySeconds: 0, runnerPid: 0 })).toContain("NZU_SETUP_PLUGINS=''\n");
  });

  test("32.28e: on the Nearzero host's machine, a server's runner removes nothing", async () => {
    const world = pretendDocker();
    world.containers.push({
      id: "c9",
      name: "nearzero-control",
      labels: { ...EDITION, "dev.nearzero.component": "control" },
      image: "ghcr.io/nearzero/control:1",
    });
    const { value, scripts, detached, ran } = deps();
    const answer = await uninstallServer({ delaySeconds: 0 }, context(world), value);
    expect(answer).toEqual({
      removed: {
        containers: 0,
        volumes: 0,
        networks: 0,
        images: 0,
        buildCache: 0,
        firewallRules: 0,
      },
      kept: [],
      files: "kept",
      nearzeroHost: true,
    });
    expect(world.calls).toEqual([]);
    expect(world.containers).toHaveLength(5);
    expect(retired).toBe(0);
    expect([scripts, detached, ran]).toEqual([[], [], []]);
  });

  test("the Nearzero host's runner refuses: the uninstaller there removes it", async () => {
    const world = pretendDocker();
    const promise = uninstallServer({ delaySeconds: 0 }, context(world, true), deps().value);
    await expect(promise).rejects.toBeInstanceOf(CommandError);
    await expect(promise).rejects.toThrow("the uninstaller on the host removes it");
    expect(world.calls).toEqual([]);
    expect(retired).toBe(0);
  });

  test("without root, it uses sudo; without sudo its files stay (no_rights)", async () => {
    const withSudo = deps({ uid: () => 1000, systemd: async () => false });
    const answer = await uninstallServer(
      { delaySeconds: 0 },
      context(pretendDocker()),
      withSudo.value,
    );
    expect(answer.files).toBe("removing");
    expect(withSudo.ran).toEqual([["sudo", "-n", "true"]]);
    expect(withSudo.detached).toEqual([
      ["sudo", "-n", "--", "setsid", "/bin/sh", "/tmp/nearzero-uninstall-test.sh"],
    ]);

    const noSudo = deps({ uid: () => 1000, run: async () => false });
    const refused = await uninstallServer(
      { delaySeconds: 0 },
      context(pretendDocker()),
      noSudo.value,
    );
    expect(refused.files).toBe("no_rights");
    expect(noSudo.scripts).toEqual([]);
  });

  test("without systemd-run it detaches with setsid, else plain sh", async () => {
    const noUnit = deps({ run: async () => false });
    await uninstallServer({ delaySeconds: 0 }, context(pretendDocker()), noUnit.value);
    expect(noUnit.detached[0]).toEqual(["setsid", "/bin/sh", "/tmp/nearzero-uninstall-test.sh"]);
    let tries = 0;
    const noSetsid = deps({
      systemd: async () => false,
      detach: async (argv) => {
        tries++;
        return argv[0] !== "setsid";
      },
    });
    const answer = await uninstallServer(
      { delaySeconds: 0 },
      context(pretendDocker()),
      noSetsid.value,
    );
    expect(tries).toBe(2);
    expect(answer.files).toBe("removing");
  });

  test("the removal script stops the service, then removes exactly setup's files", async () => {
    const script = removalScript({ delaySeconds: 7, runnerPid: 321 });
    expect(script).toContain("sleep 7\n");
    expect(script).toContain("systemctl disable --now nearzero-runner.service");
    expect(script).toContain(`rm -f ${SERVER_FILES.systemdUnit}`);
    expect(script).toContain("rc-update del nearzero-runner default");
    expect(script).toContain(" 321; do");
    expect(script).toContain(
      "rm -rf /etc/nearzero /var/lib/nearzero-runner /var/lib/nearzero /usr/local/lib/nearzero\n",
    );
    // The runner, with the one an update kept and one it staged (spec 32.25).
    expect(script).toContain(
      "rm -f /usr/local/bin/nearzero-runner /usr/local/bin/nearzero-runner.previous /usr/local/bin/nearzero-runner.new /var/log/nearzero-runner.log /run/nearzero-runner.pid\n",
    );
    // Automatic security updates go too: the server gets its own update settings back (46.2).
    expect(script).toContain("systemctl disable --now nearzero-security-updates.timer");
    for (const file of SERVER_FILES.securityFiles) {
      expect(script).toContain(file);
    }
    // The same ones the uninstaller removes.
    const uninstaller = await readFile(
      join(import.meta.dir, "..", "..", "installer", "uninstall.sh"),
      "utf8",
    );
    expect(uninstaller).toContain(
      "zz-nearzero-security-updates /etc/needrestart/conf.d/52nearzero.conf",
    );
    // Nothing broad: every path it removes is one of Nearzero's.
    for (const line of script.split("\n").filter((one) => /^rm /.test(one))) {
      for (const path of line.split(" ").slice(2)) {
        expect(path === '"$0"' || path.includes("nearzero")).toBe(true);
      }
    }
  });

  test("it removes what setup added as the uninstaller does, before the list of it goes (32.23b)", async () => {
    const uninstaller = await readFile(
      join(import.meta.dir, "..", "..", "installer", "uninstall.sh"),
      "utf8",
    );
    // The runner's copy (setup-added.sh) is the uninstaller's block, word for word; when it
    // isn't, run bun installer/scripts/embed.ts.
    const block = scriptBlock(uninstaller, "NEARZERO_SETUP_ADDED");
    expect(SETUP_ADDED_BLOCK).toBe(block);
    expect(block).toContain("nzu_remove_setup_added() {");
    const script = removalScript({ delaySeconds: 0, runnerPid: 0 });
    expect(script).toContain(block);
    const call = script.indexOf("\nnzu_remove_setup_added\n");
    expect(call).toBeGreaterThan(script.indexOf(block));
    expect(call).toBeLessThan(script.indexOf("\nrm -rf "));
    // It writes nothing: the script's output goes nowhere, and the uninstaller prints the list.
    expect(block).not.toMatch(/\bprintf\b|\becho\b/);
    const parsed = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(script) });
    expect(parsed.exitCode).toBe(0);
  });

  test("the command is in the runner's table, so the control plane can send it", () => {
    expect(handlerFor("server.uninstall")).toBeDefined();
  });
});

describe("what setup added is removed once (spec 32.29b)", () => {
  /**
   * Both scripts, run for real against a pretend server in a temporary folder: their paths point
   * there, and ufw, firewall-cmd and iptables are stand-ins that write each call down.
   */
  test("the list is used before the answer; the removal script after it skips what that removed", async () => {
    const root = await mkdtemp(join(tmpdir(), "nz1-setup-once-"));
    try {
      const bin = join(root, "usr/local/sbin");
      const plugins = join(root, "usr/local/lib/docker/cli-plugins");
      const calls = join(root, "calls");
      await mkdir(bin, { recursive: true });
      await mkdir(plugins, { recursive: true });
      await mkdir(join(root, "var/lib/nearzero"), { recursive: true });
      for (const name of ["ufw", "firewall-cmd", "iptables"]) {
        await writeFile(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >>'${calls}'\n`, {
          mode: 0o755,
        });
      }
      await writeFile(
        join(root, "var/lib/nearzero/setup-added"),
        "firewall ufw 80/tcp\nfirewall firewalld 443/tcp\nfirewall iptables 443/udp\ncli-plugin docker-compose\n",
      );
      for (const plugin of ["docker-compose", "docker-buildx"]) {
        await writeFile(join(plugins, plugin), "setup's");
      }
      // Every path the scripts name is the pretend server's; the stand-ins come first on PATH.
      const inRoot = (text: string) =>
        text.replace(/(?<=[\s"'=])\/(etc|var|run|usr\/local)\//g, `${root}/$1/`);
      const env = { PATH: `${bin}:/usr/sbin:/usr/bin:/sbin:/bin` };
      let scripts = 0;
      const value: UninstallDeps = {
        uid: () => 0,
        run: async () => false,
        // Run to its end here, so the test can look at what it did.
        detach: async (argv) => Bun.spawnSync([...argv.slice(-2)], { env }).exitCode === 0,
        writeScript: async (text) => {
          const local = inRoot(text);
          expect(local.split(root).join("<root>")).not.toMatch(
            /[\s"'=]\/(etc|var|run|usr\/local)\//,
          );
          const path = join(root, `script-${scripts++}.sh`);
          await writeFile(path, local, { mode: 0o700 });
          return path;
        },
        capture: async (argv) => {
          const ran = Bun.spawnSync([...argv], { env });
          // Between the two, the person installs plugins of their own under the same names.
          for (const plugin of ["docker-compose", "docker-buildx"]) {
            await writeFile(join(plugins, plugin), "theirs");
          }
          return ran.exitCode === 0 ? ran.stdout.toString() : null;
        },
        systemd: async () => false,
        firewall: async () => ({ removed: [], notRemoved: [] }),
        pid: 0,
      };
      const answer = await uninstallServer(
        { delaySeconds: 0, setupPlugins: ["docker-buildx"] },
        context(pretendDocker()),
        value,
      );
      expect(answer.files).toBe("removing");
      expect(answer.setupRemoved).toEqual([
        "the ufw rule allowing 80/tcp",
        "the firewalld rule allowing 443/tcp",
        "the iptables rule allowing 443/udp",
        "the Docker CLI plugin docker-compose",
        "the Docker CLI plugin docker-buildx",
      ]);
      // The removal script ran: Nearzero's folders are gone.
      expect(scripts).toBe(2);
      expect(
        await readFile(join(root, "var/lib/nearzero/setup-added"), "utf8").catch(() => null),
      ).toBe(null);
      // Each rule went once: an identical rule the person added since stays.
      expect((await readFile(calls, "utf8")).trim().split("\n")).toEqual([
        "ufw delete allow 80/tcp",
        "firewall-cmd --permanent --remove-port=443/tcp",
        "iptables -D INPUT -p udp --dport 443 -j ACCEPT",
        "firewall-cmd --reload",
      ]);
      // And each plugin: the person's own, put there since, stay.
      for (const plugin of ["docker-compose", "docker-buildx"]) {
        expect(await readFile(join(plugins, plugin), "utf8")).toBe("theirs");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("the build cache Nearzero's builds make (spec 32.10)", () => {
  test("records only what appeared while a build ran, even when it failed", async () => {
    let ids = ["old1"];
    const docker = { buildCacheIds: async () => [...ids] };
    const file = join(work, BUILD_CACHE_FILE);
    await withBuildCacheRecorded(docker, file, async () => {
      ids = [...ids, "new1", "new2"];
    });
    await expect(
      withBuildCacheRecorded(docker, file, async () => {
        ids = [...ids, "new3"];
        throw new Error("build failed");
      }),
    ).rejects.toThrow("build failed");
    expect(await readBuildCacheRecord(file)).toEqual(["new1", "new2", "new3"]);
    // Kept once, and never anything that isn't an id.
    await recordBuildCache(file, ["new1", "../etc", "has space"]);
    expect((await readFile(file, "utf8")).split("\n").filter(Boolean)).toEqual([
      "new1",
      "new2",
      "new3",
    ]);
  });

  test("a Docker that can't list the cache leaves the build alone", async () => {
    const file = join(work, BUILD_CACHE_FILE);
    expect(await withBuildCacheRecorded({}, file, async () => "built")).toBe("built");
    const failing = {
      buildCacheIds: async () => {
        throw new Error("no");
      },
    };
    expect(await withBuildCacheRecorded(failing, file, async () => "built")).toBe("built");
    expect(await readBuildCacheRecord(file)).toEqual([]);
  });
});

describe("the router while Nearzero is removed (spec 32.10)", () => {
  test("once retired, it isn't put back", async () => {
    const asked: string[] = [];
    const docker = new Proxy(
      {},
      {
        get: (_target, name) => async () => {
          asked.push(String(name));
          throw new Error("Docker isn't here");
        },
      },
    ) as DockerClient;
    const router = new Router(
      docker,
      {
        directory: work,
        hostDirectory: work,
        image: "traefik:v3.7.18",
        acmeEmail: "",
        httpPort: 80,
        httpsPort: 443,
        network: "nearzero-edge",
      },
      silentLog,
    );
    await expect(router.ensure()).rejects.toThrow();
    const before = asked.length;
    expect(before).toBeGreaterThan(0);
    await router.retire();
    expect(router.retired).toBe(true);
    await router.ensure();
    expect(asked.length).toBe(before);
  });
});

describe("the images a Compose stack brings (spec 32.10)", () => {
  test("those not on the server before are recorded once there; those that were, never", async () => {
    const present = new Set(["postgres:16"]);
    const ctx = {
      docker: { imageExists: async (reference: string) => present.has(reference) },
      workDirectory: work,
    } as unknown as CommandContext;
    const run = async (args: string[]) => {
      expect(args).toEqual(["config", "--images"]);
      return { exitCode: 0, output: "postgres:16\nredis:7\nshop-web\nredis:7\n" };
    };
    const missing = await missingImages(ctx, run);
    expect(missing).toEqual(["redis:7", "shop-web"]);
    // Compose pulled redis; the build of shop-web failed.
    present.add("redis:7");
    await recordNewImages(ctx, missing);
    expect(await readFile(join(work, "pulled-images"), "utf8")).toBe("redis:7\n");
    // Compose that can't list them records nothing.
    expect(await missingImages(ctx, async () => ({ exitCode: 1, output: "" }))).toEqual([]);
  });
});
