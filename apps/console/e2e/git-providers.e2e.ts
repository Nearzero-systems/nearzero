import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { type FakeGitea, startFakeGitea } from "../test-support/git-seed.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Git providers end to end in a browser (spec 16.1, 16.5, 6.1, 6.3, 6.6): on the new-application
 * page the owner has no Gitea account, chooses "Connect account", lands on Settings → Git
 * providers with the Gitea dialog open, saves an OAuth application, goes through Gitea's
 * authorization (a fake Gitea that consents at once) and comes back to the new-application page
 * on the Repository step; filters, picks a repository, sees its branch and app folders, creates
 * the application on the workspace's server (new services go on servers, spec 32.21), and finds the
 * Gitea tab of its Source panel filled in with the webhook Nearzero registered. Then "Gitea"
 * pushes, signed with that webhook's secret, and a deploy is queued.
 *
 *   bun test e2e/git-providers.e2e.ts             (the dev console)
 *   E2E_CONSOLE=built bun test e2e/git-providers.e2e.ts   (builds and runs the production build)
 *   E2E_CONSOLE=built CONSOLE_ENTRY=./.m8/dist/server/entry.mjs …   (a build made elsewhere)
 *
 * Needs the development PostgreSQL; uses ports 4190 and 4490 and a database nz_m8_e2e_*.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
/** The start of GitHub's own mark's path (spec 32.31). */
const GITHUB_MARK = "M12 .297c-6.63 0-12 5.373-12 12";
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const INSECURE_CONTEXT = `(() => {
  for (const [owner, name] of [[Crypto.prototype, "randomUUID"], [Crypto.prototype, "subtle"], [Navigator.prototype, "clipboard"]]) {
    try { delete owner[name]; } catch {}
  }
})();`;

let stack: Stack;
let gitea: FakeGitea;
let server: FakeServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let api: ApiSession;
let projectId = "";
let environmentId = "";
const problems: string[] = [];

beforeAll(async () => {
  const built = process.env.E2E_CONSOLE === "built";
  if (built && !process.env.CONSOLE_ENTRY && process.env.E2E_SKIP_BUILD !== "1")
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  gitea = startFakeGitea();
  stack = await startStack({
    console: built ? "built" : "dev",
    label: "e2e",
    databasePrefix: "nz_m8",
    ...(process.env.CONSOLE_ENTRY ? { consoleEntry: process.env.CONSOLE_ENTRY } : {}),
    controlPort: 4190,
    consolePort: 4490,
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  // The server the new-application page offers, chosen by default.
  server = await addFakeServer(stack.controlUrl, api);
  const project = await api.call<{ project: { id: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "Shop" },
  );
  projectId = project.project.id;
  environmentId = project.environmentId;
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(INSECURE_CONTEXT);
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: "dusk", url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  page.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text())) {
      problems.push(`console error: ${message.text()}`);
    }
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== stack.consoleUrl || url.pathname.startsWith("/git-providers/")) return;
    for (const name of ["code", "token", "secret", "password"]) {
      if (url.searchParams.has(name)) problems.push(`${name} in an address: ${url.pathname}`);
    }
  });
}, 300_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await stack?.stop();
  gitea?.stop();
});

async function toast(text: string | RegExp): Promise<void> {
  await page.locator(".nz-toast", { hasText: text }).last().waitFor({ timeout: 15_000 });
}

