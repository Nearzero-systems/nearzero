import {
  AppError,
  DEFAULT_GITEA_URL,
  DEFAULT_GITLAB_URL,
  GIT_PROVIDER_LABELS,
  type GitProviderKind,
  parseGitUrl,
} from "@nearzero/shared";
import type { WorkspaceAccess } from "../access/grants.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import type { ControlServices } from "../services.ts";
import type { RepositorySummary } from "./client.ts";
import { clientFor } from "./clients.ts";
import { type OAuthSettings, type ProviderRow, providerTarget, settingsOf } from "./records.ts";

/**
 * Which connected provider can see the repository a pasted address names (spec 32.27a "Pasted
 * private URLs"): the new-application page switches to it when the address can't be read without
 * signing in, and a refused deploy of a URL source says it could use it. A provider counts when
 * its host is the address's (github.com, bitbucket.org, or the GitLab or Gitea address it was
 * connected with) and the host says, through the provider, that the connection sees the
 * repository. Nothing is saved or switched here.
 */

/** The hosts each fixed provider serves repositories from. */
const FIXED_HOSTS: Partial<Record<GitProviderKind, string[]>> = {
  github: ["github.com", "www.github.com"],
  bitbucket: ["bitbucket.org", "www.bitbucket.org"],
};

/**
 * The repository's full name at this provider when the address is on its host, else null. Over
 * HTTPS the host and port must match (a self-hosted GitLab or Gitea served on another port is
 * another host); over SSH, the host name. A GitLab or Gitea served under a path keeps it out of
 * the name.
 */
export function repositoryAtProvider(
  row: Pick<ProviderRow, "kind" | "settings">,
  address: string,
): string | null {
  const parsed = parseGitUrl(address);
  if ("problem" in parsed) return null;
  const kind = row.kind as GitProviderKind;
  const fixed = FIXED_HOSTS[kind];
  if (fixed) {
    if (!fixed.includes(parsed.host)) return null;
    if (parsed.transport === "https" && new URL(parsed.url).port !== "") return null;
    return parsed.path;
  }
  let base: URL;
  try {
    base = new URL(
      settingsOf<OAuthSettings>(row as ProviderRow).url ||
        (kind === "gitlab" ? DEFAULT_GITLAB_URL : DEFAULT_GITEA_URL),
    );
  } catch {
    return null;
  }
  if (parsed.host !== base.hostname.toLowerCase()) return null;
  if (parsed.transport === "ssh") return parsed.path;
  if (new URL(parsed.url).host !== base.host.toLowerCase()) return null;
  const prefix = base.pathname.replace(/^\/+|\/+$/g, "");
  if (!prefix) return parsed.path;
  return parsed.path.startsWith(`${prefix}/`) ? parsed.path.slice(prefix.length + 1) : null;
}

export interface ProviderMatch {
  row: ProviderRow;
  repository: RepositorySummary;
}

/**
 * The first ready provider of these whose host the address names and that sees the repository.
 * A provider that can't see it, can't be reached or refuses Nearzero is passed over.
 */
export async function providerThatSees(
  services: ControlServices,
  rows: readonly ProviderRow[],
  address: string,
): Promise<ProviderMatch | null> {
  for (const row of rows) {
    if (row.status !== "ready") continue;
    const name = repositoryAtProvider(row, address);
    if (!name) continue;
    try {
      const repository = await clientFor(services, row).getRepository(name);
      return { row, repository };
    } catch {
      // Not this one: it can't see the repository, or its host didn't answer.
    }
  }
  return null;
}

/**
 * The workspace's ready providers that `access` may use; without one (a push, nobody asked),
 * only the ones shared with the whole workspace.
 */
export async function readyProviders(
  services: ControlServices,
  workspaceId: string,
  access: Pick<WorkspaceAccess, "can"> | null,
): Promise<ProviderRow[]> {
  const rows = await services.db
    .selectFrom("git_provider")
    .selectAll()
    .where("workspace_id", "=", workspaceId)
    .where("status", "=", "ready")
    .orderBy("created_at")
    .execute();
  return rows.filter((row) =>
    access ? access.can("git-account.use", providerTarget(row)) : row.shared,
  );
}

export interface RepositoryLookup {
  match: {
    provider: {
      id: string;
      kind: GitProviderKind;
      kindLabel: string;
      name: string;
      account: string | null;
    };
    repository: {
      fullName: string;
      name: string;
      private: boolean;
      defaultBranch: string | null;
    };
  } | null;
}

/**
 * `POST /git-providers/lookup` `{ url }` (spec 32.27a): which provider this person may use sees
 * the repository at a pasted address, for the new-application page's public URL path.
 */
export async function lookUpRepository(
  services: ControlServices,
  actor: WorkspaceActor,
  address: string,
): Promise<RepositoryLookup> {
  const parsed = parseGitUrl(address);
  if ("problem" in parsed) {
    throw new AppError("invalid_request", parsed.problem, { fields: { url: parsed.problem } });
  }
  const rows = await readyProviders(services, actor.workspace.id, actor.access);
  const found = await providerThatSees(services, rows, parsed.url);
  if (!found) return { match: null };
  const kind = found.row.kind as GitProviderKind;
  return {
    match: {
      provider: {
        id: found.row.id,
        kind,
        kindLabel: GIT_PROVIDER_LABELS[kind],
        name: found.row.name,
        account: found.row.account_login,
      },
      repository: {
        fullName: found.repository.fullName,
        name: found.repository.name,
        private: found.repository.private,
        defaultBranch: found.repository.defaultBranch,
      },
    },
  };
}
