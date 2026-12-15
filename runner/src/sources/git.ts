import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUNNER_FAILURE_REASONS } from "@nearzero/shared";
import {
  looksTransient,
  MAX_ATTEMPTS,
  pause,
  retryDelaySeconds,
  retryWords,
} from "../builds/transient.ts";
import { type CommandResult, runCommand } from "../exec/command.ts";
import { dropOutsideLinks } from "./links.ts";

/**
 * Fetching a repository into a service's source folder (spec 6.1, 6.3): a shallow fetch of the
 * branch's newest commit, a given commit, or a tag, then a checkout of exactly that. Over SSH a
 * saved deploy key is written to a 0600 file for the fetch only, with this service's own known
 * hosts file (new hosts are remembered on first use, a changed host key is refused). A connected
 * provider's credentials go both ways (spec 32.27a): as an Authorization header for the
 * repository's own origin, and through an askpass helper made for the fetch, so a host that asks
 * for credentials instead of taking the header still gets them, and so does a git too old to
 * read configuration from the environment.
 *
 * Every git call goes through the one command runner: no shell, standard input closed, a
 * timeout, and the key's text cut out of anything printed.
 *
 * Links in the repository that lead outside it are removed after the checkout (and named in
 * the log): the runner and the builders run as root, so nothing may be read or written through
 * such a link (spec 22.2, 24 G3).
 *
 * A submodule that is refused or not found fails with its own reason, `git_submodule`, and the
 * submodule's path as the error's detail (spec 32.29a): the repository itself was fetched, so the
 * control plane mustn't take it for a refused token. A control plane from before it reads the
 * reason as a plain failure and shows the words.
 */

export interface GitFetch {
  url: string;
  branch: string;
  commit?: string;
  tag?: string;
  /** Where the host keeps `commit` off the branch, a pull request's ref (spec 33.1). */
  ref?: string;
  sshPrivateKey?: string;
  /** A connected provider's short-lived credentials for an HTTPS URL (never in the URL). */
  httpAuth?: { username: string; password: string };
  submodules: boolean;
  /** The control plane logged the Fetching line itself, naming the access it uses. */
  announced?: boolean;
}

/**
 * Git configuration, passed through the environment, that sends the credentials only to the
 * repository's own host (scheme, host and port), as an Authorization header. Nothing is written
 * to disk and the URL stays clean, so logs and `git remote -v` never show a token.
 */
