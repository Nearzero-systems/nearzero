import type { DeploymentPage, DeploymentQuery } from "./data/operations-types.ts";

/**
 * The Deployments page's address and filters (spec 11.1): search, project, environment, status,
 * type, page size (10, 25, 50 by default, or 100) and the page, read from and written to the
 * address so a filtered view can be shared.
 */

export const PAGE_SIZES = [10, 25, 50, 100] as const;
export const DEFAULT_PAGE_SIZE = 50;

export const TYPE_FILTERS = [
  { value: "all", label: "All types" },
  { value: "application", label: "Application" },
  { value: "compose", label: "Compose" },
  { value: "database", label: "Database" },
] as const;

const STATUSES = [
  "all",
  "queued",
  "building",
  "active",
  "previous",
  "not_running",
  "failed",
  "cancelled",
  "removed",
];

/** The page's view: the API's query plus the project (its id) and environment (its name). */
export interface DeploymentsView extends DeploymentQuery {
  project?: string;
  environment?: string;
}

const ID = /^[A-Za-z0-9_-]{1,100}$/;

export function deploymentsQuery(params: URLSearchParams): DeploymentsView {
  const search = (params.get("q") ?? "").trim().slice(0, 200);
  const status = params.get("status") ?? "all";
  const type = params.get("type") ?? "all";
  const size = Number(params.get("pageSize"));
  const page = Number(params.get("page"));
  const project = (params.get("project") ?? "").trim();
  const environment = (params.get("environment") ?? "").trim().slice(0, 100);
  return {
    search: search || undefined,
    status: STATUSES.includes(status) ? status : "all",
    type: TYPE_FILTERS.some((item) => item.value === type) ? type : "all",
    pageSize: (PAGE_SIZES as readonly number[]).includes(size) ? size : DEFAULT_PAGE_SIZE,
    page: Number.isInteger(page) && page >= 1 ? page : 1,
    ...(ID.test(project) ? { project } : {}),
    ...(environment && environment !== "all" ? { environment } : {}),
  };
}

/** The address of another page of the same view; filters at their defaults stay out. */
export function pageHref(base: string, query: DeploymentsView, page: number): string {
  const params = new URLSearchParams();
  if (query.search) params.set("q", query.search);
  if (query.project) params.set("project", query.project);
  if (query.environment) params.set("environment", query.environment);
  if (query.status && query.status !== "all") params.set("status", query.status);
  if (query.type && query.type !== "all") params.set("type", query.type);
  if (query.pageSize && query.pageSize !== DEFAULT_PAGE_SIZE)
    params.set("pageSize", String(query.pageSize));
  if (page > 1) params.set("page", String(page));
  const text = params.toString();
  return text ? `${base}?${text}` : base;
}

/** How many of the newest matching deployments a project or environment filter looks through. */
export const SCAN_LIMIT = 500;
const SCAN_PAGE_SIZE = 100;

export interface DeploymentsResult extends DeploymentPage {
  /** A project or environment filter stopped at SCAN_LIMIT deployments; older ones aren't shown. */
  capped: boolean;
}

/**
 * One page of the view. The API filters by search, status and type; a project or environment
 * filter reads the newest matching deployments (up to SCAN_LIMIT) and keeps those of that very
 * project (by id) and environment (by the name the row shows), then pages them here. With no
 * search, an environment filter asks with its name as the search (the API searches the name each
 * deployment was recorded with); a project's name is never used, since a renamed project's older
 * deployments keep the name they had.
 */
export async function loadDeployments(
  load: (query: DeploymentQuery) => Promise<DeploymentPage>,
  view: DeploymentsView,
): Promise<DeploymentsResult> {
  const { project, environment, ...query } = view;
  if (!project && !environment) return { ...(await load(query)), capped: false };
  const search = query.search ?? environment;
  const keep = (item: DeploymentPage["deployments"][number]) =>
    (!project || item.project.id === project) &&
    (!environment || item.environment.name === environment);
  const rows: DeploymentPage["deployments"] = [];
  let capped = false;
  for (let page = 1; page * SCAN_PAGE_SIZE <= SCAN_LIMIT; page++) {
    const part = await load({
      search,
      status: query.status,
      type: query.type,
      pageSize: SCAN_PAGE_SIZE,
      page,
    });
    rows.push(...part.deployments.filter(keep));
    if (page * SCAN_PAGE_SIZE >= part.total) break;
    if ((page + 1) * SCAN_PAGE_SIZE > SCAN_LIMIT) capped = true;
  }
  const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const at = Math.min(query.page ?? 1, pages);
  return {
    deployments: rows.slice((at - 1) * pageSize, at * pageSize),
    total: rows.length,
    page: at,
    pageSize,
    capped,
  };
}

/** The footer's count: "12 total" when it all fits, else "51–100 of 214" (or "11 of 11"). */
export function countText(
  page: Pick<DeploymentPage, "total" | "page" | "pageSize">,
  shown: number,
): string {
  if (shown >= page.total) return `${page.total} total`;
  const from = (page.page - 1) * page.pageSize + 1;
  const to = from + shown - 1;
  return `${to > from ? `${from}–${to}` : from} of ${page.total}`;
}

/** The environment filter's choices: every environment name the person's projects use. */
export function environmentChoices(
  projects: readonly { environments: readonly { name: string; isProduction: boolean }[] }[],
): string[] {
  const names = new Map<string, boolean>();
  for (const project of projects) {
    for (const env of project.environments) {
      names.set(env.name, (names.get(env.name) ?? false) || env.isProduction);
    }
  }
  return [...names]
    .sort(([a, aProd], [b, bProd]) => Number(bProd) - Number(aProd) || a.localeCompare(b))
    .map(([name]) => name);
}
