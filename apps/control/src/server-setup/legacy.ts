/// <reference path="../text-imports.d.ts" />
import { legacyFoundMessage, type SetupLegacyView } from "@nearzero/shared";
// The uninstaller itself, so server setup finds and removes Nearzero 0.1.x by exactly its rules
// (spec 32.8, 32.10): the published one and this one are the same file.
import uninstaller from "../../../../installer/uninstall.sh" with { type: "text" };

/**
 * Nearzero 0.1.x left on a server being set up (spec 32.10). Step 3 runs the uninstaller with
 * --list-0.1.x, which only reads; when it finds 0.1.x, setup stops there with the names, and the
 * console offers "Remove 0.1.x from this server". Setup started that way runs the uninstaller
 * with --remove-0.1.x --only-0.1.x, which removes 0.1.x and nothing of 1.0, then goes on.
 */

export function legacyListScript(): string {
  return `set -- --list-0.1.x\n${uninstaller}`;
}

export function legacyRemovalScript(): string {
  return `set -- --remove-0.1.x --only-0.1.x\n${uninstaller}`;
}

export interface LegacyFound extends SetupLegacyView {
  found: boolean;
}

/** Reads what --list-0.1.x printed. */
export function parseLegacyList(out: string): LegacyFound {
  const names: string[] = [];
  const lines: string[] = [];
  let found = false;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line === "legacy=found") found = true;
    else if (line.startsWith("legacy_name=")) {
      const name = line.slice("legacy_name=".length).trim();
      if (name && !names.includes(name)) names.push(name);
    } else if (line.startsWith("legacy_line=")) {
      const text = line.slice("legacy_line=".length).trim();
      if (text) lines.push(text);
    }
  }
  return { found, names, lines };
}

export { legacyFoundMessage };
