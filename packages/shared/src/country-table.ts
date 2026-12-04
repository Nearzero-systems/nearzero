/**
 * The country table (spec 32.20): which country each IPv4 and IPv6 address block is registered
 * to, built from the five regional internet registries' public delegation files and shipped
 * inside Nearzero, so a request's country is found without sending its address anywhere.
 *
 * This module is pure (no file or network access) and imports nothing, so the table builder
 * (scripts/country-table/build.ts) can run it before any dependency is installed. It holds:
 * - reading a delegation file (the registries' statistics exchange format);
 * - turning the records into sorted, non-overlapping ranges ("breakpoints": each one starts a
 *   run of addresses that belong to one country, or to none);
 * - the binary file the image carries, written and read back;
 * - looking up an address: a binary search over the sorted starts.
 *
 * IPv6 blocks are kept by the first 64 bits of their addresses: registries delegate nothing
 * smaller than a /64 to a country (a longer prefix counts as its /64).
 */

export const COUNTRY_PRIVATE = "private";
export const COUNTRY_UNKNOWN = "unknown";

/** A two-letter code, "private" or "unknown". */
export type CountryValue = string;

export interface RegistrySource {
  id: "afrinic" | "apnic" | "arin" | "lacnic" | "ripencc";
  name: string;
  url: string;
}

/** The five registries' delegation files (the extended format, published daily). */
export const REGISTRY_SOURCES: readonly RegistrySource[] = [
  {
    id: "afrinic",
    name: "AFRINIC",
    url: "https://ftp.afrinic.net/pub/stats/afrinic/delegated-afrinic-extended-latest",
  },
  {
    id: "apnic",
    name: "APNIC",
    url: "https://ftp.apnic.net/stats/apnic/delegated-apnic-extended-latest",
  },
  {
    id: "arin",
    name: "ARIN",
    url: "https://ftp.arin.net/pub/stats/arin/delegated-arin-extended-latest",
  },
  {
    id: "lacnic",
    name: "LACNIC",
    url: "https://ftp.lacnic.net/pub/stats/lacnic/delegated-lacnic-extended-latest",
  },
  {
    id: "ripencc",
    name: "RIPE NCC",
    url: "https://ftp.ripe.net/pub/stats/ripencc/delegated-ripencc-extended-latest",
  },
];

// ---- Addresses

export type ParsedAddress = { family: 4; value: number } | { family: 6; words: number[] };

function parseV4(text: string): number | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    value = value * 256 + byte;
  }
  return value;
}

/** Eight 16-bit words, or null. Accepts "::" shortening and a trailing dotted IPv4 part. */
function parseV6(text: string): number[] | null {
  if (!/^[0-9a-fA-F:.]+$/.test(text)) return null;
  let tail: number[] = [];
  let body = text;
  const lastColon = text.lastIndexOf(":");
  if (text.includes(".")) {
    const v4 = parseV4(text.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [Math.floor(v4 / 65536), v4 % 65536];
    body = `${text.slice(0, lastColon + 1)}0`;
    // "::1.2.3.4": the placeholder word stands in for the two IPv4 words.
  }
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const read = (half: string): number[] | null => {
    if (half === "") return [];
    const words: number[] = [];
    for (const piece of half.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
      words.push(Number.parseInt(piece, 16));
    }
    return words;
  };
  const head = read(halves[0] as string);
  const rest = halves.length === 2 ? read(halves[1] as string) : [];
  if (!head || !rest) return null;
  // Drop the placeholder word the dotted part replaced.
  if (tail.length > 0) {
    if (rest.length > 0) rest.pop();
    else head.pop();
  }
  const given = head.length + rest.length + tail.length;
  if (halves.length === 1) {
    if (given !== 8) return null;
    return [...head, ...tail];
  }
  if (given > 7) return null;
  return [...head, ...new Array<number>(8 - given).fill(0), ...rest, ...tail];
}

/**
 * An address as the router logs a client: "203.0.113.9", "2001:db8::1", "[2001:db8::1]:443",
 * "203.0.113.9:51234", "fe80::1%eth0". Null when it isn't one.
 */
export function parseAddress(input: string): ParsedAddress | null {
  let text = input.trim();
  if (!text) return null;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close < 0) return null;
    text = text.slice(1, close);
  } else if (/^[\d.]+:\d+$/.test(text)) {
    text = text.slice(0, text.lastIndexOf(":"));
  }
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  if (!text.includes(":")) {
    const value = parseV4(text);
    return value === null ? null : { family: 4, value };
  }
  const words = parseV6(text);
  return words ? { family: 6, words } : null;
}

