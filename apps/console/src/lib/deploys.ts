import {
  formatBytes,
  type KeptVersionsView,
  rollbackConfirmText,
  rollbackVersionName,
  shortCommit,
} from "@nearzero/shared/browser";
import { ApiError } from "./api-error.ts";
import type { DeployStart } from "./data/types.ts";
import { shownAddresses } from "./domains.ts";
import type { IconName } from "./icons.ts";

/**
 * Starting a deploy (spec 06 6.5, 07 7.2, 08 8.1). This is the one place that knows how: the
 * console's pages call it through the data layer (data.deploy) and its browser code calls it
 * with the console's API proxy (client/deploys.ts). A refusal comes back with the API's words
 * ("Wait for the deployment to finish first.", the Compose milestone's note, a missing right).
 */

/** Sends one request to the Nearzero API (the server-side client or the browser's proxy). */
export type ApiSender = <T>(method: string, path: string, body?: unknown) => Promise<T>;

interface DeployAnswer {
  deployment: { id: string };
  replaced: boolean;
  waiting: boolean;
  message: string;
}

export async function startDeploy(
  send: ApiSender,
  serviceId: string,
  options: { cleanCache?: boolean; redeploy?: boolean } = {},
): Promise<DeployStart> {
  try {
    const answer = await send<DeployAnswer>(
      "POST",
      `/services/${encodeURIComponent(serviceId)}/deployments`,
      {
        ...(options.cleanCache ? { cleanCache: true } : {}),
        // Recorded as "Redeploy" on the deployment row (spec 6.3).
        ...(options.redeploy ? { redeploy: true } : {}),
      },
    );
    return {
      status: "started",
      deploymentId: answer.deployment.id,
      message: answer.message || "Deployment started",
      waiting: answer.waiting === true,
      replaced: answer.replaced === true,
    };
  } catch (error) {
    if (error instanceof ApiError) {
      return { status: "refused", message: error.message, code: error.code };
    }
    throw error;
  }
}

/** The header's runtime actions (spec 6.2, 8.2) and what each success toast says. */
export const RUNTIME_ACTIONS = ["start", "stop", "reload"] as const;
export type RuntimeAction = (typeof RUNTIME_ACTIONS)[number];

export const RUNTIME_ACTION_DONE: Record<RuntimeAction, string> = {
  start: "Started",
  stop: "Stopped",
  reload: "Reloaded",
};

export type HeaderAction = "deploy" | "redeploy" | RuntimeAction | "cancel";

/** "Confirm action" wording for every header action (spec 6.2). */
export function confirmText(
  action: HeaderAction,
  service: { name: string; kind: string },
  environment: string,
): string {
  switch (action) {
    case "redeploy":
      if (service.kind === "application") return "Rebuild application";
      if (service.kind === "compose") return `Redeploy ${service.name} in ${environment}?`;
      // Databases stop first: two containers can't share the data (spec 8.2).
      return `Redeploy ${service.name} in ${environment}? It stops for a moment while the new container starts on the same data.`;
    case "deploy":
      return `Deploy ${service.name} in ${environment}?`;
    case "reload":
      // Apps start their running image again with the saved settings (30b R2-02).
      return service.kind === "application"
        ? `Reload ${service.name}? It starts again with its saved variables, mounts and ports, without rebuilding.`
        : `Restart ${service.name} without rebuilding it?`;
    case "start":
      return `Start ${service.name}?`;
    case "stop":
      return `Stop ${service.name}? It stops serving until you start it again.`;
    case "cancel":
      return "Cancel this deployment? The running version keeps serving.";
  }
}

/** What a service page's header offers (spec 6.2, 7.2, 8.2). */
export interface HeaderActions {
  primary: "deploy" | "redeploy" | null;
  runtime: RuntimeAction[];
  terminal: boolean;
  /** Compose: "Reload (redeploy)" beside Deploy once the stack was deployed (spec 7.2). */
  redeploy: boolean;
  /** Compose: Deploy and Reload stay shown but disabled while a deploy runs (spec 7.2). */
  busy: boolean;
}

/**
 * Whether a service has a version that ran (running or stopped), so a saved change waits for a
 * redeploy rather than a first deploy (spec 32.27c). While a deploy runs, the last one decides.
 */
export function hasRunningVersion(service: {
  status: string;
  deploy?: { last: { succeeded: boolean } | null } | undefined;
}): boolean {
  if (service.status === "running" || service.status === "stopped") return true;
  return service.status === "deploying" && service.deploy?.last?.succeeded === true;
}

/** Saved changes its running version doesn't have yet (spec 32.27c). */
export function hasPendingChanges(service: {
  pendingChanges?: { groups: readonly string[] } | null | undefined;
}): boolean {
  return (service.pendingChanges?.groups.length ?? 0) > 0;
}

