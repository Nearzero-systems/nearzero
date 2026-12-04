import { relative } from "node:path";
import { COPIES, copyRegion, embed, PATHS, REPO_ROOT, readSources } from "./files.ts";

/**
 * Copies installer/compose.yml and installer/nearzero into install.sh, which carries them so the
 * published installer is a single checksummed file, and the uninstaller's code that finds
 * Nearzero 0.1.x (its NEARZERO_LEGACY_INVENTORY block), so both find it the same way. Also copies
 * the uninstaller's NEARZERO_SETUP_ADDED block into the runner (runner/src/uninstall), whose
 * removal script runs it.
 *
 *   bun installer/scripts/embed.ts           update install.sh and the runner's copy
 *   bun installer/scripts/embed.ts --check   fail when either is out of date
 */

const check = process.argv.includes("--check");
const sources = await readSources();
const files = [
  { path: PATHS.install, update: (text: string) => embed(text, sources) },
  ...COPIES.map(({ marker, source, path }) => ({
    path,
    update: (text: string) => copyRegion(text, sources[source], marker, relative(REPO_ROOT, path)),
  })),
];

const stale: string[] = [];
for (const { path, update } of files) {
  const current = await Bun.file(path).text();
  const updated = update(current);
  if (updated === current) continue;
  stale.push(relative(REPO_ROOT, path));
  if (!check) await Bun.write(path, updated);
}

if (stale.length === 0) {
  process.stdout.write(
    "install.sh carries the current compose file, nearzero command and 0.1.x inventory, and the runner the uninstaller's current setup block.\n",
  );
} else if (check) {
  console.error(
    `${stale.join(" and ")} ${stale.length === 1 ? "carries" : "carry"} an old copy of compose.yml, nearzero or a block of uninstall.sh. Run: bun installer/scripts/embed.ts`,
  );
  process.exit(1);
} else {
  process.stdout.write(`Updated ${stale.join(" and ")} with the current copies.\n`);
}