/** IPv4 blocks that are never a public client (RFC 6890 and friends), as [start, prefix]. */
const NON_PUBLIC_V4: [number, number][] = (
  [
    ["0.0.0.0", 8], // "this network"
    ["10.0.0.0", 8], // private
    ["100.64.0.0", 10], // carrier-grade NAT
    ["127.0.0.0", 8], // loopback
    ["169.254.0.0", 16], // link-local
    ["172.16.0.0", 12], // private
    ["192.0.0.0", 24], // protocol assignments
    ["192.0.2.0", 24], // documentation
    ["192.168.0.0", 16], // private
    ["198.18.0.0", 15], // benchmarking
    ["198.51.100.0", 24], // documentation
    ["203.0.113.0", 24], // documentation
    ["224.0.0.0", 4], // multicast
    ["240.0.0.0", 4], // reserved, and broadcast
  ] as const
).map(([start, prefix]) => [parseV4(start) as number, prefix]);

export function isNonPublicV4(value: number): boolean {
  return NON_PUBLIC_V4.some(([start, prefix]) => {
    const size = 2 ** (32 - prefix);
    return value >= start && value < start + size;
  });
}

/**
 * What an IPv6 address means for a lookup: an IPv4 address it carries (mapped, NAT64, 6to4),
 * "private" when it is never a public client (outside 2000::/3, or documentation), else itself.
 */
function v6Meaning(words: number[]): { v4: number } | "private" | "public" {
  const w = (index: number) => words[index] as number;
  const zeroTo = (end: number) => words.slice(0, end).every((word) => word === 0);
  // ::ffff:a.b.c.d (IPv4-mapped) and 64:ff9b::a.b.c.d (NAT64).
  if (zeroTo(5) && w(5) === 0xffff) return { v4: w(6) * 65536 + w(7) };
  if (w(0) === 0x64 && w(1) === 0xff9b && words.slice(2, 6).every((word) => word === 0)) {
    return { v4: w(6) * 65536 + w(7) };
  }
  // 6to4: 2002:aabb:ccdd::/48 carries a.b.c.d.
  if (w(0) === 0x2002) return { v4: w(1) * 65536 + w(2) };
  // Global unicast is 2000::/3; everything else (loopback, unspecified, unique local,
  // link-local, multicast, discard) is not a public client.
  if ((w(0) & 0xe000) !== 0x2000) return "private";
  // Documentation: 2001:db8::/32 and 3fff::/20.
  if (w(0) === 0x2001 && w(1) === 0x0db8) return "private";
  if ((w(0) & 0xfff0) === 0x3ff0) return "private";
  return "public";
}

// ---- The registries' files

export interface RegistryHeader {
  version: string;
  registry: string;
  serial: string;
  records: number;
  startDate: string;
  endDate: string;
  utcOffset: string;
}

export interface RegistryRange {
  /** Inclusive start and exclusive end, as numbers of the family's key space (see below). */
  start: bigint;
  end: bigint;
  country: string;
}

export interface ParsedRegistryFile {
  header: RegistryHeader | null;
  ipv4: RegistryRange[];
  ipv6: RegistryRange[];
  /** Lines that looked like records but couldn't be read. */
  bad: number;
  /** IPv6 records longer than a /64, counted as their /64. */
  longPrefixes: number;
}

/** Statuses that say a block was given to someone in a country. */
const IN_USE = new Set(["allocated", "assigned"]);

/** The key space: IPv4 addresses as 32-bit numbers, IPv6 by their first 64 bits. */
export const V4_SPACE = 2n ** 32n;
export const V6_SPACE = 2n ** 64n;

function v6Key(words: number[]): bigint {
  let key = 0n;
  for (let index = 0; index < 4; index++) key = (key << 16n) | BigInt(words[index] as number);
  return key;
}

