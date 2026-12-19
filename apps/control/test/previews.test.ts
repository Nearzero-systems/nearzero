import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";
import {
  NEARZERO_LABELS,
  PREVIEW_FORK_NOT_BUILT,
  PREVIEW_NO_ADDRESS,
  previewLabel,
} from "@nearzero/shared";
import { sql } from "kysely";
import {
  listPreviewsCapability,
  removePreviewCapability,
  turnOnPreviewsCapability,
} from "../src/agent/catalog/previews.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { listenWait } from "../src/deploys/listen-check.ts";
import { RUN_DEPLOY_JOB, recoverQueue } from "../src/deploys/queue.ts";
import { registerDomainHostnames } from "../src/domains/hostname-provider.ts";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { forgetInstallationTokens } from "../src/git-providers/github.ts";
import { registerGitAccountObjects } from "../src/git-providers/records.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { commentBody } from "../src/previews/comment.ts";
import { parsePullRequest } from "../src/previews/events.ts";
import { previewSettings } from "../src/previews/lifecycle.ts";
import { secretsContext } from "../src/services/records.ts";
import { defaultObjects } from "../src/services.ts";
import { FakeGitHosts } from "./support/fake-git-hosts.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { actorOf, addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Pull request previews (spec 33.1) end to end: GitHub's signed pull_request events against a
 * fake GitHub API, deploys on a fake runner that speaks the real protocol, the one comment kept
 * on the pull request, forks, the per-app limit and its line, the variables a preview never
 * gets, and removal leaving nothing on the server.
 */

setDefaultTimeout(60_000);

const DOMAIN = "apps.example.com";
const SECRET = "github-webhook-secret";
const sign = (bytes: Uint8Array) => createHmac("sha256", SECRET).update(bytes).digest("hex");

const dns: DnsLookup = {
  async resolve4(name) {
    throw new LookupError("not_found", `${name} doesn't exist`);
  },
  async resolve6() {
    throw new LookupError("no_data", "none");
  },
  async resolveCname() {
    throw new LookupError("no_data", "none");
  },
  async soaSerialAt() {
    throw new LookupError("failed", "no answer");
  },
  async resolveNs() {
    throw new LookupError("no_data", "none");
  },
};

let h: Harness;
let hosts: FakeGitHosts;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;
const deployWait = { ...listenWait };

beforeAll(async () => {
  const objects = defaultObjects();
  registerGitAccountObjects(objects);
  hosts = new FakeGitHosts();
  h = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    consoleUrl: "https://nz.example.com",
    extra: {
      objects,
      hostPublicIPv4: "203.0.113.10",
      domains: {
        platformDomain: DOMAIN,
        managementHostname: "nearzero.example.com",
        dns,
        sleep: async () => {},
      },
    },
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
  Object.assign(listenWait, { timeoutMs: 2_000, pollMs: 50, settleMs: 200 });
});

afterAll(async () => {
  Object.assign(listenWait, deployWait);
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, router_route, hostname, project, git_provider, git_provider_flow cascade`.execute(
    h.test.db,
  );
  hosts = new FakeGitHosts();
  forgetInstallationTokens();
  runner.containers.clear();
  runner.images.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.commands.length = 0;
  runner.listeningAnswer = null;
  h.services.hostnameProviders = new HostnameProviders();
  registerDomainHostnames(h.services);
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function connectGithub(browser: Browser) {
  const started = await browser.post("/git-providers/github/manifest", { organization: "acme" });
  const state = new URL(started.body.action).searchParams.get("state") as string;
  const created = await browser.post("/git-providers/github/manifest/complete", {
    code: hosts.github.manifestCode,
    state,
  });
  const installState = new URL(created.body.installUrl).searchParams.get("state");
  const installed = await browser.post("/git-providers/github/installations", {
    installationId: hosts.github.installationId,
    state: installState,
    setupAction: "install",
  });
  expect(installed.status).toBe(200);
  return installed.body.provider as { id: string };
}

/** An app built from acme/web's main branch on the host, with a volume, a bind mount and variables. */
async function previewedApp(previews: Record<string, unknown> = {}) {
  const github = await connectGithub(owner);
  const { projectId, environments } = await makeProject(owner, "Shop");
  const environmentId = environments.development as string;
  const created = await makeService(owner, environmentId, {
    kind: "application",
    name: "web",
    serverId: "host",
    settings: { servicePort: 3000 },
  });
  const id = created.service.id as string;
  expect(
    (
      await owner.put(`/services/${id}/git-source`, {
        providerId: github.id,
        repository: "acme/web",
      })
    ).status,
  ).toBe(200);
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  const row = await h.test.db
    .selectFrom("service")
    .select("settings")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  await h.test.db
    .updateTable("service")
    .set({
      settings: JSON.stringify({
        ...(row.settings ?? {}),
        ports: [{ published: 8080, target: 3000, protocol: "tcp" }],
        mounts: [
          { type: "volume", id: "datamount1", name: "data", containerPath: "/srv/data" },
          { type: "bind", id: "bindmount1", hostPath: "/srv/shared", containerPath: "/shared" },
        ],
      }),
    })
    .where("id", "=", id)
    .execute();
  const vars = await owner.put(`/services/${id}/variables`, {
    text: "PUBLIC_NAME=shop\nSTRIPE_SECRET=sk_live_x\n",
  });
  expect(vars.status).toBe(200);
  const turned = await owner.put(`/services/${id}/previews`, {
    enabled: true,
    baseBranches: [],
    limit: 3,
    forks: false,
    notShared: ["STRIPE_SECRET"],
    ...previews,
  });
  expect(turned.status).toBe(200);
  return { id, projectId, environmentId, providerId: github.id };
}

interface PullRequest {
  action?: string;
  number: number;
  sha: string;
  branch?: string;
  base?: string;
  fork?: boolean;
  title?: string;
  /** When GitHub last changed the pull request, as the event says. */
  updatedAt?: string;
  repository?: string;
}

function pullRequestEvent(pr: PullRequest) {
  return {
    action: pr.action ?? "opened",
    number: pr.number,
    pull_request: {
      number: pr.number,
      title: pr.title ?? "Add the header",
      html_url: `https://github.com/acme/web/pull/${pr.number}`,
      user: { login: "maya" },
      ...(pr.updatedAt ? { updated_at: pr.updatedAt } : {}),
      head: {
        ref: pr.branch ?? `feature-${pr.number}`,
        sha: pr.sha,
        repo: { full_name: pr.fork ? "stranger/web" : (pr.repository ?? "acme/web") },
      },
      base: { ref: pr.base ?? "main", repo: { full_name: pr.repository ?? "acme/web" } },
    },
    repository: { id: 1, full_name: pr.repository ?? "acme/web" },
    installation: { id: hosts.github.installationId },
  };
}

