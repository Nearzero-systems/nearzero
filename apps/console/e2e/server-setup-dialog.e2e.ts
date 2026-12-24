import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  controlAddressLine,
  controlAddressWarning,
  SETUP_MESSAGES,
  serverStatus,
  VALIDATION_VERDICTS,
} from "@nearzero/shared";
import { $, type Socket, SQL, type TCPSocketListener } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { addFakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * The server dialog's Setup tab in the browser, in Light, Dark and Dusk at 375 and 1440px:
 *
 * - Spec 32.12: "Setup is already running…" shows while a run is going, and goes the moment the
 *   run fails, with no reload, leaving "Setup stopped." and the Failed badge on their own.
 * - Spec 32.14: Add server and the Setup tab show "Servers reach Nearzero at <address>", here a
 *   private address (the install's NEARZERO_PUBLIC_IP is 10.20.30.40), with its warning, and
 *   nothing scrolls sideways.
 * - Spec 32.23c "One name per state": the Checks tab's verdict names the header badge's state,
 *   from a stored check that said "ready for deployments", and as the state changes with the
 *   dialog open: a run starting, the run failing, a ready server's runner going away.
 *
 *   bun test e2e/server-setup-dialog.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …                  (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4194, 4494 and 4195 and a database named
 * nz_sd_…. The server's SSH port is a listener in this test that accepts and says nothing, so a
 * run waits there until the test closes the connection, and then fails. Screenshots go to
 * test-artifacts/server-setup-dialog/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "server-setup-dialog");
const THEMES = ["light", "dark", "dusk"] as const;
const WIDTHS = [375, 1440] as const;
type Theme = (typeof THEMES)[number];
const OWNER = { email: "owner@example.com", password: "dialog-password-1" };
const LINK = "https://10.20.30.40:3443";

let stack: Stack;
let owner: ApiSession;
let browser: Browser;
let workspace = "";
let serverId = "";
let tlsDirectory = "";
let silent: TCPSocketListener<undefined>;
const held = new Set<Socket<undefined>>();
const problems: string[] = [];

async function newPage(
  theme: Theme,
  width: number,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const base = stack.consoleUrl;
  await context.addCookies([
    { name: "nz_session", value: owner.sessionToken(), url: base },
    { name: "nz_theme", value: theme, url: base },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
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

async function openTab(
  page: Page,
  tab: "setup" | "checks",
  id = serverId,
): Promise<ReturnType<Page["locator"]>> {
  await page.evaluate(
    (which) =>
      document.dispatchEvent(
        new CustomEvent("nz:server-details", { detail: { serverId: which }, cancelable: true }),
      ),
    id,
  );
  const dialog = page.locator("#nz-server-details");
  await dialog.waitFor({ state: "visible" });
  await dialog.locator(`[data-sd-tab="${tab}"]`).click();
  return dialog;
}

async function openSetupTab(page: Page): Promise<ReturnType<Page["locator"]>> {
  return openTab(page, "setup");
}

/**
 * A check stored as setup stores it at its last step, before the server's state is decided:
 * every mandatory check passed, "ready for deployments". Fresh, so opening the details shows it
 * without signing in.
 */
async function storeReadyCheck(id: string): Promise<void> {
  const view = {
    checkedAt: new Date().toISOString(),
    checks: [
      { id: "docker", label: "Docker", mandatory: true, state: "version", value: "29.1.2" },
      { id: "network", label: "Private network", mandatory: true, state: "ready", value: "ok" },
    ],
    ok: true,
    verdict: VALIDATION_VERDICTS.ready,
  };
  const db = new SQL(stack.env.DATABASE_URL as string);
  try {
    await db`
      insert into server_inspection (server_id, validation, validation_at)
      values (${id}, ${JSON.stringify(view)}::text::jsonb, now())
      on conflict (server_id) do update set validation = excluded.validation, validation_at = now()
    `;
  } finally {
    await db.close();
  }
}

/** The header badge and the Checks verdict, once the verdict names the badge's state. */
async function verdictNamesBadge(
  dialog: ReturnType<Page["locator"]>,
  badge: string,
): Promise<string> {
  const verdict = dialog.locator("[data-validation-verdict]");
  const deadline = Date.now() + 30_000;
  for (;;) {
    const shownBadge = (await dialog.locator("[data-sd-badge]").textContent())?.trim() ?? "";
    const words = (await verdict.textContent())?.trim() ?? "";
    if (shownBadge === badge && words.includes(`as ${badge} (`)) return words;
    if (Date.now() > deadline) {
      throw new Error(`The badge reads "${shownBadge}" and the verdict "${words}", not ${badge}.`);
    }
    await Bun.sleep(100);
  }
}

/** The newest run's state, from the API. */
async function latestRunState(): Promise<string | null> {
  const view = await owner.call<{ setup: { run: { state: string } | null } }>(
    "GET",
    `/servers/${serverId}/setup`,
  );
  return view.setup.run?.state ?? null;
}

async function settled(): Promise<void> {
  const deadline = Date.now() + 60_000;
  while ((await latestRunState()) === "running") {
    if (Date.now() > deadline) throw new Error("The last setup run didn't end.");
    await Bun.sleep(250);
  }
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  // A listener that takes SSH connections and never answers, until the test lets go of them.
  silent = Bun.listen<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        held.add(socket);
      },
      data() {},
      close(socket) {
        held.delete(socket);
      },
    },
  });
  tlsDirectory = await mkdtemp(join(tmpdir(), "nz-sd-tls-"));
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "sd",
    controlPort: 4194,
    consolePort: 4494,
    databasePrefix: "nz_sd",
    env: {
      // An install without a domain on a private network: servers get its link port.
      NEARZERO_PUBLIC_IP: "10.20.30.40",
      NEARZERO_RUNNER_TLS_DIR: tlsDirectory,
      NEARZERO_RUNNER_LINK_LISTEN_PORT: "4195",
      NEARZERO_RUNNER_LINK_BIND_ADDRESS: "127.0.0.1",
    },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  owner = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await owner.call("POST", "/onboarding/workspace", { name: "Ana Ortiz", workspaceName: "Acme" });
  await owner.call("POST", "/onboarding/finish");
  workspace = (await owner.call<{ workspace: { slug: string } }>("GET", "/workspace")).workspace
    .slug;
  const pair = await owner.call<{ publicKey: string; privateKey: string }>(
    "POST",
    "/ssh-keys/generate",
    { type: "ed25519", name: "deploy" },
  );
  const key = await owner.call<{ key: { id: string } }>("POST", "/ssh-keys", {
    name: "deploy",
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
  });
  const created = await owner.call<{ server: { id: string } }>("POST", "/servers", {
    name: "quiet-box",
    sshKeyId: key.key.id,
    address: "127.0.0.1",
    port: silent.port,
    sshUser: "root",
  });
  serverId = created.server.id;
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  for (const socket of held) socket.terminate();
  silent?.stop(true);
  await browser?.close();
  await stack?.stop();
  if (tlsDirectory) await rm(tlsDirectory, { recursive: true, force: true });
});

