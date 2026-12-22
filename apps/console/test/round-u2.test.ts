import { describe, expect, test } from "bun:test";
import {
  chosenCount,
  FINISH_POLICY_FIRST,
  keptPoliciesNote,
  POLICY_NAME_REQUIRED,
  policyIndex,
  policyName,
} from "../src/lib/add-user.ts";
import { ADDRESS_UNKNOWN, certificateDate, consoleDomainView } from "../src/lib/console-domain.ts";
import type { AboutAddress, EmailSettings } from "../src/lib/data/index.ts";
import { RESEND_CARD, resendCardView } from "../src/lib/resend-card.ts";

/**
 * Round U2 (spec 32.5 to 32.7): Settings → Domain's words for each state of the console's
 * address, the Resend card in API keys, and Add user's policies with "New policy".
 */

const NOW = new Date("2026-11-29T12:00:00Z");

function about(
  state: AboutAddress["checklist"]["consoleAddress"]["state"],
  extra: Partial<AboutAddress["checklist"]["consoleAddress"]> = {},
  hostname: string | null = "nz.example.org",
  value: string | null = "203.0.113.10",
): AboutAddress {
  return {
    consoleUrl: hostname ? `https://${hostname}` : null,
    serverIp: { address: value, corrected: false, detected: value, canCorrect: true },
    platformDomain: null,
    checklist: {
      consoleAddress: {
        state,
        label: {
          ready: "Ready",
          dns: "Waiting for DNS",
          https_pending: "Getting a certificate",
          needs_setup: "Needs setup",
        }[state],
        message: null,
        link: "/dashboard/settings/domain",
        ...extra,
      },
      managedZone: null,
    },
    publicDomain: {
      hostname,
      email: "ops@example.org",
      canConfigure: true,
      record: hostname ? { type: "A", name: hostname, value } : null,
      note: "Ports 80 and 443 must be open on this server for HTTPS.",
      changeNote: hostname
        ? "Changing the console's address needs the migration steps in the install guide."
        : null,
    },
  };
}

describe("Settings → Domain (spec 32.5)", () => {
  test("without a hostname: needs setup, no record, no certificate", () => {
    const view = consoleDomainView(about("needs_setup", {}, null), NOW);
    expect(view).toMatchObject({
      state: "needs_setup",
      pill: { status: "idle", label: "Needs setup" },
      hostname: null,
      url: null,
      record: null,
      certificate: null,
      checked: null,
    });
    expect(view.summary).toStartWith("The console has no public domain yet.");
  });

  test("waiting for DNS: the check's own words, the record, and when it was checked", () => {
    const message =
      "nz.example.org doesn't resolve yet. Add the A record pointing at 203.0.113.10; DNS changes can take a few minutes.";
    const view = consoleDomainView(
      about("dns", { message, checkedAt: "2026-11-29T11:57:00Z" }),
      NOW,
    );
    expect(view.pill).toEqual({ status: "warn", label: "Waiting for DNS" });
    expect(view.summary).toBe(message);
    expect(view.record).toEqual({ type: "A", name: "nz.example.org", value: "203.0.113.10" });
    expect(view.certificate).toBe("Requested once DNS points here");
    expect(view.checked).toBe("Checked 3 minutes ago");
    expect(view.url).toBeNull();
    expect(view.addressUnknown).toBeNull();
  });

  test("pointing here: the certificate is on its way, and warnings are kept", () => {
    const warning = "An AAAA (IPv6) record points to 2001:db8::1.";
    const view = consoleDomainView(about("https_pending", { warnings: [warning] }), NOW);
    expect(view.pill).toEqual({ status: "run", label: "Getting a certificate" });
    expect(view.summary).toContain("nz.example.org points at this server.");
    expect(view.certificate).toBe("Requested from Let's Encrypt");
    expect(view.warnings).toEqual([warning]);
  });

  test("ready: the address gets Copy and Visit, and the certificate its expiry day", () => {
    const view = consoleDomainView(
      about("ready", { certificateExpires: "2027-02-27T09:30:00.000Z" }),
      NOW,
    );
    expect(view.pill).toEqual({ status: "ok", label: "Ready" });
    expect(view.url).toBe("https://nz.example.org");
    expect(view.certificate).toBe("Valid until Feb 27, 2027");
    expect(certificateDate("2027-02-27T23:59:00.000Z")).toBe("Feb 27, 2027");
  });

  test("an unknown server address says where to correct it", () => {
    const view = consoleDomainView(about("dns", {}, "nz.example.org", null), NOW);
    expect(view.record?.value).toBeNull();
    expect(view.addressUnknown).toBe(ADDRESS_UNKNOWN);
    expect(view.summary).toBe("Add the record below so nz.example.org points at this server.");
  });
});