async function send(providerId: string, event: unknown, kind = "pull_request") {
  const raw = new TextEncoder().encode(JSON.stringify(event));
  return h.browser().request("POST", `/webhooks/github/${providerId}`, raw, {
    "content-type": "application/json",
    "x-github-event": kind,
    "x-github-delivery": crypto.randomUUID(),
    "x-hub-signature-256": `sha256=${sign(raw)}`,
  });
}

async function previewRow(appId: string, number: number) {
  return h.test.db
    .selectFrom("pull_request_preview")
    .selectAll()
    .where("app_id", "=", appId)
    .where("number", "=", number)
    .executeTakeFirst();
}

function commentsOn(number: number) {
  return [...hosts.github.comments.values()].filter((c) => c.number === number);
}

describe("pull request previews (spec 33.1)", () => {
  test("open, push, close: one service, one address, one comment, nothing left after", async () => {
    const { id, environmentId, providerId } = await previewedApp();

    const opened = await send(providerId, pullRequestEvent({ number: 42, sha: "b".repeat(40) }));
    expect(opened.status).toBe(200);
    expect(opened.body.previews).toEqual([
      expect.objectContaining({ serviceId: id, number: 42, state: "building" }),
    ]);
    await runJobs();

    const row = await previewRow(id, 42);
    expect(row).toMatchObject({ state: "ready", head_branch: "feature-42", from_fork: false });
    const previewId = row?.service_id as string;
    expect(previewId).toBeTruthy();

    // Its own address under the platform domain, routed to its own container. On the Nearzero
    // host every workspace shares that parent, so a random part follows the name.
    expect(previewLabel(42, "web")).toBe("pr-42-web");
    const hostnames = await h.test.db
      .selectFrom("hostname")
      .select(["host", "service_id"])
      .where("service_id", "=", previewId)
      .execute();
    expect(hostnames).toHaveLength(1);
    const host = hostnames[0]?.host as string;
    expect(host).toMatch(/^pr-42-web-[a-z][a-z0-9]{5}\.apps\.example\.com$/);
    expect(hostnames[0]?.service_id).toBe(previewId);

    // The deploy ran the pull request's commit, with the trigger "preview".
    const deployments = await h.test.db
      .selectFrom("deployment")
      .select(["trigger", "requested_commit", "status"])
      .where("service_id", "=", previewId)
      .execute();
    expect(deployments).toEqual([
      { trigger: "preview", requested_commit: "b".repeat(40), status: "active" },
    ]);
    const fetched = runner.commands.find((c) => c.kind === "source.git");
    expect(fetched?.params).toMatchObject({
      branch: "feature-42",
      commit: "b".repeat(40),
      ref: "refs/pull/42/head",
    });

    // Its container: the shared variable, never the one marked not shared; no published port;
    // its own volume, never the app's, and no bind mount.
    const containers = runner.serviceContainers(previewId);
    expect(containers).toHaveLength(1);
    const container = containers[0];
    expect(container?.env.PUBLIC_NAME).toBe("shop");
    expect(container?.env.STRIPE_SECRET).toBeUndefined();
    expect(container?.ports).toEqual([]);
    expect((container?.mounts ?? []).map((m) => m.type)).toEqual(["volume"]);
    const app = await h.test.db
      .selectFrom("service")
      .select("app_name")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(container?.mounts?.[0]?.source).not.toContain(app.app_name);

    // The app itself was never deployed by the pull request.
    expect(runner.serviceContainers(id)).toHaveLength(0);

    // One comment, saying Ready with the address.
    expect(commentsOn(42)).toHaveLength(1);
    expect(commentsOn(42)[0]?.body).toContain(`**Ready** at https://${host}`);

    // The preview is no service of the environment's list; the Previews tab shows it.
    const listed = await owner.get(`/environments/${environmentId}/services`);
    expect(listed.body.services.map((s: { id: string }) => s.id)).toEqual([id]);
    const tab = await owner.get(`/services/${id}/previews`);
    expect(tab.status).toBe(200);
    expect(tab.body).toMatchObject({ available: true, canManage: true, appBranch: "main" });
    expect(tab.body.open).toEqual([
      expect.objectContaining({
        number: 42,
        state: "ready",
        hostname: host,
        commit: "b".repeat(40),
        author: "maya",
        lastDeployment: expect.objectContaining({ status: "active" }),
      }),
    ]);

    // A push to the pull request deploys the same preview and edits the same comment.
    const pushed = await send(
      providerId,
      pullRequestEvent({ action: "synchronize", number: 42, sha: "c".repeat(40) }),
    );
    expect(pushed.body.previews[0]).toMatchObject({ state: "building" });
    await runJobs();
    expect((await previewRow(id, 42))?.service_id).toBe(previewId);
    expect(commentsOn(42)).toHaveLength(1);
    expect(commentsOn(42)[0]?.edits).toBeGreaterThan(0);
    expect(commentsOn(42)[0]?.body).toContain("`ccccccc`");
    expect(runner.serviceContainers(previewId).filter((c) => c.state === "running")).toHaveLength(
      1,
    );

    // A push to the app's branch deploys the app, never the preview.
    await send(
      providerId,
      {
        ref: "refs/heads/main",
        after: "d".repeat(40),
        before: "e".repeat(40),
        repository: { id: 1, full_name: "acme/web" },
        installation: { id: hosts.github.installationId },
        commits: [{ added: [], modified: ["a.ts"], removed: [] }],
        head_commit: { message: "Main" },
      },
      "push",
    );
    const appDeploys = await h.test.db
      .selectFrom("deployment")
      .select(["service_id", "trigger"])
      .where("trigger", "=", "push")
      .execute();
    expect(appDeploys).toEqual([{ service_id: id, trigger: "push" }]);
    await h.test.db.deleteFrom("deployment").where("trigger", "=", "push").execute();

    // Closing it removes the container, address, route and volume; the comment says Removed.
    const volumesBefore = runner.volumes.size;
    const closed = await send(
      providerId,
      pullRequestEvent({ action: "closed", number: 42, sha: "c".repeat(40) }),
    );
    expect(closed.body.previews[0]).toMatchObject({ state: "removed" });
    await runJobs();
    expect(runner.serviceContainers(previewId)).toHaveLength(0);
    expect(
      await h.test.db.selectFrom("service").select("id").where("id", "=", previewId).execute(),
    ).toEqual([]);
    expect(
      await h.test.db.selectFrom("hostname").select("host").where("host", "=", host).execute(),
    ).toEqual([]);
    expect([...runner.routes.keys()].some((key) => key.includes(previewId))).toBe(false);
    expect(runner.volumes.size).toBeLessThan(volumesBefore);
    expect(
      [...runner.volumes.values()].some((labels) => labels[NEARZERO_LABELS.service] === previewId),
    ).toBe(false);
    expect(await previewRow(id, 42)).toMatchObject({ state: "removed", service_id: null });
    expect(commentsOn(42)).toHaveLength(1);
    expect(commentsOn(42)[0]?.body).toContain("**Removed**");
    // Its address is retired on its server once its route is gone, so the router's certificate
    // for it goes at the router's next planned restart.
    expect(runner.commandsOf("certificates.retire").map((c) => c.params)).toEqual([
      { hostnames: [host] },
    ]);
    const kinds = runner.commands.map((c) => c.kind);
    expect(kinds.lastIndexOf("certificates.retire")).toBeGreaterThan(
      kinds.lastIndexOf("router.remove"),
    );
  });

  test("a runner that doesn't know retiring certificates, or fails it, still removes the preview", async () => {
    const { id, providerId } = await previewedApp();
    const refusals = [
      Object.assign(
        new Error(
          'This runner (version 1.4.5) doesn\'t know the command "certificates.retire". Update the runner.',
        ),
        { code: "unsupported" },
      ),
      Object.assign(new Error("Docker isn't reachable."), { code: "docker_unavailable" }),
    ];
    try {
      for (const [index, refusal] of refusals.entries()) {
        const number = 50 + index;
        runner.extraHandlers.set("certificates.retire", async () => {
          throw refusal;
        });
        await send(providerId, pullRequestEvent({ number, sha: "a".repeat(40) }));
        await runJobs();
        const previewId = (await previewRow(id, number))?.service_id as string;
        expect(previewId).toBeTruthy();
        await send(providerId, pullRequestEvent({ action: "closed", number, sha: "a".repeat(40) }));
        await runJobs();
        expect(runner.commandsOf("certificates.retire")).toHaveLength(index + 1);
        expect(runner.serviceContainers(previewId)).toHaveLength(0);
        expect(
          await h.test.db.selectFrom("service").select("id").where("id", "=", previewId).execute(),
        ).toEqual([]);
        expect(await previewRow(id, number)).toMatchObject({ state: "removed", service_id: null });
        expect(commentsOn(number).at(-1)?.body).toContain("**Removed**");
      }
      const removals = await h.test.db
        .selectFrom("job")
        .select("state")
        .where("kind", "=", "previews.remove")
        .execute();
      expect(removals.map((job) => job.state)).toEqual(["succeeded", "succeeded"]);
    } finally {
      runner.extraHandlers.delete("certificates.retire");
    }
  });

  test("a pull request from a fork isn't built while forks are off", async () => {
    const { id, providerId } = await previewedApp();
    const reply = await send(
      providerId,
      pullRequestEvent({ number: 7, sha: "a".repeat(40), fork: true }),
    );
    expect(reply.body.previews[0]).toMatchObject({ state: "not_built" });
    await runJobs();
    expect(await previewRow(id, 7)).toMatchObject({ state: "not_built", service_id: null });
    expect(await h.test.db.selectFrom("deployment").select("id").execute()).toEqual([]);
    expect(commentsOn(7)[0]?.body).toContain(PREVIEW_FORK_NOT_BUILT);
  });

  test("the limit: the next pull request waits, and starts when another closes", async () => {
    const { id, providerId } = await previewedApp({ limit: 1 });
    await send(providerId, pullRequestEvent({ number: 1, sha: "1".repeat(40) }));
    const second = await send(providerId, pullRequestEvent({ number: 2, sha: "2".repeat(40) }));
    expect(second.body.previews[0]).toMatchObject({ state: "waiting" });
    await runJobs();
    expect(commentsOn(2)[0]?.body).toContain("No preview: this app already has 1 open preview.");
    const tab = await owner.get(`/services/${id}/previews`);
    expect(
      tab.body.open.map((p: { number: number; place: number | null }) => [p.number, p.place]),
    ).toEqual([
      [1, null],
      [2, 1],
    ]);

    await send(providerId, pullRequestEvent({ action: "closed", number: 1, sha: "1".repeat(40) }));
    await runJobs();
    expect(await previewRow(id, 2)).toMatchObject({ state: "ready" });
    expect(commentsOn(2)).toHaveLength(1);
    expect(commentsOn(2)[0]?.body).toContain("**Ready**");
  });

  test("pull requests to other branches get none; turning previews off removes them", async () => {
    const { id, providerId } = await previewedApp();
    const other = await send(
      providerId,
      pullRequestEvent({ number: 5, sha: "5".repeat(40), base: "develop" }),
    );
    expect(other.body.previews[0]).toMatchObject({ state: "ignored" });
    expect(await previewRow(id, 5)).toBeUndefined();

    await send(providerId, pullRequestEvent({ number: 6, sha: "6".repeat(40) }));
    await runJobs();
    const previewId = (await previewRow(id, 6))?.service_id as string;
    expect(runner.serviceContainers(previewId)).toHaveLength(1);
    const off = await owner.put(`/services/${id}/previews`, {
      enabled: false,
      baseBranches: [],
      limit: 3,
      forks: false,
      notShared: [],
    });
    expect(off.status).toBe(200);
    await runJobs();
    expect(runner.serviceContainers(previewId)).toHaveLength(0);
    expect(await previewRow(id, 6)).toMatchObject({ state: "removed", closed_at: null });

    // Back on: the open pull request gets its preview again, without a push.
    const on = await owner.put(`/services/${id}/previews`, {
      enabled: true,
      baseBranches: [],
      limit: 3,
      forks: false,
      notShared: [],
    });
    expect(on.status).toBe(200);
    await runJobs();
    const back = await previewRow(id, 6);
    expect(back).toMatchObject({ state: "ready", closed_at: null });
    expect(runner.serviceContainers(back?.service_id as string)).toHaveLength(1);
  });

  test("Redeploy and Remove from the console; only people who can deploy the app", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 9, sha: "9".repeat(40) }));
    await runJobs();
    const previewId = (await previewRow(id, 9))?.service_id as string;

    const viewer = await addMember(h, owner, "viewer@example.com");
    expect((await viewer.post(`/services/${id}/previews/9/remove`, {})).status).not.toBe(200);
    expect(
      (
        await viewer.put(`/services/${id}/previews`, {
          enabled: false,
          baseBranches: [],
          limit: 3,
          forks: false,
          notShared: [],
        })
      ).status,
    ).not.toBe(200);

    const redeployed = await owner.post(`/services/${id}/previews/9/redeploy`, {});
    expect(redeployed.status).toBe(200);
    await runJobs();
    expect(
      await h.test.db
        .selectFrom("deployment")
        .select("id")
        .where("service_id", "=", previewId)
        .execute(),
    ).toHaveLength(2);

    const removed = await owner.post(`/services/${id}/previews/9/remove`, {});
    expect(removed.status).toBe(200);
    await runJobs();
    expect(runner.serviceContainers(previewId)).toHaveLength(0);
    expect(await previewRow(id, 9)).toMatchObject({ state: "removed", closed_at: null });
    // Saving the settings again doesn't bring back one a person removed.
    await owner.put(`/services/${id}/previews`, {
      enabled: true,
      baseBranches: [],
      limit: 3,
      forks: false,
      notShared: [],
    });
    await runJobs();
    expect(await previewRow(id, 9)).toMatchObject({ state: "removed", service_id: null });

    // A push to the still open pull request builds it again.
    await send(
      providerId,
      pullRequestEvent({ action: "synchronize", number: 9, sha: "8".repeat(40) }),
    );
    await runJobs();
    expect(await previewRow(id, 9)).toMatchObject({ state: "ready" });
  });

  test("a late event never revives a closed pull request; reopening gets a fresh preview", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 21, sha: "a".repeat(40) }));
    await runJobs();
    const first = (await previewRow(id, 21))?.service_id as string;
    expect(runner.serviceContainers(first)).toHaveLength(1);

    await send(providerId, pullRequestEvent({ action: "closed", number: 21, sha: "a".repeat(40) }));
    // The row lets go of its service at once, before the removal runs.
    expect(await previewRow(id, 21)).toMatchObject({ state: "removed", service_id: null });
    const late = await send(
      providerId,
      pullRequestEvent({ action: "synchronize", number: 21, sha: "b".repeat(40) }),
    );
    expect(late.body.previews[0]).toMatchObject({ state: "ignored" });
    const edited = await send(providerId, {
      ...pullRequestEvent({ action: "edited", number: 21, sha: "b".repeat(40) }),
      pull_request: {
        ...pullRequestEvent({ number: 21, sha: "b".repeat(40) }).pull_request,
        state: "closed",
      },
    });
    expect(edited.body.previews[0]).toMatchObject({ state: "ignored" });

    // Reopened while the old service is still being removed: it waits for it, then starts.
    const reopened = await send(
      providerId,
      pullRequestEvent({ action: "reopened", number: 21, sha: "c".repeat(40) }),
    );
    expect(reopened.body.previews[0]).toMatchObject({ state: "waiting" });
    await runJobs();
    const row = await previewRow(id, 21);
    expect(row).toMatchObject({ state: "ready", closed_at: null, head_commit: "c".repeat(40) });
    expect(row?.service_id).not.toBe(first);
    expect(runner.serviceContainers(first)).toHaveLength(0);
    expect(runner.serviceContainers(row?.service_id as string)).toHaveLength(1);
    expect(commentsOn(21)).toHaveLength(1);
    expect(commentsOn(21)[0]?.body).toContain("**Ready**");
  });

  test("turning forks on builds a fork's pull request; turning them off takes it down", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 7, sha: "a".repeat(40), fork: true }));
    expect(await previewRow(id, 7)).toMatchObject({ state: "not_built" });
    const settings = { enabled: true, baseBranches: [], limit: 3, notShared: [] };
    expect((await owner.put(`/services/${id}/previews`, { ...settings, forks: true })).status).toBe(
      200,
    );
    await runJobs();
    const serviceId = (await previewRow(id, 7))?.service_id as string;
    expect(await previewRow(id, 7)).toMatchObject({ state: "ready" });
    expect(runner.serviceContainers(serviceId)).toHaveLength(1);

    expect(
      (await owner.put(`/services/${id}/previews`, { ...settings, forks: false })).status,
    ).toBe(200);
    await runJobs();
    expect(await previewRow(id, 7)).toMatchObject({
      state: "not_built",
      service_id: null,
      note: PREVIEW_FORK_NOT_BUILT,
    });
    expect(runner.serviceContainers(serviceId)).toHaveLength(0);
  });

  test("disconnecting the repository removes the app's previews", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 3, sha: "3".repeat(40) }));
    await runJobs();
    const serviceId = (await previewRow(id, 3))?.service_id as string;
    expect(runner.serviceContainers(serviceId)).toHaveLength(1);
    expect((await owner.delete(`/services/${id}/git-source`)).status).toBe(200);
    await runJobs();
    expect(runner.serviceContainers(serviceId)).toHaveLength(0);
    expect(await previewRow(id, 3)).toMatchObject({ state: "removed", service_id: null });
    expect(
      await h.test.db.selectFrom("service").select("id").where("preview_of", "=", id).execute(),
    ).toEqual([]);
  });

  test("a preview's deploy: cancelled on Deployments it says so; no Redeploy or Rollback there", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 4, sha: "4".repeat(40) }));
    const deployment = await h.test.db
      .selectFrom("deployment")
      .select(["id", "status"])
      .where("preview_number", "=", 4)
      .executeTakeFirstOrThrow();
    expect(deployment.status).toBe("queued");
    const list = await owner.get(`/deployments/${deployment.id}`);
    expect(list.body.deployment.can).toMatchObject({
      redeploy: false,
      rollback: false,
    });
    expect((await owner.post(`/deployments/${deployment.id}/cancel`, {})).status).toBe(200);
    expect(await previewRow(id, 4)).toMatchObject({
      state: "failed",
      note: "The deploy was cancelled before it finished.",
    });
    expect((await owner.post(`/deployments/${deployment.id}/redeploy`, {})).status).toBe(409);
    // Redeploy from the Previews tab builds it again.
    expect((await owner.post(`/services/${id}/previews/4/redeploy`, {})).status).toBe(200);
    await runJobs();
    expect(await previewRow(id, 4)).toMatchObject({ state: "ready" });
  });

  test("a removal that gave up is queued again when the app's previews are checked", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 12, sha: "c".repeat(40) }));
    await runJobs();
    const serviceId = (await previewRow(id, 12))?.service_id as string;
    await send(providerId, pullRequestEvent({ action: "closed", number: 12, sha: "c".repeat(40) }));
    // As if the server refused it ten times.
    await h.test.db
      .updateTable("job")
      .set({ state: "failed", finished_at: new Date() })
      .where("kind", "=", "previews.remove")
      .execute();
    expect(runner.serviceContainers(serviceId)).toHaveLength(1);
    const saved = await owner.put(`/services/${id}/previews`, {
      enabled: true,
      baseBranches: [],
      limit: 3,
      forks: false,
      notShared: [],
    });
    expect(saved.status).toBe(200);
    await runJobs();
    expect(runner.serviceContainers(serviceId)).toHaveLength(0);
    expect(
      await h.test.db.selectFrom("service").select("id").where("id", "=", serviceId).execute(),
    ).toEqual([]);
  });

  test("a file marked Not shared never reaches the preview, nor its sealed content", async () => {
    const { id, providerId } = await previewedApp({ notShared: ["STRIPE_SECRET", "/run/key.pem"] });
    const row = await h.test.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const settings = row.settings as Record<string, unknown>;
    await h.test.db
      .updateTable("service")
      .set({
        settings: JSON.stringify({
          ...settings,
          mounts: [
            ...(settings.mounts as unknown[]),
            { type: "file", id: "configfile", containerPath: "/app/config.json" },
            { type: "file", id: "keyfile1", containerPath: "/run/key.pem" },
          ],
        }),
        secrets_sealed: h.services.secrets.seal(
          JSON.stringify({ files: { configfile: "{}", keyfile1: "PRIVATE" } }),
          secretsContext(id),
        ),
      })
      .where("id", "=", id)
      .execute();
    await send(providerId, pullRequestEvent({ number: 14, sha: "e".repeat(40) }));
    const previewId = (await previewRow(id, 14))?.service_id as string;
    const preview = await h.test.db
      .selectFrom("service")
      .select(["settings", "secrets_sealed"])
      .where("id", "=", previewId)
      .executeTakeFirstOrThrow();
    const mounts = (preview.settings as { mounts: { id: string }[] }).mounts.map((m) => m.id);
    expect(mounts).toContain("configfile");
    expect(mounts).not.toContain("keyfile1");
    const opened = h.services.secrets.open(
      preview.secrets_sealed as string,
      secretsContext(previewId),
    );
    expect(opened.ok).toBe(true);
    expect(JSON.parse(opened.ok ? opened.value : "{}").files).toEqual({ configfile: "{}" });
  });

  test("deleting the app takes its previews off the server first", async () => {
    const { id, projectId, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 11, sha: "a".repeat(40) }));
    await runJobs();
    const previewId = (await previewRow(id, 11))?.service_id as string;
    expect(runner.serviceContainers(previewId)).toHaveLength(1);
    const plan = (await owner.get(`/projects/${projectId}/delete-plan`)).body.plan;
    expect(plan.summary).not.toContain("2 services");
    const deleted = await owner.post(`/projects/${projectId}/delete`, {
      fingerprint: plan.fingerprint,
      confirm: "Shop",
    });
    expect(deleted.status).toBe(202);
    await runJobs();
    expect(runner.serviceContainers(previewId)).toHaveLength(0);
    expect(await h.test.db.selectFrom("service").select("id").execute()).toEqual([]);
    // Its address is retired too; the app's own hostnames never are.
    const retired = runner.commandsOf("certificates.retire").map((c) => c.params.hostnames);
    expect(retired).toEqual([
      [expect.stringMatching(/^pr-11-web-[a-z][a-z0-9]{5}\.apps\.example\.com$/)],
    ]);
  });
});

