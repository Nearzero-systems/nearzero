import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_BUILDERS_DIR, TOOL_RELEASES, type ToolRelease } from "../../runner/tools/pins.ts";
import {
  type Builder,
  chooseLicenseText,
  declaredLicense,
  findings,
  joinLicenseFiles,
  licenseTextFile,
  lockedPackages,
  type NpmPackage,
  normalizeText,
  renderNotices,
  repositoryAddress,
  unusedListEntries,
  type WithoutLicenseFile,
} from "./notices.ts";
import { findShippedPackages, licenseFilesOf } from "./shipped.ts";

/**
 * Makes THIRD_PARTY_NOTICES (spec 32.16): every npm package the image's bundles contain, at the
 * version bun.lock resolves, and the Railpack, Nixpacks and pack binaries pinned in
 * runner/tools/pins.ts, each with its full license text; then the country table's notice
 * (notices/country-table.txt, spec 32.20).
 *
 *   bun scripts/notices/build.ts           writes THIRD_PARTY_NOTICES, and keeps each npm
 *                                          package's license text in notices/licenses/npm/
 *   bun scripts/notices/build.ts --check   changes nothing; fails when THIRD_PARTY_NOTICES or a
 *                                          kept license text is out of date (CI runs this)
 *
 * It needs the workspace's packages installed (bun install), as it builds the console and the
 * Bun bundles to see what they contain (scripts/notices/shipped.ts), but never the network: the
 * file is made only from texts kept in the repository. The builders' texts are added by hand,
 * from each tool's repository at the pinned release, as notices/licenses/builders/<tool>@<version>.txt.
 *
 * A bundled package that ships no license file stops it, naming the package, unless
 * WITHOUT_LICENSE_FILE below lists it with the reason and the license text to use. It reports,
 * without stopping, every package that has no license file or whose license isn't on the
 * permissive list in CONTRIBUTING.md, so a person can look at it.
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const OUTPUT = join(ROOT, "THIRD_PARTY_NOTICES");
const NOTICES = join(ROOT, "notices");
const NPM_TEXTS = join(NOTICES, "licenses", "npm");
const BUILDER_TEXTS = join(NOTICES, "licenses", "builders");

/** What each builder is called, and its license (the text is in notices/licenses/builders/). */
const BUILDERS: Record<ToolRelease["tool"], { name: string; license: string }> = {
  railpack: { name: "Railpack", license: "MIT" },
  nixpacks: { name: "Nixpacks", license: "MIT" },
  pack: { name: "pack (Cloud Native Buildpacks)", license: "Apache-2.0" },
};

/**
 * Bundled packages that ship no license file (spec 32.16), each with why it is listed and the
 * license text to use, which the build keeps in notices/licenses/npm/ like any other. Any other
 * bundled package without a license file stops the build and --check, and so does an entry here
 * that no bundle contains, or whose package ships license files after all.
 */
const WITHOUT_LICENSE_FILE: Record<string, WithoutLicenseFile> = {
  "pg-types@2.2.0": {
    reason: "ships no license file; its README.md gives the MIT license text",
    text: `
From the "license" section of the README.md in pg-types 2.2.0, which has no license file:

The MIT License (MIT)

Copyright (c) 2014 Brian M. Carlson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
`,
  },
  "pgpass@1.0.5": {
    reason: "ships no license file; its README.md gives the MIT license text",
    text: `
From the "License" section of the README.md in pgpass 1.0.5, which has no license file:

Copyright (c) 2013-2016 Hannes Hörl

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
`,
  },
  "piccolore@0.1.3": {
    reason: "declares ISC but ships no license file",
    text: `
piccolore 0.1.3 has no license file. Its package.json declares ISC, so this is the standard ISC
license text. The package names no author or copyright holder, so there is no copyright line:

ISC License

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
`,
  },
};

class Problems extends Error {
  constructor(readonly list: string[]) {
    super(list.join("\n"));
  }
}

