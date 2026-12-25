import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SERVER_DELETE_SENTENCE, unreachableRemovalNote } from "@nearzero/shared/browser";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { menuItems } from "../test-support/menus.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Deploys, domains, servers and deployments end to end (spec 6.1–6.3, 10.5, 9.2, 9.7, 11.1–11.2)
 * against a running control plane, so deploys finish without Docker:
 * - an SSH key is generated and saved, and a server is added after the API refused a bad address;
 *   members open keys and add servers with only those rights; the server, without services, is
 *   deleted and the Servers page is empty again;
 * - a server joins with a pretend runner that speaks the real protocol
 *   (test-support/fake-runner-link.ts), since new services go on servers (spec 32.21), and an app
 *   from a container image is created on it with Create & deploy; the build panel follows it to
 *   "Deployment complete. It's live at: …", the service page shows the "Live at" banner once, and
 *   the Deployments list's log dialog has the whole log;
 * - the Domains page's Hostnames tab switches between Custom domains and Automatic hostnames in
 *   place, with the choice in the address (spec 32.26), and a hostname added through its wizard,
 *   inside a managed DNS zone, lands under Custom domains;
 * - the hostname table never scrolls sideways at 1280, 1024, 768 and 375px with a long
 *   hostname, a long DNS note and a long service name (spec 32.28a); screenshots in Light and
 *   Dark go to SHOTS_32_28A (default test-artifacts/32-28a/);
 * - a member given an app but not its server reads "Waiting for another server's DNS record" in
 *   that table: the label is cut with an ellipsis inside its column, whole in its title, and on
 *   phones its note has a line of its own (spec 32.29d); screenshots go to SHOTS_32_29D (default
 *   test-artifacts/32-29d/);
 * - the Deployments page lists the deploy and its detail shows the build log;
 * - a server delete that keeps the server (a service couldn't be removed) keeps its reasons in
 *   the dialog until it is closed, and the page refreshes then (spec 32.29d).
 *
 *   bun test e2e/operations.e2e.ts --timeout=300000      (builds the console first)
 *   E2E_CONSOLE=dev bun test e2e/operations.e2e.ts ...   (uses the dev server)
 *
 * Needs the development PostgreSQL; uses ports 4200 and 4500 (E2E_CONTROL_PORT and
 * E2E_CONSOLE_PORT change them) and a database nz_m2d_ops_*.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const BUILD = "test-artifacts/m2d-build";
const SHOTS = process.env.SHOTS_32_28A ?? resolve(CONSOLE_ROOT, "test-artifacts", "32-28a");
const SHOTS_32_29D = process.env.SHOTS_32_29D ?? resolve(CONSOLE_ROOT, "test-artifacts", "32-29d");
/** What a member reads while a server they weren't given has no DNS record (spec 32.28c). */
const OTHER_SERVER_LABEL = "Waiting for another server's DNS record";
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const INSECURE_CONTEXT = `(() => {
  for (const [owner, name] of [[Crypto.prototype, "randomUUID"], [Crypto.prototype, "subtle"], [Navigator.prototype, "clipboard"]]) {
    try { delete owner[name]; } catch {}
  }
})();`;

let stack: Stack;
let server: FakeServer | undefined;
let api: ApiSession;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let base = "";
const problems: string[] = [];

function watch(target: Page): void {
  target.on("request", (request) => {
    const url = new URL(request.url());
    for (const name of ["password", "privateKey", "registry.password"]) {
      if (url.searchParams.has(name)) problems.push(`${name} in an address: ${url.pathname}`);
    }
  });
  target.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text())) {
      problems.push(`console error: ${message.text()}`);
    }
  });
}

async function toast(text: string | RegExp): Promise<string> {
  const match = page.locator(".nz-toast", { hasText: text }).last();
  await match.waitFor({ timeout: 20_000 });
  return ((await match.textContent()) ?? "").trim();
}

beforeAll(async () => {
  // Its own build folder, so another flow rebuilding dist/ can't swap files under this one.
  if (process.env.E2E_CONSOLE !== "dev") {
    await $`bun --bun astro build --outDir ${BUILD}`
      .cwd(CONSOLE_ROOT)
      .env({ ...process.env, ASTRO_TELEMETRY_DISABLED: "1" })
      .quiet();
  }
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    consoleEntry: `./${BUILD}/server/entry.mjs`,
    label: "ops",
    databasePrefix: "nz_m2d",
    controlPort: Number(process.env.E2E_CONTROL_PORT) || 4200,
    consolePort: Number(process.env.E2E_CONSOLE_PORT) || 4500,
    env: {
      NEARZERO_PLATFORM_DOMAIN: "apps.e2e.test",
      NEARZERO_PUBLIC_IP: "203.0.113.10",
      NEARZERO_DNS_RESOLVERS: "127.0.0.1:9",
    },
  });
  base = `${stack.consoleUrl}/acme/dashboard`;
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  // The project (its own flow is projects.e2e.ts) and a managed zone, so the wizard can add a
  // hostname without waiting for public DNS.
  await api.call("POST", "/projects", { name: "storefront" });
  await api.call("POST", "/domains/zones", {
    domain: "e2e-zone.test",
    adminEmail: "dns@e2e-zone.test",
  });
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(INSECURE_CONTEXT);
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: "dusk", url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  watch(page);
}, 400_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await stack?.stop();
});

/**
 * A server being set up can't be deleted (32.29b); setup of an unreachable address ends on its
 * own, so the delete waits for it rather than racing it.
 */
async function deleteAfterSetup(owner: ApiSession, serverId: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await owner.call("DELETE", `/servers/${serverId}`);
      return;
    } catch (error) {
      if (attempt >= 90 || !String(error).includes("is being set up")) throw error;
      await Bun.sleep(1_000);
    }
  }
}

