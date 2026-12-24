import { describe, expect, test } from "bun:test";
import {
  certificateNote,
  nextSsoStep,
  peopleText,
  signInPlace,
} from "../src/lib/company-sign-in.ts";
import type { SsoConnection } from "../src/lib/data/index.ts";
import {
  providerOf,
  readDomainList,
  SSO_PROVIDERS,
  shownIssuer,
} from "../src/lib/sso-providers.ts";

/** Settings → Sign-in & security, what it says and asks next (spec 49.2 to 49.6). */

const now = new Date("2026-12-24T12:00:00Z");
const certificate = (validTo: string) => ({
  subject: "CN=Example",
  validTo,
  expired: Date.parse(validTo) < now.getTime(),
  fingerprint: "AA:BB",
});

describe("what an administrator does next", () => {
  const connection = (
    enabled: boolean,
    test: boolean | null,
    testStartedAt: string | null = null,
  ) =>
    ({
      enabled,
      testStartedAt,
      lastTest: test === null ? null : { at: now.toISOString(), ok: test, message: "" },
    }) as SsoConnection;

  test("a test that worked comes before turning it on", () => {
    expect(nextSsoStep(connection(false, null))).toBe("test");
    expect(nextSsoStep(connection(false, true))).toBe("turn-on");
    expect(nextSsoStep(connection(true, true))).toBeNull();
  });

  test("a test that failed or never came back is told first, also while it is on", () => {
    const started = now.toISOString();
    for (const enabled of [false, true]) {
      expect(nextSsoStep(connection(enabled, false))).toBe("failed");
      expect(nextSsoStep(connection(enabled, true, started))).toBe("waiting");
    }
  });

  test("the test only works at the address the provider sends people back to", () => {
    expect(signInPlace("https://console.example.com", "https://console.example.com").here).toBe(
      true,
    );
    expect(signInPlace("https://console.example.com", "http://203.0.113.10:4321")).toEqual({
      here: false,
      at: "http://203.0.113.10:4321",
    });
    expect(signInPlace(null, "http://203.0.113.10:4321").here).toBe(false);
  });
});

describe("the provider's certificates", () => {
  test("the one that lasts longest decides", () => {
    expect(certificateNote([], now)).toBeNull();
    expect(
      certificateNote(
        [certificate("2026-12-01T00:00:00Z"), certificate("2028-05-02T00:00:00Z")],
        now,
      ),
    ).toEqual({ status: "ok", label: "Valid", text: "Until May 2, 2028" });
  });

  test("warns a month ahead, and says an expired one still works", () => {
    const soon = certificateNote([certificate("2027-01-10T00:00:00Z")], now);
    expect(soon?.label).toBe("Expires soon");
    const past = certificateNote([certificate("2026-12-01T00:00:00Z")], now);
    expect(past).toMatchObject({ status: "warn", label: "Expired" });
    expect(past?.text).toContain("Sign-in works until your provider changes it");
  });
});

describe("the setup form", () => {
  test("a saved connection opens on its provider", () => {
    const of = (issuer: string | null, signInUrl: string | null = null) =>
      providerOf({ issuer, signInUrl });
    expect(of("https://example.okta.com")).toBe("okta");
    expect(of("https://accounts.google.com")).toBe("google");
    expect(of(null, "https://login.microsoftonline.com/abc/saml2")).toBe("entra");
    expect(of("https://okta.com.evil.example")).toBe("other");
    expect(of(null)).toBe("other");
  });

  test("every provider says where things go for both protocols", () => {
    for (const provider of SSO_PROVIDERS) {
      expect(provider.oidc.where.length).toBeGreaterThan(40);
      expect(provider.saml.where.length).toBeGreaterThan(40);
      // The issuer is asked for in the provider's own word, or not at all.
      expect(provider.oidc.issuer === null).toBe(provider.oidc.fixed !== undefined);
    }
  });

  test("a Microsoft issuer is shown as the tenant ID it was typed as", () => {
    const tenant = "7f2c1f0e-4a6b-4c1d-9e2f-0a1b2c3d4e5f";
    expect(shownIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`, "entra")).toBe(tenant);
    expect(shownIssuer("https://example.okta.com", "okta")).toBe("https://example.okta.com");
  });

  test("domains come with commas, spaces or new lines between them", () => {
    expect(readDomainList("example.com, example.org\nexample.net ;")).toEqual([
      "example.com",
      "example.org",
      "example.net",
    ]);
    expect(readDomainList("  ")).toEqual([]);
  });
});

test("counts of people read as words", () => {
  expect([0, 1, 2].map(peopleText)).toEqual(["0 people", "1 person", "2 people"]);
});