/** Nothing wider than the screen inside `selector`. */
async function sideways(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((within) => {
    const wide: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) wide.push(`page ${root.scrollWidth}`);
    for (const element of document.querySelectorAll<HTMLElement>(`${within}, ${within} *`)) {
      if (element.offsetParent === null) continue;
      const box = element.getBoundingClientRect();
      if (box.width > 0 && (box.right > window.innerWidth + 0.5 || box.left < -0.5)) {
        wide.push(`${element.tagName.toLowerCase()}.${element.className} ${box.left}–${box.right}`);
      }
    }
    return wide;
  }, selector);
}

describe("Servers reach Nearzero at <address> (spec 32.14)", () => {
  test("in Add server and on the Setup tab, in each theme at 375 and 1440px, with the private-address warning", async () => {
    const line = controlAddressLine(LINK);
    const warning = controlAddressWarning("10.20.30.40", "private") as string;
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        await settled();
        const { context, page } = await newPage(theme, width);
        try {
          await serversPage(page);
          // Add server.
          await page.locator('[data-dialog-open="nz-server-add"]').first().click();
          const add = page.locator("#nz-server-add");
          await add.waitFor({ state: "visible" });
          const reach = add.locator("[data-control-address]");
          expect(await reach.isVisible()).toBe(true);
          expect((await reach.locator("[data-control-address-line]").textContent())?.trim()).toBe(
            line,
          );
          const addWarning = reach.locator("[data-control-address-warning]");
          expect(await addWarning.isVisible()).toBe(true);
          expect((await addWarning.textContent())?.trim()).toBe(warning);
          await reach.scrollIntoViewIfNeeded();
          expect(await sideways(page, "#nz-server-add"), `${theme} ${width} add`).toEqual([]);
          const colors = await addWarning.evaluate((element) => {
            const style = getComputedStyle(element);
            return { color: style.color, background: style.backgroundColor };
          });
          expect(colors.color).not.toBe(colors.background);
          await page.screenshot({ path: resolve(SHOTS, `address-${width}-${theme}-add.png`) });
          await add.locator("[data-dialog-close]").first().click();
          await add.waitFor({ state: "hidden" });

          // The Setup tab of the server dialog.
          const dialog = await openSetupTab(page);
          const tab = dialog.locator("[data-control-address]");
          await tab.waitFor({ state: "visible" });
          expect((await tab.locator("[data-control-address-line]").textContent())?.trim()).toBe(
            line,
          );
          expect((await tab.locator("[data-control-address-warning]").textContent())?.trim()).toBe(
            warning,
          );
          expect(await sideways(page, "#nz-server-details"), `${theme} ${width} setup`).toEqual([]);
          await page.screenshot({ path: resolve(SHOTS, `address-${width}-${theme}-setup.png`) });
        } finally {
          await context.close();
        }
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);
});

describe("the Setup tab's banner tells the truth (spec 32.12)", () => {
  test("in each theme at 375 and 1440px: shown while the run goes, gone the moment it fails, with no reload", async () => {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        await settled();
        const { context, page } = await newPage(theme, width);
        try {
          await serversPage(page);
          // A run in progress, started elsewhere: it waits on the silent SSH port.
          const started = await owner.call<{ started: boolean }>(
            "POST",
            `/servers/${serverId}/setup`,
            {},
          );
          expect(started.started).toBe(true);
          const dialog = await openSetupTab(page);
          const banner = dialog.locator("[data-setup-notice]");
          await banner.waitFor({ state: "visible" });
          expect((await banner.locator("[data-setup-notice-text]").textContent())?.trim()).toBe(
            SETUP_MESSAGES.alreadyRunning,
          );
          expect(await dialog.locator("[data-setup-failure]").isVisible()).toBe(false);
          await page.screenshot({ path: resolve(SHOTS, `banner-${width}-${theme}-running.png`) });

          // The page must not reload: a mark left on it now is still there at the end.
          await page.evaluate(() => {
            (window as unknown as { nzMark: number }).nzMark = 1;
          });
          let navigations = 0;
          page.on("framenavigated", (frame) => {
            if (frame === page.mainFrame()) navigations++;
          });

          // The server lets go: the run fails, and the dialog hears it from its event stream.
          for (const socket of held) socket.terminate();
          await dialog
            .locator("[data-setup-failure]")
            .waitFor({ state: "visible", timeout: 30_000 });
          await banner.waitFor({ state: "hidden" });
          expect(await banner.isVisible()).toBe(false);
          expect((await dialog.locator("[data-setup-state]").textContent())?.trim()).toBe(
            "Setup stopped.",
          );
          // The badge follows on the server's own event, a moment after the run's.
          await dialog
            .locator("[data-sd-badge]", { hasText: serverStatus("setup_failed").label })
            .waitFor({ timeout: 10_000 });
          expect(await page.evaluate(() => (window as unknown as { nzMark?: number }).nzMark)).toBe(
            1,
          );
          expect(navigations).toBe(0);
          await page.screenshot({ path: resolve(SHOTS, `banner-${width}-${theme}-failed.png`) });
        } finally {
          await context.close();
        }
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);
});

describe("the Checks verdict names the badge's state (spec 32.23c)", () => {
  test("from a stored ready check: Failed, then Setting up while a run goes and Failed when it stops, with no reload; Not reporting when the runner goes away", async () => {
    await settled();
    // quiet-box's last run failed (here, or when this test runs on its own, now).
    const before = await owner.call<{ server: { readiness: string } }>(
      "GET",
      `/servers/${serverId}`,
    );
    if (before.server.readiness !== "setup_failed") {
      await owner.call("POST", `/servers/${serverId}/setup`, {});
      const until = Date.now() + 30_000;
      while (held.size === 0 && Date.now() < until) await Bun.sleep(100);
      for (const socket of held) socket.terminate();
      await settled();
    }
    await storeReadyCheck(serverId);
    const { context, page } = await newPage("light", 1440);
    try {
      await serversPage(page);
      // The stored "ready for deployments" reads Failed, with setup's own reason, and says to
      // finish setup.
      const dialog = await openTab(page, "checks");
      const failed = await verdictNamesBadge(dialog, serverStatus("setup_failed").label);
      expect(failed).toStartWith("Nearzero reports this server as Failed (");
      expect(failed).toEndWith(". Finish setup before deploying.");
      expect(failed).not.toContain(VALIDATION_VERDICTS.ready);
      await page.evaluate(() => {
        (window as unknown as { nzMark: number }).nzMark = 1;
      });
      // A run starts elsewhere: the badge and the verdict say Setting up together.
      const started = await owner.call<{ started: boolean }>(
        "POST",
        `/servers/${serverId}/setup`,
        {},
      );
      expect(started.started).toBe(true);
      expect(await verdictNamesBadge(dialog, serverStatus("setup_running").label)).toBe(
        "Nearzero reports this server as Setting up (setup is still running). Finish setup before deploying.",
      );
      await page.screenshot({ path: resolve(SHOTS, "checks-verdict-running.png") });
      // The run stops: Failed again, with no reload.
      for (const socket of held) socket.terminate();
      expect(await verdictNamesBadge(dialog, serverStatus("setup_failed").label)).toStartWith(
        "Nearzero reports this server as Failed (",
      );
      expect(await page.evaluate(() => (window as unknown as { nzMark?: number }).nzMark)).toBe(1);

      // A ready server whose runner goes away with its Checks tab open.
      const joined = await addFakeServer(stack.controlUrl, owner, { name: "edge-1" });
      try {
        await storeReadyCheck(joined.id);
        await serversPage(page);
        const ready = await openTab(page, "checks", joined.id);
        const verdict = ready.locator("[data-validation-verdict]");
        const deadline = Date.now() + 20_000;
        while ((await verdict.textContent())?.trim() !== VALIDATION_VERDICTS.ready) {
          if (Date.now() > deadline) throw new Error("The ready server's check never showed.");
          await Bun.sleep(100);
        }
        expect((await ready.locator("[data-sd-badge]").textContent())?.trim()).toBe(
          serverStatus("ready").label,
        );
        await joined.close();
        expect(await verdictNamesBadge(ready, serverStatus("inactive").label)).toBe(
          "Nearzero reports this server as Not reporting (its runner isn't connected).",
        );
        await page.screenshot({ path: resolve(SHOTS, "checks-verdict-not-reporting.png") });
      } finally {
        await joined.close().catch(() => {});
      }
    } finally {
      await context.close();
    }
    expect(problems).toEqual([]);
  }, 600_000);
});
