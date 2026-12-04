import { describe, expect, test } from "bun:test";
import { ADDRESS_STATUS_LABELS, appAddress, HTTPS_HELP } from "../src/domains/cards.ts";
import type { DnsCheck } from "../src/domains/dns-check.ts";

/**
 * Automatic hostnames in plain words (spec 32.3): one line per server with the hostname its apps
 * get and one status (Ready, Waiting for DNS, Points elsewhere, Not set up), one sentence, and
 * the record only where something needs doing.
 */

const NOLIMIT = { id: "srv_1", name: "Nolimit", host: false, ipv4: "65.1.243.111" };
const RECORD = { name: "*.nolimit.example.com", value: "65.1.243.111" };

function check(status: DnsCheck["status"], extra: Partial<DnsCheck> = {}): DnsCheck {
  return {
    name: "*.nolimit.example.com",
    status,
    addresses: [],
    ipv6: [],
    expected: "65.1.243.111",
    proxiedBy: null,
    message: `message for ${status}`,
    checkedAt: Date.parse("2026-11-29T10:00:00Z"),
    ...extra,
  };
}

function view(status: DnsCheck["status"] | null, readiness = "ready", extra = {}) {
  return appAddress({
    target: NOLIMIT,
    readiness: readiness as "ready",
    record: RECORD,
    zone: "example.com",
    check: status ? check(status, extra) : null,
  });
}

describe("a server's app addresses, in plain words (spec 32.3)", () => {
  test("Ready: the hostname, one sentence, and the record folded behind Show DNS record", () => {
    expect(view("points_here", "ready", { addresses: ["65.1.243.111"] })).toEqual({
      targetId: "srv_1",
      server: "Nolimit",
      hostname: "*.nolimit.example.com",
      status: "ready",
      statusLabel: "Ready",
      sentence: "Apps on Nolimit get addresses like web.nolimit.example.com, with HTTPS.",
      record: {
        type: "A",
        name: "*.nolimit",
        value: "65.1.243.111",
        fullName: "*.nolimit.example.com",
        zone: "example.com",
      },
      recordFolded: true,
      recordHint: "In the domain example.com, as DNS only (not proxied).",
      canCheck: false,
      pointsTo: [],
      checkedAt: "2026-11-29T10:00:00.000Z",
    });
  });

  test("Waiting for DNS: one record to add, shown, with Check again", () => {
    const address = view("no_record");
    expect(address).toMatchObject({
      status: "waiting_dns",
      statusLabel: "Waiting for DNS",
      sentence: "Add one DNS record so apps on Nolimit get their own address.",
      recordFolded: false,
      canCheck: true,
    });
    expect(address.record).toMatchObject({ type: "A", name: "*.nolimit", value: "65.1.243.111" });
  });

  test("Points elsewhere: where it points now, and the value to change it to", () => {
    expect(view("points_elsewhere", "ready", { addresses: ["203.0.113.9"] })).toMatchObject({
      status: "points_elsewhere",
      statusLabel: "Points elsewhere",
      sentence:
        "*.nolimit.example.com points to 203.0.113.9, not to Nolimit (65.1.243.111). Change the record's value to 65.1.243.111.",
      recordFolded: false,
      canCheck: true,
      pointsTo: ["203.0.113.9"],
    });
  });

  test("a proxied record or an IPv6-only one also points elsewhere, with its own fix", () => {
    expect(
      view("proxied", "ready", { addresses: ["104.16.1.1"], proxiedBy: "Cloudflare" }).sentence,
    ).toBe(
      "*.nolimit.example.com points to 104.16.1.1 (Cloudflare's proxy), not to Nolimit (65.1.243.111). Set the record to DNS only, with the value 65.1.243.111.",
    );
    expect(view("ipv6_only", "ready", { ipv6: ["2001:db8::1"] })).toMatchObject({
      status: "points_elsewhere",
      sentence:
        "*.nolimit.example.com has only an IPv6 record, none pointing to Nolimit (65.1.243.111). Add an A record with the value 65.1.243.111.",
    });
  });

  test("Not set up: the server needs setup first, whatever DNS says; the record stays folded", () => {
    for (const readiness of ["setup_needed", "setup_running", "setup_failed"]) {
      expect(view("points_here", readiness)).toMatchObject({
        status: "not_set_up",
        statusLabel: "Not set up",
        sentence: "This server needs setup before its apps get addresses.",
        recordFolded: true,
        canCheck: false,
      });
    }
    // Set up, with its runner away (Not reporting): DNS decides.
    expect(view("points_here", "inactive").status).toBe("ready");
  });

  test("a lookup that failed says so, never guesses, and offers Check again", () => {
    expect(view("lookup_failed")).toMatchObject({
      status: "couldnt_check",
      statusLabel: "Couldn't check",
      sentence: "message for lookup_failed",
      canCheck: true,
      recordFolded: false,
    });
    expect(view(null).sentence).toBe(
      "Couldn't look up *.nolimit.example.com just now. Try again in a moment.",
    );
  });

  test("the Nearzero host reads as itself, and is always set up", () => {
    const host = appAddress({
      target: { id: "host", name: "host", host: true, ipv4: "203.0.113.10" },
      readiness: "host",
      record: { name: "*.apps.example.com", value: "203.0.113.10" },
      zone: "example.com",
      check: check("points_here", { name: "*.apps.example.com" }),
    });
    expect(host).toMatchObject({
      server: "Nearzero host",
      status: "ready",
      sentence: "Apps on the Nearzero host get addresses like web.apps.example.com, with HTTPS.",
      record: { name: "*.apps" },
    });
  });

  test("the labels and the one line about HTTPS", () => {
    expect(Object.values(ADDRESS_STATUS_LABELS)).toEqual([
      "Ready",
      "Waiting for DNS",
      "Points elsewhere",
      "Not set up",
      "Couldn't check",
    ]);
    expect(HTTPS_HELP).toBe(
      "Certificates are free, come from Let's Encrypt, and renew on their own.",
    );
  });
});
