import {
  AppError,
  checkHostnameInput,
  duplicateHostnameMessage,
  isPublicIPv4,
  isWithin,
  STATUS_PAGE_TEXT,
} from "@nearzero/shared";
import { recordAudit } from "../audit/audit.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { removeRoute, upsertRoute } from "../routing/routes.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";
import {
  consoleAcmeEmail,
  consoleHostname,
  hostAddress,
  savedConsoleHostname,
} from "./addresses.ts";
import {
  consoleHostnameFixed,
  hostCertificateUntil,
  pushCertificateContact,
} from "./certificates.ts";
import { dnsChecks } from "./dns-check.ts";
import { consoleRecord, dropConsoleRecord, publishZones, zoneChecklist } from "./zones.ts";

/**
 * The console's own address (spec 18.2, 10.9, 32.5): the public URL and the server IP under
 * About Nearzero (instance administrators can correct the IP when detection was wrong), and the
 * console's public domain under Settings → Domain: the hostname, the record to add, "Check
 * again" and the certificate, with "Save and request HTTPS".
 */

export const PORTS_NOTE = "Ports 80 and 443 must be open on this server for HTTPS.";

/** Route keys of the console's routes on the host, when set from here. */
const CONSOLE_ROUTE = "nearzero-console";
const CONSOLE_RUNNER_ROUTE = "nearzero-console-runner";

export type ConsoleAddressState = "ready" | "dns" | "https_pending" | "needs_setup";
const STATE_LABELS: Record<ConsoleAddressState, string> = {
  ready: "Ready",
  dns: "Waiting for DNS",
  https_pending: "Getting a certificate",
  needs_setup: "Needs setup",
};

/** Where the console's domain is set up (spec 32.5): old links to the checklist's step go here. */
export const CONSOLE_DOMAIN_PAGE = "/dashboard/settings/domain";

/**
 * `fresh` asks DNS and the host's router again instead of using their last answers ("Check
 * again").
 */
export async function aboutAddress(
  services: ControlServices,
  actor: WorkspaceActor,
  options: { fresh?: boolean } = {},
) {
  const [hostname, ip, email] = await Promise.all([
    consoleHostname(services),
    hostAddress(services),
    consoleAcmeEmail(services),
  ]);
  const corrected = await services.db
    .selectFrom("address_setting")
    .select("value")
    .where("key", "=", "public_ipv4")
    .executeTakeFirst();
  let state: ConsoleAddressState = "needs_setup";
  let dnsMessage: string | null = null;
  let warnings: string[] = [];
  let certificateExpires: string | null = null;
  let checkedAt: string | null = null;
  if (hostname) {
    const check = await dnsChecks(services)
      .check(hostname, ip, options.fresh === true)
      .catch(() => null);
    dnsMessage = check?.message ?? null;
    checkedAt = check ? new Date(check.checkedAt).toISOString() : null;
    if (check?.status !== "points_here") state = "dns";
    else {
      warnings = check.warnings ?? [];
      const until = await hostCertificateUntil(services, hostname, options.fresh === true);
      state = until === null ? "https_pending" : "ready";
      certificateExpires = until === null ? null : new Date(until).toISOString();
    }
  }
  // Only the zones the person was given (32.13).
  const managedZone = await zoneChecklist(services, actor.workspace.id, actor.access);
  const canConfigure = actor.access.can("console-domain.configure");
  const canRemove =
    canConfigure && hostname !== null && (await removableHostname(services, hostname));
  return {
    consoleUrl: services.consoleUrl() ?? (hostname ? `https://${hostname}` : null),
    serverIp: {
      address: ip,
      corrected: corrected !== undefined,
      detected: services.runners.hostPublicIPv4,
      canCorrect: canConfigure,
    },
    platformDomain: services.domains.platformDomain,
    checklist: {
      consoleAddress: {
        state,
        label: STATE_LABELS[state],
        message: dnsMessage,
        /** What could still send Let's Encrypt elsewhere when it points here (R3-17). */
        warnings,
        /** When the console's certificate runs out, once it has a valid one. */
        certificateExpires,
        checkedAt,
        link: CONSOLE_DOMAIN_PAGE,
      },
      // The shape the console's checklist reads: a ready zone counts as ready (B3-03).
      managedZone,
    },
    publicDomain: {
      hostname,
      email,
      canConfigure,
      record: hostname ? { type: "A", name: hostname, value: ip } : null,
      note: PORTS_NOTE,
      changeNote: hostname
        ? canRemove
          ? "Until it has HTTPS, you can change this hostname or remove it."
          : "Changing the console's address needs the migration steps in the install guide."
        : null,
      /** A hostname saved here that never got HTTPS can be changed or removed (spec 45.4). */
      canRemove,
    },
  };
}

