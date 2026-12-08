import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listeningAnswerSchema } from "@nearzero/shared";
import type { DockerClient } from "../src/docker/client.ts";
import {
  containerListening,
  LISTENING_HELPER_COMMAND,
  listeningHelperConfig,
  parseListening,
  procAddress,
  procListening,
} from "../src/docker/listening.ts";

/**
 * Which ports a container listens on (spec 32.27b). The tables are real ones, read in a Linux
 * container on arm64 (little-endian): Redis on 0.0.0.0 and :: (6380), on 127.0.0.1 and ::1
 * (6381), on :: only (6383), with one connection to 6380 open; and BusyBox nc on
 * ::ffff:127.0.0.1 (6390), ::ffff:0.0.0.0 (6391) and :: (6392).
 */

const FIXTURES = join(import.meta.dir, "fixtures", "proc-net");
const fixture = (name: string) => readFile(join(FIXTURES, name), "utf8");

describe("reading /proc/net/tcp and tcp6", () => {
  test("only listening sockets, each port and address once, IPv4 and IPv6", async () => {
    const text = `${await fixture("redis-tcp")}\n${await fixture("redis-tcp6")}`;
    expect(parseListening(text, true)).toEqual([
      { port: 6380, address: "0.0.0.0" },
      { port: 6380, address: "::" },
      { port: 6381, address: "127.0.0.1" },
      { port: 6381, address: "::1" },
      { port: 6383, address: "::" },
    ]);
    // The established connection to 6380 (state 01) and its client side aren't listeners.
    expect(parseListening(await fixture("redis-tcp"), true).map((item) => item.port)).toEqual([
      6380, 6381,
    ]);
  });

  test("IPv4-mapped IPv6 addresses read as ::ffff:<IPv4>", async () => {
    expect(parseListening(await fixture("mapped-tcp6"), true)).toEqual([
      { port: 6390, address: "::ffff:127.0.0.1" },
      { port: 6391, address: "::ffff:0.0.0.0" },
      { port: 6392, address: "::" },
    ]);
  });

  test("addresses in the kernel's byte order, and IPv6 written short", () => {
    expect(procAddress("0100007F", true)).toBe("127.0.0.1");
    expect(procAddress("7F000001", false)).toBe("127.0.0.1");
    expect(procAddress("0500A8C0", true)).toBe("192.168.0.5");
    expect(procAddress("00000000000000000000000001000000", true)).toBe("::1");
    expect(procAddress("00000000000000000000000000000001", false)).toBe("::1");
    expect(procAddress("00000000000000000000000000000000", true)).toBe("::");
    // fd00::5 and 2001:db8:0:1::2, word by word as a little-endian kernel prints them.
    expect(procAddress("000000FD000000000000000005000000", true)).toBe("fd00::5");
    expect(procAddress("B80D0120010000000000000002000000", true)).toBe("2001:db8:0:1::2");
    // One zero group isn't shortened.
    expect(procAddress("B80D0120020000000400030006000500", true)).toBe("2001:db8:0:2:3:4:5:6");
    expect(procAddress("0000FFFF0100007F", true)).toBeNull();
    expect(procAddress("zz00007F", true)).toBeNull();
  });

  test("headers, error lines and broken lines are skipped", () => {
    const text = [
      "  sl  local_address rem_address   st tx_queue",
      "cat: can't open '/proc/net/tcp6': No such file or directory",
      "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1",
      "   1: 0100007F:XXXX 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1",
      "   2: 0100007F:0000 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1",
      "   3: 0100007F 00000000:0000 0A",
      "",
    ].join("\n");
    expect(parseListening(text, true)).toEqual([{ port: 3000, address: "127.0.0.1" }]);
  });
});

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nz-listening-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function fakeProcess(pid: number, tables: { tcp?: string; tcp6?: string }) {
  await mkdir(join(dir, String(pid), "net"), { recursive: true });
  if (tables.tcp !== undefined) await writeFile(join(dir, String(pid), "net", "tcp"), tables.tcp);
  if (tables.tcp6 !== undefined)
    await writeFile(join(dir, String(pid), "net", "tcp6"), tables.tcp6);
}

describe("from the host's /proc", () => {
  test("the process's tables, with or without tcp6", async () => {
    await fakeProcess(4242, {
      tcp: await fixture("redis-tcp"),
      tcp6: await fixture("redis-tcp6"),
    });
    expect((await procListening(dir, 4242, true))?.length).toBe(5);
    await fakeProcess(4343, { tcp: await fixture("redis-tcp") });
    expect(await procListening(dir, 4343, true)).toEqual([
      { port: 6380, address: "0.0.0.0" },
      { port: 6381, address: "127.0.0.1" },
    ]);
  });

  test("a process that isn't there, or a file that isn't a table, reads as nothing read", async () => {
    expect(await procListening(dir, 1, true)).toBeNull();
    await fakeProcess(77, { tcp: "not a table\n" });
    expect(await procListening(dir, 77, true)).toBeNull();
  });
});

const IMAGE = "traefik:v3.7.18";

interface FakeDockerState {
  running?: boolean;
  pid?: number;
  imageThere?: boolean;
  helperOutput?: string;
  startFails?: string;
  created: { name: string; config: Record<string, unknown> }[];
  removed: string[];
}

