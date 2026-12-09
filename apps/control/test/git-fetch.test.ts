import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { RUNNER_FAILURE_REASONS } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import {
  cannotSeeMessage,
  failedSubmodule,
  gitFetchTiming,
  privateUrlMessage,
  refusalOf,
} from "../src/deploys/git-fetch.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { readLogText } from "../src/deploys/log.ts";
import { forgetInstallationTokens } from "../src/git-providers/github.ts";
import { repositoryAtProvider } from "../src/git-providers/lookup.ts";
import { registerGitAccountObjects } from "../src/git-providers/records.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { RunnerCommandError } from "../src/runners/hub.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { FakeGitHosts } from "./support/fake-git-hosts.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Fetching a Git source for a deploy (spec 32.27a) against a fake runner and fake Git hosts: the
 * log names the access used; a refused provider token is forgotten, checked with a new one and
 * fetched again after a pause (3 fetches at most); a connection that can't see the repository
 * fails naming the account and the repository, never suggesting SSH; a refused URL source points
 * at a connected provider that sees it, only one the person may use; and the new-application
 * page's lookup by address, with its access rules.
 */

setDefaultTimeout(60_000);

let h: Harness;
let hosts: FakeGitHosts;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;

const REFUSED =
  "Fetching the repository failed: the Git host refused the connected Git provider's access token.";
const OLD_RUNNER_WORDS =
  "Fetching the repository failed: the repository is private or doesn't exist. Use an SSH URL with a deploy key, or connect a Git provider.";

/** What the runner throws for a refusal: its words, and its reason unless it is an old one. */
function refusal(message = REFUSED, reason: string | null = RUNNER_FAILURE_REASONS.gitAuth) {
  return Object.assign(new Error(message), { code: "failed", ...(reason ? { reason } : {}) });
}

/** What a runner from 32.29a throws when a submodule can't be fetched: the reason and which. */
function submoduleRefusal(detail: string | null = "lib/private") {
  return Object.assign(
    new Error(
      "Fetching submodules failed: the Git host refused access to the submodule lib/private with the connected Git provider's access token.",
    ),
    {
      code: "failed",
      reason: RUNNER_FAILURE_REASONS.gitSubmodule,
      ...(detail ? { detail } : {}),
    },
  );
}

/** The source.git handler: each call takes the next answer; the last one repeats. */
function fetches(answers: ("ok" | Error | (() => Error | "ok"))[]) {
  let call = 0;
  runner.extraHandlers.set("source.git", async (params, write) => {
    const answer = answers[Math.min(call++, answers.length - 1)];
    const now = typeof answer === "function" ? answer() : answer;
    runner.commands.push({ kind: "source.git:seen", params });
    if (now !== "ok") throw now;
    if (!params.announced) write(`Fetching ${params.branch} from ${params.url}\n`);
    write("Checked out 0123456: Add the home page\n");
    return { commit: runner.headCommit, subject: "Add the home page", branch: params.branch };
  });
}

function fetchCalls() {
  return runner.commands.filter((command) => command.kind === "source.git:seen");
}

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  registerGitAccountObjects(objects);
  h = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    consoleUrl: "https://nz.example.com",
    extra: { objects },
  });
  const outside = h.services.http;
  h.services.http = (input, init) =>
    hosts.handles(String(input)) ? hosts.fetch(String(input), init) : outside(input, init);
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
  gitFetchTiming.scale = 0.01;
});