/** Which header actions a service shows for its state (spec 6.2, 7.2, 8.2). */
export function headerActions(service: {
  kind: string;
  status: string;
  can: { deploy: boolean };
  deploy?: { inProgress: unknown | null } | undefined;
  /** A Compose service's format; Stacks have no Start (spec 7.2). */
  format?: "compose" | "stack";
  pendingChanges?: { groups: readonly string[] } | null | undefined;
}): HeaderActions {
  const none: HeaderActions = {
    primary: null,
    runtime: [],
    terminal: false,
    redeploy: false,
    busy: false,
  };
  if (!service.can.deploy) return none;
  const deploying = service.status === "deploying" || Boolean(service.deploy?.inProgress);
  const running = service.status === "running";
  const deployed = service.status !== "idle";
  const runtime: RuntimeAction[] = [];
  if (service.kind === "compose") {
    // Deploy and Reload (redeploy), both disabled while deploying; Start (Compose format, when
    // stopped) or Stop. A Stack is started by deploying it, so it has no Start.
    if (!deploying && service.status === "stopped" && service.format !== "stack")
      runtime.push("start");
    if (!deploying && (running || service.status === "failed")) runtime.push("stop");
    return {
      primary: "deploy",
      runtime,
      terminal: !deploying && running,
      redeploy: deployed,
      busy: deploying,
    };
  }
  const database = service.kind !== "application";
  let primary: "deploy" | "redeploy" | null = null;
  if (!deploying) {
    // A database offers Deploy only when it isn't running (spec 8.2; B3-22): a deploy stops it
    // first, so one click on a plain "Deploy" mustn't take a running database down. With saved
    // changes waiting it offers it again, as a redeploy whose confirmation says it stops for a
    // moment (spec 32.27c).
    if (database) primary = running ? (hasPendingChanges(service) ? "redeploy" : null) : "deploy";
    else primary = deployed ? "redeploy" : "deploy";
  }
  if (!deploying && running && service.kind === "application") {
    // Reload (restart without rebuilding) is an application action (spec 6.2).
    runtime.push("reload");
  }
  if (!deploying && service.status === "stopped") runtime.push("start");
  if (!deploying && (running || service.status === "failed")) runtime.push("stop");
  return { ...none, primary, runtime, terminal: !deploying && running };
}

/** Durations as the Deployments page shows them ("1m 12s", "4s so far"). */
export function durationLabel(ms: number | null, running: boolean): string {
  if (ms === null || !Number.isFinite(ms)) return running ? "Starting…" : "—";
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  const hours = Math.floor(minutes / 60);
  const text =
    hours > 0
      ? `${hours}h ${minutes % 60}m`
      : minutes > 0
        ? `${minutes}m ${seconds}s`
        : `${seconds}s`;
  return running ? `${text} so far` : text;
}

/** The pill for a deployment's status (spec 11.1 words; Failed everywhere). */
export function deploymentPill(status: string): "ok" | "run" | "warn" | "fail" | "idle" {
  switch (status) {
    case "active":
      return "ok";
    case "building":
      return "run";
    case "queued":
      return "warn";
    case "failed":
      return "fail";
    default:
      return "idle";
  }
}

/** A deployment pill's word (spec 21.10): the original says "Error" where the API says Failed. */
export function deploymentPillLabel(status: string, label: string): string {
  return status === "failed" ? "Error" : label;
}

/** The time a bell card shows: when the deployment finished, or when it started (spec 11.5). */
export function bellTime(item: { createdAt: string; finishedAt: string | null }): Date {
  return new Date(item.finishedAt ?? item.createdAt);
}

/** How many deployments the bell lists; the rest are on the Deployments page. */
export const BELL_ROWS = 5;

/**
 * The bell's list (spec 11.5, 50.5): the latest 5, newest first by the time each row shows, so a
 * long build or a cancelled deploy that finished late sits where its time says (B3-20).
 */
export function bellDeployments<T extends { createdAt: string; finishedAt: string | null }>(
  list: readonly T[],
): T[] {
  return list
    .slice(0, BELL_ROWS)
    .map((item, index) => ({ item, index, at: bellTime(item).getTime() }))
    .sort((a, b) => b.at - a.at || a.index - b.index)
    .map(({ item }) => item);
}

/** What happened, after the service's name: "Storefront failed to deploy" (spec 50.5). */
export function bellStatus(status: string): {
  pill: "ok" | "run" | "fail" | "idle";
  text: string;
} {
  if (status === "failed") return { pill: "fail", text: "failed to deploy" };
  if (status === "queued") return { pill: "run", text: "is waiting to deploy" };
  if (status === "building") return { pill: "run", text: "is deploying" };
  if (status === "cancelled") return { pill: "idle", text: "deploy was cancelled" };
  return { pill: "ok", text: "was deployed" };
}

/** The icon in front of a row; a running deploy has the spinner instead. */
export const BELL_ICONS: Record<"ok" | "fail" | "idle", IconName> = {
  ok: "check",
  fail: "alert",
  idle: "close",
};

/**
 * A row's project, only when it tells two listed services apart: "Storefront in Shop". Null when
 * the name alone is enough.
 */
