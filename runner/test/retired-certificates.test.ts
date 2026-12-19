import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandParamsSchemas, ROUTER_CONTAINER, routeSpecSchema } from "@nearzero/shared";
import type { CommandContext } from "../src/commands.ts";
import { type DockerClient, DockerError } from "../src/docker/client.ts";
import { createTar } from "../src/docker/tar.ts";
import { firstTarEntry, firstTarFile, withoutRetired } from "../src/domains/acme.ts";
import { domainHandlers } from "../src/domains/handlers.ts";
import {
  CERTIFICATES_PRUNE_CONTAINER,
  certificatesPruneConfig,
  PRUNED_STORE_NAME,
  RETIRED_FILE,
} from "../src/domains/retired.ts";
import { attachDomains, DomainsRuntime, domainsSettings } from "../src/domains/runtime.ts";
import { silentLog } from "../src/log.ts";
import { routeFileContents } from "../src/router/files.ts";
import { CERTIFICATES_OWNER_CONTAINER, Router } from "../src/router/router.ts";

/**
 * The certificates of addresses Nearzero took away (spec 33.1): kept in the state folder until
 * the router's next planned restart, then taken out of acme.json while the router is stopped,
 * only when every name of a certificate is retired and nothing routes to it, and never by a
 * restart of their own.
 */

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nz-retired-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ACCOUNT = {
  Email: "ops@example.com",
  Registration: { body: { status: "valid" }, uri: "https://acme.example.com/acct/1" },
  PrivateKey: "cHJpdmF0ZQ==",
  KeyType: "4096",
};

function certificate(main: string, sans: string[] = []) {
  return {
    domain: sans.length > 0 ? { main, sans } : { main },
    certificate: Buffer.from(`certificate of ${main}`).toString("base64"),
    key: Buffer.from(`key of ${main}`).toString("base64"),
    Store: "default",
  };
}

function store(...certificates: unknown[]) {
  return { letsencrypt: { Account: ACCOUNT, Certificates: certificates } };
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value, null, 2));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface StoredFile {
  content: Uint8Array;
  mode: number;
  uid: number;
  gid: number;
}

/**
 * A pretend Docker Engine with the router's certificates volume. Its one-off store container does
 * what the real one's script does: the new store replaces acme.json only while acme.json is still
 * the one read.
 */
class Engine {
  /** The certificates volume, by file name. */
  readonly volume = new Map<string, StoredFile>();
  readonly containers = new Map<string, { config: Record<string, unknown>; running: boolean }>();
  readonly exits = new Map<string, number>();
  readonly events: string[] = [];
  readonly puts: Record<string, unknown>[] = [];
  /** Putting the new store fails (a full disk). */
  failPut = false;
  /** The store container exits with this instead of doing its work (mv failed). */
  helperExit: number | null = null;
  /** Runs right after the store is read (someone else writing it meanwhile). */
  afterRead: (() => void) | null = null;
  /** What the store owner's container exits with (10: it changed an owner). */
  ownerExit = 0;

  constructor(acme: unknown, owner = { mode: 0o600, uid: 1000, gid: 1000 }) {
    if (acme !== null) this.volume.set("acme.json", { content: encode(acme), ...owner });
  }

  get acme(): unknown {
    const file = this.volume.get("acme.json");
    return file ? JSON.parse(new TextDecoder().decode(file.content)) : null;
  }

