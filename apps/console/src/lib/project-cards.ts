import type {
  DeploymentPage,
  DeploymentQuery,
  DeploymentView,
  HostnameEntry,
  ProjectView,
} from "./data/index.ts";
import type { PillStatus } from "./projects.ts";
import { shortPastTime } from "./time.ts";

/**
 * What a project card and the Projects page's Production card show, from data the console
 * already loads: the workspace's newest deployments (GET /deployments) and its hostnames
 * (GET /domains/hostnames). No servers: a project's page never names one.
 */

/** A project card's pill: only while something builds or its last deploy failed. */
export interface ProjectState {
  status: PillStatus;
  label: "Building" | "Error";
}

export interface ProjectActivity {
  /** The project's newest deployment, if any is known. */
  latest: DeploymentView | null;
  state: ProjectState | null;
  /** The project's hostnames, the one to show first. */
  domains: string[];
}

/** How many of the newest deployments the page reads in one request. */
export const RECENT_PAGE_SIZE = 100;

/** Deployments grouped by project, newest first within each (the API's order is kept). */
export function byProject(deployments: readonly DeploymentView[]): Map<string, DeploymentView[]> {
  const groups = new Map<string, DeploymentView[]>();
  for (const item of deployments) {
    if (!item.project.id) continue;
    const list = groups.get(item.project.id);
    if (list) list.push(item);
    else groups.set(item.project.id, [item]);
  }
  for (const list of groups.values()) list.sort(newestFirst);
  return groups;
}

function newestFirst(a: DeploymentView, b: DeploymentView): number {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

/** Each service's newest deployment, newest first. */
export function newestPerService(deployments: readonly DeploymentView[]): DeploymentView[] {
  const seen = new Set<string>();
  const newest: DeploymentView[] = [];
  for (const item of [...deployments].sort(newestFirst)) {
    const key = item.service.id ?? `${item.project.id}/${item.environment.id}/${item.service.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    newest.push(item);
  }
  return newest;
}

/**
 * Building while any service's newest deployment is queued or building; else Error while any
 * service's newest one failed; else nothing (the card stays quiet when all is well).
 */
export function projectState(deployments: readonly DeploymentView[]): ProjectState | null {
  const newest = newestPerService(deployments);
  if (newest.some((item) => item.status === "building" || item.status === "queued")) {
    return { status: "run", label: "Building" };
  }
  if (newest.some((item) => item.status === "failed")) return { status: "fail", label: "Error" };
  return null;
}

/**
 * A project's hostnames: those of its production environments first, the ones people added
 * before automatic ones, then by name.
 */
export function projectDomains(
  hostnames: readonly HostnameEntry[],
  project: Pick<ProjectView, "id" | "environments">,
): string[] {
  const production = new Set(
    project.environments.filter((env) => env.isProduction).map((env) => env.id),
  );
  const rank = (entry: HostnameEntry) =>
    (entry.service && production.has(entry.service.environmentId) ? 0 : 2) +
    (entry.automatic ? 1 : 0);
  return hostnames
    .filter((entry) => entry.service?.projectId === project.id)
    .sort((a, b) => rank(a) - rank(b) || a.hostname.localeCompare(b.hostname))
    .map((entry) => entry.hostname)
    .filter((host, index, all) => all.indexOf(host) === index);
}

/**
 * Where a deployment's code came from, in a few words: "acme/shop" for a repository (its
 * address without the host and ".git"), "Image · nginx:alpine", "Upload · site.zip".
 */
export function sourceLabel(source: DeploymentView["source"]): string | null {
  const repository = source.repository?.trim();
  if (!repository) return null;
  if (source.type === "image") return `Image · ${repository}`;
  if (source.type === "upload") return `Upload · ${repository}`;
  return repositoryName(repository);
}

export function repositoryName(repository: string): string {
  const path = repository
    .replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?[^/]+\//i, "")
    .replace(/^[^@/\s]+@[^:/\s]+:/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  return path || repository;
}

/** "just now", "4m ago", "3h ago", "2d ago" (the compact times of cards and short lists). */
export function agoText(date: Date, now: Date = new Date()): string {
  const short = shortPastTime(date, now);
  return short === "just now" ? short : `${short} ago`;
}

/** The project's letter for its avatar. */
export function projectLetter(name: string): string {
  return (Array.from(name.trim())[0] ?? "?").toUpperCase();
}

export function activityFor(
  project: Pick<ProjectView, "id" | "environments">,
  deployments: ReadonlyMap<string, DeploymentView[]>,
  hostnames: readonly HostnameEntry[],
): ProjectActivity {
  const list = deployments.get(project.id) ?? [];
  return {
    latest: list[0] ?? null,
    state: projectState(list),
    domains: projectDomains(hostnames, project),
  };
}

/**
 * The newest deployments a project card needs: one page of the workspace's newest, then, only
 * when there are more than that page holds, a short search for each project it left out (the
 * API's search covers project names; the rows are kept only for that very project).
 */
export async function recentByProject(
  load: (query: DeploymentQuery) => Promise<DeploymentPage>,
  projects: readonly Pick<ProjectView, "id" | "name" | "serviceCount">[],
): Promise<{ newest: DeploymentView[]; byProject: Map<string, DeploymentView[]> }> {
  const first = await load({ pageSize: RECENT_PAGE_SIZE, page: 1 });
  const groups = byProject(first.deployments);
  if (first.total > first.deployments.length) {
    const missing = projects
      .filter((project) => project.serviceCount > 0 && !groups.has(project.id))
      .slice(0, 24);
    const found = await Promise.all(
      missing.map((project) =>
        load({ search: project.name, pageSize: 25, page: 1 })
          .then((page) => page.deployments.filter((item) => item.project.id === project.id))
          .catch(() => []),
      ),
    );
    for (const [index, project] of missing.entries()) {
      const rows = found[index] ?? [];
      if (rows.length > 0) groups.set(project.id, [...rows].sort(newestFirst));
    }
  }
  return { newest: first.deployments, byProject: groups };
}

/**
 * The Production card: each service's newest deployment in a production environment, newest
 * first, a few of them.
 */
export function productionDeployments(
  deployments: readonly DeploymentView[],
  projects: readonly Pick<ProjectView, "environments">[],
  limit = 5,
): DeploymentView[] {
  const production = new Set(
    projects.flatMap((project) =>
      project.environments.filter((env) => env.isProduction).map((env) => env.id),
    ),
  );
  return newestPerService(
    deployments.filter(
      (item) =>
        item.environment.id !== null &&
        production.has(item.environment.id) &&
        item.status !== "removed" &&
        item.status !== "cancelled",
    ),
  ).slice(0, limit);
}
