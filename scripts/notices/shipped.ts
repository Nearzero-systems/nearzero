import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isLicenseFileName, type Place, sortPlaces } from "./notices.ts";

/**
 * Finds the npm packages the image really carries (spec 32.16), by building what the Dockerfile
 * builds and reading which files went into each bundle:
 *
 * - the Bun bundles (the control plane, the container's supervisor and health check, and the
 *   runner, which /app/runner and the compiled runner binaries are made from), from Bun's
 *   metafile;
 * - the console (Astro), from the report its build writes when NEARZERO_BUNDLE_REPORT is set
 *   (apps/console/astro.config.ts): the modules in each script, the original file of each asset
 *   (the fonts), and the packages its stylesheets import (Tailwind's base styles, xterm's).
 *
 * Only what is left in the console's dist/server and dist/client counts, as those are the folders
 * the image copies. Each file is traced to the package folder it came from, wherever the package
 * manager put it, and that package's own package.json gives its name and version.
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const CONSOLE = join(ROOT, "apps", "console");

/** The Bun bundles the Dockerfile builds, with the same entry points and externals. */
export const BUN_BUNDLES: { place: Place; entrypoints: string[]; external: string[] }[] = [
  // bun run --cwd apps/control build --external cpu-features (main.js and cli.js)
  {
    place: "control",
    entrypoints: ["apps/control/src/main.ts", "apps/control/src/cli.ts"],
    external: ["cpu-features"],
  },
  // bun build container/supervise.ts container/healthcheck.ts
  {
    place: "supervisor",
    entrypoints: ["container/supervise.ts", "container/healthcheck.ts"],
    external: [],
  },
  // bun build runner/src/main.ts, and runner/scripts/build.ts compiles the same entry point
  { place: "runner", entrypoints: ["runner/src/main.ts"], external: [] },
];

export interface FoundPackage {
  name: string;
  version: string;
  /** The package's folder on disk. */
  dir: string;
  places: Place[];
}

interface Origin {
  name: string;
  version: string;
  dir: string;
}

const origins = new Map<string, Origin | null>();

/**
 * The npm package a file belongs to: the nearest folder above it that sits directly in a
 * node_modules folder (as `name` or `@scope/name`) and has a package.json with a name. Null
 * for Nearzero's own files, including its workspace packages.
 */
export function packageOf(file: string): Origin | null {
  let path: string;
  try {
    path = realpathSync(file);
  } catch {
    path = file;
  }
  let dir = dirname(path);
  const visited: string[] = [];
  let found: Origin | null = null;
  while (dir !== dirname(dir)) {
    const cached = origins.get(dir);
    if (cached !== undefined) {
      found = cached;
      break;
    }
    visited.push(dir);
    const parent = basename(dirname(dir));
    const inNodeModules =
      parent === "node_modules" ||
      (parent.startsWith("@") && basename(dirname(dirname(dir))) === "node_modules");
    if (inNodeModules && existsSync(join(dir, "package.json"))) {
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (typeof manifest.name === "string" && typeof manifest.version === "string") {
        found = { name: manifest.name, version: manifest.version, dir };
        break;
      }
    }
    dir = dirname(dir);
  }
  for (const item of visited) origins.set(item, found);
  return found;
}