/**
 * Settings → Domain's "Check again" (spec 32.5): asks DNS for the console's hostname now, and the
 * host's router for its certificate, then says where it stands, for the instance administrators
 * who set the domain up.
 */
export async function checkConsoleAddress(services: ControlServices, actor: WorkspaceActor) {
  await actor.access.require("console-domain.configure");
  return aboutAddress(services, actor, { fresh: true });
}

export async function correctServerIp(
  services: ControlServices,
  actor: WorkspaceActor,
  raw: string,
) {
  await actor.access.require("console-domain.configure");
  const ip = raw.trim();
  if (!isPublicIPv4(ip)) {
    const message =
      "Use this server's public IPv4 address, like 203.0.113.10. Private, shared, loopback and reserved addresses can't be reached from the internet.";
    throw new AppError("invalid_request", message, { fields: { ip: message } });
  }
  const previous = await hostAddress(services);
  await services.db
    .insertInto("address_setting")
    .values({ key: "public_ipv4", value: ip, updated_by: actor.personId })
    .onConflict((c) =>
      c
        .column("key")
        .doUpdateSet({ value: ip, updated_by: actor.personId, updated_at: new Date() }),
    )
    .execute();
  services.runners.hostPublicIPv4 = ip;
  // Records Nearzero manages that pointed at the old address follow it.
  if (previous && previous !== ip) {
    const changed = await services.db
      .updateTable("dns_record")
      .set({ value: ip, updated_at: new Date() })
      .where("managed", "=", true)
      .where("type", "=", "A")
      .where("value", "=", previous)
      .returning("zone_id")
      .execute();
    const zones = [...new Set(changed.map((row) => row.zone_id))];
    if (zones.length > 0) await publishZones(services, zones).catch(() => {});
  }
  // The host's runner hears the new address when it reconnects (its DNS checks use it).
  services.runners.disconnect(HOST_TARGET);
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "console.server-ip-corrected",
    workspaceId: actor.workspace.id,
    details: { ip, previous },
  });
  return {
    ...(await aboutAddress(services, actor)),
    message: `Saved. Nearzero now uses ${ip} for this server.`,
  };
}

