import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { LEGACY_REMOVAL, legacyFoundMessage, SETUP_STEPS } from "@nearzero/shared";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { type AgentStack, startAgentStack } from "../test-support/agent-stack.ts";

/**
 * Spec 32.10 in the browser: server setup that stopped because Nearzero 0.1.x is on the server.
 * At 375px in Light, Dark and Dusk the failure says so, "Remove 0.1.x from this server" shows,
 * and pressing it lists what goes and asks first, with nothing scrolling sideways; Cancel puts
 * the button back, and "Remove 0.1.x and continue setup" asks the control plane to remove it
 * (POST /servers/:id/setup/remove-legacy), which starts setup again.
 *
 *   bun test e2e/legacy-removal.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …             (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4193 and 4493 and a database named nz_m11b_lr_….
 * The server is a documentation address (198.51.100.0/24), so the setup the last step starts
 * reaches nothing. Screenshots go to test-artifacts/legacy-removal/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "legacy-removal");
const THEMES = ["light", "dark", "dusk"] as const;
type Theme = (typeof THEMES)[number];
const NAMES = [
  "nearzero-traefik",
  "nearzero-postgres",
  "nearzero-redis",
  "nearzero-api",
  "blog-web-1",
  "its Swarm membership",
];
const LINES = [
  "Containers: nearzero-api, nearzero-traefik, nearzero-postgres, nearzero-redis, blog-web-1, shop-web.1.x1, with a very-long-container-name-that-has-no-spaces-at-all-0123456789",
  "Swarm services: shop-web, nearzero_api",
  "Volumes: nearzero_nearzero-postgres, blog_data, shop-web-data",
  "Networks: nearzero-network, nearzero-traefik-control, nearzero_default, blog_default",
  "Folders: /opt/nearzero, /etc/nearzero/compose",
  "Swarm: this server leaves the Swarm, which holds nothing else.",
];

let agent: AgentStack;
let browser: Browser;
let db: SQL;
let base = "";
let serverId = "";
let workspaceId = "";
const problems: string[] = [];

/** A run that stopped at step 3 the way setup stops on 0.1.x, newer than any before it. */
async function stoppedOnLegacy(): Promise<void> {
  const failure = {
    kind: "legacy_found",
    message: `Setup stopped at step 3 (${SETUP_STEPS[2]}): ${legacyFoundMessage(NAMES)}`,
    hints: [],
    suggestedUser: null,
    fixCommand: null,
    presentedFingerprint: null,
    legacy: { names: NAMES, lines: LINES },
  };
  const steps = SETUP_STEPS.map((_, index) => ({
    state: index < 2 ? "done" : index === 2 ? "failed" : "waiting",
    note: null,
  }));
  await db`insert into server_setup_run (server_id, workspace_id, state, step, steps, failure, ssh_user, finished_at)
    values (${serverId}, ${workspaceId}, 'failed', 3, ${JSON.stringify(steps)}::text::jsonb,
      ${JSON.stringify(failure)}::text::jsonb, 'root', now())`;
  await db`update server set setup_state = 'failed', setup_error = ${failure.message} where id = ${serverId}`;
}