  #details(name: string) {
    const container = this.containers.get(name);
    if (!container) return null;
    const config = container.config as {
      Image: string;
      Labels?: Record<string, string>;
      Cmd?: string[];
      HostConfig?: unknown;
    };
    return {
      Config: { Image: config.Image, Labels: config.Labels ?? {}, Cmd: config.Cmd ?? [] },
      State: { Running: container.running, ExitCode: 0 },
      HostConfig: config.HostConfig ?? {},
    };
  }

  #runStoreContainer(config: Record<string, unknown>): number {
    if (this.helperExit !== null) {
      this.volume.delete(PRUNED_STORE_NAME);
      return this.helperExit;
    }
    const [, , , , name, want] = config.Entrypoint as string[];
    const replacement = this.volume.get(name as string);
    const current = this.volume.get("acme.json");
    if (!current || sha256(current.content) !== want || !replacement?.content.length) {
      this.volume.delete(name as string);
      return 3;
    }
    this.volume.set("acme.json", replacement);
    this.volume.delete(name as string);
    return 0;
  }

  docker(): DockerClient {
    return {
      findNetwork: async () => ({ Name: "nearzero-edge" }),
      findVolume: async () => ({ Name: "nearzero-router-certificates" }),
      imageExists: async () => true,
      findContainer: async (name: string) => this.#details(name),
      inspectContainer: async (name: string) => this.#details(name),
      createContainer: async (name: string, config: Record<string, unknown>) => {
        this.events.push(`create ${name}`);
        this.containers.set(name, { config, running: false });
        return name;
      },
      startContainer: async (name: string) => {
        this.events.push(`start ${name}`);
        const container = this.containers.get(name);
        if (!container) throw new DockerError(404, `No such container: ${name}`);
        if (name === CERTIFICATES_PRUNE_CONTAINER) {
          this.exits.set(name, this.#runStoreContainer(container.config));
        } else if (name === CERTIFICATES_OWNER_CONTAINER) {
          this.exits.set(name, this.ownerExit);
        } else {
          container.running = true;
        }
      },
      stopContainer: async (name: string) => {
        this.events.push(`stop ${name}`);
        const container = this.containers.get(name);
        if (container) container.running = false;
      },
      removeContainer: async (name: string) => {
        if (this.containers.delete(name)) this.events.push(`remove ${name}`);
      },
      waitContainer: async (name: string) => ({ StatusCode: this.exits.get(name) ?? 0 }),
      request: async (method: string, path: string, options: { query: { path: string } }) => {
        const name = path.split("/")[2] ?? "";
        if (method !== "GET" || !path.endsWith("/archive")) throw new Error(`${method} ${path}`);
        if (!this.containers.has(name)) throw new DockerError(404, `No such container: ${name}`);
        const file = this.volume.get(options.query.path.replace("/certificates/", ""));
        if (!file) {
          throw new DockerError(
            404,
            `Could not find the file ${options.query.path} in container ${name}`,
          );
        }
        const tar = createTar([{ path: "acme.json", type: "file", ...file }]);
        this.afterRead?.();
        return new Response(tar);
      },
      call: async (
        method: string,
        path: string,
        options: { query?: Record<string, unknown>; rawBody?: { bytes: Uint8Array } } = {},
      ) => {
        const [, , name = "", action = ""] = path.split("/");
        if (method === "PUT" && action === "archive") {
          this.puts.push(options.query ?? {});
          if (this.failPut) throw new DockerError(500, "no space left on device");
          const tar = options.rawBody?.bytes as Uint8Array;
          const fileName = new TextDecoder().decode(tar.subarray(0, 100)).replace(/\0.*$/, "");
          const entry = firstTarEntry(tar);
          if (entry) this.volume.set(fileName, entry);
          return;
        }
        this.events.push(`${action} ${name}`);
        if (action === "rename") {
          const container = this.containers.get(name);
          this.containers.delete(name);
          if (container) this.containers.set(String(options.query?.name), container);
        }
      },
    } as unknown as DockerClient;
  }
}

function makeRouter(engine: Engine) {
  return new Router(
    engine.docker(),
    {
      directory: join(dir, "router"),
      hostDirectory: join(dir, "router"),
      image: "traefik:v3.7.18",
      acmeEmail: "",
      httpPort: 80,
      httpsPort: 443,
      network: "nearzero-edge",
    },
    silentLog,
    async () => ["203.0.113.10"],
  );
}

