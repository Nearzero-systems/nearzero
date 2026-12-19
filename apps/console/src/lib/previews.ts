import type { PreviewsResponse, PreviewView } from "@nearzero/shared";
import {
  DEFAULT_PREVIEW_SETTINGS,
  PREVIEW_REMOVED_BY_PERSON,
  PREVIEW_STATE_LABELS,
  type PreviewState,
  previewLimitNote,
} from "@nearzero/shared/browser";
import type { ConsoleData, ServiceDetail } from "./data/index.ts";
import { sourceFacts } from "./git-providers.ts";
import type { PillStatus } from "./projects.ts";
import { servicePath } from "./routes.ts";
import { appSource, mountRows } from "./runtime-rules.ts";
import type { Screenshot } from "./screenshots.ts";
import { shortPastTime } from "./time.ts";

/**
 * Pull request previews (spec 33.1): an application built from a connected Git repository gets,
 * with previews on, its own deploy for each open pull request to its base branches, at its own
 * address under the server's hostname, with the app's variables but none of its data, removed
 * when the pull request closes. The control plane's GET /services/:id/previews is the truth.
 *
 * To look at the populated pages while building them, `?sample` on a development server (never in
 * a production build) shows the sample below: example.com addresses only.
 */

/** A pull request's preview, with its site's screenshot once the control plane gives one (spec 43). */
export type Preview = PreviewView & { screenshot?: Screenshot | null };

export const PREVIEW_STATUS: Record<PreviewState, { label: string; pill: PillStatus }> = {
  ready: { label: PREVIEW_STATE_LABELS.ready, pill: "ok" },
  building: { label: PREVIEW_STATE_LABELS.building, pill: "run" },
  failed: { label: PREVIEW_STATE_LABELS.failed, pill: "fail" },
  waiting: { label: PREVIEW_STATE_LABELS.waiting, pill: "idle" },
  not_built: { label: PREVIEW_STATE_LABELS.not_built, pill: "idle" },
  removed: { label: PREVIEW_STATE_LABELS.removed, pill: "idle" },
};

export interface PreviewsView extends PreviewsResponse {
  /** The base branches in effect: the ones chosen, else the app's own. */
  branches: string[];
  /** Sample data on a development server (?sample). */
  sample: boolean;
}

/**
 * Whether Redeploy is offered: as the API takes it (it answers 409 otherwise). Previews on and
 * possible for the app; an open pull request whose preview was built (not waiting, not a fork
 * left unbuilt); and, once removed, only one a person removed, to a base branch that still gets
 * previews. One the settings or a change of repository took down comes back by itself or not at
 * all.
 */
export function canRedeployPreview(view: PreviewsView, preview: PreviewView): boolean {
  if (!view.canManage || !view.available || !view.settings.enabled) return false;
  if (preview.closedAt !== null) return false;
  if (preview.state === "waiting" || preview.state === "not_built") return false;
  if (preview.state !== "removed") return true;
  return (
    preview.note === PREVIEW_REMOVED_BY_PERSON &&
    view.branches.includes(preview.baseBranch) &&
    (!preview.fromFork || view.settings.forks)
  );
}

/** The branch an application builds from Git, or null when it doesn't build from a repository. */
export function previewBranch(service: Pick<ServiceDetail, "kind" | "settings">): string | null {
  if (service.kind !== "application") return null;
  const facts = sourceFacts(service);
  if (facts) return facts.repository ? (facts.branch ?? "main") : null;
  const source = appSource(service.settings);
  return source.type === "git" && source.url ? (source.branch ?? "main") : null;
}

/**
 * The Previews tab is for applications that build from a Git repository; one from a Git URL
 * without a connected account sees why it can't have them (the API's `reason`).
 */
export function hasPreviews(service: Pick<ServiceDetail, "kind" | "settings">): boolean {
  return previewBranch(service) !== null;
}

/** `?sample` on a development server; always false in a production build. */
export function wantsSample(url: URL): boolean {
  return import.meta.env.DEV && url.searchParams.has("sample");
}

function withBranches(response: PreviewsResponse, sample: boolean): PreviewsView {
  const own = response.appBranch ?? "main";
  return {
    ...response,
    branches: response.settings.baseBranches.length > 0 ? response.settings.baseBranches : [own],
    sample,
  };
}

/** An application's previews, from the control plane (or the development sample). */
export async function loadPreviews(
  data: Pick<ConsoleData, "previews">,
  service: ServiceDetail,
  url: URL,
  /** A preview's own page: its pull request, however long ago it closed. */
  number?: number,
): Promise<PreviewsView> {
  // Spelled out (not wantsSample) so a production build drops the sample entirely.
  if (import.meta.env.DEV && url.searchParams.has("sample")) {
    return withBranches(sampleView(service, url.searchParams.get("sample") === "off"), true);
  }
  // Unreadable (the control plane busy or down): the tab says so instead of standing empty.
  const response = await data.previews(service.id, number).catch(() => null);
  if (response) return withBranches(response, false);
  return withBranches(
    {
      settings: { ...DEFAULT_PREVIEW_SETTINGS },
      appBranch: previewBranch(service),
      available: false,
      reason: "Previews of this app can't be read right now.",
      canManage: false,
      notice: null,
      open: [],
      closed: [],
    },
    false,
  );
}

/** The previews taking a slot: open ones with a deploy of their own. */
export function usedSlots(view: Pick<PreviewsView, "open">): number {
  return view.open.filter((item) => item.serviceId !== null).length;
}

/** "main", "main and release", "main, release and next". */
export function branchList(branches: readonly string[]): string {
  if (branches.length <= 1) return branches[0] ?? "main";
  return `${branches.slice(0, -1).join(", ")} and ${branches.at(-1)}`;
}