describe("pull request previews: what each event and save leaves (spec 33.1)", () => {
  const on = {
    enabled: true,
    baseBranches: [],
    limit: 3,
    forks: false,
    notShared: ["STRIPE_SECRET"],
  };

  test("moved to a branch without previews, it stays down when the settings are saved", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 30, sha: "a".repeat(40) }));
    await runJobs();
    await send(
      providerId,
      pullRequestEvent({ action: "edited", number: 30, sha: "a".repeat(40), base: "develop" }),
    );
    await runJobs();
    expect(await previewRow(id, 30)).toMatchObject({ state: "removed", base_branch: "develop" });
    expect((await owner.put(`/services/${id}/previews`, { ...on, limit: 4 })).status).toBe(200);
    await runJobs();
    expect(await previewRow(id, 30)).toMatchObject({ state: "removed", service_id: null });
  });

  test("a push while previews were off: turning them on deploys that commit", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 31, sha: "a".repeat(40) }));
    await runJobs();
    await owner.put(`/services/${id}/previews`, { ...on, enabled: false });
    await runJobs();
    await send(
      providerId,
      pullRequestEvent({ action: "synchronize", number: 31, sha: "b".repeat(40) }),
    );
    expect(await previewRow(id, 31)).toMatchObject({
      state: "removed",
      head_commit: "b".repeat(40),
    });
    await owner.put(`/services/${id}/previews`, on);
    await runJobs();
    const row = await previewRow(id, 31);
    expect(row).toMatchObject({ state: "ready", head_commit: "b".repeat(40) });
    const deployments = await h.test.db
      .selectFrom("deployment")
      .select("requested_commit")
      .where("service_id", "=", row?.service_id as string)
      .execute();
    expect(deployments).toEqual([{ requested_commit: "b".repeat(40) }]);
  });

  test("the app builds another repository: its pull request hears so, and stays down after", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 32, sha: "a".repeat(40) }));
    await runJobs();
    const moved = await owner.put(`/services/${id}/git-source`, {
      providerId,
      repository: "acme/api",
    });
    expect(moved.status).toBe(200);
    await runJobs();
    expect(await previewRow(id, 32)).toMatchObject({
      state: "removed",
      note: "This app now builds another repository.",
    });
    // Said on the pull request's own repository, without naming the new one.
    const comments = [...hosts.github.comments.values()].filter((c) => c.number === 32);
    expect(comments.length).toBeGreaterThan(0);
    for (const comment of comments) {
      expect(comment.repository).toBe("acme/web");
      expect(comment.body).not.toContain("acme/api");
    }
    // Closed meanwhile, unheard: building acme/web again doesn't bring it back.
    await send(providerId, pullRequestEvent({ action: "closed", number: 32, sha: "a".repeat(40) }));
    expect(
      (await owner.put(`/services/${id}/git-source`, { providerId, repository: "acme/web" }))
        .status,
    ).toBe(200);
    await runJobs();
    expect(await previewRow(id, 32)).toMatchObject({ state: "removed", service_id: null });
  });

  test("a renamed repository is still the same one", async () => {
    const { id, providerId } = await previewedApp();
    const answer = await send(
      providerId,
      pullRequestEvent({ number: 33, sha: "a".repeat(40), repository: "acme/web-renamed" }),
    );
    expect(answer.status).toBe(200);
    await runJobs();
    expect(await previewRow(id, 33)).toMatchObject({ state: "ready", repository_id: "1" });
  });

  test("a late delivery changes nothing; a repeated one deploys nothing new", async () => {
    const { id, providerId } = await previewedApp();
    await send(
      providerId,
      pullRequestEvent({ number: 34, sha: "b".repeat(40), updatedAt: "2026-12-16T10:05:00Z" }),
    );
    await runJobs();
    // An older push, delivered after the newer one.
    await send(
      providerId,
      pullRequestEvent({
        action: "synchronize",
        number: 34,
        sha: "a".repeat(40),
        updatedAt: "2026-12-16T10:00:00Z",
      }),
    );
    // The newest one again.
    await send(
      providerId,
      pullRequestEvent({
        action: "synchronize",
        number: 34,
        sha: "b".repeat(40),
        updatedAt: "2026-12-16T10:05:00Z",
      }),
    );
    await runJobs();
    const row = await previewRow(id, 34);
    expect(row).toMatchObject({ state: "ready", head_commit: "b".repeat(40) });
    const deployments = await h.test.db
      .selectFrom("deployment")
      .select("requested_commit")
      .where("service_id", "=", row?.service_id as string)
      .execute();
    expect(deployments).toEqual([{ requested_commit: "b".repeat(40) }]);
  });

  test("a preview deploys only its pull request's commits, and has no previews itself", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 35, sha: "a".repeat(40) }));
    await runJobs();
    const previewId = (await previewRow(id, 35))?.service_id as string;
    const deploy = await owner.post(`/services/${previewId}/deployments`, {});
    expect(deploy.status).toBe(409);
    expect(deploy.body.error.message).toContain("Previews tab");
    const turned = await owner.put(`/services/${previewId}/previews`, on);
    expect(turned.status).toBe(409);
    expect(turned.body.error.message).toBe("A pull request preview has no previews of its own.");
  });

  test("a deploy Nearzero stopped during ends as failed on the preview too", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 37, sha: "a".repeat(40) }));
    const row = await previewRow(id, 37);
    expect(row).toMatchObject({ state: "building" });
    // As if the control plane stopped mid deploy, after every attempt of its job.
    await h.test.db
      .updateTable("deployment")
      .set({ status: "building" })
      .where("service_id", "=", row?.service_id as string)
      .execute();
    await h.test.db.deleteFrom("job").where("kind", "=", RUN_DEPLOY_JOB).execute();
    await recoverQueue(h.test.db);
    expect(await previewRow(id, 37)).toMatchObject({ state: "failed" });
  });

  test("a preview that lost its address gets no automatic one at its next deploy", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 38, sha: "a".repeat(40) }));
    await runJobs();
    const previewId = (await previewRow(id, 38))?.service_id as string;
    await h.test.db.deleteFrom("hostname").where("service_id", "=", previewId).execute();
    expect((await owner.post(`/services/${id}/previews/38/redeploy`, {})).status).toBe(200);
    await runJobs();
    expect(await previewRow(id, 38)).toMatchObject({
      state: "ready",
      note: PREVIEW_NO_ADDRESS,
    });
    expect(
      await h.test.db
        .selectFrom("hostname")
        .select("host")
        .where("service_id", "=", previewId)
        .execute(),
    ).toEqual([]);
  });

  test("someone given the app sees its previews' deployments", async () => {
    const { id, providerId } = await previewedApp();
    await send(providerId, pullRequestEvent({ number: 39, sha: "a".repeat(40) }));
    await runJobs();
    const previewId = (await previewRow(id, 39))?.service_id as string;
    const deployment = await h.test.db
      .selectFrom("deployment")
      .select("id")
      .where("service_id", "=", previewId)
      .executeTakeFirstOrThrow();
    const member = await addMember(h, owner, "member@example.com", {
      capabilities: [],
      scope: { serviceIds: [id] },
    });
    expect((await member.get(`/deployments/${deployment.id}`)).status).toBe(200);
    const other = await addMember(h, owner, "other@example.com");
    expect((await other.get(`/deployments/${deployment.id}`)).status).toBe(404);
  });

  test("the app's settings and files as they are now reach the preview's next deploy", async () => {
    const { id, providerId } = await previewedApp();
    const row = await h.test.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const settings = row.settings as Record<string, unknown>;
    await h.test.db
      .updateTable("service")
      .set({
        settings: JSON.stringify({
          ...settings,
          mounts: [
            ...(settings.mounts as unknown[]),
            { type: "file", id: "keyfile1", containerPath: "/run/key.pem" },
          ],
        }),
        secrets_sealed: h.services.secrets.seal(
          JSON.stringify({ files: { keyfile1: "PRIVATE" } }),
          secretsContext(id),
        ),
      })
      .where("id", "=", id)
      .execute();
    await send(providerId, pullRequestEvent({ number: 36, sha: "a".repeat(40) }));
    await runJobs();
    const previewId = (await previewRow(id, 36))?.service_id as string;
    const before = await h.test.db
      .selectFrom("service")
      .select("secrets_sealed")
      .where("id", "=", previewId)
      .executeTakeFirstOrThrow();
    expect(
      h.services.secrets.open(before.secrets_sealed as string, secretsContext(previewId)),
    ).toMatchObject({ ok: true, value: expect.stringContaining("PRIVATE") });

    // The key is marked Not shared, and the app's volume goes, after the preview started.
    await owner.put(`/services/${id}/previews`, {
      ...on,
      notShared: ["STRIPE_SECRET", "/run/key.pem"],
    });
    const now = await h.test.db
      .selectFrom("service")
      .select("settings")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const appSettings = now.settings as { mounts: { type: string }[] };
    await h.test.db
      .updateTable("service")
      .set({
        settings: JSON.stringify({
          ...appSettings,
          mounts: appSettings.mounts.filter((mount) => mount.type !== "volume"),
        }),
      })
      .where("id", "=", id)
      .execute();
    await send(
      providerId,
      pullRequestEvent({ action: "synchronize", number: 36, sha: "b".repeat(40) }),
    );
    await runJobs();
    expect(await previewRow(id, 36)).toMatchObject({ state: "ready" });
    const after = await h.test.db
      .selectFrom("service")
      .select(["settings", "secrets_sealed"])
      .where("id", "=", previewId)
      .executeTakeFirstOrThrow();
    const mounts = (after.settings as { mounts: { id: string }[] }).mounts.map((m) => m.id);
    expect(mounts).not.toContain("keyfile1");
    expect(mounts).not.toContain("datamount1");
    const opened = h.services.secrets.open(
      after.secrets_sealed as string,
      secretsContext(previewId),
    );
    expect(opened.ok && opened.value.includes("PRIVATE")).toBe(false);
  });
});

