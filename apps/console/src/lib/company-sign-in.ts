import type { SsoCertificate, SsoConnection } from "./data/types.ts";

/** Words for Settings → Sign-in & security (spec 49.2 to 49.6). */

export function peopleText(count: number): string {
  return count === 1 ? "1 person" : `${count} people`;
}

export function providerKindLabel(kind: SsoConnection["kind"]): string {
  return kind === "oidc" ? "OpenID Connect" : "SAML 2.0";
}

/** What an administrator does next with a connection that isn't on yet, or null. */
export function nextSsoStep(connection: SsoConnection): "test" | "turn-on" | null {
  if (connection.enabled) return null;
  return connection.lastTest?.ok ? "turn-on" : "test";
}

/** Whether this page is open at the address the identity provider sends people back to. */
export function signInPlace(address: string | null, origin: string): { here: boolean; at: string } {
  return { here: address !== null && address.toLowerCase() === origin.toLowerCase(), at: origin };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SOON_DAYS = 30;

const day = (value: string): string =>
  new Date(value).toLocaleDateString("en-US", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

/**
 * How the SAML signing certificates stand, by the one that lasts longest. A date that has passed
 * stops nothing by itself, since the saved certificate is the one trusted; it says the provider
 * is about to change it, or has.
 */
export function certificateNote(
  certificates: readonly SsoCertificate[],
  now: Date,
): { status: "ok" | "warn"; label: string; text: string } | null {
  const last = [...certificates].sort((a, b) => Date.parse(b.validTo) - Date.parse(a.validTo))[0];
  if (!last) return null;
  const left = Date.parse(last.validTo) - now.getTime();
  if (left <= 0) {
    return {
      status: "warn",
      label: "Expired",
      text: `Since ${day(last.validTo)}. Sign-in works until your provider changes it. Then paste its new metadata in Edit.`,
    };
  }
  if (left < SOON_DAYS * DAY_MS) {
    return {
      status: "warn",
      label: "Expires soon",
      text: `Valid until ${day(last.validTo)}. When your provider changes it, paste its new metadata in Edit.`,
    };
  }
  return { status: "ok", label: "Valid", text: `Until ${day(last.validTo)}` };
}
