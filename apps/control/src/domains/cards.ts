import {
  AppError,
  relativeRecordName,
  type ServerReadiness,
  serverIsSetUp,
} from "@nearzero/shared";
import type { WorkspaceActor } from "../http/actor.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import { getServer, listServers } from "../servers/servers.ts";
import type { ControlServices } from "../services.ts";
import {
  automaticParent,
  describeTarget,
  describeTargets,
  type TargetInfo,
  wildcardRecord,
} from "./addresses.ts";
import { type DnsCheck, dnsMessage, wildcardProbe } from "./dns-check.ts";
import { dnsChecks, withoutHostnameOn } from "./hostnames.ts";
import { detectProvider, providerSteps, recordTitle } from "./providers.ts";

/**
 * The cards that name the one DNS record each server needs (spec 10.2, 10.3, 9.5): the
 * "Automatic hostnames" card on the Domains page and the DNS card in a server's dialogs. The
 * record's status comes from looking up a random name under the server's wildcard.
 */

export type RecordBadge = "points_here" | "points_elsewhere" | "not_set_up" | "couldnt_check";

const BADGES: Record<RecordBadge, string> = {
  points_here: "Points here",
  points_elsewhere: "Points elsewhere",
  not_set_up: "Not set up",
  couldnt_check: "Couldn't check",
};

export function badgeOf(check: DnsCheck): RecordBadge {
  switch (check.status) {
    case "points_here":
      return "points_here";
    case "points_elsewhere":
    case "proxied":
    case "ipv6_only":
      return "points_elsewhere";
    case "no_record":
      return "not_set_up";
    default:
      return "couldnt_check";
  }
}

const wildcardCache = new WeakMap<ControlServices, Map<string, DnsCheck>>();

/** Looks up a random name under a target's wildcard (answers are kept for 20 seconds). */
export async function checkWildcard(services: ControlServices, target: TargetInfo, fresh = false) {
  const parent = automaticParent(services, target);
  if (!parent) return null;
  let cache = wildcardCache.get(services);
  if (!cache) {
    cache = new Map();
    wildcardCache.set(services, cache);
  }
  const key = `${parent}|${target.ipv4 ?? ""}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.checkedAt < dnsChecks(services).ttlMs) return hit;
  const probe = wildcardProbe(parent, services.domains.random);
  let check = await dnsChecks(services).check(probe, target.ipv4, true, target.unknownAddress);
  const domain = services.domains.platformDomain;
  if (
    !target.host &&
    domain &&
    (check.status === "points_elsewhere" || check.status === "proxied")
  ) {
    // Until a server has its own record, DNS answers its names from the platform domain's
    // wildcard (*.apps.example.com, the Nearzero host's) when there is one. That is no record of
    // the server's pointing elsewhere: it has none yet (spec 32.3).
    const above = await dnsChecks(services)
      .check(wildcardProbe(domain, services.domains.random), null, true)
      .catch(() => null);
    const same = (a: string[], b: string[]) =>
      a.length > 0 && a.length === b.length && a.every((address) => b.includes(address));
    if (above && same(above.addresses, check.addresses)) {
      const missing = { ...check, status: "no_record" as const, addresses: [], proxiedBy: null };
      check = { ...missing, warnings: [], message: dnsMessage(missing) };
    }
  }
  const named = {
    ...check,
    name: `*.${parent}`,
    message: check.message.replaceAll(probe, `*.${parent}`),
  };
  cache.set(key, named);
  return named;
}

/** The panel's one line about HTTPS, and where the docs say more (spec 32.3). */
export const HTTPS_HELP = "Certificates are free, come from Let's Encrypt, and renew on their own.";
export const HTTPS_LEARN_MORE = "https://nearzero.dev/docs/domains-and-https";

// ---- App addresses in plain words (spec 32.3)

/** One plain status per server: what its apps' addresses need, if anything. */
export type AddressStatus =
  | "ready"
  | "waiting_dns"
  | "points_elsewhere"
  | "not_set_up"
  | "couldnt_check";

export const ADDRESS_STATUS_LABELS: Record<AddressStatus, string> = {
  ready: "Ready",
  waiting_dns: "Waiting for DNS",
  points_elsewhere: "Points elsewhere",
  not_set_up: "Not set up",
  couldnt_check: "Couldn't check",
};

/**
 * A server's automatic app addresses, as the Domains page's panel and the server dialog show
 * them (spec 32.3): its name, the hostname its apps get, one plain status with one sentence, and
 * the record to add. The record is folded behind "Show DNS record" when nothing needs doing.
 */
export interface AppAddressView {
  targetId: string;
  /** "Nolimit", or "Nearzero host". */
  server: string;
  /** The wildcard its apps get addresses under, like *.nolimit.example.com. */
  hostname: string;
  status: AddressStatus;
  statusLabel: string;
  sentence: string;
  /** The record to add: its name relative to the DNS zone when the zone is known. */
  record: { type: "A"; name: string; value: string | null; fullName: string; zone: string };
  /** Ready, or not set up: the record waits behind "Show DNS record". */
  recordFolded: boolean;
  /** "In the domain example.com, as DNS only (not proxied)." */
  recordHint: string;
  /** Waiting for DNS, Points elsewhere and Couldn't check offer Check again. */
  canCheck: boolean;
  /** The addresses the name points to now (Points elsewhere). */
  pointsTo: string[];
  checkedAt: string | null;
}

/** The words of each status (spec 32.3). `server` is how a sentence names it. */
export const ADDRESS_TEXT = {
  ready: (server: string, under: string) =>
    `Apps on ${server} get addresses like web.${under}, with HTTPS.`,
  waiting: (server: string) => `Add one DNS record so apps on ${server} get their own address.`,
  elsewhere: (name: string, found: string, server: string, ip: string) =>
    `${name} points to ${found}, not to ${server} (${ip}). Change the record's value to ${ip}.`,
  proxied: (name: string, found: string, proxy: string, server: string, ip: string) =>
    `${name} points to ${found} (${proxy}'s proxy), not to ${server} (${ip}). Set the record to DNS only, with the value ${ip}.`,
  ipv6Only: (name: string, server: string, ip: string) =>
    `${name} has only an IPv6 record, none pointing to ${server} (${ip}). Add an A record with the value ${ip}.`,
  notSetUp: "This server needs setup before its apps get addresses.",
  recordHint: (zone: string) => `In the domain ${zone}, as DNS only (not proxied).`,
} as const;