async function newPage(theme: Theme): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  await context.addCookies([
    { name: "nz_session", value: agent.owner.sessionToken(), url: base },
    { name: "nz_theme", value: theme, url: base },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => problems.push(`${theme}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of 4\d\d/.test(message.text())) {
      problems.push(`${theme}: ${message.text()}`);
    }
  });
  return { context, page };
}

async function openSetup(page: Page): Promise<ReturnType<Page["locator"]>> {
  const response = await page.goto(`${base}/${agent.workspace}/dashboard/servers`, {
    waitUntil: "load",
    timeout: 120_000,
  });
  expect(response?.status()).toBe(200);
  await page.evaluate(
    (id) =>
      document.dispatchEvent(
        new CustomEvent("nz:server-details", { detail: { serverId: id }, cancelable: true }),
      ),
    serverId,
  );
  const dialog = page.locator("#nz-server-details");
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('[data-sd-tab="setup"]').click();
  await dialog.locator("[data-setup-failure]").waitFor({ state: "visible" });
  return dialog;
}

/** Nothing wider than the screen: the page, the dialog, and each part of the question. */
async function sideways(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const wide: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) wide.push(`page ${root.scrollWidth}`);
    for (const element of document.querySelectorAll<HTMLElement>(
      "#nz-server-details, #nz-server-details [data-setup-failure], #nz-server-details [data-setup-failure] *",
    )) {
      if (element.offsetParent === null && element.id !== "nz-server-details") continue;
      const box = element.getBoundingClientRect();
      if (box.width > 0 && (box.right > window.innerWidth + 0.5 || box.left < -0.5)) {
        wide.push(`${element.tagName.toLowerCase()}.${element.className} ${box.left}–${box.right}`);
      }
      if (
        element.scrollWidth > element.clientWidth + 1 &&
        getComputedStyle(element).overflowX !== "visible"
      ) {
        wide.push(`${element.tagName.toLowerCase()}.${element.className} scrolls`);
      }
    }
    return wide;
  });
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  agent = await startAgentStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "lr",
    controlPort: 4193,
    consolePort: 4493,
  });
  base = agent.stack.consoleUrl;
  db = new SQL(agent.stack.env.DATABASE_URL as string);
  const pair = await agent.owner.call<{ publicKey: string; privateKey: string }>(
    "POST",
    "/ssh-keys/generate",
    { type: "ed25519", name: "deploy" },
  );
  const key = await agent.owner.call<{ key: { id: string } }>("POST", "/ssh-keys", {
    name: "deploy",
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
  });
  const created = await agent.owner.call<{ server: { id: string } }>("POST", "/servers", {
    name: "old-box",
    sshKeyId: key.key.id,
    address: "198.51.100.77",
    sshUser: "root",
  });
  serverId = created.server.id;
  workspaceId = (
    (await db`select workspace_id from server where id = ${serverId}`)[0] as {
      workspace_id: string;
    }
  ).workspace_id;
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await db?.close();
  await agent?.stop();
});

describe("Remove 0.1.x from this server (spec 32.10)", () => {
  test("at 375px in each theme: the stop, the button, what goes and the question", async () => {
    for (const theme of THEMES) {
      await stoppedOnLegacy();
      const { context, page } = await newPage(theme);
      try {
        const dialog = await openSetup(page);
        const failure = dialog.locator("[data-setup-failure]");
        expect(await failure.locator("[data-setup-failure-message]").textContent()).toContain(
          "This server still has Nearzero 0.1.x (nearzero-traefik, nearzero-postgres, nearzero-redis, …)",
        );
        const button = dialog.locator("[data-setup-remove-legacy]");
        expect(await button.isVisible()).toBe(true);
        expect((await button.textContent())?.trim()).toBe(LEGACY_REMOVAL.button);
        // The question isn't asked until the person presses it.
        expect(await dialog.locator("[data-setup-legacy]").isVisible()).toBe(false);
        expect(await sideways(page), theme).toEqual([]);

        await button.click();
        const question = dialog.locator("[data-setup-legacy]");
        await question.waitFor({ state: "visible" });
        expect(await button.isVisible()).toBe(false);
        expect(await question.locator("[data-setup-legacy-list] li").allTextContents()).toEqual(
          LINES,
        );
        expect(await question.textContent()).toContain(LEGACY_REMOVAL.warning);
        const confirm = question.locator("[data-setup-legacy-confirm]");
        expect((await confirm.textContent())?.trim()).toBe(LEGACY_REMOVAL.confirm);
        // The question takes the focus, for keyboards and screen readers.
        expect(await confirm.evaluate((element) => element === document.activeElement)).toBe(true);
        expect(await sideways(page), `${theme}, asking`).toEqual([]);
        await question.scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(SHOTS, `375-${theme}-asking.png`) });
        // Its text is readable on its background in every theme.
        const colors = await question.evaluate((element) => {
          const style = getComputedStyle(element);
          return { color: style.color, background: style.backgroundColor };
        });
        expect(colors.color).not.toBe(colors.background);

        // Cancel puts the button back, and nothing was asked of the control plane.
        let asked = 0;
        page.on("request", (request) => {
          if (request.url().includes("/setup/remove-legacy")) asked++;
        });
        await question.locator("[data-setup-legacy-cancel]").click();
        await button.waitFor({ state: "visible" });
        expect(await question.isVisible()).toBe(false);
        expect(asked).toBe(0);

        if (theme === "dusk") {
          await button.click();
          const answer = page.waitForResponse(
            (response) =>
              response.url().includes(`/servers/${serverId}/setup/remove-legacy`) &&
              response.request().method() === "POST",
          );
          await confirm.click();
          expect((await answer).status()).toBe(202);
          // Setup starts again: the stop and its button are gone.
          await failure.waitFor({ state: "hidden" });
          expect(await button.isVisible()).toBe(false);
          const run = (
            await db`select remove_legacy, state from server_setup_run
            where server_id = ${serverId} order by started_at desc limit 1`
          )[0] as {
            remove_legacy: boolean;
          };
          expect(run.remove_legacy).toBe(true);
        }
      } finally {
        await context.close();
      }
    }
    expect(problems).toEqual([]);
  }, 300_000);
});
