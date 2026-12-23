import {
  AppError,
  checkHostnameInput,
  checkStatusSlug,
  defaultStatusSlug,
  duplicateHostnameMessage,
  type PublicStatusPage,
  type PublicStatusService,
  SERVICE_KIND_LABELS,
  type ServiceKind,
  STATUS_DAYS,
  STATUS_LABEL_MAX,
  STATUS_PAGE_TEXT,
  STATUS_SERVICES_MAX,
  STATUS_TITLE_MAX,
  type StatusState,
  stateText,
  statusUptimeText,
  uptimePercent,
} from "@nearzero/shared";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { consoleHostnames, hostAddress, securedConsoleHostname } from "../domains/addresses.ts";
import {
  certificateValidUntil,
  hostCertificateUntil,
  loadSnapshots,
} from "../domains/certificates.ts";
import { dnsChecks } from "../domains/dns-check.ts";
import { reservedReason } from "../domains/hostnames.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { removeRoute, upsertRoute } from "../routing/routes.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";
import { checkTargets, checkText } from "./checks.ts";
import "./tables.ts";

/**
 * The status page's settings and its public view (spec 47): one page per workspace, its address
 * name and title, whether it's published, a domain of the workspace's own, and the services on
 * it in order. Owners and admins change it; anyone reads a published page.
 */

const DAY_MS = 24 * 60 * 60_000;
const PORTS_NOTE = "Ports 80 and 443 must be open on the Nearzero host for HTTPS.";

export type StatusDomainState = "ready" | "dns" | "https_pending";
const DOMAIN_LABELS: Record<StatusDomainState, string> = {
  ready: "Ready",
  dns: "Waiting for DNS",
  https_pending: "Getting a certificate",
};

/** The route that serves a workspace's own status domain on the Nearzero host. */
export function statusRouteKey(workspaceId: string): string {
  return `status-page-${workspaceId}`;
}

interface PageRow {
  workspace_id: string;
  slug: string;
  title: string;
  published: boolean;
  hostname: string | null;
}

async function pageRow(db: Db, workspaceId: string): Promise<PageRow | undefined> {
  return db
    .selectFrom("status_page")
    .select(["workspace_id", "slug", "title", "published", "hostname"])
    .where("workspace_id", "=", workspaceId)
    .executeTakeFirst();
}

/** The workspace's page, made with its first address name and title the first time. */
async function ensurePage(services: ControlServices, actor: WorkspaceActor): Promise<PageRow> {
  const found = await pageRow(services.db, actor.workspace.id);
  if (found) return found;
  const base = defaultStatusSlug(actor.workspace.slug);
  const title = actor.workspace.name.slice(0, STATUS_TITLE_MAX) || "Status";
  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = attempt === 0 ? "" : `-${attempt + 1}`;
    const slug = `${base.slice(0, 40 - suffix.length).replace(/-$/, "")}${suffix}`;
    const made = await services.db
      .insertInto("status_page")
      .values({ workspace_id: actor.workspace.id, slug, title, updated_by: actor.personId })
      .onConflict((conflict) => conflict.doNothing())
      .returning(["workspace_id", "slug", "title", "published", "hostname"])
      .executeTakeFirst();
    if (made) return made;
    const again = await pageRow(services.db, actor.workspace.id);
    if (again) return again;
  }
  throw new AppError("conflict", "Couldn't pick an address name for the status page. Try again.");
}

function nearzeroUrl(services: ControlServices, slug: string): string | null {
  const base = services.consoleUrl()?.replace(/\/+$/, "");
  return base ? `${base}/status/${slug}` : null;
}

async function domainState(
  services: ControlServices,
  hostname: string,
  fresh: boolean,
): Promise<{
  state: StatusDomainState;
  message: string | null;
  certificateExpires: string | null;
  checkedAt: string | null;
}> {
  const ip = await hostAddress(services);
  const check = await dnsChecks(services)
    .check(hostname, ip, fresh)
    .catch(() => null);
  if (check?.status !== "points_here") {
    return {
      state: "dns",
      message: check?.message ?? null,
      certificateExpires: null,
      checkedAt: check ? new Date(check.checkedAt).toISOString() : null,
    };
  }
  const until = await hostCertificateUntil(services, hostname, fresh);
  return {
    state: until === null ? "https_pending" : "ready",
    message: check.message ?? null,
    certificateExpires: until === null ? null : new Date(until).toISOString(),
    checkedAt: new Date(check.checkedAt).toISOString(),
  };
}

