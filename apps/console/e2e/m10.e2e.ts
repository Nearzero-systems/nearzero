import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { handoffFolder } from "../test-support/fake-runner-link.ts";
import { M10Runner } from "../test-support/m10-runner.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Tasks, Analytics, monitoring and notification channels through the console (spec 12–15), and
 * a sweep of their pages in Light, Dark and Dusk at 375, 768, 1024 and 1440px:
 * - a task is added (a syntax error on line 3 is refused with its line first), run, and its run
 *   shows Succeeded with its log in the Run history panel;
 * - a Custom webhook channel is added and its Test notification reaches a local fake server;
 * - Analytics counts the host router's requests (a pretend request log) and opens a request;
 * - About Nearzero and a server's details show live monitoring, and alert thresholds save;
 * - a channel's edit dialog says whose sight it sends with; removing that person says the
 *   channel stops, the bell and the channel say so, and Take over asks first (spec 32.28f).
 * The servers are pretend runners over the real WebSocket (test-support/m10-runner.ts). The
 * sweep fails on script or console errors and on horizontal page scroll.
 *
 *   bun test e2e/m10.e2e.ts            (builds the console and runs the production build)
 *   E2E_CONSOLE=dev bun test e2e/...   (uses the dev server instead)
 *
 * Needs the development PostgreSQL; uses ports 4230 and 4530 and a database named nz_m10_….
 * Screenshots go to test-artifacts/m10/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "m10");
const SHOTS_28F = resolve(CONSOLE_ROOT, "test-artifacts", "32-28f");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const INSECURE_CONTEXT = `(() => {
  for (const [owner, name] of [[Crypto.prototype, "randomUUID"], [Crypto.prototype, "subtle"], [Navigator.prototype, "clipboard"]]) {
    try { delete owner[name]; } catch {}
  }
})();`;
const THEMES = ["light", "dark", "dusk"] as const;
const WIDTHS = [375, 768, 1024, 1440];

let stack: Stack;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let host: M10Runner;
let server: M10Runner;
let api: ApiSession;
let serverId = "";
let hook: ReturnType<typeof Bun.serve>;
const hookRequests: unknown[] = [];
const problems: string[] = [];

function watch(target: Page): void {
  target.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text())) {
      problems.push(`console error: ${message.text()}`);
    }
  });
}

async function toast(text: string | RegExp): Promise<string> {
  const match = page.locator(".nz-toast", { hasText: text }).last();
  await match.waitFor({ timeout: 40_000 });
  return ((await match.textContent()) ?? "").trim();
}

/** The page's own script runs before anything is clicked (slow machines load it late). */
async function settle(): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

async function setTheme(theme: string): Promise<void> {
  await context.addCookies([{ name: "nz_theme", value: theme, url: stack.consoleUrl }]);
}

async function shoot(name: string, path: string, ready?: () => Promise<void>): Promise<void> {
  for (const theme of ["dusk", "light"] as const) {
    await setTheme(theme);
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      await page.goto(`${stack.consoleUrl}${path}`);
      await page.waitForLoadState("networkidle").catch(() => {});
      await ready?.();
      await page.screenshot({
        path: resolve(SHOTS, `${name}-${theme}-${width}.png`),
        fullPage: true,
      });
    }
  }
  await setTheme("dusk");
  await page.setViewportSize({ width: 1280, height: 900 });
}

/**
 * Spec 32.28f's words, in Light and Dark at 1280 and 375: `show` opens the page and whatever
 * dialog or panel is pictured; `after` closes it again.
 */
