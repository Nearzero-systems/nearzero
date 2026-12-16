import type { GitProviderKind } from "@nearzero/shared";
import type { PullRequestEvent } from "./lifecycle.ts";

/**
 * Pull request events from the Git hosts (spec 33.1, 16), read into one shape. Anything a preview
 * doesn't care about (labels, reviews, assignments) reads as null and is acknowledged unread.
 */

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function idOf(value: unknown): string | null {
  return typeof value === "number" || (typeof value === "string" && value !== "")
    ? String(value)
    : null;
}

const COMMIT = /^[0-9a-f]{7,64}$/;

function complete(event: Partial<PullRequestEvent>): PullRequestEvent | null {
  if (
    !event.action ||
    !event.number ||
    event.number < 1 ||
    !event.headBranch ||
    !event.baseBranch ||
    !event.headCommit ||
    !COMMIT.test(event.headCommit)
  ) {
    return null;
  }
  return {
    action: event.action,
    repository: event.repository ?? { id: null, fullName: null },
    number: event.number,
    title: event.title ?? "",
    headBranch: event.headBranch,
    headCommit: event.headCommit,
    headRef: event.headRef ?? null,
    baseBranch: event.baseBranch,
    author: event.author ?? "",
    url: event.url ?? null,
    fromFork: event.fromFork ?? false,
    // A host that leaves the state out: open unless the event closes it.
    open: event.action !== "closed" && event.open !== false,
    updatedAt: event.updatedAt ?? null,
  };
}

/** A time the host wrote, or null; GitLab sometimes writes "2026-12-03 17:23:34 UTC". */
function timeOf(value: unknown): Date | null {
  const text = str(value);
  if (!text) return null;
  const iso = text.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/, "$1T$2Z");
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : new Date(time);
}

/** The pull request's state as the host words it: true for open, false for closed or merged. */
function openState(state: unknown, openWord: string): boolean | undefined {
  const word = str(state);
  return word === null ? undefined : word.toLowerCase() === openWord;
}

/** GitHub's and Gitea's `pull_request` event (Gitea copies GitHub's shape). */
function githubLike(body: Json): PullRequestEvent | null {
  const action = str(body.action);
  const mapped: PullRequestEvent["action"] | null =
    action === "opened" || action === "reopened"
      ? "opened"
      : action === "synchronize" || action === "synchronized"
        ? "updated"
        : action === "edited"
          ? "edited"
          : action === "closed"
            ? "closed"
            : null;
  if (!mapped) return null;
  const pr = obj(body.pull_request);
  const head = obj(pr.head);
  const base = obj(pr.base);
  const repository = obj(body.repository);
  const headRepo = obj(head.repo);
  const baseRepo = obj(base.repo);
  const baseName = str(baseRepo.full_name) ?? str(repository.full_name);
  const headName = str(headRepo.full_name);
  const number = Number(pr.number ?? body.number);
  return complete({
    action: mapped,
    repository: { id: idOf(repository.id), fullName: str(repository.full_name) },
    number,
    title: str(pr.title) ?? "",
    headBranch: str(head.ref) ?? undefined,
    headCommit: str(head.sha)?.toLowerCase() ?? undefined,
    headRef: `refs/pull/${number}/head`,
    baseBranch: str(base.ref) ?? undefined,
    author: str(obj(pr.user).login) ?? str(obj(pr.user).username) ?? "",
    url: str(pr.html_url),
    open: openState(pr.state, "open") !== false && pr.merged !== true,
    updatedAt: timeOf(pr.updated_at),
    // A fork whose repository was deleted has no head repository: still a fork.
    fromFork:
      headName === null || (baseName !== null && headName.toLowerCase() !== baseName.toLowerCase()),
  });
}

