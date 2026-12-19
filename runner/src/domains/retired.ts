import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import {
  NEARZERO_LABELS,
  type RetiredCertificatesAnswer,
  ROUTER_CERTIFICATES_VOLUME,
  ROUTER_CONTAINER,
} from "@nearzero/shared";
import { type DockerClient, DockerError } from "../docker/client.ts";
import { createTar } from "../docker/tar.ts";
import type { Log } from "../log.ts";
import { writeFileAtomically } from "../router/files.ts";
import type { Router } from "../router/router.ts";
import { ACME_STORE_PATH, firstTarEntry, type TarFile, withoutRetired } from "./acme.ts";

/**
 * Certificates of addresses Nearzero took away (spec 33.1). When a pull request preview is
 * removed, the control plane names its address (`certificates.retire`). The router keeps a
 * certificate in its store after the last route using it is gone, and renews it; the store can
 * only be edited safely while the router is stopped, and the runner never stops it for this. So
 * the names wait in `<state dir>/retired-hostnames.json`, across restarts and upgrades, and the
 * next time the runner starts, restarts or recreates the router for a reason of its own (router.ts
 * calls {@link RetiredCertificates.prune} while it is stopped), the certificates whose names are
 * all retired, and that no route or router file uses, are taken out of acme.json. Then those names
 * are forgotten. A name a route uses again (a reopened pull request's address) is forgotten too,
 * and its certificate stays.
 *
 * The store is never edited in place: the new one is written beside it with the old one's mode
 * and owner, then a one-off container renames it over the old one, only while the old one is
 * still what was read. Anything that fails leaves the store as it was and the names for the next
 * time, and never keeps the router from starting.
 */

export const RETIRED_FILE = "retired-hostnames.json";
/** The one-off container that puts the new store in place. */
export const CERTIFICATES_PRUNE_CONTAINER = `${ROUTER_CONTAINER}-certificates-prune`;
/** The new store's name beside the old one, until it replaces it. */
export const PRUNED_STORE_NAME = ".acme.json.nearzero-new";
/** The most names kept; beyond it the oldest are let go (their certificates just stay). */
const MOST_KEPT = 10_000;
/** How long the one-off container may take. */
const REPLACE_TIMEOUT_MS = 30_000;
/** Its exit code when the store changed after it was read (nothing replaced). */
const STORE_CHANGED = 3;
/** The router reads these files from its folder, subfolders included (Traefik's file provider). */
const ROUTER_FILE_EXTENSIONS = new Set([".yml", ".yaml", ".toml"]);

/**
 * Replaces acme.json with the new store beside it, only while acme.json is still the one read
 * (its SHA-256 is the second argument). A rename in the same folder: the router never finds
 * half a store. Otherwise the new file is removed and the old store stays.
 */
const REPLACE_STORE_SCRIPT = `new="/certificates/$1"
got=$(sha256sum /certificates/acme.json 2>/dev/null) || got=""
if [ "\${got%% *}" != "$2" ] || [ ! -s "$new" ]; then rm -f "$new"; exit ${STORE_CHANGED}; fi
mv -f "$new" /certificates/acme.json || { rm -f "$new"; exit 4; }`;

/**
 * The one-off container's settings: the router's image as root with only the right to write in
 * the store's folder (owned by the router's user), the certificates volume, no network, a
 * read-only root filesystem.
 */
export function certificatesPruneConfig(image: string, sha256: string): Record<string, unknown> {
  return {
    Image: image,
    User: "0:0",
    Entrypoint: ["/bin/sh", "-c", REPLACE_STORE_SCRIPT, "sh", PRUNED_STORE_NAME, sha256],
    Cmd: [],
    Labels: { [NEARZERO_LABELS.managed]: "true" },
    AttachStdin: false,
    OpenStdin: false,
    Tty: false,
    NetworkDisabled: true,
    HostConfig: {
      AutoRemove: false,
      NetworkMode: "none",
      Mounts: [{ Type: "volume", Source: ROUTER_CERTIFICATES_VOLUME, Target: "/certificates" }],
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      CapAdd: ["DAC_OVERRIDE"],
      SecurityOpt: ["no-new-privileges:true"],
    },
  };
}

