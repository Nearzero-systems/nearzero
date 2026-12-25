import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SETUP_STEPS, VERSION } from "@nearzero/shared";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { FakeDns } from "../test-support/fake-dns.ts";
import { FakeRunner } from "../test-support/fake-runner.ts";
import { connectFakeHost, type FakeHost, handoffFolder } from "../test-support/fake-runner-link.ts";
import { menuItems } from "../test-support/menus.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Spec 32.1–32.3 (and 32.9 for those pages) through the console, against a real control plane
 * whose DNS lookups go to a small local DNS server (test-support/fake-dns.ts):
 * - the server dialog's tabs follow the WAI-ARIA pattern (arrow keys, Home and End) and the
 *   chosen tab stays while the dialog is open; a server that needs setup opens on Setup;
 * - the bug: a server whose setup finishes while its dialog is open reads Ready in the dialog,
 *   on its card behind it and in its menu, with no reload (it read "Setup needed" before); and
 *   one whose setup was started from its dialog turns Ready on its card and in its menu even
 *   when the dialog was closed before setup began (spec 32.23c);
 * - the Domains page's automatic hostnames panel shows Ready, Waiting for DNS, Points elsewhere
 *   and Not set up in plain words, and Check again repaints a line in place;
 * - with a platform domain the Hostnames tab has two parts (spec 32.26): which one opens, their
 *   counts, which rows go where, the card inside Automatic hostnames and each part's empty line;
 * - at 375px in Light, Dark and Dusk: the Servers page's cards, the dialog as a full-height sheet
 *   (every tab), Add server, the SSH keys tab, the Domains panel and its switcher never scroll
 *   sideways and clip nothing, measured element by element.
 * Screenshots of the dialog and the panel, desktop and phone, go to U1_SHOTS (default
 * test-artifacts/u1/).
 *
 *   bun test e2e/round-u1.e2e.ts --timeout=600000      (builds the console first)
 *   E2E_CONSOLE=dev bun test e2e/round-u1.e2e.ts ...   (uses the dev server)
 *
 * Needs the development PostgreSQL. Ports 4183 (control) and 4483 (console) and databases
 * nz_u1_*, unless NEARZERO_TEST_CONTROL_PORT, NEARZERO_TEST_CONSOLE_PORT and
 * NEARZERO_TEST_DATABASE_PREFIX say otherwise.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const BUILD = "test-artifacts/u1-build";
const SHOTS = process.env.U1_SHOTS ?? resolve(CONSOLE_ROOT, "test-artifacts", "u1");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const DOMAIN = "apps.e2e.test";
const HOST_IP = "203.0.113.10";
const INSECURE_CONTEXT = `(() => {
  for (const [owner, name] of [[Crypto.prototype, "randomUUID"], [Crypto.prototype, "subtle"], [Navigator.prototype, "clipboard"]]) {
    try { delete owner[name]; } catch {}
  }
})();`;
const THEMES = ["light", "dark", "dusk"] as const;
const FINGERPRINT = "SHA256:mJxR0lW6c3o8q2hA9kV4sT7uY1eB5nD0fG3iK6lP8zQ";

/** The servers, their addresses and what their app addresses come to. */
const SERVERS = {
  nolimit: { name: "Nolimit", address: "198.51.100.21" },
  edge: { name: "Edge", address: "198.51.100.22" },
  mirror: { name: "Mirror", address: "198.51.100.23" },
  fresh: { name: "Fresh", address: "198.51.100.24" },
} as const;
type ServerKey = keyof typeof SERVERS;

let stack: Stack;
let dns: FakeDns;
let host: FakeHost;
const runners: FakeRunner[] = [];
let db: SQL;
let api: ApiSession;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let base = "";
const ids = {} as Record<ServerKey, string>;
/** Each server's label, random since spec 32.28c: wildcard records are named after it. */
const labels = {} as Record<ServerKey, string>;
const problems: string[] = [];

function watch(target: Page): void {
  target.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text())) {
      problems.push(`console error: ${message.text()}`);
    }
  });
}

async function toast(text: string | RegExp, target: Page = page): Promise<string> {
  const match = target.locator(".nz-toast", { hasText: text }).last();
  await match.waitFor({ timeout: 30_000 });
  return ((await match.textContent()) ?? "").trim();
}

/**
 * A server's runner connects, encrypted as a server's always is (test-support/fake-runner.ts):
 * a server that joined with its join command reads set up from then on.
 */
async function joinServer(serverId: string): Promise<FakeRunner> {
  const command = await api.call<{ token: string }>("POST", `/servers/${serverId}/join-command`);
  const runner = await FakeRunner.join(stack.controlUrl, command.token);
  runners.push(runner);
  return runner;
}

async function until(what: string, check: () => Promise<boolean>, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(250);
  }
}

async function readiness(serverId: string): Promise<string> {
  return (await api.call<{ server: { readiness: string } }>("GET", `/servers/${serverId}`)).server
    .readiness;
}

const steps = (states: string[]) =>
  JSON.stringify(
    Array.from({ length: 15 }, (_, index) => ({ state: states[index] ?? "waiting", note: null })),
  );

/** Progress lines for a slow machine (U1_DEBUG=1). */
function mark(step: string): void {
  if (process.env.U1_DEBUG) console.log(`${new Date().toISOString()} ${step}`);
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev") {
    await $`bun --bun astro build --outDir ${BUILD}`
      .cwd(CONSOLE_ROOT)
      .env({ ...process.env, ASTRO_TELEMETRY_DISABLED: "1" })
      .quiet();
  }
  dns = await FakeDns.start();
  mark("dns started");
  dns.set("e2e.test", "NS", ["ns1.e2e.test", "ns2.e2e.test"]);
  dns.set(`*.${DOMAIN}`, "A", [HOST_IP]);
  const handoff = await handoffFolder("u1");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    consoleEntry: `./${BUILD}/server/entry.mjs`,
    label: "u1",
    databasePrefix: "nz_u1",
    controlPort: 4183,
    consolePort: 4483,
    env: {
      NEARZERO_RUNNER_HANDOFF_DIR: handoff,
      NEARZERO_PLATFORM_DOMAIN: DOMAIN,
      NEARZERO_PUBLIC_IP: HOST_IP,
      NEARZERO_DNS_RESOLVERS: dns.address,
    },
  });
  base = `${stack.consoleUrl}/acme/dashboard`;
  mark("stack up");
  await stack.createOwner(OWNER.email, OWNER.password);
  host = await connectFakeHost(stack.controlUrl, handoff);
  mark("host runner connected");
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  const pair = await api.call<{ publicKey: string; privateKey: string }>(
    "POST",
    "/ssh-keys/generate",
    { type: "ed25519", name: "deploy" },
  );
  const key = await api.call<{ key: { id: string } }>("POST", "/ssh-keys", {
    name: "deploy",
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
  });
  for (const which of ["fresh", "mirror", "edge", "nolimit"] as ServerKey[]) {
    const created = await api.call<{ server: { id: string; label: string } }>("POST", "/servers", {
      name: SERVERS[which].name,
      description: which === "nolimit" ? "Shop and API, Frankfurt." : "",
      sshKeyId: key.key.id,
      address: SERVERS[which].address,
      sshUser: "ubuntu",
    });
    ids[which] = created.server.id;
    labels[which] = created.server.label;
  }
  mark("servers added");
  // Edge and Mirror are set up (they joined); their records point here and elsewhere.
  for (const which of ["edge", "mirror"] as ServerKey[]) {
    await joinServer(ids[which]);
    await until(`${which} to be ready`, async () => (await readiness(ids[which])) === "ready");
  }
  dns.set(`*.${labels.edge}.${DOMAIN}`, "A", [SERVERS.edge.address]);
  mark("servers joined");
  dns.set(`*.${labels.mirror}.${DOMAIN}`, "A", ["203.0.113.9"]);

  db = new SQL(stack.env.DATABASE_URL as string);
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(INSECURE_CONTEXT);
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: "light", url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  mark("browser ready");
  page.setDefaultTimeout(20_000);
  watch(page);
}, 600_000);