function fakeDocker(state: FakeDockerState): DockerClient {
  return {
    inspectContainer: async (id: string) => ({
      Id: `${id}-full`,
      State: { Running: state.running ?? true, Pid: state.pid ?? 0 },
    }),
    imageExists: async () => state.imageThere ?? true,
    createContainer: async (name: string, config: Record<string, unknown>) => {
      state.created.push({ name, config });
      return `${name}-id`;
    },
    startContainer: async () => {
      if (state.startFails) throw new Error(state.startFails);
    },
    waitContainer: async () => ({ StatusCode: 0 }),
    logs: async () =>
      (async function* () {
        yield new TextEncoder().encode(state.helperOutput ?? "");
      })(),
    removeContainer: async (name: string) => {
      state.removed.push(name);
    },
  } as unknown as DockerClient;
}

describe("container.listening", () => {
  test("a runner on the server reads the container's process's tables, with no helper", async () => {
    await fakeProcess(5150, { tcp: await fixture("redis-tcp") });
    const state: FakeDockerState = { pid: 5150, created: [], removed: [] };
    const answer = await containerListening(fakeDocker(state), {
      id: "app",
      containerized: false,
      image: IMAGE,
      procRoot: dir,
    });
    expect(answer).toEqual({
      readable: true,
      via: "namespace",
      sockets: [
        { port: 6380, address: "0.0.0.0" },
        { port: 6381, address: "127.0.0.1" },
      ],
    });
    expect(listeningAnswerSchema.safeParse(answer).success).toBe(true);
    expect(state.created).toEqual([]);
  });

  test("a containerized runner asks a helper in the container's network, then removes it", async () => {
    const state: FakeDockerState = {
      pid: 5150,
      helperOutput: `${await fixture("redis-tcp")}${await fixture("mapped-tcp6")}`,
      created: [],
      removed: [],
    };
    const answer = await containerListening(fakeDocker(state), {
      id: "app",
      containerized: true,
      image: IMAGE,
      procRoot: dir,
    });
    expect(answer.readable && answer.via).toBe("helper");
    expect(answer.readable && answer.sockets.map((item) => `${item.address} ${item.port}`)).toEqual(
      ["0.0.0.0 6380", "127.0.0.1 6381", "::ffff:127.0.0.1 6390", "::ffff:0.0.0.0 6391", ":: 6392"],
    );
    expect(state.created).toHaveLength(1);
    const helper = state.created[0] as { name: string; config: Record<string, unknown> };
    expect(helper.name).toMatch(/^nearzero-router-listen-[0-9a-f]{8}$/);
    expect(helper.config).toMatchObject({
      Image: IMAGE,
      Entrypoint: ["cat", "/proc/net/tcp", "/proc/net/tcp6"],
      HostConfig: {
        NetworkMode: "container:app-full",
        CapDrop: ["ALL"],
        ReadonlyRootfs: true,
      },
    });
    expect((helper.config.HostConfig as Record<string, unknown>).Mounts).toBeUndefined();
    expect(state.removed).toEqual([helper.name]);
  });

  test("a host /proc that can't be read falls back to the helper", async () => {
    const state: FakeDockerState = {
      pid: 999_999,
      helperOutput: await fixture("redis-tcp"),
      created: [],
      removed: [],
    };
    const answer = await containerListening(fakeDocker(state), {
      id: "app",
      containerized: false,
      image: IMAGE,
      procRoot: dir,
    });
    expect(answer.readable && answer.via).toBe("helper");
  });

  test("otherwise it says why the sockets couldn't be read", async () => {
    const stopped = await containerListening(
      fakeDocker({ running: false, created: [], removed: [] }),
      { id: "app", containerized: true, image: IMAGE },
    );
    expect(stopped).toEqual({ readable: false, reason: "The container isn't running." });

    const noImage = await containerListening(
      fakeDocker({ imageThere: false, created: [], removed: [] }),
      { id: "app", containerized: true, image: IMAGE },
    );
    expect(noImage).toEqual({
      readable: false,
      reason:
        "The router's image (traefik:v3.7.18) isn't on this server, so the helper that reads them can't run.",
    });

    const refused: FakeDockerState = {
      startFails: "cannot join network of a non running container",
      created: [],
      removed: [],
    };
    const failed = await containerListening(fakeDocker(refused), {
      id: "app",
      containerized: true,
      image: IMAGE,
    });
    expect(failed).toEqual({
      readable: false,
      reason:
        "The helper that reads them couldn't: cannot join network of a non running container.",
    });
    expect(refused.removed).toHaveLength(1);

    const distroless = await containerListening(
      fakeDocker({ helperOutput: "exec: cat: not found\n", created: [], removed: [] }),
      { id: "app", containerized: true, image: IMAGE },
    );
    expect(distroless).toEqual({
      readable: false,
      reason: 'The helper that reads them couldn\'t: it printed "exec: cat: not found".',
    });
  });

  test("the helper needs nothing in the app's image", () => {
    const config = listeningHelperConfig(IMAGE, "abc");
    expect(config.Image).toBe(IMAGE);
    expect(config.Entrypoint).toEqual([...LISTENING_HELPER_COMMAND]);
    expect(config.HostConfig).toMatchObject({
      NetworkMode: "container:abc",
      SecurityOpt: ["no-new-privileges:true"],
    });
  });
});
