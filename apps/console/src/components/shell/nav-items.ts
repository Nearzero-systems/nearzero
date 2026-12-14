import type { IconName } from "../../lib/icons.ts";
import { agentPath, dashboardPath, projectsPath } from "../../lib/routes.ts";
import { SHOW_UNFINISHED } from "../../lib/unfinished.ts";

export type NavKey =
  | "agent"
  | "projects"
  | "deployments"
  | "tasks"
  | "analytics"
  | "servers"
  | "domains"
  | "firewall"
  | "settings"
  | "profile";

export interface NavLink {
  key: NavKey;
  label: string;
  icon: IconName;
  href: string;
}

/**
 * Which items have something in them for the person (GET /workspace's `can`); an item left out
 * is shown, except Analytics, which needs saying.
 */
export interface NavShown {
  analytics: boolean;
  tasks?: boolean;
  projects?: boolean;
  deployments?: boolean;
  servers?: boolean;
  domains?: boolean;
}

/**
 * The sidebar's order (spec 21.6, 21.10): no Documentation or Support links here; they are in
 * the user menu. Items the person can't use, or with nothing in them for them, are left out
 * (spec 32.13); their pages answer the standard no-access page.
 */
export function navGroups(workspace: string, options: NavShown) {
  const main: NavLink[] = [
    { key: "agent", label: "Agent", icon: "agent", href: agentPath(workspace) },
  ];
  if (options.projects !== false) {
    main.push({
      key: "projects",
      label: "Projects",
      icon: "projects",
      href: projectsPath(workspace),
    });
  }
  if (options.deployments !== false) {
    main.push({
      key: "deployments",
      label: "Deployments",
      icon: "deployments",
      href: dashboardPath(workspace, "deployments"),
    });
  }
  // Only for people with somewhere to run a task (spec 12.1, 24 G8, R3-31).
  if (options.tasks !== false) {
    main.push({
      key: "tasks",
      label: "Tasks",
      icon: "tasks",
      href: dashboardPath(workspace, "tasks"),
    });
  }
  if (options.analytics) {
    main.push({
      key: "analytics",
      label: "Analytics",
      icon: "analytics",
      href: dashboardPath(workspace, "analytics"),
    });
  }
  const infrastructure: NavLink[] = [];
  if (options.servers !== false) {
    infrastructure.push({
      key: "servers",
      label: "Servers",
      icon: "servers",
      href: dashboardPath(workspace, "servers"),
    });
  }
  if (options.domains !== false) {
    infrastructure.push({
      key: "domains",
      label: "Domains",
      icon: "domains",
      href: dashboardPath(workspace, "domains"),
    });
  }
  // Each server's router checks its own requests, so Firewall is for the people who see Servers.
  // Development servers only until its rules reach the routers (lib/unfinished.ts).
  if (options.servers !== false && SHOW_UNFINISHED) {
    infrastructure.push({
      key: "firewall",
      label: "Firewall",
      icon: "shield",
      href: dashboardPath(workspace, "firewall"),
    });
  }
  return { main, infrastructure };
}