/** The store as it is in the router's certificates volume; null when there is none. */
async function readStore(docker: DockerClient): Promise<TarFile | null> {
  let response: Response;
  try {
    response = await docker.request("GET", `/containers/${ROUTER_CONTAINER}/archive`, {
      query: { path: ACME_STORE_PATH },
    });
  } catch (error) {
    // No store yet. The router container itself is there whenever this runs.
    if (
      error instanceof DockerError &&
      error.status === 404 &&
      !/no such container/i.test(error.message)
    ) {
      return null;
    }
    throw error;
  }
  const entry = firstTarEntry(new Uint8Array(await response.arrayBuffer()));
  return entry && entry.content.length > 0 ? entry : null;
}

export class RetiredCertificates {
  readonly #docker: DockerClient;
  readonly #router: Router;
  readonly #log: Log;
  readonly #file: string | null;
  /** In the order they were retired, oldest first. */
  readonly #names = new Set<string>();

  constructor(options: { docker: DockerClient; router: Router; log: Log; file: string | null }) {
    this.#docker = options.docker;
    this.#router = options.router;
    this.#log = options.log;
    this.#file = options.file;
    // The router does this while it is stopped, before it starts again, and only then.
    this.#router.beforeStart = {
      pending: () => this.#names.size > 0,
      run: () => this.prune(),
    };
    this.#router.onRouted = (hostnames) => this.routed(hostnames);
  }

  /** The names waiting for the router's next planned restart. */
  list(): string[] {
    return [...this.#names];
  }

  /** Reads the saved names before the router is first checked. A missing or bad file is none. */
  async load(): Promise<void> {
    if (!this.#file) return;
    const text = await readFile(this.#file, "utf8").catch(() => "");
    if (!text) return;
    try {
      const saved = JSON.parse(text) as { hostnames?: unknown };
      for (const name of Array.isArray(saved.hostnames) ? saved.hostnames : []) {
        if (typeof name === "string" && name !== "") this.#names.add(name.toLowerCase());
      }
    } catch (error) {
      this.#log.warn("the saved retired addresses couldn't be read; starting without them", {
        reason: (error as Error).message,
      });
    }
  }

  /**
   * `certificates.retire`: keeps these names for the router's next planned restart. A name a
   * route on this server uses right now isn't kept: it isn't taken away here.
   */
  async retire(hostnames: readonly string[]): Promise<RetiredCertificatesAnswer> {
    const routed = new Set(this.#router.hostnames());
    const retired: string[] = [];
    const inUse: string[] = [];
    for (const name of new Set(hostnames.map((hostname) => hostname.toLowerCase()))) {
      if (routed.has(name)) {
        inUse.push(name);
        continue;
      }
      // Retired again: it moves to the end, the newest.
      this.#names.delete(name);
      this.#names.add(name);
      retired.push(name);
    }
    for (const oldest of [...this.#names].slice(0, Math.max(0, this.#names.size - MOST_KEPT))) {
      this.#names.delete(oldest);
    }
    if (retired.length > 0) await this.#save();
    return { retired, inUse, waiting: this.#names.size };
  }

  /** A route uses these names (again): they are no longer retired, and their certificates stay. */
  async routed(hostnames: readonly string[]): Promise<void> {
    if (this.#names.size === 0) return;
    let changed = false;
    for (const name of hostnames) changed = this.#names.delete(name.toLowerCase()) || changed;
    if (!changed) return;
    await this.#save().catch((error: unknown) =>
      this.#log.warn("couldn't save the retired addresses", { reason: (error as Error).message }),
    );
  }

  /**
   * Takes the certificates of retired names out of the router's store, then forgets the names.
   * Called by the router while it is stopped, just before it starts again; never throws. A name
   * a route or a router file uses is forgotten without its certificate being touched. On any
   * failure the store is left as it was, and the names wait for the next time.
   */
  async prune(): Promise<void> {
    const names = [...this.#names];
    if (names.length === 0) return;
    let removed: string[][];
    try {
      const used = await this.#used(names);
      const unused = new Set(names.filter((name) => !used.has(name)));
      removed = unused.size > 0 ? await this.#editStore(unused) : [];
    } catch (error) {
      this.#log.warn(
        "couldn't take the certificates of removed addresses out of the router's store; it was left as it was",
        { reason: (error as Error).message, hostnames: names.length },
      );
      return;
    }
    for (const name of names) this.#names.delete(name);
    await this.#save().catch((error: unknown) =>
      this.#log.warn("couldn't save the retired addresses", { reason: (error as Error).message }),
    );
    if (removed.length > 0) {
      this.#log.info("removed the certificates of addresses Nearzero took away", {
        hostnames: removed.flat(),
      });
    }
  }

  /**
   * Which of these names the router uses now: a route's hostname, or a name written anywhere in
   * the files the router reads (the routes' files before the control plane sent them after a
   * start, the console's route, a person's own files). Read whole; a folder that can't be read
   * fails the prune rather than guess.
   */
  async #used(names: readonly string[]): Promise<Set<string>> {
    const used = new Set(this.#router.hostnames().filter((name) => names.includes(name)));
    const texts: string[] = [];
    const walk = async (folder: string, depth: number): Promise<void> => {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) {
          if (depth < 4) await walk(path, depth + 1);
        } else if (ROUTER_FILE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
          texts.push((await readFile(path, "utf8")).toLowerCase());
        }
      }
    };
    await walk(this.#router.settings.directory, 0);
    for (const name of names) {
      if (texts.some((text) => text.includes(name))) used.add(name);
    }
    return used;
  }

  /** Writes the store without the retired names' certificates; their names, per certificate. */
  async #editStore(retired: ReadonlySet<string>): Promise<string[][]> {
    const docker = this.#docker;
    const current = await readStore(docker);
    if (!current) return [];
    const { store, removed } = withoutRetired(
      JSON.parse(new TextDecoder().decode(current.content)),
      retired,
    );
    if (removed.length === 0) return [];
    const sha256 = createHash("sha256").update(current.content).digest("hex");
    const helper = CERTIFICATES_PRUNE_CONTAINER;
    await docker.removeContainer(helper, { force: true }).catch(() => {});
    await docker.createContainer(
      helper,
      certificatesPruneConfig(this.#router.settings.image, sha256),
    );
    try {
      // The old store's mode and owner (Traefik reads it only when private to its user). Without
      // copyUIDGID, Docker gives the file the archive's owner rather than the container's user.
      const tar = createTar([
        {
          path: PRUNED_STORE_NAME,
          type: "file",
          content: new TextEncoder().encode(JSON.stringify(store, null, 2)),
          mode: current.mode || 0o600,
          uid: current.uid,
          gid: current.gid,
        },
      ]);
      await docker.call("PUT", `/containers/${helper}/archive`, {
        query: { path: "/certificates", noOverwriteDirNonDir: true },
        rawBody: { bytes: tar, contentType: "application/x-tar" },
      });
      await docker.startContainer(helper);
      const { StatusCode } = await docker.waitContainer(
        helper,
        "not-running",
        AbortSignal.timeout(REPLACE_TIMEOUT_MS),
      );
      if (StatusCode === STORE_CHANGED) throw new Error("the store changed after it was read");
      if (StatusCode !== 0) throw new Error(`replacing it exited with code ${StatusCode}`);
    } finally {
      await docker.removeContainer(helper, { force: true }).catch(() => {});
    }
    return removed;
  }

  async #save(): Promise<void> {
    if (!this.#file) return;
    await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
    await writeFileAtomically(
      this.#file,
      `${JSON.stringify({ hostnames: [...this.#names] })}\n`,
      0o600,
    );
  }
}
