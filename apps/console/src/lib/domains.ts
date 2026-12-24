import type {
  AppAddressView,
  DnsStatus,
  DomainsTab,
  HostnameEntry,
  HttpsState,
} from "./data/operations-types.ts";
import type { HostnameView } from "./data/types.ts";

/**
 * Wording and small rules for the Domains page, a service's Add domain dialog, the app address
 * lines (spec 32.3) and the canvas's domain cards (spec 10). Pure, so the unit tests cover them.
 * A server's own status words live in lib/servers.ts.
 */

export type Pill = "ok" | "run" | "warn" | "fail" | "idle";

export function dnsPill(status: DnsStatus | string): Pill {
  switch (status) {
    case "points_here":
      return "ok";
    case "waiting":
    case "check_records":
      return "run";
    case "no_record":
    case "proxied":
    case "ipv6_only":
      return "warn";
    case "points_elsewhere":
    case "lookup_failed":
      return "fail";
    default:
      return "idle";
  }
}

export function httpsPill(state: HttpsState | string): Pill {
  switch (state) {
    case "valid":
    case "uploaded":
      return "ok";
    case "queued":
    case "issuing":
    case "waiting_for_dns":
      return "run";
    case "expires_soon":
    case "rate_limited":
    case "paused":
    case "not_trusted":
      return "warn";
    case "expired":
    case "failed":
      return "fail";
    default:
      return "idle";
  }
}

export function badgePill(badge: string): Pill {
  if (badge === "points_here") return "ok";
  if (badge === "points_elsewhere") return "fail";
  if (badge === "not_set_up" || badge === "not_added") return "warn";
  return "idle";
}

/** The pill of an app address's plain status (spec 32.3). */
export function addressTone(status: AppAddressView["status"]): Pill {
  switch (status) {
    case "ready":
      return "ok";
    case "waiting_dns":
      return "warn";
    case "points_elsewhere":
      return "fail";
    default:
      return "idle";
  }
}

type AddressStatus = AppAddressView["status"];

/** Which rows come first in the panel (spec 39.2): what needs something done, then the rest. */
const ADDRESS_RANK: Record<AddressStatus, number> = {
  points_elsewhere: 0,
  waiting_dns: 1,
  couldnt_check: 2,
  not_set_up: 3,
  ready: 4,
};

/** The panel's rows with the ones that need something first, keeping their order otherwise. */
export function byAttention<T extends { address: { status: AddressStatus } | null }>(
  rows: readonly T[],
): T[] {
  const rank = (row: T) => (row.address ? ADDRESS_RANK[row.address.status] : 5);
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index)
    .map(({ row }) => row);
}

const SUMMARY_PARTS: [AddressStatus, string][] = [
  ["points_elsewhere", "pointing elsewhere"],
  ["waiting_dns", "waiting for DNS"],
  ["couldnt_check", "couldn't be checked"],
  ["not_set_up", "not set up"],
  ["ready", "ready"],
];

/**
 * The panel's one line at a glance (spec 39.1): "All 4 ready", or what needs something first,
 * like "1 waiting for DNS · 3 ready", with the tone of the worst of them.
 */
export function addressSummary(statuses: readonly AddressStatus[]): { text: string; tone: Pill } {
  if (statuses.length === 0) return { text: "", tone: "idle" };
  const count = (status: AddressStatus) => statuses.filter((each) => each === status).length;
  if (count("ready") === statuses.length) {
    return { text: statuses.length === 1 ? "Ready" : `All ${statuses.length} ready`, tone: "ok" };
  }
  const text = SUMMARY_PARTS.filter(([status]) => count(status) > 0)
    .map(([status, words]) => `${count(status)} ${words}`)
    .join(" · ");
  const tone: Pill =
    count("points_elsewhere") > 0
      ? "fail"
      : count("waiting_dns") + count("couldnt_check") > 0
        ? "warn"
        : "idle";
  return { text, tone };
}

/** What a server's ⓘ says (spec 39.2): the address its apps get, and when. */
export function addressAbout(address: Pick<AppAddressView, "hostname" | "status">): string {
  const example = `web.${address.hostname.replace(/^\*\./, "")}`;
  if (address.status === "ready") {
    return `Apps on this server get addresses like ${example}, with HTTPS. This one DNS record covers all of them.`;
  }
  if (address.status === "not_set_up") {
    return `Once the server is set up and its DNS record points to it, its apps get addresses like ${example}, with HTTPS.`;
  }
  return `Once its DNS record points to the server, apps on it get addresses like ${example}, with HTTPS. One record covers all of them.`;
}

export const HOSTNAME_FILTERS = [
  { value: "all", label: "All hostnames" },
  { value: "attention", label: "Needs attention" },
  { value: "waiting", label: "Waiting for DNS" },
  { value: "unconnected", label: "Not connected" },
] as const;

export function parseHostnameFilter(
  value: string | null,
): (typeof HOSTNAME_FILTERS)[number]["value"] {
  return HOSTNAME_FILTERS.some((item) => item.value === value)
    ? (value as (typeof HOSTNAME_FILTERS)[number]["value"])
    : "all";
}

