/**
 * THIRD_PARTY_NOTICES (spec 32.16): what it lists and how it reads. Pure functions only, so the
 * tests can run them on made-up input; build.ts gathers the real input (shipped.ts finds what
 * the image carries) and writes the file.
 */

/** Where in the image an npm package's code or files end up. */
export type Place = "control" | "supervisor" | "console-server" | "browser" | "runner";

export const PLACES: Record<Place, string> = {
  control: "/app/control: the control plane (API and background jobs)",
  supervisor: "/app/bin: the container's supervisor and health check",
  "console-server": "/app/console/server: the console's server",
  browser: "/app/console/client: the console's pages, styles and fonts, sent to browsers",
  runner: "/app/runner, /app/runner-binaries, and the runner binaries attached to each release",
};

const PLACE_ORDER: Place[] = ["control", "supervisor", "console-server", "browser", "runner"];

export function sortPlaces(places: Iterable<Place>): Place[] {
  return [...new Set(places)].sort((a, b) => PLACE_ORDER.indexOf(a) - PLACE_ORDER.indexOf(b));
}

export interface NpmPackage {
  name: string;
  version: string;
  /** The license package.json declares, as an SPDX expression, or null when it declares none. */
  license: string | null;
  repository: string | null;
  places: Place[];
  /** The package's own license files, relative to its folder. Empty when it has none. */
  licenseFiles: string[];
  /** The license text kept in notices/licenses/npm/, or null when there is none. */
  text: string | null;
}

export interface Builder {
  name: string;
  version: string;
  license: string;
  /** The upstream repository, and the release tag the binaries come from. */
  repository: string;
  tag: string;
  /** Where the image installs it. */
  path: string;
  text: string;
}

export interface NoticesInput {
  packages: NpmPackage[];
  builders: Builder[];
  /** notices/country-table.txt, the country table's notice (spec 32.20). */
  countryTable: string;
  /** The Bun version the image is built on (the Dockerfile's BUN_VERSION). */
  bunVersion: string;
  /** The Alpine packages the Dockerfile installs into the image. */
  alpinePackages: string[];
  /**
   * The screenshot image's base (container/shot/Dockerfile, spec 43): the browser the runners
   * take screenshots of deployed sites with. It bundles no npm packages.
   */
  shotImage: { bunVersion: string; alpinePackages: string[] };
}

/**
 * Licenses that need no review: the permissive ones CONTRIBUTING.md accepts (MPL-2.0 only
 * unmodified), and MIT-0, which is MIT without its attribution condition.
 */
export const PERMISSIVE = new Set([
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "MPL-2.0",
]);

/**
 * Whether an SPDX license expression is permissive: with OR, one permissive choice is enough;
 * with AND, every part must be. An exception (WITH), anything unparseable, and a missing
 * license are not.
 */
export function isPermissive(expression: string | null): boolean {
  if (!expression) return false;
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
  let index = 0;
  let valid = true;
  const primary = (): boolean => {
    const token = tokens[index++];
    if (token === "(") {
      const value = or();
      if (tokens[index++] !== ")") valid = false;
      return value;
    }
    if (!token || token === ")" || /^(AND|OR|WITH)$/i.test(token)) {
      valid = false;
      return false;
    }
    if (tokens[index]?.toUpperCase() === "WITH") {
      index += 2;
      return false;
    }
    return PERMISSIVE.has(token);
  };
  const and = (): boolean => {
    let value = primary();
    while (tokens[index]?.toUpperCase() === "AND") {
      index++;
      value = primary() && value;
    }
    return value;
  };
  const or = (): boolean => {
    let value = and();
    while (tokens[index]?.toUpperCase() === "OR") {
      index++;
      value = and() || value;
    }
    return value;
  };
  const result = or();
  return valid && index === tokens.length && result;
}

/** The license package.json declares: `license`, or the older `licenses` list. */
export function declaredLicense(manifest: Record<string, unknown>): string | null {
  const name = (value: unknown): string | null => {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value === "object" && "type" in value) return name(value.type);
    return null;
  };
  const license = name(manifest.license);
  if (license) return license;
  if (Array.isArray(manifest.licenses)) {
    const all = manifest.licenses.map(name).filter((item): item is string => item !== null);
    if (all.length === 1) return all[0] ?? null;
    if (all.length > 1) return `(${all.join(" OR ")})`;
  }
  return null;
}

/** The repository package.json names, as a web address where possible. */
export function repositoryAddress(manifest: Record<string, unknown>): string | null {
  const field = manifest.repository;
  let address =
    typeof field === "string"
      ? field
      : field && typeof field === "object" && "url" in field && typeof field.url === "string"
        ? field.url
        : null;
  if (!address) return null;
  address = address.trim();
  const shorthand = address.match(/^(?:(github|gitlab|bitbucket):)?([\w.-]+\/[\w.-]+)$/);
  if (shorthand) {
    const host = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" }[
      (shorthand[1] ?? "github") as "github" | "gitlab" | "bitbucket"
    ];
    return `https://${host}/${shorthand[2]}`;
  }
  address = address
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^ssh:\/\/git@/, "https://")
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/\.git$/, "");
  const directory =
    field &&
    typeof field === "object" &&
    "directory" in field &&
    typeof field.directory === "string"
      ? field.directory.replace(/^\/+|\/+$/g, "")
      : "";
  return directory && /^https:\/\/github\.com\//.test(address)
    ? `${address}/tree/HEAD/${directory}`
    : address;
}

