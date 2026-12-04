/**
 * How a request's country reads (spec 32.20): a flag and the country's name, with its
 * two-letter code on hover; "Private" for addresses that are never a public client, "Unknown"
 * for addresses in no registered block, and "—" for requests recorded before countries were.
 * Browser-safe: names come from the runtime's own Intl data, flags from Unicode's regional
 * indicator letters, so nothing is fetched.
 */

export const COUNTRY_VALUE_PATTERN = /^([A-Z]{2}|private|unknown)$/;

export const COUNTRY_MESSAGES = {
  note: "Countries come from where each address block is registered, so VPNs, cloud networks and some mobile networks may show another country.",
  topTitle: "Top countries",
  none: "No countries yet",
  all: "All countries",
  private: "Private",
  unknown: "Unknown",
  before: "—",
} as const;

/** Registry codes that aren't ISO 3166 countries, or that the runtime may not name. */
const EXTRA_NAMES: Record<string, string> = {
  AP: "Asia-Pacific",
  EU: "European Union",
  XK: "Kosovo",
};

let names: Intl.DisplayNames | null | undefined;

function regionNames(): Intl.DisplayNames | null {
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames(["en"], { type: "region", fallback: "code" });
    } catch {
      names = null;
    }
  }
  return names;
}

export function isCountryCode(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Z]{2}$/.test(value);
}

/** "Germany", "Private", "Unknown", or "—" (null: recorded before countries were). */
export function countryName(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return COUNTRY_MESSAGES.before;
  if (value === "private") return COUNTRY_MESSAGES.private;
  if (value === "unknown") return COUNTRY_MESSAGES.unknown;
  if (!isCountryCode(value)) return value;
  const extra = EXTRA_NAMES[value];
  if (extra) return extra;
  try {
    return regionNames()?.of(value) ?? value;
  } catch {
    return value;
  }
}

/** The flag for a two-letter code (regional indicator letters); "" for anything else. */
export function countryFlag(value: string | null | undefined): string {
  if (!isCountryCode(value) || value === "AP") return "";
  return String.fromCodePoint(...[...value].map((letter) => 0x1f1e6 + letter.charCodeAt(0) - 65));
}

/** What a hover shows: the code for a country; nothing for the other values. */
export function countryTitle(value: string | null | undefined): string {
  return isCountryCode(value) ? value : "";
}
