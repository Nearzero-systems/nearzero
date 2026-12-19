import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  chooseLicenseText,
  declaredLicense,
  findings,
  isLicenseFileName,
  isPermissive,
  joinLicenseFiles,
  licenseTextFile,
  lockedPackages,
  type NoticesInput,
  type NpmPackage,
  normalizeText,
  renderNotices,
  repositoryAddress,
  unusedListEntries,
  wrap,
} from "./notices.ts";
import { BUN_BUNDLES, licenseFilesOf, packageOf, stylesheetPackages } from "./shipped.ts";

/** THIRD_PARTY_NOTICES (spec 32.16): what it lists, how it reads, and what gets reported. */

const ROOT = resolve(import.meta.dir, "..", "..");

let dir = "";
beforeAll(async () => {
  // The real path: packages are found by their real folder (macOS links /var to /private/var).
  dir = await realpath(await mkdtemp(join(tmpdir(), "nz1-notices-test-")));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function npm(name: string, version: string, extra: Partial<NpmPackage> = {}): NpmPackage {
  return {
    name,
    version,
    license: "MIT",
    repository: null,
    places: ["control"],
    licenseFiles: ["LICENSE"],
    text: `MIT License\n\nCopyright (c) ${name}\n`,
    ...extra,
  };
}

describe("licenses", () => {
  test("permissive: CONTRIBUTING.md's list and MIT-0, with OR and AND read as SPDX does", () => {
    for (const id of [
      "MIT",
      "MIT-0",
      "Apache-2.0",
      "BSD-2-Clause",
      "BSD-3-Clause",
      "ISC",
      "0BSD",
      "MPL-2.0",
      "(MIT OR GPL-3.0-only)",
      "GPL-2.0-only OR Apache-2.0",
      "MIT AND ISC",
      "(MIT AND (BSD-3-Clause OR GPL-2.0-only))",
    ]) {
      expect(isPermissive(id)).toBe(true);
    }
    for (const id of [
      null,
      "",
      "OFL-1.1",
      "Unlicense",
      "GPL-3.0-only",
      "MIT AND GPL-3.0-only",
      "Apache-2.0 WITH LLVM-exception",
      "UNLICENSED",
      "SEE LICENSE IN LICENSE.md",
      "(MIT",
      "MIT OR",
    ]) {
      expect(isPermissive(id)).toBe(false);
    }
  });

  test("the license package.json declares, in its current and older forms", () => {
    expect(declaredLicense({ license: "MIT" })).toBe("MIT");
    expect(declaredLicense({ license: { type: "BSD-3-Clause" } })).toBe("BSD-3-Clause");
    expect(declaredLicense({ licenses: [{ type: "MIT" }] })).toBe("MIT");
    expect(declaredLicense({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] })).toBe(
      "(MIT OR Apache-2.0)",
    );
    expect(declaredLicense({})).toBeNull();
  });

  test("the repository as a web address", () => {
    expect(repositoryAddress({ repository: "delucis/piccolore" })).toBe(
      "https://github.com/delucis/piccolore",
    );
    expect(repositoryAddress({ repository: "gitlab:group/project" })).toBe(
      "https://gitlab.com/group/project",
    );
    expect(
      repositoryAddress({ repository: { url: "git+https://github.com/honojs/hono.git" } }),
    ).toBe("https://github.com/honojs/hono");
    expect(repositoryAddress({ repository: { url: "git://github.com/mscdex/ssh2.git" } })).toBe(
      "https://github.com/mscdex/ssh2",
    );
    expect(repositoryAddress({ repository: "git@github.com:brianc/node-postgres.git" })).toBe(
      "https://github.com/brianc/node-postgres",
    );
    expect(
      repositoryAddress({
        repository: { url: "https://github.com/withastro/astro.git", directory: "packages/astro" },
      }),
    ).toBe("https://github.com/withastro/astro/tree/HEAD/packages/astro");
    expect(repositoryAddress({})).toBeNull();
  });

  test("license file names", () => {
    for (const name of [
      "LICENSE",
      "license",
      "LICENSE.md",
      "LICENCE.txt",
      "LICENSE-MIT",
      "license_apache",
      "UNLICENSE",
      "COPYING",
      "NOTICE",
      "NOTICE.md",
    ]) {
      expect(isLicenseFileName(name)).toBe(true);
    }
    for (const name of ["README.md", "license.js", "license.d.ts", "licenses.json", "notices.ts"]) {
      expect(isLicenseFileName(name)).toBe(false);
    }
  });

  test("a package's license files: its own, and the licenses folder of code it bundles", async () => {
    const pkg = join(dir, "node_modules", "bundler");
    await mkdir(join(pkg, "dist", "licenses"), { recursive: true });
    await mkdir(join(pkg, "src"), { recursive: true });
    await mkdir(join(pkg, "node_modules", "inner"), { recursive: true });
    await writeFile(join(pkg, "package.json"), '{"name":"bundler","version":"1.0.0"}');
    await writeFile(join(pkg, "LICENSE"), "MIT\n");
    await writeFile(join(pkg, "NOTICE"), "Notice\n");
    await writeFile(join(pkg, "EMPTY-LICENSE"), "");
    await writeFile(join(pkg, "dist", "licenses", "LICENSE_PDFJS"), "Apache\n");
    await writeFile(join(pkg, "src", "license.ts"), "export {}\n");
    await writeFile(join(pkg, "src", "LICENSE"), "not at the top\n");
    await writeFile(join(pkg, "node_modules", "inner", "LICENSE"), "someone else's\n");
    expect(licenseFilesOf(pkg)).toEqual(["LICENSE", "NOTICE", "dist/licenses/LICENSE_PDFJS"]);
    expect(packageOf(join(pkg, "src", "license.ts"))).toEqual({
      name: "bundler",
      version: "1.0.0",
      dir: pkg,
    });
  });

  test("texts are kept with Unix line ends, and several files each under their name", () => {
    expect(normalizeText("﻿\r\nMIT  \r\nText\t\r\n\r\n")).toBe("MIT\nText\n");
    expect(joinLicenseFiles([{ path: "LICENSE", text: "MIT\n" }])).toBe("MIT\n");
    expect(
      joinLicenseFiles([
        { path: "LICENSE", text: "MIT\n" },
        { path: "dist/licenses/LICENSE_PDFJS", text: "Apache\n" },
      ]),
    ).toBe(
      "LICENSE\n-------\n\nMIT\n\ndist/licenses/LICENSE_PDFJS\n---------------------------\n\nApache\n",
    );
    expect(licenseTextFile("@astrojs/node", "11.1.11")).toBe("@astrojs+node@11.1.11.txt");
    expect(licenseTextFile("hono", "4.13.17")).toBe("hono@4.13.17.txt");
  });
});

describe("what ships", () => {
  test("bun.lock's resolved packages, without the workspaces", () => {
    const lock = `{
      "lockfileVersion": 1,
      "workspaces": { "": { "name": "nearzero" }, },
      "packages": {
        "@nearzero/shared": ["@nearzero/shared@workspace:packages/shared"],
        "hono": ["hono@4.13.17", "", {}, "sha512-x"],
        "@astrojs/node": ["@astrojs/node@11.1.11", "", {}, "sha512-y"],
        "astro/@astrojs/internal-helpers": ["@astrojs/internal-helpers@0.13.1", "", {}, "sha512-z"],
      },
    }`;
    expect([...lockedPackages(lock)].sort()).toEqual([
      "@astrojs/internal-helpers@0.13.1",
      "@astrojs/node@11.1.11",
      "hono@4.13.17",
    ]);
  });

  test("the console's stylesheets bring in Tailwind's base styles and xterm's", () => {
    const names = stylesheetPackages(join(ROOT, "apps/console/src/styles/global.css")).map(
      (item) => item.name,
    );
    expect(names).toContain("tailwindcss");
    expect(names).toContain("@xterm/xterm");
  });

  test("a stylesheet that imports a package that isn't installed stops the script", async () => {
    const css = join(dir, "missing.css");
    await writeFile(css, '@import "no-such-package-nz1/base.css";\n');
    expect(() => stylesheetPackages(css)).toThrow("which isn't installed");
  });

  test("Nearzero's own files belong to no package", () => {
    expect(packageOf(join(ROOT, "packages/shared/src/version.ts"))).toBeNull();
    expect(packageOf(join(ROOT, "apps/control/src/main.ts"))).toBeNull();
  });

  test("the Bun bundles are the ones the Dockerfile builds", async () => {
    const dockerfile = await readFile(join(ROOT, "Dockerfile"), "utf8");
    const controlBuild = JSON.parse(await readFile(join(ROOT, "apps/control/package.json"), "utf8"))
      .scripts.build as string;
    expect(dockerfile).toContain("bun run --cwd apps/control build --external cpu-features");
    expect(controlBuild).toContain("bun build src/main.ts src/cli.ts --target=bun");
    expect(dockerfile).toContain("bun build container/supervise.ts container/healthcheck.ts");
    expect(dockerfile).toContain("bun build runner/src/main.ts");
    expect(BUN_BUNDLES.flatMap((bundle) => bundle.entrypoints)).toEqual([
      "apps/control/src/main.ts",
      "apps/control/src/cli.ts",
      "container/supervise.ts",
      "container/healthcheck.ts",
      "runner/src/main.ts",
    ]);
    expect(BUN_BUNDLES[0]?.external).toEqual(["cpu-features"]);
    // And the image carries the notices beside Nearzero's own license.
    expect(dockerfile).toContain("COPY LICENSE NOTICE THIRD_PARTY_NOTICES /app/");
  });
});

describe("findings", () => {
  test("packages with no license file or a license outside the permissive list are reported", () => {
    const found = findings([
      npm("plain", "1.0.0"),
      npm("font", "5.3.0", { license: "OFL-1.1" }),
      npm("bare", "2.0.0", { licenseFiles: [], text: null }),
      npm("readme", "1.0.5", { licenseFiles: [], text: "From the README\n" }),
      npm("unknown", "0.1.0", { license: null }),
    ]);
    expect(found).toEqual([
      "bare 2.0.0: the package has no license file, and notices/licenses/npm/ keeps no text for it.",
      "font 5.3.0: OFL-1.1 isn't on the list of permissive licenses (CONTRIBUTING.md).",
      "readme 1.0.5: the package has no license file; the text kept in notices/licenses/npm/ is used.",
      "unknown 0.1.0: package.json declares no license.",
    ]);
  });
});

describe("packages without a license file", () => {
  const listed = { reason: "declares ISC but ships no license file", text: "\nISC License\n\n" };

  test("one the list doesn't name is a problem that names it, so the build and --check stop", () => {
    expect(chooseLicenseText({ name: "bare", version: "2.0.0" }, null, undefined)).toEqual({
      text: null,
      problem:
        "bare 2.0.0 is bundled but ships no license file, and WITHOUT_LICENSE_FILE in scripts/notices/build.ts doesn't list it. Add it there with the reason and the license text to use.",
    });
  });

  test("one the list names gets the list's text", () => {
    expect(chooseLicenseText({ name: "bare", version: "2.0.0" }, null, listed)).toEqual({
      text: "ISC License\n",
      problem: null,
    });
  });

  test("a package's own license files win, and listing it anyway is a problem", () => {
    const own = "MIT License\n";
    expect(chooseLicenseText({ name: "plain", version: "1.0.0" }, own, undefined)).toEqual({
      text: own,
      problem: null,
    });
    expect(chooseLicenseText({ name: "plain", version: "1.0.0" }, own, listed)).toEqual({
      text: own,
      problem:
        "plain 1.0.0 ships license files, so it doesn't belong in WITHOUT_LICENSE_FILE in scripts/notices/build.ts: remove it.",
    });
  });

  test("an entry no bundle contains is a problem", () => {
    expect(unusedListEntries(["bare@2.0.0", "gone@1.0.0"], new Set(["bare@2.0.0"]))).toEqual([
      "gone@1.0.0 is in WITHOUT_LICENSE_FILE in scripts/notices/build.ts, but no bundle contains it: remove it.",
    ]);
  });
});

describe("THIRD_PARTY_NOTICES", () => {
  const input: NoticesInput = {
    packages: [
      npm("zod", "4.6.7", { places: ["control", "browser", "runner"] }),
      npm("@astrojs/internal-helpers", "0.13.2", { places: ["console-server"] }),
      npm("@astrojs/internal-helpers", "0.13.1", { places: ["console-server"] }),
      npm("bare", "2.0.0", { licenseFiles: [], text: null, license: "ISC" }),
    ],
    builders: [
      {
        name: "Railpack",
        version: "0.43.0",
        license: "MIT",
        repository: "https://github.com/railwayapp/railpack",
        tag: "v0.43.0",
        path: "/usr/local/lib/nearzero/builders/railpack/0.43.0/railpack",
        text: "MIT License\n\nCopyright (c) 2025 Railway Corp.\n",
      },
    ],
    countryTable: "Country table: regional internet registries' delegation statistics\n",
    bunVersion: "1.3.10",
    alpinePackages: ["docker-cli", "git"],
    shotImage: { bunVersion: "1.3.10", alpinePackages: ["chromium", "font-noto"] },
  };

  test("lists every package with its version, license, places and text, sorted", () => {
    const text = renderNotices(input);
    const order = [
      "@astrojs/internal-helpers 0.13.1",
      "@astrojs/internal-helpers 0.13.2",
      "bare 2.0.0",
      "zod 4.6.7",
    ];
    const positions = order.map((entry) => text.indexOf(`\n${entry}\nLicense:`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(text).toContain("zod 4.6.7\nLicense: MIT\nShips in: control, browser, runner\n");
    expect(text).toContain("MIT License\n\nCopyright (c) zod\n");
    expect(text).toContain(
      "The package carries no license file, and no license text is known for it.",
    );
    expect(text).toContain("1. npm packages bundled into Nearzero (4)");
  });

  test("lists the builders, the country table and what the image carries under its own notices", () => {
    const text = renderNotices(input);
    expect(text).toContain(
      "Railpack 0.43.0\nLicense: MIT\nSource: https://github.com/railwayapp/railpack (release v0.43.0)\n",
    );
    expect(text).toContain("Copyright (c) 2025 Railway Corp.");
    expect(text).toContain("Country table: regional internet registries' delegation statistics");
    expect(text).toContain("https://github.com/oven-sh/bun/blob/bun-v1.3.10/LICENSE.md");
    expect(text).toContain("(docker-cli, git)");
    // The screenshot image, with the packages its own Dockerfile adds (spec 43).
    const flat = text.replace(/\s+/g, " ");
    expect(flat).toContain("The screenshot image (nearzero-shot, the same version)");
    expect(flat).toContain("(chromium, font-noto)");
  });

  test("the same input always makes the same file, whatever order it comes in", () => {
    const reversed = { ...input, packages: [...input.packages].reverse() };
    expect(renderNotices(reversed)).toBe(renderNotices(input));
    expect(renderNotices(input).endsWith("\n")).toBe(true);
  });

  test("prose wraps at 100 columns", () => {
    const text = wrap("word ".repeat(60), "- ", "  ");
    expect(text.split("\n").every((line) => line.length <= 100)).toBe(true);
    expect(text.split("\n")[1]?.startsWith("  word")).toBe(true);
  });
});
