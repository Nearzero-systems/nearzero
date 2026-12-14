import type { FirewallView } from "@nearzero/shared";
import type { AstroGlobal } from "astro";
import { isApiError } from "./api-error.ts";
import { connectionOf } from "./control-api.ts";
import type { HostnameEntry } from "./data/index.ts";
import {
  FIREWALL_RANGES,
  type FirewallRange,
  type FirewallState,
  firewallState,
} from "./firewall.ts";
import { type DashboardContext, dashboardContext } from "./page.ts";
import { type FirewallSection, firewallPath } from "./routes.ts";

/**
 * What every Firewall page loads (Infrastructure → Firewall): who may see it (the people who see
 * Servers), the servers on the switcher (the Nearzero host for instance administrators, as on
 * Settings → Router files, then the workspace's servers), the chosen one (?server=), the domains
 * its router serves, and its firewall (lib/firewall.ts). `?sample` adds sample data, in a
 * development build only.
 *
 * Hostnames come from this workspace only (the API has no list across workspaces), so on the
 * Nearzero host, whose router serves every workspace's apps, the list is this workspace's share:
 * `domainsInWorkspace` says so, and the pages name it that way. Other workspaces' names are never
 * fetched or shown.
 */

export interface FirewallServer {
  id: string;
  name: string;
  /** The address its router answers on, when known. */
  address: string | null;
  host: boolean;
}

export interface FirewallPage {
  ctx: DashboardContext;
  section: FirewallSection;
  allowed: boolean;
  servers: FirewallServer[];
  server: FirewallServer | null;
  state: FirewallState | null;
  /** The hostnames the chosen server's router serves, as far as this workspace has them. */
  domains: string[];
  /** True on the Nearzero host: its router serves other workspaces' apps too, not listed here. */
  domainsInWorkspace: boolean;
  /** Hostnames on the chosen server whose DNS points through a known proxy. */
  proxied: { hostname: string; by: string }[];
  sample: boolean;
  range: FirewallRange;
  viewerAddress: string;
  consoleHost: string;
  /** An address on the Firewall pages that keeps the server (and the sample). */
  href: (section: FirewallSection, extra?: Record<string, string | undefined>) => string;
}

export async function firewallPage(
  astro: AstroGlobal,
  section: FirewallSection,
): Promise<FirewallPage | Response> {
  const ctx = await dashboardContext(astro);
  if (ctx instanceof Response) return ctx;
  const allowed = ctx.access.can.servers;
  if (!allowed) astro.response.status = 403;
  const params = astro.url.searchParams;
  // Development only: production builds drop this branch and the sample module with it.
  let demo: typeof import("./firewall-sample.ts") | null = null;
  if (import.meta.env.DEV && params.has("sample")) demo = await import("./firewall-sample.ts");
  const sample = demo !== null;

  const servers: FirewallServer[] = [];
  let hostnames: HostnameEntry[] = [];
  if (allowed) {
    if (ctx.access.isInstanceAdmin) {
      servers.push({ id: "host", name: "Nearzero host", address: null, host: true });
    }
    const [listed, named] = await Promise.all([
      ctx.data.servers({}).catch((error: unknown) => error),
      ctx.access.can.domains ? ctx.data.hostnames({}).catch(() => null) : Promise.resolve(null),
    ]);
    if (isApiError(listed) && listed.code === "control_unreachable") {
      return astro.rewrite("/unavailable");
    }
    if (Array.isArray(listed)) {
      for (const server of listed) {
        servers.push({
          id: server.id,
          name: server.name,
          address: server.publicIPv4 ?? server.address,
          host: false,
        });
      }
    } else if (!isApiError(listed)) {
      throw listed;
    }
    hostnames = named?.hostnames ?? [];
  }

  const server = servers.find((item) => item.id === params.get("server")) ?? servers[0] ?? null;
  const range = (FIREWALL_RANGES.find((item) => item.value === params.get("range"))?.value ??
    "24h") as FirewallRange;
  const onServer = hostnames.filter(
    (entry) => server && (entry.target.id === server.id || (server.host && entry.target.host)),
  );
  if (server?.host === false && !server.address) {
    server.address = onServer.find((entry) => entry.target.address)?.target.address ?? null;
  }
  const own = [...new Set(onServer.map((entry) => entry.hostname))];
  const index = server ? servers.indexOf(server) : 0;
  const domains = own.length > 0 || !demo ? own : demo.sampleDomains(index);
  const proxied = onServer.flatMap((entry) =>
    entry.dns.proxiedBy ? [{ hostname: entry.hostname, by: entry.dns.proxiedBy }] : [],
  );

  let viewerAddress = "";
  try {
    viewerAddress = connectionOf(astro.request, astro.clientAddress).clientAddress;
  } catch {
    viewerAddress = "";
  }

  // The chosen server's firewall from the API (spec 37.2); the sample has its own.
  let view: FirewallView | null = null;
  if (server && !demo) {
    try {
      view = await ctx.data.firewall(server.id);
    } catch (error) {
      if (isApiError(error) && error.code === "control_unreachable") {
        return astro.rewrite("/unavailable");
      }
      throw error;
    }
  }

  const keep = {
    server: server && server.id !== servers[0]?.id ? server.id : undefined,
    sample: sample ? "1" : undefined,
  };
  return {
    ctx,
    section,
    allowed,
    servers,
    server,
    state: server
      ? demo
        ? demo.sampleState(server.id, { range, servers })
        : view
          ? firewallState(server.id, view)
          : null
      : null,
    domains,
    domainsInWorkspace: server?.host === true,
    proxied,
    sample,
    range,
    viewerAddress: sample ? "198.51.100.24" : viewerAddress,
    consoleHost: sample ? "console.acme.dev" : astro.url.hostname,
    href: (target, extra = {}) => firewallPath(ctx.workspace.slug, target, { ...keep, ...extra }),
  };
}