describe("pull request previews on Gitea, through the app's own webhook (spec 33.1, 16.6)", () => {
  test("an old push-only webhook is registered again; a signed pull request deploys and comments", async () => {
    const connected = await owner.post("/git-providers/gitea", {
      name: "Team Gitea",
      url: hosts.gitea.base,
      accessToken: hosts.gitea.accessToken,
    });
    expect(connected.status).toBe(201);
    const providerId = connected.body.provider.id as string;
    const { environments } = await makeProject(owner, "Shop");
    const created = await makeService(owner, environments.development as string, {
      kind: "application",
      name: "web",
      serverId: "host",
      settings: { servicePort: 3000 },
    });
    const id = created.service.id as string;
    expect(
      (await owner.put(`/services/${id}/git-source`, { providerId, repository: "team/web" }))
        .status,
    ).toBe(200);
    await owner.patch(`/services/${id}/deploy-settings`, {
      stabilitySeconds: 0,
      autodeploy: false,
    });
    expect(hosts.hooks.at(-1)?.events).toEqual(["push", "pull_request", "pull_request_sync"]);
    // As if registered before 33.1: pushes only.
    await h.test.db
      .updateTable("git_service_hook")
      .set({ pull_requests: false })
      .where("service_id", "=", id)
      .execute();
    const hooksBefore = hosts.hooks.length;
    const on = await owner.put(`/services/${id}/previews`, {
      enabled: true,
      baseBranches: [],
      limit: 3,
      forks: false,
      notShared: [],
    });
    expect(on.status).toBe(200);
    expect(on.body.notice).toBeNull();
    expect(hosts.hooks.length).toBe(hooksBefore + 1);
    expect(hosts.removedHooks.at(-1)?.host).toBe("gitea");
    const hook = hosts.hooks.at(-1);
    const path = new URL(hook?.url as string).pathname.replace("/api/v1", "");

    const call = (event: unknown, secret = hook?.secret as string) => {
      const raw = new TextEncoder().encode(JSON.stringify(event));
      return h.browser().request("POST", path, raw, {
        "content-type": "application/json",
        "x-gitea-event": "pull_request",
        "x-gitea-signature": createHmac("sha256", secret).update(raw).digest("hex"),
      });
    };
    const event = (action: string, sha: string) => ({
      action,
      number: 4,
      pull_request: {
        number: 4,
        title: "Footer",
        user: { login: "maya" },
        head: { ref: "footer", sha, repo: { full_name: "team/web" } },
        base: { ref: "main", repo: { full_name: "team/web" } },
      },
      repository: { id: 21, full_name: "team/web" },
    });
    expect((await call(event("opened", "4".repeat(40)), "wrong")).status).toBe(401);
    // Autodeploy is off for pushes; pull requests still get their preview.
    const opened = await call(event("opened", "4".repeat(40)));
    expect(opened.status).toBe(200);
    expect(opened.body.previews[0]).toMatchObject({ state: "building" });
    await runJobs();
    const row = await previewRow(id, 4);
    expect(row).toMatchObject({ state: "ready" });
    expect(runner.serviceContainers(row?.service_id as string)).toHaveLength(1);
    const comments = [...hosts.giteaComments.values()];
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toMatch(
      /\*\*Ready\*\* at https:\/\/pr-4-web-[a-z0-9]{6}\.apps\.example\.com/,
    );

    await call(event("closed", "4".repeat(40)));
    await runJobs();
    expect(runner.serviceContainers(row?.service_id as string)).toHaveLength(0);
    expect([...hosts.giteaComments.values()][0]?.body).toContain("**Removed**");
  });
});