async function npmPackages(check: boolean, problems: string[]): Promise<NpmPackage[]> {
  const locked = lockedPackages(await readFile(join(ROOT, "bun.lock"), "utf8"));
  const found = await findShippedPackages();
  const kept = new Set<string>();
  const bundled = new Set<string>();
  const packages: NpmPackage[] = [];
  if (!check) await mkdir(NPM_TEXTS, { recursive: true });

  for (const item of found) {
    if (!locked.has(`${item.name}@${item.version}`)) {
      problems.push(
        `${item.name} ${item.version} is bundled but isn't in bun.lock. Run bun install --frozen-lockfile, then this again.`,
      );
    }
    const manifest = JSON.parse(await readFile(join(item.dir, "package.json"), "utf8"));
    const licenseFiles = licenseFilesOf(item.dir);
    const own =
      licenseFiles.length > 0
        ? joinLicenseFiles(
            await Promise.all(
              licenseFiles.map(async (path) => ({
                path,
                text: await readFile(join(item.dir, path), "utf8"),
              })),
            ),
          )
        : null;
    const id = `${item.name}@${item.version}`;
    bundled.add(id);
    const chosen = chooseLicenseText(item, own, WITHOUT_LICENSE_FILE[id]);
    if (chosen.problem) problems.push(chosen.problem);
    const file = licenseTextFile(item.name, item.version);
    const path = join(NPM_TEXTS, file);
    kept.add(file);
    let text = existsSync(path) ? await readFile(path, "utf8") : null;
    if (chosen.text !== null && text !== chosen.text) {
      if (check) {
        problems.push(
          `notices/licenses/npm/${file} is ${text === null ? "missing" : "out of date"}: it keeps ${
            own === null
              ? `the text WITHOUT_LICENSE_FILE gives for ${item.name} ${item.version}`
              : `${item.name} ${item.version}'s license files`
          }.`,
        );
      } else {
        await writeFile(path, chosen.text);
        text = chosen.text;
      }
    }
    packages.push({
      name: item.name,
      version: item.version,
      license: declaredLicense(manifest),
      repository: repositoryAddress(manifest),
      places: item.places,
      licenseFiles,
      text: text === null ? null : normalizeText(text),
    });
  }
  problems.push(...unusedListEntries(Object.keys(WITHOUT_LICENSE_FILE), bundled));

  for (const file of existsSync(NPM_TEXTS) ? await readdir(NPM_TEXTS) : []) {
    if (kept.has(file)) continue;
    if (check) problems.push(`notices/licenses/npm/${file} belongs to no bundled package.`);
    else await rm(join(NPM_TEXTS, file));
  }
  return packages;
}

async function builders(problems: string[]): Promise<Builder[]> {
  const result: Builder[] = [];
  const used = new Set<string>();
  for (const release of TOOL_RELEASES) {
    const asset = release.assets.amd64.url;
    const source = asset.match(
      /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/releases\/download\/([^/]+)\//,
    );
    if (!source?.[1] || !source[2]) {
      problems.push(`Can't tell ${release.tool} ${release.version}'s repository from ${asset}.`);
      continue;
    }
    const file = `${release.tool}@${release.version}.txt`;
    used.add(file);
    const path = join(BUILDER_TEXTS, file);
    if (!existsSync(path)) {
      problems.push(
        `notices/licenses/builders/${file} is missing. Add the license file of ${source[1]} at ${source[2]} (${source[1]}/blob/${source[2]}/LICENSE).`,
      );
      continue;
    }
    result.push({
      name: BUILDERS[release.tool].name,
      version: release.version,
      license: BUILDERS[release.tool].license,
      repository: source[1],
      tag: source[2],
      path: `${DEFAULT_BUILDERS_DIR}/${release.tool}/${release.version}/${release.binary}`,
      text: normalizeText(await readFile(path, "utf8")),
    });
  }
  for (const file of existsSync(BUILDER_TEXTS) ? await readdir(BUILDER_TEXTS) : []) {
    if (!used.has(file)) {
      problems.push(
        `notices/licenses/builders/${file} belongs to no pinned builder (runner/tools/pins.ts). Remove it.`,
      );
    }
  }
  return result;
}

/**
 * The Bun version and the Alpine packages a Dockerfile builds an image with: the main image's
 * (Dockerfile) or the screenshot image's (container/shot/Dockerfile, spec 43).
 */
async function imageBase(
  problems: string[],
  path = "Dockerfile",
): Promise<{ bun: string; alpine: string[] }> {
  const dockerfile = await readFile(join(ROOT, path), "utf8");
  const bun = dockerfile.match(/^ARG BUN_VERSION=(\S+)$/m)?.[1] ?? "";
  if (!bun) problems.push(`${path} has no ARG BUN_VERSION=… line.`);
  const alpine = [...dockerfile.matchAll(/apk add --no-cache ([^\\&\n]+)/g)]
    .flatMap((match) => (match[1] ?? "").trim().split(/\s+/))
    .filter((name) => name && !name.startsWith("-"));
  if (alpine.length === 0) problems.push(`${path} installs no Alpine packages (apk add).`);
  return { bun, alpine };
}

/** The first line where two texts differ, for the message when the file is out of date. */
function firstDifference(expected: string, actual: string): string {
  const want = expected.split("\n");
  const have = actual.split("\n");
  for (let index = 0; index < Math.max(want.length, have.length); index++) {
    if (want[index] !== have[index]) {
      return `line ${index + 1}: expected ${JSON.stringify(want[index] ?? "(end of file)")}, found ${JSON.stringify(have[index] ?? "(end of file)")}`;
    }
  }
  return "";
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  for (const arg of args) {
    if (arg !== "--check") {
      console.error(`Unknown option ${arg}.\nUsage: bun scripts/notices/build.ts [--check]`);
      process.exit(2);
    }
  }

  const problems: string[] = [];
  const packages = await npmPackages(check, problems);
  const builderList = await builders(problems);
  const base = await imageBase(problems);
  const shot = await imageBase(problems, "container/shot/Dockerfile");
  const text = renderNotices({
    packages,
    builders: builderList,
    countryTable: await readFile(join(NOTICES, "country-table.txt"), "utf8"),
    bunVersion: base.bun,
    alpinePackages: base.alpine,
    shotImage: { bunVersion: shot.bun, alpinePackages: shot.alpine },
  });

  const review = findings(packages);
  if (review.length > 0) {
    console.log(`Look at these (${review.length}); they are listed, with what is known:`);
    for (const line of review) console.log(`  ${line}`);
  }

  if (problems.length > 0) throw new Problems(problems);

  const current = existsSync(OUTPUT) ? await readFile(OUTPUT, "utf8") : null;
  const summary = `${packages.length} npm packages and ${builderList.length} builder binaries`;
  if (check) {
    if (current !== text) {
      throw new Problems([
        current === null
          ? "THIRD_PARTY_NOTICES is missing."
          : `THIRD_PARTY_NOTICES is out of date (${firstDifference(text, current)}).`,
        "Run bun scripts/notices/build.ts and commit THIRD_PARTY_NOTICES and notices/licenses/.",
      ]);
    }
    console.log(`THIRD_PARTY_NOTICES is up to date: ${summary}.`);
    return;
  }
  if (current !== text) await writeFile(OUTPUT, text);
  console.log(
    `${current === text ? "THIRD_PARTY_NOTICES is up to date" : "Wrote THIRD_PARTY_NOTICES"}: ${summary}.`,
  );
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    if (error instanceof Problems) {
      for (const line of error.list) console.error(line);
    } else {
      console.error(error instanceof Error ? error.message : String(error));
    }
    process.exit(1);
  }
}
