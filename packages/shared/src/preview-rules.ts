import { capSlug, slugify } from "./slugs.ts";

/**
 * Pull request previews (spec 33.1, 42): the words and pure rules the control plane, the console
 * and the Agent share. A preview runs as a service of its own linked to its app; these settings
 * live on the app, under `settings.previews`.
 */

export const PREVIEW_LIMIT_MIN = 1;
export const PREVIEW_LIMIT_MAX = 10;
export const PREVIEW_LIMIT_DEFAULT = 3;
export const PREVIEW_BASE_BRANCHES_MAX = 10;
export const PREVIEW_NOT_SHARED_MAX = 200;

export interface PreviewSettings {
  enabled: boolean;
  /** The branches a pull request must target to get a preview; empty means the app's branch. */
  baseBranches: string[];
  /** Most previews open at once, 1–10. */
  limit: number;
  /** Pull requests from forks are built too. Off by default: they run with the app's variables. */
  forks: boolean;
  /** Variables (by name) a preview never gets, the app's own or the environment's shared ones. */
  notShared: string[];
}

export const DEFAULT_PREVIEW_SETTINGS: PreviewSettings = {
  enabled: false,
  baseBranches: [],
  limit: PREVIEW_LIMIT_DEFAULT,
  forks: false,
  notShared: [],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function names(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (name === "" || name.length > 255 || out.includes(name)) continue;
    out.push(name);
    if (out.length === max) break;
  }
  return out;
}

/** An app's saved preview settings, with anything missing or out of range at its default. */
export function readPreviewSettings(value: unknown): PreviewSettings {
  if (!isObject(value)) return { ...DEFAULT_PREVIEW_SETTINGS };
  const limit =
    typeof value.limit === "number" && Number.isFinite(value.limit)
      ? Math.min(PREVIEW_LIMIT_MAX, Math.max(PREVIEW_LIMIT_MIN, Math.round(value.limit)))
      : PREVIEW_LIMIT_DEFAULT;
  return {
    enabled: value.enabled === true,
    baseBranches: names(value.baseBranches, PREVIEW_BASE_BRANCHES_MAX),
    limit,
    forks: value.forks === true,
    notShared: names(value.notShared, PREVIEW_NOT_SHARED_MAX),
  };
}

/** The branches whose pull requests get a preview: the chosen ones, else the app's own branch. */
export function previewBases(settings: PreviewSettings, appBranch: string): string[] {
  return settings.baseBranches.length > 0 ? settings.baseBranches : [appBranch];
}

export const PREVIEW_STATES = [
  "waiting",
  "building",
  "ready",
  "failed",
  "not_built",
  "removed",
] as const;
export type PreviewState = (typeof PREVIEW_STATES)[number];

/** As the pull request's comment and the console say each state. */
export const PREVIEW_STATE_LABELS: Record<PreviewState, string> = {
  waiting: "Waiting",
  building: "Building",
  ready: "Ready",
  failed: "Failed",
  not_built: "Not built",
  removed: "Removed",
};

export const PREVIEW_FORK_NOT_BUILT = "Not built: pull request from a fork.";

/** Bitbucket keeps a fork's commits in the fork, which the app's connection can't fetch. */
export const PREVIEW_FORK_UNREACHABLE =
  "Not built: Bitbucket keeps a fork's commits in the fork, where Nearzero can't fetch them.";

export function previewLimitNote(limit: number): string {
  return `No preview: this app already has ${limit} open ${limit === 1 ? "preview" : "previews"}.`;
}

/** A preview a person removed: the pull request stays open, and a push or Redeploy brings it back. */
export const PREVIEW_REMOVED_BY_PERSON =
  "Removed in Nearzero. A push to the pull request deploys it again.";

export const PREVIEW_NO_ADDRESS =
  "No address: this app's server has no automatic hostname, because Nearzero has no platform domain. The preview runs, but nothing routes to it.";

export const PREVIEWS_NEED_PROVIDER =
  "Previews work for apps that build from a repository through a connected GitHub, GitLab, Bitbucket or Gitea account.";

/**
 * The first label of a preview's address (spec 33.1): `pr-42-web` for pull request 42 of `web`,
 * under the server's automatic hostname. At most 63 characters.
 */
export function previewLabel(number: number, appName: string): string {
  const prefix = `pr-${number}-`;
  const slug = slugify(appName) || "app";
  return `${prefix}${capSlug(slug, 63 - prefix.length)}`;
}

/** "Preview #42", as the Deployments page says a preview's deployment. */
export function previewTriggerLabel(number: number | null): string {
  return number === null ? "Preview" : `Preview #${number}`;
}