/**
 * The plain view of one target's app addresses. `readiness` is the server's (the Nearzero host
 * is always set up); `check` is the lookup of a random name under its wildcard, or null when it
 * couldn't be made.
 */
export function appAddress(input: {
  target: Pick<TargetInfo, "id" | "name" | "host" | "ipv4">;
  readiness: ServerReadiness | "host";
  record: { name: string; value: string | null };
  zone: string;
  check: DnsCheck | null;
}): AppAddressView {
  const { target, record, zone, check } = input;
  const hostname = record.name;
  const under = hostname.replace(/^\*\./, "");
  // In a sentence: "Nolimit", or "the Nearzero host".
  const server = target.host ? "the Nearzero host" : target.name;
  const ip = target.ipv4 ?? "";
  const setUp = input.readiness === "host" || serverIsSetUp(input.readiness);
  let status: AddressStatus;
  let sentence: string;
  if (!setUp) {
    status = "not_set_up";
    sentence = ADDRESS_TEXT.notSetUp;
  } else {
    switch (check?.status) {
      case "points_here":
        status = "ready";
        sentence = ADDRESS_TEXT.ready(server, under);
        break;
      case "no_record":
        status = "waiting_dns";
        sentence = ADDRESS_TEXT.waiting(server);
        break;
      case "points_elsewhere":
        status = "points_elsewhere";
        sentence = ADDRESS_TEXT.elsewhere(hostname, check.addresses.join(", "), server, ip);
        break;
      case "proxied":
        status = "points_elsewhere";
        sentence = ADDRESS_TEXT.proxied(
          hostname,
          check.addresses.join(", "),
          check.proxiedBy ?? "a",
          server,
          ip,
        );
        break;
      case "ipv6_only":
        status = "points_elsewhere";
        sentence = ADDRESS_TEXT.ipv6Only(hostname, server, ip);
        break;
      default:
        // A lookup that failed, or an address Nearzero doesn't know: say so, never guess.
        status = "couldnt_check";
        sentence =
          check?.message ?? `Couldn't look up ${hostname} just now. Try again in a moment.`;
    }
  }
  const relative = relativeRecordName(hostname, zone);
  return {
    targetId: target.id,
    server: target.host ? "Nearzero host" : target.name,
    hostname,
    status,
    statusLabel: ADDRESS_STATUS_LABELS[status],
    sentence,
    record: { type: "A", name: relative, value: record.value, fullName: hostname, zone },
    recordFolded: status === "ready" || status === "not_set_up",
    recordHint: ADDRESS_TEXT.recordHint(zone),
    canCheck:
      status === "waiting_dns" || status === "points_elsewhere" || status === "couldnt_check",
    pointsTo: status === "points_elsewhere" ? (check?.addresses ?? []) : [],
    checkedAt: check ? new Date(check.checkedAt).toISOString() : null,
  };
}

