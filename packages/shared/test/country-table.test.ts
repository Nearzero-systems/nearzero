import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildBreakpoints,
  buildCountryTable,
  COUNTRY_PRIVATE,
  COUNTRY_UNKNOWN,
  type CountryTable,
  countryFlag,
  countryName,
  countryTitle,
  decodeCountryTable,
  encodeCountryTable,
  lookupCountry,
  parseAddress,
  parseRegistryFile,
  REGISTRY_SOURCES,
  type RegistryRange,
  type RequestEntry,
  summarize,
  V4_SPACE,
  V6_SPACE,
} from "../src/index.ts";

/**
 * Countries for request traffic (spec 32.20): reading the registries' delegation files,
 * building sorted ranges, the binary table, lookups at range edges and for addresses that are
 * never public, the builder script on fixture files (no network), and what the page shows.
 */

const FIXTURES = resolve(import.meta.dir, "fixtures", "country-table");
const ROOT = resolve(import.meta.dir, "..", "..", "..");

async function fixtureText(id: string): Promise<string> {
  return readFile(join(FIXTURES, `delegated-${id}-extended-latest`), "utf8");
}

async function fixtureTable(): Promise<CountryTable> {
  const files = await Promise.all(
    REGISTRY_SOURCES.map(async (source) => ({
      source,
      parsed: parseRegistryFile(await fixtureText(source.id)),
    })),
  );
  return buildCountryTable(files, "2026-12-04T00:00:00.000Z");
}

describe("reading a registry's delegation file", () => {
  test("the version line's dates, IPv4 and IPv6 blocks; summaries, AS numbers and unused blocks skipped", async () => {
    const parsed = parseRegistryFile(await fixtureText("arin"));
    expect(parsed.header).toEqual({
      version: "2.3",
      registry: "arin",
      serial: "1796306422411",
      records: 9,
      startDate: "1970-01-01",
      endDate: "2026-12-03",
      utcOffset: "-0500",
    });
    expect(parsed.ipv4.map((range) => range.country)).toEqual(["US", "CA", "US"]);
    // 8.8.8.0 for 256 addresses: start and exclusive end.
    expect(parsed.ipv4[0]).toEqual({ start: 0x08080800n, end: 0x08080900n, country: "US" });
    // 2001:4860::/32 by its first 64 bits.
    expect(parsed.ipv6[0]).toEqual({
      start: 0x2001486000000000n,
      end: 0x2001486100000000n,
      country: "US",
    });
    // The unreadable address and the line without fields.
    expect(parsed.bad).toBe(2);
  });

  test("comments and blank lines anywhere, lowercase codes, a cut-short record", async () => {
    const parsed = parseRegistryFile(await fixtureText("apnic"));
    expect(parsed.header?.registry).toBe("apnic");
    expect(parsed.header?.endDate).toBe("2026-12-03");
    expect(parsed.header?.startDate).toBe("");
    expect(parsed.ipv4.map((range) => range.country)).toEqual(["AU", "JP", "CN"]);
    expect(parsed.ipv6).toHaveLength(1);
    expect(parsed.bad).toBe(1);
  });

  test("Windows line endings, and an unknown start date (00000000)", async () => {
    const lacnic = parseRegistryFile(await fixtureText("lacnic"));
    expect(lacnic.header?.endDate).toBe("2026-12-03");
    expect(lacnic.ipv4.map((range) => range.country)).toEqual(["BR", "AR"]);
    expect(lacnic.ipv6.map((range) => range.country)).toEqual(["MX"]);
    expect(lacnic.bad).toBe(0);
    const afrinic = parseRegistryFile(await fixtureText("afrinic"));
    expect(afrinic.header?.startDate).toBe("");
    expect(afrinic.header?.endDate).toBe("2026-12-04");
  });

  test("an IPv4 count that isn't a power of two, and an IPv6 prefix longer than /64", async () => {
    const parsed = parseRegistryFile(await fixtureText("ripencc"));
    const france = parsed.ipv4.find((range) => range.country === "FR");
    expect(france && france.end - france.start).toBe(1536n);
    expect(parsed.longPrefixes).toBe(1);
    const britain = parsed.ipv6.find((range) => range.country === "GB");
    expect(britain).toEqual({
      start: 0x2a0104f800010002n,
      end: 0x2a0104f800010003n,
      country: "GB",
    });
  });

  test("records of other types, other statuses or no country are left out", () => {
    const parsed = parseRegistryFile(
      [
        "2|ripencc|1|4|19700101|20261203|+0100",
        "ripencc|DE|asn|3320|1|19930101|allocated",
        "ripencc|EU|ipv4|62.0.0.0|256|19970101|allocated",
        "ripencc||ipv4|62.1.0.0|256||available",
        "ripencc|DE|ipv4|62.2.0.0|256|19970101|reserved",
        "ripencc|DEU|ipv4|62.3.0.0|256|19970101|allocated",
        "ripencc|DE|ipv4|62.4.0.0|0|19970101|allocated",
        "ripencc|DE|ipv6|2001:db8::|200|19970101|allocated",
      ].join("\n"),
    );
    expect(parsed.ipv4).toEqual([{ start: 0x3e000000n, end: 0x3e000100n, country: "EU" }]);
    expect(parsed.ipv6).toEqual([]);
    expect(parsed.bad).toBe(2);
  });
});