export function bellProject(
  item: { service: { name: string }; project: { name: string } },
  list: readonly { service: { name: string }; project: { name: string } }[],
): string | null {
  const twin = list.some(
    (other) => other.service.name === item.service.name && other.project.name !== item.project.name,
  );
  return twin ? item.project.name : null;
}

export const TRIGGER_LABELS: Record<string, string> = {
  push: "push",
  tag: "tag",
  webhook: "webhook",
  manual: "manual",
  agent: "Agent",
  redeploy: "redeploy",
  reload: "reload",
  rollback: "rollback",
  preview: "preview",
};

/**
 * A deployment's description in a list (spec 32.18): its message (the commit subject or title),
 * then its short commit and what started it. Lists show it on one line: the message is cut with
 * an ellipsis at the room it has, and the commit and trigger after it are never cut. `full` is
 * the whole line, shown on hover.
 */
export interface DeployDescription {
  message: string;
  commit: string | null;
  trigger: string | null;
  full: string;
}

export function deployDescription(
  title: string,
  shortCommit: string | null | undefined,
  trigger: string | null | undefined,
): DeployDescription {
  // One line: a message with line breaks or runs of spaces reads as one line.
  const message = title.replace(/\s+/g, " ").trim();
  const commit = shortCommit?.trim() || null;
  const word = trigger?.trim() || null;
  return {
    message,
    commit,
    trigger: word,
    full: [message, commit, word].filter(Boolean).join(" · "),
  };
}

/**
 * The trigger word lists show after the commit (spec 11.1, 32.18): "push", "redeploy", "Agent";
 * none for a manual deploy, the usual case.
 */
export function listTrigger(
  trigger: string | null | undefined,
  preview?: { number: number } | null,
): string | null {
  if (!trigger || trigger === "manual") return null;
  // A pull request preview's deploy names its pull request (spec 33.1, 11.1).
  if (trigger === "preview" && preview) return `Preview #${preview.number}`;
  return TRIGGER_LABELS[trigger] ?? trigger;
}

/** The address for the "Live at" banner, a card's Visit and the header's, or null (spec 51.4). */
export function liveUrl(
  hostnames: readonly {
    url: string;
    service: unknown;
    source?: string;
    dns?: { status: string };
  }[],
): string | null {
  return shownAddresses(hostnames)[0]?.url ?? null;
}

/** The deploy log's closing line names the address once a deploy is complete (spec 6.1). */
export function liveAtFromLog(text: string): string | null {
  const match = text.match(/It's live at: (https?:\/\/[^\s,]+)/);
  return match?.[1] ?? null;
}

// ---- Rollbacks (spec 33.2, 33.2a)

/**
 * The version "Redeploy this version" goes back to, as its confirmation names it: the short
 * commit, else when it went live ("the version of 2026-12-09 14:05 UTC"), the words the
 * rollback's own title uses when it has neither a commit nor an image digest.
 */
export function rollbackVersion(deployment: {
  commit: string | null;
  finishedAt: string | null;
  createdAt: string;
}): string {
  return rollbackVersionName({
    commit: deployment.commit,
    imageDigest: null,
    at: new Date(deployment.finishedAt ?? deployment.createdAt),
  });
}

/** 'Go back to 4f2a91c "Fix checkout totals"? Your current variables and settings are kept.' */
export function rollbackConfirm(deployment: {
  commit: string | null;
  title: string;
  finishedAt: string | null;
  createdAt: string;
}): string {
  return rollbackConfirmText(rollbackVersion(deployment), deployment.title);
}

/** A rollback's target as its deployment page links it: '4f2a91c "Fix checkout totals"'. */
export function rolledBackTo(target: { commit: string | null; title: string }): string {
  const commit = shortCommit(target.commit);
  return commit ? `${commit} "${target.title}"` : target.title;
}

/**
 * The line under "Versions kept for rollback" (33.2a): "Kept images use 1.25 GB on prod-1.", or
 * "Couldn't read the kept images: <why>" when the server couldn't be asked. Before anything
 * deployed, "No versions are kept yet." A server the person wasn't given isn't named.
 */
export function keptImagesLine(view: KeptVersionsView, server: string | null): string {
  if (view.unavailable !== undefined) return `Couldn't read the kept images: ${view.unavailable}`;
  if (view.versions.length === 0) return "No versions are kept yet.";
  return `Kept images use ${formatBytes(view.totalBytes ?? 0)} on ${server || "its server"}.`;
}

/**
 * Splits a sentence around the phrase that becomes a link, such as "Backups tab" in the
 * database note (33.2a), so the words stay the shared ones. Null when the phrase isn't there.
 */
export function aroundLink(
  text: string,
  phrase: string,
): { before: string; link: string; after: string } | null {
  const at = text.indexOf(phrase);
  if (at < 0) return null;
  return { before: text.slice(0, at), link: phrase, after: text.slice(at + phrase.length) };
}