/** The Automatic hostnames card (spec 10.3), when there is a platform domain. */
export async function automaticCard(
  services: ControlServices,
  actor: WorkspaceActor,
  fresh = false,
) {
  const domain = services.domains.platformDomain;
  if (!domain) return null;
  // Every target is described and checked at once: N servers cost one lookup's time, not N
  // (spec 23.5, B1-49).
  const servers = await listServers(services, actor);
  const readiness = new Map(servers.map((server) => [server.id, server.readiness]));
  const ids = [
    ...(actor.access.can("host.use") ? [HOST_TARGET] : []),
    ...servers.map((server) => server.id),
  ];
  const described = await describeTargets(services, ids);
  const targets = ids
    .map((id) => described.get(id))
    .filter((info): info is TargetInfo => info !== undefined);
  const rows = await Promise.all(
    targets.map((target) =>
      recordRow(
        services,
        actor,
        target,
        target.host ? "host" : (readiness.get(target.id) ?? "setup_needed"),
        fresh,
      ),
    ),
  );
  return {
    domain,
    description: `Every app gets its own hostname with HTTPS, like a3f9c2b1.${domain}. One DNS record per server covers all of its apps.`,
    rows,
    httpsHelp: HTTPS_HELP,
    learnMore: HTTPS_LEARN_MORE,
  };
}

async function recordRow(
  services: ControlServices,
  actor: WorkspaceActor,
  target: TargetInfo,
  readiness: ServerReadiness | "host",
  fresh: boolean,
) {
  const record = wildcardRecord(services, target);
  const [check, found] = await Promise.all([
    checkWildcard(services, target, fresh),
    record ? dnsChecks(services).zone(record.name) : Promise.resolve(null),
  ]);
  const badge = check ? badgeOf(check) : "couldnt_check";
  const without = (await withoutHostnameOn(services, actor, target.id)).length;
  const ready = badge === "points_here";
  // Services without a hostname can get one before the record exists: hostnames are assigned
  // and routed first, and load once DNS points here (spec 10.2, R3-21).
  const action = without === 0 ? "check_again" : without === 1 ? "give_one" : "give_n";
  const address = record
    ? appAddress({ target, readiness, record, zone: found?.zone ?? record.parent, check })
    : null;
  return {
    target: { id: target.id, name: target.name, host: target.host, address: target.ipv4 },
    readiness,
    address,
    record: record ? { type: record.type, name: record.name, value: record.value } : null,
    badge,
    badgeLabel: BADGES[badge],
    without,
    subtitle:
      without > 0
        ? `${without} ${without === 1 ? "service" : "services"} without a hostname`
        : `Apps get a hostname under ${record?.parent ?? services.domains.platformDomain}`,
    action,
    actionLabel:
      action === "check_again"
        ? "Check again"
        : action === "give_one"
          ? "Give it a hostname"
          : `Give ${without} a hostname`,
    help: ready
      ? null
      : "Add this record once at your DNS provider, as DNS only (not proxied). Every app on this server then gets its own hostname.",
    message: check?.message ?? null,
    checkedAt: check ? new Date(check.checkedAt).toISOString() : null,
  };
}