export const DOMAINS_TAB_IDS = [
  "hostnames",
  "dns-zones",
  "environment-defaults",
  "uploaded-certificates",
] as const;
export type DomainsTabId = (typeof DOMAINS_TAB_IDS)[number];

/** The tab in the address; hidden tabs stay reachable by address (spec 10.3). */
export function chooseDomainsTab(value: string | null): DomainsTabId {
  return (DOMAINS_TAB_IDS as readonly string[]).includes(value ?? "")
    ? (value as DomainsTabId)
    : "hostnames";
}

/** Tabs shown in the row: the API's `shown`, plus the one being viewed. */
export function visibleTabs(tabs: DomainsTab[], current: DomainsTabId): DomainsTab[] {
  return tabs.filter((tab) => tab.shown || tab.id === current);
}

/**
 * The Hostnames tab's two parts (spec 32.26), with a platform domain: hostnames on domains the
 * workspace owns, and the ones Nearzero gave apps under the platform domain. Each part's count is
 * its total, whatever Search and Show narrow the rows to, as the Hostnames tab's own count is.
 */
export const HOSTNAME_VIEWS = [
  {
    id: "custom",
    label: "Custom domains",
    empty: "No custom domains yet. Use Add domain to connect one you own.",
  },
  {
    id: "automatic",
    label: "Automatic hostnames",
    empty: "No app has an automatic hostname yet.",
  },
] as const;
export type HostnameViewId = (typeof HOSTNAME_VIEWS)[number]["id"];

/**
 * The part a hostname belongs in, by its DNS source: Platform domain (the Nearzero host's and
 * each server's wildcard) is automatic; Nearzero DNS · zone and Your DNS provider are custom.
 */
export function hostnameViewOf(entry: Pick<HostnameEntry, "source">): HostnameViewId {
  return entry.source === "platform" || entry.source === "server" ? "automatic" : "custom";
}

/** The part named in the address (`?view=`), or null when it names none. */
export function parseHostnameView(value: string | null): HostnameViewId | null {
  return HOSTNAME_VIEWS.some((view) => view.id === value) ? (value as HostnameViewId) : null;
}

/** The rows of each part, in the list's order. */
export function splitHostnames<T extends Pick<HostnameEntry, "source">>(
  list: readonly T[],
): Record<HostnameViewId, T[]> {
  const parts: Record<HostnameViewId, T[]> = { custom: [], automatic: [] };
  for (const entry of list) parts[hostnameViewOf(entry)].push(entry);
  return parts;
}

/** DNS states in which a hostname can't open the app yet. */
const NOT_REACHABLE: ReadonlySet<string> = new Set([
  "no_record",
  "points_elsewhere",
  "ipv6_only",
  "waiting",
]);

/**
 * The addresses a service is shown under (spec 51.4): the person's own domains, and never the
 * automatic hostname beside them. The automatic one shows while no own domain reaches the app,
 * because it is then the address that works.
 */
export function shownAddresses<
  T extends { service: unknown; source?: string; dns?: { status: string } },
>(list: readonly T[]): T[] {
  const connected = list.filter((item) => item.service !== null);
  const own = connected.filter((item) => item.source !== "platform" && item.source !== "server");
  const reaches = (item: T) => !NOT_REACHABLE.has(item.dns?.status ?? "unknown");
  if (own.some(reaches)) return [...own.filter(reaches), ...own.filter((item) => !reaches(item))];
  return [...connected.filter((item) => !own.includes(item)), ...own];
}

/** How many hostnames each part holds. */
export function hostnameViewCounts(
  list: readonly Pick<HostnameEntry, "source">[],
): Record<HostnameViewId, number> {
  const parts = splitHostnames(list);
  return { custom: parts.custom.length, automatic: parts.automatic.length };
}

/**
 * The part that opens: the one in the address, else Custom domains when there is at least one,
 * else Automatic hostnames.
 */
export function chooseHostnameView(
  requested: string | null,
  counts: Record<HostnameViewId, number>,
): HostnameViewId {
  return parseHostnameView(requested) ?? (counts.custom > 0 ? "custom" : "automatic");
}

/** "Checked at HH:MM" in the viewer's clock (the page renders UTC; the browser corrects it). */
export function checkedAtLabel(iso: string | null): string {
  if (!iso) return "Not checked yet";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Not checked yet";
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `Checked at ${hh}:${mm}`;
}

/** The Service column's words (spec 10.4). */
export function serviceLine(entry: Pick<HostnameEntry, "service" | "target">): string {
  if (!entry.service) return "Not connected";
  return `${entry.service.projectName} / ${entry.service.environmentName} · ${entry.target.name}`;
}

/** A DNS record split for phones: name, then type and value, then the copy buttons. */
export function recordLines(record: { type: string; name: string; value: string | null }): {
  name: string;
  typeAndValue: string;
} {
  return {
    name: record.name,
    typeAndValue: `${record.type} ${record.value ?? "(server address unknown)"}`,
  };
}

