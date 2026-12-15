import { type GitProviderKind, RUNNER_FAILURE_REASONS } from "@nearzero/shared";
import { accessOfPerson } from "../backups/volumes.ts";
import { providerThatSees, readyProviders } from "../git-providers/lookup.ts";
import {
  type ProviderConnection,
  providerConnection,
  providerFetchAccess,
  RepositoryNotVisible,
  recheckProviderSource,
} from "../git-providers/sources.ts";
import { RunnerCommandError } from "../runners/hub.ts";
import { openPrivateKey } from "../ssh-keys/keys.ts";
import { DeployFailure, type PipelineContext } from "./pipeline.ts";

/**
 * Fetching a Git source onto the server for a deploy (spec 6.5, 32.27a), for applications and
 * Compose stacks alike:
 *
 * - The log says which access is used: "Fetching <ref> from <url> with the GitHub connection
 *   acme", "… with the SSH key deploy", or "… without signing in". The runner is asked not to
 *   print its own Fetching line (an older runner still does, without the access).
 * - When the host refuses a provider's credentials, the cached token is forgotten and the
 *   provider is asked, with a new one, whether the connection can see the repository. If it can,
 *   the fetch is tried again after 3 seconds, and once more after 6 (3 fetches in all); if it
 *   can't, the deploy fails naming the account and the repository. A provider source's failure
 *   never suggests an SSH URL.
 * - When the provider says the connection can't see the repository before anything is fetched,
 *   the deploy fails with the same words, naming the account and the repository (32.29a).
 * - When the repository was fetched but one of its submodules couldn't be (a runner from 32.29a
 *   says so with `git_submodule`), the deploy fails at once naming the submodule, and the token
 *   isn't renewed or tried again: it was the submodule it couldn't read, not the repository.
 *   An older runner's submodule failure looks like a refused token, and is handled as one.
 * - When a URL source without an SSH key is refused and a connected provider can see that
 *   repository, the failure says so. The source is never switched.
 *
 * Refusals are recognized from the runner's reason, or from an older runner's words. All of it
 * runs here, so it works with any runner.
 */

/** What a deploy fetches: an application's or a Compose stack's Git source. */
export type FetchSource =
  | {
      type: "git";
      url: string;
      branch: string;
      sshKeyId: string | null;
      submodules: boolean;
    }
  | {
      type: "provider";
      providerId: string | null;
      provider: GitProviderKind;
      repository: string;
      branch: string;
      submodules: boolean;
    };

export interface FetchRequest {
  workspaceId: string;
  appKey: string;
  source: FetchSource;
  /** The deploy's words when the source's SSH key is gone. */
  keyGone: string;
}

export interface Fetched {
  commit: string;
  subject: string;
}

/** The pauses before the second and third fetch of a refused provider token, in seconds. */
export const REFUSED_TOKEN_WAITS = [3, 6] as const;

/** Tests shorten the pauses; nothing else changes it. */
export const gitFetchTiming = { scale: 1 };

const FETCH_TIMEOUT_MS = 20 * 60_000;

type Refusal = "auth" | "not_found" | "ssh_key";

/** An older runner's words for a refusal (before it said why in a reason). */
const OLD_AUTH_WORDS = /the repository is private or doesn't exist/i;
const OLD_SSH_WORDS = /the server refused the SSH key/i;

/** Whether a failed fetch was the host refusing the credentials, and how. */
export function refusalOf(error: unknown): Refusal | null {
  if (!(error instanceof RunnerCommandError)) return null;
  switch (error.reason) {
    case RUNNER_FAILURE_REASONS.gitAuth:
      return "auth";
    case RUNNER_FAILURE_REASONS.gitNotFound:
      return "not_found";
    case RUNNER_FAILURE_REASONS.gitSshKey:
      return "ssh_key";
    case null:
      break;
    default:
      return null;
  }
  if (OLD_AUTH_WORDS.test(error.message)) return "auth";
  if (OLD_SSH_WORDS.test(error.message)) return "ssh_key";
  return null;
}

