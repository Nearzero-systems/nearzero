import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { SECURITY_UPDATES_TEXT, SERVER_RESTART_TEXT } from "@nearzero/shared";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Automatic security updates in the browser (spec 46.3), end to end: the Security tab checks a
 * server it never checked, the pretend runner answers each script as an Ubuntu server would, and
 * the tab shows where the server stands. Update now asks first, installs, says what it did in a
 * toast and leaves "Restart needed", which the server's card has a button for and which sends the
 * "Server needs a restart" notification once. Restart asks first, then the card and the tab follow
 * the server down and back (46.7). The switch turns automatic installs off and on. Every step
 * is looked at in Light, Dark and Dusk at 375 and 1440px, with nothing wider than the screen.
 *
 *   bun test e2e/security-updates.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …               (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4198 and 4498 and a database named nz_su_….
 * Screenshots go to test-artifacts/security-updates/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "security-updates");
const THEMES = ["light", "dark", "dusk"] as const;
const WIDTHS = [375, 1440] as const;
type Theme = (typeof THEMES)[number];
const OWNER = { email: "owner@example.com", password: "updates-password-1" };
const SYSTEM = "Ubuntu 24.04.1 LTS";

let stack: Stack;
let api: ApiSession;
let browser: Browser;
let workspace = "";
let server: FakeServer;
const problems: string[] = [];

/** The pretend Ubuntu server's packages, as the scripts change them. */
const box = { automatic: false, waiting: 2, restart: false, modes: [] as string[] };

function answer(script: string): string {
  const mode = /nz_mode=(\w+)/.exec(script)?.[1] ?? "?";
  box.modes.push(mode);
  const lines = ["::nz::family apt", `::nz::system ${SYSTEM}`];
  if (mode === "enable") {
    lines.push("::nz-doing::Turning on daily security updates", "::nz::changed on");
    box.automatic = true;
  }
  if (mode === "disable") {
    lines.push("::nz-doing::Turning off daily security updates", "::nz::changed off");
    box.automatic = false;
  }
  if (mode === "update") {
    lines.push(
      "::nz-doing::Installing the security updates",
      "Unpacking libc6 (2.39-0ubuntu8.4) over (2.39-0ubuntu8.3) ...",
      "Setting up openssl (3.0.13-0ubuntu3.5) ...",
      `::nz::installed ${box.waiting}`,
    );
    box.waiting = 0;
    box.restart = true;
  }
  lines.push(`::nz::automatic ${box.automatic ? "on" : "off"}`, "::nz::managed yes");
  if (box.waiting > 0) lines.push("::nz::securitypkg libc6", "::nz::securitypkg openssl");
  lines.push(`::nz::security ${box.waiting}`, "::nz::other 1");
  lines.push(`::nz::restart ${box.restart ? "yes" : "no"}`);
  if (box.restart) lines.push("::nz::restartpkg libc6");
  lines.push("::nz::lastinstalled 2026-12-22T06:12:00Z", "::nz::done");
  return `${lines.join("\n")}\n`;
}