export function httpAuthConfig(
  url: string,
  auth: { username: string; password: string },
): { env: Record<string, string>; secrets: string[] } {
  const origin = new URL(url).origin;
  const encoded = Buffer.from(`${auth.username}:${auth.password}`, "utf8").toString("base64");
  return {
    env: {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${origin}/.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${encoded}`,
    },
    secrets: [auth.password, encoded],
  };
}

export interface GitFetched {
  commit: string;
  subject: string;
  branch: string;
}

/**
 * The askpass helper (spec 32.27a): git runs it with its prompt ("Username for 'https://host': ",
 * then "Password for 'https://user@host': ") and reads the answer from its output. The script
 * holds no secret: it reads them from the environment git passes on. Like the header, it answers
 * only for the repository's own scheme, host and port, so a redirect elsewhere gets nothing.
 */
export const ASKPASS_SCRIPT = `#!/bin/sh
url=\${1#*\\'}
url=\${url%\\'*}
scheme=\${url%%://*}
host=\${url#*://}
host=\${host#*@}
[ "$scheme://$host" = "$NEARZERO_GIT_ORIGIN" ] || exit 1
case "$1" in
  Username*) printf '%s\\n' "$NEARZERO_GIT_USERNAME" ;;
  Password*) printf '%s\\n' "$NEARZERO_GIT_PASSWORD" ;;
  *) exit 1 ;;
esac
`;

/** The name of a fetch's askpass helper in the service's folder. */
export const ASKPASS_PREFIX = ".git-askpass-";

/**
 * What the helper needs, through the environment: where it is, the origin it answers for, and
 * the credentials it answers with. The password is listed for redaction.
 */
export function askpassEnv(
  file: string,
  url: string,
  auth: { username: string; password: string },
): { env: Record<string, string>; secrets: string[] } {
  return {
    env: {
      GIT_ASKPASS: file,
      NEARZERO_GIT_ORIGIN: new URL(url).origin,
      NEARZERO_GIT_USERNAME: auth.username,
      NEARZERO_GIT_PASSWORD: auth.password,
    },
    secrets: [auth.password],
  };
}

export class GitError extends Error {
  /** Why, for the control plane (RUNNER_FAILURE_REASONS), when the output says so. */
  readonly reason: string | null;
  /** What the reason is about: the submodule that failed, by path or address (32.29a). */
  readonly detail: string | null;
  constructor(message: string, reason: string | null = null, detail: string | null = null) {
    super(message);
    this.name = "GitError";
    this.reason = reason;
    this.detail = detail;
  }
}

const FETCH_TIMEOUT_MS = 15 * 60_000;

export interface GitContext {
  /** The service's folder: source/ and known_hosts live in it. */
  folder: string;
  home: string;
  signal: AbortSignal;
  onOutput: (text: string) => void;
}

/** A refusal of the credentials, or a prompt for some that got none. */
const AUTH_REFUSED =
  /could not read (Username|Password)|Authentication failed|terminal prompts disabled|Invalid username or password|HTTP Basic: Access denied|returned error: 40[13]\b/i;
const NOT_FOUND = /Repository not found|repository '[^']*' not found/i;
const SSH_REFUSED = /Permission denied \(publickey\)/i;

/**
 * The submodule git's words name as the one it couldn't clone: its path in the repository
 * ("Failed to clone 'lib/private'"), else its address without any login in it.
 */
export function submoduleNamed(output: string): string | null {
  const path = /Failed to clone '([^'\n]+)'/i.exec(output)?.[1];
  if (path) return path;
  const url = /clone of '([^'\n]+)' into submodule path/i.exec(output)?.[1];
  if (url) return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1");
  return null;
}

/** A submodule refused or not found (32.29a): tagged as the submodule's, naming it. */
function submoduleFailure(
  output: string,
  what: string,
  withProvider: boolean,
): { message: string; reason: string; detail: string | null } | null {
  const refused = AUTH_REFUSED.test(output) || NOT_FOUND.test(output);
  const keyRefused = SSH_REFUSED.test(output);
  if (!refused && !keyRefused) return null;
  const name = submoduleNamed(output);
  const which = name ? `the submodule ${name}` : "a submodule";
  const message = keyRefused
    ? `${what} failed: the server refused the SSH key for ${which}. A deploy key reads only its own repository: make the submodule public, or use a key that can read both.`
    : withProvider
      ? `${what} failed: the Git host refused the connected Git provider's access token for ${which}.`
      : `${what} failed: ${which} is private or doesn't exist. Make it public, or use an SSH URL with a deploy key that can read it.`;
  return { message, reason: RUNNER_FAILURE_REASONS.gitSubmodule, detail: name };
}

function explain(
  result: CommandResult,
  what: string,
  withProvider: boolean,
  submodules = false,
): { message: string; reason: string | null; detail?: string | null } {
  const output = result.output.trim();
  if (submodules) {
    const failed = submoduleFailure(output, what, withProvider);
    if (failed) return failed;
  }
  if (AUTH_REFUSED.test(output)) {
    // A connected provider's token was refused: an SSH URL is never the answer (spec 32.27a).
    return withProvider
      ? {
          message: `${what} failed: the Git host refused the connected Git provider's access token.`,
          reason: RUNNER_FAILURE_REASONS.gitAuth,
        }
      : {
          message: `${what} failed: the repository is private or doesn't exist. Use an SSH URL with a deploy key, or connect a Git provider.`,
          reason: RUNNER_FAILURE_REASONS.gitAuth,
        };
  }
  if (SSH_REFUSED.test(output)) {
    return {
      message: `${what} failed: the server refused the SSH key. Add the key's public half as a deploy key on the repository.`,
      reason: RUNNER_FAILURE_REASONS.gitSshKey,
    };
  }
  if (NOT_FOUND.test(output)) {
    return withProvider
      ? {
          message: `${what} failed: the Git host says the repository doesn't exist, or the connected Git provider's access token can't see it.`,
          reason: RUNNER_FAILURE_REASONS.gitNotFound,
        }
      : {
          message: `${what} failed: the repository is private or doesn't exist. Use an SSH URL with a deploy key, or connect a Git provider.`,
          reason: RUNNER_FAILURE_REASONS.gitNotFound,
        };
  }
  const plain = (message: string) => ({ message, reason: null });
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(output)) {
    return plain(
      `${what} failed: the Git host's key changed since the last deploy. If that's expected, remove the service's saved host key by changing its source, then deploy again.`,
    );
  }
  if (/couldn't find remote ref|Remote branch .* not found|not our ref/i.test(output)) {
    return plain(`${what} failed: the branch, tag or commit doesn't exist in the repository.`);
  }
  if (/Could not resolve host|Connection timed out|Connection refused/i.test(output)) {
    return plain(`${what} failed: the Git host can't be reached from this server.`);
  }
  if (result.timedOut) return plain(`${what} took more than 15 minutes and was stopped.`);
  return plain(`${what} failed (exit code ${result.exitCode ?? "none"}).`);
}

export async function fetchRepository(spec: GitFetch, context: GitContext): Promise<GitFetched> {
  const source = join(context.folder, "source");
  await rm(source, { recursive: true, force: true });
  await mkdir(source, { recursive: true, mode: 0o755 });
  await mkdir(context.home, { recursive: true, mode: 0o700 });
  const secrets = spec.sshPrivateKey ? [spec.sshPrivateKey] : [];
  const env: Record<string, string> = {
    HOME: context.home,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const httpAuth = spec.httpAuth && /^https?:\/\//.test(spec.url) ? spec.httpAuth : null;
  if (httpAuth) {
    const auth = httpAuthConfig(spec.url, httpAuth);
    Object.assign(env, auth.env);
    secrets.push(...auth.secrets);
  }
  let keyFile: string | null = null;
  let askpassFile: string | null = null;
  const git = async (
    args: string[],
    what: string,
    quiet = false,
    retry = false,
    submodules = false,
  ) => {
    for (let next = 2; ; next++) {
      const result = await runCommand({
        argv: ["git", ...args],
        cwd: source,
        env,
        timeoutMs: FETCH_TIMEOUT_MS,
        secrets,
        signal: context.signal,
        ...(quiet ? {} : { onOutput: (text: string) => context.onOutput(text) }),
      });
      if (result.cancelled) throw new GitError("Cancelled.");
      if (result.exitCode === 0) return result.output.trim();
      // A dropped connection or a busy host is tried again (R2-08); a real refusal isn't.
      if (retry && next <= MAX_ATTEMPTS && !result.timedOut && looksTransient(result.output)) {
        context.onOutput(
          `${what} failed with what looks like a passing network problem; ${retryWords(next)}.\n`,
        );
        await pause(retryDelaySeconds(next), context.signal);
        if (context.signal.aborted) throw new GitError("Cancelled.");
        continue;
      }
      const explained = explain(result, what, httpAuth !== null, submodules);
      throw new GitError(explained.message, explained.reason, explained.detail ?? null);
    }
  };
  try {
    if (httpAuth) {
      // Made for this fetch only and removed below, whatever happens (spec 32.27a).
      askpassFile = join(context.folder, `${ASKPASS_PREFIX}${crypto.randomUUID()}`);
      await writeFile(askpassFile, ASKPASS_SCRIPT, { mode: 0o700 });
      const helper = askpassEnv(askpassFile, spec.url, httpAuth);
      Object.assign(env, helper.env);
      secrets.push(...helper.secrets);
    }
    if (spec.sshPrivateKey) {
      keyFile = join(context.folder, `.deploy-key-${crypto.randomUUID()}`);
      const key = spec.sshPrivateKey.endsWith("\n")
        ? spec.sshPrivateKey
        : `${spec.sshPrivateKey}\n`;
      await writeFile(keyFile, key, { mode: 0o600 });
      env.GIT_SSH_COMMAND = [
        "ssh",
        "-i",
        keyFile,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        `UserKnownHostsFile=${join(context.folder, "known_hosts")}`,
        "-o",
        "ConnectTimeout=20",
      ].join(" ");
    } else {
      env.GIT_SSH_COMMAND =
        "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20";
    }
    const ref = spec.commit ?? (spec.tag ? `refs/tags/${spec.tag}` : `refs/heads/${spec.branch}`);
    const shown = spec.commit
      ? spec.commit.slice(0, 7)
      : spec.tag
        ? `tag ${spec.tag}`
        : spec.branch;
    if (!spec.announced) context.onOutput(`Fetching ${shown} from ${spec.url}\n`);
    await git(["init", "--quiet"], "Preparing the source folder", true);
    await git(["remote", "add", "origin", "--", spec.url], "Preparing the source folder", true);
    try {
      await git(
        ["fetch", "--depth", "1", "--no-tags", "origin", ref],
        "Fetching the repository",
        false,
        true,
      );
    } catch (error) {
      // Some hosts don't serve single commits; fall back to the branch (or the pull request's
      // ref) and look for it there.
      if (!spec.commit) throw error;
      const fallback = spec.ref ?? `refs/heads/${spec.branch}`;
      context.onOutput(
        `The host didn't serve commit ${shown} directly; fetching ${spec.ref ?? spec.branch}.\n`,
      );
      await git(
        ["fetch", "--depth", "50", "--no-tags", "origin", fallback],
        "Fetching the repository",
        false,
        true,
      );
      await git(["cat-file", "-e", `${spec.commit}^{commit}`], `Finding commit ${shown}`, true);
    }
    await git(
      ["-c", "advice.detachedHead=false", "checkout", "--quiet", spec.commit ?? "FETCH_HEAD"],
      "Checking out the source",
    );
    if (spec.submodules) {
      context.onOutput("Fetching submodules\n");
      await git(
        ["submodule", "update", "--init", "--recursive", "--depth", "1"],
        "Fetching submodules",
        false,
        true,
        true,
      );
    }
    const commit = await git(["rev-parse", "HEAD"], "Reading the commit", true);
    const subject = await git(["log", "-1", "--format=%s"], "Reading the commit", true);
    context.onOutput(`Checked out ${commit.slice(0, 7)}: ${subject}\n`);
    // The history isn't needed to build; it only makes the build context bigger.
    await rm(join(source, ".git"), { recursive: true, force: true });
    for (const link of await dropOutsideLinks(source)) {
      context.onOutput(`Left out ${link}: it is a link to somewhere outside the repository.\n`);
    }
    return { commit, subject, branch: spec.branch };
  } finally {
    if (keyFile) await rm(keyFile, { force: true });
    if (askpassFile) await rm(askpassFile, { force: true });
  }
}
