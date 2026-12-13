import type { DeploymentPage, DeploymentQuery, DeploymentView, ProjectView } from "./data/index.ts";
import type { PillStatus } from "./projects.ts";
import { shortPastTime } from "./time.ts";

/**
 * What a project card and the Projects page's Production card show, from the workspace's
 * newest deployments (GET /deployments). A project is a set of services, so its card names no
 * domain, repository or server of its own: only its name, its service count and a pill.
 */

/** A project card's pill: only while something builds or its last deploy failed. */
export interface ProjectState {
  status: PillStatus;
  label: "Building" | "Error";
}

export interface ProjectActivity {
  state: ProjectState | null;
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
  project: Pick<ProjectView, "id">,
  deployments: ReadonlyMap<string, DeploymentView[]>,
): ProjectActivity {
  return { state: projectState(deployments.get(project.id) ?? []) };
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
