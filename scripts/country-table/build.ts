import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  buildCountryTable,
  type CountryTable,
  decodeCountryTable,
  encodeCountryTable,
  lookupCountry,
  type ParsedRegistryFile,
  parseRegistryFile,
  REGISTRY_SOURCES,
  type RegistrySource,
} from "../../packages/shared/src/country-table.ts";

/**
 * Builds the country table Nearzero ships (spec 32.20) from the five regional internet
 * registries' public delegation files (AFRINIC, APNIC, ARIN, LACNIC, RIPE NCC). The release
 * runs it once (.github/workflows/release.yml) and both images carry the result; a plain
 * `docker build` runs it inside the image build (Dockerfile, the country-table stage). Nothing
 * here, or in Nearzero, ever sends an address anywhere: the files are downloaded whole.
 *
 *   bun scripts/country-table/build.ts                       downloads the files, writes out/
 *   bun scripts/country-table/build.ts --sources DIR         uses files already in DIR
 *   bun scripts/country-table/build.ts --keep-sources DIR    also saves the downloads in DIR
 *   bun scripts/country-table/build.ts --check FILE          checks a table built earlier
 *
 * The files are named as the registries publish them (delegated-<registry>-extended-latest).
 * It writes countries.bin (the table, with each file's date inside) and SOURCES.txt (where the
 * data came from, its dates and terms) into the output folder, by default
 * scripts/country-table/out/, which the control plane also finds in a checkout. It refuses a
 * table bigger than --max-bytes (8 MB by default) and, unless --small is given (for test
 * fixtures), files that look cut short.
 */

const HERE = import.meta.dir;
const NOTICE = resolve(HERE, "..", "..", "notices", "country-table.txt");

interface Options {
  out: string;
  sources: string | null;
  keepSources: string | null;
  check: string | null;
  maxBytes: number;
  small: boolean;
  builtAt: string;
}

function usage(message: string): never {
  console.error(
    `${message}\nUsage: bun scripts/country-table/build.ts [--out DIR] [--sources DIR] [--keep-sources DIR] [--check FILE] [--max-bytes N] [--small]`,
  );
  process.exit(2);
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    out: join(HERE, "out"),
    sources: null,
    keepSources: null,
    check: null,
    maxBytes: 8 * 1024 * 1024,
    small: false,
    builtAt: new Date().toISOString(),
  };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    const value = () => {
      const next = args[++index];
      if (!next) usage(`${flag} needs a value.`);
      return next;
    };
    if (flag === "--out") options.out = resolve(value());
    else if (flag === "--sources") options.sources = resolve(value());
    else if (flag === "--keep-sources") options.keepSources = resolve(value());
    else if (flag === "--check") options.check = resolve(value());
    else if (flag === "--max-bytes") options.maxBytes = Number(value());
    else if (flag === "--built-at") options.builtAt = new Date(value()).toISOString();
    else if (flag === "--small") options.small = true;
    else usage(`Unknown option ${flag}.`);
  }
  if (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0) usage("--max-bytes is a size.");
  return options;
}

function fileName(source: RegistrySource): string {
  return basename(new URL(source.url).pathname);
}

async function download(source: RegistrySource): Promise<string> {
  let last: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(source.url, {
        signal: AbortSignal.timeout(180_000),
        headers: { "user-agent": "nearzero-country-table-build" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      last = error;
      await Bun.sleep(attempt * 2_000);
    }
  }
  throw new Error(`Couldn't download ${source.url}: ${(last as Error)?.message ?? last}`);
}

/** Refuses files that aren't the registry's, or that look cut short. */
export function checkParsed(
  source: RegistrySource,
  parsed: ParsedRegistryFile,
  small: boolean,
): string[] {
  const problems: string[] = [];
  if (!parsed.header) problems.push(`${source.name}: no version line`);
  else if (parsed.header.registry.toLowerCase() !== source.id)
    problems.push(`${source.name}: the file is ${parsed.header.registry}'s`);
  if (!parsed.header?.endDate) problems.push(`${source.name}: no date on the version line`);
  const minimum = small ? 1 : 1_000;
  if (parsed.ipv4.length < minimum)
    problems.push(`${source.name}: only ${parsed.ipv4.length} IPv4 blocks`);
  if (parsed.ipv6.length < minimum)
    problems.push(`${source.name}: only ${parsed.ipv6.length} IPv6 blocks`);
  return problems;
}

/** Checks a table: it reads back, names all five registries with dates, and isn't too big. */
export function checkTable(bytes: Uint8Array, maxBytes: number, small: boolean): CountryTable {
  if (bytes.length > maxBytes) {
    throw new Error(`The table is ${bytes.length} bytes, more than the ${maxBytes} allowed.`);
  }
  const table = decodeCountryTable(bytes);
  for (const source of REGISTRY_SOURCES) {
    const found = table.meta.sources.find((item) => item.registry === source.id);
    if (!found?.date) throw new Error(`The table has no dated ${source.name} file.`);
  }
  if (!small && (table.v4Starts.length < 10_000 || table.v6High.length < 10_000)) {
    throw new Error("The table has too few address blocks; a registry file was likely cut short.");
  }
  return table;
}

function sourcesText(table: CountryTable): string {
  const lines = [
    "Nearzero country table (spec 32.20)",
    "",
    `Built ${table.meta.builtAt} from the regional internet registries' public delegation files:`,
    "",
    ...table.meta.sources.map(
      (source) =>
        `  ${source.name.padEnd(9)} ${source.date}  ${source.url}  (${source.ipv4} IPv4 and ${source.ipv6} IPv6 blocks)`,
    ),
    "",
    `${table.v4Starts.length} IPv4 and ${table.v6High.length} IPv6 runs, ${table.meta.countries.length - 1} countries.`,
    "",
  ];
  return lines.join("\n");
}

async function writeAtomically(path: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, path);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.check) {
    const table = checkTable(
      new Uint8Array(await readFile(options.check)),
      options.maxBytes,
      options.small,
    );
    console.log(sourcesText(table));
    return;
  }
  const files: { source: RegistrySource; parsed: ParsedRegistryFile }[] = [];
  const problems: string[] = [];
  for (const source of REGISTRY_SOURCES) {
    const text = options.sources
      ? await readFile(join(options.sources, fileName(source)), "utf8")
      : await download(source);
    if (options.keepSources)
      await writeAtomically(join(options.keepSources, fileName(source)), text);
    const parsed = parseRegistryFile(text);
    problems.push(...checkParsed(source, parsed, options.small));
    if (parsed.bad > 0)
      console.log(`${source.name}: ${parsed.bad} lines couldn't be read and were skipped`);
    files.push({ source, parsed });
  }
  if (problems.length > 0)
    throw new Error(`The registry files can't be used:\n  ${problems.join("\n  ")}`);
  const table = buildCountryTable(files, options.builtAt);
  const bytes = encodeCountryTable(table);
  const checked = checkTable(bytes, options.maxBytes, options.small);
  // A last look that lookups work on what was written.
  if (lookupCountry(checked, "127.0.0.1") !== "private") throw new Error("Lookups don't work.");
  await writeAtomically(join(options.out, "countries.bin"), bytes);
  const notice = await readFile(NOTICE, "utf8").catch(() => "");
  await writeAtomically(
    join(options.out, "SOURCES.txt"),
    `${sourcesText(table)}${notice ? `\n${notice}` : ""}`,
  );
  console.log(sourcesText(table));
  console.log(`Wrote ${join(options.out, "countries.bin")} (${bytes.length} bytes).`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