interface ServiceInfo {
  id: string;
  name: string;
  kind: ServiceKind;
  server_id: string | null;
  status: string;
  project_name: string;
  environment_name: string;
}

/** The workspace's services that can go on the page: apps, databases, Compose; no previews. */
async function workspaceServices(db: Db, workspaceId: string): Promise<ServiceInfo[]> {
  return (await db
    .selectFrom("service as s")
    .innerJoin("project as p", "p.id", "s.project_id")
    .innerJoin("environment as e", "e.id", "s.environment_id")
    .select([
      "s.id",
      "s.name",
      "s.kind",
      "s.server_id",
      "s.status",
      "p.name as project_name",
      "e.name as environment_name",
    ])
    .where("s.workspace_id", "=", workspaceId)
    .where("s.preview_of", "is", null)
    .where("s.deleting_run_id", "is", null)
    .orderBy("p.name")
    .orderBy("e.name")
    .orderBy("s.name")
    .execute()) as ServiceInfo[];
}

interface History {
  downtimes: Map<string, PublicStatusService["downtimes"]>;
  gaps: Map<string, PublicStatusService["gaps"]>;
}

async function history(db: Db, serviceIds: readonly string[], now: number): Promise<History> {
  const downtimes = new Map<string, PublicStatusService["downtimes"]>();
  const gaps = new Map<string, PublicStatusService["gaps"]>();
  if (serviceIds.length === 0) return { downtimes, gaps };
  const since = new Date(now - STATUS_DAYS * DAY_MS);
  const [downRows, gapRows] = await Promise.all([
    db
      .selectFrom("status_downtime")
      .select(["service_id", "started_at", "ended_at", "cause"])
      .where("service_id", "in", [...serviceIds])
      .where((eb) => eb.or([eb("ended_at", "is", null), eb("ended_at", ">=", since)]))
      .orderBy("started_at")
      .execute(),
    db
      .selectFrom("status_gap")
      .select(["service_id", "started_at", "ended_at"])
      .where("service_id", "in", [...serviceIds])
      .where((eb) => eb.or([eb("ended_at", "is", null), eb("ended_at", ">=", since)]))
      .orderBy("started_at")
      .execute(),
  ]);
  for (const row of downRows) {
    const list = downtimes.get(row.service_id) ?? [];
    list.push({
      from: row.started_at.getTime(),
      to: row.ended_at?.getTime() ?? null,
      cause: row.cause,
    });
    downtimes.set(row.service_id, list);
  }
  for (const row of gapRows) {
    const list = gaps.get(row.service_id) ?? [];
    list.push({ from: row.started_at.getTime(), to: row.ended_at?.getTime() ?? null });
    gaps.set(row.service_id, list);
  }
  return { downtimes, gaps };
}

interface OnPage {
  service_id: string;
  label: string | null;
  position: number;
  state: StatusState;
  cause: string | null;
  first_checked_at: Date | null;
  last_checked_at: Date | null;
}

async function onPage(db: Db, workspaceId: string): Promise<OnPage[]> {
  return db
    .selectFrom("status_page_service as sps")
    .innerJoin("service as s", "s.id", "sps.service_id")
    .select([
      "sps.service_id",
      "sps.label",
      "sps.position",
      "sps.state",
      "sps.cause",
      "sps.first_checked_at",
      "sps.last_checked_at",
    ])
    .where("sps.workspace_id", "=", workspaceId)
    .where("s.deleting_run_id", "is", null)
    .orderBy("sps.position")
    .execute();
}

