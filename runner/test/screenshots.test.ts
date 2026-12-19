import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandParamsSchemas, imageInfo, screenshotAnswerSchema, VERSION } from "@nearzero/shared";
import { CommandError, handlerFor } from "../src/commands.ts";
import { DockerError } from "../src/docker/client.ts";
import { resetShots, type ShotDeps, takeScreenshot } from "../src/screenshots/handlers.ts";

/**
 * `site.screenshot` (spec 43) against a fake Docker command line that prints what a browser
 * container would, and a fake Engine for the checks, the image and the cleanup.
 */

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** A 640 by 400 PNG's first bytes: enough for its header to say what it is. */
function png(width = 640, height = 400): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

let dir = "";
let bin = "";
let calls = "";
let mode = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "nz-shots-"));
  bin = join(dir, "bin");
  calls = join(dir, "calls.txt");
  mode = join(dir, "mode");
  await Bun.write(join(dir, "shot.png"), png());
  await Bun.write(join(bin, ".keep"), "");
  // The browser container as the CLI shows it: the image on standard output.
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${calls}
case "$(cat ${mode})" in
  ok) exec cat ${join(dir, "shot.png")} ;;
  slow) exec sleep 60 ;;
  big) exec head -c 3000000 /dev/zero ;;
  text) echo "<html>hello</html>"; exit 0 ;;
  refused) echo "http://web-1a2b3c4d:3000/ didn't answer: net::ERR_CONNECTION_REFUSED." >&2; exit 3 ;;