export function previewPath(
  workspace: string,
  service: Pick<ServiceDetail, "id" | "projectId" | "environmentId">,
  number: number,
  sample = false,
): string {
  const tab = servicePath(
    workspace,
    service.projectId,
    service.environmentId,
    service.id,
    "previews",
  );
  return `${tab}/${number}${sample ? "?sample" : ""}`;
}

/** "3m ago". */
export function agoLabel(date: Date, now: Date = new Date()): string {
  const short = shortPastTime(date, now);
  return short === "just now" ? short : `${short} ago`;
}

/** What a preview's card says under its status, in a sentence; null when the address says it. */
export function previewLine(preview: Preview, limit: number): string | null {
  switch (preview.state) {
    case "ready":
      return null;
    case "building":
      return `Deploying commit ${preview.commit.slice(0, 7)}.`;
    case "failed":
      return preview.note ?? "The deploy didn't finish.";
    case "waiting": {
      // Waiting for a free slot, or for its previous preview to be removed (its note says so).
      const note = preview.note ?? previewLimitNote(limit);
      return note.startsWith("No preview:") ? `${note} It builds when another closes.` : note;
    }
    case "not_built":
    case "removed":
      return preview.note;
  }
}

/** The address answers: the preview is Ready. */
export function isLive(preview: Preview): boolean {
  return preview.state === "ready" && preview.hostname !== null;
}

// ---------- The development sample (?sample) ----------

function sampleView(service: ServiceDetail, off: boolean): PreviewsResponse {
  const now = Date.now();
  const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
  const host = (number: number) => `pr-${number}-${service.name}.apps.example.com`;
  const base = previewBranch(service) ?? "main";
  const preview = (item: Partial<Preview> & Pick<Preview, "number" | "title" | "state">) => ({
    note: null,
    headBranch: `feature-${item.number}`,
    baseBranch: base,
    commit: "e7a3c0e9d1f24b6a8c0d2e4f6a8b0c2d4e6f8a0b",
    author: "maya",
    url: `https://github.example.com/acme/web/pull/${item.number}`,
    fromFork: false,
    hostname: host(item.number),
    serviceId: `sample-${item.number}`,
    openedAt: ago(600),
    updatedAt: ago(120),
    closedAt: null,
    place: null,
    lastDeployment: null,
    ...item,
  });
  const open: Preview[] = [
    preview({
      number: 42,
      title: "Checkout: Apple Pay button",
      state: "ready",
      headBranch: "feat/apple-pay",
      screenshot: { takenAt: ago(100), width: 1280, height: 800 },
      lastDeployment: {
        id: "sample-d42",
        status: "active",
        createdAt: ago(180),
        startedAt: ago(178),
        finishedAt: ago(106),
        error: null,
      },
    }),
    preview({
      number: 41,
      title: "Fix cart totals on small screens",
      state: "building",
      headBranch: "fix/cart-mobile",
      commit: "b41c9d2a7e5f3c1b9d7f5e3c1a9b7d5f3e1c9a7b",
      lastDeployment: {
        id: "sample-d41",
        status: "building",
        createdAt: ago(42),
        startedAt: ago(40),
        finishedAt: null,
        error: null,
      },
    }),
    preview({
      number: 39,
      title: "New pricing page",
      state: "failed",
      note: "The build failed: Type 'string' is not assignable to 'number'.",
      headBranch: "feat/pricing",
      author: "lee",
      lastDeployment: {
        id: "sample-d39",
        status: "failed",
        createdAt: ago(1080),
        startedAt: ago(1078),
        finishedAt: ago(1040),
        error: "The build failed: Type 'string' is not assignable to 'number'.",
      },
    }),
    preview({
      number: 43,
      title: "Gift cards",
      state: "waiting",
      note: previewLimitNote(3),
      hostname: null,
      serviceId: null,
      place: 1,
    }),
    preview({
      number: 44,
      title: "Dark mode toggle",
      state: "not_built",
      note: "Not built: pull request from a fork.",
      fromFork: true,
      hostname: null,
      serviceId: null,
    }),
  ];
  const closed: Preview[] = [
    preview({
      number: 36,
      title: "Search suggestions",
      state: "removed",
      note: "The pull request was closed.",
      hostname: null,
      serviceId: null,
      closedAt: ago(2 * 86_400),
    }),
  ];
  return {
    settings: {
      enabled: !off,
      baseBranches: [],
      limit: 3,
      forks: false,
      notShared: ["STRIPE_SECRET", "SENTRY_DSN"],
    },
    appBranch: base,
    available: true,
    reason: null,
    canManage: true,
    notice: null,
    open: off ? [] : open,
    closed,
  };
}

/** An app's mounted files by their path in the container: "Not shared" lists them (33.1). */
export function previewFiles(settings: Record<string, unknown> | null | undefined): string[] {
  return mountRows(settings ?? {}).flatMap((row) =>
    row.type === "file" && row.containerPath ? [row.containerPath] : [],
  );
}

/** A file mount's path, as "Not shared" keeps it beside variable names. */
export function isFilePath(name: string): boolean {
  return name.startsWith("/");
}

/** "2 variables", "1 file", "1 variable and 1 file": what an app keeps from its previews. */
export function notSharedLabel(names: readonly string[]): string {
  const files = names.filter(isFilePath).length;
  const variables = names.length - files;
  const parts = [
    variables > 0 ? `${variables} ${variables === 1 ? "variable" : "variables"}` : "",
    files > 0 ? `${files} ${files === 1 ? "file" : "files"}` : "",
  ].filter(Boolean);
  return parts.join(" and ") || "None";
}