/** Status page → settings (GET /status-page). */
export async function statusPageView(
  services: ControlServices,
  actor: WorkspaceActor,
  options: { fresh?: boolean } = {},
) {
  await actor.access.require("status-page.manage");
  const page = await ensurePage(services, actor);
  const [rows, all] = await Promise.all([
    onPage(services.db, actor.workspace.id),
    workspaceServices(services.db, actor.workspace.id),
  ]);
  const byId = new Map(all.map((service) => [service.id, service]));
  const now = Date.now();
  const { downtimes, gaps } = await history(
    services.db,
    rows.map((row) => row.service_id),
    now,
  );
  const targets = await checkTargets(
    services,
    rows.flatMap((row) => {
      const service = byId.get(row.service_id);
      return service
        ? [
            {
              id: service.id,
              kind: service.kind,
              server_id: service.server_id,
              status: service.status,
            },
          ]
        : [];
    }),
  );
  const domain = page.hostname
    ? await domainState(services, page.hostname, options.fresh === true)
    : null;
  const ip = await hostAddress(services);
  const onIds = new Set(rows.map((row) => row.service_id));
  const ownUrl = page.hostname && domain?.state === "ready" ? `https://${page.hostname}` : null;
  return {
    page: {
      title: page.title,
      slug: page.slug,
      published: page.published,
      /** Nearzero's address for it, and the part before the address name. */
      url: nearzeroUrl(services, page.slug),
      base: services.consoleUrl() ? `${services.consoleUrl()?.replace(/\/+$/, "")}/status/` : null,
      /** Where "Open status page" goes: its own domain once that has HTTPS. */
      openUrl: ownUrl ?? nearzeroUrl(services, page.slug),
    },
    domain: page.hostname
      ? {
          hostname: page.hostname,
          state: domain?.state ?? "dns",
          label: DOMAIN_LABELS[domain?.state ?? "dns"],
          message: domain?.message ?? null,
          record: { type: "A", name: page.hostname, value: ip },
          certificateExpires: domain?.certificateExpires ?? null,
          checkedAt: domain?.checkedAt ?? null,
          note: PORTS_NOTE,
        }
      : null,
    services: rows.flatMap((row) => {
      const service = byId.get(row.service_id);
      if (!service) return [];
      const history = {
        firstCheckedAt: row.first_checked_at?.getTime() ?? null,
        downtimes: downtimes.get(row.service_id) ?? [],
        gaps: gaps.get(row.service_id) ?? [],
      };
      const uptime = uptimePercent(history, now);
      return [
        {
          serviceId: service.id,
          name: service.name,
          label: row.label,
          kind: service.kind,
          kindLabel: SERVICE_KIND_LABELS[service.kind] ?? service.kind,
          projectName: service.project_name,
          environmentName: service.environment_name,
          checks: checkText(targets.get(service.id)),
          state: row.state,
          stateText:
            row.state === "nodata" && row.first_checked_at ? "No data" : stateText(row.state),
          cause: row.state === "down" ? row.cause : null,
          uptime,
          uptimeText: statusUptimeText(uptime),
          lastCheckedAt: row.last_checked_at?.toISOString() ?? null,
        },
      ];
    }),
    /** What "Add services" offers: the rest of the workspace's services. */
    available: all
      .filter((service) => !onIds.has(service.id))
      .map((service) => ({
        serviceId: service.id,
        name: service.name,
        kind: service.kind,
        kindLabel: SERVICE_KIND_LABELS[service.kind] ?? service.kind,
        projectName: service.project_name,
        environmentName: service.environment_name,
      })),
    portsNote: PORTS_NOTE,
  };
}

export type StatusPageView = Awaited<ReturnType<typeof statusPageView>>;