async function shoot28f(
  name: string,
  show: () => Promise<void>,
  after?: () => Promise<void>,
): Promise<void> {
  for (const theme of ["light", "dark"] as const) {
    await setTheme(theme);
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      await show();
      // Dialogs and the bell's panel fade in: picture them once they have.
      await page.waitForTimeout(300);
      await page.evaluate(() =>
        Promise.race([
          Promise.all(document.getAnimations().map((item) => item.finished.catch(() => null))),
          new Promise((done) => setTimeout(done, 2_000)),
        ]),
      );
      await page.screenshot({ path: resolve(SHOTS_28F, `${name}-${theme}-${width}.png`) });
      await after?.();
    }
  }
  await setTheme("dusk");
  await page.setViewportSize({ width: 1280, height: 900 });
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  await mkdir(SHOTS_28F, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1")
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  const folder = await handoffFolder("m10");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "m10",
    controlPort: 4230,
    consolePort: 4530,
    databasePrefix: "nz_m10",
    env: { NEARZERO_RUNNER_HANDOFF_DIR: folder },
  });
  hook = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      hookRequests.push(await request.json().catch(() => null));
      return Response.json({ ok: true });
    },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  host = await M10Runner.joinHost(stack.controlUrl, folder);
  host.addRequests(120, "shop.example.com");
  const generated = await api.call<{ publicKey: string; privateKey: string }>(
    "POST",
    "/ssh-keys/generate",
    { type: "ed25519", name: "fake" },
  );
  const key = await api.call<{ key: { id: string } }>("POST", "/ssh-keys", {
    name: "fake",
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
  });
  const created = await api.call<{ server: { id: string } }>("POST", "/servers", {
    name: "web-1",
    sshKeyId: key.key.id,
    address: "203.0.113.10",
    port: 22,
    sshUser: "root",
  });
  serverId = created.server.id;
  const join = await api.call<{ token: string }>("POST", `/servers/${serverId}/join-command`);
  server = await M10Runner.join(stack.controlUrl, join.token);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const view = await api.call<{ server: { readiness: string } }>("GET", `/servers/${serverId}`);
    if (view.server.readiness === "ready") break;
    if (Date.now() > deadline)
      throw new Error(`the fake server never became ready (${view.server.readiness})`);
    await Bun.sleep(300);
  }
  const project = await api.call<{ project: { id: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "storefront" },
  );
  const app = await api.call<{ service: { id: string } }>(
    "POST",
    `/environments/${project.environmentId}/services`,
    {
      kind: "application",
      name: "web",
      serverId,
    },
  );
  server.services.add(app.service.id);

  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(INSECURE_CONTEXT);
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: "dusk", url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  watch(page);
}, 900_000);

afterAll(async () => {
  host?.stop();
  server?.stop();
  hook?.stop(true);
  await browser?.close();
  await stack?.stop();
});