afterAll(async () => {
  await browser?.close();
  for (const runner of runners) runner.stop();
  await host?.close();
  await db?.close();
  await stack?.stop();
  dns?.stop();
});

/** Nolimit as it is while its setup runs: a run at step 5, with its job going. */
async function setupRunning(serverId: string): Promise<string> {
  const workspace = (await db`select workspace_id from server where id = ${serverId}`)[0]
    .workspace_id as string;
  const job = await db`insert into job (kind, payload, state, locked_by, locked_until, started_at)
    values ('servers.setup', '{}'::jsonb, 'running', 'round-u1', now() + interval '2 hours', now())
    returning id`;
  const run =
    await db`insert into server_setup_run (server_id, workspace_id, state, step, steps, ssh_user, job_id, log_seq)
    values (${serverId}, ${workspace}, 'running', 5, ${steps(["done", "done", "done", "done", "running"])}::text::jsonb, 'ubuntu', ${Number(job[0].id)}, 3)
    returning id`;
  const runId = run[0].id as string;
  const lines = [
    `Initializing server setup (Nearzero ${VERSION})`,
    "Connecting to ubuntu@198.51.100.21:22",
    "[5/16] Install Docker",
  ];
  for (const [index, text] of lines.entries()) {
    await db`insert into server_setup_log (run_id, seq, text) values (${runId}, ${index + 1}, ${text})`;
  }
  await db`update server set setup_state = 'running', setup_started_at = now(), host_key_fingerprint = ${FINGERPRINT} where id = ${serverId}`;
  return runId;
}

/** The run finishes as a setup job finishes it: the run, then the server. */
async function setupSucceeds(serverId: string, runId: string): Promise<void> {
  await db`update server_setup_run set state = 'succeeded', step = 15, steps = ${steps(Array(15).fill("done"))}::text::jsonb, finished_at = now(), log_seq = 4 where id = ${runId}`;
  await db`insert into server_setup_log (run_id, seq, text) values (${runId}, 4, 'Server setup completed')`;
  await db`update server set setup_state = 'ready', setup_error = null, setup_finished_at = now() where id = ${serverId}`;
}

/** What a finished setup leaves to read: a validation and a security audit (spec 9.4). */
async function seedInspection(serverId: string): Promise<void> {
  const check = (
    id: string,
    label: string,
    state: string,
    value: string | null,
    mandatory = true,
  ) => ({
    id,
    label,
    mandatory,
    state,
    value,
  });
  const validation = {
    checkedAt: new Date().toISOString(),
    ok: true,
    verdict: "All mandatory checks passed and the server is ready for deployments.",
    checks: [
      check("docker", "Docker", "version", "28.5.1 (Compose 2.40.0, buildx 0.29.1)"),
      check("folders", "Nearzero's folders", "ready", null),
      check("builders", "Builders", "version", "railpack 0.43.0, nixpacks 1.41.0, pack 0.40.10"),
      check("rclone", "rclone", "version", "1.71.2"),
      check("runtime", "Container runtime", "ready", "Docker Engine"),
      check("sudo", "Passwordless sudo", "ready", null),
      check("docker_group", "Docker group", "ready", "ubuntu is a member"),
      check("network", "Private network", "ready", "nearzero-edge"),
      check("router", "Router", "ready", "Running as ubuntu (traefik:v3.7.18)"),
      check("runner", "Runner", "ready", `Connected (${VERSION})`),
      check("swap", "Swap", "ready", "4.00 GB", false),
    ],
  };
  const audit = {
    checkedAt: new Date().toISOString(),
    error: null,
    items: [
      {
        id: "firewall",
        label: "Firewall",
        state: "attention",
        value: "No host firewall is active",
        recommendation:
          "Turn on a host firewall that allows only SSH, 80/tcp, 443/tcp and 443/udp, or make sure your cloud provider's firewall does.",
      },
      {
        id: "ssh_password",
        label: "SSH password sign-in",
        state: "good",
        value: "Off: only keys can sign in",
        recommendation: "Nothing to do.",
      },
    ],
  };
  await db`insert into server_inspection (server_id, validation, validation_at, audit, audit_at)
    values (${serverId}, ${JSON.stringify(validation)}::text::jsonb, now(), ${JSON.stringify(audit)}::text::jsonb, now())
    on conflict (server_id) do update set validation = excluded.validation, validation_at = now(), audit = excluded.audit, audit_at = now()`;
}

function card(which: ServerKey) {
  return page.locator(`[data-server-card="${ids[which]}"]`);
}