describe("building sorted ranges", () => {
  const codes = ["", "AA", "BB", "CC"];
  const indexOf = (code: string) => codes.indexOf(code);
  const range = (start: number, end: number, country: string): RegistryRange => ({
    start: BigInt(start),
    end: BigInt(end),
    country,
  });

  test("touching blocks of one country become one run; gaps are runs of no country", () => {
    const built = buildBreakpoints(
      [range(30, 40, "BB"), range(10, 20, "AA"), range(20, 25, "AA")],
      indexOf,
      V4_SPACE,
    );
    expect(built).toEqual({ starts: [10n, 25n, 30n, 40n], countries: [1, 0, 2, 0] });
  });

  test("overlaps: the block that starts first keeps the overlap; a block inside another adds nothing", () => {
    const built = buildBreakpoints(
      [range(10, 30, "AA"), range(20, 40, "BB"), range(12, 14, "CC")],
      indexOf,
      V4_SPACE,
    );
    expect(built).toEqual({ starts: [10n, 30n, 40n], countries: [1, 2, 0] });
  });

  test("a block reaching the end of the space has no run after it", () => {
    const v4 = buildBreakpoints([range(0xffffff00, 2 ** 32, "AA")], indexOf, V4_SPACE);
    expect(v4).toEqual({ starts: [0xffffff00n], countries: [1] });
    const v6 = buildBreakpoints(
      [{ start: V6_SPACE - 16n, end: V6_SPACE, country: "BB" }],
      indexOf,
      V6_SPACE,
    );
    expect(v6).toEqual({ starts: [V6_SPACE - 16n], countries: [2] });
  });

  test("the five fixture files make one table, merged where blocks touch", async () => {
    const table = await fixtureTable();
    expect(table.meta.sources.map((source) => [source.name, source.date])).toEqual([
      ["AFRINIC", "2026-12-04"],
      ["APNIC", "2026-12-03"],
      ["ARIN", "2026-12-03"],
      ["LACNIC", "2026-12-03"],
      ["RIPE NCC", "2026-12-03"],
    ]);
    expect(table.meta.countries[0]).toBe("");
    expect(table.meta.countries).toContain("JP");
    // 5.1.0.0/16 and 5.2.0.0/16 (both DE) are one run.
    const de = table.meta.countries.indexOf("DE");
    const runs = [...table.v4Starts].filter((_, at) => table.v4Countries[at] === de);
    expect(runs).toEqual([0x05010000]);
  });
});