/** "20261203" as "2026-12-03"; anything else (00000000, empty) as "". */
function isoDay(value: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (!match || match[1] === "0000") return "";
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/**
 * Reads one registry's delegation file: its version line (the dates), and the IPv4 and IPv6
 * blocks allocated or assigned to a country. Comments (#), blank lines, summary lines, AS
 * numbers, and available or reserved blocks are skipped; lines that can't be read are counted.
 */
export function parseRegistryFile(text: string): ParsedRegistryFile {
  const result: ParsedRegistryFile = { header: null, ipv4: [], ipv6: [], bad: 0, longPrefixes: 0 };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split("|");
    if (!result.header && /^\d+(\.\d+)?$/.test(fields[0] ?? "") && fields.length >= 6) {
      result.header = {
        version: fields[0] ?? "",
        registry: fields[1] ?? "",
        serial: fields[2] ?? "",
        records: Number(fields[3]) || 0,
        startDate: isoDay(fields[4] ?? ""),
        endDate: isoDay(fields[5] ?? ""),
        utcOffset: fields[6] ?? "",
      };
      continue;
    }
    if (fields[5] === "summary") continue;
    if (fields.length < 7) {
      result.bad++;
      continue;
    }
    const [, ccRaw, type, start, value, , status] = fields as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    if (type !== "ipv4" && type !== "ipv6") continue;
    if (!IN_USE.has(status.toLowerCase())) continue;
    const country = ccRaw.toUpperCase();
    if (!/^[A-Z]{2}$/.test(country) || country === "ZZ") continue;
    if (type === "ipv4") {
      const first = parseV4(start);
      const count = Number(value);
      if (first === null || !Number.isInteger(count) || count < 1) {
        result.bad++;
        continue;
      }
      const from = BigInt(first);
      // A block can't run past the last IPv4 address (BigInts: Math.min doesn't take them).
      let to = from + BigInt(count);
      if (to > V4_SPACE) to = V4_SPACE;
      result.ipv4.push({ start: from, end: to, country });
    } else {
      const words = parseV6(start);
      const prefix = Number(value);
      if (!words || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
        result.bad++;
        continue;
      }
      let bits = prefix;
      if (bits > 64) {
        result.longPrefixes++;
        bits = 64;
      }
      const size = 2n ** BigInt(64 - bits);
      // The block's first address, whatever bits the file left set below the prefix.
      const from = (v6Key(words) / size) * size;
      result.ipv6.push({ start: from, end: from + size, country });
    }
  }
  return result;
}

/** Sorted starts, each beginning a run of one country (an index; 0 is "no country"). */
export interface Breakpoints {
  starts: bigint[];
  countries: number[];
}

/**
 * Sorted, non-overlapping runs from ranges that may overlap or touch. Where two blocks overlap,
 * the one that starts first keeps the overlap (the files don't overlap in practice). Touching
 * blocks of one country become one run; gaps become runs of no country.
 */
export function buildBreakpoints(
  ranges: readonly RegistryRange[],
  indexOf: (country: string) => number,
  space: bigint,
): Breakpoints {
  const sorted = [...ranges].sort((a, b) =>
    a.start < b.start ? -1 : a.start > b.start ? 1 : a.end > b.end ? -1 : a.end < b.end ? 1 : 0,
  );
  const starts: bigint[] = [];
  const countries: number[] = [];
  const push = (start: bigint, country: number) => {
    const last = starts.length - 1;
    if (last >= 0 && starts[last] === start) {
      countries[last] = country;
      if (last > 0 && countries[last - 1] === country) {
        starts.pop();
        countries.pop();
      }
      return;
    }
    if (last >= 0 && countries[last] === country) return;
    if (last < 0 && country === 0) return;
    starts.push(start);
    countries.push(country);
  };
  let covered = -1n;
  for (const range of sorted) {
    // BigInts: Math.max doesn't take them.
    let from = range.start;
    if (covered > from) from = covered;
    if (from >= range.end) continue;
    if (covered >= 0n && from > covered) push(covered, 0);
    push(from, indexOf(range.country));
    covered = range.end;
  }
  // A run of no country after the last block, unless it reaches the end of the space.
  if (covered >= 0n && covered < space) push(covered, 0);
  return { starts, countries };
}

// ---- The file the image carries

export interface CountryTableSource {
  registry: string;
  name: string;
  url: string;
  /** The file's serial and the last day it covers (its version line), "YYYY-MM-DD". */
  serial: string;
  date: string;
  ipv4: number;
  ipv6: number;
}