/** A runner on this engine: its router and the certificates part, with its state folder. */
async function runnerOn(engine: Engine) {
  const router = makeRouter(engine);
  router.setPublicIPv4("203.0.113.10");
  const domains = new DomainsRuntime({
    docker: engine.docker(),
    router,
    log: silentLog,
    settings: domainsSettings({}, join(dir, "state")),
    containerized: false,
  });
  await domains.retired.load();
  attachDomains(router, domains);
  return { router, retired: domains.retired };
}

const route = (key: string, hostnames: string[]) =>
  routeSpecSchema.parse({ key, hostnames, upstream: { host: `${key}-1`, port: 3000 } });

/** The events about the router container and the store container, in order. */
const storeEvents = (engine: Engine) =>
  engine.events.filter((event) => !event.endsWith(CERTIFICATES_OWNER_CONTAINER));

const savedNames = async () =>
  JSON.parse(await readFile(join(dir, "state", RETIRED_FILE), "utf8")).hostnames as string[];

describe("which certificates leave the store", () => {
  test("only those whose names are all retired; the account and every other certificate stay", () => {
    const before = {
      ...store(
        certificate("pr-42-web.example.com"),
        certificate("shop.example.com"),
        // One name still wanted keeps the whole certificate.
        certificate("pr-7-web.example.com", ["www.example.com"]),
        certificate("PR-8-WEB.example.com", ["pr-8-web.example.com"]),
        { certificate: "bm8gZG9tYWlu", key: "a2V5", Store: "default" },
      ),
      other: { Account: null, Certificates: [certificate("pr-42-web.example.com")] },
      empty: { Account: null, Certificates: null },
    };
    const retired = new Set([
      "pr-42-web.example.com",
      "pr-7-web.example.com",
      "pr-8-web.example.com",
    ]);
    const { store: after, removed } = withoutRetired(structuredClone(before), retired);
    expect(removed).toEqual([
      ["pr-42-web.example.com"],
      ["pr-8-web.example.com"],
      ["pr-42-web.example.com"],
    ]);
    const kept = (after.letsencrypt as { Certificates: { domain?: { main: string } }[] })
      .Certificates;
    expect(kept.map((entry) => entry.domain?.main ?? null)).toEqual([
      "shop.example.com",
      "pr-7-web.example.com",
      null,
    ]);
    expect((after.letsencrypt as { Account: unknown }).Account).toEqual(ACCOUNT);
    expect(after.other).toEqual({ Account: null, Certificates: [] });
    expect(after.empty).toEqual(before.empty);
    // Nothing retired: the store is the same.
    expect(withoutRetired(structuredClone(before), new Set()).store).toEqual(before);
    expect(() => withoutRetired([], retired)).toThrow("isn't a JSON object");
  });

  test("the store's mode and owner are read from Docker's archive, large owners included", () => {
    const content = new TextEncoder().encode("{}");
    const plain = createTar([
      { path: "acme.json", type: "file", content, mode: 0o600, uid: 1001, gid: 1002 },
    ]);
    expect(firstTarEntry(plain)).toEqual({ content, mode: 0o600, uid: 1001, gid: 1002 });
    expect(firstTarFile(plain)).toEqual(content);
    // A PAX header before the file carries owners too large for the header itself.
    const records = "15 uid=3000000\n15 gid=3000001\n";
    const pax = createTar([
      {
        path: "PaxHeader",
        type: "file",
        content: new TextEncoder().encode(records),
        mode: 0o644,
        uid: 0,
        gid: 0,
      },
      { path: "acme.json", type: "file", content, mode: 0o600, uid: 0, gid: 0 },
    ]);
    pax[156] = "x".charCodeAt(0);
    // The header's checksum isn't checked here, as Docker's own archives are trusted.
    expect(firstTarEntry(pax)).toEqual({ content, mode: 0o600, uid: 3000000, gid: 3000001 });
  });

  test("the pruned store keeps a large owner: it is written in base-256, not over the next field", () => {
    const content = new TextEncoder().encode("{}");
    // Seven octal digits hold up to 2097151; user namespaces and directories go well past it.
    for (const [uid, gid] of [
      [2097151, 2097152],
      [100000000, 165536],
      [2147483646, 4294967294],
    ] as const) {
      const tar = createTar([{ path: "acme.json", type: "file", content, mode: 0o600, uid, gid }]);
      expect(firstTarEntry(tar)).toEqual({ content, mode: 0o600, uid, gid });
      // The size field after the owners is intact.
      expect(new TextDecoder().decode(tar.subarray(124, 135))).toBe("00000000002");
      let sum = 0;
      for (const [index, byte] of tar.subarray(0, 512).entries()) {
        sum += index >= 148 && index < 156 ? 32 : byte;
      }
      expect(Number.parseInt(new TextDecoder().decode(tar.subarray(148, 154)), 8)).toBe(sum);
    }
    expect(() =>
      createTar([{ path: "a", type: "file", content, mode: 0o600, uid: -1, gid: 0 }]),
    ).toThrow("-1 can't be written in a tar header.");
  });
});