describe("the binary table", () => {
  test("writes and reads back the same", async () => {
    const table = await fixtureTable();
    const bytes = encodeCountryTable(table);
    const read = decodeCountryTable(bytes);
    expect(read.meta).toEqual(table.meta);
    expect([...read.v4Starts]).toEqual([...table.v4Starts]);
    expect([...read.v4Countries]).toEqual([...table.v4Countries]);
    expect([...read.v6High]).toEqual([...table.v6High]);
    expect([...read.v6Low]).toEqual([...table.v6Low]);
    expect([...read.v6Countries]).toEqual([...table.v6Countries]);
    // Read from a view that doesn't start at its buffer's first byte, as a file read may be.
    const shifted = new Uint8Array(bytes.length + 3);
    shifted.set(bytes, 3);
    expect(decodeCountryTable(shifted.subarray(3)).v4Starts.length).toBe(table.v4Starts.length);
  });

  test("refuses what isn't a table, or a table cut short", async () => {
    const bytes = encodeCountryTable(await fixtureTable());
    expect(() => decodeCountryTable(new TextEncoder().encode("hello"))).toThrow(/no header/);
    expect(() => decodeCountryTable(bytes.subarray(0, bytes.length - 8))).toThrow(/cut short/);
    const other = bytes.slice();
    other[4] = 9;
    expect(() => decodeCountryTable(other)).toThrow(/unknown format/);
  });
});