async function newPage(
  theme: Theme,
  width: number,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const base = stack.consoleUrl;
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: base },
    { name: "nz_theme", value: theme, url: base },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => problems.push(`${theme} ${width}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of 4\d\d/.test(message.text())) {
      problems.push(`${theme} ${width}: ${message.text()}`);
    }
  });
  return { context, page };
}

async function serversPage(page: Page): Promise<void> {
  const response = await page.goto(`${stack.consoleUrl}/${workspace}/dashboard/servers`, {
    waitUntil: "load",
    timeout: 120_000,
  });
  expect(response?.status()).toBe(200);
}

async function securityTab(page: Page): Promise<ReturnType<Page["locator"]>> {
  await page.evaluate(
    (id) =>
      document.dispatchEvent(
        new CustomEvent("nz:server-details", { detail: { serverId: id }, cancelable: true }),
      ),
    server.id,
  );
  const dialog = page.locator("#nz-server-details");
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('[data-sd-tab="security"]').click();
  return dialog;
}

/** The lines that say where the server stands, as "title" or "title: detail". */
async function lines(dialog: ReturnType<Page["locator"]>): Promise<string[]> {
  return dialog.locator("[data-updates-states] > *").evaluateAll((rows) =>
    rows.map((row) =>
      ["[data-state-title]", "[data-state-detail]:not([hidden])"]
        .map((part) => row.querySelector(part)?.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(": "),
    ),
  );
}

/** One of those lines, by its title. */
function state(dialog: ReturnType<Page["locator"]>, title: string) {
  return dialog.locator("[data-updates-states] > *", {
    has: dialog.page().locator("[data-state-title]", { hasText: title }),
  });
}

/** What a labelled row under them says, or null while it isn't shown. */
async function fact(dialog: ReturnType<Page["locator"]>, name: string): Promise<string | null> {
  const row = dialog.locator(`[data-updates-${name}]`);
  return (await row.isVisible()) ? ((await row.textContent())?.trim() ?? "") : null;
}

/** Nothing wider than the screen. */
async function sideways(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const wide: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) wide.push(`page ${root.scrollWidth}`);
    for (const element of document.querySelectorAll<HTMLElement>(
      "#nz-server-details [data-sd-updates], #nz-server-details [data-sd-updates] *",
    )) {
      if (element.offsetParent === null) continue;
      const box = element.getBoundingClientRect();
      if (box.width > 0 && (box.right > window.innerWidth + 0.5 || box.left < -0.5)) {
        wide.push(`${element.tagName.toLowerCase()}.${element.className} ${box.left}–${box.right}`);
      }
    }
    return wide;
  });
}

async function restartNotifications(): Promise<number> {
  const db = new SQL(stack.env.DATABASE_URL as string);
  try {
    const rows = await db`
      select count(*)::int as n from notification_outbox where event = 'server.restart-needed'
    `;
    return (rows[0] as { n: number }).n;
  } finally {
    await db.close();
  }
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "secupd",
    controlPort: 4198,
    consolePort: 4498,
    databasePrefix: "nz_su",
    env: { NEARZERO_PUBLIC_IP: "203.0.113.10" },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  workspace = (await api.call<{ workspace: { slug: string } }>("GET", "/workspace")).workspace.slug;
  server = await addFakeServer(stack.controlUrl, api, { name: "web-1" });
  server.runner.extraHandlers.set("task.run", async (params, write) => {
    write(answer(String(params.script ?? "")));
    return { exitCode: 0, stopped: false, timedOut: false };
  });
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await stack?.stop();
});

describe("a server's security updates (spec 46.3)", () => {
  test("the first look checks the server and turns automatic installs on", async () => {
    const { context, page } = await newPage("dark", 1440);
    try {
      await serversPage(page);
      const dialog = await securityTab(page);
      await state(dialog, SECURITY_UPDATES_TEXT.waiting(2)).waitFor();
      expect(box.modes[0]).toBe("enable");
      expect(await lines(dialog)).toEqual([`${SECURITY_UPDATES_TEXT.waiting(2)}: libc6, openssl`]);
      expect(await fact(dialog, "others")).toBe(SECURITY_UPDATES_TEXT.othersCount(1));
      expect(await fact(dialog, "installed")).toMatch(/ago$|^\w{3} \d+/);
      expect(await dialog.locator("[data-updates-switch]").isChecked()).toBe(true);
      expect(await dialog.locator("[data-updates-switch]").isDisabled()).toBe(false);
      expect(
        (
          await dialog.locator("[data-updates-controls] [data-infotip-bubble]").textContent()
        )?.trim(),
      ).toBe(SECURITY_UPDATES_TEXT.description(SYSTEM));
      expect((await dialog.locator("[data-updates-checked]").textContent())?.trim()).toMatch(
        /^(just now|1 minute ago)$/i,
      );
      await expect(dialog.locator("[data-updates-open]").isVisible()).resolves.toBe(true);
      await page.screenshot({ path: `${SHOTS}/waiting-dark-1440.png` });
    } finally {
      await context.close();
    }
  }, 120_000);

  test("Update now asks first, installs, and leaves Restart needed on the tab and the card", async () => {
    const { context, page } = await newPage("light", 1440);
    try {
      await serversPage(page);
      // Automatic installs are on and the updates are new: the card says nothing yet (46.3).
      await expect(
        page.locator(`[data-server-card="${server.id}"] [data-server-security]`).isHidden(),
      ).resolves.toBe(true);
      const dialog = await securityTab(page);
      await dialog.locator("[data-updates-open]").click();
      // It asks in a dialog over the server's own, as Restart does.
      const confirm = page.locator("#nz-server-update");
      await confirm.waitFor({ state: "visible" });
      expect((await confirm.locator(".nz-dialog-title").textContent())?.trim()).toBe(
        SECURITY_UPDATES_TEXT.confirm(2, "web-1"),
      );
      await confirm.locator("[data-updates-go]").waitFor({ state: "visible" });
      // Past the 180ms easing, so the picture is what people see.
      await page.waitForTimeout(400);
      const go = await confirm.locator("[data-updates-go]").boundingBox();
      expect(go?.height ?? 0).toBeGreaterThan(0);
      await page.screenshot({ path: `${SHOTS}/confirm-light-1440.png` });
      // Cancel goes back; nothing ran.
      await confirm.getByRole("button", { name: "Cancel" }).click();
      await confirm.waitFor({ state: "hidden" });
      expect(await dialog.isVisible()).toBe(true);
      expect(box.modes.includes("update")).toBe(false);

      await dialog.locator("[data-updates-open]").click();
      await confirm.locator("[data-updates-go]").click();
      await page
        .locator(".nz-toast", {
          hasText: SECURITY_UPDATES_TEXT.installed(2, "web-1"),
        })
        .first()
        .waitFor();
      await confirm.waitFor({ state: "hidden" });
      await state(dialog, SECURITY_UPDATES_TEXT.restartNeeded).waitFor();
      expect(await lines(dialog)).toEqual([SECURITY_UPDATES_TEXT.restartNeeded]);
      expect(await fact(dialog, "others")).toBe(SECURITY_UPDATES_TEXT.othersCount(1));
      // The restart has its button beside it (46.7).
      await dialog.locator("[data-updates-restart-open]").waitFor({ state: "visible" });
      // Nothing left to install: no Update now. The output is there to read.
      expect(await dialog.locator("[data-updates-open]:visible").count()).toBe(0);
      const output = dialog.locator("[data-updates-output]");
      await output.locator("summary").click();
      expect(await output.locator("[data-updates-log]").textContent()).toContain("Unpacking libc6");
      expect(await output.locator("[data-updates-log]").textContent()).not.toContain("::nz");
      await page.waitForTimeout(400);
      const log = await output.locator("[data-updates-log]").boundingBox();
      expect(log?.height ?? 0).toBeGreaterThan(40);
      await page.screenshot({ path: `${SHOTS}/restart-light-1440.png` });
      expect(await restartNotifications()).toBe(1);

      await serversPage(page);
      // Who may restart it reads the button, not the line (46.7).
      const card = page.locator(`[data-server-card="${server.id}"]`);
      expect((await card.locator("[data-server-restart]").textContent())?.trim()).toBe(
        SERVER_RESTART_TEXT.cardButton,
      );
      expect(await card.locator("[data-server-restart]").isVisible()).toBe(true);
      expect(await card.locator("[data-server-security]").isHidden()).toBe(true);
      await page.screenshot({ path: `${SHOTS}/card-light-1440.png` });
    } finally {
      await context.close();
    }
  }, 120_000);

  test("Check now again doesn't send the restart notification twice", async () => {
    const { context, page } = await newPage("dusk", 1440);
    try {
      await serversPage(page);
      const dialog = await securityTab(page);
      const before = box.modes.length;
      await dialog.locator("[data-updates-check-now]").click();
      const deadline = Date.now() + 30_000;
      while (box.modes.length === before) {
        if (Date.now() > deadline) throw new Error("Check now never ran a check.");
        await Bun.sleep(200);
      }
      await dialog.locator("[data-updates-check-now]:not([disabled])").waitFor();
      expect(box.modes.at(-1)).toBe("check");
      expect(await restartNotifications()).toBe(1);
    } finally {
      await context.close();
    }
  }, 120_000);

  test("the window closed and opened again at once still loads and follows the server", async () => {
    const { context, page } = await newPage("light", 1440);
    try {
      await serversPage(page);
      const dialog = await securityTab(page);
      await state(dialog, SECURITY_UPDATES_TEXT.restartNeeded).waitFor();
      // A closing window says so a moment after it closed: by then this one is open again.
      await page.evaluate((id) => {
        document.querySelector<HTMLDialogElement>("#nz-server-details")?.close();
        document.dispatchEvent(
          new CustomEvent("nz:server-details", { detail: { serverId: id }, cancelable: true }),
        );
      }, server.id);
      await page.waitForTimeout(300);
      expect(await dialog.isVisible()).toBe(true);
      await dialog.locator('[data-sd-fields="connection"] dt').first().waitFor();
      await dialog.locator('[data-sd-tab="security"]').click();
      await state(dialog, SECURITY_UPDATES_TEXT.restartNeeded).waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);

  test("the switch turns automatic installs off, then on again", async () => {
    const { context, page } = await newPage("dark", 1440);
    try {
      await serversPage(page);
      const dialog = await securityTab(page);
      const toggle = dialog.locator("[data-updates-switch]");
      await toggle.waitFor();
      await dialog.locator("label[for='nz-details-updates']").click();
      await page
        .locator(".nz-toast", { hasText: SECURITY_UPDATES_TEXT.turnedOff("web-1") })
        .first()
        .waitFor();
      const deadline = Date.now() + 30_000;
      while (box.automatic) {
        if (Date.now() > deadline) throw new Error("Turning them off never reached the server.");
        await Bun.sleep(200);
      }
      expect(box.modes.at(-1)).toBe("disable");
      await dialog.locator("[data-updates-check-now]:not([disabled])").waitFor();
      expect(await toggle.isChecked()).toBe(false);

      await dialog.locator("label[for='nz-details-updates']").click();
      await page
        .locator(".nz-toast", { hasText: SECURITY_UPDATES_TEXT.turnedOn("web-1") })
        .first()
        .waitFor();
      const again = Date.now() + 30_000;
      while (!box.automatic) {
        if (Date.now() > again) throw new Error("Turning them on never reached the server.");
        await Bun.sleep(200);
      }
      expect(box.modes.at(-1)).toBe("enable");
    } finally {
      await context.close();
    }
  }, 120_000);

  test("when they can't be read, the tab says so, shows no switch, and Try again reads them", async () => {
    const { context, page } = await newPage("light", 1440);
    try {
      const reason = "The answer didn't come through.";
      let asked = 0;
      await page.route("**/api/v1/servers/*/security-updates", async (route) => {
        asked += 1;
        await route.fulfill({
          status: 429,
          json: { error: { code: "rate_limited", message: reason } },
        });
      });
      await serversPage(page);
      const dialog = await securityTab(page);
      const line = state(dialog, SECURITY_UPDATES_TEXT.loadFailed("web-1"));
      await line.waitFor();
      expect(await lines(dialog)).toEqual([
        `${SECURITY_UPDATES_TEXT.loadFailed("web-1")}: ${reason}`,
      ]);
      expect(await dialog.locator("[data-updates-controls]").isHidden()).toBe(true);
      const again = line.locator("[data-updates-check]");
      expect((await again.textContent())?.trim()).toBe(SECURITY_UPDATES_TEXT.tryAgain);
      await page.screenshot({ path: `${SHOTS}/unread-light-1440.png` });
      const before = asked;
      await again.click();
      await page.waitForFunction(
        () =>
          !document.querySelector<HTMLButtonElement>("[data-updates-states] [data-updates-check]")
            ?.disabled,
      );
      expect(asked).toBe(before + 1);
      expect(await line.isVisible()).toBe(true);
      await page.unroute("**/api/v1/servers/*/security-updates");
      await again.click();
      await dialog.locator("[data-updates-controls]").waitFor({ state: "visible" });
      expect(await line.count()).toBe(0);
      expect(await again.count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("in every theme at 375 and 1440px: nothing wider than the screen", async () => {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(theme, width);
        try {
          await serversPage(page);
          const dialog = await securityTab(page);
          await dialog.locator("[data-updates-restart-open]").waitFor({ state: "visible" });
          expect(await sideways(page)).toEqual([]);
          await page.screenshot({ path: `${SHOTS}/security-${theme}-${width}.png` });
          // Restart asks first, in a dialog over this one; Escape closes only that.
          await dialog.locator("[data-updates-restart-open]").click();
          const ask = page.locator("#nz-server-restart");
          await ask.waitFor({ state: "visible" });
          expect((await ask.locator(".nz-dialog-title").textContent())?.trim()).toBe(
            SERVER_RESTART_TEXT.heading("web-1"),
          );
          await page.waitForTimeout(300);
          const box = await ask.boundingBox();
          expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
          await page.screenshot({ path: `${SHOTS}/restart-ask-${theme}-${width}.png` });
          await page.keyboard.press("Escape");
          await ask.waitFor({ state: "hidden" });
          expect(await dialog.isVisible()).toBe(true);
        } finally {
          await context.close();
        }
      }
    }
    expect(problems).toEqual([]);
  }, 300_000);
});

describe("restarting a server (spec 46.7)", () => {
  const card = (page: Page) => page.locator(`[data-server-card="${server.id}"]`);
  const badge = (page: Page) => card(page).locator("[data-server-badge]");
  let boot = 1;
  /** Times the server was asked to restart. */
  let asked = 0;

  /** The scripts of a restart: which boot it is, and the restart itself. */
  function restartAnswer(script: string): string | null {
    if (!script.includes("::nz::boot") && !script.includes("::nz::restarting")) return null;
    if (!script.includes("::nz::restarting")) return `::nz::boot boot-${boot}\n`;
    asked += 1;
    return "::nz::restarting\n";
  }

  test("asks first, says where it is on the card and the tab, and how it went", async () => {
    server.runner.extraHandlers.set("task.run", async (params, write) => {
      const script = String(params.script ?? "");
      write(restartAnswer(script) ?? answer(script));
      return { exitCode: 0, stopped: false, timedOut: false };
    });
    const { context, page } = await newPage("dusk", 1440);
    try {
      await serversPage(page);
      const ask = page.locator("#nz-server-restart");
      await card(page).locator("[data-server-restart]").click();
      await ask.waitFor({ state: "visible" });
      expect((await ask.locator(".nz-dialog-desc").textContent())?.trim()).toBe(
        SERVER_RESTART_TEXT.body,
      );
      await ask.getByRole("button", { name: "Cancel" }).click();
      await ask.waitFor({ state: "hidden" });
      expect(asked).toBe(0);
      expect((await badge(page).textContent())?.trim()).toBe("Ready");

      const dialog = await securityTab(page);
      await dialog.locator("[data-updates-restart-open]").click();
      await ask.locator("[data-server-restart-go]").click();
      await ask.waitFor({ state: "hidden" });
      await state(dialog, SERVER_RESTART_TEXT.step("web-1", "waiting")).waitFor();
      expect(asked).toBe(1);
      expect(await dialog.locator("[data-updates-restart-open]:visible").count()).toBe(0);
      expect(await dialog.locator("[data-updates-check-now]").isDisabled()).toBe(true);
      expect((await dialog.locator("[data-sd-badge]").textContent())?.trim()).toBe("Restarting");
      expect((await badge(page).textContent())?.trim()).toBe("Restarting");
      await page.screenshot({ path: `${SHOTS}/restarting-tab-dusk-1440.png` });

      // It goes down and comes back on another boot, needing no restart any more.
      boot += 1;
      box.restart = false;
      await server.restart(2_000);
      await state(dialog, SERVER_RESTART_TEXT.step("web-1", "checking")).waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      expect(await card(page).locator("[data-server-restart]").isHidden()).toBe(true);
      await page.screenshot({ path: `${SHOTS}/restarting-card-dusk-1440.png` });
      // No service runs on it, so there is none to wait for.
      await page
        .locator(".nz-toast", { hasText: SERVER_RESTART_TEXT.done("web-1", 0) })
        .waitFor({ timeout: 90_000 });
      await badge(page).filter({ hasText: "Ready" }).waitFor();
      expect(await page.locator(".nz-toast").count()).toBe(1);
      expect(asked).toBe(1);
      expect(problems).toEqual([]);
    } finally {
      await context.close();
    }
  }, 180_000);

  test("a refusal is said in the dialog, which stays open", async () => {
    box.restart = true;
    const { context, page } = await newPage("light", 375);
    try {
      await serversPage(page);
      const dialog = await securityTab(page);
      await dialog.locator("[data-updates-check-now]:not([disabled])").click();
      await dialog.locator("[data-updates-restart-open]").waitFor({ state: "visible" });
      const reason = SERVER_RESTART_TEXT.work("web-1", "a deploy");
      await page.route("**/api/v1/servers/*/restart", (route) =>
        route.fulfill({ status: 409, json: { error: { code: "conflict", message: reason } } }),
      );
      await dialog.locator("[data-updates-restart-open]").click();
      const ask = page.locator("#nz-server-restart");
      await ask.locator("[data-server-restart-go]").click();
      await ask.locator("[data-form-error]", { hasText: reason }).waitFor();
      expect(await ask.isVisible()).toBe(true);
      expect(await ask.locator("[data-server-restart-go]").isDisabled()).toBe(false);
      await page.screenshot({ path: `${SHOTS}/restart-refused-light-375.png` });
      // Opened again, the reason is gone.
      await ask.getByRole("button", { name: "Cancel" }).click();
      await dialog.locator("[data-updates-restart-open]").click();
      expect(await ask.locator("[data-form-error]").isHidden()).toBe(true);
    } finally {
      await context.close();
    }
  }, 120_000);
});