async function openFromMenu(which: ServerKey, item: string): Promise<void> {
  await page.getByRole("button", { name: `Actions for ${SERVERS[which].name}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

/** Opens a server's menu and reads the items it shows, once they show (test-support/menus.ts). */
async function serverMenuItems(which: ServerKey): Promise<string[]> {
  return menuItems(page.getByRole("button", { name: `Actions for ${SERVERS[which].name}` }));
}

const dialog = () => page.locator("#nz-server-details");

async function selectedTab(): Promise<string> {
  return (await dialog().locator('[role="tab"][aria-selected="true"]').textContent()) ?? "";
}

describe("spec 32.1: the server dialog", () => {
  let runId = "";

  test("a server that needs setup opens on Setup; the tabs follow the arrow keys, Home and End", async () => {
    runId = await setupRunning(ids.nolimit);
    await page.goto(`${base}/servers`);
    await card("nolimit").waitFor();
    expect(await card("nolimit").locator("[data-server-badge]").textContent()).toBe("Setting up");
    // A marker the page keeps unless it reloads.
    await page.evaluate(() => {
      (window as unknown as { __u1: number }).__u1 = 1;
    });
    await openFromMenu("nolimit", "View");
    await dialog().waitFor({ state: "visible" });
    expect(await selectedTab()).toBe("Setup");
    await dialog()
      .locator("[data-setup-state]", { hasText: "Step 5 of 16: Install Docker" })
      .waitFor({ timeout: 15_000 });
    expect(await dialog().locator("[data-sd-name]").textContent()).toBe("Nolimit");
    expect(await dialog().locator("[data-sd-target]").textContent()).toBe("ubuntu@198.51.100.21");
    expect(await dialog().locator("[data-sd-badge]").textContent()).toBe("Setting up");

    // The WAI-ARIA tabs pattern: a tablist with tabs that control their panels.
    const tabs = dialog().getByRole("tab");
    expect(await tabs.allTextContents()).toEqual([
      "Overview",
      "Monitoring",
      "Checks",
      "Security",
      "DNS",
      "Setup",
    ]);
    expect(await dialog().getByRole("tablist").getAttribute("aria-label")).toBe("Server sections");
    for (const tab of await tabs.all()) {
      const panel = await tab.getAttribute("aria-controls");
      expect(await dialog().locator(`#${panel}`).getAttribute("role")).toBe("tabpanel");
      expect(await dialog().locator(`#${panel}`).getAttribute("aria-labelledby")).toBe(
        await tab.getAttribute("id"),
      );
    }
    const focusedTab = () =>
      page.evaluate(() =>
        document.activeElement?.getAttribute("role") === "tab"
          ? (document.activeElement.textContent ?? "").trim()
          : null,
      );
    const shownPanels = () =>
      dialog()
        .locator('[role="tabpanel"]:not([hidden])')
        .evaluateAll((panels) => panels.map((panel) => panel.id));
    await dialog().getByRole("tab", { name: "Setup" }).focus();
    await page.keyboard.press("ArrowRight");
    expect(await focusedTab()).toBe("Overview");
    expect(await selectedTab()).toBe("Overview");
    expect(await shownPanels()).toEqual(["nz-sd-panel-overview"]);
    await page.keyboard.press("ArrowRight");
    expect(await selectedTab()).toBe("Monitoring");
    await page.keyboard.press("ArrowRight");
    expect(await selectedTab()).toBe("Checks");
    for (let back = 0; back < 3; back += 1) await page.keyboard.press("ArrowLeft");
    expect(await focusedTab()).toBe("Setup");
    expect(await shownPanels()).toEqual(["nz-sd-panel-setup"]);
    await page.keyboard.press("Home");
    expect(await selectedTab()).toBe("Overview");
    await page.keyboard.press("End");
    expect(await selectedTab()).toBe("Setup");
    // Only the chosen tab is in the tab order; Tab moves on into its panel.
    expect(
      await tabs.evaluateAll((all) => all.map((tab) => (tab as HTMLElement).tabIndex)),
    ).toEqual([-1, -1, -1, -1, -1, 0]);
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.closest("[role=tabpanel]")?.id)).toBe(
      "nz-sd-panel-setup",
    );
    // The steps and the log of the run going.
    expect(await dialog().locator(".nz-setup-step").count()).toBe(SETUP_STEPS.length);
    expect(await dialog().locator('.nz-setup-step[data-state="running"]').textContent()).toContain(
      "5. Install Docker",
    );
    await dialog().locator(".nz-log-line", { hasText: "[5/16] Install Docker" }).waitFor();
    // Not set up yet: its app addresses say so, in the DNS tab.
    await dialog().getByRole("tab", { name: "DNS" }).click();
    const dnsLine = dialog().locator("#nz-sd-panel-dns [data-address]");
    await dnsLine.locator("[data-address-badge]", { hasText: "Not set up" }).waitFor();
    expect(await dnsLine.locator("[data-address-sentence]").textContent()).toBe(
      "This server needs setup before its apps get addresses.",
    );
  }, 120_000);

  test("the bug: setup finishing turns the dialog, the card and its menu to Ready, with no reload", async () => {
    // The person stays on the DNS tab they chose.
    expect(await selectedTab()).toBe("DNS");
    await setupSucceeds(ids.nolimit, runId);
    // Its runner connects (as setup's step 6 leaves it): the control plane tells the dialog.
    await joinServer(ids.nolimit);
    await dialog().locator("[data-sd-badge]", { hasText: "Ready" }).waitFor({ timeout: 20_000 });
    expect(await toast("Server setup completed")).toBe("Server setup completed");
    // The chosen tab stayed, and its line moved on from Not set up to the record to add.
    expect(await selectedTab()).toBe("DNS");
    const dnsLine = dialog().locator("#nz-sd-panel-dns [data-address]");
    await dnsLine
      .locator("[data-address-badge]", { hasText: "Waiting for DNS" })
      .waitFor({ timeout: 15_000 });
    expect(await dnsLine.locator("[data-address-sentence]").textContent()).toBe(
      "Add one DNS record so apps on Nolimit get their own address.",
    );
    expect(await dnsLine.locator('[data-address-field="name"]').textContent()).toBe(
      `*.${labels.nolimit}.apps`,
    );
    expect(await dnsLine.locator('[data-address-field="value"]').textContent()).toBe(
      SERVERS.nolimit.address,
    );
    // The card behind the dialog already says Ready.
    expect(await card("nolimit").locator("[data-server-badge]").textContent()).toBe("Ready");
    // Setup: the record is missing, so the dialog stays open and says where it goes.
    await dialog().getByRole("tab", { name: "Setup" }).click();
    await dialog()
      .locator("[data-setup-notice-text]", {
        hasText: "Server setup completed. Add one DNS record so apps here get their own address.",
      })
      .waitFor();
    expect(await dialog().locator('.nz-setup-step[data-state="done"]').count()).toBe(15);
    await dialog().getByRole("button", { name: "Show DNS record" }).click();
    expect(await selectedTab()).toBe("DNS");
    // Overview: setup finished, the runner connected, in titled groups.
    await dialog().getByRole("tab", { name: "Overview" }).click();
    const overview = dialog().locator("#nz-sd-panel-overview");
    expect(await overview.locator(".nz-sd-group-title").allTextContents()).toEqual([
      "Connection",
      "Setup and runner",
      "Description",
      "App addresses",
      "Maintenance",
    ]);
    const status = await overview.locator('[data-sd-fields="status"]').textContent();
    expect(status).toContain("Runner");
    expect(status).toContain("Connected");
    expect(status).not.toContain("Setup finished—");
    expect(await overview.locator("[data-sd-description]").textContent()).toBe(
      "Shop and API, Frankfurt.",
    );
    await page.screenshot({ path: join(SHOTS, "dialog-overview-light-1440.png") });

    await page.keyboard.press("Escape");
    await dialog().waitFor({ state: "hidden" });
    // After closing: Ready on the card, View alone in its menu, and the page never reloaded.
    expect(await card("nolimit").locator("[data-server-badge]").textContent()).toBe("Ready");
    expect(JSON.parse((await card("nolimit").getAttribute("data-server")) ?? "{}").readiness).toBe(
      "ready",
    );
    expect(await serverMenuItems("nolimit")).toEqual([
      "View",
      "Terminal",
      "Edit",
      "Router files",
      "Delete",
    ]);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => (window as unknown as { __u1?: number }).__u1)).toBe(1);
    // The status filter uses the same words.
    expect(
      (await page.locator('select[name="status"] option').allTextContents()).map((t) => t.trim()),
    ).toEqual(["All statuses", "Ready", "Setting up", "Setup needed", "Failed", "Not reporting"]);
  }, 120_000);

  test("a server whose setup finishes after its dialog closed still turns Ready on its card", async () => {
    const fresh = ids.fresh;
    const second = await setupRunning(fresh);
    await page.goto(`${base}/servers`);
    expect(await card("fresh").locator("[data-server-badge]").textContent()).toBe("Setting up");
    await setupSucceeds(fresh, second);
    await joinServer(fresh);
    // Nothing follows it but the page's own watch.
    await card("fresh")
      .locator("[data-server-badge]", { hasText: "Ready" })
      .waitFor({ timeout: 20_000 });
    // Back to needing setup, for the Domains panel's Not set up line.
    await db`update server set setup_state = 'not_started', setup_finished_at = null where id = ${fresh}`;
    for (const runner of runners.splice(-1)) runner.stop();
    await until("Fresh to need setup", async () => (await readiness(fresh)) === "setup_needed");
  }, 120_000);

  test("32.23c: setup started from the dialog turns Ready on the card and in its menu, though the dialog closed before setup began", async () => {
    const fresh = ids.fresh;
    await page.goto(`${base}/servers`);
    await page.evaluate(() => {
      (window as unknown as { __u1closed: number }).__u1closed = 1;
    });
    expect(await card("fresh").locator("[data-server-badge]").textContent()).toBe("Setup needed");
    expect(await serverMenuItems("fresh")).toEqual([
      "View",
      "Run setup again",
      "Terminal",
      "Edit",
      "Router files",
      "Delete",
    ]);
    await page.keyboard.press("Escape");
    // The dialog's first look at the setup waits until the person has closed it, so setup
    // begins only after the dialog is gone. The start itself is answered as the control plane
    // answers it, with its run going (these servers don't answer SSH: the steps aren't run here).
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let startedRun = "";
    const setupUrl = `**/api/v1/servers/${fresh}/setup`;
    await page.route(setupUrl, async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        await held;
        await route.continue();
        return;
      }
      if (method === "POST") {
        startedRun = await setupRunning(fresh);
        const view = await api.call<{ setup: unknown }>("GET", `/servers/${fresh}/setup`);
        await route.fulfill({
          status: 202,
          contentType: "application/json",
          body: JSON.stringify({ setup: view.setup, started: true }),
        });
        return;
      }
      await route.continue();
    });
    try {
      await openFromMenu("fresh", "Run setup again");
      await dialog().waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await dialog().waitFor({ state: "hidden" });
      expect(startedRun).toBe("");
      release();
      // Setup starts though the dialog is closed, and the card follows it from there.
      await card("fresh")
        .locator("[data-server-badge]", { hasText: "Setting up" })
        .waitFor({ timeout: 20_000 });
      expect(startedRun).not.toBe("");
      expect(await dialog().isVisible()).toBe(false);
      await setupSucceeds(fresh, startedRun);
      await joinServer(fresh);
      // Nothing follows it but the page's own watch.
      await card("fresh")
        .locator("[data-server-badge]", { hasText: "Ready" })
        .waitFor({ timeout: 20_000 });
      expect(JSON.parse((await card("fresh").getAttribute("data-server")) ?? "{}").readiness).toBe(
        "ready",
      );
      expect(await serverMenuItems("fresh")).toEqual([
        "View",
        "Terminal",
        "Edit",
        "Router files",
        "Delete",
      ]);
      await page.keyboard.press("Escape");
      expect(
        await page.evaluate(() => (window as unknown as { __u1closed?: number }).__u1closed),
      ).toBe(1);
    } finally {
      release();
      await page.unroute(setupUrl);
    }
    // Back to needing setup, for the Domains panel's Not set up line.
    await db`update server set setup_state = 'not_started', setup_finished_at = null where id = ${fresh}`;
    for (const runner of runners.splice(-1)) runner.stop();
    await until("Fresh to need setup", async () => (await readiness(fresh)) === "setup_needed");
  }, 120_000);

  test("Overview's copy buttons, Checks and Security open in place", async () => {
    await page.goto(`${base}/servers`);
    await openFromMenu("nolimit", "View");
    await dialog().waitFor({ state: "visible" });
    // A ready server opens on Overview.
    expect(await selectedTab()).toBe("Overview");
    await dialog().getByRole("button", { name: "Copy address" }).click();
    expect(await toast(/Copied/)).toContain("Copied");
    await dialog().getByRole("tab", { name: "Checks" }).click();
    await dialog().getByRole("button", { name: "Check again" }).first().waitFor();
    await dialog().getByRole("tab", { name: "Security" }).click();
    await dialog().getByRole("button", { name: "Run audit" }).waitFor();
    expect(await dialog().locator("[data-audit-items]").textContent()).toContain("Not run yet.");
    await page.keyboard.press("Escape");
  }, 60_000);

  test("32.23c: the DNS tab says when its card can't load, and Try again loads it", async () => {
    const cardUrl = `**/api/v1/servers/${ids.nolimit}/dns-card**`;
    const logged = problems.length;
    await page.route(cardUrl, (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "unavailable", message: "The DNS lookup timed out. Try again." },
        }),
      }),
    );
    try {
      await page.goto(`${base}/servers`);
      await openFromMenu("nolimit", "View");
      await dialog().waitFor({ state: "visible" });
      await dialog().getByRole("tab", { name: "DNS" }).click();
      const panel = dialog().locator('[data-sd-panel="dns"]');
      const error = panel.locator("[data-sd-dns-error]");
      await error.waitFor({ state: "visible" });
      expect((await error.locator("[data-sd-dns-error-text]").textContent())?.trim()).toBe(
        "Couldn't look up the server's DNS record: The DNS lookup timed out. Try again.",
      );
      expect(await panel.locator("[data-sd-dns-loading]").isVisible()).toBe(false);
      expect(await panel.locator("[data-address]").isVisible()).toBe(false);
      await page.unroute(cardUrl);
      await panel.getByRole("button", { name: "Try again" }).click();
      await panel.locator("[data-address]").waitFor({ state: "visible" });
      expect(await error.isVisible()).toBe(false);
      expect((await panel.locator("[data-address-badge]").textContent())?.trim()).toBe(
        "Waiting for DNS",
      );
      await page.keyboard.press("Escape");
    } finally {
      await page.unroute(cardUrl);
      // The browser logs the 503 made up above as a failed load: that is this test's point,
      // not a problem of the page.
      for (let at = problems.length - 1; at >= logged; at--) {
        if (/status of 503/.test(problems[at] ?? "")) problems.splice(at, 1);
      }
    }
  }, 60_000);
});