/** A module id as a file path: no query, no virtual modules. */
function sourcePath(id: string): string | null {
  if (id.startsWith("\0") || id.includes("\0")) return null;
  const path = id.replace(/[?#].*$/, "");
  return isAbsolute(path) ? path : null;
}

/**
 * The packages a stylesheet pulls in with @import or @plugin (Tailwind compiles these into the
 * console's CSS itself, so they never show up as modules), following its own relative imports.
 */
export function stylesheetPackages(file: string, seen = new Set<string>()): Origin[] {
  if (seen.has(file) || !existsSync(file)) return [];
  seen.add(file);
  const found: Origin[] = [];
  const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of css.matchAll(/@(?:import|plugin)\s+(?:url\(\s*)?["']([^"']+)["']/g)) {
    const specifier = match[1] ?? "";
    if (/^(?:[a-z]+:)?\/\//i.test(specifier)) continue;
    if (specifier.startsWith(".") || specifier.startsWith("/")) {
      found.push(...stylesheetPackages(resolve(dirname(file), specifier), seen));
      continue;
    }
    const name = specifier.startsWith("@")
      ? specifier.split("/").slice(0, 2).join("/")
      : (specifier.split("/")[0] ?? specifier);
    let dir = dirname(file);
    let origin: Origin | null = null;
    while (dir !== dirname(dir)) {
      const candidate = join(dir, "node_modules", name, "package.json");
      if (existsSync(candidate)) {
        origin = packageOf(candidate);
        break;
      }
      dir = dirname(dir);
    }
    if (!origin) throw new Error(`${file} imports ${specifier}, which isn't installed.`);
    found.push(origin);
  }
  return found;
}

class Collector {
  readonly packages = new Map<string, FoundPackage>();

  add(origin: Origin | null, place: Place): void {
    if (!origin) return;
    const key = `${origin.name}@${origin.version}`;
    const known = this.packages.get(key);
    if (known) known.places = sortPlaces([...known.places, place]);
    else this.packages.set(key, { ...origin, places: [place] });
  }

  addFile(file: string, place: Place): void {
    const path = sourcePath(file);
    if (!path) return;
    if (/\.css$/i.test(path) && !path.split("/").includes("node_modules")) {
      for (const origin of stylesheetPackages(path)) this.add(origin, "browser");
      return;
    }
    this.add(packageOf(path), /\.css$/i.test(path) ? "browser" : place);
  }
}

async function bunBundles(collector: Collector): Promise<void> {
  for (const bundle of BUN_BUNDLES) {
    const result = await Bun.build({
      entrypoints: bundle.entrypoints.map((entry) => join(ROOT, entry)),
      target: "bun",
      external: bundle.external,
      metafile: true,
    });
    if (!result.success || !result.metafile) {
      throw new Error(
        `Bundling ${bundle.entrypoints.join(", ")} failed:\n${result.logs.join("\n")}`,
      );
    }
    // The metafile names inputs relative to the working folder.
    for (const output of Object.values(result.metafile.outputs)) {
      for (const input of Object.keys(output.inputs)) {
        collector.addFile(resolve(process.cwd(), input), bundle.place);
      }
    }
  }
}

interface BundleReport {
  outputs: { dir: string; files: { file: string; sources: string[] }[] }[];
}

async function consoleBuild(collector: Collector): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "nz1-notices-"));
  try {
    const reportFile = join(work, "bundle-report.json");
    const build = Bun.spawn(["bun", "run", "build"], {
      cwd: CONSOLE,
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1", NEARZERO_BUNDLE_REPORT: reportFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
    ]);
    if ((await build.exited) !== 0 || !existsSync(reportFile)) {
      throw new Error(`Building the console failed:\n${out}${err}`);
    }
    const report = JSON.parse(await readFile(reportFile, "utf8")) as BundleReport;
    const dist = join(CONSOLE, "dist");
    // Assets the server build emits move to dist/client at the end of the build. What is in
    // neither dist/server nor dist/client (the prerender step's own output) isn't in the image.
    const placeOf = (dir: string, file: string): Place | null => {
      for (const path of [join(dir, file), join(dist, "client", file)]) {
        if (!existsSync(path)) continue;
        if (isInside(path, join(dist, "client"))) return "browser";
        if (isInside(path, join(dist, "server"))) return "console-server";
      }
      return null;
    };
    for (const output of report.outputs) {
      for (const { file, sources } of output.files) {
        const place = placeOf(output.dir, file);
        if (place) for (const source of sources) collector.addFile(source, place);
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function isInside(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Every npm package the image carries, once per version, with where it ships. */
export async function findShippedPackages(): Promise<FoundPackage[]> {
  const collector = new Collector();
  await bunBundles(collector);
  await consoleBuild(collector);
  return [...collector.packages.values()];
}

/**
 * A package's license files: those at its top level, and every file in a folder named
 * licenses or license inside it (where bundled packages keep the licenses of code they
 * include), never looking inside node_modules.
 */
export function licenseFilesOf(dir: string): string[] {
  const found: string[] = [];
  const walk = (folder: string, depth: number, inLicenses: boolean) => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || depth >= 4) continue;
        walk(path, depth + 1, inLicenses || /^licen[cs]es?$/i.test(entry.name));
      } else if (
        (inLicenses || (depth === 0 && isLicenseFileName(entry.name))) &&
        statSync(path).size > 0
      ) {
        found.push(relative(dir, path));
      }
    }
  };
  walk(dir, 0, false);
  // The top-level files first, then the bundled ones.
  return found.sort((a, b) => Number(a.includes("/")) - Number(b.includes("/")));
}