function email(
  workspace: EmailSettings["workspace"],
  extra: Partial<EmailSettings> = {},
): EmailSettings {
  return {
    on: true,
    source: workspace ? "workspace" : "instance",
    detail: "",
    workspace,
    canManage: true,
    canAddWithPassword: true,
    ...extra,
  };
}

const RESEND_SAVED: NonNullable<EmailSettings["workspace"]> = {
  provider: "resend",
  sender: "Acme <team@acme.test>",
  maskedSecret: "re_…9876",
  secretReadable: true,
  smtp: null,
  savedAt: "2026-11-28T10:00:00.000Z",
  savedBy: { id: "p1", name: "Olivia Owner" },
  resendKey: {
    lastFour: "9876",
    addedAt: "2026-11-27T10:00:00.000Z",
    addedBy: { id: "p1", name: "Olivia Owner" },
  },
};

describe("the Resend card in API keys (spec 32.7)", () => {
  test("added: only the last 4 characters, who added it, and the From address", () => {
    const view = resendCardView(email(RESEND_SAVED));
    expect(view).toEqual({
      status: "added",
      lastFour: "9876",
      addedAt: "2026-11-27T10:00:00.000Z",
      addedBy: "Olivia Owner",
      sender: "Acme <team@acme.test>",
      keyRequired: false,
      note: null,
      canManage: true,
    });
    expect(JSON.stringify(view)).not.toContain("re_…");
  });

  test("not added: says how email goes out until then", () => {
    expect(resendCardView(email(null))).toMatchObject({
      status: "not_added",
      lastFour: null,
      keyRequired: true,
      note: "Without a key, invitations go out with this server's email settings, and email channels that send with this workspace's email send nothing.",
    });
    expect(resendCardView(email(null, { on: false, source: "none" })).note).toBe(
      "Without a key, invitations give you a link to send yourself, and email channels that send with this workspace's email send nothing.",
    );
  });

  test("a key that can't be read any more must be pasted again", () => {
    const view = resendCardView(email({ ...RESEND_SAVED, secretReadable: false }));
    expect(view).toMatchObject({ status: "unreadable", keyRequired: true, lastFour: "9876" });
  });

  test("a workspace on SMTP: no Resend key, and adding one switches it", () => {
    const view = resendCardView(
      email({
        ...RESEND_SAVED,
        provider: "smtp",
        maskedSecret: "Saved",
        smtp: { host: "smtp.acme.test", port: 587, security: "starttls", username: "mailer" },
        resendKey: null,
      }),
    );
    expect(view).toMatchObject({
      status: "not_added",
      keyRequired: true,
      sender: RESEND_SAVED.sender,
    });
    expect(view.note).toBe(
      "This workspace sends its email through SMTP (smtp.acme.test:587), set in Members & access. Adding a Resend key here switches it to Resend.",
    );
  });

  test("who may change it is Members' own rule", () => {
    expect(resendCardView(email(RESEND_SAVED, { canManage: false })).canManage).toBe(false);
    expect(RESEND_CARD.text).toBe(
      "Sends this workspace's invitation and notification email. Get a key at",
    );
    expect(RESEND_CARD.need).toBe("Optional");
  });
});

describe("Add user's New policy (spec 32.6)", () => {
  test("a new policy's name is stored as the Access policies tab stores it", () => {
    expect(policyName("  Release   managers ")).toBe("Release managers");
    expect(policyName("   ")).toBe("");
    expect(POLICY_NAME_REQUIRED).toBe("Enter a name for the policy.");
  });

  test("when the invitation fails, the dialog says the new policies stay", () => {
    expect(keptPoliciesNote([])).toBeNull();
    expect(keptPoliciesNote(["QA"])).toBe(
      'The policy "QA" was created and stays in Access policies.',
    );
    expect(keptPoliciesNote(["QA", "Ops", "Night shift"])).toBe(
      'The policies "QA", "Ops" and "Night shift" were created and stay in Access policies.',
    );
    expect(FINISH_POLICY_FIRST).toBe("Save the new policy or cancel it first.");
  });

  test("a folded group counts what is ticked in it", () => {
    expect(chosenCount(0)).toBe("");
    expect(chosenCount(2)).toBe("2 chosen");
  });

  test("a new policy joins the list where the server would list it", () => {
    const names = ["Developers", "release managers", "Support"];
    expect(policyIndex(names, "QA")).toBe(1);
    expect(policyIndex(names, "admins")).toBe(0);
    expect(policyIndex(names, "Zebra")).toBe(3);
    expect(policyIndex([], "Any")).toBe(0);
  });
});