describe("spec 32.3: automatic hostnames in plain words", () => {
  test("the panel's four states, the record only where something needs doing, and Check again in place", async () => {
    await page.goto(`${base}/domains`);
    const panel = page.locator("[data-automatic-card]");
    await panel.waitFor();
    const line = (which: ServerKey) =>
      panel.locator(`[data-auto-row="${ids[which]}"] [data-address]`);
    const badge = async (which: ServerKey) =>
      (await line(which).locator("[data-address-badge]").textContent())?.trim();
    const sentence = async (which: ServerKey) =>
      (await line(which).locator("[data-address-sentence]").textContent())?.trim();
    const recordShown = (which: ServerKey) => line(which).locator(".nz-address-record").isVisible();

    // Spec 39: the title says what the rows are, with an ⓘ for what automatic hostnames are, and
    // a line at a glance, what needs something first.
    expect((await panel.locator("#nz-automatic-title").textContent())?.trim()).toBe(
      "DNS for each server",
    );
    expect(await panel.getByRole("button", { name: "About automatic hostnames" }).isVisible()).toBe(
      true,
    );
    const summary = panel.locator("[data-auto-summary]");
    expect(await summary.getAttribute("data-status")).toBe("fail");
    const glance = (await summary.textContent())?.trim() ?? "";
    expect(glance).toMatch(/^1 pointing elsewhere · 1 waiting for DNS · /);
    expect(glance).toContain("1 not set up");
    expect(glance).toMatch(/\d ready$/);
    // The rows that need something come first: Points elsewhere, Waiting for DNS, Not set up,
    // then Ready.
    const order = await panel
      .locator("[data-auto-row]")
      .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.autoRow));
    const at = (which: ServerKey) => order.indexOf(ids[which]);
    expect(at("mirror")).toBe(0);
    expect(at("nolimit")).toBe(1);
    expect(at("fresh")).toBeLessThan(at("edge"));

    // Ready: one line. Its sentence is kept out of sight: its ⓘ says what the address gives, and
    // the record waits behind "DNS record".
    expect(await badge("edge")).toBe("Ready");
    expect(await line("edge").locator("[data-address-host]").textContent()).toBe(
      `*.${labels.edge}.${DOMAIN}`,
    );
    expect(await sentence("edge")).toBe(
      `Apps on Edge get addresses like web.${labels.edge}.${DOMAIN}, with HTTPS.`,
    );
    expect(await line("edge").locator("[data-address-sentence]").isVisible()).toBe(false);
    const about = line("edge").getByRole("button", { name: "What this address gives" });
    await about.click();
    const bubble = line("edge").locator(".nz-address-tip [data-infotip-bubble]");
    await bubble.waitFor({ state: "visible" });
    expect((await bubble.textContent())?.trim()).toBe(
      `Apps on this server get addresses like web.${labels.edge}.${DOMAIN}, with HTTPS. This one DNS record covers all of them.`,
    );
    await page.keyboard.press("Escape");
    await bubble.waitFor({ state: "hidden" });
    expect(await recordShown("edge")).toBe(false);
    expect(await line("edge").getByRole("button", { name: "Check again" }).isVisible()).toBe(false);
    const toggle = line("edge").getByRole("button", { name: "DNS record", exact: true });
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    await toggle.click();
    await line("edge").locator(".nz-address-record").waitFor({ state: "visible" });
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");

    // Waiting for DNS: the record (type A, name, value, each with Copy) and Check again.
    expect(await badge("nolimit")).toBe("Waiting for DNS");
    expect(await sentence("nolimit")).toBe(
      "Add one DNS record so apps on Nolimit get their own address.",
    );
    expect(await recordShown("nolimit")).toBe(true);
    expect(await line("nolimit").locator("[data-address-sentence]").isVisible()).toBe(true);
    expect(await line("nolimit").locator("[data-address-toggle]").isVisible()).toBe(false);
    for (const [key, value] of [
      ["type", "A"],
      ["name", `*.${labels.nolimit}.apps`],
      ["value", SERVERS.nolimit.address],
    ] as const) {
      expect(await line("nolimit").locator(`[data-address-field="${key}"]`).textContent()).toBe(
        value,
      );
      // The name and the value each have Copy; the type is one letter.
      const copy = line("nolimit").getByRole("button", { name: `Copy ${key}` });
      if (key === "type") expect(await copy.count()).toBe(0);
      else expect(await copy.isEnabled()).toBe(true);
    }
    expect(await line("nolimit").getByRole("button", { name: "About DNS only" }).isVisible()).toBe(
      true,
    );
    expect(await line("nolimit").locator("[data-address-hint]").textContent()).toBe(
      "In the domain e2e.test, as DNS only (not proxied).",
    );
    await line("nolimit").getByRole("button", { name: "Copy name" }).click();
    expect(await toast(/Copied/)).toContain("Copied");

    // Points elsewhere: where it points, and the value to change it to.
    expect(await badge("mirror")).toBe("Points elsewhere");
    expect(await sentence("mirror")).toBe(
      `*.${labels.mirror}.${DOMAIN} points to 203.0.113.9, not to Mirror (${SERVERS.mirror.address}). Change the record's value to ${SERVERS.mirror.address}.`,
    );
    expect(await recordShown("mirror")).toBe(true);
    expect(await line("mirror").getByRole("button", { name: "Check again" }).isVisible()).toBe(
      true,
    );

    // Not set up: setup comes first.
    expect(await badge("fresh")).toBe("Not set up");
    expect(await sentence("fresh")).toBe("This server needs setup before its apps get addresses.");
    expect(await recordShown("fresh")).toBe(false);
    expect(await line("fresh").getByRole("button", { name: "Check again" }).isVisible()).toBe(
      false,
    );

    // Short help, with the docs.
    expect((await panel.locator(".nz-auto-help").textContent())?.trim()).toBe(
      "Certificates are free, come from Let's Encrypt, and renew on their own. Learn more",
    );
    expect(await panel.getByRole("link", { name: "Learn more" }).getAttribute("href")).toBe(
      "https://nearzero.dev/docs/domains-and-https",
    );
    expect(await panel.textContent()).not.toContain("About HTTPS");
    await page.screenshot({ path: join(SHOTS, "domains-panel-light-1440.png"), fullPage: true });

    // The record appears: Check again repaints the line in place, with no reload.
    await page.evaluate(() => {
      (window as unknown as { __u1: number }).__u1 = 2;
    });
    dns.set(`*.${labels.nolimit}.${DOMAIN}`, "A", [SERVERS.nolimit.address]);
    await line("nolimit").getByRole("button", { name: "Check again" }).click();
    await line("nolimit")
      .locator("[data-address-badge]", { hasText: "Ready" })
      .waitFor({ timeout: 15_000 });
    // Nothing needs doing any more: the record folds away behind "DNS record", and the line at a
    // glance counts it as ready.
    await line("nolimit").locator(".nz-address-record").waitFor({ state: "hidden" });
    expect(await line("nolimit").locator("[data-address-toggle]").isVisible()).toBe(true);
    expect(await summary.textContent()).not.toContain("waiting for DNS");
    expect(await toast(/points at this server/)).toContain("points at this server");
    expect(await page.evaluate(() => (window as unknown as { __u1?: number }).__u1)).toBe(2);
    dns.remove(`*.${labels.nolimit}.${DOMAIN}`, "A");
  }, 120_000);
});