/** "Check again" on one row: a fresh lookup and the result line (spec 10.3). */
export async function checkTargetRecord(
  services: ControlServices,
  actor: WorkspaceActor,
  targetId: string,
) {
  const target = await reachableTarget(services, actor, targetId);
  const readiness = target.host
    ? ("host" as const)
    : (await getServer(services, actor, target.id)).readiness;
  const row = await recordRow(services, actor, target, readiness, true);
  return {
    row,
    message:
      row.badge === "points_here"
        ? `${row.record?.name} points at this server.`
        : `${row.record?.name ?? "The record"} doesn't point at this server yet. DNS changes can take a few minutes.`,
  };
}

export async function reachableTarget(
  services: ControlServices,
  actor: WorkspaceActor,
  targetId: string,
): Promise<TargetInfo> {
  if (targetId === HOST_TARGET) {
    if (!actor.access.can("host.use"))
      throw new AppError("not_found", "The Nearzero host isn't available to this workspace.");
  } else {
    await actor.access.require("server.see", { kind: "server", id: targetId });
  }
  const target = await describeTarget(services, targetId);
  if (!target)
    throw new AppError(
      "not_found",
      "This server doesn't exist in this workspace, or you don't have access to it.",
    );
  return target;
}

/** The server's DNS card (spec 9.5): the record to add, at which provider, and whether it's there. */
export async function serverDnsCard(
  services: ControlServices,
  actor: WorkspaceActor,
  serverId: string,
  fresh = false,
) {
  const target = await reachableTarget(services, actor, serverId);
  const record = wildcardRecord(services, target);
  if (target.host || !record) return { shown: false };
  const [found, check, view] = await Promise.all([
    dnsChecks(services).zone(record.name),
    checkWildcard(services, target, fresh),
    getServer(services, actor, serverId),
  ]);
  const provider = detectProvider(found.nameservers);
  const relative = relativeRecordName(record.name, found.zone);
  const badge = check ? badgeOf(check) : "couldnt_check";
  const recordToAdd = {
    name: relative,
    fullName: record.name,
    zone: found.zone,
    type: "A" as const,
    value: target.ipv4 ?? "<server IPv4>",
  };
  const ready = badge === "points_here";
  // The names apps on this server get: everything under its wildcard (G3-07).
  const under = record.name.replace(/^\*\./, "");
  return {
    shown: true,
    // Ready: only "App addresses are ready" and its sentence. Otherwise the record to add, with
    // "Add it now, while setup runs." for the setup dialog alone (G3-07, spec 9.5).
    title: ready ? SERVER_DNS_TEXT.readyTitle : recordTitle(provider),
    subtitle: ready
      ? SERVER_DNS_TEXT.readySubtitle(target.name, under)
      : SERVER_DNS_TEXT.missingSubtitle(target.name, under),
    whileSetup: SERVER_DNS_TEXT.whileSetup,
    record: { type: "A", name: relative, value: target.ipv4, proxy: "DNS only" },
    zoneLine: `In the domain ${found.zone}. The full name is ${record.name}.`,
    provider: provider ? { id: provider.id, name: provider.name } : null,
    steps: providerSteps(provider, recordToAdd),
    badge: badge === "not_set_up" ? "not_added" : badge,
    badgeLabel: badge === "not_set_up" ? "Not added yet" : BADGES[badge],
    ready,
    readyText: ready ? SERVER_DNS_TEXT.readyTitle : null,
    checkHint: "DNS changes usually show up within a few minutes.",
    message: check?.message ?? null,
    // What "Check again" says when it ends (G3-07).
    checkToast: ready ? SERVER_DNS_TEXT.checkPointsHere : SERVER_DNS_TEXT.checkNotYet,
    readiness: view.readiness,
    // The plain view the server dialog shows (spec 32.3).
    address: appAddress({ target, readiness: view.readiness, record, zone: found.zone, check }),
  };
}

/** The server DNS card's words (spec 9.5, G3-07). */
export const SERVER_DNS_TEXT = {
  readyTitle: "App addresses are ready",
  readySubtitle: (server: string, under: string) =>
    `Apps on ${server} get their own address under ${under}, with HTTPS set up automatically.`,
  missingSubtitle: (server: string, under: string) =>
    `It gives every app on ${server} its own address under ${under}, with HTTPS set up automatically.`,
  whileSetup: "Add it now, while setup runs.",
  checkPointsHere: "The record points here. Apps on this server get their own address.",
  checkNotYet: "It doesn't point at this server yet. DNS changes can take a few minutes.",
} as const;