export async function configurePublicDomain(
  services: ControlServices,
  actor: WorkspaceActor,
  input: { hostname: string; email: string },
) {
  await actor.access.require("console-domain.configure");
  const checked = checkHostnameInput(input.hostname);
  if (!checked.ok)
    throw new AppError("invalid_request", checked.message, {
      fields: { hostname: checked.message },
    });
  const host = checked.hostname;
  const current = await consoleHostname(services);
  // Until it has HTTPS, a hostname saved here can be changed (spec 45.4): nothing uses it yet, and
  // the console's two routes are rewritten with the new one below.
  if (current && current !== host && !(await removableHostname(services, current))) {
    const message = `The console already has the address ${current}. Changing it needs the migration steps in the install guide: run the install command again with NEARZERO_MANAGEMENT_HOSTNAME=${host} and NEARZERO_CONFIRM_ADDRESS_CHANGE=true once you've followed them.`;
    throw new AppError("conflict", message, { fields: { hostname: message } });
  }
  const used = await services.db
    .selectFrom("hostname")
    .select("id")
    .where("host", "=", host)
    .executeTakeFirst();
  if (used) {
    const message = duplicateHostnameMessage(host);
    throw new AppError("conflict", message, { fields: { hostname: message } });
  }
  // A status page's own domain serves only that page (spec 47.2).
  const statusPage = await services.db
    .selectFrom("status_page")
    .select("workspace_id")
    .where("hostname", "=", host)
    .executeTakeFirst();
  if (statusPage) {
    const message = STATUS_PAGE_TEXT.usedByStatusPage(host);
    throw new AppError("conflict", message, { fields: { hostname: message } });
  }
  // The installer's own console route serves a hostname chosen at install, so the routes made
  // here for one saved before go, unless links and servers may still use that one: a console that
  // moved by the migration steps keeps answering on its old name.
  const saved = await savedConsoleHostname(services);
  const movedFrom =
    host === services.domains.managementHostname &&
    saved !== null &&
    saved !== host &&
    (await consoleHostnameFixed(services, saved))
      ? saved
      : null;
  if (host === services.domains.managementHostname) {
    if (saved && saved !== host && !movedFrom) {
      await removeRoute(services, HOST_TARGET, CONSOLE_RUNNER_ROUTE);
      await removeRoute(services, HOST_TARGET, CONSOLE_ROUTE);
    }
  } else {
    // The console's own requests stay out of Analytics (spec 13.1, R3-26).
    await upsertRoute(services, HOST_TARGET, {
      key: CONSOLE_ROUTE,
      hostnames: [host],
      upstream: { host: "nearzero-control", port: 4321 },
      certificate: "letsencrypt",
      accessLog: false,
    });
    await upsertRoute(services, HOST_TARGET, {
      key: CONSOLE_RUNNER_ROUTE,
      hostnames: [host],
      path: "/api/v1/runner/",
      upstream: { host: "nearzero-control", port: 3000 },
      certificate: "letsencrypt",
      accessLog: false,
    });
  }
  for (const [key, value] of [
    ["console_hostname", movedFrom ?? host],
    ["console_acme_email", input.email],
  ] as const) {
    await services.db
      .insertInto("address_setting")
      .values({ key, value, updated_by: actor.personId })
      .onConflict((c) =>
        c.column("key").doUpdateSet({ value, updated_by: actor.personId, updated_at: new Date() }),
      )
      .execute();
  }
  // The record Nearzero made for the hostname before goes (spec 45.4)…
  if (current && current !== host) {
    await dropConsoleRecord(services, current).catch((error: unknown) =>
      services.log.warn("couldn't take the console's old DNS record out", { error }),
    );
  }
  // …and a zone of the instance administrators that covers the new address gets its record
  // (R3-12).
  const covering = await services.db
    .selectFrom("dns_zone")
    .select(["id", "name", "workspace_id"])
    .execute();
  for (const zone of covering.filter((item) => isWithin(host, item.name))) {
    const added = await consoleRecord(services, services.db, {
      id: zone.id,
      name: zone.name,
      workspaceId: zone.workspace_id,
    });
    if (added) await publishZones(services, [zone.id]).catch(() => {});
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "console.public-domain-configured",
    workspaceId: actor.workspace.id,
    details:
      current && current !== host ? { hostname: host, previous: current } : { hostname: host },
  });
  // The certificate email is the one every router uses for new certificates (spec 10.1); routers
  // connecting later get it when they connect.
  void pushCertificateContact(services).catch(() => {});
  const ip = await hostAddress(services);
  return {
    ...(await aboutAddress(services, actor, { fresh: true })),
    message: `Saved. Add the record ${host} A ${ip ?? "<this server's public IPv4>"}; HTTPS starts once it points here. ${PORTS_NOTE}`,
  };
}

/**
 * Settings → Domain's and onboarding's "Remove" (spec 45.4): forgets a hostname saved here that
 * never got HTTPS, so a typo can be fixed without the install guide's migration. Nothing builds
 * links to it, moves servers to it, gives it to new servers or tells Git providers about it before
 * the host's router holds a certificate for it, so once it does, or did, removing it is refused.
 * The record Nearzero made for it in a zone it manages goes; records people added stay, since the
 * same name can belong to something else.
 */
export async function removePublicDomain(services: ControlServices, actor: WorkspaceActor) {
  await actor.access.require("console-domain.configure");
  const host = await consoleHostname(services);
  if (!host) {
    throw new AppError("conflict", "The console has no hostname to remove. Connect one instead.");
  }
  if (host === services.domains.managementHostname) {
    throw new AppError(
      "conflict",
      `${host} was set when Nearzero was installed, so it can't be removed here. Run the install command again to change it.`,
    );
  }
  if (!(await removableHostname(services, host))) {
    throw new AppError(
      "conflict",
      `${host} already has HTTPS, so links, other servers and Git providers may use it. Moving off it needs the migration steps in the install guide.`,
    );
  }
  await removeRoute(services, HOST_TARGET, CONSOLE_RUNNER_ROUTE);
  await removeRoute(services, HOST_TARGET, CONSOLE_ROUTE);
  await services.db.deleteFrom("address_setting").where("key", "=", "console_hostname").execute();
  await dropConsoleRecord(services, host).catch((error: unknown) =>
    services.log.warn("couldn't take the console's old DNS record out", { error }),
  );
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "console.public-domain-removed",
    workspaceId: actor.workspace.id,
    details: { hostname: host },
  });
  return {
    ...(await aboutAddress(services, actor)),
    message: `Removed ${host}. Nearzero no longer answers there. If you added a DNS record for it, you can delete it.`,
  };
}

/** A console hostname that isn't fixed yet (see `consoleHostnameFixed`) can be changed or removed. */
async function removableHostname(services: ControlServices, hostname: string): Promise<boolean> {
  return !(await consoleHostnameFixed(services, hostname));
}