/** "The GitHub connection acme can't see acme/web. On GitHub, …" (spec 32.27a). */
export function cannotSeeMessage(connection: ProviderConnection, repository: string): string {
  const start = `The ${connection.label} connection ${connection.account} can't see ${repository}.`;
  switch (connection.kind) {
    case "github":
      return `${start} On GitHub, give the Nearzero app access to that repository (Settings → Applications → Configure), then deploy again.`;
    case "gitlab":
      return `${start} On GitLab, make ${connection.account} a member of that project with at least the Reporter role (Manage → Members), then deploy again.`;
    case "gitea":
      return `${start} On Gitea, add ${connection.account} as a collaborator on that repository (Settings → Collaborators), or to a team of its organization that has it, then deploy again.`;
    case "bitbucket":
      return `${start} On Bitbucket, give ${connection.account} access to that repository (Repository settings → User and group access), and check that its API token may read repositories, then deploy again.`;
  }
}

/**
 * The submodule a runner from 32.29a couldn't fetch, by its path (or address): "" when it didn't
 * say which; null when the failure wasn't a submodule's.
 */
export function failedSubmodule(error: unknown): string | null {
  if (!(error instanceof RunnerCommandError)) return null;
  if (error.reason !== RUNNER_FAILURE_REASONS.gitSubmodule) return null;
  return error.detail?.trim() ?? "";
}

/** "acme/web was fetched, but its submodule lib couldn't be: …" (spec 32.29a). */
export function submoduleMessage(
  connection: ProviderConnection,
  repository: string,
  submodule: string,
): string {
  const which = submodule ? `its submodule ${submodule}` : "one of its submodules";
  return `${repository} was fetched, but ${which} couldn't be: the connection ${connection.account} can't read it. Give it access to that repository too, or make the submodule public.`;
}

/** "acme/web is private. Your GitHub connection acme can see it: …" (spec 32.27a). */
export function privateUrlMessage(repository: string, connection: ProviderConnection): string {
  return `${repository} is private. Your ${connection.label} connection ${connection.account} can see it: switch the source to it in Settings → Source.`;
}

/** What the Fetching line calls the ref: a short commit, a tag, or the branch (as the runner). */
function shownRef(ctx: PipelineContext, branch: string): string {
  const { requested_commit: commit, requested_tag: tag } = ctx.deployment;
  return commit ? commit.slice(0, 7) : tag ? `tag ${tag}` : branch;
}

/** A pause that ends early on a cancel (then the deploy stops as cancelled). */
async function wait(ctx: PipelineContext, seconds: number): Promise<void> {
  const until = Date.now() + seconds * 1000 * gitFetchTiming.scale;
  for (;;) {
    ctx.ops.checkCancelled();
    const left = until - Date.now();
    if (left <= 0) return;
    await Bun.sleep(Math.min(left, 250));
  }
}

async function runFetch(
  ctx: PipelineContext,
  request: FetchRequest,
  fetch: {
    url: string;
    access: string;
    sshPrivateKey?: string;
    httpAuth?: { username: string; password: string };
  },
): Promise<Fetched> {
  const { deployment, log, ops } = ctx;
  log.line(`Fetching ${shownRef(ctx, request.source.branch)} from ${fetch.url} ${fetch.access}`);
  // A pull request preview's commit may live only under the pull request's ref (a fork's).
  const preview =
    deployment.preview_of && deployment.service_id
      ? await ctx.services.db
          .selectFrom("pull_request_preview")
          .select("head_ref")
          .where("service_id", "=", deployment.service_id)
          .executeTakeFirst()
      : undefined;
  return (await ops.stream(
    "source.git",
    {
      appKey: request.appKey,
      url: fetch.url,
      branch: request.source.branch,
      ...(deployment.requested_commit ? { commit: deployment.requested_commit } : {}),
      ...(deployment.requested_tag ? { tag: deployment.requested_tag } : {}),
      ...(preview?.head_ref ? { ref: preview.head_ref } : {}),
      ...(fetch.sshPrivateKey ? { sshPrivateKey: fetch.sshPrivateKey } : {}),
      ...(fetch.httpAuth ? { httpAuth: fetch.httpAuth } : {}),
      submodules: request.source.submodules,
      announced: true,
    },
    (text) => log.output(text),
    FETCH_TIMEOUT_MS,
  )) as Fetched;
}

/** Fetches the source into the service's folder on its server; see the module's comment. */
export async function fetchGitSource(
  ctx: PipelineContext,
  request: FetchRequest,
): Promise<Fetched> {
  return request.source.type === "provider"
    ? fetchFromProvider(ctx, request, request.source)
    : fetchFromUrl(ctx, request, request.source);
}