/** GitLab's `merge_request` hook. */
function gitlab(body: Json): PullRequestEvent | null {
  if (str(body.object_kind) !== "merge_request") return null;
  const attrs = obj(body.object_attributes);
  const action = str(attrs.action);
  const mapped: PullRequestEvent["action"] | null =
    action === "open" || action === "reopen"
      ? "opened"
      : action === "update"
        ? attrs.oldrev
          ? "updated"
          : "edited"
        : action === "close" || action === "merge"
          ? "closed"
          : null;
  if (!mapped) return null;
  const project = obj(body.project);
  const number = Number(attrs.iid);
  const sourceId = idOf(attrs.source_project_id);
  const targetId = idOf(attrs.target_project_id);
  return complete({
    action: mapped,
    repository: { id: idOf(project.id) ?? targetId, fullName: str(project.path_with_namespace) },
    number,
    title: str(attrs.title) ?? "",
    headBranch: str(attrs.source_branch) ?? undefined,
    headCommit: str(obj(attrs.last_commit).id)?.toLowerCase() ?? undefined,
    headRef: `refs/merge-requests/${number}/head`,
    baseBranch: str(attrs.target_branch) ?? undefined,
    author: str(obj(body.user).username) ?? "",
    url: str(attrs.url),
    open: openState(attrs.state, "opened") !== false,
    updatedAt: timeOf(attrs.updated_at),
    fromFork: sourceId !== null && targetId !== null && sourceId !== targetId,
  });
}

/** Bitbucket's `pullrequest:*` events (the event key is in a header). */
function bitbucket(body: Json, eventKey: string): PullRequestEvent | null {
  const mapped: PullRequestEvent["action"] | null =
    eventKey === "pullrequest:created"
      ? "opened"
      : eventKey === "pullrequest:updated"
        ? "updated"
        : eventKey === "pullrequest:fulfilled" || eventKey === "pullrequest:rejected"
          ? "closed"
          : null;
  if (!mapped) return null;
  const pr = obj(body.pullrequest);
  const source = obj(pr.source);
  const destination = obj(pr.destination);
  const repository = obj(body.repository);
  const sourceRepo = str(obj(source.repository).full_name);
  const destinationRepo = str(obj(destination.repository).full_name) ?? str(repository.full_name);
  return complete({
    action: mapped,
    repository: { id: idOf(repository.uuid), fullName: str(repository.full_name) },
    number: Number(pr.id),
    title: str(pr.title) ?? "",
    headBranch: str(obj(source.branch).name) ?? undefined,
    headCommit: str(obj(source.commit).hash)?.toLowerCase() ?? undefined,
    // Bitbucket keeps no ref for a pull request in the base repository.
    headRef: null,
    baseBranch: str(obj(destination.branch).name) ?? undefined,
    author: str(obj(pr.author).nickname) ?? str(obj(pr.author).display_name) ?? "",
    url: str(obj(obj(pr.links).html).href),
    open: openState(pr.state, "open") !== false,
    updatedAt: timeOf(pr.updated_on),
    fromFork:
      sourceRepo !== null &&
      destinationRepo !== null &&
      sourceRepo.toLowerCase() !== destinationRepo.toLowerCase(),
  });
}

/** The pull request an event is about, or null when it isn't one a preview acts on. */
export function parsePullRequest(
  kind: GitProviderKind,
  body: unknown,
  headers: Headers,
): PullRequestEvent | null {
  const json = obj(body);
  switch (kind) {
    case "github":
      return headers.get("x-github-event") === "pull_request" ? githubLike(json) : null;
    case "gitea":
      return headers.get("x-gitea-event") === "pull_request" ? githubLike(json) : null;
    case "gitlab":
      return gitlab(json);
    case "bitbucket":
      return bitbucket(json, headers.get("x-event-key") ?? "");
  }
}

/** Whether a call is a pull request event at all (answered as handled, even when ignored). */
export function isPullRequestCall(kind: GitProviderKind, body: unknown, headers: Headers): boolean {
  switch (kind) {
    case "github":
      return headers.get("x-github-event") === "pull_request";
    case "gitea":
      return headers.get("x-gitea-event") === "pull_request";
    case "gitlab":
      return str(obj(body).object_kind) === "merge_request";
    case "bitbucket":
      return (headers.get("x-event-key") ?? "").startsWith("pullrequest:");
  }
}
