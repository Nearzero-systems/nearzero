import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandParamsSchemas } from "@nearzero/shared";
import { parseDockerSize, pruneRailpackCache } from "../src/builds/build.ts";
import { type CommandContext, handlerFor } from "../src/commands.ts";
import { DockerClient } from "../src/docker/client.ts";

/**
 * The daily Docker cleanup (spec 9.4, 14.4): its build cache part (R3-04), and the images it
 * keeps for rollback (33.2a).
 */

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "nz-cleanup-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the daily cleanup removes all unused build cache (R3-04)", () => {
  test("Docker's own builder is asked for every unused record, not only dangling ones", async () => {
    const socketPath = join(dir, "docker.sock");
    const seen: string[] = [];
    const server = Bun.serve({
      unix: socketPath,
      fetch(request) {
        const url = new URL(request.url);
        seen.push(`${request.method} ${url.pathname}${url.search}`);
        if (url.pathname === "/_ping") {
          return new Response("OK", { headers: { "api-version": "1.47" } });
        }
        return Response.json({ SpaceReclaimed: 2_000_000 });
      },
    });
    try {
      const docker = new DockerClient({ socketPath });
      expect(await docker.pruneBuildCache()).toEqual({ SpaceReclaimed: 2_000_000 });
      expect(seen.at(-1)).toBe("POST /v1.47/build/prune?all=true");
    } finally {
      server.stop(true);
    }
  });

  test("Railpack's BuildKit builder is pruned too, and what it freed counts", async () => {
    const bin = join(dir, "bin");
    await Bun.write(join(bin, ".keep"), "");
    const calls = join(dir, "calls.txt");
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh
echo "$*" >> ${calls}
case "$*" in
  "buildx inspect nearzero-railpack") exit 0 ;;
  "buildx prune --builder nearzero-railpack --all --force") printf 'ID\\tRECLAIMABLE\\tSIZE\\nabc\\ttrue\\t1.5GB\\nTotal:\\t1.5GB\\n'; exit 0 ;;
esac
exit 1
`,
    );
    await chmod(join(bin, "docker"), 0o755);
    const freed = await pruneRailpackCache(
      { PATH: `${bin}:/usr/bin:/bin` },
      new AbortController().signal,
    );
    expect(freed).toBe(1_500_000_000);
    expect((await Bun.file(calls).text()).trim().split("\n")).toEqual([
      "buildx inspect nearzero-railpack",
      "buildx prune --builder nearzero-railpack --all --force",
    ]);
  });

  test("a server that never built with Railpack has nothing more to prune", async () => {
    expect(await pruneRailpackCache({ PATH: "/nonexistent" }, new AbortController().signal)).toBe(
      0,
    );
  });

  test("sizes as Docker prints them", () => {
    expect(parseDockerSize("1.234GB")).toBe(1_234_000_000);
    expect(parseDockerSize("512MB")).toBe(512_000_000);
    expect(parseDockerSize("12.3kB")).toBe(12_300);
    expect(parseDockerSize("0B")).toBe(0);
    expect(parseDockerSize("n/a")).toBe(0);
  });
});

/** Answers every Engine call with `SpaceReclaimed`, recording each as method, path and query. */
function engine(dir: string, freed = 1_000) {
  const socketPath = join(dir, `docker-${crypto.randomUUID().slice(0, 8)}.sock`);
  const seen: { path: string; filters: unknown }[] = [];
  const server = Bun.serve({
    unix: socketPath,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/_ping") {
        return new Response("OK", { headers: { "api-version": "1.47" } });
      }
      const filters = url.searchParams.get("filters");
      seen.push({
        path: `${request.method} ${url.pathname}`,
        filters: filters ? JSON.parse(filters) : null,
      });
      return Response.json({ SpaceReclaimed: freed });
    },
  });
  return { docker: new DockerClient({ socketPath }), seen, stop: () => server.stop(true) };
}

describe("the daily cleanup keeps versions for rollback (33.2a)", () => {
  test("the image prune skips images with the label, through Docker's label! filter", async () => {
    const { docker, seen, stop } = engine(dir);
    try {
      await docker.pruneImages(true, "dev.nearzero.service");
      await docker.pruneImages(true);
      await docker.pruneImages(false);
      expect(seen).toEqual([
        {
          path: "POST /v1.47/images/prune",
          filters: { dangling: ["false"], "label!": ["dev.nearzero.service"] },
        },
        { path: "POST /v1.47/images/prune", filters: { dangling: ["false"] } },
        { path: "POST /v1.47/images/prune", filters: { dangling: ["true"] } },
      ]);
    } finally {
      stop();
    }
  });

  function pruneContext() {
    const calls: [boolean, string | undefined][] = [];
    const docker = {
      pruneImages: async (unused: boolean, keepLabel?: string) => {
        calls.push([unused, keepLabel]);
        return { SpaceReclaimed: unused ? 5_000 : 700 };
      },
    };
    const ctx = { docker, signal: new AbortController().signal } as unknown as CommandContext;
    return { ctx, calls };
  }

  test("with keepLabel: labelled images stay, untagged ones go anyway, and the answer echoes it", async () => {
    const { ctx, calls } = pruneContext();
    const params = commandParamsSchemas["system.prune"].parse({
      images: "unused",
      buildCache: false,
      keepLabel: "dev.nearzero.service",
    });
    const result = await handlerFor("system.prune")(params, ctx);
    expect(calls).toEqual([
      [true, "dev.nearzero.service"],
      [false, undefined],
    ]);
    expect(result).toEqual({ reclaimedBytes: 5_700, keepLabel: "dev.nearzero.service" });
  });

  test("without it, every unused image goes, and the answer doesn't say it kept any", async () => {
    const { ctx, calls } = pruneContext();
    const params = commandParamsSchemas["system.prune"].parse({ buildCache: false });
    const result = await handlerFor("system.prune")(params, ctx);
    expect(calls).toEqual([[true, undefined]]);
    expect(result).toEqual({ reclaimedBytes: 5_000 });
  });

  test("a prune of untagged images only has nothing to keep", async () => {
    const { ctx, calls } = pruneContext();
    const params = commandParamsSchemas["system.prune"].parse({
      images: "dangling",
      buildCache: false,
      keepLabel: "dev.nearzero.service",
    });
    const result = await handlerFor("system.prune")(params, ctx);
    expect(calls).toEqual([[false, undefined]]);
    expect(result).toEqual({ reclaimedBytes: 700, keepLabel: "dev.nearzero.service" });
  });

  test("a label that isn't a label key is refused", () => {
    for (const keepLabel of ["", "a=b", "x y", "-dash"]) {
      expect(commandParamsSchemas["system.prune"].safeParse({ keepLabel }).success).toBe(false);
    }
  });
});
