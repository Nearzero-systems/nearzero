import type { AboutAddress } from "./data/index.ts";
import type { PillStatus } from "./projects.ts";
import { relativeTime } from "./time.ts";

/**
 * Settings → Domain (spec 32.5, 10.9): what the page says about the console's own address. The
 * hostname, the record to add with "Check again", and the certificate, in plain words for each
 * state the control plane reports (Ready, Waiting for DNS, Getting a certificate, Needs setup).
 */

export type ConsoleDomainState = AboutAddress["checklist"]["consoleAddress"]["state"];

export interface ConsoleDomainView {
  state: ConsoleDomainState;
  pill: { status: PillStatus; label: string };
  /** One or two sentences under the title. */
  summary: string;
  hostname: string | null;
  /** The console's address once it serves HTTPS, for Copy and Visit. */
  url: string | null;
  /** The record to add at the DNS provider. */
  record: { type: string; name: string; value: string | null } | null;
  /** Said instead of the record's value when the server's address isn't known. */
  addressUnknown: string | null;
  certificate: string | null;
  warnings: string[];
  /** "Checked just now", "Checked 3 minutes ago". */
  checked: string | null;
}

const PILLS: Record<ConsoleDomainState, PillStatus> = {
  ready: "ok",
  dns: "warn",
  https_pending: "run",
  needs_setup: "idle",
};

/** "Mar 3, 2027": certificates run out on a day, not at a time anyone needs here. */
export function certificateDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export const ADDRESS_UNKNOWN =
  "Nearzero doesn't know this server's public IPv4 address. Correct it in About Nearzero, then check again.";

export function consoleDomainView(about: AboutAddress, now: Date = new Date()): ConsoleDomainView {
  const address = about.checklist.consoleAddress;
  const hostname = about.publicDomain.hostname;
  const state = address.state;
  const summary = (() => {
    switch (state) {
      case "needs_setup":
        return "The console has no public domain yet. Choose a hostname, add its DNS record, and Nearzero gets a free HTTPS certificate for it.";
      case "dns":
        return (
          address.message ??
          `Add the record below so ${hostname ?? "the hostname"} points at this server.`
        );
      case "https_pending":
        return `${hostname} points at this server. Nearzero is getting its certificate from Let's Encrypt, which usually takes a minute or two.`;
      case "ready":
        return `The console answers at https://${hostname} with a valid certificate. It renews on its own.`;
    }
  })();
  const certificate = (() => {
    switch (state) {
      case "ready":
        return address.certificateExpires
          ? `Valid until ${certificateDate(address.certificateExpires)}`
          : "Valid";
      case "https_pending":
        return "Requested from Let's Encrypt";
      case "dns":
        return "Requested once DNS points here";
      case "needs_setup":
        return null;
    }
  })();
  const record = about.publicDomain.record;
  return {
    state,
    pill: { status: PILLS[state], label: address.label },
    summary,
    hostname,
    url: state === "ready" && hostname ? `https://${hostname}` : null,
    record,
    addressUnknown: record && !record.value ? ADDRESS_UNKNOWN : null,
    certificate,
    warnings: address.warnings ?? [],
    checked: address.checkedAt ? `Checked ${relativeTime(new Date(address.checkedAt), now)}` : null,
  };
}