describe("looking an address up", () => {
  test("inside, at the first and last address of, and just outside a block", async () => {
    const table = await fixtureTable();
    expect(lookupCountry(table, "8.8.8.8")).toBe("US");
    expect(lookupCountry(table, "8.8.8.0")).toBe("US");
    expect(lookupCountry(table, "8.8.8.255")).toBe("US");
    expect(lookupCountry(table, "8.8.9.0")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(table, "8.8.7.255")).toBe(COUNTRY_UNKNOWN);
    // 2.0.0.0 for 1536 addresses ends at 2.0.5.255.
    expect(lookupCountry(table, "2.0.5.255")).toBe("FR");
    expect(lookupCountry(table, "2.0.6.0")).toBe(COUNTRY_UNKNOWN);
    // Before the first block, and after the last.
    expect(lookupCountry(table, "1.0.0.1")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(table, "223.255.255.254")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(table, "1.1.1.1")).toBe("AU");
    expect(lookupCountry(table, "133.0.0.1")).toBe("JP");
    expect(lookupCountry(table, "200.160.15.255")).toBe("BR");
    expect(lookupCountry(table, "196.216.1.255")).toBe("ZA");
    // KE's block lies inside ZA's, which came first.
    expect(lookupCountry(table, "196.216.2.10")).toBe("ZA");
    expect(lookupCountry(table, "193.0.7.255")).toBe("NL");
    expect(lookupCountry(table, "193.0.8.0")).toBe(COUNTRY_UNKNOWN);
  });

  test("IPv6: inside, at the edges, and outside", async () => {
    const table = await fixtureTable();
    expect(lookupCountry(table, "2001:4860:4860::8888")).toBe("US");
    expect(lookupCountry(table, "2001:4860::")).toBe("US");
    expect(lookupCountry(table, "2001:4860:ffff:ffff:ffff:ffff:ffff:ffff")).toBe("US");
    expect(lookupCountry(table, "2001:4861::1")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(table, "2001:485f:ffff::1")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(table, "2a00:1450:4001:80b::200e")).toBe("IE");
    expect(lookupCountry(table, "2a00:1457:ffff::1")).toBe("IE");
    expect(lookupCountry(table, "2a00:1458::1")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(table, "2001:200:dff:fff1:216:3eff:feb1:44d7")).toBe("JP");
    expect(lookupCountry(table, "2001:4:112::1")).toBe("US");
    // The /96 counts as its /64.
    expect(lookupCountry(table, "2a01:4f8:1:2:ffff::1")).toBe("GB");
    expect(lookupCountry(table, "2a01:4f8:1:3::1")).toBe(COUNTRY_UNKNOWN);
  });

  test("addresses as the router logs them: with a port, in brackets, with a zone, IPv4 inside IPv6", async () => {
    const table = await fixtureTable();
    expect(lookupCountry(table, "8.8.8.8:51234")).toBe("US");
    expect(lookupCountry(table, "[2001:4860::1]:443")).toBe("US");
    expect(lookupCountry(table, "  1.1.1.1 ")).toBe("AU");
    expect(lookupCountry(table, "::ffff:8.8.8.8")).toBe("US");
    expect(lookupCountry(table, "::ffff:0808:0808")).toBe("US");
    expect(lookupCountry(table, "64:ff9b::1.1.1.1")).toBe("AU");
    expect(lookupCountry(table, "2002:0808:0808::1")).toBe("US");
    expect(parseAddress("fe80::1%eth0")).toEqual({
      family: 6,
      words: [0xfe80, 0, 0, 0, 0, 0, 0, 1],
    });
    expect(parseAddress("1:2:3:4:5:6:1.2.3.4")).toEqual({
      family: 6,
      words: [1, 2, 3, 4, 5, 6, 0x0102, 0x0304],
    });
  });

  test("private, loopback and other non-public addresses are Private", async () => {
    const table = await fixtureTable();
    for (const address of [
      "10.0.0.1",
      "172.16.5.4",
      "172.31.255.255",
      "192.168.1.1",
      "127.0.0.1",
      "100.64.0.1",
      "169.254.10.10",
      "0.0.0.0",
      "192.0.2.10",
      "198.51.100.7",
      "203.0.113.9",
      "198.18.0.1",
      "224.0.0.251",
      "255.255.255.255",
      "::1",
      "::",
      "fe80::1",
      "fd12:3456:789a::1",
      "ff02::1",
      "2001:db8::1",
      "3fff::1",
      "::ffff:10.1.2.3",
      "::ffff:127.0.0.1",
    ]) {
      expect(lookupCountry(table, address), address).toBe(COUNTRY_PRIVATE);
    }
    // The edges of private blocks: just outside is public.
    expect(lookupCountry(table, "172.15.255.255")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(table, "172.32.0.0")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(table, "100.128.0.0")).toBe(COUNTRY_UNKNOWN);
  });

  test("not an address, or no table: Unknown (Private still Private), never a crash", () => {
    for (const value of [
      "",
      "-",
      "example.com",
      "1.2.3",
      "1.2.3.256",
      "1::2::3",
      "[::1",
      "12345::",
    ]) {
      expect(lookupCountry(null, value), value).toBe(COUNTRY_UNKNOWN);
    }
    expect(lookupCountry(null, "8.8.8.8")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(null, "2001:4860::1")).toBe(COUNTRY_UNKNOWN);
    expect(lookupCountry(null, "192.168.0.1")).toBe(COUNTRY_PRIVATE);
  });
});

