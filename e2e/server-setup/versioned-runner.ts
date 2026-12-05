import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * Builds this source's runners reporting another VERSION, for the runner-update tests only
 * (spec 32.25): an older one stands for a runner an earlier Nearzero installed, a newer one for
 * the runner the next release carries. Nothing but the version differs, so the router keeps its
 * fingerprint. `bun run --cwd runner build` and the release are unchanged.
 *
 *   bun e2e/server-setup/versioned-runner.ts <folder> <version> <x64|arm64>
 *
 * Writes the glibc and musl runners for the architecture and their SHA256SUMS. It runs in its
 * own process: Bun.build doesn't run inside `bun test`.
 */

const [dir, version, arch] = process.argv.slice(2);
if (!dir || !version || (arch !== "x64" && arch !== "arm64")) {
  console.error("Usage: bun e2e/server-setup/versioned-runner.ts <folder> <version> <x64|arm64>");
  process.exit(2);
}

const ROOT = resolve(import.meta.dir, "..", "..");
// The same targets as the suite's own runners, spelled as the command line spells them.
const targets =
  arch === "arm64"
    ? [
        ["bun-linux-arm64", "nearzero-runner-linux-arm64"],
        ["bun-linux-arm64-musl", "nearzero-runner-linux-arm64-musl"],
      ]
    : [
        ["bun-linux-x64-baseline", "nearzero-runner-linux-x64"],
        ["bun-linux-x64-musl-baseline", "nearzero-runner-linux-x64-musl"],
      ];

await mkdir(dir, { recursive: true });
const sums: string[] = [];
for (const [target, file] of targets as [string, string][]) {
  const outfile = join(dir, file);
  const built = await Bun.build({
    entrypoints: [join(ROOT, "runner", "src", "main.ts")],
    compile: { target: target as Bun.Build.CompileTarget, outfile },
    plugins: [
      {
        name: "runner-version",
        setup(build) {
          build.onLoad({ filter: /packages[\\/]shared[\\/]src[\\/]version\.ts$/ }, async (args) => {
            const text = await readFile(args.path, "utf8");
            const contents = text.replace(
              /export const VERSION = "[^"]+";/,
              `export const VERSION = "${version}";`,
            );
            if (contents === text) throw new Error("VERSION wasn't found in version.ts");
            return { contents, loader: "ts" };
          });
        },
      },
    ],
  });
  if (!built.success) {
    console.error(built.logs.map(String).join("\n"));
    process.exit(1);
  }
  const digest = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(outfile).arrayBuffer())
    .digest("hex");
  sums.push(`${digest}  ${file}`);
}
await Bun.write(join(dir, "SHA256SUMS"), `${sums.join("\n")}\n`);
console.log(`Built the ${version} runners for ${arch} in ${dir}`);