describe("the Agent and previews (spec 33.1)", () => {
  test("lists them, turns them on only after the person confirms, and removes one", async () => {
    const { id, providerId } = await previewedApp({ enabled: false });
    const ctx = {
      services: h.services,
      actor: await actorOf(h, owner),
      signal: new AbortController().signal,
    } as never;
    const asked = await turnOnPreviewsCapability.run(ctx, {
      service: "web",
      mostAtOnce: 2,
    } as never);
    expect(JSON.stringify(asked.form?.form)).toContain("at most 2 at once");
    expect((await owner.get(`/services/${id}/previews`)).body.settings.enabled).toBe(false);
    const declined = await turnOnPreviewsCapability.answer?.(ctx, asked.form?.context ?? {}, {
      outcome: "chosen",
      option: "cancel",
    } as never);
    expect(JSON.stringify(declined)).toContain("Nothing changed");
    expect((await owner.get(`/services/${id}/previews`)).body.settings.enabled).toBe(false);
    await turnOnPreviewsCapability.answer?.(ctx, asked.form?.context ?? {}, {
      outcome: "chosen",
      option: "on",
    } as never);
    const settings = (await owner.get(`/services/${id}/previews`)).body.settings;
    // Turning on keeps what was set before (the variables not shared stay so).
    expect(settings).toMatchObject({ enabled: true, limit: 2, notShared: ["STRIPE_SECRET"] });

    await send(providerId, pullRequestEvent({ number: 3, sha: "3".repeat(40) }));
    await runJobs();
    const listed = await listPreviewsCapability.run(ctx, { service: "web" } as never);
    expect(listed.result).toMatchObject({
      on: true,
      previews: [
        expect.objectContaining({
          pullRequest: "#3 Add the header",
          status: "Ready",
          address: expect.stringMatching(/^https:\/\/pr-3-web-[a-z0-9]{6}\.apps\.example\.com$/),
        }),
      ],
    });
    const previewId = (await previewRow(id, 3))?.service_id as string;
    await removePreviewCapability.run(ctx, { service: "web", pullRequest: 3 } as never);
    await runJobs();
    expect(runner.serviceContainers(previewId)).toHaveLength(0);
  });
});

