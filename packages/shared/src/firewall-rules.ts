import { ipv6Groups } from "./addresses.ts";

/**
 * The Firewall's checks that need no schema (spec 37, 44): domains a rule may name, and
 * addresses and ranges, parsed and written one way. The browser entry exports them, so the
 * console judges what people type exactly as the control plane does (router-firewall.ts).
 */

const HOSTNAME_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** A domain a rule may name: as a route's hostname (runner-protocol.ts), kept here to avoid a cycle. */
export function isFirewallDomain(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  return value.split(".").every((label) => HOSTNAME_LABEL.test(label));
}

// ---------- Addresses and ranges

/** An IPv4 or IPv6 network: the first address as a number, and its prefix length. */
export interface Network {
  version: 4 | 6;
  start: bigint;
  bits: number;
}

function ipv4Number(text: string): number | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/**
 * An address or a CIDR range, IPv4 or IPv6, or null when malformed. The range starts at its
 * first address ("192.0.2.9/24" is 192.0.2.0/24). An IPv4 address written as IPv6
 * ("::ffff:192.0.2.10") is that IPv4 address, as the router sees it. Zones are refused.
 */
export function parseNetwork(text: string): Network | null {
  const [address = "", bitsText, extra] = text.trim().split("/");
  if (extra !== undefined || address === "" || address.includes("%")) return null;
  if (bitsText !== undefined && !/^(?:0|[1-9][0-9]{0,2})$/.test(bitsText)) return null;
  const four = ipv4Number(address);
  if (four !== null) {
    const bits = bitsText === undefined ? 32 : Number(bitsText);
    if (bits > 32) return null;
    return { version: 4, start: masked(BigInt(four), bits, 32), bits };
  }
  if (address.startsWith("[") || !/^[0-9A-Fa-f:.]+$/.test(address)) return null;
  const groups = ipv6Groups(address);
  if (!groups) return null;
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  const bits = bitsText === undefined ? 128 : Number(bitsText);
  if (bits > 128) return null;
  // ::ffff:a.b.c.d/96 and narrower is IPv4.
  if (value >> 32n === 0xffffn && bits >= 96) {
    return { version: 4, start: masked(value & 0xffffffffn, bits - 96, 32), bits: bits - 96 };
  }
  return { version: 6, start: masked(value, bits, 128), bits };
}

function masked(value: bigint, bits: number, width: number): bigint {
  const host = BigInt(width - bits);
  return (value >> host) << host;
}

export function isNetwork(text: string): boolean {
  return parseNetwork(text) !== null;
}

function ipv6Text(value: bigint): string {
  const groups: number[] = [];
  for (let index = 7; index >= 0; index--)
    groups.push(Number((value >> BigInt(index * 16)) & 0xffffn));
  // RFC 5952: the longest run of two or more zero groups (the first of equal runs) becomes "::".
  let best = -1;
  let bestLength = 1;
  for (let index = 0; index < 8; ) {
    if (groups[index] !== 0) {
      index++;
      continue;
    }
    let end = index;
    while (end < 8 && groups[end] === 0) end++;
    if (end - index > bestLength) {
      best = index;
      bestLength = end - index;
    }
    index = end;
  }
  const hex = (part: number[]) => part.map((group) => group.toString(16)).join(":");
  if (best < 0) return hex(groups);
  return `${hex(groups.slice(0, best))}::${hex(groups.slice(best + bestLength))}`;
}

/** The address part of a network, as the router writes it. */
export function addressText(network: Network): string {
  if (network.version === 6) return ipv6Text(network.start);
  const value = Number(network.start);
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}

/** A network in its one spelling: "192.0.2.0/24", "2001:db8::/32", "192.0.2.10/32". */
export function networkText(network: Network): string {
  return `${addressText(network)}/${network.bits}`;
}

/** The same text for an address or a range however it was written, or null when malformed. */
export function canonicalNetwork(text: string): string | null {
  const network = parseNetwork(text);
  return network ? networkText(network) : null;
}

function width(network: Network): number {
  return network.version === 4 ? 32 : 128;
}

function contains(outer: Network, inner: Network): boolean {
  if (outer.version !== inner.version || outer.bits > inner.bits) return false;
  return masked(inner.start, outer.bits, width(outer)) === outer.start;
}

/**
 * Every address of `version` outside `removed`, as few ranges as it takes: the router has no
 * deny list, so "everyone but these" is an allow list of the rest.
 */
export function complementOf(removed: readonly Network[], version: 4 | 6): Network[] {
  const size = version === 4 ? 32 : 128;
  let ranges: Network[] = [{ version, start: 0n, bits: 0 }];
  for (const cut of removed) {
    if (cut.version !== version) continue;
    const next: Network[] = [];
    for (const range of ranges) {
      if (contains(cut, range)) continue;
      if (!contains(range, cut)) {
        next.push(range);
        continue;
      }
      // Split the range down to the removed one, keeping each half it isn't in.
      let current = range;
      while (current.bits < cut.bits) {
        const bits = current.bits + 1;
        const high = current.start | (1n << BigInt(size - bits));
        const low: Network = { version, start: current.start, bits };
        const upper: Network = { version, start: high, bits };
        if (contains(low, cut)) {
          next.push(upper);
          current = low;
        } else {
          next.push(low);
          current = upper;
        }
      }
    }
    ranges = next;
  }
  return ranges.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
}

/** The numbers from..to (0 to 255) as one regular expression group. */
function octetRange(from: number, to: number): string {
  if (from === 0 && to === 255) return "[0-9]{1,3}";
  const numbers: string[] = [];
  for (let value = from; value <= to; value++) numbers.push(String(value));
  return numbers.length === 1 ? (numbers[0] as string) : `(?:${numbers.join("|")})`;
}

/**
 * A regular expression (RE2, as the router runs it) for an address inside `network`, written as
 * the router reads it in X-Forwarded-For: IPv4 dotted, IPv6 in its one short spelling. IPv6
 * ranges have no such pattern (an address can be spelled many ways inside one), so they give null.
 */
export function addressPattern(network: Network): string | null {
  if (network.version === 6) {
    if (network.bits !== 128) return null;
    return ipv6Text(network.start).replaceAll(".", "\\.");
  }
  const value = Number(network.start);
  const octets = [24, 16, 8, 0].map((shift) => (value >>> shift) & 255);
  const whole = Math.floor(network.bits / 8);
  const parts: string[] = [];
  for (let index = 0; index < 4; index++) {
    const octet = octets[index] as number;
    if (index < whole) parts.push(String(octet));
    else if (index === whole && network.bits % 8 !== 0) {
      const span = 2 ** (8 - (network.bits % 8));
      parts.push(octetRange(octet, octet + span - 1));
    } else parts.push("[0-9]{1,3}");
  }
  return parts.join("\\.");
}

// ---------- Limits and hints

export const FIREWALL_LIMITS = {
  rules: 40,
  addresses: 1000,
  domains: 500,
  paths: 100,
  proxyRanges: 100,
  perSecond: 10_000,
  burst: 100_000,
  atOnce: 10_000,
  note: 200,
  name: 80,
} as const;

export const STRICT_MINUTES = [15, 60, 360, 1440] as const;

/**
 * A path the scanner rule answers 404: starts with "/", no spaces, quotes or backticks (the
 * router's rules quote with backticks).
 */
export const SCANNER_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,255}$/;
export const SCANNER_PATH_HINT = "A path starts with / and has no spaces or quotes.";

export const ADDRESS_HINT = "Enter an address or a range, like 192.0.2.10 or 198.51.100.0/24.";