describe("deploys, domains, servers and deployments, end to end", () => {
  let serviceUrl = "";
  let liveUrl = "";

  test("the console answers 0.1.x's /api/health with the version (R4-11)", async () => {
    const answer = await fetch(`${stack.consoleUrl}/api/health`);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ status: "ok", version: expect.any(String) });
  });

  test("an SSH key is generated and saved, then a server is added", async () => {
    await page.goto(`${base}/servers?tab=ssh-keys`);
    await page.locator("text=No SSH keys yet").first().waitFor();
    // The title follows the tab (spec 9.1).
    expect((await page.locator("h1.nz-title").textContent())?.trim()).toBe("SSH keys");
    expect(await page.title()).toMatch(/^SSH keys · /);
    await page
      .getByRole("navigation", { name: "Servers sections" })
      .getByRole("link", { name: "Servers", exact: true })
      .click();
    await page.waitForURL((url) => !url.search.includes("ssh-keys"));
    expect((await page.locator("h1.nz-title").textContent())?.trim()).toBe("Servers");
    expect(await page.title()).toMatch(/^Servers · /);
    await page.goto(`${base}/servers?tab=ssh-keys`);
    await page.getByRole("button", { name: "Add SSH key", exact: true }).first().click();
    const keyDialog = page.locator("#nz-ssh-key-add");
    await keyDialog.locator("#nz-ssh-name").fill("deploy");
    await keyDialog.getByRole("button", { name: "Generate ED25519 key" }).click();
    expect(await toast("SSH key generated")).toContain("SSH key generated");
    expect(await keyDialog.locator("#nz-ssh-public").inputValue()).toMatch(/^ssh-ed25519 /);
    const publicKey = await keyDialog.locator("#nz-ssh-public").inputValue();
    await keyDialog.getByRole("button", { name: "Add SSH key", exact: true }).click();
    await page.locator("[data-ssh-key]", { hasText: "deploy" }).waitFor({ timeout: 20_000 });
    // Edit shows the saved key's public half, with Copy and Download (R3-03).
    await page.getByRole("button", { name: "Actions for deploy" }).click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const editKey = page.locator("#nz-ssh-key-edit");
    await editKey.locator("#nz-ssh-edit-public").waitFor();
    expect(await editKey.locator("#nz-ssh-edit-public").inputValue()).toBe(publicKey);
    expect(await editKey.locator("text=Stored private keys cannot be displayed").count()).toBe(1);
    const download = page.waitForEvent("download");
    await editKey.getByRole("button", { name: "Download public key" }).click();
    expect((await download).suggestedFilename()).toBe("deploy.pub");
    await page.keyboard.press("Escape");

    await page.goto(`${base}/servers`);
    await page.getByRole("button", { name: "Add server", exact: true }).first().click();
    const serverDialog = page.locator("#nz-server-add");
    await serverDialog.locator("#nz-server-add-name").fill("prod-1");
    // No key chosen, no line to run; choosing one shows the line that puts it on the server
    // (spec 45.5), in full, with Copy.
    const authorize = serverDialog.locator("[data-server-authorize]");
    expect(await authorize.isVisible()).toBe(false);
    await serverDialog.locator("#nz-server-add-key").selectOption({ label: "deploy" });
    await authorize.waitFor();
    const line = (await authorize.locator("#nz-server-add-authorize").textContent()) ?? "";
    expect(line).toStartWith("mkdir -p ~/.ssh && chmod 700 ~/.ssh && ");
    // Coloured: the programs, the key as quoted text, the operators.
    expect(await authorize.locator(".nz-cmd-command").allTextContents()).toEqual([
      "mkdir",
      "chmod",
      "touch",
      "chmod",
      "grep",
      "printf",
    ]);
    expect(await authorize.locator(".nz-cmd-string").first().textContent()).toBe(
      `'${publicKey.trim()}'`,
    );
    expect(line).toContain(`grep -qxF '${publicKey.trim()}' ~/.ssh/authorized_keys || printf`);
    expect(await authorize.getByRole("button", { name: "Copy" }).getAttribute("data-copy")).toBe(
      line,
    );
    await serverDialog.locator("#nz-server-add-address").fill("https://203.0.113.50/");
    await serverDialog.locator("#nz-server-add-user").fill("ubuntu");
    await serverDialog.getByRole("button", { name: "Add server", exact: true }).click();
    // The API's own words, under the field (spec 9.2).
    await serverDialog
      .locator("text=Enter an IP address or hostname without a protocol, path, or port")
      .waitFor();
    await serverDialog.locator("#nz-server-add-address").fill("203.0.113.50");
    await serverDialog.getByRole("button", { name: "Add server", exact: true }).click();
    expect(await toast("Added prod-1")).toContain("Added prod-1");
    await page.locator("[data-server-card]", { hasText: "prod-1" }).waitFor({ timeout: 20_000 });
    // Creating opens server setup (the server setup milestone's dialog, or the join command).
    await page.locator("dialog[open]").first().waitFor({ timeout: 20_000 });
    await page.keyboard.press("Escape");
    // Edit takes a public IPv4 for servers reached by a hostname or a private address (R3-10).
    await page.getByRole("button", { name: "Actions for prod-1" }).click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const edit = page.locator("#nz-server-edit");
    await edit.locator("#nz-server-edit-public-ip").fill("10.0.0.9");
    await edit.getByRole("button", { name: "Update" }).click();
    await edit.locator("text=Use the server's public IPv4 address, or leave it blank").waitFor();
    await edit.locator("#nz-server-edit-public-ip").fill("93.184.215.60");
    await edit.getByRole("button", { name: "Update" }).click();
    await edit.waitFor({ state: "hidden", timeout: 20_000 });
    // The page reloads its cards after the dialog closes; on a busy machine that takes a moment.
    const card = async () =>
      JSON.parse(
        (await page
          .locator("[data-server-card]", { hasText: "prod-1" })
          .getAttribute("data-server")) ?? "{}",
      ) as { publicIPv4: string | null };
    for (let i = 0; i < 100 && (await card()).publicIPv4 !== "93.184.215.60"; i++)
      await page.waitForTimeout(200);
    expect((await card()).publicIPv4).toBe("93.184.215.60");
  }, 120_000);

  /**
   * A member with only the given capabilities and the SSH key "deploy" (a member sees only the
   * keys they were given, spec 32.13), signed in in a browser context of their own.
   */
  async function memberPage(email: string, capabilities: string[]) {
    const owner = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
    const added = await owner.call<{ member: { person: { id: string } } }>(
      "POST",
      "/workspace/members",
      { email, role: "member", password: "member-password-1" },
    );
    const { keys } = await owner.call<{ keys: { id: string; name: string }[] }>("GET", "/ssh-keys");
    await owner.call("PUT", `/workspace/members/${added.member.person.id}/access`, {
      capabilities,
      scope: { sshKeyIds: keys.filter((key) => key.name === "deploy").map((key) => key.id) },
    });
    const member = await ApiSession.signIn(stack.consoleUrl, email, "member-password-1");
    await member.call("POST", "/onboarding/name", { name: "Mia" }).catch(() => {});
    const own = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await own.addInitScript(INSECURE_CONTEXT);
    await own.addCookies([
      { name: "nz_session", value: member.sessionToken(), url: stack.consoleUrl },
      { name: "nz_theme", value: "dusk", url: stack.consoleUrl },
    ]);
    const target = await own.newPage();
    watch(target);
    return { context: own, page: target };
  }

  test("R3-03: a member who may only use SSH keys opens a key read-only, copies and downloads its public half", async () => {
    const { context: own, page: theirs } = await memberPage("keys@example.com", ["ssh-keys.use"]);
    try {
      await theirs.goto(`${base}/servers?tab=ssh-keys`);
      await theirs.locator("[data-ssh-key]", { hasText: "deploy" }).waitFor();
      // The menu shows its items a moment after the click (test-support/menus.ts).
      expect(await menuItems(theirs.getByRole("button", { name: "Actions for deploy" }))).toEqual([
        "View",
      ]);
      await theirs.getByRole("menuitem", { name: "View" }).click();
      const view = theirs.locator("#nz-ssh-key-view");
      await view.locator("#nz-ssh-view-public").waitFor();
      expect(await view.locator("#nz-ssh-view-public").inputValue()).toMatch(/^ssh-ed25519 /);
      expect(await view.locator("#nz-ssh-view-name").inputValue()).toBe("deploy");
      // No Save and no Delete: Copy, Download public key and Close only.
      expect(await view.getByRole("button", { name: "Save" }).count()).toBe(0);
      expect(await view.getByRole("button", { name: /Delete/ }).count()).toBe(0);
      await view.getByRole("button", { name: "Copy" }).click();
      expect(
        await theirs
          .locator(".nz-toast", { hasText: /Copied|copy/i })
          .last()
          .textContent(),
      ).toBeTruthy();
      const download = theirs.waitForEvent("download");
      await view.getByRole("button", { name: "Download public key" }).click();
      expect((await download).suggestedFilename()).toBe("deploy.pub");
    } finally {
      await own.close();
    }
  }, 120_000);

  test('G3-06: a member with only "Add and remove servers" chooses a saved key in Add server', async () => {
    const { context: own, page: theirs } = await memberPage("servers@example.com", [
      "servers.manage",
    ]);
    try {
      await theirs.goto(`${base}/servers`);
      await theirs.getByRole("button", { name: "Add server", exact: true }).first().click();
      const dialog = theirs.locator("#nz-server-add");
      await dialog.locator("#nz-server-add-name").fill("mia-1");
      expect(await dialog.locator("#nz-server-add-key option").allTextContents()).toContain(
        "deploy",
      );
      await dialog.locator("#nz-server-add-key").selectOption({ label: "deploy" });
      await dialog.locator("#nz-server-add-address").fill("203.0.113.77");
      await dialog.locator("#nz-server-add-user").fill("ubuntu");
      await dialog.getByRole("button", { name: "Add server", exact: true }).click();
      await theirs.locator("[data-server-card]", { hasText: "mia-1" }).waitFor({ timeout: 20_000 });
      // The keys tab stays for people who may use keys.
      expect(await theirs.getByRole("link", { name: "SSH keys" }).count()).toBe(0);
    } finally {
      await own.close();
      // Only prod-1 is left for the delete test below.
      const owner = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
      const listed = await owner.call<{ servers: { id: string; name: string }[] }>(
        "GET",
        "/servers",
      );
      for (const server of listed.servers.filter((item) => item.name === "mia-1"))
        await deleteAfterSetup(owner, server.id);
    }
  }, 240_000);

  test("a server without services is deleted from its card", async () => {
    await page.goto(`${base}/servers`);
    await page.getByRole("button", { name: "Actions for prod-1" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    const dialog = page.locator("#nz-server-delete");
    await dialog.locator("text=This will delete the server and all associated data.").waitFor();
    // It says first that Nearzero removes itself from the server (spec 32.28e).
    expect(await dialog.locator("[data-server-delete-removes]").textContent()).toBe(
      SERVER_DELETE_SENTENCE,
    );
    await dialog.getByRole("button", { name: "Delete server", exact: true }).click();
    expect(await toast("Server deleted")).toContain("Server deleted");
    // Every delete follows its removal; the result stays until the dialog is closed. The pretend
    // runner doesn't know server.uninstall, as a runner from before 1.1.0, and setup never signed
    // in to this server, so the result names the command to run there.
    const message = dialog.locator("[data-server-removal-message]");
    await message.filter({ hasText: "Server deleted. " }).waitFor({ timeout: 20_000 });
    expect(await message.textContent()).toBe(`Server deleted. ${unreachableRemovalNote("prod-1")}`);
    expect(await dialog.locator("[data-server-removal-kept]").isVisible()).toBe(false);
    expect(await dialog.locator("[data-server-delete-go]").isVisible()).toBe(false);
    await dialog.locator("[data-server-removal-close]").click();
    await page.locator("text=No servers yet").first().waitFor({ timeout: 20_000 });
  }, 60_000);

  test("Create & deploy follows the build to its address, and the service page shows Live at", async () => {
    // New services go on a server (spec 32.21): one that is ready, whose runner is the pretend
    // one. It comes after the Servers page's own checks above, which start and end empty.
    server = await addFakeServer(stack.controlUrl, api);
    await page.goto(`${base}/projects`);
    await page.locator(".nz-project-card", { hasText: "storefront" }).first().click();
    await page.waitForURL(/\/overview$/, { waitUntil: "commit" });
    await page.getByRole("button", { name: "Add new" }).click();
    await page.getByRole("menuitem", { name: "Application" }).click();
    await page.waitForURL(/\/new-application$/, { waitUntil: "commit" });
    await page.locator("[data-app-without-git]").waitFor();
    await page.locator("[data-app-without-git]").check();
    const form = page.locator("[data-app-image]");
    await form.locator('input[name="name"]').fill("web");
    await form.locator('input[name="settings.image"]').fill("nginx:alpine");
    await form.getByRole("button", { name: "Create & deploy" }).click();

    const panel = page.locator("[data-build-panel]");
    await panel.waitFor({ state: "visible", timeout: 20_000 });
    await panel
      .locator("[data-log-state]", { hasText: "Deployment complete" })
      .waitFor({ timeout: 90_000 });
    await panel.locator("[data-build-url]:not([hidden])").waitFor({ timeout: 20_000 });
    expect(await panel.locator("[data-build-message]").textContent()).toBe(
      "Deployment complete. It's live at:",
    );
    liveUrl = (await panel.locator("[data-build-url-text]").textContent()) ?? "";
    // The managed zone is every environment's default, so the app is named after itself in it
    // (spec 10.1), rather than a random label under the platform domain.
    expect(liveUrl).toBe("https://web.e2e-zone.test");
    const log = (await panel.locator("[data-log-lines]").textContent()) ?? "";
    expect(log).toContain("Initializing deployment (Nearzero");
    expect(log).toContain(`It's live at: ${liveUrl}`);

    await panel.getByRole("link", { name: "Open service" }).click();
    // In-app navigation: the address changes without a new document.
    await page.waitForURL(/\/services\/[^/]+$/, { waitUntil: "commit" });
    await page.locator(".nz-service-head").waitFor();
    serviceUrl = page.url();
    // On Overview the heading is the service's name (spec 42.1).
    expect((await page.locator("h1.nz-title--service").textContent())?.trim()).toBe("web");
    const banner = page.locator("[data-live-at]");
    await banner.waitFor({ state: "visible" });
    expect(await banner.locator("[data-live-at-url]").textContent()).toBe(liveUrl);
    await banner.getByRole("button", { name: "Dismiss" }).click();
    expect(await banner.isHidden()).toBe(true);

    // The Deployments list (spec 6.3), closed until it's opened (50.4), and its log dialog.
    await page.locator("details.nz-fold--rows > summary").click({ position: { x: 24, y: 10 } });
    const row = page.locator(".nz-deploy-row").first();
    expect(await row.locator(".nz-pill").textContent()).toBe("Active");
    await row.click();
    const dialog = page.locator("#nz-deployment-log");
    await dialog.locator(".nz-log-line", { hasText: "Deployment complete" }).waitFor();
    await dialog.locator(".nz-dialog-foot").getByRole("button", { name: "Close" }).click();

    // The banner shows once: not again after a reload.
    await page.reload();
    expect(await page.locator("[data-live-at]").isHidden()).toBe(true);
  }, 180_000);

  test("the terminal opens through the console's WebSocket bridge", async () => {
    await page.goto(serviceUrl);
    await page.locator(".nz-head-menu").click();
    await page.getByRole("menuitem", { name: "Terminal" }).click();
    const terminal = page.locator("#nz-terminal");
    await terminal
      .locator("[data-terminal-container] option")
      .first()
      .waitFor({ state: "attached" });
    await terminal.getByRole("button", { name: "Connect" }).click();
    // The pretend runner's shell ends at once: the exit frame came back through the bridge.
    await terminal
      .locator("[data-terminal-status]", { hasText: "The shell ended" })
      .waitFor({ timeout: 20_000 });
    await terminal.getByRole("button", { name: "Close" }).click();
    // Closed at once; it fades out over 120ms (spec 21.7).
    expect(await terminal.evaluate((dialog: HTMLDialogElement) => dialog.open)).toBe(false);
    await terminal.waitFor({ state: "hidden", timeout: 2_000 });
  }, 60_000);

  test("a terminal opens on the console's HTTPS address, as the router sends it, and not from another site", async () => {
    // Traefik says "wss" for a WebSocket, and Chrome sends its Origin without Sec-Fetch-Site.
    const opens = (origin: string) =>
      new Promise<boolean>((settle) => {
        const socket = new WebSocket(
          `${stack.consoleUrl.replace("http:", "ws:")}/api/v1/services/none/terminal?container=c`,
          {
            headers: {
              host: "console.example.com",
              origin,
              "x-forwarded-proto": "wss",
              cookie: `nz_session=${api.sessionToken()}`,
            },
          } as unknown as string[],
        );
        socket.addEventListener("open", () => {
          settle(true);
          socket.close();
        });
        socket.addEventListener("close", () => settle(false));
        socket.addEventListener("error", () => settle(false));
      });
    expect(await opens("https://console.example.com")).toBe(true);
    expect(await opens("https://app.example.com")).toBe(false);
  }, 30_000);

  test("runtime logs are readable: the app's colours, a short time, error lines marked, no codes (spec 32.32)", async () => {
    const ESC = "\u001b";
    const stamp = "2026-12-11T08:12:27.731682563Z";
    const lines = [
      `${stamp} ${ESC}[0mGET /api/admin_will/tracks ${ESC}[32m200${ESC}[0m 3.035 ms - 8441${ESC}[0m`,
      `${stamp} ${ESC}[0mGET /api/our-work-subtopics ${ESC}[33m404${ESC}[0m 0.159 ms - 161${ESC}[0m`,
      `${stamp} ${ESC}[31m[auth][error]${ESC}[0m MissingSecret: Please define a \`secret\`.`,
      `${stamp} Downloading 10%\rDownloading 100%`,
    ];
    const runner = server?.runner;
    if (!runner) throw new Error("The deploy test adds the server first.");
    runner.extraHandlers.set("container.logs", async (_params, write) => {
      write(`${lines.join("\n")}\n`);
      return {};
    });
    const shots = resolve(CONSOLE_ROOT, "test-artifacts", "32-32");
    await mkdir(shots, { recursive: true });
    try {
      for (const theme of ["light", "dark"] as const) {
        for (const width of [375, 1280]) {
          const themed = await browser.newContext({ viewport: { width, height: 900 } });
          await themed.addInitScript(INSECURE_CONTEXT);
          await themed.addCookies([
            { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
            { name: "nz_theme", value: theme, url: stack.consoleUrl },
          ]);
          const view = await themed.newPage();
          watch(view);
          await view.goto(`${serviceUrl}/logs`);
          const box = view.locator("[data-runtime-logs] [data-logs-lines]");
          await box
            .locator(".nz-log-line", { hasText: "Downloading" })
            .waitFor({ timeout: 20_000 });
          const text = (await box.textContent()) ?? "";
          expect(text).not.toContain("[0m");
          expect(text).not.toContain("[32m");
          expect(text).not.toContain(ESC);
          expect(text).not.toContain(stamp);
          expect(text).not.toContain("Downloading 10%");
          expect(await box.locator(".nz-ansi-fg-2").first().textContent()).toBe("200");
          expect(await box.locator(".nz-ansi-fg-3").first().textContent()).toBe("404");
          const time = box.locator(".nz-log-time").first();
          expect(await time.getAttribute("title")).toBe(stamp);
          expect(await time.textContent()).toMatch(
            /^(?:[A-Z][a-z]{2} \d{1,2} )?\d{2}:\d{2}:\d{2}$/,
          );
          expect(await box.locator('.nz-log-line[data-level="error"]').textContent()).toContain(
            "MissingSecret",
          );
          // The app's colours read on the box: the 200 isn't the box's own text colour.
          const [green, plain] = await box.evaluate((node) => [
            getComputedStyle(node.querySelector(".nz-ansi-fg-2") as Element).color,
            getComputedStyle(node).color,
          ]);
          expect(green).not.toBe(plain);
          await box.scrollIntoViewIfNeeded();
          await view.screenshot({ path: resolve(shots, `runtime-logs-${theme}-${width}.png`) });
          await themed.close();
        }
      }
    } finally {
      runner.extraHandlers.delete("container.logs");
    }
  }, 120_000);

  test("structured JSON log lines read as tidy rows that open to every field (spec 38)", async () => {
    const stamp = (second: number) =>
      `2026-12-15T05:30:${String(second).padStart(2, "0")}.836412345Z`;
    const request = (second: number, url: string, status: number, ms: number, msg: string) =>
      `${stamp(second)} ${JSON.stringify({
        level: 30,
        time: stamp(second).replace(/\d{6}Z$/, "Z"),
        service: "shop-api",
        name: "shop-api",
        req: { id: `0735486b-898e-427d-b8be-b92f3e9cb0${second}`, method: "GET", url },
        res: { statusCode: status },
        responseTime: ms,
        msg,
      })}`;
    // Enough plain lines first that the box scrolls, for "Jump to latest".
    const starting = Array.from(
      { length: 40 },
      (_, index) => `${stamp(0)} Starting worker ${index + 1}`,
    );
    const lines = [
      ...starting,
      `${stamp(1)} ${JSON.stringify({ level: 30, time: 1765776601000, msg: "Server listening", port: 4000 })}`,
      request(18, "/api/threads/6b203c4c5ac943a73573f229/messages", 200, 992, "request completed"),
      request(19, "/api/projects", 304, 445, "request completed"),
      request(20, "/api/checkout", 502, 31, "request completed"),
      request(39, "/api/events", 200, 22244, "request aborted"),
      `${stamp(40)} ${JSON.stringify({ level: 40, msg: "Slow query", table: "threads", ms: 1250 })}`,
      `${stamp(41)} ${JSON.stringify({ level: 50, err: { type: "TypeError", message: "Cannot read properties of undefined (reading 'id')", stack: "TypeError: Cannot read properties of undefined (reading 'id')\n    at handler (/app/src/threads.ts:42:17)" }, msg: "Request failed" })}`,
      `${stamp(42)} Plain text stays as it was`,
    ];
    const runner = server?.runner;
    if (!runner) throw new Error("The deploy test adds the server first.");
    runner.extraHandlers.set("container.logs", async (_params, write) => {
      write(`${lines.join("\n")}\n`);
      return {};
    });
    const shots = resolve(CONSOLE_ROOT, "test-artifacts", "38");
    await mkdir(shots, { recursive: true });
    try {
      for (const theme of ["light", "dark", "dusk"] as const) {
        for (const width of [375, 1280]) {
          const themed = await browser.newContext({ viewport: { width, height: 900 } });
          await themed.addInitScript(INSECURE_CONTEXT);
          await themed.addCookies([
            { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
            { name: "nz_theme", value: theme, url: stack.consoleUrl },
          ]);
          const view = await themed.newPage();
          watch(view);
          await view.goto(`${serviceUrl}/logs`);
          const box = view.locator("[data-runtime-logs] [data-logs-lines]");
          await box
            .locator(".nz-log-line", { hasText: "Plain text stays" })
            .waitFor({ timeout: 20_000 });
          const rows = box.locator(".nz-log-entry");
          expect(await rows.count()).toBe(7);
          const summaries = (await box.locator(".nz-log-entry > summary").allTextContents()).map(
            (text) => text.replace(/\s+/g, " ").trim(),
          );
          // No raw JSON on any row: the level, the request and the message, in words.
          for (const summary of summaries) expect(summary).not.toContain('{"');
          expect(summaries[0]).toMatch(/INFO Server listening port=4000$/);
          expect(summaries[2]).toMatch(/INFO GET \/api\/projects 304 445 ms request completed$/);
          expect(summaries[4]).toMatch(/INFO GET \/api\/events 200 22\.2 s request aborted$/);
          expect(summaries[5]).toMatch(/WARN Slow query table=threads ms=1250$/);
          expect(summaries[6]).toContain("ERROR Request failed TypeError: Cannot read properties");
          // The app's name and each request's id stay off the line.
          expect(summaries.join(" ")).not.toContain("shop-api");
          expect(summaries.join(" ")).not.toContain("0735486b");
          // Statuses in the request log's colours; the 502 and the error are marked.
          expect(
            await rows.nth(3).locator(".nz-log-status").getAttribute("data-status-class"),
          ).toBe("5xx");
          expect(await rows.nth(5).getAttribute("data-level")).toBe("warn");
          expect(await rows.nth(6).getAttribute("data-level")).toBe("error");
          const [ok, fail, plain] = await box.evaluate((node) => [
            getComputedStyle(node.querySelector('[data-status-class="2xx"]') as Element).color,
            getComputedStyle(node.querySelector('[data-status-class="5xx"]') as Element).color,
            getComputedStyle(node).color,
          ]);
          expect(ok).not.toBe(plain);
          expect(fail).not.toBe(ok);
          // A plain line is drawn as before.
          expect(await box.locator("div.nz-log-line", { hasText: "Plain text" }).count()).toBe(1);
          // The toolbar (spec 38.3): Show, the level counts, the live dot, icon buttons.
          const panel = view.locator("[data-runtime-logs]");
          expect(await panel.locator("[data-logs-show] option:checked").textContent()).toBe(
            "Last 100 lines",
          );
          expect(await panel.locator('[data-logs-count="error"]').textContent()).toBe("1");
          expect(await panel.locator('[data-logs-count="warn"]').textContent()).toBe("1");
          expect(["live", "ended"]).toContain(
            (await panel.locator("[data-logs-live]").getAttribute("data-state")) ?? "",
          );
          expect(await panel.locator("[data-logs-copy]").getAttribute("aria-label")).toBe(
            "Copy the log",
          );
          const shown = () =>
            box.evaluate(
              (node) =>
                [...node.children].filter((child) => getComputedStyle(child).display !== "none")
                  .length,
            );
          const total = await shown();
          // Errors shows only the error line; Warnings only the warning; All everything again.
          await panel.locator("label.nz-segment", { hasText: "Errors" }).click();
          expect(await shown()).toBe(1);
          expect(await box.locator(".nz-log-entry[data-level='error']").isVisible()).toBe(true);
          if (theme === "light" && width === 1280) {
            await view.screenshot({
              path: resolve(shots, "structured-logs-errors-light-1280.png"),
            });
          }
          await panel.locator("label.nz-segment", { hasText: "Warnings" }).click();
          expect(await shown()).toBe(1);
          await panel.locator("label.nz-segment", { hasText: /^\s*All\s*$/ }).click();
          expect(await shown()).toBe(total);
          // Scrolled up, "Jump to latest" shows; it takes the box back down and goes.
          const latest = panel.locator("[data-logs-latest]");
          expect(await latest.isHidden()).toBe(true);
          await box.evaluate((node) => {
            node.scrollTop = 0;
          });
          await latest.waitFor({ state: "visible" });
          expect(await latest.textContent()).toBe("Jump to latest");
          await latest.click();
          await latest.waitFor({ state: "hidden" });
          expect(
            await box.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight),
          ).toBeLessThan(24);
          // Clicking a row lists every field, the request's id and the error's stack included.
          await rows.nth(1).locator("summary").click();
          const fields = rows.nth(1).locator(".nz-log-fields");
          await fields.waitFor();
          if (width === 1280) {
            // Arranged in columns: a plain line's text, a row's text and its fields all start at
            // the same place, past the time and the level.
            const [plainX, rowX, fieldsX, levelX, timeRight] = await box.evaluate((node) => {
              const textLeft = (element: Element) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                return range.getClientRects()[0]?.left ?? Number.NaN;
              };
              const plain = [...node.querySelectorAll("div.nz-log-line--timed")].find((row) =>
                row.textContent?.includes("Plain text"),
              );
              const opened = node.querySelector(".nz-log-entry[open]") as Element;
              return [
                textLeft(plain?.querySelector(".nz-log-msg") as Element),
                textLeft(opened.querySelector(".nz-log-entry-msg") as Element),
                (opened.querySelector(".nz-log-fields") as Element).getBoundingClientRect().left,
                (opened.querySelector(".nz-log-lvl") as Element).getBoundingClientRect().left,
                (opened.querySelector(".nz-log-time") as Element).getBoundingClientRect().right,
              ];
            });
            expect(Math.abs(plainX - rowX)).toBeLessThan(1.5);
            expect(Math.abs(fieldsX - rowX)).toBeLessThan(1.5);
            expect(levelX).toBeGreaterThan(timeRight);
            expect(rowX).toBeGreaterThan(levelX);
          }
          expect(await fields.textContent()).toContain("req.id");
          expect(await fields.textContent()).toContain("0735486b-898e-427d-b8be-b92f3e9cb018");
          await rows.nth(6).locator("summary").press("Enter");
          expect(await rows.nth(6).locator(".nz-log-fields").textContent()).toContain(
            "at handler (/app/src/threads.ts:42:17)",
          );
          await box.scrollIntoViewIfNeeded();
          await view.screenshot({ path: resolve(shots, `structured-logs-${theme}-${width}.png`) });
          await themed.close();
        }
      }
    } finally {
      runner.extraHandlers.delete("container.logs");
    }
  }, 180_000);

  test("Domains → Hostnames switches between custom domains and automatic hostnames in place (spec 32.26)", async () => {
    // web.e2e-zone.test is in the workspace's own zone; no app has an automatic hostname, since
    // the zone was every environment's default before web was deployed.
    await page.goto(`${base}/domains`);
    const switcher = page.locator("[data-hostname-views]");
    await switcher.waitFor();
    const tab = (name: RegExp) => switcher.getByRole("tab", { name });
    const custom = page.locator('[data-hostname-part="custom"]');
    const automatic = page.locator('[data-hostname-part="automatic"]');
    // With a custom domain and nothing in the address, Custom domains opens; each part shows its
    // total.
    expect(new URL(page.url()).searchParams.get("view")).toBeNull();
    expect(
      (await switcher.locator('[role="tab"]').allTextContents()).map((text) =>
        text.replace(/\s+/g, " ").trim(),
      ),
    ).toEqual(["Custom domains 1", "Automatic hostnames 0"]);
    expect(await tab(/Custom domains/).getAttribute("aria-selected")).toBe("true");
    expect(await tab(/Custom domains/).getAttribute("aria-controls")).toBe(
      await custom.getAttribute("id"),
    );
    expect(await custom.isVisible()).toBe(true);
    expect(await automatic.isHidden()).toBe(true);
    // Where its DNS is managed is in the row's ⓘ beside Details (spec 21.14).
    expect(
      await custom
        .locator("[data-hostname-row]")
        .first()
        .locator(".nz-hn-more [data-infotip-bubble]")
        .textContent(),
    ).toContain("Managed atNearzero DNS · e2e-zone.test");
    // The card isn't above the tabs any more: it is the Automatic part's.
    expect(await page.locator("[data-automatic-card]").count()).toBe(1);
    expect(await automatic.locator("[data-automatic-card]").count()).toBe(1);

    // Switching happens in place: no load, the address keeps the choice, the highlight slides.
    await page.evaluate(() => {
      (window as unknown as { __domains: number }).__domains = 1;
    });
    // Clicked from inside the page, so the motion is read while it runs: the highlight slides
    // over 180ms and the new part rises in over 180ms, while the old one is already gone, so the
    // two parts never show together.
    expect(
      await switcher.evaluate(async (list) => {
        (list.querySelector('[data-segment="automatic"]') as HTMLElement).click();
        await Promise.resolve();
        const glider = list.querySelector(".nz-tab-glider");
        const entering = document.querySelector('[data-hostname-part="automatic"]');
        const leaving = document.querySelector<HTMLElement>('[data-hostname-part="custom"]');
        return [
          glider ? getComputedStyle(glider).transitionDuration : "no glider",
          entering ? getComputedStyle(entering).animationDuration : "missing",
          leaving ? (leaving.hidden ? "hidden" : "still shown") : "missing",
        ];
      }),
    ).toEqual(["0.18s", "0.18s", "hidden"]);
    await page.waitForURL(/[?&]view=automatic/);
    await custom.waitFor({ state: "hidden" });
    expect(await automatic.isVisible()).toBe(true);
    expect(await automatic.locator("[data-automatic-card]").isVisible()).toBe(true);
    expect((await automatic.locator("[data-part-empty]").textContent())?.trim()).toBe(
      "No app has an automatic hostname yet.",
    );
    expect(await page.evaluate(() => (window as unknown as { __domains?: number }).__domains)).toBe(
      1,
    );
    // The card's own buttons still work here: "DNS record" opens the host's record.
    const host = automatic.locator("[data-auto-row]").first();
    if (await host.locator("[data-address-toggle]").isVisible()) {
      await host.locator("[data-address-toggle]").click();
      await host.locator(".nz-address-record").waitFor();
    }

    // Arrow keys move and choose.
    await tab(/Automatic hostnames/).focus();
    await page.keyboard.press("ArrowLeft");
    expect(await tab(/Custom domains/).getAttribute("aria-selected")).toBe("true");
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toMatch(
      /^Custom domains/,
    );
    await page.waitForURL(/[?&]view=custom/);
    await automatic.waitFor({ state: "hidden" });
    await page.keyboard.press("End");
    await page.waitForURL(/[?&]view=automatic/);

    // Search narrows the part shown and keeps it; the counts stay the parts' totals.
    await page.locator('[data-filter-form] input[name="q"]').fill("nothing-matches");
    await page.waitForURL(/q=nothing-matches/);
    await switcher.waitFor();
    expect(new URL(page.url()).searchParams.get("view")).toBe("automatic");
    expect(await tab(/Automatic hostnames/).getAttribute("aria-selected")).toBe("true");
    await tab(/Custom domains/).click();
    await custom.locator("text=No hostnames match").waitFor();
    expect(await custom.locator("[data-hostname-row]").count()).toBe(0);
    expect(await tab(/Custom domains/).textContent()).toContain("1");

    // A reload, or the address shared, opens the part it names.
    await page.goto(`${base}/domains?view=automatic`);
    await switcher.waitFor();
    expect(await tab(/Automatic hostnames/).getAttribute("aria-selected")).toBe("true");
    expect(await automatic.isVisible()).toBe(true);
    expect(await custom.isHidden()).toBe(true);

    // Under reduced motion nothing moves: the parts just swap.
    const still = await context.newPage();
    watch(still);
    await still.emulateMedia({ reducedMotion: "reduce" });
    await still.goto(`${base}/domains`);
    await still.locator("[data-hostname-views]").waitFor();
    await still.getByRole("tab", { name: /Automatic hostnames/ }).click();
    expect(
      await still.evaluate(() =>
        document
          .getAnimations()
          .filter(
            (animation) =>
              animation.playState === "running" &&
              animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY,
          )
          .map((animation) => (animation as CSSAnimation).animationName ?? "transition"),
      ),
    ).toEqual([]);
    expect(await still.locator('[data-hostname-part="automatic"]').isVisible()).toBe(true);
    expect(await still.locator('[data-hostname-part="custom"]').isHidden()).toBe(true);
    await still.close();
  }, 120_000);

  test("a hostname is added through the Add domain wizard", async () => {
    // From the Automatic part: the new custom domain brings the page back on Custom domains.
    await page.goto(`${base}/domains?view=automatic`);
    await page.locator("[data-automatic-card]").waitFor();
    await page.getByRole("button", { name: "Add domain", exact: true }).first().click();
    const wizard = page.locator("#nz-domain-wizard");
    await wizard.locator("[data-wizard-host]").fill("http://shop.e2e-zone.test");
    await wizard.getByRole("button", { name: "Next" }).click();
    await wizard.locator("text=Leave out http:// or https://.").waitFor();
    await wizard.locator("[data-wizard-host]").fill("shop.e2e-zone.test");
    await wizard.getByRole("button", { name: "Next" }).click();
    await wizard.locator('[data-wizard-step="service"]:not([hidden])').waitFor();
    await wizard
      .locator('[data-pick="service"] option', { hasText: "web" })
      .waitFor({ state: "attached" });
    await wizard.getByRole("button", { name: "Next" }).click();
    await wizard.locator('[data-wizard-step="dns"]:not([hidden])').waitFor();
    await wizard.locator("[data-wizard-managed]:not([hidden])").waitFor();
    const add = wizard.locator("[data-wizard-add]");
    await expect(add.isDisabled()).resolves.toBe(false);
    await add.click();
    await wizard.locator('[data-wizard-step="https"]:not([hidden])').waitFor({ timeout: 30_000 });
    expect(await toast("Added shop.e2e-zone.test")).toContain("Added shop.e2e-zone.test");
    await wizard.locator("[data-wizard-done]").click();
    await page
      .locator('[data-hostname-part="custom"] [data-hostname-row] a', {
        hasText: "shop.e2e-zone.test",
      })
      .first()
      .waitFor();
    expect(new URL(page.url()).searchParams.get("view")).toBe("custom");
    expect(
      await page
        .locator('[data-hostname-views] [role="tab"][aria-selected="true"]')
        .textContent()
        .then((text) => text?.replace(/\s+/g, " ").trim()),
    ).toBe("Custom domains 2");
  }, 120_000);

  test("App Settings → Domains: the Hostnames block runs the card's width, left-aligned (B3-05)", async () => {
    await page.goto(`${serviceUrl}/settings`);
    await page.locator(".nz-fold-row--block").first().waitFor({ state: "attached" });
    // On the other tabs it is the tab's name, as the browser tab's title has it (spec 42.1).
    expect((await page.locator("h1.nz-title--service").textContent())?.trim()).toBe("Settings");
    expect(await page.title()).toMatch(/^Settings · web · /);
    const edges = await page.evaluate(() => {
      for (const fold of document.querySelectorAll("details")) fold.open = true;
      const rect = (element: Element | null) => {
        if (!element) throw new Error("A Domains row isn't on the page.");
        const { left, right } = element.getBoundingClientRect();
        return { left: Math.round(left), right: Math.round(right) };
      };
      const block = document.querySelector(".nz-fold-row--block");
      const rows = block?.closest(".nz-fold-rows") ?? block?.parentElement ?? null;
      const sibling = [...(rows?.children ?? [])].find(
        (row) => row.classList.contains("nz-fold-row") && row !== block,
      );
      return {
        block: rect(block),
        head: rect(block?.querySelector(".nz-fold-row-head") ?? null),
        sibling: rect(sibling ?? null),
      };
    });
    expect(edges.block).toEqual(edges.sibling);
    expect(edges.head).toEqual(edges.sibling);
  }, 60_000);

  test("the hostname table never scrolls sideways at 1280, 1024, 768 and 375px (spec 32.28a)", async () => {
    // A service with a long name, and a long hostname in the managed zone connected to it, whose
    // DNS note is long too ("Nearzero DNS has the record in e2e-zone.test. If it doesn't
    // resolve yet, …").
    const { projects } = await api.call<{ projects: { id: string; name: string }[] }>(
      "GET",
      "/projects",
    );
    const storefront = projects.find((item) => item.name === "storefront");
    const { environments } = await api.call<{ environments: { id: string }[] }>(
      "GET",
      `/projects/${storefront?.id}/environments`,
    );
    const name = "storefront-checkout-and-payments-gateway-for-the-european-customers";
    const host = "customer-checkout-and-payments-gateway-eu-west-1-production.e2e-zone.test";
    const created = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${environments[0]?.id}/services`,
      {
        serverId: server?.id,
        kind: "application",
        name,
        settings: { image: "nginx:alpine", servicePort: 80 },
      },
    );
    const added = await api.call<{ hostname: { id: string } }>("POST", "/domains/hostnames", {
      hostname: host,
      connect: { serviceId: created.service.id, port: 80 },
      dns: "managed",
    });
    await mkdir(SHOTS, { recursive: true });
    const found: string[] = [];
    try {
      for (const width of [1280, 1024, 768, 375]) {
        for (const theme of ["light", "dark"]) {
          const own = await browser.newContext({
            viewport: { width, height: 900 },
            deviceScaleFactor: 1,
            isMobile: width < 640,
            hasTouch: width < 640,
          });
          await own.addInitScript(INSECURE_CONTEXT);
          await own.addCookies([
            { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
            { name: "nz_theme", value: theme, url: stack.consoleUrl },
          ]);
          const target = await own.newPage();
          watch(target);
          try {
            await target.goto(`${base}/domains?view=custom`);
            const row = target.locator(`[data-hostname-row="${added.hostname.id}"]`);
            await row.waitFor();
            const label = `${theme} ${width}px`;
            const measured = await target.evaluate((id) => {
              const shown = (element: Element) => {
                const rect = element.getBoundingClientRect();
                return rect.width > 1 && rect.height > 1 && element.checkVisibility();
              };
              const box = (element: Element | null) => {
                const rect = element?.getBoundingClientRect();
                return rect
                  ? {
                      left: Math.round(rect.left),
                      right: Math.round(rect.right),
                      top: Math.round(rect.top),
                      bottom: Math.round(rect.bottom),
                    }
                  : null;
              };
              const wrap = document.querySelector<HTMLElement>(
                '[data-hostname-part="custom"] .nz-hostnames-table',
              );
              const row = document.querySelector(`[data-hostname-row="${id}"]`);
              const cell = (key: string) => row?.querySelector(`[data-hostname-cell="${key}"]`);
              const link = row?.querySelector<HTMLElement>('[data-hostname-cell="hostname"] a');
              // The DNS note is in the row's ⓘ beside Details (spec 21.14), whole.
              const fact = (label: string) =>
                [...(row?.querySelectorAll<HTMLElement>(".nz-hn-more .nz-infotip-fact") ?? [])]
                  .find((item) => item.querySelector(".nz-infotip-label")?.textContent === label)
                  ?.querySelector(".nz-infotip-value")?.textContent ?? null;
              const note = fact("DNS");
              const service = row?.querySelector<HTMLElement>('[data-hostname-cell="service"] a');
              return {
                scroll: wrap ? { width: wrap.scrollWidth, client: wrap.clientWidth } : null,
                page: document.documentElement.scrollWidth - window.innerWidth,
                wrap: box(wrap),
                cells: Object.fromEntries(
                  ["hostname", "service", "dns", "https", "actions"].map((key) => [
                    key,
                    box(cell(key) ?? null),
                  ]),
                ),
                // The headers as they show: a visually hidden one (or part of one) is left out.
                headers: Array.from(wrap?.querySelectorAll<HTMLElement>("thead th") ?? [])
                  .filter(shown)
                  .map((th) =>
                    (th.children.length > 0 ? Array.from(th.children).filter(shown) : [th])
                      .map((part) => (part.textContent ?? "").trim())
                      .join(" "),
                  ),
                link: link
                  ? {
                      cut: link.scrollWidth > link.clientWidth,
                      ellipsis: getComputedStyle(link).textOverflow === "ellipsis",
                      title: link.title,
                    }
                  : null,
                service: service
                  ? { cut: service.scrollWidth > service.clientWidth, title: service.title }
                  : null,
                note: note ? { length: note.length } : null,
                managedAt: fact("Managed at"),
                // No line of the row repeats it.
                inRow: row?.querySelectorAll(".nz-hn-note").length ?? -1,
              };
            }, added.hostname.id);
            // The table's box never scrolls sideways, and neither does the page.
            if (!measured.scroll || measured.scroll.width > measured.scroll.client)
              found.push(
                `${label}: the table scrolls sideways (${JSON.stringify(measured.scroll)})`,
              );
            if (measured.page > 0) found.push(`${label}: the page scrolls by ${measured.page}px`);
            // Every cell of the row is inside the table's box: nothing is dropped off its edge.
            const { wrap, cells } = measured;
            for (const [key, cell] of Object.entries(cells)) {
              if (!cell || !wrap || cell.left < wrap.left || cell.right > wrap.right)
                found.push(
                  `${label}: the ${key} cell is outside the table (${JSON.stringify(cell)})`,
                );
            }
            // The long names are cut with an ellipsis, whole in their title; the note is whole in
            // the row's ⓘ, with where the DNS is managed.
            if (!measured.link?.cut || !measured.link.ellipsis || measured.link.title !== host)
              found.push(
                `${label}: the hostname isn't cut with its title (${JSON.stringify(measured.link)})`,
              );
            if (!measured.service?.cut || measured.service.title !== name)
              found.push(
                `${label}: the service isn't cut with its title (${JSON.stringify(measured.service)})`,
              );
            if (!measured.note || measured.note.length < 100 || measured.inRow !== 0)
              found.push(
                `${label}: the DNS note isn't whole in the ⓘ (${JSON.stringify(measured.note)}, ${measured.inRow} in the row)`,
              );
            if (!measured.managedAt)
              found.push(`${label}: the ⓘ doesn't say where the DNS is managed`);
            // Each width's layout.
            const dns = cells.dns;
            const https = cells.https;
            const hostname = cells.hostname;
            const service = cells.service;
            const actions = cells.actions;
            if (!dns || !https || !hostname || !service || !actions) continue;
            if (width >= 1280) {
              expect(measured.headers).toEqual(["Hostname", "Service", "DNS", "HTTPS", "Actions"]);
              if (!(dns.right <= https.left && dns.top === https.top))
                found.push(`${label}: DNS and HTTPS aren't side by side`);
            } else if (width >= 640) {
              // DNS and HTTPS share one column, headed "Status", one under the other.
              expect(measured.headers).toEqual(["Hostname", "Service", "Status", "Actions"]);
              if (!(dns.left === https.left && dns.bottom <= https.top))
                found.push(`${label}: DNS isn't over HTTPS in one column`);
            } else {
              // The hostname, the service under it, then DNS and HTTPS side by side on one line
              // (spec 21.14); actions at the row's end.
              if (
                !(
                  hostname.bottom <= service.top &&
                  service.bottom <= dns.top &&
                  dns.right <= https.left &&
                  Math.abs(dns.top + dns.bottom - (https.top + https.bottom)) / 2 <= 4 &&
                  actions.left >= hostname.right &&
                  actions.top < hostname.bottom
                )
              )
                found.push(`${label}: the row doesn't stack (${JSON.stringify(cells)})`);
            }
            // At every width the cells keep their own column headers for screen readers, and the
            // labels on screen ("DNS", "HTTPS") are hidden from them.
            const table = target.locator('[data-hostname-part="custom"] .nz-hostnames-table');
            for (const header of ["Hostname", "Service", "DNS", "HTTPS", "Actions"]) {
              if (
                (await table.getByRole("columnheader", { name: header, exact: true }).count()) !== 1
              )
                found.push(`${label}: no "${header}" column header for screen readers`);
            }
            expect(await table.getByRole("columnheader", { name: "Status" }).count()).toBe(0);
            expect(await row.getByRole("cell").count()).toBe(5);
            expect(
              await row
                .locator(".nz-hn-state-label")
                .evaluateAll((labels) => labels.map((item) => item.getAttribute("aria-hidden"))),
            ).toEqual(["true", "true"]);
            await target.screenshot({
              path: join(SHOTS, `domains-hostnames-${width}-${theme}.png`),
              fullPage: true,
            });
          } finally {
            await own.close();
          }
        }
      }

      // Keyboard focus shows a cut hostname whole: it wraps while its cell has focus.
      await page.goto(`${base}/domains?view=custom`);
      const link = page.locator(
        `[data-hostname-row="${added.hostname.id}"] [data-hostname-cell="hostname"] a.nz-text-link`,
      );
      await link.waitFor();
      expect(await link.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
        true,
      );
      await link.focus();
      expect(
        await link.evaluate(
          (element) =>
            element.matches(":focus-visible") && element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true);
    } finally {
      await api.call("DELETE", `/domains/hostnames/${added.hostname.id}`).catch(() => null);
      await api
        .call("POST", `/services/${created.service.id}/delete`, {
          confirm: name,
          alsoDeleteCopyIds: [],
        })
        .catch(() => null);
    }
    expect(found).toEqual([]);
  }, 240_000);

  test("a long hostname state fits its column at 1280, 1024, 768 and 375px (spec 32.29d)", async () => {
    // A project whose environment gives apps hostnames under the platform domain, so its app's
    // hostname sits under the server's wildcard record; Mia is given the app but not its server.
    const project = await api.call<{ project: { id: string }; environmentId: string }>(
      "POST",
      "/projects",
      { name: "hidden-server" },
    );
    await api.call("PUT", `/domains/defaults/${project.environmentId}`, { source: "platform" });
    const created = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${project.environmentId}/services`,
      {
        serverId: server?.id,
        kind: "application",
        name: "quiet",
        settings: { image: "nginx:alpine", servicePort: 80 },
      },
    );
    const generated = await api.call<{ hostname: { id: string; hostname: string } }>(
      "POST",
      `/services/${created.service.id}/hostnames/generate`,
      { path: "/" },
    );
    const added = await api.call<{ member: { person: { id: string } } }>(
      "POST",
      "/workspace/members",
      { email: "mia@example.com", role: "member", password: "member-password-1" },
    );
    await api.call("PUT", `/workspace/members/${added.member.person.id}/access`, {
      capabilities: [],
      scope: { serviceIds: [created.service.id] },
    });
    const mia = await ApiSession.signIn(stack.consoleUrl, "mia@example.com", "member-password-1");
    await mia.call("POST", "/onboarding/name", { name: "Mia" }).catch(() => {});
    // Not checked yet reads the same as no record; the test resolver answers nothing, so the
    // stored check is cleared before each look.
    const db = new SQL(stack.env.DATABASE_URL as string);
    const unchecked = () =>
      db`update hostname set dns = null, dns_checked_at = null where id = ${generated.hostname.id}`;
    await mkdir(SHOTS_32_29D, { recursive: true });
    const found: string[] = [];
    try {
      for (const width of [1280, 1024, 768, 375]) {
        for (const theme of ["light", "dark"]) {
          const own = await browser.newContext({
            viewport: { width, height: 900 },
            deviceScaleFactor: 1,
            isMobile: width < 640,
            hasTouch: width < 640,
          });
          await own.addInitScript(INSECURE_CONTEXT);
          await own.addCookies([
            { name: "nz_session", value: mia.sessionToken(), url: stack.consoleUrl },
            { name: "nz_theme", value: theme, url: stack.consoleUrl },
          ]);
          const target = await own.newPage();
          watch(target);
          try {
            await unchecked();
            await target.goto(`${base}/domains?view=automatic`);
            const row = target.locator(`[data-hostname-row="${generated.hostname.id}"]`);
            await row.waitFor();
            const label = `${theme} ${width}px`;
            const measured = await row.evaluate((element) => {
              const box = (part: Element | null | undefined) => {
                const rect = part?.getBoundingClientRect();
                return rect
                  ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
                  : null;
              };
              const wrap = element.closest<HTMLElement>(".nz-hostnames-table");
              const dns = element.querySelector('[data-hostname-cell="dns"]');
              const pill = dns?.querySelector<HTMLElement>(".nz-pill");
              return {
                scroll: wrap ? { width: wrap.scrollWidth, client: wrap.clientWidth } : null,
                page: document.documentElement.scrollWidth - window.innerWidth,
                dns: box(dns),
                https: box(element.querySelector('[data-hostname-cell="https"]')),
                actions: box(element.querySelector('[data-hostname-cell="actions"]')),
                pill: pill
                  ? {
                      left: pill.getBoundingClientRect().left,
                      right: pill.getBoundingClientRect().right,
                      top: pill.getBoundingClientRect().top,
                      bottom: pill.getBoundingClientRect().bottom,
                      text: (pill.textContent ?? "").trim(),
                      title: pill.title,
                      cut: pill.scrollWidth > pill.clientWidth,
                      ellipsis: getComputedStyle(pill).textOverflow === "ellipsis",
                    }
                  : null,
                // The DNS note is in the row's ⓘ (spec 21.14), not on a line of the row.
                note:
                  [...element.querySelectorAll<HTMLElement>(".nz-hn-more .nz-infotip-fact")]
                    .find((item) => item.querySelector(".nz-infotip-label")?.textContent === "DNS")
                    ?.querySelector(".nz-infotip-value")?.textContent ?? null,
                inRow: element.querySelectorAll(".nz-hn-note").length,
              };
            });
            const { pill, note, dns } = measured;
            if (!measured.scroll || measured.scroll.width > measured.scroll.client)
              found.push(
                `${label}: the table scrolls sideways (${JSON.stringify(measured.scroll)})`,
              );
            if (measured.page > 0) found.push(`${label}: the page scrolls by ${measured.page}px`);
            if (!pill || !note || !dns) {
              found.push(`${label}: no DNS state (${JSON.stringify(measured)})`);
              continue;
            }
            // The whole label is in the pill and its title, whatever is shown of it.
            if (pill.text !== OTHER_SERVER_LABEL || pill.title !== OTHER_SERVER_LABEL)
              found.push(`${label}: the label isn't whole in the pill and its title`);
            if (measured.inRow !== 0) found.push(`${label}: the DNS note is on a line of the row`);
            // The pill stays inside the DNS cell, so nothing reaches the column on its right:
            // HTTPS at 1280px, Actions where DNS and HTTPS share a column.
            if (pill.left < dns.left - 0.5 || pill.right > dns.right + 0.5)
              found.push(`${label}: the label spills out of its cell (${JSON.stringify(pill)})`);
            const next = width >= 1280 ? measured.https : width >= 640 ? measured.actions : null;
            if (next && pill.right > next.left + 0.5)
              found.push(`${label}: the label overlaps the next column`);
            // Where the column is narrower than the label, it ends with an ellipsis.
            if (width >= 640 && !(pill.cut && pill.ellipsis))
              found.push(`${label}: the label isn't cut with an ellipsis`);
            // On phones DNS and HTTPS share a line (spec 21.14); the label is still inside its
            // cell, so it never reaches HTTPS.
            if (width < 640 && measured.https && pill.right > measured.https.left + 0.5)
              found.push(`${label}: the label overlaps HTTPS`);
            await target.screenshot({
              path: join(SHOTS_32_29D, `domains-hidden-server-${width}-${theme}.png`),
              fullPage: true,
            });
          } finally {
            await own.close();
          }
        }
      }
    } finally {
      await db.close();
      await api.call("DELETE", `/domains/hostnames/${generated.hostname.id}`).catch(() => null);
      await api
        .call("POST", `/services/${created.service.id}/delete`, {
          confirm: "quiet",
          alsoDeleteCopyIds: [],
        })
        .catch(() => null);
    }
    expect(found).toEqual([]);
  }, 240_000);

  test("the Deployments page lists the deploy, and its detail shows the build log", async () => {
    await page.goto(`${base}/deployments`, { waitUntil: "load" });
    const row = page.locator("[data-deployment-row]", { hasText: "web" }).first();
    await row.waitFor();
    // The status pill, with "Current" beside it on the serving deployment (spec 21.14).
    expect(
      await row.locator("[data-status-cell] .nz-pill:not(.nz-deploy-current)").textContent(),
    ).toBe("Active");
    expect(await row.locator("[data-status-cell] .nz-deploy-current").textContent()).toBe(
      "Current",
    );
    expect(await page.locator("[data-deployments-total]").textContent()).toBe("1 total");
    await row.locator("a").first().click();
    await page.waitForURL(/\/deployments\/[^/]+$/, { waitUntil: "commit" });
    await page.locator(".nz-log-line", { hasText: "Deployment complete" }).waitFor();
    await page.getByRole("link", { name: "Open service" }).click();
    await page.waitForURL(serviceUrl, { waitUntil: "commit" });
  }, 90_000);

  test("a server delete that keeps the server keeps its reasons until the dialog is closed (spec 32.29d)", async () => {
    // A second server with a deployed app whose folder its runner can't remove: deleting the
    // server with its services can't remove that app, so the server is kept, and the dialog
    // says why.
    const spare = await addFakeServer(stack.controlUrl, api, { name: "spare-1" });
    const project = await api.call<{ project: { id: string }; environmentId: string }>(
      "POST",
      "/projects",
      { name: "kept-server" },
    );
    const created = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${project.environmentId}/services`,
      {
        serverId: spare.id,
        kind: "application",
        name: "stuck",
        settings: { image: "nginx:alpine", servicePort: 80 },
      },
    );
    const id = created.service.id;
    try {
      await api.call("PATCH", `/services/${id}/deploy-settings`, { stabilitySeconds: 1 });
      await api.call("POST", `/services/${id}/deployments`, {});
      for (let tries = 0; ; tries++) {
        const { deployments } = await api.call<{ deployments: { status: string }[] }>(
          "GET",
          `/services/${id}/deployments`,
        );
        // A deploy that went live is the active one.
        if (deployments[0]?.status === "active") break;
        if (tries > 240) throw new Error(`The deploy didn't succeed (${deployments[0]?.status}).`);
        await Bun.sleep(250);
      }
      spare.runner.extraHandlers.set("workdir.remove", async () => {
        throw new Error("The disk is read-only.");
      });
      await page.goto(`${base}/servers`);
      await page.getByRole("button", { name: "Actions for spare-1" }).click();
      await page.getByRole("menuitem", { name: "Delete" }).click();
      const dialog = page.locator("#nz-server-delete");
      await dialog.locator("[data-server-delete-tick]").check();
      await dialog.getByRole("button", { name: "Delete services and server" }).click();
      const message = dialog.locator("[data-server-removal-message]");
      await message.filter({ hasText: "The server was kept" }).waitFor({ timeout: 30_000 });
      const reason = "Couldn't remove it from its server:";
      const items = dialog.locator("[data-server-removal-items]");
      await items.filter({ hasText: reason }).waitFor();
      // The reasons stay on screen: the page doesn't refresh under the open dialog, which used
      // to replace it with a fresh, closed one.
      await page.waitForTimeout(5000);
      expect(await dialog.evaluate((element) => (element as HTMLDialogElement).open)).toBe(true);
      expect(await message.textContent()).toContain("The server was kept");
      expect(await items.textContent()).toContain(reason);
      // Closing it refreshes the page (the old list goes), where the server is still listed.
      const actions = page.getByRole("button", { name: "Actions for spare-1" });
      await actions.evaluate((element) => element.setAttribute("data-before-close", ""));
      await dialog.locator("[data-server-removal-close]").click();
      await dialog.waitFor({ state: "hidden" });
      await page.waitForFunction(() => !document.querySelector("[data-before-close]"), null, {
        timeout: 20_000,
      });
      await actions.waitFor({ timeout: 20_000 });
    } finally {
      spare.runner.extraHandlers.delete("workdir.remove");
      await api.call("DELETE", `/servers/${spare.id}?deleteServices=true`).catch(() => null);
      for (let tries = 0; tries < 120; tries++) {
        const { servers } = await api.call<{ servers: { id: string }[] }>("GET", "/servers");
        if (!servers.some((item) => item.id === spare.id)) break;
        await Bun.sleep(500);
      }
      await spare.close();
    }
  }, 240_000);

  test("no page logged a script error or put a secret in an address", () => {
    expect(problems).toEqual([]);
  });
});