describe("retired addresses wait in the state folder (spec 33.1)", () => {
  test("they survive a restart; one a route uses now isn't kept", async () => {
    const engine = new Engine(store());
    const { router, retired } = await runnerOn(engine);
    await router.write([route("web", ["shop.example.com"])]);
    expect(
      await retired.retire(["PR-42-web.example.com", "shop.example.com", "pr-42-web.example.com"]),
    ).toEqual({ retired: ["pr-42-web.example.com"], inUse: ["shop.example.com"], waiting: 1 });
    expect(await savedNames()).toEqual(["pr-42-web.example.com"]);
    expect((await stat(join(dir, "state", RETIRED_FILE))).mode & 0o777).toBe(0o600);
    const restarted = await runnerOn(engine);
    expect(restarted.retired.list()).toEqual(["pr-42-web.example.com"]);
  });

  test("certificates.retire reaches them; the schema takes only hostnames", async () => {
    const engine = new Engine(store());
    const { router, retired } = await runnerOn(engine);
    const context = { router } as unknown as CommandContext;
    expect(
      await domainHandlers["certificates.retire"]({ hostnames: ["pr-1-web.example.com"] }, context),
    ).toEqual({ retired: ["pr-1-web.example.com"], inUse: [], waiting: 1 });
    expect(retired.list()).toEqual(["pr-1-web.example.com"]);
    const schema = commandParamsSchemas["certificates.retire"];
    expect(schema.safeParse({ hostnames: [] }).success).toBe(false);
    expect(schema.safeParse({ hostnames: ["a`) || Host(`b"] }).success).toBe(false);
  });

  test("a bad saved file is no names, not a failed start", async () => {
    const engine = new Engine(store());
    const first = await runnerOn(engine);
    await first.retired.retire(["pr-1-web.example.com"]);
    await writeFile(join(dir, "state", RETIRED_FILE), "{not json");
    const restarted = await runnerOn(engine);
    expect(restarted.retired.list()).toEqual([]);
  });
});

