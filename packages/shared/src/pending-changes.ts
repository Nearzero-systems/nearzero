/**
 * Saved changes that wait for a deploy (spec 32.27c): the groups each successful deploy of an
 * application or a database records (as fingerprints, never values), and the words the service
 * page, the Agent and the API use when what is saved now differs from what the running version
 * applied. Pure, so the console's browser code can use it.
 */

/** The groups a deploy records, in the order they are named. */
export const PENDING_GROUPS = [
  /** Runtime variables: the service's own and shared ones, after references. */
  "variables",
  /** The variables a build receives (applications that build). */
  "buildVariables",
  /** The source and build settings (applications). */
  "build",
  "ports",
  "mounts",
  /** The settings a database applies on deploy. */
  "database",
] as const;
export type PendingGroup = (typeof PENDING_GROUPS)[number];

/** What a Reload applies without rebuilding (30b R2-02): runtime variables, ports and mounts. */
export const RELOAD_GROUPS: readonly PendingGroup[] = ["variables", "ports", "mounts"];

/**
 * A service's changes waiting for a deploy, as its detail answers them: the groups that differ
 * (empty when nothing waits), and whether a Reload would apply all of them.
 */
export interface PendingChanges {
  groups: PendingGroup[];
  reloadApplies: boolean;
}

const WORDS: Record<PendingGroup, string> = {
  variables: "variables",
  buildVariables: "variables",
  build: "build settings",
  ports: "ports",
  mounts: "mounts",
  database: "database settings",
};

function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * "Variables changed since the last deploy. Redeploy to apply them." With more than one group:
 * "Variables and ports changed since the last deploy. …". Empty when nothing waits.
 */
export function pendingChangesText(groups: readonly PendingGroup[]): string {
  const words = [
    ...new Set(
      PENDING_GROUPS.filter((group) => groups.includes(group)).map((group) => WORDS[group]),
    ),
  ];
  if (words.length === 0) return "";
  const named = joinWords(words);
  return `${named.charAt(0).toUpperCase()}${named.slice(1)} changed since the last deploy. Redeploy to apply them.`;
}

/** Said beside the banner's Reload, when a Reload applies every change that waits. */
export const PENDING_RELOAD_TEXT = "Reload applies them without rebuilding.";

/** The header's main button, for screen readers, while changes wait. */
export const PENDING_REDEPLOY_LABEL = "Redeploy (changes waiting)";
