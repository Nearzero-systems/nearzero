import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_FAILURE_REASONS } from "@nearzero/shared";
import type { Server } from "bun";
import { toRunnerError } from "../src/commands.ts";
import {
  ASKPASS_PREFIX,
  ASKPASS_SCRIPT,
  askpassEnv,
  fetchRepository,
  GitError,
  httpAuthConfig,
  submoduleNamed,
} from "../src/sources/git.ts";

/**
 * Clones through a connected Git provider (spec 16, 6.5, 32.27a): the provider's short-lived
 * credentials reach git as an Authorization header for the repository's own host and through an
 * askpass helper made for the fetch, never in the URL, an argument or a file's contents, and never
 * in anything printed. Checked against a real git smart-HTTP server (git http-backend behind a
 * small Basic-auth gate): one that challenges with a 401, and one that only takes the header.
 */

const USER = "x-access-token";
const TOKEN = "ghs_very_secret_installation_token";

let root: string;
let server: Server<undefined>;
/** Answers 403 without a challenge when the header is missing: only the header works. */
let headerOnly: Server<undefined>;
let commit = "";
/** What each server saw: requests that came with credentials, and ones that came without. */
const seen = {
  challenge: { withCredentials: 0, without: 0 },
  headerOnly: { withCredentials: 0, without: 0 },
};

async function run(
  argv: string[],
  cwd: string,
  input?: Uint8Array,
  env: Record<string, string> = {},
) {
  const proc = Bun.spawn(argv, {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, ...env },
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0 && !input) throw new Error(`${argv.join(" ")} failed: ${err}`);
  return new Uint8Array(out);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "nz-git-auth-"));
  const work = join(root, "work");
  await run(["git", "init", "--quiet", "-b", "main", work], root);
  await Bun.write(join(work, "index.html"), "<h1>hello</h1>\n");
  await run(["git", "add", "."], work);
  await run(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--quiet",
      "-m",
      "First page",
    ],
    work,
  );
  commit = new TextDecoder().decode(await run(["git", "rev-parse", "HEAD"], work)).trim();
  await run(["git", "clone", "--quiet", "--bare", work, join(root, "repos", "app.git")], root);
  const expected = `Basic ${Buffer.from(`${USER}:${TOKEN}`).toString("base64")}`;
  const gate = (kind: keyof typeof seen) => async (request: Request) => {
    const authorization = request.headers.get("authorization");
    if (authorization) seen[kind].withCredentials++;
    else seen[kind].without++;
    if (authorization !== expected) {
      return kind === "challenge"
        ? new Response("auth required", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="git"' },
          })
        : new Response("forbidden", { status: 403 });
    }
    return backend(request);
  };
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: gate("challenge") });
  headerOnly = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: gate("headerOnly") });
});

/** git http-backend for one request (CGI: headers, a blank line, then the body). */
async function backend(request: Request, projects = join(root, "repos")): Promise<Response> {
  const url = new URL(request.url);
  const body = new Uint8Array(await request.arrayBuffer());
  const output = await run(["git", "http-backend"], root, body, {
    GIT_PROJECT_ROOT: projects,
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: url.pathname,
    QUERY_STRING: url.search.slice(1),
    REQUEST_METHOD: request.method,
    CONTENT_TYPE: request.headers.get("content-type") ?? "",
    CONTENT_LENGTH: String(body.length),
    GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
    REMOTE_USER: USER,
  });
  let split = -1;
  for (let index = 0; index < output.length - 3; index++) {
    if (
      output[index] === 13 &&
      output[index + 1] === 10 &&
      output[index + 2] === 13 &&
      output[index + 3] === 10
    ) {
      split = index;
      break;
    }
  }
  const head = new TextDecoder().decode(output.slice(0, split));
  const headers = new Headers();
  let status = 200;
  for (const line of head.split("\r\n")) {
    const [name, ...rest] = line.split(":");
    if (!name) continue;
    if (name.toLowerCase() === "status") status = Number.parseInt(rest.join(":").trim(), 10);
    else headers.set(name, rest.join(":").trim());
  }
  return new Response(output.slice(split + 4), { status, headers });
}

afterAll(async () => {
  server?.stop(true);
  headerOnly?.stop(true);
  await rm(root, { recursive: true, force: true });
});

const realPath = process.env.PATH ?? "";
afterEach(() => {
  process.env.PATH = realPath;
  for (const counts of Object.values(seen)) {
    counts.withCredentials = 0;
    counts.without = 0;
  }
});

/**
 * Puts a git in front of the real one that drops the configuration given through the
 * environment, as a git older than 2.31 ignores it. It writes down every argument it was given,
 * and the permissions of the askpass helper it was handed.
 */