/** PUT /status-page: title, address name, published. */
export async function updateStatusPage(
  services: ControlServices,
  actor: WorkspaceActor,
  input: { title?: string | undefined; slug?: string | undefined; published?: boolean | undefined },
) {
  await actor.access.require("status-page.manage");
  const page = await ensurePage(services, actor);
  const fields: Record<string, string> = {};
  const changes: { title?: string; slug?: string; published?: boolean } = {};
  if (input.title !== undefined) {
    const title = input.title.trim().replace(/\s+/g, " ");
    if (title === "") fields.title = STATUS_PAGE_TEXT.titleRequired;
    else if (title.length > STATUS_TITLE_MAX) fields.title = STATUS_PAGE_TEXT.titleTooLong;
    else if (title !== page.title) changes.title = title;
  }
  if (input.slug !== undefined) {
    const checked = checkStatusSlug(input.slug);
    if (!checked.ok) fields.slug = STATUS_PAGE_TEXT.slugInvalid;
    else if (checked.slug !== page.slug) {
      const taken = await services.db
        .selectFrom("status_page")
        .select("workspace_id")
        .where("slug", "=", checked.slug)
        .where("workspace_id", "<>", actor.workspace.id)
        .executeTakeFirst();
      if (taken) fields.slug = STATUS_PAGE_TEXT.slugTaken(checked.slug);
      else changes.slug = checked.slug;
    }
  }
  const firstField = Object.values(fields)[0];
  if (firstField) throw new AppError("invalid_request", firstField, { fields });
  if (input.published !== undefined && input.published !== page.published) {
    changes.published = input.published;
  }
  let message: string = STATUS_PAGE_TEXT.saved;
  if (Object.keys(changes).length > 0) {
    try {
      await services.db
        .updateTable("status_page")
        .set({ ...changes, updated_by: actor.personId, updated_at: new Date() })
        .where("workspace_id", "=", actor.workspace.id)
        .execute();
    } catch (error) {
      // Two pages taking the same name at once: the second is told.
      if (changes.slug && /unique|duplicate/i.test(String(error))) {
        const text = STATUS_PAGE_TEXT.slugTaken(changes.slug);
        throw new AppError("conflict", text, { fields: { slug: text } });
      }
      throw error;
    }
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "status-page.changed",
      workspaceId: actor.workspace.id,
      details: changes,
    });
    if (changes.published === true) message = STATUS_PAGE_TEXT.published;
    if (changes.published === false) message = STATUS_PAGE_TEXT.unpublished;
  }
  return { ...(await statusPageView(services, actor)), message };
}

/**
 * PUT /status-page/services: the full ordered list. `known` is the services the page had when it
 * was opened, in any order: when they aren't what it has now, nothing changes, since a service
 * someone else added would leave the page with its history.
 */
export async function setStatusServices(
  services: ControlServices,
  actor: WorkspaceActor,
  list: readonly { serviceId: string; label?: string | null | undefined }[],
  known?: readonly string[],
) {
  await actor.access.require("status-page.manage");
  await ensurePage(services, actor);
  if (list.length > STATUS_SERVICES_MAX) {
    throw new AppError("invalid_request", STATUS_PAGE_TEXT.tooMany);
  }
  const ids = list.map((item) => item.serviceId);
  if (new Set(ids).size !== ids.length) {
    throw new AppError("invalid_request", "Each service can be on the status page once.");
  }
  const wanted = ids.filter((id) => /^[0-9a-f-]{36}$/.test(id));
  const found =
    wanted.length > 0
      ? await services.db
          .selectFrom("service")
          .select(["id", "preview_of", "deleting_run_id"])
          .where("workspace_id", "=", actor.workspace.id)
          .where("id", "in", wanted)
          .execute()
      : [];
  const byId = new Map(found.map((row) => [row.id, row]));
  for (const item of list) {
    const row = byId.get(item.serviceId);
    if (!row || row.deleting_run_id) {
      throw new AppError("invalid_request", STATUS_PAGE_TEXT.unknownService);
    }
    if (row.preview_of) throw new AppError("invalid_request", STATUS_PAGE_TEXT.previewRefused);
    const label = item.label?.trim().replace(/\s+/g, " ") ?? "";
    if (label.length > STATUS_LABEL_MAX) {
      throw new AppError("invalid_request", STATUS_PAGE_TEXT.labelTooLong, {
        fields: { label: STATUS_PAGE_TEXT.labelTooLong },
      });
    }
  }
  const before = await services.db
    .selectFrom("status_page_service")
    .select(["service_id", "label", "position"])
    .where("workspace_id", "=", actor.workspace.id)
    .orderBy("position")
    .execute();
  if (known) {
    // A service being deleted is still in the table but no longer on the page.
    const now = (await onPage(services.db, actor.workspace.id)).map((row) => row.service_id);
    const same = new Set(known).size === now.length && now.every((id) => known.includes(id));
    if (!same) throw new AppError("conflict", STATUS_PAGE_TEXT.servicesChanged);
  }
  await services.db.transaction().execute(async (trx) => {
    const keep = list.map((item) => item.serviceId);
    // Taking a service off drops its history there (47.3).
    let removal = trx
      .deleteFrom("status_page_service")
      .where("workspace_id", "=", actor.workspace.id);
    if (keep.length > 0) removal = removal.where("service_id", "not in", keep);
    await removal.execute();
    for (const [position, item] of list.entries()) {
      const label = item.label?.trim().replace(/\s+/g, " ") || null;
      await trx
        .insertInto("status_page_service")
        .values({
          service_id: item.serviceId,
          workspace_id: actor.workspace.id,
          label,
          position,
        })
        .onConflict((conflict) => conflict.column("service_id").doUpdateSet({ label, position }))
        .execute();
    }
  });
  const added = list.filter((item) => !before.some((row) => row.service_id === item.serviceId));
  const removed = before.filter((row) => !ids.includes(row.service_id));
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "status-page.services-changed",
    workspaceId: actor.workspace.id,
    details: {
      services: ids,
      ...(added.length > 0 ? { added: added.map((item) => item.serviceId) } : {}),
      ...(removed.length > 0 ? { removed: removed.map((row) => row.service_id) } : {}),
    },
  });
  return statusPageView(services, actor);
}