async function providerAccess(
  ctx: PipelineContext,
  request: FetchRequest,
  source: Extract<FetchSource, { type: "provider" }>,
) {
  return providerFetchAccess(ctx.services, request.workspaceId, source).catch((error: Error) => {
    // Before anything is fetched, the provider's "no such repository" gets 32.27a's words.
    if (error instanceof RepositoryNotVisible) {
      throw new DeployFailure(cannotSeeMessage(error.connection, source.repository));
    }
    throw new DeployFailure(error.message);
  });
}

async function fetchFromProvider(
  ctx: PipelineContext,
  request: FetchRequest,
  source: Extract<FetchSource, { type: "provider" }>,
): Promise<Fetched> {
  const { log } = ctx;
  let access = await providerAccess(ctx, request, source);
  for (let attempt = 1; ; attempt++) {
    const connection = access.connection;
    try {
      return await runFetch(ctx, request, {
        url: access.url,
        access: `with the ${connection.label} connection ${connection.account}`,
        httpAuth: { username: access.username, password: access.password },
      });
    } catch (error) {
      const submodule = failedSubmodule(error);
      if (submodule !== null) {
        throw new DeployFailure(submoduleMessage(connection, source.repository, submodule));
      }
      const refusal = refusalOf(error);
      if (refusal !== "auth" && refusal !== "not_found") throw error;
      if (attempt === 1) {
        const sight = await recheckProviderSource(ctx.services, request.workspaceId, source);
        if (sight.state === "hidden") {
          throw new DeployFailure(cannotSeeMessage(connection, source.repository));
        }
        if (sight.state === "failed") {
          throw new DeployFailure(
            `${connection.label} refused the access token, and asking it whether the connection ${connection.account} can see ${source.repository} failed: ${sight.message}`,
          );
        }
        const seconds = REFUSED_TOKEN_WAITS[0];
        log.line(
          `${connection.label} refused the access token; trying again in ${seconds} seconds${connection.renewable ? " with a new one" : ""}.`,
        );
        await wait(ctx, seconds);
        access = await providerAccess(ctx, request, source);
      } else if (attempt === 2) {
        const seconds = REFUSED_TOKEN_WAITS[1];
        log.line(
          `${connection.label} refused the access token again; trying once more in ${seconds} seconds.`,
        );
        await wait(ctx, seconds);
      } else {
        throw new DeployFailure(
          `${connection.label} refused the access token 3 times, though the ${connection.label} connection ${connection.account} can see ${source.repository}. Deploy again in a few minutes; if it keeps happening, reconnect ${connection.account} in Settings → Git providers.`,
        );
      }
    }
  }
}

async function fetchFromUrl(
  ctx: PipelineContext,
  request: FetchRequest,
  source: Extract<FetchSource, { type: "git" }>,
): Promise<Fetched> {
  const { services } = ctx;
  if (source.sshKeyId) {
    const keyId = source.sshKeyId;
    const [sshPrivateKey, key] = await Promise.all([
      openPrivateKey(services, request.workspaceId, keyId),
      services.db
        .selectFrom("ssh_key")
        .select("name")
        .where("id", "=", keyId)
        .where("workspace_id", "=", request.workspaceId)
        .executeTakeFirstOrThrow(),
    ]).catch(() => {
      throw new DeployFailure(request.keyGone);
    });
    return runFetch(ctx, request, {
      url: source.url,
      access: `with the SSH key ${key.name}`,
      sshPrivateKey,
    });
  }
  try {
    return await runFetch(ctx, request, { url: source.url, access: "without signing in" });
  } catch (error) {
    if (refusalOf(error) === null) throw error;
    const hint = await connectedProviderHint(ctx, request.workspaceId, source.url);
    if (hint) throw new DeployFailure(hint);
    throw error;
  }
}

/**
 * A connected provider that can see a refused URL source's repository, in the failure's words.
 * Only providers the person who asked for the deploy may use count (the ones shared with the
 * workspace when nobody asked, as for a push), so a log never names an account they can't use.
 */
async function connectedProviderHint(
  ctx: PipelineContext,
  workspaceId: string,
  url: string,
): Promise<string | null> {
  try {
    const access = await accessOfPerson(ctx.services, workspaceId, ctx.deployment.requested_by);
    const rows = await readyProviders(ctx.services, workspaceId, access);
    const found = await providerThatSees(ctx.services, rows, url);
    return found
      ? privateUrlMessage(found.repository.fullName, providerConnection(found.row))
      : null;
  } catch {
    // The hint is extra: without it the runner's own words stand.
    return null;
  }
}