describe("connecting Gitea and importing a repository", () => {
  const newApp = () =>
    `${stack.consoleUrl}/acme/dashboard/projects/${projectId}/${environmentId}/new-application`;

  test("with no account, Connect account opens the Gitea dialog and remembers where to come back", async () => {
    await page.goto(newApp());
    const card = page.locator('[data-provider-card="gitea"]');
    await expect(card.textContent()).resolves.toContain(
      "No Gitea accounts connected. Connect one to import repositories.",
    );
    await card.getByRole("link", { name: "Connect account" }).click();
    await page.locator("#nz-git-connect-gitea[open]").waitFor();
    expect(page.url()).toContain("connect=gitea");
    const returnTo = await page
      .locator('#nz-git-connect-gitea input[name="returnTo"]')
      .inputValue();
    expect(returnTo).toBe(
      `/acme/dashboard/projects/${projectId}/${environmentId}/new-application?provider=gitea`,
    );
  });

  test("GitHub is drawn with GitHub's own mark, legible in light and dark, on a phone too (spec 32.31)", async () => {
    const shots = resolve(CONSOLE_ROOT, "test-artifacts", "git-providers");
    await mkdir(shots, { recursive: true });
    for (const theme of ["light", "dark"] as const) {
      for (const width of [375, 1280]) {
        const themed = await browser.newContext({ viewport: { width, height: 900 } });
        await themed.addInitScript(INSECURE_CONTEXT);
        await themed.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        const view = await themed.newPage();
        for (const [where, url, mark] of [
          ["new-application", newApp(), '[data-logo="github"] path'],
          [
            "git-providers",
            `${stack.consoleUrl}/acme/dashboard/settings/git-providers`,
            ".nz-provider-logo--github path",
          ],
        ] as const) {
          await view.goto(url);
          const path = view.locator(mark).first();
          await path.waitFor();
          expect(await path.getAttribute("d"), `${where} ${theme} ${width}`).toStartWith(
            GITHUB_MARK,
          );
          // The mark takes the text colour: dark on light, light on dark.
          const fill = await path.evaluate((node) => getComputedStyle(node).fill);
          const [red = 0] = (fill.match(/\d+/g) ?? []).map(Number);
          expect(
            theme === "dark" ? red > 200 : red < 60,
            `${where} ${theme} ${width} ${fill}`,
          ).toBe(true);
          await view.screenshot({
            path: resolve(shots, `github-mark-${where}-${theme}-${width}.png`),
          });
        }
        await themed.close();
      }
    }
  });

  test("Save and connect goes through Gitea's authorization and comes back to the import", async () => {
    const dialog = page.locator("#nz-git-connect-gitea");
    await dialog.locator('input[name="name"]').fill("Team Gitea");
    await dialog.locator('input[name="url"]').fill(gitea.base);
    await dialog.locator('input[name="clientId"]').fill(gitea.hosts.gitea.clientId);
    await dialog.locator('input[name="clientSecret"]').fill(gitea.hosts.gitea.clientSecret);
    await Promise.all([
      page.waitForURL(/new-application\?provider=gitea/, { timeout: 30_000 }),
      dialog.getByRole("button", { name: "Save and connect" }).click(),
    ]);
    await toast("Gitea connected");
    await page.locator('[data-step="repository"]:not([hidden])').waitFor();
    await page.locator("[data-git-repo]").first().waitFor();
    const names = await page.locator(".nz-git-repo-name").allTextContents();
    expect(names.sort()).toEqual(["team/docs", "team/web"]);
  });

  test("filter, pick, configure and create the application", async () => {
    await page.fill("[data-git-filter]", "web");
    await page.waitForFunction(() => document.querySelectorAll("[data-git-repo]").length === 1);
    await page.locator("[data-git-repo]").first().click();
    await page.locator('[data-step="configure"]:not([hidden])').waitFor();
    expect(await page.inputValue('input[name="repository"]')).toBe("team/web");
    expect(await page.inputValue("[data-git-branch]")).toBe("main");
    await page.waitForFunction(() =>
      Array.from(
        (document.querySelector("[data-git-build-path]") as HTMLSelectElement).options,
      ).some((option) => option.value === "apps/api"),
    );
    expect(await page.inputValue('input[name="name"]')).toBe("web");
    await Promise.all([
      page.waitForURL(/\/services\/[0-9a-f-]{36}$/, { timeout: 30_000 }),
      page.getByRole("button", { name: "Create application" }).click(),
    ]);
    // The Source section starts closed, as in the reference (spec 21.10); open it.
    const source = page.locator('details[id^="nz-source-fold-"]');
    expect(await source.evaluate((fold) => (fold as HTMLDetailsElement).open)).toBe(false);
    await source.locator("> summary").click();
    const tab = page.locator('[role="tab"][aria-selected="true"]', { hasText: "Gitea" });
    await tab.waitFor();
    const panel = page.locator('[data-git-source-tab="gitea"]');
    expect(await panel.locator("[data-git-source-repo]").inputValue()).toBe("team/web");
    await expect(panel.locator("[data-git-push]").textContent()).resolves.toContain(
      "Nearzero added a webhook to team/web on Gitea",
    );
    expect(gitea.hosts.hooks).toHaveLength(1);
  });

  test("a push Gitea signs with the webhook's secret queues a deploy; a wrong signature doesn't", async () => {
    const hook = gitea.hosts.hooks[0];
    if (!hook) throw new Error("No webhook was registered.");
    const body = JSON.stringify({
      ref: "refs/heads/main",
      before: "1".repeat(40),
      after: "2".repeat(40),
      repository: { id: 21, full_name: "team/web" },
      commits: [{ added: [], modified: ["src/index.ts"], removed: [] }],
      head_commit: { message: "Push from Gitea" },
    });
    const send = (secret: string) =>
      fetch(hook.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitea-event": "push",
          "x-gitea-signature": createHmac("sha256", secret).update(body).digest("hex"),
        },
        body,
      });
    expect((await send("not-the-secret")).status).toBe(401);
    const accepted = await send(hook.secret);
    expect(accepted.status).toBe(202);
    const answer = (await accepted.json()) as { deployed: boolean; deploymentId: string };
    expect(answer.deployed).toBe(true);
    const deployment = await api.call<{ deployment: { title: string; trigger: string } }>(
      "GET",
      `/deployments/${answer.deploymentId}`,
    );
    expect(deployment.deployment).toMatchObject({ title: "Push from Gitea", trigger: "push" });
  });

  test("a pasted private address the Gitea connection sees is fetched through it (spec 32.27a)", async () => {
    await page.goto(newApp());
    const url = page.locator("#nz-app-repo-url");
    await url.waitFor();
    // Nearzero can't read it without signing in; the connected Gitea sees it.
    await url.fill(`${gitea.base.replace(/^http:/, "https:")}/team/docs.git`);
    await page.locator("[data-app-public-url]").getByRole("button", { name: "Continue" }).click();
    const configure = page.locator("[data-app-configure]");
    await configure.waitFor({ state: "visible", timeout: 30_000 });
    // The connection may be shared rather than the person's own: "the", not "your" (32.29d).
    expect(await configure.locator("[data-branch-note]").textContent()).toBe(
      "This repository is private. Nearzero will fetch it with the Gitea connection gitea-user.",
    );
    expect(await configure.locator("#nz-app-repo").inputValue()).toBe("team/docs");
    expect(await configure.locator("#nz-app-branch").inputValue()).toBe("main");
    // Its branches and app folders come from Gitea, as when the repository is picked.
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("[data-git-branches] option")).some(
        (option) => (option as HTMLOptionElement).value === "develop",
      ),
    );
    await page.waitForFunction(() =>
      Array.from(
        (document.querySelector("[data-git-build-path]") as HTMLSelectElement).options,
      ).some((option) => option.value === "apps/api"),
    );
    expect(
      await configure.evaluate((form) => ({ ...(form as HTMLFormElement).dataset })),
    ).toMatchObject({ gitSource: "provider", repository: "team/docs" });
    // Created, the application's source is the Gitea repository, not the address.
    await Promise.all([
      page.waitForURL(/\/services\/[0-9a-f-]{36}$/, { timeout: 30_000 }),
      page.getByRole("button", { name: "Create application" }).click(),
    ]);
    const serviceId = page.url().split("/").pop() ?? "";
    const saved = await api.call<{ source: Record<string, unknown> | null }>(
      "GET",
      `/services/${serviceId}/git-source`,
    );
    expect(saved.source).toMatchObject({
      type: "provider",
      provider: "gitea",
      repository: "team/docs",
    });
  }, 90_000);

  test("a public repository the Gitea connection sees, whose branch lookup failed, keeps its address (spec 32.29d)", async () => {
    // Nearzero's own lookup fails here for another reason than signing in (the host can't be
    // reached from it), and Gitea says the repository is public: nothing calls it private, and
    // it is fetched from its address, with main.
    const web = gitea.hosts.gitea.repositories.find((item) => item.fullName === "team/web");
    if (!web) throw new Error("The fake Gitea has no team/web.");
    web.private = false;
    try {
      await page.goto(newApp());
      const url = page.locator("#nz-app-repo-url");
      await url.waitFor();
      const address = `${gitea.base.replace(/^http:/, "https:")}/team/web.git`;
      await url.fill(address);
      await page.locator("[data-app-public-url]").getByRole("button", { name: "Continue" }).click();
      const configure = page.locator("[data-app-configure]");
      await configure.waitFor({ state: "visible", timeout: 30_000 });
      expect(await configure.locator("[data-branch-note]").textContent()).toBe(
        "The default branch couldn't be looked up, so the branch is main. Change it if the repository uses another.",
      );
      expect(await configure.locator("#nz-app-repo").inputValue()).toBe(address);
      expect(await configure.locator("#nz-app-branch").inputValue()).toBe("main");
      expect(await configure.getAttribute("data-git-source")).not.toBe("provider");
    } finally {
      web.private = true;
    }
  }, 90_000);

  test("changing the account empties the list at once and says whose repositories are loading; a search and a failure say so too (spec 32.36)", async () => {
    const second = await api.call<{ provider: { id: string } }>("POST", "/git-providers/gitea", {
      name: "Second Gitea",
      url: gitea.base,
      accessToken: gitea.hosts.gitea.accessToken,
    });
    // Every repositories answer waits until the test lets it through; the next one can fail.
    const REPOSITORIES = "**/api/v1/git-providers/*/repositories*";
    const held: (() => void)[] = [];
    let failNext = false;
    const hold = (view: Page) =>
      view.route(REPOSITORIES, async (route) => {
        await new Promise<void>((release) => held.push(release));
        if (failNext) {
          failNext = false;
          await route.fulfill({
            status: 429,
            contentType: "application/json",
            body: JSON.stringify({
              error: {
                code: "rate_limited",
                message: "Gitea is limiting requests right now. Try again in a minute.",
              },
            }),
          });
        } else await route.continue();
      });
    const letThrough = async () => {
      for (let i = 0; i < 400 && held.length === 0; i++) await Bun.sleep(25);
      const release = held.shift();
      if (!release) throw new Error("no repositories request was waiting");
      release();
    };
    const spinnerShown = (view: Page, where: string) =>
      view.waitForFunction((selector) => {
        const spin = document.querySelector(selector);
        return spin !== null && getComputedStyle(spin).visibility === "visible";
      }, `${where} .nz-spinner`);
    const shots = resolve(CONSOLE_ROOT, "test-artifacts", "32-36");
    await mkdir(shots, { recursive: true });

    await hold(page);
    await page.goto(`${newApp()}?provider=gitea`);
    const step = page.locator('[data-step="repository"]');
    const list = page.locator("[data-git-repo-list]");
    const note = page.locator("[data-git-repo-note]");
    const status = list.locator(".nz-git-repo-status");
    const accounts = JSON.parse(
      (await page.locator("[data-new-app]").getAttribute("data-git-accounts")) ?? "[]",
    ) as { id: string; kind: string; name: string; account: string | null }[];
    const label = (id: string) => {
      const account = accounts.find((item) => item.id === id);
      return account?.account ?? account?.name;
    };
    const first = await page.inputValue("[data-git-account]");
    const other = accounts.find((item) => item.kind === "gitea" && item.id !== first)?.id ?? "";
    expect([first, other]).toContain(second.provider.id);

    // The first load: a spinner and whose repositories, in the list's place.
    await status.waitFor();
    expect(await status.getAttribute("data-git-repo-status")).toBe("loading");
    expect(await status.getAttribute("role")).toBe("status");
    expect(await status.textContent()).toBe(`Loading repositories from ${label(first)}…`);
    await spinnerShown(page, ".nz-git-repo-status");
    await letThrough();
    await page.waitForFunction(() => document.querySelectorAll("[data-git-repo]").length === 2);
    expect(await note.textContent()).toBe("2 repositories.");

    // Another account: the first account's repositories go at once, so none can be picked for it.
    await page.selectOption("[data-git-account]", other);
    await status.waitFor();
    expect(await list.locator("[data-git-repo]").count()).toBe(0);
    expect(await status.textContent()).toBe(`Loading repositories from ${label(other)}…`);
    expect(await note.textContent()).toBe("");
    await spinnerShown(page, ".nz-git-repo-status");
    await step.screenshot({ path: resolve(shots, "account-loading-1280-dusk.png") });
    await letThrough();
    await page.waitForFunction(() => document.querySelectorAll("[data-git-repo]").length === 2);
    expect(await list.getAttribute("data-account")).toBe(other);

    // A search keeps the results, dimmed and still clickable, with a spinner above them.
    await page.fill("[data-git-filter]", "web");
    await page.waitForFunction(
      () =>
        document.querySelector("[data-git-repo-list]")?.getAttribute("data-state") === "searching",
    );
    expect(await note.textContent()).toBe('Searching for "web"…');
    expect(await note.locator(".nz-spinner").count()).toBe(1);
    expect(await list.locator("[data-git-repo]").count()).toBe(2);
    expect(
      await list
        .locator("[data-git-repo]")
        .first()
        .evaluate((row) => getComputedStyle(row).opacity),
    ).toBe("0.6");
    await spinnerShown(page, "[data-git-repo-note]");
    await step.screenshot({ path: resolve(shots, "searching-1280-dusk.png") });
    await letThrough();
    await page.waitForFunction(() => document.querySelectorAll("[data-git-repo]").length === 1);
    expect(await note.textContent()).toBe("1 repository.");
    expect(await note.locator(".nz-spinner").count()).toBe(0);

    // A failed load says why in the list, with Try again.
    failNext = true;
    await page.selectOption("[data-git-account]", first);
    await letThrough();
    const failed = list.locator('[data-git-repo-status="failed"]');
    await failed.waitFor();
    expect(await failed.getAttribute("role")).toBe("alert");
    expect(await failed.locator("p").textContent()).toBe(
      "Gitea is limiting requests right now. Try again in a minute.",
    );
    expect(await list.locator("[data-git-repo]").count()).toBe(0);
    await step.screenshot({ path: resolve(shots, "failed-1280-dusk.png") });
    await failed.getByRole("button", { name: "Try again" }).click();
    expect(await status.getAttribute("data-git-repo-status")).toBe("loading");
    await letThrough();
    await page.waitForFunction(() => document.querySelectorAll("[data-git-repo]").length === 1);
    await page.unroute(REPOSITORIES);

    // The loading state in every theme, on a phone too, inside the list's box.
    for (const theme of ["light", "dark", "dusk"] as const) {
      for (const width of [375, 1280]) {
        const themed = await browser.newContext({ viewport: { width, height: 900 } });
        await themed.addInitScript(INSECURE_CONTEXT);
        await themed.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        const view = await themed.newPage();
        await hold(view);
        await view.goto(`${newApp()}?provider=gitea`);
        await view.locator(".nz-git-repo-status").waitFor();
        await spinnerShown(view, ".nz-git-repo-status");
        const fits = await view
          .locator("[data-git-repo-list]")
          .evaluate((box) => box.scrollWidth <= box.clientWidth);
        expect(fits, `${theme} ${width}`).toBe(true);
        await view
          .locator('[data-step="repository"]')
          .screenshot({ path: resolve(shots, `loading-${width}-${theme}.png`) });
        await letThrough();
        await view.waitForFunction(() => document.querySelectorAll("[data-git-repo]").length > 0);
        await themed.close();
      }
    }
  });

  test("the new-application page keeps the rail, with no button to open it; other project pages keep the person's choice (spec 32.37)", async () => {
    const shots = resolve(CONSOLE_ROOT, "test-artifacts", "32-37");
    await mkdir(shots, { recursive: true });
    const overview = `${stack.consoleUrl}/acme/dashboard/projects/${projectId}/${environmentId}/overview`;
    for (const saved of ["open", "closed"] as const) {
      const themed = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await themed.addInitScript(INSECURE_CONTEXT);
      await themed.addCookies([
        { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
        { name: "nz_theme", value: "dusk", url: stack.consoleUrl },
        { name: "nz_nav", value: saved, url: stack.consoleUrl },
      ]);
      const view = await themed.newPage();
      const nav = view.locator("[data-primary-nav]");
      await view.goto(`${newApp()}?provider=gitea`);
      await view.locator("[data-git-repo]").first().click();
      await view.locator('[data-step="configure"]:not([hidden])').waitFor();
      expect(await nav.getAttribute("data-state"), saved).toBe("closed");
      expect(await view.locator("[data-nav-toggle]").count(), saved).toBe(0);
      expect(Math.round((await nav.boundingBox())?.width ?? 0), saved).toBe(52);
      if (saved === "open") {
        await view.screenshot({ path: resolve(shots, "configure-rail-1280-dusk.png") });
      }
      // Elsewhere the sidebar is as the person left it, with its button.
      await view.goto(overview);
      expect(await nav.getAttribute("data-state"), saved).toBe(saved);
      expect(await view.locator("[data-nav-toggle]").count(), saved).toBe(1);
      await themed.close();
    }
  });

  test("no script errors, and no code or token in any address", () => {
    expect(problems).toEqual([]);
  });
});