afterAll(async () => {
  gitFetchTiming.scale = 1;
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, router_route, project, git_provider, git_provider_flow cascade`.execute(
    h.test.db,
  );
  hosts = new FakeGitHosts();
  forgetInstallationTokens();
  runner.containers.clear();
  runner.images.clear();
  runner.routes.clear();
  runner.commands.length = 0;
  runner.extraHandlers.delete("source.git");
  h.services.hostnameProviders = new HostnameProviders();
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

afterEach(() => {
  runner.extraHandlers.delete("source.git");
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

/** The whole GitHub App flow: manifest, conversion, install. */
async function connectGithub(browser: Browser) {
  const started = await browser.post("/git-providers/github/manifest", { organization: "acme" });
  expect(started.status).toBe(200);
  const state = new URL(started.body.action).searchParams.get("state") as string;
  const created = await browser.post("/git-providers/github/manifest/complete", {
    code: hosts.github.manifestCode,
    state,
  });
  expect(created.status).toBe(201);
  const installState = new URL(created.body.installUrl).searchParams.get("state");
  const installed = await browser.post("/git-providers/github/installations", {
    installationId: hosts.github.installationId,
    state: installState,
    setupAction: "install",
  });
  expect(installed.status).toBe(200);
  return installed.body.provider as { id: string; account: string };
}

async function app() {
  const { environments, projectId } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings: { servicePort: 3000 },
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return { id, projectId };
}

async function providerApp(providerId: string, repository = "acme/web") {
  const service = await app();
  const saved = await owner.put(`/services/${service.id}/git-source`, { providerId, repository });
  expect(saved.status).toBe(200);
  return service;
}

async function urlApp(url: string, sshKeyId: string | null = null) {
  const service = await app();
  const saved = await owner.put(`/services/${service.id}/source`, {
    type: "git",
    url,
    branch: "main",
    ...(sshKeyId ? { sshKeyId } : {}),
  });
  expect(saved.status).toBe(200);
  return service;
}

async function deployAndRun(serviceId: string, browser = owner) {
  const reply = await browser.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  await runJobs();
  const deployment = (await owner.get(`/deployments/${reply.body.deployment.id}`)).body
    .deployment as { id: string; status: string; error: string | null };
  return { deployment, log: (await readLogText(h.test.db, deployment.id)).text };
}

describe("which access the log names (spec 32.27a)", () => {
  test("a provider source: the GitHub connection and its account", async () => {
    const github = await connectGithub(owner);
    const { id } = await providerApp(github.id);
    fetches(["ok"]);
    const { deployment, log } = await deployAndRun(id);
    expect(deployment.status).toBe("active");
    expect(log).toContain(
      "Fetching main from https://github.com/acme/web.git with the GitHub connection acme",
    );
    // The runner was told the line is logged, so it doesn't print its own.
    expect(fetchCalls()[0]?.params.announced).toBe(true);
    expect(log).not.toContain(hosts.github.token);
  });

  test("a URL source: without signing in, or with the SSH key it names", async () => {
    const { id } = await urlApp("https://git.example.test/acme/web.git");
    fetches(["ok"]);
    const anonymous = await deployAndRun(id);
    expect(anonymous.deployment.status).toBe("active");
    expect(anonymous.log).toContain(
      "Fetching main from https://git.example.test/acme/web.git without signing in",
    );

    const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "deploy" });
    const key = await owner.post("/ssh-keys", {
      name: "deploy",
      publicKey: generated.body.publicKey,
      privateKey: generated.body.privateKey,
    });
    expect(key.status).toBe(201);
    const keyed = await urlApp("git@git.example.test:acme/api.git", key.body.key.id);
    const withKey = await deployAndRun(keyed.id);
    expect(withKey.deployment.status).toBe("active");
    expect(withKey.log).toContain(
      "Fetching main from git@git.example.test:acme/api.git with the SSH key deploy",
    );
    expect(withKey.log).not.toContain(generated.body.privateKey);
  });
});

describe("a refused provider token (spec 32.27a)", () => {
  test("is forgotten, a new one is checked and used after 3 seconds, and the second fetch succeeds", async () => {
    const github = await connectGithub(owner);
    const { id } = await providerApp(github.id);
    const minted = () => hosts.calls.filter((call) => call.url.endsWith("/access_tokens")).length;
    const before = minted();
    fetches([
      () => {
        // GitHub hands out a different token next time.
        hosts.github.token = "ghs_second_installation_token";
        return refusal();
      },
      "ok",
    ]);
    const { deployment, log } = await deployAndRun(id);
    expect(deployment.status).toBe("active");
    expect(minted()).toBe(before + 1);
    const calls = fetchCalls();
    expect(calls).toHaveLength(2);
    expect((calls[0]?.params.httpAuth as { password?: string } | undefined)?.password).toBe(
      "ghs_installation_token_abc123",
    );
    expect((calls[1]?.params.httpAuth as { password?: string } | undefined)?.password).toBe(
      "ghs_second_installation_token",
    );
    expect(log).toContain(
      "GitHub refused the access token; trying again in 3 seconds with a new one.",
    );
    expect(log.split("with the GitHub connection acme").length - 1).toBe(2);
    expect(log).not.toContain("ghs_second_installation_token");
  });

  test("an older runner's words are recognized as a refusal too", async () => {
    const github = await connectGithub(owner);
    const { id } = await providerApp(github.id);
    fetches([refusal(OLD_RUNNER_WORDS, null), "ok"]);
    const { deployment, log } = await deployAndRun(id);
    expect(deployment.status).toBe("active");
    expect(fetchCalls()).toHaveLength(2);
    expect(log).toContain("GitHub refused the access token; trying again in 3 seconds");
  });

  test("refused again: 6 seconds, then once more; after 3 refusals the deploy fails without suggesting SSH", async () => {
    const github = await connectGithub(owner);
    const { id } = await providerApp(github.id);
    fetches([refusal()]);
    const { deployment, log } = await deployAndRun(id);
    expect(deployment.status).toBe("failed");
    expect(fetchCalls()).toHaveLength(3);
    expect(log).toContain(
      "GitHub refused the access token; trying again in 3 seconds with a new one.",
    );
    expect(log).toContain("GitHub refused the access token again; trying once more in 6 seconds.");
    expect(deployment.error).toBe(
      "GitHub refused the access token 3 times, though the GitHub connection acme can see acme/web. Deploy again in a few minutes; if it keeps happening, reconnect acme in Settings → Git providers.",
    );
    expect(deployment.error).not.toContain("SSH");
  });

  test("a connection that can't see the repository fails at once, naming the account and the repository", async () => {
    const github = await connectGithub(owner);
    const { id } = await providerApp(github.id);
    fetches([
      () => {
        // Access to the repository was taken away on GitHub.
        hosts.github.repositories = hosts.github.repositories.filter(
          (item) => item.fullName !== "acme/web",
        );
        return refusal("x", RUNNER_FAILURE_REASONS.gitNotFound);
      },
    ]);
    const { deployment, log } = await deployAndRun(id);
    expect(deployment.status).toBe("failed");
    expect(fetchCalls()).toHaveLength(1);
    expect(deployment.error).toBe(
      "The GitHub connection acme can't see acme/web. On GitHub, give the Nearzero app access to that repository (Settings → Applications → Configure), then deploy again.",
    );
    expect(deployment.error).not.toContain("SSH");
    expect(log).not.toContain("trying again");
  });

  test("a repository the provider says it can't see before anything is fetched gets the same words, for each provider (32.29a)", async () => {
    const github = await connectGithub(owner);
    const gitlab = await owner.post("/git-providers/gitlab", {
      name: "GL",
      url: hosts.gitlab.base,
      accessToken: hosts.gitlab.accessToken,
    });
    expect(gitlab.status).toBe(201);
    const gitea = await owner.post("/git-providers/gitea", {
      name: "Team Gitea",
      url: hosts.gitea.base,
      accessToken: hosts.gitea.accessToken,
    });
    expect(gitea.status).toBe(201);
    const bitbucket = await owner.post("/git-providers/bitbucket", {
      name: "Acme Bitbucket",
      username: hosts.bitbucket.username,
      email: hosts.bitbucket.email,
      apiToken: hosts.bitbucket.apiToken,
    });
    expect(bitbucket.status).toBe(201);
    const cases = [
      { providerId: github.id, repository: "acme/web", host: hosts.github, label: "GitHub" },
      {
        providerId: gitlab.body.provider.id as string,
        repository: "group/web",
        host: hosts.gitlab,
        label: "GitLab",
      },
      {
        providerId: gitea.body.provider.id as string,
        repository: "team/web",
        host: hosts.gitea,
        label: "Gitea",
      },
      {
        providerId: bitbucket.body.provider.id as string,
        repository: "acme-ws/web",
        host: hosts.bitbucket,
        label: "Bitbucket",
      },
    ];
    fetches(["ok"]);
    for (const item of cases) {
      const { id } = await providerApp(item.providerId, item.repository);
      // Access was taken away on the host after the source was saved.
      item.host.repositories = item.host.repositories.filter(
        (repository) => repository.fullName !== item.repository,
      );
      runner.commands.length = 0;
      const { deployment, log } = await deployAndRun(id);
      expect(deployment.status).toBe("failed");
      expect(fetchCalls()).toHaveLength(0);
      expect(deployment.error).toStartWith(`The ${item.label} connection `);
      expect(deployment.error).toContain(` can't see ${item.repository}. On ${item.label}, `);
      expect(deployment.error).not.toContain("SSH");
      expect(log).not.toContain("trying again");
    }
    const [githubCase] = await h.test.db
      .selectFrom("deployment")
      .select("error")
      .where("error", "like", "The GitHub connection%")
      .execute();
    expect(githubCase?.error).toBe(
      "The GitHub connection acme can't see acme/web. On GitHub, give the Nearzero app access to that repository (Settings → Applications → Configure), then deploy again.",
    );
  });

  test("a submodule that can't be fetched fails at once, naming it, without retrying the token (32.29a)", async () => {
    const github = await connectGithub(owner);
    const { id } = await providerApp(github.id);
    const minted = () => hosts.calls.filter((call) => call.url.endsWith("/access_tokens")).length;
    const before = minted();
    fetches([submoduleRefusal()]);
    const { deployment, log } = await deployAndRun(id);
    expect(deployment.status).toBe("failed");
    expect(fetchCalls()).toHaveLength(1);
    expect(minted()).toBe(before);
    expect(deployment.error).toBe(
      "acme/web was fetched, but its submodule lib/private couldn't be: the connection acme can't read it. Give it access to that repository too, or make the submodule public.",
    );
    expect(log).not.toContain("trying again");
    expect(log).not.toContain("refused the access token");
    // Without a path or address from the runner, it still says what failed.
    fetches([submoduleRefusal(null)]);
    const unnamed = await deployAndRun(id);
    expect(unnamed.deployment.error).toBe(
      "acme/web was fetched, but one of its submodules couldn't be: the connection acme can't read it. Give it access to that repository too, or make the submodule public.",
    );
  });

  test("a URL source's submodule failure keeps the runner's words and suggests no connection (32.29a)", async () => {
    await connectGithub(owner);
    const { id } = await urlApp("https://github.com/acme/web.git");
    const failure = Object.assign(
      new Error(
        "Fetching submodules failed: the submodule lib/private is private or doesn't exist. Make it public, or use an SSH URL with a deploy key that can read it.",
      ),
      { code: "failed", reason: RUNNER_FAILURE_REASONS.gitSubmodule, detail: "lib/private" },
    );
    fetches([failure]);
    const { deployment } = await deployAndRun(id);
    expect(deployment.status).toBe("failed");
    expect(fetchCalls()).toHaveLength(1);
    expect(deployment.error).toBe(failure.message);
  });

  test("other failures aren't retried", async () => {
    const github = await connectGithub(owner);
    const { id } = await providerApp(github.id);
    fetches([
      Object.assign(
        new Error(
          "Fetching the repository failed: the branch, tag or commit doesn't exist in the repository.",
        ),
        { code: "failed" },
      ),
    ]);
    const { deployment } = await deployAndRun(id);
    expect(deployment.status).toBe("failed");
    expect(fetchCalls()).toHaveLength(1);
    expect(deployment.error).toContain("doesn't exist in the repository");
  });
});