describe("spec 32.26: Domains → Hostnames in two parts", () => {
  /** The parts' tabs as they read, label and count. */
  const parts = () =>
    page
      .locator('[data-hostname-views] [role="tab"]')
      .allTextContents()
      .then((texts) => texts.map((text) => text.replace(/\s+/g, " ").trim()));
  const part = (id: "custom" | "automatic") => page.locator(`[data-hostname-part="${id}"]`);

  test("empty parts say so; Custom domains opens once there is one; each row is in its part", async () => {
    // No hostname at all: Automatic hostnames opens, the card first, then its line.
    await page.goto(`${base}/domains`);
    await page.locator("[data-hostname-views]").waitFor();
    expect(await parts()).toEqual(["Custom domains 0", "Automatic hostnames 0"]);
    expect(
      await page.locator('[data-hostname-views] [aria-selected="true"]').getAttribute("id"),
    ).toBe("nz-hostname-views-tab-automatic");
    expect(await part("automatic").isVisible()).toBe(true);
    expect(
      await part("automatic").evaluate((panel) =>
        Array.from(panel.children, (child) =>
          child.matches("[data-automatic-card]") ? "card" : (child.textContent ?? "").trim(),
        ),
      ),
    ).toEqual(["card", "No app has an automatic hostname yet."]);
    // Nothing to search yet: no toolbar.
    expect(await page.locator("[data-filter-form]").isHidden()).toBe(true);
    await page.getByRole("tab", { name: /Custom domains/ }).click();
    await part("custom").locator("[data-part-empty]").waitFor();
    expect((await part("custom").locator("[data-part-empty] p").textContent())?.trim()).toBe(
      "No custom domains yet. Use Add domain to connect one you own.",
    );
    // Its Add domain opens the wizard.
    await part("custom").getByRole("button", { name: "Add domain", exact: true }).click();
    await page.locator("#nz-domain-wizard").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await page.locator("#nz-domain-wizard").waitFor({ state: "hidden" });

    // A hostname on the workspace's own domain, and one Nearzero gave under Edge's wildcard.
    const workspace = (await db`select workspace_id from server where id = ${ids.edge}`)[0]
      .workspace_id as string;
    await db`insert into hostname (workspace_id, host, source, automatic, target)
      values (${workspace}, 'shop.example.org', 'own', false, ${ids.edge}),
             (${workspace}, ${`a3f9c2b1.${labels.edge}.${DOMAIN}`}, 'server', true, ${ids.edge})`;
    try {
      await page.goto(`${base}/domains`);
      await page.locator("[data-hostname-views]").waitFor();
      expect(await parts()).toEqual(["Custom domains 1", "Automatic hostnames 1"]);
      expect(await part("custom").isVisible()).toBe(true);
      expect(await part("automatic").isHidden()).toBe(true);
      const hosts = (id: "custom" | "automatic") =>
        part(id).locator("[data-hostname-row] .nz-host-cell .nz-text-link").allTextContents();
      // Where each one's DNS is managed: in the row's ⓘ beside Details (spec 21.14).
      const sources = (id: "custom" | "automatic") =>
        part(id)
          .locator("[data-hostname-row] .nz-hn-more .nz-infotip-fact")
          .filter({ has: page.locator(".nz-infotip-label", { hasText: "Managed at" }) })
          .locator(".nz-infotip-value")
          .allTextContents();
      expect(await hosts("custom")).toEqual(["shop.example.org"]);
      expect(await sources("custom")).toEqual(["Your DNS provider"]);
      expect(await hosts("automatic")).toEqual([`a3f9c2b1.${labels.edge}.${DOMAIN}`]);
      expect(await sources("automatic")).toEqual(["Automatic hostname"]);

      // The address names the part: the card, then the hostnames Nearzero gave.
      await page.goto(`${base}/domains?view=automatic`);
      await part("automatic").waitFor();
      expect(await part("custom").isHidden()).toBe(true);
      expect(
        await part("automatic").evaluate((panel) =>
          Array.from(panel.children, (child) =>
            child.matches("[data-automatic-card]")
              ? "card"
              : child.querySelector("[data-hostname-row]")
                ? "rows"
                : child.className,
          ),
        ),
      ).toEqual(["card", "rows"]);

      // Search narrows the part shown; the counts stay the parts' totals.
      await page.goto(`${base}/domains?view=automatic&q=shop`);
      await part("automatic").locator("text=No hostnames match").waitFor();
      expect(await parts()).toEqual(["Custom domains 1", "Automatic hostnames 1"]);
      expect(await page.locator('[data-filter-form] input[name="view"]').inputValue()).toBe(
        "automatic",
      );
      await page.getByRole("tab", { name: /Custom domains/ }).click();
      await part("custom").waitFor();
      expect(await hosts("custom")).toEqual(["shop.example.org"]);
      expect(new URL(page.url()).searchParams.get("view")).toBe("custom");
      expect(await page.locator('[data-filter-form] input[name="view"]').inputValue()).toBe(
        "custom",
      );
    } finally {
      await db`delete from hostname where host in ('shop.example.org', ${`a3f9c2b1.${labels.edge}.${DOMAIN}`})`;
    }
  }, 120_000);
});