/** A license file's name: LICENSE, LICENCE, COPYING or NOTICE, with or without an extension. */
export function isLicenseFileName(name: string): boolean {
  if (/\.(?:[cm]?[jt]s|json|map|d\.[cm]?ts)$/i.test(name)) return false;
  return /^(?:un)?licen[cs]e(?:[-_.][\w.-]*)?$|^(?:copying|notice)(?:[-_.][\w.-]*)?$/i.test(name);
}

/** The text kept for a package: its license files, each under its name when there are several. */
export function joinLicenseFiles(files: { path: string; text: string }[]): string {
  if (files.length === 1) return normalizeText(files[0]?.text ?? "");
  return normalizeText(
    files
      .map(
        ({ path, text }) =>
          `${path}\n${"-".repeat(path.length)}\n\n${normalizeText(text).trimEnd()}`,
      )
      .join("\n\n"),
  );
}

/** Unix line ends, no byte-order mark, no trailing spaces, one final newline. */
export function normalizeText(text: string): string {
  const lines = text
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""));
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

/** The file in notices/licenses/npm/ that keeps a package's license text. */
export function licenseTextFile(name: string, version: string): string {
  return `${name.replace("/", "+")}@${version}.txt`;
}

/** Every `name@version` bun.lock resolves, workspaces left out. */
export function lockedPackages(lockfileText: string): Set<string> {
  const lock = Bun.JSONC.parse(lockfileText) as { packages?: Record<string, unknown[]> };
  const locked = new Set<string>();
  for (const entry of Object.values(lock.packages ?? {})) {
    const id = entry[0];
    if (typeof id === "string" && !id.includes("@workspace:")) locked.add(id);
  }
  return locked;
}

/** A bundled package that ships no license file: why it is listed, and the license text to use. */
export interface WithoutLicenseFile {
  reason: string;
  text: string;
}

/** Where a package without a license file is listed, for the messages that send people there. */
const LIST = "WITHOUT_LICENSE_FILE in scripts/notices/build.ts";

/**
 * The license text kept for a bundled package: its own license files, or else the text its entry
 * in the list of packages without one gives. A package with neither, or listed although it ships
 * license files, is a problem, which stops the build and --check.
 */
export function chooseLicenseText(
  item: { name: string; version: string },
  own: string | null,
  listed: WithoutLicenseFile | undefined,
): { text: string | null; problem: string | null } {
  const id = `${item.name} ${item.version}`;
  if (own !== null) {
    return {
      text: own,
      problem: listed
        ? `${id} ships license files, so it doesn't belong in ${LIST}: remove it.`
        : null,
    };
  }
  if (listed) return { text: normalizeText(listed.text), problem: null };
  return {
    text: null,
    problem: `${id} is bundled but ships no license file, and ${LIST} doesn't list it. Add it there with the reason and the license text to use.`,
  };
}

/** Entries in the list of packages without a license file (`name@version`) that nothing bundles. */
export function unusedListEntries(listed: Iterable<string>, bundled: Set<string>): string[] {
  return [...listed]
    .filter((id) => !bundled.has(id))
    .map((id) => `${id} is in ${LIST}, but no bundle contains it: remove it.`);
}

/** Something a person should look at: no license text, or a license that needs review. */
export function findings(packages: NpmPackage[]): string[] {
  const found: string[] = [];
  for (const item of sortPackages(packages)) {
    const id = `${item.name} ${item.version}`;
    if (!item.license) found.push(`${id}: package.json declares no license.`);
    else if (!isPermissive(item.license)) {
      found.push(
        `${id}: ${item.license} isn't on the list of permissive licenses (CONTRIBUTING.md).`,
      );
    }
    if (item.licenseFiles.length === 0) {
      found.push(
        item.text
          ? `${id}: the package has no license file; the text kept in notices/licenses/npm/ is used.`
          : `${id}: the package has no license file, and notices/licenses/npm/ keeps no text for it.`,
      );
    }
  }
  return found;
}

const WIDTH = 100;
const RULE = "=".repeat(WIDTH);
const LINE = "-".repeat(WIDTH);

function heading(text: string, rule: string): string {
  return `${rule}\n${text}\n${rule}`;
}

/** Prose wrapped at the file's width: `first` starts the first line, `rest` the others. */
export function wrap(text: string, first = "", rest = first): string {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!empty && line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = rest + word;
    } else {
      line = empty ? line + word : `${line} ${word}`;
    }
    empty = false;
  }
  lines.push(line);
  return lines.join("\n");
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) =>
          column === row.length - 1 ? cell : cell.padEnd(widths?.[column] ?? 0),
        )
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortPackages(packages: NpmPackage[]): NpmPackage[] {
  return [...packages].sort((a, b) =>
    a.name === b.name ? Bun.semver.order(a.version, b.version) : compareNames(a.name, b.name),
  );
}