describe("a refused URL source with a connected provider that sees it (spec 32.27a)", () => {
  test("the failure says which connection can see it; the source isn't switched", async () => {
    await connectGithub(owner);
    const { id } = await urlApp("https://github.com/acme/web.git");
    fetches([refusal(OLD_RUNNER_WORDS, RUNNER_FAILURE_REASONS.gitAuth)]);
    const { deployment, log } = await deployAndRun(id);
    expect(deployment.status).toBe("failed");
    expect(deployment.error).toBe(
      "acme/web is private. Your GitHub connection acme can see it: switch the source to it in Settings → Source.",
    );
    expect(log).toContain("Fetching main from https://github.com/acme/web.git without signing in");
    const service = await owner.get(`/services/${id}`);
    expect(service.body.service.settings.source).toMatchObject({
      type: "git",
      url: "https://github.com/acme/web.git",
    });
    // A repository the connection can't see keeps the runner's words.
    const other = await urlApp("https://github.com/acme/elsewhere.git");
    const plain = await deployAndRun(other.id);
    expect(plain.deployment.error).toBe(OLD_RUNNER_WORDS);
  });

  test("only a provider the person who deployed may use is named", async () => {
    const github = await connectGithub(owner);
    const { id, projectId } = await urlApp("https://github.com/acme/web.git");
    const member = await addMember(h, owner, "dev@example.com", {
      // Members deploy what they can reach by default.
      scope: { projectIds: [projectId] },
    });
    fetches([refusal(OLD_RUNNER_WORDS)]);
    const unshared = await deployAndRun(id, member);
    expect(unshared.deployment.status).toBe("failed");
    expect(unshared.deployment.error).toBe(OLD_RUNNER_WORDS);
    expect(unshared.log).not.toContain("GitHub connection");
    await owner.post(`/git-providers/${github.id}/share`, { shared: true });
    const shared = await deployAndRun(id, member);
    expect(shared.deployment.error).toContain("Your GitHub connection acme can see it");
  });
});

