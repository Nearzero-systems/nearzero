import type { DeploymentView, ProjectView } from "./data/index.ts";
import { shortPastTime } from "./time.ts";

/**
 * The Projects page's helpers. A project is a set of services, so its card shows only its name
 * and service count; the Production card beside the cards lists the newest production
 * deployments (GET /deployments). No servers: a project's page never names one.
 */

/** How many of the newest deployments the page reads for the Production card. */
export const RECENT_PAGE_SIZE = 100;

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

/** "just now", "4m ago", "3h ago", "2d ago" (the compact times of cards and short lists). */
export function agoText(date: Date, now: Date = new Date()): string {
  const short = shortPastTime(date, now);
  return short === "just now" ? short : `${short} ago`;
}

/** The project's letter for its avatar. */
export function projectLetter(name: string): string {
  return (Array.from(name.trim())[0] ?? "?").toUpperCase();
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