/** THIRD_PARTY_NOTICES itself. The same input always gives the same text. */
export function renderNotices(input: NoticesInput): string {
  const packages = sortPackages(input.packages);
  const used = sortPlaces(packages.flatMap((item) => item.places));
  const builderNames = input.builders.map((item) => `${item.name} ${item.version}`).join(", ");
  const out: string[] = [];

  out.push(
    heading("THIRD-PARTY NOTICES", RULE),
    "",
    wrap(
      "Nearzero is licensed under the GNU Affero General Public License, version 3 (AGPL-3.0-only): see LICENSE and NOTICE, which sit beside this file in the image (/app) and in the source repository. The image and each GitHub release also carry the third-party software listed here, each under its own license, whose full text follows its entry.",
    ),
    "",
    wrap(
      "This file is made by scripts/notices/build.ts from bun.lock (the npm packages the image's bundles really contain, at the versions the lockfile resolves), the builder pins in runner/tools/pins.ts, and the license texts kept in notices/. Run the script instead of editing it; CI fails when it is out of date.",
    ),
    "",
    "Contents",
    `  1. npm packages bundled into Nearzero (${packages.length})`,
    wrap(`Builder tools: ${builderNames}`, "  2. ", "     "),
    "  3. The country table's data",
    "  4. Also in the image, under their own notices",
    "",
    "",
    heading(`1. npm packages bundled into Nearzero (${packages.length})`, RULE),
    "",
    wrap(
      "Nearzero's builds bundle these packages' code (and, for the fonts, their font files) into the files below; the image carries no node_modules folder. Each package's entry gives where it ships:",
    ),
    "",
    table(used.map((place) => [`  ${place}`, PLACES[place]])),
    "",
    table([
      ["Package", "Version", "License", "Ships in"],
      ...packages.map((item) => [
        item.name,
        item.version,
        item.license ?? "(none declared)",
        item.places.join(", "),
      ]),
    ]),
  );

  for (const item of packages) {
    out.push(
      "",
      "",
      LINE,
      `${item.name} ${item.version}`,
      `License: ${item.license ?? "none declared in package.json"}`,
      `Ships in: ${item.places.join(", ")}`,
    );
    if (item.repository) out.push(`Source: ${item.repository}`);
    out.push(LINE, "");
    if (item.licenseFiles.length === 0) {
      out.push(
        item.text
          ? "The package carries no license file; this text is kept in notices/licenses/npm/."
          : "The package carries no license file, and no license text is known for it.",
        "",
      );
    }
    if (item.text) out.push(item.text.trimEnd());
  }

  out.push(
    "",
    "",
    heading("2. Builder tools", RULE),
    "",
    wrap(
      "The image installs these release binaries for linux amd64 and arm64, pinned with their SHA-256 sums in runner/tools/pins.ts. Server setup installs the same files on every server.",
    ),
  );
  for (const item of input.builders) {
    out.push(
      "",
      "",
      LINE,
      `${item.name} ${item.version}`,
      `License: ${item.license}`,
      `Source: ${item.repository} (release ${item.tag})`,
      `Installed at: ${item.path}`,
      LINE,
      "",
      item.text.trimEnd(),
    );
  }

  out.push(
    "",
    "",
    heading("3. The country table's data", RULE),
    "",
    input.countryTable.trimEnd(),
    "",
    "",
    heading("4. Also in the image, under their own notices", RULE),
    "",
    wrap(
      `Bun ${input.bunVersion}: the image is built on oven/bun:${input.bunVersion}-alpine, and each runner binary is compiled with Bun, so it carries the Bun runtime. Bun's license, with the licenses of the libraries Bun includes, is in its LICENSE.md: https://github.com/oven-sh/bun/blob/bun-v${input.bunVersion}/LICENSE.md`,
      "- ",
      "  ",
    ),
    wrap(
      `Alpine Linux packages: the base image's own, and those the Dockerfile adds (${input.alpinePackages.join(", ")}) with their dependencies. Each is under its own license, as Alpine Linux packages it; in the image, \`apk info --license <package>\` names it.`,
      "- ",
      "  ",
    ),
    wrap(
      `The screenshot image (nearzero-shot, the same version), which the runners run to take screenshots of deployed sites: Nearzero's own code on oven/bun:${input.shotImage.bunVersion}-alpine, with no npm packages, and the Alpine Linux packages its Dockerfile adds (${input.shotImage.alpinePackages.join(", ")}) with their dependencies. Chromium is under a BSD license and carries the licenses of the code it includes; the Noto and Liberation fonts are under the SIL Open Font License 1.1. Each package's license is named by \`apk info --license <package>\` in that image, which carries this file too.`,
      "- ",
      "  ",
    ),
    "",
  );
  return out.join("\n");
}
