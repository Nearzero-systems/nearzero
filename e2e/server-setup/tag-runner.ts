import { cp, lstat, mkdir, readdir, readFile, readlink, rm, symlink } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { $ } from "bun";

/**
 * Builds the runner of a released tag of this repository for one server platform, as that tag's
 * Dockerfile builds it (its runner-binaries stage: the frozen dependencies, then
 * `bun build runner/src/main.ts --compile --target=<target>` with the tag's own target names and
 * C library check), in a temporary `git worktree` of the tag that is removed afterwards. For the
 * runner-update rehearsal of spec 32.25: a server still running an older release's runner.
 *
 *   bun e2e/server-setup/tag-runner.ts <tag> <x64|arm64> <glibc|musl> <folder>
 *
 * Nothing is downloaded: the tag's bun.lock must be this checkout's, apart from the workspaces'
 * own version numbers, so the runner's dependencies are the ones installed here, linked as
 * `bun install --frozen-lockfile` lays them out. The binary and its SHA256SUMS stay in <folder>,
 * and a rerun with the binary there builds nothing.
 */

const [tag, arch, libc, folder] = process.argv.slice(2);
if (
  !tag ||
  (arch !== "x64" && arch !== "arm64") ||
  (libc !== "glibc" && libc !== "musl") ||
  !folder
) {
  console.error(
    "Usage: bun e2e/server-setup/tag-runner.ts <tag> <x64|arm64> <glibc|musl> <folder>",
  );
  process.exit(2);
}

const ROOT = resolve(import.meta.dir, "..", "..");
// The tag's runner/scripts/build.ts names these.
const TARGETS = {
  "x64-glibc": ["bun-linux-x64-baseline", "nearzero-runner-linux-x64"],
  "arm64-glibc": ["bun-linux-arm64", "nearzero-runner-linux-arm64"],
  "x64-musl": ["bun-linux-x64-musl-baseline", "nearzero-runner-linux-x64-musl"],
  "arm64-musl": ["bun-linux-arm64-musl", "nearzero-runner-linux-arm64-musl"],
} as const;
const [target, file] = TARGETS[`${arch}-${libc}`];
const out = resolve(folder, file);

if (await Bun.file(out).exists()) {
  console.log(`${out} is there already`);
  process.exit(0);
}

const commit = (
  await $`git -C ${ROOT} rev-parse --verify ${`${tag}^{commit}`}`.quiet().text()
).trim();
// Beside the output folder, outside this checkout.
const tree = `${resolve(folder)}-worktree-${Date.now().toString(36)}`;
await $`git -C ${ROOT} worktree add --detach ${tree} ${commit}`.quiet();
try {
  // The workspaces' own version numbers change with every release and change no dependency.
  const lockWithoutVersions = async (path: string) =>
    (await readFile(path, "utf8")).replace(/^\s+"version": "[^"]*",\n/gm, "");
  const theirs = await lockWithoutVersions(join(tree, "bun.lock"));
  const ours = await lockWithoutVersions(join(ROOT, "bun.lock"));
  if (theirs !== ours) {
    throw new Error(
      `${tag}'s bun.lock isn't this checkout's, so its dependencies can't be taken from here without downloading them.`,
    );
  }
  for (const workspace of ["runner", join("packages", "shared")]) {
    await linkDependencies(
      join(ROOT, workspace, "node_modules"),
      join(tree, workspace, "node_modules"),
    );
  }
  await mkdir(dirname(out), { recursive: true });
  await $`bun build ${join(tree, "runner", "src", "main.ts")} --compile --target=${target} --outfile=${out}`
    .cwd(tree)
    .quiet();
  const { interpreterLibc } = (await import(join(tree, "runner", "scripts", "libc.ts"))) as {
    interpreterLibc: (bytes: Uint8Array) => string | null;
  };
  const found = interpreterLibc(new Uint8Array(await Bun.file(out).slice(0, 65536).arrayBuffer()));
  if (found !== libc)
    throw new Error(`${file} was built for ${found ?? "an unknown C library"}, not ${libc}.`);
  const digest = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(out).arrayBuffer())
    .digest("hex");
  await Bun.write(join(folder, "SHA256SUMS"), `${digest}  ${file}\n`);
  await Bun.write(join(folder, "SOURCE"), `${tag} ${commit} ${target}\n`);
  console.log(`Built ${tag}'s ${file} (${target}) in ${folder}`);
} catch (error) {
  await rm(out, { force: true });
  throw error;
} finally {
  await $`git -C ${ROOT} worktree remove --force ${tree}`.quiet().nothrow();
}

/**
 * Copies a workspace's node_modules links into the tag's tree, with every package they lead to
 * in the shared store (node_modules/.bun), following those packages' own links.
 */
async function linkDependencies(from: string, to: string): Promise<void> {
  const copied = new Set<string>();
  const visit = async (directory: string, into: string): Promise<void> => {
    const entries = await readdir(directory).catch(() => [] as string[]);
    await mkdir(into, { recursive: true });
    for (const name of entries) {
      const path = join(directory, name);
      const info = await lstat(path);
      if (name.startsWith("@") && info.isDirectory()) {
        await visit(path, join(into, name));
        continue;
      }
      if (!info.isSymbolicLink()) continue;
      const link = await readlink(path);
      await symlink(link, join(into, name)).catch(() => {});
      const resolved = resolve(directory, link);
      const store = join(ROOT, "node_modules", ".bun");
      if (!resolved.startsWith(`${store}/`)) continue;
      const [entry] = relative(store, resolved).split("/");
      if (!entry || copied.has(entry)) continue;
      copied.add(entry);
      const target = join(tree, "node_modules", ".bun", entry);
      await cp(join(store, entry), target, { recursive: true, verbatimSymlinks: true });
      await visit(join(store, entry, "node_modules"), join(target, "node_modules"));
    }
  };
  await visit(from, to);
}