export interface CountryTableMeta {
  format: 1;
  builtAt: string;
  sources: CountryTableSource[];
  /** Index 0 is "no country". */
  countries: string[];
}

export interface CountryTable {
  meta: CountryTableMeta;
  v4Starts: Uint32Array;
  v4Countries: Uint16Array;
  v6High: Uint32Array;
  v6Low: Uint32Array;
  v6Countries: Uint16Array;
}

const MAGIC = [0x4e, 0x5a, 0x43, 0x54]; // "NZCT"
const FORMAT = 1;

function pad4(length: number): number {
  return (4 - (length % 4)) % 4;
}

/** Builds the table from the registries' parsed files. */
export function buildCountryTable(
  files: readonly { source: RegistrySource; parsed: ParsedRegistryFile }[],
  builtAt: string,
): CountryTable {
  const codes = new Set<string>();
  for (const { parsed } of files) {
    for (const range of parsed.ipv4) codes.add(range.country);
    for (const range of parsed.ipv6) codes.add(range.country);
  }
  const countries = ["", ...[...codes].sort()];
  const index = new Map(countries.map((code, at) => [code, at]));
  const indexOf = (code: string) => index.get(code) ?? 0;
  const v4 = buildBreakpoints(
    files.flatMap((file) => file.parsed.ipv4),
    indexOf,
    V4_SPACE,
  );
  const v6 = buildBreakpoints(
    files.flatMap((file) => file.parsed.ipv6),
    indexOf,
    V6_SPACE,
  );
  const mask = 0xffffffffn;
  return {
    meta: {
      format: FORMAT,
      builtAt,
      sources: files.map(({ source, parsed }) => ({
        registry: source.id,
        name: source.name,
        url: source.url,
        serial: parsed.header?.serial ?? "",
        date: parsed.header?.endDate ?? "",
        ipv4: parsed.ipv4.length,
        ipv6: parsed.ipv6.length,
      })),
      countries,
    },
    v4Starts: Uint32Array.from(v4.starts, (start) => Number(start)),
    v4Countries: Uint16Array.from(v4.countries),
    v6High: Uint32Array.from(v6.starts, (start) => Number((start >> 32n) & mask)),
    v6Low: Uint32Array.from(v6.starts, (start) => Number(start & mask)),
    v6Countries: Uint16Array.from(v6.countries),
  };
}

/**
 * The binary file, little-endian: "NZCT", the format (u32), the metadata's length (u32) and
 * the metadata as JSON, padded to 4 bytes; then the IPv4 runs (count u32, starts u32[],
 * countries u16[], padded) and the IPv6 runs (count u32, high words u32[], low words u32[],
 * countries u16[], padded).
 */
export function encodeCountryTable(table: CountryTable): Uint8Array {
  const meta = new TextEncoder().encode(JSON.stringify(table.meta));
  const n4 = table.v4Starts.length;
  const n6 = table.v6High.length;
  const v4Bytes = 4 + n4 * 4 + n4 * 2 + pad4(n4 * 2);
  const v6Bytes = 4 + n6 * 8 + n6 * 2 + pad4(n6 * 2);
  const total = 12 + meta.length + pad4(meta.length) + v4Bytes + v6Bytes;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  bytes.set(MAGIC, 0);
  view.setUint32(4, FORMAT, true);
  view.setUint32(8, meta.length, true);
  bytes.set(meta, 12);
  let at = 12 + meta.length + pad4(meta.length);
  view.setUint32(at, n4, true);
  at += 4;
  for (let i = 0; i < n4; i++, at += 4) view.setUint32(at, table.v4Starts[i] as number, true);
  for (let i = 0; i < n4; i++, at += 2) view.setUint16(at, table.v4Countries[i] as number, true);
  at += pad4(n4 * 2);
  view.setUint32(at, n6, true);
  at += 4;
  for (let i = 0; i < n6; i++, at += 4) view.setUint32(at, table.v6High[i] as number, true);
  for (let i = 0; i < n6; i++, at += 4) view.setUint32(at, table.v6Low[i] as number, true);
  for (let i = 0; i < n6; i++, at += 2) view.setUint16(at, table.v6Countries[i] as number, true);
  return bytes;
}