describe("the builder script (scripts/country-table/build.ts) on fixture files", () => {
  test("builds the table with each file's date, writes SOURCES.txt, and --check reads it back", async () => {
    const out = await mkdtemp(join(tmpdir(), "nz-country-table-"));
    try {
      const built = Bun.spawnSync(
        ["bun", "scripts/country-table/build.ts", "--sources", FIXTURES, "--out", out, "--small"],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(built.stderr.toString()).toBe("");
      expect(built.exitCode).toBe(0);
      expect((await readdir(out)).sort()).toEqual(["SOURCES.txt", "countries.bin"]);
      const table = decodeCountryTable(new Uint8Array(await readFile(join(out, "countries.bin"))));
      expect(table.meta.sources.every((source) => /^\d{4}-\d{2}-\d{2}$/.test(source.date))).toBe(
        true,
      );
      expect(lookupCountry(table, "193.0.0.1")).toBe("NL");
      const sources = await readFile(join(out, "SOURCES.txt"), "utf8");
      expect(sources).toContain("RIPE NCC  2026-12-03");
      expect(sources).toContain("For THIRD_PARTY_NOTICES (spec 32.16)");
      const checked = Bun.spawnSync(
        ["bun", "scripts/country-table/build.ts", "--check", join(out, "countries.bin"), "--small"],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(checked.exitCode).toBe(0);
      // Too big for the limit given: refused.
      const size = (await stat(join(out, "countries.bin"))).size;
      const tooBig = Bun.spawnSync(
        [
          "bun",
          "scripts/country-table/build.ts",
          "--check",
          join(out, "countries.bin"),
          "--small",
          "--max-bytes",
          String(size - 1),
        ],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(tooBig.exitCode).toBe(1);
      expect(tooBig.stderr.toString()).toContain("more than the");
      // Without --small, fixture-sized files look cut short and are refused.
      const refused = Bun.spawnSync(
        ["bun", "scripts/country-table/build.ts", "--sources", FIXTURES, "--out", out],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr.toString()).toContain("IPv4 blocks");
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });
});

describe("what the page shows (spec 32.20)", () => {
  test("a flag and the name, the code on hover; Private, Unknown and — without a flag", () => {
    expect(countryName("DE")).toBe("Germany");
    expect(countryFlag("DE")).toBe("\u{1F1E9}\u{1F1EA}");
    expect(countryTitle("DE")).toBe("DE");
    expect(countryName("EU")).toBe("European Union");
    expect(countryName("AP")).toBe("Asia-Pacific");
    expect(countryFlag("AP")).toBe("");
    expect([countryName("private"), countryFlag("private"), countryTitle("private")]).toEqual([
      "Private",
      "",
      "",
    ]);
    expect([countryName("unknown"), countryFlag("unknown")]).toEqual(["Unknown", ""]);
    expect([countryName(null), countryFlag(null), countryTitle(null)]).toEqual(["—", "", ""]);
  });

  const T = Date.parse("2026-12-04T10:00:00Z");
  const entry = (index: number, country: string | null, status = 200): RequestEntry => ({
    id: `1-${index}`,
    at: T + index * 1000,
    method: "GET",
    host: "shop.example.com",
    path: "/",
    status,
    durationMs: 5,
    client: "",
    country,
    serviceId: null,
    fields: {},
  });
  const entries = [
    entry(0, "DE"),
    entry(1, "DE", 502),
    entry(2, "DE", 404),
    entry(3, "US"),
    entry(4, "private"),
    entry(5, null),
    entry(6, "unknown", 500),
    entry(7, "FR"),
    entry(8, "JP"),
    entry(9, "BR"),
  ];

  test("Top countries: requests and errors per country, the busiest first, at most five; older records left out", () => {
    const summary = summarize(entries, { from: T, to: T + 60_000 });
    expect(summary.countries).toEqual([
      { country: "DE", requests: 3, errors: 2 },
      { country: "BR", requests: 1, errors: 0 },
      { country: "FR", requests: 1, errors: 0 },
      { country: "JP", requests: 1, errors: 0 },
      { country: "private", requests: 1, errors: 0 },
    ]);
    expect(summary.countryChoices).toHaveLength(7);
    expect(summary.stats.requests).toBe(10);
  });

  test("the country filter narrows everything but what the filter offers", () => {
    const summary = summarize(entries, { from: T, to: T + 60_000, country: "DE" });
    expect(summary.stats.requests).toBe(3);
    expect(summary.stats.errors).toBe(2);
    expect(summary.entries.map((item) => item.country)).toEqual(["DE", "DE", "DE"]);
    expect(summary.countries).toEqual([{ country: "DE", requests: 3, errors: 2 }]);
    expect(summary.countryChoices.map((item) => item.country)).toContain("US");
    expect(summarize(entries, { from: T, to: T + 60_000, country: "unknown" }).stats.errors).toBe(
      1,
    );
    // Other filters still narrow the choices.
    const errorsOnly = summarize(entries, { from: T, to: T + 60_000, statuses: ["5xx"] });
    expect(errorsOnly.countryChoices.map((item) => item.country)).toEqual(["DE", "unknown"]);
  });
});