esac
exit 1
`,
  );
  await chmod(join(bin, "docker"), 0o755);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  resetShots();
  await writeFile(calls, "");
  await writeFile(mode, "ok");
});

interface FakeEngine {
  deps: ShotDeps;
  removed: { id: string; force?: boolean }[];
  pulled: string[];
  brought: string[];
}

function engine(
  options: {
    labels?: Record<string, string>;
    running?: boolean;
    networks?: string[];
    missing?: boolean;
    imagePresent?: boolean;
    pullFails?: boolean;
    leftovers?: string[];
    /** Leftover browser containers' ages in seconds, by id (old by default). */
    ages?: Record<string, number>;
    signal?: AbortSignal;
  } = {},
): FakeEngine {
  const removed: { id: string; force?: boolean }[] = [];
  const pulled: string[] = [];
  const brought: string[] = [];
  const docker = {
    async inspectContainer(id: string) {
      if (options.missing) throw new DockerError(404, `No such container: ${id}`);
      return {
        Config: { Labels: options.labels ?? { "dev.nearzero.service": "svc-1" } },
        State: { Running: options.running ?? true },
        NetworkSettings: {
          Networks: Object.fromEntries(
            (options.networks ?? ["nearzero-edge"]).map((name) => [
              name,
              { IPAddress: "192.0.2.15", Aliases: null },
            ]),
          ),
        },
      };
    },
    async imageExists() {
      return options.imagePresent ?? true;
    },
    async pullImage(reference: string) {
      pulled.push(reference);
      if (options.pullFails) throw new Error("manifest unknown");
      return {};
    },
    async noteBrought(reference: string) {
      brought.push(reference);
    },
    async listContainers() {
      const now = Date.now() / 1000;
      return (options.leftovers ?? []).map((Id) => ({
        Id,
        Created: now - (options.ages?.[Id] ?? 3600),
      }));
    },
    async removeContainer(id: string, remove: { force?: boolean } = {}) {
      removed.push({ id, force: remove.force });
    },
  } as unknown as ShotDeps["docker"];
  return {
    deps: {
      docker,
      env: { PATH: `${bin}:/usr/bin:/bin` },
      log: quiet,
      signal: options.signal ?? new AbortController().signal,
    },
    removed,
    pulled,
    brought,
  };
}

const params = { serviceId: "svc-1", container: "web-1a2b3c4d", port: 3000 };

async function dockerCalls(): Promise<string[][]> {
  const text = (await Bun.file(calls).text()).trim();
  return text ? text.split("\n").map((line) => line.split(" ")) : [];
}

async function failure(promise: Promise<unknown>): Promise<CommandError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CommandError);
    return error as CommandError;
  }
  throw new Error("It didn't fail.");
}

describe("site.screenshot (spec 43)", () => {
  test("runs the browser locked down, on the app's network only, and answers the image", async () => {
    const fake = engine({ imagePresent: false, leftovers: ["old-shot"] });
    const answer = await takeScreenshot(params, fake.deps);
    expect(screenshotAnswerSchema.parse(answer)).toEqual(answer);
    expect(answer).toMatchObject({ contentType: "image/png", width: 640, height: 400 });
    expect(imageInfo(new Uint8Array(Buffer.from(answer.data, "base64")))?.width).toBe(640);
    // The image of the runner's own version, pulled once and noted for uninstall.
    const image = `ghcr.io/nearzero-systems/nearzero-shot:${VERSION}`;
    expect(fake.pulled).toEqual([image]);
    expect(fake.brought).toEqual([image]);
    // A browser container a stopped runner left is removed first.
    expect(fake.removed).toEqual([{ id: "old-shot", force: true }]);
    const [argv, ...more] = await dockerCalls();
    expect(more).toEqual([]);
    const name = argv?.[3] as string;
    expect(name).toMatch(/^nearzero-shot-[0-9a-f]{12}$/);
    expect(argv).toEqual([
      "run",
      "--rm",
      "--name",
      name,
      "--pull",
      "never",
      "--network",
      "nearzero-edge",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,nodev,size=256m",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "10001:10001",
      "--memory",
      "512m",
      "--memory-swap",
      "512m",
      "--pids-limit",
      "256",
      "--cpus",
      "1",
      "--log-driver",
      "none",
      "--env",
      "NEARZERO_SHOT_PIN=192.0.2.15",
      "--label",
      "dev.nearzero.managed=true",
      "--label",
      "dev.nearzero.component=shot",
      "--label",
      "dev.nearzero.edition=1",
      image,
      "http://web-1a2b3c4d:3000/",
      "1280",
      "800",
      "0.5",
    ]);
    expect(argv).not.toContain("host");
    expect(argv).not.toContain("--privileged");
  });

  test("a browser that runs over its time is killed and its container removed", async () => {
    await writeFile(mode, "slow");
    const fake = engine();
    const started = Date.now();
    const error = await failure(takeScreenshot(params, { ...fake.deps, timeoutMs: 300 }));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(error.code).toBe("timeout");
    const name = (await dockerCalls())[0]?.[3];
    expect(fake.removed).toEqual([{ id: name as string, force: true }]);
  });

  test("an image over the size limit is cut off, never read whole, and its container removed", async () => {
    await writeFile(mode, "big");
    const fake = engine();
    const error = await failure(takeScreenshot(params, { ...fake.deps, maxBytes: 100_000 }));
    expect(error.code).toBe("failed");
    expect(error.message).toBe("The screenshot was over 100000 bytes.");
    const name = (await dockerCalls())[0]?.[3];
    expect(fake.removed).toEqual([{ id: name as string, force: true }]);
  });

  test("an app that doesn't answer fails with the browser's own words; nothing is left to remove", async () => {
    await writeFile(mode, "refused");
    const fake = engine();
    const error = await failure(takeScreenshot(params, fake.deps));
    expect(error.code).toBe("failed");
    expect(error.message).toContain("ERR_CONNECTION_REFUSED");
    expect(fake.removed).toEqual([]);
  });

  test("output that isn't an image is refused", async () => {
    await writeFile(mode, "text");
    const error = await failure(takeScreenshot(params, engine().deps));
    expect(error.message).toBe("The browser answered something that isn't an image.");
  });

  test("only the service's own running container on the private network is opened", async () => {
    const cases: [Parameters<typeof engine>[0], string][] = [
      [{ missing: true }, "not_found"],
      [{ labels: { "dev.nearzero.service": "svc-2" } }, "invalid"],
      [{ labels: { "dev.nearzero.component": "control" } }, "invalid"],
      [{ running: false }, "failed"],
      [{ networks: ["bridge"] }, "failed"],
    ];
    for (const [options, code] of cases) {
      const error = await failure(takeScreenshot(params, engine(options).deps));
      expect(error.code).toBe(code as CommandError["code"]);
    }
    expect(await dockerCalls()).toEqual([]);
  });

  test("an image that can't be pulled (before a release publishes it) isn't tried again soon", async () => {
    const fake = engine({ imagePresent: false, pullFails: true });
    const first = await failure(takeScreenshot(params, fake.deps));
    expect(first.message).toContain("couldn't be pulled: manifest unknown");
    const second = await failure(takeScreenshot(params, fake.deps));
    expect(second.message).toContain("couldn't be pulled a moment ago");
    expect(fake.pulled).toHaveLength(1);
    expect(fake.brought).toEqual([]);
    expect(await dockerCalls()).toEqual([]);
  });

  test("shots on one server run one at a time", async () => {
    const fake = engine();
    const answers = await Promise.all([
      takeScreenshot(params, fake.deps),
      takeScreenshot(params, fake.deps),
    ]);
    expect(answers.map((answer) => answer.width)).toEqual([640, 640]);
    expect(await dockerCalls()).toHaveLength(2);
  });

  test("the command's parameters refuse anything but a container name and a port", () => {
    const schema = commandParamsSchemas["site.screenshot"];
    expect(schema.safeParse(params).success).toBe(true);
    for (const container of ["--network=host", "web 1", "", "a/b", "x".repeat(129)]) {
      expect(schema.safeParse({ ...params, container }).success).toBe(false);
    }
    for (const port of [0, 65536, 80.5]) {
      expect(schema.safeParse({ ...params, port }).success).toBe(false);
    }
    expect(typeof handlerFor("site.screenshot")).toBe("function");
  });

  test("a browser another runner started a moment ago is left alone", async () => {
    const fake = engine({ leftovers: ["old-shot", "busy-shot"], ages: { "busy-shot": 5 } });
    await takeScreenshot(params, fake.deps);
    expect(fake.removed).toEqual([{ id: "old-shot", force: true }]);
  });

  test("a command cancelled before its turn runs no browser and blames no image", async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = engine({ imagePresent: false, signal: controller.signal });
    const error = await failure(takeScreenshot(params, fake.deps));
    expect(error.code).toBe("cancelled");
    expect(await dockerCalls()).toEqual([]);
    expect(fake.pulled).toEqual([]);
  });

  test("a container with no address on the network isn't opened", async () => {
    const fake = engine();
    const inspect = fake.deps.docker.inspectContainer.bind(fake.deps.docker);
    fake.deps.docker.inspectContainer = (async (id: string) => {
      const details = await inspect(id);
      details.NetworkSettings.Networks["nearzero-edge"] = { IPAddress: "", Aliases: null };
      return details;
    }) as typeof fake.deps.docker.inspectContainer;
    const error = await failure(takeScreenshot(params, fake.deps));
    expect(error.message).toBe("web-1a2b3c4d has no address on nearzero-edge.");
    expect(await dockerCalls()).toEqual([]);
  });
});
