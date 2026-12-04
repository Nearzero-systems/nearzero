import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { BUILD_CACHE_ID } from "../docker/client.ts";
import { writeFileAtomically } from "../router/files.ts";

/**
 * The build cache Nearzero's builds make (spec 32.10). Builds through the Engine's own builder
 * (Dockerfile, Nixpacks, static and Compose builds) leave cache records that carry no label, so
 * the runner notes which records appeared while each of its builds ran, one id per line in
 * `build-cache` in its work folder. The uninstaller (from the runner's state volume on the
 * Nearzero host) and `server.uninstall` (on a server) remove exactly those, and nothing else of
 * the builder's cache. Railpack's builder keeps its cache in a volume of its own, which goes with
 * the builder.
 *
 * A record is noted only when it is new: one that was there before the build (a layer someone
 * else's build made) is never taken.
 */

export const BUILD_CACHE_FILE = "build-cache";

interface CacheReader {
  buildCacheIds?: () => Promise<string[]>;
}

async function currentIds(docker: CacheReader): Promise<string[] | null> {
  if (typeof docker.buildCacheIds !== "function") return null;
  return docker.buildCacheIds().catch(() => null);
}

/** One write at a time, so builds finishing together don't lose each other's lines. */
let writes: Promise<unknown> = Promise.resolve();

/** Adds ids to the record, keeping each once. */
export function recordBuildCache(file: string, ids: readonly string[]): Promise<void> {
  const wanted = ids.filter((id) => BUILD_CACHE_ID.test(id));
  if (wanted.length === 0) return Promise.resolve();
  const write = writes.then(async () => {
    const known = await readBuildCacheRecord(file);
    const next = [...new Set([...known, ...wanted])];
    if (next.length === known.length) return;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomically(file, `${next.join("\n")}\n`, 0o600);
  });
  writes = write.catch(() => {});
  return write;
}

/** The ids recorded so far. */
export async function readBuildCacheRecord(file: string): Promise<string[]> {
  return (await readFile(file, "utf8").catch(() => ""))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => BUILD_CACHE_ID.test(line));
}

/**
 * Runs a build and records the cache records that appeared while it ran, whether it succeeded or
 * not (a failed build leaves cache too). Recording never fails the build.
 */
export async function withBuildCacheRecorded<T>(
  docker: CacheReader,
  file: string,
  build: () => Promise<T>,
): Promise<T> {
  const before = await currentIds(docker);
  try {
    return await build();
  } finally {
    if (before) {
      const after = await currentIds(docker);
      if (after) {
        const known = new Set(before);
        await recordBuildCache(
          file,
          after.filter((id) => !known.has(id)),
        ).catch(() => {});
      }
    }
  }
}
