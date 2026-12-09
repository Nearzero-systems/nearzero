import type { GitProviderKind } from "@nearzero/shared/browser";

/**
 * The new-application page's rules (spec 06 6.1): which public repository addresses are
 * accepted, what the app is called by default, the hostname preview, and what the page says
 * when a pasted private address is fetched through a connected provider (spec 32.27a).
 */

export const GIT_URL_MESSAGE = "Enter a valid public Git URL (HTTPS or git@host:owner/repo).";
export const PORT_MESSAGE = "Enter a valid service port (1–65535).";
export const IMAGE_SPACES_MESSAGE =
  'Enter an image with no spaces, like "nginx:alpine" or "ghcr.io/acme/api:1.2.0".';

const HTTPS = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[^\s?#]+?(?:\.git)?\/?$/;
const SSH = /^git@[A-Za-z0-9.-]+:[^\s/]+\/[^\s]+?(?:\.git)?$/;

/** Any host over HTTPS with an owner and a repository, or git@host:owner/repo. */
export function isPublicGitUrl(value: string): boolean {
  const url = value.trim();
  if (SSH.test(url)) return true;
  if (!HTTPS.test(url)) return false;
  try {
    const parsed = new URL(url);
    // Credentials inside the address are never accepted (spec 06 6.3).
    if (parsed.username || parsed.password) return false;
    return parsed.pathname.split("/").filter(Boolean).length >= 2;
  } catch {
    return false;
  }
}

/** The repository's own name, for the display name the form starts with. */
export function repositoryName(value: string): string {
  const url = value
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const last = url.split(/[/:]/).pop() ?? "";
  return last;
}

export function portProblem(value: string): string | null {
  if (!/^\d+$/.test(value.trim())) return PORT_MESSAGE;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? null : PORT_MESSAGE;
}

export function imageProblem(value: string): string | null {
  return /\s/.test(value.trim()) ? IMAGE_SPACES_MESSAGE : null;
}

/** A connected provider that sees a pasted repository (POST /git-providers/lookup). */
export interface RepositoryMatch {
  provider: {
    id: string;
    kind: GitProviderKind;
    kindLabel: string;
    name: string;
    account: string | null;
  };
  repository: { fullName: string; name: string; private: boolean; defaultBranch: string | null };
}

/** Whether a pasted address is worth asking the connected providers about: HTTPS only. */
export function mayBeConnectedRepository(value: string): boolean {
  return /^https:\/\//i.test(value.trim());
}

/**
 * The provider a pasted address is fetched through (spec 32.27a, 32.29d): only one that says the
 * repository is private (not publicly visible). A branch lookup also fails for a public
 * repository whose host timed out or couldn't be reached, and the provider may see that one too:
 * it stays a public address, fetched without signing in.
 */
export function privateMatch(match: RepositoryMatch | null): RepositoryMatch | null {
  return match?.repository.private === true ? match : null;
}

/**
 * "This repository is private. Nearzero will fetch it with the GitHub connection acme." (spec
 * 32.27a, 32.29d), shown when the wizard switches a pasted address to the provider that sees it.
 * The connection may be shared rather than the person's own, so it is "the", not "your".
 */
export function privateRepositoryNote(match: RepositoryMatch): string {
  const account = match.provider.account || match.provider.name;
  return `This repository is private. Nearzero will fetch it with the ${match.provider.kindLabel} connection ${account}.`;
}