describe("POST /git-providers/lookup (spec 32.27a)", () => {
  test("finds the provider that sees a pasted address, in any of its spellings", async () => {
    const github = await connectGithub(owner);
    for (const url of [
      "https://github.com/acme/web",
      "https://github.com/acme/web.git",
      "https://GitHub.com/acme/web/",
      "git@github.com:acme/web.git",
    ]) {
      const reply = await owner.post("/git-providers/lookup", { url });
      expect(reply.status).toBe(200);
      expect(reply.body.match).toEqual({
        provider: {
          id: github.id,
          kind: "github",
          kindLabel: "GitHub",
          name: expect.any(String),
          account: "acme",
        },
        repository: { fullName: "acme/web", name: "web", private: true, defaultBranch: "main" },
      });
    }
    for (const url of ["https://github.com/acme/missing", "https://gitlab.com/acme/web"]) {
      expect((await owner.post("/git-providers/lookup", { url })).body.match).toBeNull();
    }
    const bad = await owner.post("/git-providers/lookup", { url: "not a url" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.url).toBeDefined();
  });

  test("only providers the person may use count, and never another workspace's", async () => {
    const github = await connectGithub(owner);
    const member = await addMember(h, owner, "dev@example.com", { capabilities: [] });
    const url = "https://github.com/acme/web";
    expect((await member.post("/git-providers/lookup", { url })).body.match).toBeNull();
    await owner.post(`/git-providers/${github.id}/share`, { shared: true });
    expect((await member.post("/git-providers/lookup", { url })).body.match?.provider.id).toBe(
      github.id,
    );
    const other = await owner.post("/workspaces", { name: "Side" });
    expect(other.status).toBe(201);
    await owner.post(`/workspaces/${other.body.workspace.id}/switch`);
    expect((await owner.post("/git-providers/lookup", { url })).body.match).toBeNull();
    expect((await h.browser().post("/git-providers/lookup", { url })).status).toBe(401);
  });
});

describe("rules (spec 32.27a)", () => {
  test("a refusal is read from the runner's reason, or from an older runner's words", () => {
    const error = (message: string, reason?: string) =>
      new RunnerCommandError({ code: "failed", message, ...(reason ? { reason } : {}) });
    expect(refusalOf(error("anything", RUNNER_FAILURE_REASONS.gitAuth))).toBe("auth");
    expect(refusalOf(error("anything", RUNNER_FAILURE_REASONS.gitNotFound))).toBe("not_found");
    expect(refusalOf(error("anything", RUNNER_FAILURE_REASONS.gitSshKey))).toBe("ssh_key");
    expect(refusalOf(error(OLD_RUNNER_WORDS))).toBe("auth");
    expect(
      refusalOf(
        error(
          "Fetching the repository failed: the server refused the SSH key. Add the key's public half as a deploy key on the repository.",
        ),
      ),
    ).toBe("ssh_key");
    // A reason this control plane doesn't know is not a refusal, whatever the words.
    expect(refusalOf(error(OLD_RUNNER_WORDS, "something_new"))).toBeNull();
    expect(refusalOf(error("Fetching the repository failed (exit code 128)."))).toBeNull();
    expect(refusalOf(new Error(OLD_RUNNER_WORDS))).toBeNull();
    // A submodule's failure (32.29a) is never the repository's refused token.
    const submodule = new RunnerCommandError({
      code: "failed",
      message: OLD_RUNNER_WORDS,
      reason: RUNNER_FAILURE_REASONS.gitSubmodule,
      detail: "vendor/lib",
    });
    expect(refusalOf(submodule)).toBeNull();
    expect(failedSubmodule(submodule)).toBe("vendor/lib");
    expect(
      failedSubmodule(
        new RunnerCommandError({
          code: "failed",
          message: "x",
          reason: RUNNER_FAILURE_REASONS.gitSubmodule,
        }),
      ),
    ).toBe("");
    // An older runner's submodule failure keeps today's handling: a refused token.
    const old = error(
      "Fetching submodules failed: the Git host refused the connected Git provider's access token.",
      RUNNER_FAILURE_REASONS.gitAuth,
    );
    expect(failedSubmodule(old)).toBeNull();
    expect(refusalOf(old)).toBe("auth");
  });

  test("which provider's host an address names", () => {
    const github = { kind: "github" as const, settings: {} };
    expect(repositoryAtProvider(github, "https://github.com/acme/web.git")).toBe("acme/web");
    expect(repositoryAtProvider(github, "git@github.com:acme/web.git")).toBe("acme/web");
    expect(repositoryAtProvider(github, "https://github.com:8443/acme/web")).toBeNull();
    expect(repositoryAtProvider(github, "https://gitlab.com/acme/web")).toBeNull();
    const gitlab = { kind: "gitlab" as const, settings: { url: "https://gitlab.com" } };
    expect(repositoryAtProvider(gitlab, "https://gitlab.com/group/sub/web")).toBe("group/sub/web");
    const gitea = {
      kind: "gitea" as const,
      settings: { url: "https://code.example.com:3000/gitea" },
    };
    expect(repositoryAtProvider(gitea, "https://code.example.com:3000/gitea/team/web.git")).toBe(
      "team/web",
    );
    expect(repositoryAtProvider(gitea, "https://code.example.com/gitea/team/web.git")).toBeNull();
    expect(repositoryAtProvider(gitea, "git@code.example.com:team/web.git")).toBe("team/web");
    // A Gitea reached over plain HTTP still matches an HTTPS address on the same host and port.
    const local = { kind: "gitea" as const, settings: { url: "http://127.0.0.1:3000" } };
    expect(repositoryAtProvider(local, "https://127.0.0.1:3000/team/web")).toBe("team/web");
    const bitbucket = { kind: "bitbucket" as const, settings: {} };
    expect(repositoryAtProvider(bitbucket, "https://bitbucket.org/ws/web.git")).toBe("ws/web");
  });

  test("the failure words name the account and the repository, per provider, without SSH", () => {
    for (const kind of ["github", "gitlab", "gitea", "bitbucket"] as const) {
      const label = { github: "GitHub", gitlab: "GitLab", gitea: "Gitea", bitbucket: "Bitbucket" }[
        kind
      ];
      const text = cannotSeeMessage({ kind, label, account: "olivia", renewable: true }, "o/r");
      expect(text).toStartWith(`The ${label} connection olivia can't see o/r. On ${label}, `);
      expect(text).not.toContain("SSH");
    }
    expect(
      privateUrlMessage("o/r", {
        kind: "gitlab",
        label: "GitLab",
        account: "olivia",
        renewable: true,
      }),
    ).toBe(
      "o/r is private. Your GitLab connection olivia can see it: switch the source to it in Settings → Source.",
    );
  });
});
