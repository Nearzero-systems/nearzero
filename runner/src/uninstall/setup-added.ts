/// <reference path="./text-imports.d.ts" />
// The uninstaller's block, as the runner carries it (setup-added.sh, a copy that
// installer/scripts/embed.ts keeps identical), so the runner removes what server setup added
// exactly as the uninstaller does (spec 32.23b).
import copy from "./setup-added.sh" with { type: "text" };

const MARKER = "NEARZERO_SETUP_ADDED";

/** The code between `# >>> <marker>` and `# <<< <marker>` in a script, without those lines. */
export function scriptBlock(script: string, marker: string): string {
  const start = script.indexOf(`\n# >>> ${marker}\n`);
  const end = script.indexOf(`\n# <<< ${marker}\n`);
  if (start < 0 || end < start) throw new Error(`The script has no ${marker} block.`);
  return script.slice(start + `\n# >>> ${marker}\n`.length, end + 1);
}

/**
 * The uninstaller's NEARZERO_SETUP_ADDED block (plain sh): it defines `nzu_remove_setup_added`,
 * which removes the firewall rules, Docker CLI plugins and folders server setup wrote down in
 * /var/lib/nearzero/setup-added as its own, its SSH configuration backup and Nearzero's Docker
 * daemon log. Run before /var/lib/nearzero goes, since the list is there.
 */
export const SETUP_ADDED_BLOCK = scriptBlock(copy, MARKER);