/**
 * Everything visible inside `root` (and the page) at a phone's width: the page never scrolls
 * sideways, no element sticks out past the screen's edges, and no text is cut off by its box
 * (a box whose content is wider than it while it hides overflow), except text a person can
 * read whole on hover (an ellipsis with a title).
 */
async function phoneProblems(target: Page, label: string, root: string): Promise<string[]> {
  return target.evaluate(
    ({ label, root }) => {
      const found: string[] = [];
      const width = window.innerWidth;
      const scroll = document.documentElement.scrollWidth - width;
      if (scroll > 0) found.push(`${label}: the page scrolls sideways by ${scroll}px`);
      const scope = document.querySelector(root);
      if (!scope) return [`${label}: ${root} isn't on the page`];
      for (const element of scope.querySelectorAll<HTMLElement>("*")) {
        if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const box = element.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) continue;
        const name = `${element.tagName.toLowerCase()}.${[...element.classList].join(".")} "${(element.textContent ?? "").trim().slice(0, 30)}"`;
        // Inside a box that scrolls sideways on purpose (the tab strip, a log), only that box counts.
        const scroller = element.parentElement?.closest<HTMLElement>(
          ".nz-tabs, .nz-log, .nz-table-wrap, pre",
        );
        if (!scroller && (box.left < -0.5 || box.right > width + 0.5))
          found.push(
            `${label}: ${name} sticks out (${Math.round(box.left)}–${Math.round(box.right)})`,
          );
        const style = getComputedStyle(element);
        const hides = ["hidden", "clip"].includes(style.overflowX);
        const ellipsis = style.textOverflow === "ellipsis" && element.title !== "";
        if (
          hides &&
          !ellipsis &&
          element.scrollWidth > element.clientWidth + 1 &&
          !element.matches(".nz-tabs, .nz-log, .nz-sd-panels, .nz-dialog-body, .nz-visually-hidden")
        ) {
          found.push(
            `${label}: ${name} is clipped (${element.scrollWidth} > ${element.clientWidth})`,
          );
        }
      }
      return found;
    },
    { label, root },
  );
}