/** The Add domain wizard's steps (spec 10.5). */
export const WIZARD_STEPS = ["hostname", "service", "dns", "https"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];
export const WIZARD_STEP_LABELS: Record<WizardStep, string> = {
  hostname: "Hostname",
  service: "Service",
  dns: "DNS",
  https: "HTTPS",
};

/** How often the wizard checks DNS and HTTPS, and how many times HTTPS is followed. */
export const WIZARD_CHECK_MS = 8000;
export const WIZARD_HTTPS_TRIES = 20;

/** What the HTTPS step says from a hostname's state (spec 10.5 step 4). */
export function httpsStepMessage(
  entry: Pick<HostnameEntry, "hostname" | "https" | "service">,
  tries: number,
): { done: boolean; message: string } {
  if (!entry.service) {
    return {
      done: true,
      message: `Added ${entry.hostname}. Connect a service to it from the Hostnames list when you're ready.`,
    };
  }
  if (entry.https.state === "valid" || entry.https.state === "uploaded") {
    return { done: true, message: `HTTPS is ready. Open https://${entry.hostname}` };
  }
  if (tries >= WIZARD_HTTPS_TRIES) {
    return {
      done: true,
      message:
        "Still working on it. You can close this; the Hostnames list shows when HTTPS is ready.",
    };
  }
  return { done: false, message: `${entry.https.label}: ${entry.https.note}` };
}

/** The wizard's live DNS status words (spec 10.5 step 3). */
export function wizardDnsLabel(
  status: string,
  proxiedBy: string | null = null,
  addressKnown = true,
): string {
  if (!addressKnown) return "Server address unknown";
  switch (status) {
    case "points_here":
      return "Points here";
    case "points_elsewhere":
      return "Points somewhere else";
    case "proxied":
      return proxiedBy ? `Proxied by ${proxiedBy}` : "Proxied";
    case "ipv6_only":
      return "Only an IPv6 record";
    case "lookup_failed":
      return "Couldn't look up DNS";
    default:
      return "Waiting for DNS";
  }
}

/** How often the Add domain dialog checks a record by itself until it points here (32.35). */
export const DOMAIN_RECHECK_MS = 15_000;

export interface DomainCheckView {
  label: string;
  tone: Pill;
  text: string;
}

/**
 * What the Add domain dialog says about the record of a domain of one's own (spec 32.35): a
 * pill, then one plain sentence or two. "Not found yet" rather than "doesn't resolve", and why
 * Add domain is still off.
 */
export function ownDomainCheck(input: {
  status: string;
  name: string;
  message: string;
  proxiedBy?: string | null;
  canAdd: boolean;
  addressKnown: boolean;
}): DomainCheckView {
  if (input.status === "points_here") {
    return { label: "Points here", tone: "ok", text: `${input.message} You can add it now.` };
  }
  const waiting = input.canAdd ? "" : " Add domain turns on once it points here.";
  if (!input.addressKnown) {
    return { label: "Server address unknown", tone: "warn", text: input.message };
  }
  if (input.status === "no_record") {
    return {
      label: "Not found yet",
      tone: "warn",
      text: input.canAdd
        ? input.message
        : `No A record for ${input.name} yet. Add the record above at your DNS provider; new records usually show up within a few minutes.${waiting}`,
    };
  }
  const tone = dnsPill(input.status);
  return {
    label: wizardDnsLabel(input.status, input.proxiedBy ?? null),
    tone: tone === "idle" ? "warn" : tone,
    text: `${input.message}${waiting}`,
  };
}

/** "Checked 16:12:03", in the browser's clock, and whether it checks again by itself. */
export function domainCheckedText(iso: string | null, again: boolean): string {
  const date = iso ? new Date(iso) : null;
  const known = date && !Number.isNaN(date.getTime());
  const time = known
    ? [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map((part) => String(part).padStart(2, "0"))
        .join(":")
    : null;
  const seconds = DOMAIN_RECHECK_MS / 1000;
  if (!time) return again ? `Checks by itself every ${seconds} seconds` : "";
  return again
    ? `Checked ${time} · checks again by itself every ${seconds} seconds`
    : `Checked ${time}`;
}

/** DNS records' types the records dialog offers (spec 10.8). */
export const RECORD_TYPES = ["A", "AAAA", "CNAME", "TXT", "MX", "CAA", "NS"] as const;

/** The DNS column's words for a hostname waiting on a server the reader wasn't given (32.28c). */
export const OTHER_SERVER_RECORD_LABEL = "Waiting for another server's DNS record";

/** A hostname as the canvas's domain card draws it (spec 5.2). */
export function canvasHostname(entry: HostnameEntry): HostnameView {
  if (entry.dns.status === "points_here" || entry.dns.status === "check_records") {
    return { host: entry.hostname, state: "live" };
  }
  if (!entry.dns.record && entry.dns.label === OTHER_SERVER_RECORD_LABEL) {
    return { host: entry.hostname, state: "needs-dns", note: entry.dns.note };
  }
  if (entry.dns.record && entry.dns.status !== "unknown") {
    return {
      host: entry.hostname,
      state: "needs-dns",
      record: { name: entry.dns.record.name, value: entry.dns.record.value ?? null },
    };
  }
  return { host: entry.hostname, state: "checking" };
}