/** Reads the binary file back; throws when it isn't one. */
export function decodeCountryTable(bytes: Uint8Array): CountryTable {
  const fail = (why: string): never => {
    throw new Error(`This isn't a Nearzero country table: ${why}.`);
  };
  if (bytes.length < 12 || MAGIC.some((byte, at) => bytes[at] !== byte)) fail("no header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) !== FORMAT) fail("unknown format");
  const metaLength = view.getUint32(8, true);
  if (12 + metaLength > bytes.length) fail("cut short");
  let meta: CountryTableMeta;
  try {
    meta = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + metaLength)));
  } catch {
    return fail("unreadable metadata");
  }
  if (!Array.isArray(meta.countries) || !Array.isArray(meta.sources)) fail("unreadable metadata");
  let at = 12 + metaLength + pad4(metaLength);
  const need = (length: number) => {
    if (at + length > bytes.length) fail("cut short");
  };
  need(4);
  const n4 = view.getUint32(at, true);
  at += 4;
  need(n4 * 6);
  const v4Starts = new Uint32Array(n4);
  const v4Countries = new Uint16Array(n4);
  for (let i = 0; i < n4; i++, at += 4) v4Starts[i] = view.getUint32(at, true);
  for (let i = 0; i < n4; i++, at += 2) v4Countries[i] = view.getUint16(at, true);
  at += pad4(n4 * 2);
  need(4);
  const n6 = view.getUint32(at, true);
  at += 4;
  need(n6 * 10);
  const v6High = new Uint32Array(n6);
  const v6Low = new Uint32Array(n6);
  const v6Countries = new Uint16Array(n6);
  for (let i = 0; i < n6; i++, at += 4) v6High[i] = view.getUint32(at, true);
  for (let i = 0; i < n6; i++, at += 4) v6Low[i] = view.getUint32(at, true);
  for (let i = 0; i < n6; i++, at += 2) v6Countries[i] = view.getUint16(at, true);
  const limit = meta.countries.length;
  if (v4Countries.some((value) => value >= limit) || v6Countries.some((value) => value >= limit))
    fail("a country out of range");
  return { meta, v4Starts, v4Countries, v6High, v6Low, v6Countries };
}

// ---- Lookups

/** The last run starting at or before the key: a binary search. -1 when none does. */
function lastAtOrBefore(count: number, compare: (index: number) => number): number {
  let low = 0;
  let high = count - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    if (compare(middle) <= 0) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

function countryAt(table: CountryTable, runs: Uint16Array, index: number): CountryValue {
  if (index < 0) return COUNTRY_UNKNOWN;
  return table.meta.countries[runs[index] as number] || COUNTRY_UNKNOWN;
}

function lookupV4(table: CountryTable | null, value: number): CountryValue {
  if (isNonPublicV4(value)) return COUNTRY_PRIVATE;
  if (!table) return COUNTRY_UNKNOWN;
  const starts = table.v4Starts;
  const index = lastAtOrBefore(starts.length, (at) => (starts[at] as number) - value);
  return countryAt(table, table.v4Countries, index);
}

/**
 * The country of a client address: its two-letter code, "private" for addresses that are never
 * a public client (private, loopback, link-local, documentation, multicast…), or "unknown" when
 * no registered block holds it, it isn't an address, or there is no table.
 */
export function lookupCountry(table: CountryTable | null, address: string): CountryValue {
  const parsed = parseAddress(address);
  if (!parsed) return COUNTRY_UNKNOWN;
  if (parsed.family === 4) return lookupV4(table, parsed.value);
  const meaning = v6Meaning(parsed.words);
  if (meaning === "private") return COUNTRY_PRIVATE;
  if (meaning !== "public") return lookupV4(table, meaning.v4);
  if (!table) return COUNTRY_UNKNOWN;
  const w = parsed.words as [number, number, number, number, ...number[]];
  const high = w[0] * 65536 + w[1];
  const low = w[2] * 65536 + w[3];
  const { v6High, v6Low } = table;
  const index = lastAtOrBefore(v6High.length, (at) => {
    const h = v6High[at] as number;
    return h !== high ? h - high : (v6Low[at] as number) - low;
  });
  return countryAt(table, table.v6Countries, index);
}