describe("M10 through the console", () => {
  test("Tasks: Check and save refuses line 3, then saves; Run shows Succeeded with its log", async () => {
    await page.goto(`${stack.consoleUrl}/acme/dashboard/tasks`);
    await settle();
    expect(await page.locator(".nz-empty-title").textContent()).toBe("No tasks yet");
    expect(await page.locator(".nz-empty-text").textContent()).toBe(
      "A task runs a command on a schedule, like a nightly cleanup or a report.",
    );
    await page.getByRole("button", { name: "Add task" }).first().click();
    const dialog = page.locator("#nz-task");
    await dialog.waitFor({ state: "visible" });
    await dialog.locator("#nz-task-name").fill("Clear cache");
    expect(await dialog.locator("#nz-task-place option").allTextContents()).toEqual(
      expect.arrayContaining(["web (storefront / development)", "web-1", "Nearzero host"]),
    );
    await dialog
      .locator("#nz-task-place")
      .selectOption({ label: "web (storefront / development)" });
    await dialog.locator("#nz-task-preset").selectOption({ label: "Every minute" });
    await dialog.locator("#nz-task-zone").fill("Asia/Kolkata");
    expect(await dialog.locator("[data-task-next]").textContent()).toContain("(Asia/Kolkata)");
    await dialog.locator("#nz-task-script").fill("echo one\necho two\nif true; then\n");
    await dialog.getByRole("button", { name: "Check and save" }).click();
    await dialog.locator("#nz-task-script-error", { hasText: "line 3" }).waitFor();
    await page.screenshot({ path: resolve(SHOTS, "e2e-task-line-3.png") });
    await dialog.locator("#nz-task-script").fill("rm -rf /tmp/cache\necho cleared\n");
    await dialog.getByRole("button", { name: "Check and save" }).click();
    // A container's two-line command runs as one shell command: warned, then Save anyway (G3-15).
    await dialog
      .locator('[data-task-notes] [data-tone="warning"]', {
        hasText: "the task fails only if the last one does",
      })
      .waitFor();
    await dialog.getByRole("button", { name: "Save anyway" }).click();
    expect(await toast("Task created")).toContain("Task created");
    const row = page.locator("[data-task-row]", { hasText: "Clear cache" });
    await row.waitFor();
    // The Cron column shows the cron, with the schedule in words on hover (spec 21.10).
    expect(await row.textContent()).toContain("* * * * *");
    expect(await row.locator('[title^="Every minute"]').count()).toBe(1);
    expect(await row.textContent()).toContain("Asia/Kolkata");
    await row.getByRole("button", { name: "Run" }).click();
    expect(await toast("Task started")).toContain("Task started");
    const panel = page.locator("#nz-task-history");
    await panel.waitFor({ state: "visible" });
    await panel.locator(".nz-pill", { hasText: "Succeeded" }).first().waitFor({ timeout: 30_000 });
    await panel
      .locator("[data-run-log]", { hasText: "Done." })
      .first()
      .waitFor({ timeout: 15_000 });
    await page.screenshot({ path: resolve(SHOTS, "e2e-task-history.png") });
    await page.keyboard.press("Escape");
  }, 180_000);

  test("Channels: a Custom webhook channel's Test notification arrives", async () => {
    await page.goto(`${stack.consoleUrl}/acme/dashboard/settings/channels`);
    await settle();
    expect(await page.locator("h1.nz-title").textContent()).toBe("Notifications");
    expect(await page.locator(".nz-empty-text").textContent()).toBe(
      "Add an email address, Slack, Discord, Telegram or a webhook, and choose what it hears about.",
    );
    await page.getByRole("button", { name: "Add channel" }).first().click();
    const dialog = page.locator("#nz-channel");
    await dialog.waitFor({ state: "visible" });
    await dialog.locator("#nz-channel-name").fill("Ops hook");
    await dialog.locator("#nz-channel-type").selectOption("webhook");
    await dialog.locator("#nz-ch-webhook-url").fill(`http://127.0.0.1:${hook.port}/nearzero`);
    await dialog.getByRole("button", { name: "Add header" }).click();
    await dialog.locator("[data-header-name]").fill("Authorization");
    await dialog.locator("[data-header-value]").fill("Bearer e2e-header-secret");
    await dialog.getByLabel("Deploy failed", { exact: true }).check();
    await dialog.getByLabel("Server alert", { exact: true }).check();
    await dialog.getByRole("button", { name: "Test notification" }).click();
    await dialog
      .locator("[data-channel-test-result]", {
        hasText: "Test sent. Check Custom webhook for the message.",
      })
      .waitFor();
    expect(hookRequests.length).toBe(1);
    await page.screenshot({ path: resolve(SHOTS, "e2e-channel-test.png") });
    await dialog.getByRole("button", { name: "Save" }).click();
    expect(await toast("Notification channel added")).toContain("added");
    const row = page.locator("[data-channel-row]", { hasText: "Ops hook" });
    await row.waitFor();
    expect(await row.textContent()).toContain("Failed deploys, Server alerts");
    expect(await page.content()).not.toContain("e2e-header-secret");
  }, 120_000);

  test("Channels: whose sight a channel sends with; its person leaving stops it, and Take over asks first (spec 32.28f)", async () => {
    // Mia joins with "Manage notification channels" and adds a channel of her own.
    const invited = await api.call<{ delivery: { link: string } }>(
      "POST",
      "/workspace/invitations",
      { email: "mia@example.com", role: "member", policyIds: [] },
    );
    const link = new URL(invited.delivery.link);
    const mia = new ApiSession(stack.consoleUrl);
    await mia.call("POST", "/auth/register", {
      token: link.searchParams.get("token"),
      proof: link.searchParams.get("proof") ?? undefined,
      password: "member-password-1",
    });
    await mia.call("POST", "/onboarding/name", { name: "Mia Member" });
    const members = await api.call<{ members: { person: { id: string; email: string } }[] }>(
      "GET",
      "/workspace/members",
    );
    const miaId = members.members.find((item) => item.person.email === "mia@example.com")?.person
      .id as string;
    await api.call("PUT", `/workspace/members/${miaId}/access`, {
      policyIds: [],
      capabilities: ["notifications.manage"],
      scope: {
        allProjects: false,
        projectIds: [],
        environmentIds: [],
        serviceIds: [],
        allServers: false,
        serverIds: [],
        allGitAccounts: false,
        gitAccountIds: [],
      },
    });
    // A public address, so no lookup is needed; nothing is sent to it here.
    await mia.call("POST", "/notification-channels", {
      name: "Mia hook",
      type: "webhook",
      fields: { url: "http://34.120.0.10/nearzero" },
      events: ["deploy.failed"],
    });

    const channels = `${stack.consoleUrl}/acme/dashboard/settings/channels`;
    const row = () => page.locator("[data-channel-row]", { hasText: "Mia hook" });
    const dialog = page.locator("#nz-channel");
    const note = dialog.locator("[data-channel-person]");
    const openEdit = async () => {
      await page.goto(channels);
      await settle();
      await row().getByRole("button", { name: "Edit" }).click();
      await dialog.waitFor({ state: "visible" });
    };
    const closeDialog = async () => {
      await page.keyboard.press("Escape");
      await page
        .locator("dialog[open]")
        .waitFor({ state: "detached" })
        .catch(() => {});
    };
    // The owner editing Mia's channel reads whose it is, and what repointing it does.
    await openEdit();
    expect(await note.isVisible()).toBe(true);
    expect((await note.locator("p").allTextContents()).map((text) => text.trim())).toEqual([
      "Sends what Mia Member may see.",
      "Changing where it sends makes it send only what you may see.",
    ]);
    await shoot28f("edit-dialog-note", openEdit, closeDialog);
    // Adding one says nothing of the kind.
    await page.goto(channels);
    await settle();
    await page.getByRole("button", { name: "Add channel" }).first().click();
    await dialog.waitFor({ state: "visible" });
    expect(await note.isVisible()).toBe(false);
    await closeDialog();

    // Removing Mia says what stops.
    const people = `${stack.consoleUrl}/acme/dashboard/settings/members`;
    const remove = page.locator("#nz-member-remove");
    const openRemove = async () => {
      await page.goto(people);
      await settle();
      await page.getByRole("button", { name: "Actions for Mia Member" }).click();
      await page.locator('[data-dialog-open="nz-member-remove"]:visible').click();
      await remove.waitFor({ state: "visible" });
    };
    await openRemove();
    expect((await remove.locator("[data-member-stops]").textContent())?.trim()).toBe(
      "These stop until someone takes them over: Channel Mia hook.",
    );
    await shoot28f("remove-dialog", openRemove, closeDialog);
    await openRemove();
    await remove.getByRole("button", { name: "Remove" }).click();
    expect(await toast("Removed from the workspace")).toContain("Removed");

    // The bell tells the owner, and counts it.
    const openBell = async () => {
      await page.goto(channels);
      await settle();
      await page.locator("[data-bell-button]").click();
      await page.locator("[data-bell-stopped]").waitFor({ state: "visible" });
    };
    await openBell();
    const card = page.locator("[data-bell-stopped] .nz-bell-card");
    expect(await card.count()).toBe(1);
    expect(await card.textContent()).toContain("Channel Mia hook");
    expect(await card.textContent()).toContain("Stopped: Mia Member left the workspace");
    expect(Number(await page.locator("[data-bell]").getAttribute("data-notices"))).toBe(1);
    await shoot28f("bell-stopped", openBell, async () => {
      await page.keyboard.press("Escape");
    });

    // The channel says so, and Take over asks first.
    await page.goto(channels);
    await settle();
    expect((await row().locator("[data-channel-stopped]").textContent())?.trim()).toBe(
      "Stopped: Mia Member left the workspace",
    );
    const take = page.locator("#nz-channel-take-over");
    const openTake = async () => {
      await page.goto(channels);
      await settle();
      await row().getByRole("button", { name: "Take over" }).click();
      await take.waitFor({ state: "visible" });
    };
    await shoot28f("channel-stopped", async () => {
      await page.goto(channels);
      await settle();
      await row().waitFor();
    });
    await openTake();
    expect((await take.locator('[data-fill-text="question"]').textContent())?.trim()).toBe(
      "This channel sends to where Mia Member set it. Taking it over sends what you may see there.",
    );
    await shoot28f("take-over-dialog", openTake, closeDialog);
    await openTake();
    await take.getByRole("button", { name: "Take over" }).click();
    expect(await toast("Channel taken over")).toContain("taken over");
    // The page reloads its data in place after the toast.
    await row().locator("[data-channel-stopped]").waitFor({ state: "detached", timeout: 20_000 });
    expect(await row().getByRole("button", { name: "Take over" }).count()).toBe(0);
    // It's the owner's now: it sends what they may see, to where Mia set it.
    await openEdit();
    expect((await note.locator("p").allTextContents()).map((text) => text.trim())).toEqual([
      "Sends what you may see.",
    ]);
    expect(await dialog.locator("#nz-ch-webhook-url").inputValue()).toBe(
      "http://34.120.0.10/nearzero",
    );
    await closeDialog();
    expect(problems).toEqual([]);
  }, 600_000);

  test("Analytics counts the host's requests, and a request opens in the drawer", async () => {
    // The Overview (spec 21.14): the numbers, the chart and the cards.
    await page.goto(`${stack.consoleUrl}/acme/dashboard/analytics`);
    await settle();
    await page.locator(".nz-stat-value").first().waitFor();
    expect((await page.locator(".nz-stat-value").first().textContent())?.trim()).toBe("120");
    // web-1's runner is connected and its log is read too (spec 37.1): nothing unread.
    expect(await page.locator("[data-unread-servers]").count()).toBe(0);
    expect(await page.locator(".nz-busy-hosts").textContent()).toContain("shop.example.com");
    // The request log is on the Requests view, not under the cards.
    expect(await page.locator("[data-request]").count()).toBe(0);
    // The chart's crosshair follows the keyboard.
    await page.locator(".nz-analytics-chart [data-line-chart]").focus();
    await page.keyboard.press("ArrowLeft");
    expect(await page.locator(".nz-analytics-chart .nz-chart-tip").isVisible()).toBe(true);
    // The confirms say what happens next, with logging on (G3-16).
    expect(await page.locator("#nz-analytics-delete").textContent()).toContain(
      "Request logging stays on, so new requests show up again right away.",
    );
    expect(await page.locator("#nz-analytics-logging").textContent()).toContain(
      "Requests already recorded stay until the next cleanup.",
    );
    // A status toggle in the toolbar's Filters panel filters at once (spec 35.3).
    const filters = page.locator("#nz-analytics-filter-panel");
    await page.locator('[popovertarget="nz-analytics-filter-panel"]').click();
    await filters.waitFor({ state: "visible" });
    await page.locator(".nz-status-chip", { hasText: "5xx" }).click();
    await page.waitForURL(/status=5xx/);
    expect(Number((await page.locator(".nz-stat-value").first().textContent())?.trim())).toBe(12);
    // The Filters button counts the one in use, and the panel opens again for the next filter.
    expect(await page.locator("[data-analytics-filter-count]").textContent()).toBe("1 in use");
    await filters.waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await filters.waitFor({ state: "hidden" });

    // The Requests view keeps the filter: only the twelve 5xx requests.
    await Promise.all([
      page.waitForURL((url) => url.searchParams.get("view") === "requests"),
      page.locator(".nz-analytics-views a", { hasText: "Requests" }).click(),
    ]);
    expect(new URL(page.url()).searchParams.getAll("status")).toEqual(["5xx"]);
    await page.locator("[data-request]").first().waitFor();
    const statuses = await page
      .locator("[data-request]")
      .evaluateAll((rows) =>
        rows.map(
          (row) =>
            (JSON.parse((row as HTMLElement).dataset.request ?? "{}") as { status: number }).status,
        ),
      );
    expect(statuses.length).toBe(12);
    expect(statuses.every((status) => status >= 500 && status < 600)).toBe(true);
    // No Server column (spec 37.1, 21.14): each request names its server in its ⓘ.
    expect(
      (await page.locator(".nz-requests-table thead th").allInnerTexts()).map((text) =>
        text.trim(),
      ),
    ).toEqual(["Time", "Request", "Status", "Project · service", "Country", "Details"]);
    const more = page.locator("[data-request]").first().locator("td.nz-request-more");
    await more.locator("[data-infotip-button]").click();
    const bubble = more.locator("[data-infotip-bubble]");
    await bubble.waitFor({ state: "visible" });
    expect(await bubble.locator(".nz-infotip-label").allTextContents()).toContain("Server");
    expect(await page.locator("#nz-request-drawer").isVisible()).toBe(false);
    await page.keyboard.press("Escape");
    await bubble.waitFor({ state: "hidden" });

    await page.locator("[data-request]").first().locator(".nz-request-time").click();
    const drawer = page.locator("#nz-request-drawer");
    await drawer.waitFor({ state: "visible" });
    expect(await drawer.locator("[data-request-json]").textContent()).toContain("RequestHost");
    await drawer.getByRole("button", { name: "Copy JSON" }).click();
    expect(await toast(/Copied/)).toContain("Copied");
    await page.screenshot({ path: resolve(SHOTS, "e2e-analytics-drawer.png") });
    await page.keyboard.press("Escape");
    // Closing gives focus back to the row a moment later (the close event is queued).
    await page.waitForFunction(() => document.activeElement?.matches("[data-request]") === true);
  }, 120_000);

  test("Clean up now on About Nearzero asks first, says what goes and what stays, and says what it freed (spec 32.41)", async () => {
    await page.goto(`${stack.consoleUrl}/acme/dashboard/settings`);
    await settle();
    const card = page.getByRole("region", { name: "The Nearzero host", exact: true });
    const open = card.getByRole("button", { name: "Clean up now" });
    const dialog = page.locator("#nz-host-cleanup-now");
    const pruned = host.prunes.length;

    // It asks first, and Cancel starts nothing.
    await open.click();
    await dialog.waitFor({ state: "visible" });
    const text = (await dialog.textContent()) ?? "";
    for (const line of [
      "Clean up the Nearzero host now?",
      "Images no container uses",
      "Docker's build cache and the app builder's cache",
      "Stopped containers Nearzero doesn't manage, listed here, and then their images.",
      "Every running container, and the images it uses.",
      "Every container Nearzero manages, running or stopped",
      "Every volume and database with its data, versions kept for rollback, and Nearzero's own settings and logs.",
      "It waits for deploys on this machine to finish, and deploys wait for it.",
    ]) {
      expect(text).toContain(line);
    }
    // Nothing stopped on the host: it says so, and no box to tick.
    await dialog
      .locator("[data-cleanup-containers-status]", { hasText: "No stopped containers to remove." })
      .waitFor();
    expect(await dialog.locator("[data-cleanup-containers-pick]").isHidden()).toBe(true);
    await dialog.screenshot({ path: resolve(SHOTS, "e2e-host-cleanup-dialog.png") });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.waitForTimeout(500);
    expect(host.prunes.length).toBe(pruned);

    // Confirmed: it runs, the button says so, and the end says what it freed.
    await open.click();
    await dialog.waitFor({ state: "visible" });
    await dialog.locator("[data-host-cleanup-go]").click();
    await dialog.waitFor({ state: "hidden" });
    expect(await toast("Cleaning up the Nearzero host")).toContain("few minutes");
    const busy = card.locator("[data-host-cleanup-open]");
    expect((await busy.textContent())?.trim()).toBe("Cleaning up…");
    expect(await busy.isDisabled()).toBe(true);
    await card.screenshot({ path: resolve(SHOTS, "e2e-host-cleanup-running.png") });
    expect(await toast(/Cleanup finished: freed/)).toMatch(/freed \d+(\.\d+)? GB\./);
    expect(host.prunes.slice(pruned)).toEqual([
      { images: "unused", buildCache: true, keepLabel: "dev.nearzero.service" },
    ]);
    expect((await busy.textContent())?.trim()).toBe("Clean up now");
    expect(await busy.isDisabled()).toBe(false);
    expect(await card.locator("[data-host-cleanup-last]").textContent()).toMatch(
      /^Last run .* UTC, freed \d+(\.\d+)? GB\.$/,
    );
    await card.screenshot({ path: resolve(SHOTS, "e2e-host-cleanup-done.png") });
  }, 120_000);

  test("Clean up now in a server's Maintenance lists the stopped containers, removes them when ticked, and says so (spec 36)", async () => {
    server.leftovers.push(
      {
        id: "a1".repeat(32),
        name: "old-web",
        image: "nginx:1.25",
        state: "exited",
        status: "Exited (0) 3 weeks ago",
        labels: {},
        createdAt: 1_700_000_000,
      },
      {
        id: "b2".repeat(32),
        name: "scratch",
        image: "busybox:1.36",
        state: "created",
        status: "Created",
        labels: {},
        createdAt: 1_700_000_100,
      },
    );
    await page.goto(`${stack.consoleUrl}/acme/dashboard/servers`);
    await settle();
    await page.evaluate(
      (id) =>
        document.dispatchEvent(
          new CustomEvent("nz:server-details", { detail: { serverId: id }, cancelable: true }),
        ),
      serverId,
    );
    const details = page.locator("#nz-server-details");
    await details.waitFor({ state: "visible" });
    const open = details.locator("[data-sd-cleanup-open]");
    await open.waitFor({ state: "visible", timeout: 20_000 });
    expect((await open.textContent())?.trim()).toBe("Clean up now");
    const confirm = details.locator("[data-sd-cleanup-confirm]");
    const pruned = server.prunes.length;

    // It asks first, naming each stopped container; Cancel starts nothing.
    await open.click();
    await confirm.waitFor({ state: "visible" });
    const list = confirm.locator("[data-cleanup-containers-list] li");
    await list.first().waitFor();
    expect(await list.allTextContents()).toEqual([
      "old-webnginx:1.25 · Exited (0) 3 weeks ago",
      "scratchbusybox:1.36 · Created",
    ]);
    const box = confirm.getByRole("checkbox", { name: "Remove these 2 stopped containers" });
    expect(await box.isChecked()).toBe(true);
    const words = (await confirm.textContent()) ?? "";
    for (const line of [
      "Clean up this server now?",
      "Anything these containers saved outside a volume goes with them. Their volumes stay.",
      "Every container Nearzero manages, running or stopped",
      "It waits for deploys on this server to finish, and deploys wait for it.",
    ]) {
      expect(words).toContain(line);
    }
    await confirm.screenshot({ path: resolve(SHOTS, "e2e-server-cleanup-confirm.png") });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await confirm.waitFor({ state: "hidden" });
    await page.waitForTimeout(500);
    expect(server.prunes.length).toBe(pruned);

    // Unticked: images and caches go, the containers stay.
    await open.click();
    await list.first().waitFor();
    await box.uncheck();
    await confirm.locator("[data-sd-cleanup-go]").click();
    await confirm.waitFor({ state: "hidden" });
    expect(await toast("This can take a few minutes")).toContain("Cleaning up");
    expect((await open.textContent())?.trim()).toBe("Cleaning up…");
    expect(await open.isDisabled()).toBe(true);
    expect(await toast(/Cleanup finished: freed/)).toMatch(/^Cleanup finished: freed [\d.]+ GB\.$/);
    expect(server.prunes.slice(pruned)).toEqual([
      { images: "unused", buildCache: true, keepLabel: "dev.nearzero.service" },
    ]);
    expect(server.leftovers.length).toBe(2);
    expect((await open.textContent())?.trim()).toBe("Clean up now");

    // Ticked: they go, and the end says how many.
    await open.click();
    await list.first().waitFor();
    expect(await box.isChecked()).toBe(true);
    await confirm.locator("[data-sd-cleanup-go]").click();
    expect(await toast(/removed 2 stopped containers/)).toMatch(
      /^Cleanup finished: freed [\d.]+ GB and removed 2 stopped containers\.$/,
    );
    expect(server.prunes.slice(pruned + 1)).toEqual([
      {
        images: "unused",
        buildCache: true,
        keepLabel: "dev.nearzero.service",
        containers: ["a1".repeat(32), "b2".repeat(32)],
      },
    ]);
    expect(server.leftovers).toEqual([]);
    expect(await details.locator("[data-cleanup-last]").textContent()).toMatch(
      /^Last cleanup .* freed [\d.]+ GB and removed 2 stopped containers\./,
    );
    await details
      .locator("[data-sd-cleanup-open]")
      .evaluate((element) => element.closest("section")?.scrollIntoView());
    await details.screenshot({ path: resolve(SHOTS, "e2e-server-cleanup-done.png") });

    // Opened again with nothing stopped: it says so.
    await open.click();
    await confirm
      .locator("[data-cleanup-containers-status]", { hasText: "No stopped containers to remove." })
      .waitFor();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await page.keyboard.press("Escape");
  }, 180_000);

  test("monitoring on About Nearzero and in a server's details; alert thresholds save", async () => {
    await page.goto(`${stack.consoleUrl}/acme/dashboard/settings`);
    await settle();
    const panel = page.locator("[data-host-monitoring-mount] [data-monitoring]");
    await panel.locator('[data-metric="cpu"]', { hasText: "%" }).waitFor({ timeout: 20_000 });
    // What monitoring is for is behind the ⓘ beside its title (spec 50.16).
    const about = page.getByRole("button", { name: "About monitoring" });
    expect(await about.locator("xpath=following-sibling::*[1]").textContent()).toContain(
      "Track host CPU, RAM, and storage usage for this Nearzero install.",
    );
    expect(await panel.locator('[data-metric="memory-detail"]').textContent()).toContain(
      "/ 8.0 GB",
    );
    await panel.locator(".nz-monitoring-charts .nz-chart").first().waitFor();
    await panel.locator('[name="cpuThreshold"]').fill("50");
    await panel.getByRole("button", { name: "Save alerts" }).click();
    expect(await toast("Alert settings saved")).toContain("saved");
    await panel.getByRole("button", { name: "Send a test alert" }).click();
    expect(await toast(/Test alert sent to 1 channel|No notification channel/)).toBeTruthy();

    await page.goto(`${stack.consoleUrl}/acme/dashboard/servers`);

    await settle();
    await page.evaluate(
      (id) =>
        document.dispatchEvent(
          new CustomEvent("nz:server-details", { detail: { serverId: id }, cancelable: true }),
        ),
      serverId,
    );
    const details = page.locator("#nz-server-details");
    await details.waitFor({ state: "visible" });
    await details
      .locator('[data-monitoring] [data-metric="cpu"]', { hasText: "%" })
      .waitFor({ timeout: 20_000 });
    await page.screenshot({
      path: resolve(SHOTS, "e2e-server-details-monitoring.png"),
      fullPage: true,
    });
  }, 120_000);

  // Since 1.4.3 the Firewall's rules reach the routers (spec 37), so every build shows it.
  test("the Firewall is in the menu and its pages open (spec 21.15, 37.2)", async () => {
    await page.goto(`${stack.consoleUrl}/acme/dashboard/analytics`);
    await settle();
    const labels = (await page.locator(".nz-nav-item .nz-nav-label").allTextContents()).map(
      (text) => text.trim(),
    );
    expect(labels).toContain("Analytics");
    expect(labels).toContain("Firewall");
    for (const path of [
      "firewall",
      "firewall/traffic",
      "firewall/rules",
      "firewall/addresses",
      "firewall/settings",
    ]) {
      const response = await page.goto(`${stack.consoleUrl}/acme/dashboard/${path}`);
      expect(response?.status(), path).toBe(200);
      expect((await page.locator("h1.nz-title").first().textContent())?.trim(), path).toBe(
        "Firewall",
      );
    }
    expect(problems).toEqual([]);
  });

  test("a rule switched on is saved as a draft, published, and sent to the server (spec 37.2)", async () => {
    await setTheme("dusk");
    await page.setViewportSize({ width: 1440, height: 900 });
    const rules = `${stack.consoleUrl}/acme/dashboard/firewall/rules?server=${serverId}`;
    await page.goto(rules);
    await settle();
    const bar = page.locator("[data-fw-bar]");
    expect(await bar.isHidden()).toBe(true);
    expect(await page.locator("[data-fw-status]").textContent()).toContain("Not published yet");
    const saved = page.waitForResponse((response) =>
      response.url().endsWith(`/servers/${serverId}/firewall/draft`),
    );
    await page.locator('[data-fw-toggle="scanner-paths"]').click();
    expect((await saved).status()).toBe(200);
    await bar.waitFor({ state: "visible" });
    expect(await bar.locator("[data-fw-bar-count]").textContent()).toBe("1 unpublished change:");
    // The draft is the server's: another page and a reload still have it.
    await page.goto(`${stack.consoleUrl}/acme/dashboard/firewall/addresses?server=${serverId}`);
    await settle();
    await bar.waitFor({ state: "visible" });
    await page.screenshot({ path: resolve(SHOTS, "e2e-firewall-draft.png"), fullPage: true });

    const sentBefore = server.commands.filter((kind) => kind === "router-firewall.apply").length;
    await bar.locator("[data-fw-publish]").click();
    await page.locator("[data-fw-status]", { hasText: "by Maya Lopez" }).waitFor();
    expect(await bar.isHidden()).toBe(true);
    expect(server.commands.filter((kind) => kind === "router-firewall.apply").length).toBe(
      sentBefore + 1,
    );
    await page.goto(rules);
    await settle();
    expect(await page.locator('[data-fw-toggle="scanner-paths"]').isChecked()).toBe(true);
    await page.screenshot({ path: resolve(SHOTS, "e2e-firewall-published.png"), fullPage: true });
    expect(problems).toEqual([]);
  }, 120_000);

  test("screenshots in Dusk and Light at 1440 and 375", async () => {
    await shoot("tasks", "/acme/dashboard/tasks");
    await shoot("analytics", "/acme/dashboard/analytics");
    await shoot("analytics-requests", "/acme/dashboard/analytics?view=requests");
    await shoot("channels", "/acme/dashboard/settings/channels");
    await shoot("firewall-rules", `/acme/dashboard/firewall/rules?server=${serverId}`);
    await shoot("firewall-settings", `/acme/dashboard/firewall/settings?server=${serverId}`);
    await shoot("about-monitoring", "/acme/dashboard/settings", async () => {
      await page
        .locator('[data-host-monitoring-mount] [data-metric="cpu"]', { hasText: "%" })
        .waitFor({ timeout: 20_000 });
    });
  }, 300_000);

  test("sweep: every M10 page in three themes and four widths, no horizontal scroll, no errors", async () => {
    const routes = [
      "/acme/dashboard/tasks",
      "/acme/dashboard/analytics",
      "/acme/dashboard/analytics?view=requests",
      "/acme/dashboard/settings/channels",
      "/acme/dashboard/settings",
    ];
    const found: string[] = [];
    for (const theme of THEMES) {
      await setTheme(theme);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        for (const route of routes) {
          await page.goto(`${stack.consoleUrl}${route}`);
          await page.waitForLoadState("networkidle").catch(() => {});
          const check = await page.evaluate(() => ({
            theme: document.documentElement.dataset.theme ?? "",
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          }));
          if (check.overflow > 1)
            found.push(`${route} ${theme} ${width}px scrolls sideways by ${check.overflow}px`);
          if (check.theme !== theme) found.push(`${route} rendered ${check.theme}, not ${theme}`);
        }
      }
    }
    await setTheme("dusk");
    expect([...found, ...problems]).toEqual([]);
  }, 600_000);
});