/** Why a hostname can't be the status page's own domain; null when it can. */
async function domainRefusal(
  services: ControlServices,
  workspaceId: string,
  host: string,
): Promise<string | null> {
  // The console's own hostnames: the ones set at install and under Settings → Domain, the one it
  // last had a certificate for, and the address it was installed at.
  const [consoleHosts, secured] = await Promise.all([
    consoleHostnames(services),
    securedConsoleHostname(services),
  ]);
  let installed: string | null = null;
  try {
    const url = services.consoleUrl();
    installed = url ? new URL(url).hostname.toLowerCase() : null;
  } catch {
    installed = null;
  }
  if (
    [...consoleHosts, secured, installed].some(
      (own) => own !== null && own !== undefined && own.toLowerCase() === host,
    )
  ) {
    return STATUS_PAGE_TEXT.consoleHost;
  }
  const [app, page] = await Promise.all([
    services.db.selectFrom("hostname").select("id").where("host", "=", host).executeTakeFirst(),
    services.db
      .selectFrom("status_page")
      .select("workspace_id")
      .where("hostname", "=", host)
      .where("workspace_id", "<>", workspaceId)
      .executeTakeFirst(),
  ]);
  if (app || page) return duplicateHostnameMessage(host);
  return reservedReason(services, host);
}

/** PUT /status-page/domain: a domain of the workspace's own, with HTTPS. */
export async function setStatusDomain(
  services: ControlServices,
  actor: WorkspaceActor,
  input: { hostname: string },
) {
  await actor.access.require("status-page.manage");
  const page = await ensurePage(services, actor);
  const checked = checkHostnameInput(input.hostname);
  if (!checked.ok) {
    throw new AppError("invalid_request", checked.message, {
      fields: { hostname: checked.message },
    });
  }
  const host = checked.hostname;
  if (host !== page.hostname) {
    const refusal = await domainRefusal(services, actor.workspace.id, host);
    if (refusal) throw new AppError("conflict", refusal, { fields: { hostname: refusal } });
    // Its route on the Nearzero host goes to the console, which serves only the page there. Its
    // requests stay out of Analytics.
    await upsertRoute(services, HOST_TARGET, {
      key: statusRouteKey(actor.workspace.id),
      hostnames: [host],
      upstream: { host: "nearzero-control", port: 4321 },
      certificate: "letsencrypt",
      accessLog: false,
    });
    await services.db
      .updateTable("status_page")
      .set({ hostname: host, updated_by: actor.personId, updated_at: new Date() })
      .where("workspace_id", "=", actor.workspace.id)
      .execute();
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "status-page.domain-changed",
      workspaceId: actor.workspace.id,
      details: page.hostname ? { hostname: host, previous: page.hostname } : { hostname: host },
    });
  }
  return {
    ...(await statusPageView(services, actor, { fresh: true })),
    message: STATUS_PAGE_TEXT.domainSaved(host),
  };
}

/**
 * A deleted workspace's status page leaves the host's router too, so its hostname is free again.
 * With the router offline, the route leaves the list and goes when the router next connects.
 */
export async function removeStatusRoute(
  services: ControlServices,
  workspaceId: string,
): Promise<void> {
  const key = statusRouteKey(workspaceId);
  try {
    await removeRoute(services, HOST_TARGET, key);
  } catch (error) {
    await services.db
      .deleteFrom("router_route")
      .where("target", "=", HOST_TARGET)
      .where("key", "=", key)
      .execute();
    services.log.warn("a deleted workspace's status page route waits for the router", {
      workspaceId,
      error,
    });
  }
}