describe("pruning at the router's planned restarts, never one of its own (spec 33.1)", () => {
  const retiredStore = () =>
    store(
      certificate("pr-42-web.example.com"),
      certificate("shop.example.com", ["www.example.com"]),
      certificate("pr-43-web.example.com"),
    );

  test("while the router runs nothing happens: no restart, the store and the names stay", async () => {
    const engine = new Engine(retiredStore());
    const { router, retired } = await runnerOn(engine);
    await router.ensure();
    await retired.retire(["pr-42-web.example.com"]);
    const before = engine.volume.get("acme.json");
    engine.events.length = 0;
    await router.ensure();
    expect(storeEvents(engine)).toEqual([]);
    expect(engine.volume.get("acme.json")).toBe(before);
    expect(retired.list()).toEqual(["pr-42-web.example.com"]);
  }, 20_000);

  test("a stopped router: the retired certificates leave the store before it starts, and the names are cleared", async () => {
    const engine = new Engine(retiredStore(), { mode: 0o600, uid: 1001, gid: 1002 });
    const { router, retired } = await runnerOn(engine);
    await router.ensure();
    await retired.retire([
      "pr-42-web.example.com",
      "pr-43-web.example.com",
      "pr-9-web.example.com",
    ]);
    (engine.containers.get(ROUTER_CONTAINER) as { running: boolean }).running = false;
    engine.events.length = 0;
    await router.ensure();
    expect(storeEvents(engine)).toEqual([
      `create ${CERTIFICATES_PRUNE_CONTAINER}`,
      `start ${CERTIFICATES_PRUNE_CONTAINER}`,
      `remove ${CERTIFICATES_PRUNE_CONTAINER}`,
      `start ${ROUTER_CONTAINER}`,
    ]);
    // Only the retired ones went; the account and the other certificate are as they were.
    expect(engine.acme).toEqual(store(certificate("shop.example.com", ["www.example.com"])));
    // Written whole beside the old one with its mode and owner, then renamed over it.
    const written = engine.volume.get("acme.json") as StoredFile;
    expect({ mode: written.mode, uid: written.uid, gid: written.gid }).toEqual({
      mode: 0o600,
      uid: 1001,
      gid: 1002,
    });
    expect(engine.volume.has(PRUNED_STORE_NAME)).toBe(false);
    // Docker keeps the archive's owner only without copyUIDGID.
    expect(engine.puts).toEqual([{ path: "/certificates", noOverwriteDirNonDir: true }]);
    expect(retired.list()).toEqual([]);
    expect(await savedNames()).toEqual([]);
    // Nothing left to do: the next start doesn't touch the store.
    (engine.containers.get(ROUTER_CONTAINER) as { running: boolean }).running = false;
    engine.events.length = 0;
    await router.ensure();
    expect(storeEvents(engine)).toEqual([`start ${ROUTER_CONTAINER}`]);
  }, 20_000);

  test("a router recreated for a setting is pruned between its creation and its start", async () => {
    const engine = new Engine(retiredStore());
    const { router, retired } = await runnerOn(engine);
    await router.ensure();
    await retired.retire(["pr-42-web.example.com"]);
    engine.events.length = 0;
    // The request log turned on (the certificate email and the Firewall's proxy do the same).
    router.accessLogEnabled = true;
    await router.ensure();
    const previous = `${ROUTER_CONTAINER}-previous`;
    expect(storeEvents(engine)).toEqual([
      `rename ${ROUTER_CONTAINER}`,
      `stop ${previous}`,
      `create ${ROUTER_CONTAINER}`,
      `create ${CERTIFICATES_PRUNE_CONTAINER}`,
      `start ${CERTIFICATES_PRUNE_CONTAINER}`,
      `remove ${CERTIFICATES_PRUNE_CONTAINER}`,
      `start ${ROUTER_CONTAINER}`,
      `remove ${previous}`,
    ]);
    expect(engine.acme).toEqual(
      store(
        certificate("shop.example.com", ["www.example.com"]),
        certificate("pr-43-web.example.com"),
      ),
    );
    expect(retired.list()).toEqual([]);
  }, 20_000);

  test("a restart for the store's owner stops, prunes and starts instead; with nothing retired it restarts as before", async () => {
    const engine = new Engine(retiredStore());
    const first = await runnerOn(engine);
    await first.router.ensure();
    await first.retired.retire(["pr-42-web.example.com"]);
    // A runner started again on a running router whose store was root's (B2-02).
    engine.ownerExit = 10;
    const restarted = await runnerOn(engine);
    engine.events.length = 0;
    await restarted.router.ensure();
    expect(storeEvents(engine)).toEqual([
      `stop ${ROUTER_CONTAINER}`,
      `create ${CERTIFICATES_PRUNE_CONTAINER}`,
      `start ${CERTIFICATES_PRUNE_CONTAINER}`,
      `remove ${CERTIFICATES_PRUNE_CONTAINER}`,
      `start ${ROUTER_CONTAINER}`,
    ]);
    expect(restarted.retired.list()).toEqual([]);
    expect(engine.acme).toEqual(
      store(
        certificate("shop.example.com", ["www.example.com"]),
        certificate("pr-43-web.example.com"),
      ),
    );
    const again = await runnerOn(engine);
    engine.events.length = 0;
    await again.router.ensure();
    expect(storeEvents(engine)).toEqual([`restart ${ROUTER_CONTAINER}`]);
  }, 20_000);

  test("a reopened pull request's address keeps its certificate", async () => {
    const engine = new Engine(retiredStore());
    const { router, retired } = await runnerOn(engine);
    await router.ensure();
    await retired.retire(["pr-42-web.example.com", "pr-43-web.example.com"]);
    // The pull request opened again and got its address back: it is no longer retired.
    await router.write([route("preview-42", ["pr-42-web.example.com"])]);
    expect(retired.list()).toEqual(["pr-43-web.example.com"]);
    expect(await savedNames()).toEqual(["pr-43-web.example.com"]);
    (engine.containers.get(ROUTER_CONTAINER) as { running: boolean }).running = false;
    await router.ensure();
    expect(engine.acme).toEqual(
      store(
        certificate("pr-42-web.example.com"),
        certificate("shop.example.com", ["www.example.com"]),
      ),
    );
  }, 20_000);

  test("after a runner restart, before the routes arrive, the router's files still count", async () => {
    const engine = new Engine(retiredStore());
    const first = await runnerOn(engine);
    await first.router.ensure();
    await first.retired.retire(["pr-42-web.example.com", "pr-43-web.example.com"]);
    // The route file of a reopened preview, and a person's own file naming the other address.
    await writeFile(
      join(dir, "router", "route-preview-42.yml"),
      routeFileContents(
        route("preview-42", ["pr-42-web.example.com"]),
        new Map([["pr-42-web.example.com", { mode: "letsencrypt" }]]),
      ),
    );
    await writeFile(
      join(dir, "router", "my-rules.yml"),
      "http:\n  routers:\n    mine:\n      rule: Host(`PR-43-web.example.com`)\n",
    );
    const restarted = await runnerOn(engine);
    expect(restarted.retired.list()).toEqual(["pr-42-web.example.com", "pr-43-web.example.com"]);
    (engine.containers.get(ROUTER_CONTAINER) as { running: boolean }).running = false;
    engine.events.length = 0;
    await restarted.router.ensure();
    // Both are in use: the store isn't touched, and they are no longer retired.
    expect(storeEvents(engine)).toEqual([`start ${ROUTER_CONTAINER}`]);
    expect(engine.acme).toEqual(retiredStore());
    expect(restarted.retired.list()).toEqual([]);
  }, 20_000);

  test("an edit that fails leaves the store as it was and the names for next time; the router starts", async () => {
    for (const failure of ["put", "rename", "changed"] as const) {
      const engine = new Engine(retiredStore());
      const { router, retired } = await runnerOn(engine);
      await router.ensure();
      await retired.retire(["pr-42-web.example.com"]);
      const changed = store(certificate("pr-42-web.example.com"), certificate("new.example.com"));
      if (failure === "put") engine.failPut = true;
      if (failure === "rename") engine.helperExit = 4;
      if (failure === "changed") {
        // Someone else wrote the store after it was read: their store stays.
        engine.afterRead = () => {
          engine.afterRead = null;
          engine.volume.set("acme.json", {
            content: encode(changed),
            mode: 0o600,
            uid: 1000,
            gid: 1000,
          });
        };
      }
      const before = engine.volume.get("acme.json");
      (engine.containers.get(ROUTER_CONTAINER) as { running: boolean }).running = false;
      await router.ensure();
      if (failure === "changed") expect(engine.acme).toEqual(changed);
      else expect(engine.volume.get("acme.json")).toBe(before);
      expect(engine.volume.has(PRUNED_STORE_NAME)).toBe(false);
      expect(engine.containers.has(CERTIFICATES_PRUNE_CONTAINER)).toBe(false);
      expect(engine.containers.get(ROUTER_CONTAINER)?.running).toBe(true);
      expect(retired.list()).toEqual(["pr-42-web.example.com"]);
      expect(await savedNames()).toEqual(["pr-42-web.example.com"]);
      await rm(join(dir, "state"), { recursive: true, force: true });
    }
  }, 20_000);

  test("a store that can't be read is left alone; no store at all clears the names", async () => {
    const broken = new Engine(null);
    broken.volume.set("acme.json", {
      content: new TextEncoder().encode("{half a store"),
      mode: 0o600,
      uid: 1000,
      gid: 1000,
    });
    const first = await runnerOn(broken);
    await first.router.ensure();
    await first.retired.retire(["pr-42-web.example.com"]);
    (broken.containers.get(ROUTER_CONTAINER) as { running: boolean }).running = false;
    await first.router.ensure();
    expect(new TextDecoder().decode(broken.volume.get("acme.json")?.content)).toBe("{half a store");
    expect(first.retired.list()).toEqual(["pr-42-web.example.com"]);
    expect(broken.containers.get(ROUTER_CONTAINER)?.running).toBe(true);

    await rm(join(dir, "state"), { recursive: true, force: true });
    const none = new Engine(null);
    const second = await runnerOn(none);
    await second.router.ensure();
    await second.retired.retire(["pr-42-web.example.com"]);
    (none.containers.get(ROUTER_CONTAINER) as { running: boolean }).running = false;
    await second.router.ensure();
    expect(second.retired.list()).toEqual([]);
    expect(none.volume.size).toBe(0);
  }, 20_000);
});