async function oldGit(): Promise<{ argumentsLog: string; helperLog: string }> {
  const real = Bun.which("git");
  if (!real) throw new Error("git is needed for this test");
  const bin = await mkdtemp(join(root, "old-git-"));
  const argumentsLog = join(bin, "arguments.log");
  const helperLog = join(bin, "helper.log");
  await Bun.write(
    join(bin, "git"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${argumentsLog}'`,
      `if [ -n "$GIT_ASKPASS" ] && [ "$GIT_ASKPASS" != /bin/false ]; then ls -ln "$GIT_ASKPASS" >> '${helperLog}'; fi`,
      "unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0",
      `exec '${real}' "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${realPath}`;
  return { argumentsLog, helperLog };
}

/** Every file under a folder, as text, to show the token was never written down. */
async function filesUnder(folder: string): Promise<string> {
  const parts: string[] = [];
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    parts.push(await readFile(join(entry.parentPath, entry.name), "latin1"));
  }
  return parts.join("\n");
}

async function helpersLeft(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter((name) => name.startsWith(ASKPASS_PREFIX));
}

function context(folder: string, printed: string[], signal = new AbortController().signal) {
  return {
    folder,
    home: join(root, "home"),
    signal,
    onOutput: (text: string) => printed.push(text),
  };
}

function expectNoSecret(text: string) {
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(Buffer.from(`${USER}:${TOKEN}`).toString("base64"));
}

describe("cloning with a provider's credentials", () => {
  test("the header is scoped to the repository's host and the token is listed for redaction", () => {
    const config = httpAuthConfig("https://github.com/acme/web.git", {
      username: USER,
      password: TOKEN,
    });
    expect(config.env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraHeader");
    expect(config.env.GIT_CONFIG_VALUE_0).toStartWith("Authorization: Basic ");
    expect(config.secrets).toContain(TOKEN);
  });

  test("a private repository fetches with the header; nothing printed or stored holds the token", async () => {
    const folder = join(root, "service");
    const url = `http://127.0.0.1:${server.port}/app.git`;
    const printed: string[] = [];
    const fetched = await fetchRepository(
      { url, branch: "main", httpAuth: { username: USER, password: TOKEN }, submodules: false },
      {
        folder,
        home: join(root, "home"),
        signal: new AbortController().signal,
        onOutput: (text) => printed.push(text),
      },
    );
    expect(fetched.commit).toBe(commit);
    expect(fetched.subject).toBe("First page");
    expect(await readFile(join(folder, "source", "index.html"), "utf8")).toContain("hello");
    // The header went with the first request, so the host never had to ask.
    expect(seen.challenge.without).toBe(0);
    expect(await helpersLeft(folder)).toEqual([]);
    const log = printed.join("");
    expect(log).toContain(`from ${url}`);
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(Buffer.from(`${USER}:${TOKEN}`).toString("base64"));
  });

  test("without the credentials the same fetch is refused", async () => {
    const url = `http://127.0.0.1:${server.port}/app.git`;
    await expect(
      fetchRepository(
        { url, branch: "main", submodules: false },
        {
          folder: join(root, "service-2"),
          home: join(root, "home"),
          signal: new AbortController().signal,
          onOutput: () => {},
        },
      ),
    ).rejects.toThrow("private or doesn't exist");
  });

  test("a refusal says why in a code, and never suggests SSH for a provider's token", async () => {
    const url = `http://127.0.0.1:${server.port}/app.git`;
    const printed: string[] = [];
    const folder = join(root, "service-refused");
    const refused = await fetchRepository(
      {
        url,
        branch: "main",
        httpAuth: { username: USER, password: "ghs_wrong" },
        submodules: false,
      },
      context(folder, printed),
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(GitError);
    expect((refused as GitError).reason).toBe(RUNNER_FAILURE_REASONS.gitAuth);
    expect((refused as GitError).message).toBe(
      "Fetching the repository failed: the Git host refused the connected Git provider's access token.",
    );
    expect((refused as GitError).message).not.toContain("SSH");
    expect(await helpersLeft(folder)).toEqual([]);
    // Without credentials the old words stay, with the same code.
    const anonymous = await fetchRepository(
      { url, branch: "main", submodules: false },
      context(join(root, "service-anonymous"), []),
    ).catch((error: unknown) => error);
    expect((anonymous as GitError).reason).toBe(RUNNER_FAILURE_REASONS.gitAuth);
  });
});

describe("the askpass helper (spec 32.27a)", () => {
  test("a host that never gets the header (a git that ignores configuration from the environment) gets the credentials through askpass", async () => {
    const { argumentsLog, helperLog } = await oldGit();
    const folder = join(root, "service-askpass");
    const url = `http://127.0.0.1:${server.port}/app.git`;
    const printed: string[] = [];
    const fetched = await fetchRepository(
      { url, branch: "main", httpAuth: { username: USER, password: TOKEN }, submodules: false },
      context(folder, printed),
    );
    expect(fetched.commit).toBe(commit);
    expect(await readFile(join(folder, "source", "index.html"), "utf8")).toContain("hello");
    // No header came: the host challenged, and the credentials came from askpass.
    expect(seen.challenge.without).toBeGreaterThan(0);
    expect(seen.challenge.withCredentials).toBeGreaterThan(0);
    // The helper git was handed: the owner's only, read, write and run (0700).
    const helper = await readFile(helperLog, "utf8");
    expect(helper).toContain(ASKPASS_PREFIX);
    for (const line of helper.trim().split("\n")) expect(line).toStartWith("-rwx------");
    const log = printed.join("");
    expectNoSecret(log);
    // Not in any argument git was given, and not in any file left in the service's folder.
    const argv = await readFile(argumentsLog, "utf8");
    expect(argv).toContain("fetch --depth 1");
    expectNoSecret(argv);
    expect(await helpersLeft(folder)).toEqual([]);
    expectNoSecret(await filesUnder(folder));
  });

  test("with that old git, a wrong token is still refused, with its code", async () => {
    await oldGit();
    const url = `http://127.0.0.1:${server.port}/app.git`;
    const refused = await fetchRepository(
      {
        url,
        branch: "main",
        httpAuth: { username: USER, password: "ghs_wrong" },
        submodules: false,
      },
      context(join(root, "service-old-wrong"), []),
    ).catch((error: unknown) => error);
    expect((refused as GitError).reason).toBe(RUNNER_FAILURE_REASONS.gitAuth);
  });

  test("a host that only takes the header (no 401 challenge) still fetches", async () => {
    const folder = join(root, "service-header-only");
    const url = `http://127.0.0.1:${headerOnly.port}/app.git`;
    const printed: string[] = [];
    const fetched = await fetchRepository(
      { url, branch: "main", httpAuth: { username: USER, password: TOKEN }, submodules: false },
      context(folder, printed),
    );
    expect(fetched.commit).toBe(commit);
    expect(seen.headerOnly.without).toBe(0);
    expect(seen.headerOnly.withCredentials).toBeGreaterThan(0);
    expectNoSecret(printed.join(""));
    expect(await helpersLeft(folder)).toEqual([]);
    expectNoSecret(await filesUnder(folder));
  });

  test("the helper is mode 0700, holds no secret, and answers only for the repository's origin", async () => {
    const file = join(root, `${ASKPASS_PREFIX}check`);
    await Bun.write(file, ASKPASS_SCRIPT);
    await chmod(file, 0o700);
    expect(ASKPASS_SCRIPT).not.toContain(TOKEN);
    const helper = askpassEnv(file, "https://github.com/acme/web.git", {
      username: USER,
      password: TOKEN,
    });
    expect(helper.secrets).toEqual([TOKEN]);
    expect(helper.env.NEARZERO_GIT_ORIGIN).toBe("https://github.com");
    const ask = async (prompt: string) => {
      const proc = Bun.spawn([file, prompt], {
        env: { PATH: realPath, ...helper.env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(proc.stdout).text();
      return { out, code: await proc.exited };
    };
    expect(await ask("Username for 'https://github.com': ")).toEqual({ out: `${USER}\n`, code: 0 });
    expect(await ask(`Password for 'https://${USER}@github.com': `)).toEqual({
      out: `${TOKEN}\n`,
      code: 0,
    });
    // Somewhere a redirect led to, or another port: nothing.
    expect(await ask("Password for 'https://x@evil.example': ")).toEqual({ out: "", code: 1 });
    expect(await ask("Password for 'https://x@github.com:8443': ")).toEqual({ out: "", code: 1 });
    expect(await ask("Password for 'http://x@github.com': ")).toEqual({ out: "", code: 1 });
  });

  test("the helper is removed after a cancel too", async () => {
    const url = `http://127.0.0.1:${server.port}/app.git`;
    const cancelled = new AbortController();
    cancelled.abort();
    const stopped = join(root, "service-cancelled");
    await expect(
      fetchRepository(
        { url, branch: "main", httpAuth: { username: USER, password: TOKEN }, submodules: false },
        context(stopped, [], cancelled.signal),
      ),
    ).rejects.toThrow("Cancelled.");
    expect(await helpersLeft(stopped)).toEqual([]);
  });
});

describe("a submodule that can't be fetched (spec 32.29a)", () => {
  /**
   * Publishes a repository whose submodule at `path` points at `url`, as a bare repository the
   * servers serve, and answers its name there.
   */
  async function withSubmodule(name: string, path: string, url: string): Promise<string> {
    const work = join(root, `work-${name}`);
    await run(["git", "init", "--quiet", "-b", "main", work], root);
    await Bun.write(join(work, "index.html"), "<h1>with a submodule</h1>\n");
    await Bun.write(
      join(work, ".gitmodules"),
      `[submodule "${path}"]\n\tpath = ${path}\n\turl = ${url}\n`,
    );
    await run(["git", "add", "index.html", ".gitmodules"], work);
    // The submodule's commit: any commit will do, since it is never reached.
    await run(["git", "update-index", "--add", "--cacheinfo", `160000,${commit},${path}`], work);
    await run(
      [
        "git",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=t@example.com",
        "commit",
        "--quiet",
        "-m",
        "Add a submodule",
      ],
      work,
    );
    await run(
      ["git", "clone", "--quiet", "--bare", work, join(root, "repos", `${name}.git`)],
      root,
    );
    return `${name}.git`;
  }

  test("one the token can't see is tagged as the submodule's, naming its path, not as a refused token", async () => {
    const repository = await withSubmodule(
      "super-missing",
      "lib/private",
      `http://127.0.0.1:${server.port}/private-lib.git`,
    );
    const printed: string[] = [];
    const folder = join(root, "service-submodule");
    const failed = await fetchRepository(
      {
        url: `http://127.0.0.1:${server.port}/${repository}`,
        branch: "main",
        httpAuth: { username: USER, password: TOKEN },
        submodules: true,
      },
      context(folder, printed),
    ).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(GitError);
    const error = failed as GitError;
    expect(error.reason).toBe(RUNNER_FAILURE_REASONS.gitSubmodule);
    expect(error.detail).toBe("lib/private");
    expect(error.message).toBe(
      "Fetching submodules failed: the Git host refused the connected Git provider's access token for the submodule lib/private.",
    );
    expect(error.message).not.toContain("SSH");
    // The repository itself was fetched first.
    expect(printed.join("")).toContain("Fetching submodules");
    expectNoSecret(printed.join(""));
    expect(await helpersLeft(folder)).toEqual([]);
    // What reaches the control plane: the reason and the path, beside the words.
    expect(toRunnerError(error, new AbortController().signal)).toEqual({
      code: "failed",
      message: error.message,
      reason: RUNNER_FAILURE_REASONS.gitSubmodule,
      detail: "lib/private",
    });
  });

  test("one on another host that refuses is tagged too; without a provider the words say what to do", async () => {
    const repository = await withSubmodule(
      "super-elsewhere",
      "vendor/tools",
      `http://127.0.0.1:${headerOnly.port}/app.git`,
    );
    const url = `http://127.0.0.1:${server.port}/${repository}`;
    const provider = await fetchRepository(
      { url, branch: "main", httpAuth: { username: USER, password: TOKEN }, submodules: true },
      context(join(root, "service-elsewhere"), []),
    ).catch((error: unknown) => error);
    expect((provider as GitError).reason).toBe(RUNNER_FAILURE_REASONS.gitSubmodule);
    expect((provider as GitError).detail).toBe("vendor/tools");
    // The other host never got the credentials: they go only to the repository's own origin.
    expect(seen.headerOnly.withCredentials).toBe(0);

    // A public repository whose submodule is private, fetched without signing in.
    const publicFolder = join(root, "repos-public");
    await run(
      [
        "git",
        "clone",
        "--quiet",
        "--bare",
        join(root, "repos", repository),
        join(publicFolder, repository),
      ],
      root,
    );
    const open = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => backend(request, publicFolder),
    });
    try {
      const anonymous = await fetchRepository(
        { url: `http://127.0.0.1:${open.port}/${repository}`, branch: "main", submodules: true },
        context(join(root, "service-anonymous-submodule"), []),
      ).catch((error: unknown) => error);
      expect((anonymous as GitError).reason).toBe(RUNNER_FAILURE_REASONS.gitSubmodule);
      expect((anonymous as GitError).message).toBe(
        "Fetching submodules failed: the submodule vendor/tools is private or doesn't exist. Make it public, or use an SSH URL with a deploy key that can read it.",
      );
    } finally {
      open.stop(true);
    }
  });

  test("git's words name the submodule: its path, else its address without a login", () => {
    expect(
      submoduleNamed(
        [
          "Cloning into '/srv/apps/web/source/lib/private'...",
          "remote: Repository not found.",
          "fatal: repository 'https://github.com/acme/private.git/' not found",
          "fatal: clone of 'https://github.com/acme/private.git' into submodule path '/srv/apps/web/source/lib/private' failed",
          "Failed to clone 'lib/private'. Retry scheduled",
          "Failed to clone 'lib/private' a second time, aborting",
        ].join("\n"),
      ),
    ).toBe("lib/private");
    expect(
      submoduleNamed(
        "fatal: clone of 'https://user:secret@git.example.com/x.git' into submodule path '/s/x' failed",
      ),
    ).toBe("https://git.example.com/x.git");
    expect(submoduleNamed("fatal: something else")).toBeNull();
  });
});