describe("pull request events from each host (spec 33.1, 16)", () => {
  test("GitLab merge requests, Bitbucket and Gitea pull requests read into one shape", () => {
    const gitlab = parsePullRequest(
      "gitlab",
      {
        object_kind: "merge_request",
        project: { id: 5, path_with_namespace: "team/web" },
        user: { username: "maya" },
        object_attributes: {
          iid: 3,
          action: "update",
          oldrev: "1".repeat(40),
          title: "Header",
          source_branch: "header",
          target_branch: "main",
          source_project_id: 6,
          target_project_id: 5,
          url: "https://gitlab.example.com/team/web/-/merge_requests/3",
          last_commit: { id: "A".repeat(40) },
        },
      },
      new Headers({ "x-gitlab-event": "Merge Request Hook" }),
    );
    expect(gitlab).toMatchObject({
      action: "updated",
      number: 3,
      headCommit: "a".repeat(40),
      headRef: "refs/merge-requests/3/head",
      fromFork: true,
      repository: { id: "5", fullName: "team/web" },
    });
    const bitbucket = parsePullRequest(
      "bitbucket",
      {
        repository: { uuid: "{r}", full_name: "team/web" },
        pullrequest: {
          id: 4,
          title: "Header",
          author: { nickname: "maya" },
          source: {
            branch: { name: "header" },
            commit: { hash: "abcdef123456" },
            repository: { full_name: "team/web" },
          },
          destination: { branch: { name: "main" }, repository: { full_name: "team/web" } },
        },
      },
      new Headers({ "x-event-key": "pullrequest:fulfilled" }),
    );
    expect(bitbucket).toMatchObject({
      action: "closed",
      number: 4,
      fromFork: false,
      headRef: null,
    });
    const gitea = parsePullRequest(
      "gitea",
      {
        action: "synchronized",
        number: 8,
        pull_request: {
          number: 8,
          head: { ref: "x", sha: "f".repeat(40), repo: { full_name: "team/web" } },
          base: { ref: "main", repo: { full_name: "team/web" } },
        },
        repository: { id: 2, full_name: "team/web" },
      },
      new Headers({ "x-gitea-event": "pull_request" }),
    );
    expect(gitea).toMatchObject({ action: "updated", number: 8, fromFork: false });
    // Labels, reviews and the like are no event a preview acts on.
    expect(
      parsePullRequest(
        "github",
        { action: "labeled", pull_request: {} },
        new Headers({ "x-github-event": "pull_request" }),
      ),
    ).toBeNull();
  });

  test("a preview's settings: the pull request's branch, no ports, its own volumes, no bind mounts", () => {
    const settings = previewSettings(
      {
        source: { type: "provider", branch: "main", repository: "acme/web" },
        ports: [{ published: 80, target: 3000 }],
        mounts: [
          { type: "volume", id: "a", name: "data", containerPath: "/d", volume: "nz-web-data" },
          { type: "volume", id: "b", name: "shared", containerPath: "/s", sharedFrom: "x" },
          { type: "bind", id: "c", hostPath: "/etc", containerPath: "/e" },
          { type: "file", id: "d", containerPath: "/f" },
        ],
        deploy: { autodeploy: true, keepVersions: 5, stabilitySeconds: 10 },
        previews: { enabled: true },
      },
      "header",
    );
    expect(settings.source).toMatchObject({ branch: "header" });
    expect(settings.ports).toEqual([]);
    expect(settings.mounts).toEqual([
      { type: "volume", id: "a", name: "data", containerPath: "/d" },
      { type: "volume", id: "b", name: "shared", containerPath: "/s" },
      { type: "file", id: "d", containerPath: "/f" },
    ]);
    expect(settings.deploy).toMatchObject({
      autodeploy: false,
      keepVersions: 1,
      stabilitySeconds: 10,
    });
    expect(settings.previews).toBeUndefined();
  });

  test("the comment for each state", () => {
    const base = { note: null, commit: "b".repeat(40), appName: "web", limit: 3 };
    expect(commentBody({ ...base, state: "building", host: "pr-1-web.example.com" })).toContain(
      "It will be at https://pr-1-web.example.com",
    );
    expect(commentBody({ ...base, state: "failed", host: null })).toContain("**Failed**");
    expect(commentBody({ ...base, state: "waiting", host: null })).toContain(
      "No preview: this app already has 3 open previews.",
    );
  });
});