describe("the store container's script", () => {
  const script = (folder: string) =>
    (
      certificatesPruneConfig("traefik:v3.7.18", "0".repeat(64)).Entrypoint as string[]
    )[2]?.replaceAll("/certificates", folder) as string;

  async function run(folder: string, want: string): Promise<number> {
    const child = Bun.spawn(["/bin/sh", "-c", script(folder), "sh", PRUNED_STORE_NAME, want], {
      stdout: "ignore",
      stderr: "ignore",
    });
    return child.exited;
  }

  test.skipIf(!Bun.which("sha256sum"))(
    "replaces the store only while it is the one read, else removes the new one",
    async () => {
      const store = join(dir, "acme.json");
      const fresh = join(dir, PRUNED_STORE_NAME);
      await writeFile(store, "old");
      await writeFile(fresh, "new");
      expect(await run(dir, sha256(new TextEncoder().encode("other")))).toBe(3);
      expect(await readFile(store, "utf8")).toBe("old");
      expect(await readdir(dir)).toEqual(["acme.json"]);
      await writeFile(fresh, "new");
      expect(await run(dir, sha256(new TextEncoder().encode("old")))).toBe(0);
      expect(await readFile(store, "utf8")).toBe("new");
      expect(await readdir(dir)).toEqual(["acme.json"]);
    },
  );

  test("runs as root with only the right to write in the store's folder, without a network", () => {
    const config = certificatesPruneConfig("traefik:v3.7.18", "a".repeat(64));
    expect(config.User).toBe("0:0");
    expect((config.Entrypoint as string[]).slice(-2)).toEqual([PRUNED_STORE_NAME, "a".repeat(64)]);
    expect(config.HostConfig).toMatchObject({
      NetworkMode: "none",
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      CapAdd: ["DAC_OVERRIDE"],
      Mounts: [{ Type: "volume", Source: "nearzero-router-certificates", Target: "/certificates" }],
    });
  });
});