describe("spec 32.35: Add domain checks a domain of one's own by itself", () => {
  test("Not found yet turns into Points here with no click; Check now shows it ran; Type, Name and Value to copy", async () => {
    const created = await api.call<{ project: { id: string }; environmentId: string }>(
      "POST",
      "/projects",
      { name: "shop" },
    );
    const app = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${created.environmentId}/services`,
      {
        serverId: ids.edge,
        kind: "application",
        name: "web",
        settings: { image: "nginx:alpine", servicePort: 80 },
      },
    );
    const settings = `${base}/projects/${created.project.id}/${created.environmentId}/services/${app.service.id}/settings`;
    const own = "shop.own-domain.test";
    // Edge is set up, so the app can go there; its address is what the record points at.
    const address = SERVERS.edge.address;
    await page.goto(settings);
    await page.locator("#nz-domains-settings > summary").click();
    await page.locator('[data-dialog-open="nz-add-domain"]').first().click();
    const dialog = page.locator("#nz-add-domain");
    await dialog.locator("label", { hasText: "Use my own domain" }).click();
    await dialog.locator("[data-domain-host]").fill(own);
    const card = dialog.locator("[data-domain-own-record]");
    const pill = card.locator("[data-domain-own-pill]");
    const checked = card.locator("[data-domain-own-checked]");
    const status = card.locator("[data-domain-own-status]");
    await card.locator('[data-domain-own-pill][data-status="warn"]').waitFor();
    expect(await pill.textContent()).toBe("Not found yet");
    // Type, Name and Value, the name as DNS providers' forms want it, each with its copy button.
    expect(
      await card
        .locator(".nz-record-field")
        .evaluateAll((fields) =>
          fields.map((field) => [
            field.querySelector("dt")?.textContent,
            field.querySelector("dd")?.textContent?.trim(),
          ]),
        ),
    ).toEqual([
      ["Type", "A"],
      ["Name", "shop"],
      ["Value", address],
    ]);
    expect(
      await card.getByRole("button", { name: "Copy record name" }).getAttribute("data-copy"),
    ).toBe("shop");
    expect(
      await card.getByRole("button", { name: "Copy record value" }).getAttribute("data-copy"),
    ).toBe(address);
    expect(await card.locator("[data-domain-own-full]").textContent()).toBe(
      `Some providers want the full name: ${own}`,
    );
    expect(await status.textContent()).toBe(
      `No A record for ${own} yet. Add the record above at your DNS provider; new records usually show up within a few minutes. Add domain turns on once it points here.`,
    );
    expect(await checked.textContent()).toMatch(
      /^Checked \d\d:\d\d:\d\d · checks again by itself every 15 seconds$/,
    );
    expect(await dialog.locator("[data-domain-submit]").isDisabled()).toBe(true);

    // Check now shows that it runs, and the time of the last check moves on.
    const before = await checked.textContent();
    await Bun.sleep(1_100);
    await card.getByRole("button", { name: "Check now" }).click();
    await card.locator('[data-domain-own-check][aria-busy="true"]').waitFor();
    expect(await card.locator("[data-domain-own-check]").textContent()).toBe("Checking…");
    await card.locator("[data-domain-own-check]:not([aria-busy])").waitFor();
    expect(await card.locator("[data-domain-own-check]").textContent()).toBe("Check now");
    expect(await checked.textContent()).not.toBe(before);

    // Sentences are in the interface font in every theme, Dusk's code-font small text included.
    for (const theme of ["dusk", "light"]) {
      await page.evaluate((name) => {
        document.documentElement.dataset.theme = name;
      }, theme);
      const fonts = await card.evaluate((element) =>
        ["[data-domain-own-where]", "[data-domain-own-status]", "[data-domain-own-checked]"].map(
          (selector) => getComputedStyle(element.querySelector(selector) as Element).fontFamily,
        ),
      );
      for (const font of fonts) expect(font, theme).not.toContain("Mono");
    }

    // The record is added at the DNS provider: the dialog sees it by itself, with no click.
    dns.set(own, "A", [address]);
    await card.locator('[data-domain-own-pill][data-status="ok"]').waitFor({ timeout: 45_000 });
    expect(await pill.textContent()).toBe("Points here");
    expect(await status.textContent()).toBe(
      `${own} points at this server (${address}). You can add it now.`,
    );
    expect(await checked.textContent()).toMatch(/^Checked \d\d:\d\d:\d\d$/);
    expect(await dialog.locator("[data-domain-submit]").isDisabled()).toBe(false);
    await dialog.screenshot({ path: join(SHOTS, "32-35-points-here-light.png") });

    // The card at 375px and on a desktop, in Light, Dark and Dusk, before the record is there.
    const waiting = "later.own-domain.test";
    for (const width of [1440, 375]) {
      for (const theme of THEMES) {
        const own2 = await browser.newContext({
          viewport: { width, height: 900 },
          deviceScaleFactor: 2,
          isMobile: width < 640,
          hasTouch: width < 640,
        });
        await own2.addInitScript(INSECURE_CONTEXT);
        await own2.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        const target = await own2.newPage();
        watch(target);
        try {
          await target.goto(settings);
          await target.locator("#nz-domains-settings > summary").click();
          await target.locator('[data-dialog-open="nz-add-domain"]').first().click();
          const sheet = target.locator("#nz-add-domain");
          await sheet.locator("label", { hasText: "Use my own domain" }).click();
          await sheet.locator("[data-domain-host]").fill(waiting);
          await sheet.locator('[data-domain-own-pill][data-status="warn"]').waitFor();
          // Nothing in the card is wider than the card.
          const spills = await sheet.locator("[data-domain-own-record]").evaluate((element) => {
            const box = element.getBoundingClientRect();
            return [...element.querySelectorAll("*")]
              .filter((child) => {
                const rect = child.getBoundingClientRect();
                return (
                  rect.width > 0 && (rect.left < box.left - 0.5 || rect.right > box.right + 0.5)
                );
              })
              .map((child) => child.className);
          });
          expect(spills, `${width} ${theme}`).toEqual([]);
          // The server's address is on one line, never cut in the middle of a number.
          expect(
            await sheet
              .locator(".nz-record-field")
              .nth(2)
              .locator(".nz-record-value")
              .evaluate((element) => element.getClientRects().length),
            `${width} ${theme}`,
          ).toBe(1);
          await sheet.screenshot({ path: join(SHOTS, `32-35-not-found-${width}-${theme}.png`) });
        } finally {
          await own2.close();
        }
      }
    }
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }, 240_000);
});

describe("spec 32.1, 32.2, 32.3 and 32.9 at 375px in Light, Dark and Dusk", () => {
  test("the Servers page, the dialog as a full-height sheet, Add server, SSH keys and the Domains panel", async () => {
    const found: string[] = [];
    const phone = await browser.newContext({
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 1,
      isMobile: true,
      hasTouch: true,
    });
    await phone.addInitScript(INSECURE_CONTEXT);
    const target = await phone.newPage();
    // A step that hangs fails with its own line instead of the whole test timing out.
    target.setDefaultTimeout(20_000);
    watch(target);
    try {
      for (const theme of THEMES) {
        await phone.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        await target.goto(`${base}/servers`);
        await target.locator(`[data-server-card="${ids.nolimit}"]`).waitFor();
        expect(await target.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
        // Each card: name, address, status and the number of services; actions in one menu.
        const nolimit = target.locator(`[data-server-card="${ids.nolimit}"]`);
        expect(await nolimit.locator("[data-server-title]").textContent()).toBe("Nolimit");
        expect(await nolimit.locator("[data-server-meta]").isVisible()).toBe(true);
        expect(await nolimit.locator("[data-server-meta]").textContent()).toBe(
          `${SERVERS.nolimit.address} · 0 services`,
        );
        expect(await nolimit.locator("[data-server-badge]").textContent()).toBe("Ready");
        found.push(...(await phoneProblems(target, `${theme} Servers`, "[data-servers-page]")));
        // The menu opens inside the screen.
        await target.getByRole("button", { name: "Actions for Nolimit" }).click();
        const menu = target.locator(`#nz-server-menu-${ids.nolimit}`);
        await menu.waitFor({ state: "visible" });
        const menuBox = await menu.boundingBox();
        if (!menuBox || menuBox.x < 0 || menuBox.x + menuBox.width > 375)
          found.push(`${theme}: the card menu leaves the screen (${JSON.stringify(menuBox)})`);
        await target.getByRole("menuitem", { name: "View" }).click();

        // The dialog: a full-height sheet, every tab without sideways scroll or clipping.
        const sheet = target.locator("#nz-server-details");
        await sheet.waitFor({ state: "visible" });
        await sheet.locator("[data-sd-badge]", { hasText: "Ready" }).waitFor();
        await target.waitForTimeout(250);
        const box = await sheet.boundingBox();
        expect(box).toEqual({ x: 0, y: 0, width: 375, height: 812 });
        const strip = sheet.locator("[data-sd-tabs]");
        expect(await strip.evaluate((element) => getComputedStyle(element).overflowX)).toBe("auto");
        for (const tab of ["Overview", "Monitoring", "Checks", "Security", "DNS", "Setup"]) {
          await sheet.getByRole("tab", { name: tab }).click();
          await target.waitForTimeout(tab === "Checks" ? 400 : 150);
          found.push(
            ...(await phoneProblems(target, `${theme} dialog ${tab}`, "#nz-server-details")),
          );
          const columns = await sheet
            .locator(
              '[role="tabpanel"]:not([hidden]) :is(.nz-details-fields, .nz-check-grid, .nz-setup-steps, .nz-address-fields)',
            )
            .evaluateAll((grids) =>
              grids
                .filter((grid) => (grid as HTMLElement).offsetParent !== null)
                .map((grid) => getComputedStyle(grid).gridTemplateColumns.split(" ").length),
            );
          if (columns.some((count) => count !== 1))
            found.push(`${theme} dialog ${tab}: a grid has ${columns.join(",")} columns`);
          if (theme === "light" || theme === "dusk") {
            const shot = tab.toLowerCase();
            if (["overview", "dns", "setup"].includes(shot))
              await target.screenshot({ path: join(SHOTS, `dialog-${shot}-${theme}-375.png`) });
          }
        }
        // The DNS tab's record fields stack, the name and the value each with its Copy button on
        // screen (spec 39.2: the type has none).
        await sheet.getByRole("tab", { name: "DNS" }).click();
        for (const key of ["name", "value"]) {
          const copy = sheet.locator(`#nz-sd-panel-dns [data-address-copy="${key}"]`);
          const copyBox = await copy.boundingBox();
          if (!copyBox || copyBox.x + copyBox.width > 375)
            found.push(`${theme}: the DNS tab's Copy ${key} isn't on screen`);
        }
        await target.keyboard.press("Escape");
        await sheet.waitFor({ state: "hidden" });

        // Add server works fully: every field reachable, nothing clipped.
        await target.getByRole("button", { name: "Add server", exact: true }).first().click();
        const add = target.locator("#nz-server-add");
        await add.waitFor({ state: "visible" });
        await target.waitForTimeout(250);
        found.push(...(await phoneProblems(target, `${theme} Add server`, "#nz-server-add")));
        await add.locator("#nz-server-add-name").fill("phone-1");
        await add.locator("#nz-server-add-key").selectOption({ label: "deploy" });
        await add.locator("#nz-server-add-address").fill("198.51.100.99");
        await add.locator("#nz-server-add-user").fill("ubuntu");
        expect(await add.getByRole("button", { name: "Add server", exact: true }).isEnabled()).toBe(
          true,
        );
        await add.getByRole("button", { name: "Cancel" }).click();

        // The SSH keys tab.
        await target.goto(`${base}/servers?tab=ssh-keys`);
        await target.locator("[data-ssh-key]").first().waitFor();
        found.push(...(await phoneProblems(target, `${theme} SSH keys`, "[data-servers-page]")));
        await target.getByRole("button", { name: "Actions for deploy" }).click();
        await target.getByRole("menuitem", { name: "Edit" }).click();
        await target.locator("#nz-ssh-key-edit").waitFor({ state: "visible" });
        await target.waitForTimeout(250);
        found.push(...(await phoneProblems(target, `${theme} Edit SSH key`, "#nz-ssh-key-edit")));
        await target.keyboard.press("Escape");

        // The Domains panel: its record fields stack, each keeping its Copy button.
        await target.goto(`${base}/domains`);
        await target.locator("[data-automatic-card]").waitFor();
        await target.locator(`[data-auto-row="${ids.edge}"] [data-address-toggle]`).click();
        found.push(...(await phoneProblems(target, `${theme} Domains`, "[data-automatic-card]")));
        // The switcher above it (spec 32.26): two parts sharing the width evenly, each label and
        // count on one line, nothing cut off.
        found.push(
          ...(await phoneProblems(target, `${theme} Domains switcher`, "[data-hostname-views]")),
        );
        const segments = await target
          .locator('[data-hostname-views] [role="tab"]')
          .evaluateAll((tabs) =>
            tabs.map((tab) => {
              const box = tab.getBoundingClientRect();
              return {
                width: Math.round(box.width * 10) / 10,
                height: Math.round(box.height),
                fits: tab.scrollWidth <= tab.clientWidth,
              };
            }),
          );
        const [first, second] = segments;
        if (
          segments.length !== 2 ||
          !first ||
          !second ||
          Math.abs(first.width - second.width) > 1 ||
          first.width + second.width < 330 ||
          segments.some((segment) => segment.height !== 26 || !segment.fits)
        )
          found.push(`${theme} Domains: the switcher's parts are ${JSON.stringify(segments)}`);
        const fields = await target
          .locator(`[data-auto-row="${ids.mirror}"] .nz-address-fields`)
          .evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(" ").length);
        if (fields !== 1)
          found.push(`${theme} Domains: the record's fields don't stack (${fields})`);
        if (theme === "light" || theme === "dusk")
          await target.screenshot({
            path: join(SHOTS, `domains-panel-${theme}-375.png`),
            fullPage: true,
          });
      }
    } finally {
      await phone.close();
    }
    expect(found).toEqual([]);
  }, 300_000);

  test("screenshots of the dialog and the panel on a desktop, in Light, Dark and Dusk", async () => {
    await seedInspection(ids.nolimit);
    for (const theme of THEMES) {
      await context.addCookies([{ name: "nz_theme", value: theme, url: stack.consoleUrl }]);
      await page.goto(`${base}/servers`);
      await openFromMenu("nolimit", "View");
      await dialog().locator("[data-sd-badge]", { hasText: "Ready" }).waitFor();
      await page.waitForTimeout(400);
      for (const tab of ["Overview", "Monitoring", "Checks", "Security", "DNS", "Setup"]) {
        await dialog().getByRole("tab", { name: tab }).click();
        await page.waitForTimeout(tab === "Checks" ? 600 : 250);
        await page.screenshot({
          path: join(SHOTS, `dialog-${tab.toLowerCase()}-${theme}-1440.png`),
        });
      }
      await page.keyboard.press("Escape");
      await page.goto(`${base}/domains`);
      await page.locator("[data-automatic-card]").waitFor();
      await page
        .locator("[data-automatic-card]")
        .screenshot({ path: join(SHOTS, `domains-panel-${theme}-1440.png`) });
    }
    await context.addCookies([{ name: "nz_theme", value: "light", url: stack.consoleUrl }]);
  }, 180_000);

  test("no page logged a script error", () => {
    expect(problems).toEqual([]);
  });
});