/** DELETE /status-page/domain. The page stays at Nearzero's address. */
export async function removeStatusDomain(services: ControlServices, actor: WorkspaceActor) {
  await actor.access.require("status-page.manage");
  const page = await ensurePage(services, actor);
  if (!page.hostname) throw new AppError("conflict", STATUS_PAGE_TEXT.domainNone);
  await removeRoute(services, HOST_TARGET, statusRouteKey(actor.workspace.id));
  await services.db
    .updateTable("status_page")
    .set({ hostname: null, updated_by: actor.personId, updated_at: new Date() })
    .where("workspace_id", "=", actor.workspace.id)
    .execute();
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "status-page.domain-changed",
    workspaceId: actor.workspace.id,
    details: { hostname: null, previous: page.hostname },
  });
  return {
    ...(await statusPageView(services, actor)),
    message: STATUS_PAGE_TEXT.domainRemoved(page.hostname),
  };
}

/** POST /status-page/domain/check: asks DNS, and the host's router for its certificate, now. */
export async function checkStatusDomain(services: ControlServices, actor: WorkspaceActor) {
  await actor.access.require("status-page.manage");
  return statusPageView(services, actor, { fresh: true });
}

/**
 * The published page as visitors get it. `onOwnDomain`: asked for on the page's own domain, which
 * therefore works. Nothing here waits on DNS: the page is read most when something is down.
 */
async function publicView(
  services: ControlServices,
  page: PageRow,
  onOwnDomain = false,
): Promise<PublicStatusPage> {
  const rows = await onPage(services.db, page.workspace_id);
  const names = new Map(
    (rows.length > 0
      ? await services.db
          .selectFrom("service")
          .select(["id", "name"])
          .where(
            "id",
            "in",
            rows.map((row) => row.service_id),
          )
          .execute()
      : []
    ).map((row) => [row.id, row.name]),
  );
  const now = Date.now();
  const { downtimes, gaps } = await history(
    services.db,
    rows.map((row) => row.service_id),
    now,
  );
  const checkedAt = rows.reduce<number | null>((latest, row) => {
    const at = row.last_checked_at?.getTime() ?? null;
    return at !== null && (latest === null || at > latest) ? at : latest;
  }, null);
  let url = nearzeroUrl(services, page.slug);
  if (page.hostname) {
    const status = onOwnDomain
      ? null
      : (await loadSnapshots(services, [HOST_TARGET])).get(HOST_TARGET)?.status;
    if (onOwnDomain || certificateValidUntil(status, page.hostname, { uploads: false }) !== null) {
      url = `https://${page.hostname}`;
    }
  }
  return {
    title: page.title,
    slug: page.slug,
    checkedAt,
    url,
    services: rows.map((row) => ({
      name: row.label ?? names.get(row.service_id) ?? "Service",
      state: row.state,
      cause: row.state === "down" ? row.cause : null,
      firstCheckedAt: row.first_checked_at?.getTime() ?? null,
      downtimes: downtimes.get(row.service_id) ?? [],
      gaps: gaps.get(row.service_id) ?? [],
    })),
  };
}

/** GET /public/status/:name: a published page by its address name; null otherwise. */
export async function publicStatusBySlug(
  services: ControlServices,
  slug: string,
): Promise<PublicStatusPage | null> {
  const checked = checkStatusSlug(slug);
  if (!checked.ok) return null;
  const page = await services.db
    .selectFrom("status_page")
    .select(["workspace_id", "slug", "title", "published", "hostname"])
    .where("slug", "=", checked.slug)
    .executeTakeFirst();
  return page?.published ? publicView(services, page) : null;
}

/**
 * GET /public/status-by-host/:host: whether the host is a status page's own domain, and the page
 * when it's published. The console serves only the page on such a host, published or not.
 */
export async function publicStatusByHost(
  services: ControlServices,
  host: string,
): Promise<{ statusDomain: boolean; page: PublicStatusPage | null }> {
  const name = host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!/^[a-z0-9.-]{1,253}$/.test(name)) return { statusDomain: false, page: null };
  const page = await services.db
    .selectFrom("status_page")
    .select(["workspace_id", "slug", "title", "published", "hostname"])
    .where("hostname", "=", name)
    .executeTakeFirst();
  if (!page) return { statusDomain: false, page: null };
  return {
    statusDomain: true,
    page: page.published ? await publicView(services, page, true) : null,
  };
}
