import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  KEEP_VERSIONS_LABEL,
  KEEP_VERSIONS_REFUSED,
  PUSH_DEPLOYS_PAUSED_NOTE,
  ROLLBACK_DATABASE_NOTE,
  rollbackConfirmText,
} from "@nearzero/shared/browser";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { installFakeCompose } from "../../control/test/support/fake-compose.ts";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Rollbacks in the console (spec 33.2, 33.2a), against a running control plane whose server's
 * runner is the pretend one, so deploys and rollbacks run end to end without Docker:
 * - a Git app is deployed at commit 4f2a91c ("Fix checkout totals"), then at a newer commit. The
 *   earlier version's page has Redeploy this version beside Redeploy; the newer one's doesn't. It
 *   asks 'Go back to 4f2a91c "Fix checkout totals"? Your current variables and settings are
 *   kept.' with the button "Redeploy this version", and Cancel starts nothing. Confirmed, it
 *   opens the new deployment, which links the version it went back to and, once live, says push
 *   deploys are paused, with Resume push deploys;
 * - the service page says so too; Resume push deploys clears it with the API's words;
 * - the Deployments list and the service's Deployments panel have a row menu with Redeploy this
 *   version on earlier versions only. Opening it neither follows the row's link nor opens the
 *   row's log, and from the panel it opens the new deployment;
 * - a database's earlier version has no rollback and points to its Backups tab;
 * - "Versions kept for rollback" refuses 0, 21 and (from the API) 25 with "Keep from 1 to 20
 *   versions.", saves 8, and shows the disk space the kept images use on the server, or why it
 *   couldn't be read; the Compose page has the field and the pause note too;
 * - at 375px in Light, Dark and Dusk nothing scrolls sideways, and the row menus open inside the
 *   screen.
 *
 *   bun test e2e/rollbacks.e2e.ts --timeout=900000      (builds the console first)
 *   E2E_SKIP_BUILD=1 bun test …                         (runs the build already made)
 *
 * Needs the development PostgreSQL; uses ports 4192 and 4492 (or NEARZERO_TEST_CONTROL_PORT and
 * NEARZERO_TEST_CONSOLE_PORT) and a database nz_rb_…. Screenshots go to
 * test-artifacts/rollbacks/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const BUILD = "test-artifacts/rollbacks-build";
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "rollbacks");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const COMMIT_A = "4f2a91c0e9d1b2a3c4d5e6f708192a3b4c5d6e7f";
const COMMIT_B = "9b8c7d6e5f4a39281706f5e4d3c2b1a098765432";
const TITLE_A = "Fix checkout totals";
const CONFIRM_A = rollbackConfirmText("4f2a91c", TITLE_A);
/** Each kept image's size on the pretend server: two of them make 1.25 GB. */
const IMAGE_BYTES = 640 * 1024 * 1024;
const THEMES = ["light", "dark", "dusk"] as const;

let stack: Stack;
let server: FakeServer;
let api: ApiSession;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let slug = "";
let environmentPath = "";
const web = { id: "", appName: "", a: "", b: "" };
const db = { id: "", previous: "" };
const shop = { id: "" };
let rollbackId = "";
const problems: string[] = [];

function watch(target: Page, where = ""): void {
  target.on("pageerror", (error) => problems.push(`${where}script error: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text())) {
      problems.push(`${where}console error: ${message.text()}`);
    }
  });
}

async function toast(text: string | RegExp): Promise<string> {
  const match = page.locator(".nz-toast", { hasText: text }).last();
  await match.waitFor({ timeout: 30_000 });
  return ((await match.textContent()) ?? "").trim();
}

async function waitForStatus(id: string, status: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const answer = await api.call<{ deployment: { status: string; error: string | null } }>(
      "GET",
      `/deployments/${id}`,
    );
    if (answer.deployment.status === status) return;
    if (Date.now() > deadline) {
      throw new Error(`${id} is ${answer.deployment.status}: ${answer.deployment.error ?? ""}`);
    }
    await Bun.sleep(300);
  }
}

async function deployAt(commit: string): Promise<string> {
  server.runner.headCommit = commit;
  const started = await api.call<{ deployment: { id: string } }>(
    "POST",
    `/services/${web.id}/deployments`,
    {},
  );
  await waitForStatus(started.deployment.id, "active");
  return started.deployment.id;
}

async function sql<T>(run: (db: SQL) => Promise<T>): Promise<T> {
  const connection = new SQL(stack.env.DATABASE_URL as string);
  try {
    return await run(connection);
  } finally {
    await connection.close();
  }
}

function deploymentPath(id: string): string {
  return `/${slug}/dashboard/deployments/${id}`;
}

function servicePath(id: string, tab = ""): string {
  return `${environmentPath}/services/${id}${tab ? `/${tab}` : ""}`;
}

async function open(target: Page, path: string): Promise<void> {
  const response = await target.goto(`${stack.consoleUrl}${path}`, {
    waitUntil: "load",
    timeout: 120_000,
  });
  expect(response?.status()).toBe(200);
}

/** A screenshot once fades (menus, dialogs, a page refreshing) have ended. */
async function shot(target: Page, name: string, fullPage = false): Promise<void> {
  await target.evaluate(async () => {
    const ending = document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.all(ending.map((animation) => animation.finished.catch(() => undefined)));
  });
  await target.screenshot({ path: resolve(SHOTS, name), fullPage });
}

/** Sideways scroll of the page itself (spec 21.8, 32.9). */
async function overflow(target: Page): Promise<number> {
  return target.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  // Its own build folder, so another flow rebuilding dist/ can't swap files under this one.
  if (process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun --bun astro build --outDir ${BUILD}`
      .cwd(CONSOLE_ROOT)
      .env({ ...process.env, ASTRO_TELEMETRY_DISABLED: "1" })
      .quiet();
  }
  stack = await startStack({
    console: "built",
    consoleEntry: `./${BUILD}/server/entry.mjs`,
    label: "rollbacks",
    databasePrefix: "nz_rb",
    controlPort: 4192,
    consolePort: 4492,
    env: { NEARZERO_DNS_RESOLVERS: "127.0.0.1:9" },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  server = await addFakeServer(stack.controlUrl, api);
  installFakeCompose(server.runner);
  slug = (await api.call<{ workspace: { slug: string } }>("GET", "/workspace")).workspace.slug;
  const project = await api.call<{ project: { id: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "Shop" },
  );
  const environmentId = project.environmentId;
  environmentPath = `/${slug}/dashboard/projects/${project.project.id}/${environmentId}`;

  // A Git app deployed at commit A, then at commit B: A is the earlier version.
  const created = await api.call<{ service: { id: string; appName: string } }>(
    "POST",
    `/environments/${environmentId}/services`,
    { kind: "application", name: "web", serverId: server.id, settings: { servicePort: 3000 } },
  );
  web.id = created.service.id;
  web.appName = created.service.appName;
  await api.call("PUT", `/services/${web.id}/source`, {
    type: "git",
    url: "https://git.example.test/acme/web.git",
    branch: "main",
  });
  await api.call("PATCH", `/services/${web.id}/deploy-settings`, { stabilitySeconds: 0 });
  web.a = await deployAt(COMMIT_A);
  web.b = await deployAt(COMMIT_B);
  // The commit's subject, as a real repository would give it.
  await sql((db) => db`update deployment set title = ${TITLE_A} where id = ${web.a}`);
  // What each kept image takes on the server.
  for (const tag of server.runner.images.keys()) {
    if (tag.startsWith(`nearzero/${web.appName}`)) server.runner.imageSizes.set(tag, IMAGE_BYTES);
  }

  // A database with an earlier version (written directly: its deploys aren't what this tests).
  const database = await api.call<{ service: { id: string; appName: string } }>(
    "POST",
    `/environments/${environmentId}/services`,
    { kind: "postgres", name: "db", serverId: server.id },
  );
  db.id = database.service.id;
  db.previous = await sql(async (connection) => {
    const [row] = (await connection`
      insert into deployment (workspace_id, service_id, project_id, environment_id, service_kind,
        service_name, app_name, project_name, environment_name, server_id, server_name, status,
        trigger, title, created_at, started_at, finished_at)
      select s.workspace_id, s.id, e.project_id, e.id, s.kind, s.name, s.app_name, p.name, e.name,
        s.server_id, ${server.name}, 'previous', 'manual', 'Manual deployment',
        now() - interval '2 hours', now() - interval '2 hours', now() - interval '2 hours'
      from service s join environment e on e.id = s.environment_id
        join project p on p.id = e.project_id
      where s.id = ${db.id}
      returning id`) as { id: string }[];
    return row?.id as string;
  });

  // A Compose stack, not deployed.
  const compose = await api.call<{ service: { id: string } }>(
    "POST",
    `/environments/${environmentId}/services`,
    {
      kind: "compose",
      name: "shop",
      serverId: server.id,
      settings: { composeFile: "services:\n  web:\n    image: nginx:1.29-alpine\n" },
    },
  );
  shop.id = compose.service.id;

  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: "light", url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  watch(page);
}, 900_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await stack?.stop();
});

describe("Redeploy this version (spec 33.2)", () => {
  test("an earlier version's page asks first, then opens the rollback, which pauses push deploys", async () => {
    // The running version has no rollback.
    await open(page, deploymentPath(web.b));
    await page.getByRole("button", { name: "More actions for this deployment" }).click();
    const runningMenu = page.locator("#nz-deployment-more");
    await runningMenu.waitFor({ state: "visible" });
    expect(await runningMenu.getByRole("menuitem", { name: "Redeploy", exact: true }).count()).toBe(
      1,
    );
    expect(await runningMenu.getByRole("menuitem", { name: "Redeploy this version" }).count()).toBe(
      0,
    );
    await page.keyboard.press("Escape");

    await open(page, deploymentPath(web.a));
    const actions = page.locator(".nz-service-actions");
    // Open service beside ⋯, which holds the rest with their icons (spec 42.1).
    const buttons = await actions.locator(".nz-btn:visible").allTextContents();
    expect(buttons.map((text) => text.trim())).toEqual(["Open service", ""]);
    await actions.getByRole("button", { name: "More actions for this deployment" }).click();
    const actionsMenu = page.locator("#nz-deployment-more");
    await actionsMenu.waitFor({ state: "visible" });
    expect(
      (await actionsMenu.getByRole("menuitem").allTextContents()).map((text) => text.trim()),
    ).toEqual(["Redeploy", "Redeploy this version"]);
    const dialog = page.locator("#nz-confirm-action");
    await actionsMenu.getByRole("menuitem", { name: "Redeploy this version" }).click();
    await dialog.waitFor({ state: "visible" });
    expect((await dialog.locator("[data-confirm-action-text]").textContent())?.trim()).toBe(
      CONFIRM_A,
    );
    expect((await dialog.locator("[data-confirm-action-go]").textContent())?.trim()).toBe(
      "Redeploy this version",
    );
    await shot(page, "confirm.png");
    // Cancel starts nothing.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "hidden" });
    const before = await api.call<{ deployments: { id: string }[] }>(
      "GET",
      `/services/${web.id}/deployments`,
    );
    expect(before.deployments.map((item) => item.id)).toEqual([web.b, web.a]);

    await actions.getByRole("button", { name: "More actions for this deployment" }).click();
    await actionsMenu.getByRole("menuitem", { name: "Redeploy this version" }).click();
    await dialog.locator("[data-confirm-action-go]").click();
    expect(await toast("Rollback started")).toContain("Rollback started");
    await page.waitForURL(
      (url) => /\/deployments\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(web.a),
      {
        waitUntil: "commit",
      },
    );
    rollbackId = new URL(page.url()).pathname.split("/").pop() ?? "";
    expect(rollbackId).not.toBe(web.a);
    // It links the version it went back to.
    const target = page.locator("[data-rolled-back-to] a");
    await target.waitFor();
    expect((await target.textContent())?.trim()).toBe(`4f2a91c "${TITLE_A}"`);
    expect(await target.getAttribute("href")).toBe(deploymentPath(web.a));
    // Once it is live, the page refreshes and says push deploys are paused.
    const note = page.locator("[data-push-paused]");
    await note.waitFor({ state: "visible", timeout: 90_000 });
    expect((await note.locator(".nz-pending-text").textContent())?.trim()).toBe(
      PUSH_DEPLOYS_PAUSED_NOTE,
    );
    expect(await note.getByRole("button", { name: "Resume push deploys" }).count()).toBe(1);
    const facts = page.locator(".nz-deployment-facts");
    expect((await facts.locator("dd .nz-pill").first().textContent())?.trim()).toBe("Active");
    expect(await facts.textContent()).toContain("Rolled back to 4f2a91c");
    await shot(page, "rollback-deployment.png", true);
    // The rollback itself is the running version: no rollback to it.
    expect(await page.locator('#nz-deployment-more [data-service-action="rollback"]').count()).toBe(
      0,
    );
  }, 180_000);

  test("the service page says push deploys are paused, and Resume push deploys clears it", async () => {
    await open(page, servicePath(web.id));
    const note = page.locator("[data-push-paused]");
    await note.waitFor({ state: "visible" });
    expect((await note.locator(".nz-pending-text").textContent())?.trim()).toBe(
      PUSH_DEPLOYS_PAUSED_NOTE,
    );
    await shot(page, "service-paused.png");
    await note.getByRole("button", { name: "Resume push deploys" }).click();
    expect(await toast("Push deploys resumed")).toContain(
      "Push deploys resumed. The next push deploys.",
    );
    await note.waitFor({ state: "detached", timeout: 20_000 });
    const service = await api.call<{ service: { pushDeploysPaused: unknown } }>(
      "GET",
      `/services/${web.id}`,
    );
    expect(service.service.pushDeploysPaused).toBeNull();
    // The rollback's page no longer says it either.
    await open(page, deploymentPath(rollbackId));
    await page.locator("[data-rolled-back-to]").waitFor();
    expect(await page.locator("[data-push-paused]").count()).toBe(0);
  }, 60_000);
});

describe("row menus (spec 33.2)", () => {
  test("the Deployments list has Redeploy this version in earlier versions' menus only", async () => {
    await open(page, `/${slug}/dashboard/deployments`);
    const rows = page.locator("[data-deployment-row]");
    await rows.first().waitFor();
    // Newest first: the rollback (active), B and A (both earlier), and the database's.
    const menus = await rows.evaluateAll((list) =>
      list.map((row) => ({
        id: row.getAttribute("data-deployment-row"),
        menu: row.querySelector("[popovertarget]") !== null,
      })),
    );
    expect(menus).toContainEqual({ id: rollbackId, menu: false });
    expect(menus).toContainEqual({ id: web.b, menu: true });
    expect(menus).toContainEqual({ id: web.a, menu: true });
    expect(menus).toContainEqual({ id: db.previous, menu: false });
    expect((await page.locator("thead th").last().textContent())?.trim()).toBe("Actions");

    const address = page.url();
    const row = page.locator(`[data-deployment-row="${web.a}"]`);
    await row.locator("[popovertarget]").click();
    const menu = page.locator(`#nz-deploy-menu-${web.a}`);
    await menu.waitFor({ state: "visible" });
    // The menu's button doesn't follow the row's link.
    expect(page.url()).toBe(address);
    const items = await menu.getByRole("menuitem").allTextContents();
    expect(items.map((text) => text.trim())).toEqual(["Redeploy this version"]);
    await shot(page, "list-menu.png");
    await menu.getByRole("menuitem", { name: "Redeploy this version" }).click();
    const dialog = page.locator("#nz-confirm-action");
    await dialog.waitFor({ state: "visible" });
    expect((await dialog.locator("[data-confirm-action-text]").textContent())?.trim()).toBe(
      CONFIRM_A,
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "hidden" });
    expect(page.url()).toBe(address);
  }, 60_000);

  test("the service's Deployments panel has the menu beside the row, and it opens the new deployment", async () => {
    await open(page, servicePath(web.id));
    await page.locator("details.nz-fold--rows > summary").click({ position: { x: 24, y: 10 } });
    const panel = page.locator(".nz-deploy-rows");
    await panel.waitFor();
    const item = (id: string) => panel.locator(`[data-deploy-item="${id}"]`);
    expect(await item(rollbackId).locator("[popovertarget]").count()).toBe(0);
    expect(await item(web.a).locator("[popovertarget]").count()).toBe(1);
    // Rows line up: their pills end at the same place, menu or not.
    const ends = await panel
      .locator(".nz-deploy-row .nz-pill")
      .evaluateAll((pills) => pills.map((pill) => Math.round(pill.getBoundingClientRect().right)));
    expect(new Set(ends).size).toBe(1);

    await item(web.b).locator("[popovertarget]").click();
    const menu = page.locator(`#nz-deploy-menu-${web.b}`);
    await menu.waitFor({ state: "visible" });
    // Opening the menu doesn't open the row's log.
    expect(await page.locator("#nz-deployment-log[open]").count()).toBe(0);
    await shot(page, "panel-menu.png");
    await menu.getByRole("menuitem", { name: "Redeploy this version" }).click();
    const dialog = page.locator("#nz-confirm-action");
    await dialog.waitFor({ state: "visible" });
    expect((await dialog.locator("[data-confirm-action-text]").textContent())?.trim()).toBe(
      rollbackConfirmText("9b8c7d6", "Add the home page"),
    );
    await dialog.locator("[data-confirm-action-go]").click();
    expect(await toast("Rollback started")).toContain("Rollback started");
    await page.waitForURL(/\/deployments\/[^/]+$/, { waitUntil: "commit" });
    const opened = new URL(page.url()).pathname.split("/").pop() ?? "";
    expect([web.a, web.b, rollbackId]).not.toContain(opened);
    await page.locator("[data-rolled-back-to] a", { hasText: "9b8c7d6" }).waitFor();
    await waitForStatus(opened, "active");
  }, 120_000);
});

describe("databases have no rollback (spec 33.2)", () => {
  test("a database's earlier version points to Restore on its Backups tab", async () => {
    await open(page, deploymentPath(db.previous));
    expect(await page.locator('[data-service-action="rollback"]').count()).toBe(0);
    const note = page.locator("[data-rollback-database-note]");
    expect((await note.textContent())?.trim()).toBe(ROLLBACK_DATABASE_NOTE);
    const link = note.getByRole("link", { name: "Backups tab" });
    expect(await link.getAttribute("href")).toBe(servicePath(db.id, "backups"));
    await shot(page, "database-note.png");
    await link.click();
    await page.waitForURL(/\/backups$/, { waitUntil: "commit" });
  }, 60_000);
});

describe("Versions kept for rollback (spec 33.2, 33.2a)", () => {
  test("the setting refuses 0, 21 and 25, saves 8, and shows the disk space the kept images use", async () => {
    let saves = 0;
    page.on("request", (request) => {
      if (request.method() === "PATCH" && request.url().endsWith("/deploy-settings")) saves += 1;
    });
    await open(page, servicePath(web.id, "settings"));
    const fold = page.locator("#nz-deploy-settings");
    const line = fold.locator("[data-kept-images]");
    // Not asked while its fold is closed.
    expect(await line.locator(".nz-kept-images-wait").count()).toBe(1);
    await fold.locator("summary").click();
    await line.filter({ hasText: "Kept images use" }).waitFor({ timeout: 30_000 });
    // A project's pages name no server (servers live under Infrastructure).
    expect((await line.textContent())?.trim()).toBe("Kept images use 1.25 GB on its server.");

    const field = fold.getByRole("spinbutton", { name: KEEP_VERSIONS_LABEL });
    expect(await field.inputValue()).toBe("5");
    const error = fold.locator(".nz-keep-versions [data-field-error]");
    const save = fold.locator(".nz-keep-versions").getByRole("button", { name: "Save" });
    for (const value of ["0", "21", "2.5"]) {
      await field.fill(value);
      await save.click();
      await error.filter({ hasText: KEEP_VERSIONS_REFUSED }).waitFor();
      expect(await field.getAttribute("aria-invalid")).toBe("true");
    }
    expect(saves).toBe(0);
    await shot(page, "keep-refused.png");
    // The API refuses it in the same words, under the field.
    await field.evaluate((input) => input.removeAttribute("data-whole"));
    await field.fill("25");
    await save.click();
    await error.filter({ hasText: KEEP_VERSIONS_REFUSED }).waitFor();
    expect(saves).toBe(1);

    await field.fill("8");
    await save.click();
    expect(await toast(`${KEEP_VERSIONS_LABEL} saved`)).toContain(`${KEEP_VERSIONS_LABEL} saved`);
    await page.waitForFunction(
      () => (document.querySelector("[data-kept-images]")?.textContent ?? "").includes("Kept"),
      undefined,
      { timeout: 30_000 },
    );
    expect(await fold.getByRole("spinbutton", { name: KEEP_VERSIONS_LABEL }).inputValue()).toBe(
      "8",
    );
    const service = await api.call<{ service: { settings: { deploy: { keepVersions: number } } } }>(
      "GET",
      `/services/${web.id}`,
    );
    expect(service.service.settings.deploy.keepVersions).toBe(8);
    await shot(page, "keep-saved.png");
  }, 90_000);

  test("when the server can't be asked, the line says why", async () => {
    server.runner.extraHandlers.set("image.list", async () => {
      throw new Error("Docker didn't answer.");
    });
    try {
      await open(page, servicePath(web.id, "settings"));
      await page.locator("#nz-deploy-settings summary").click();
      const line = page.locator("[data-kept-images]");
      await line
        .filter({ hasText: "Couldn't read the kept images: " })
        .waitFor({ timeout: 30_000 });
      expect((await line.textContent())?.trim()).toContain("Docker didn't answer.");
      await shot(page, "keep-unavailable.png");
    } finally {
      server.runner.extraHandlers.delete("image.list");
    }
  }, 60_000);

  test("the Compose page has the setting and, after a rollback, the pause note", async () => {
    // A rollback of the stack that went live (written directly: Compose rollbacks are built
    // separately), which paused its push deploys.
    await sql(async (connection) => {
      const [row] = (await connection`
        insert into deployment (workspace_id, service_id, project_id, environment_id, service_kind,
          service_name, app_name, project_name, environment_name, server_id, server_name, status,
          trigger, title, created_at, started_at, finished_at)
        select s.workspace_id, s.id, e.project_id, e.id, s.kind, s.name, s.app_name, p.name,
          e.name, s.server_id, ${server.name}, 'active', 'rollback', 'Rolled back to 4f2a91c',
          now(), now(), now()
        from service s join environment e on e.id = s.environment_id
          join project p on p.id = e.project_id
        where s.id = ${shop.id}
        returning id`) as { id: string }[];
      await connection`update service set push_paused_by = ${row?.id ?? null} where id = ${shop.id}`;
    });
    await open(page, servicePath(shop.id));
    const field = page.getByRole("spinbutton", { name: KEEP_VERSIONS_LABEL });
    expect(await field.inputValue()).toBe("5");
    await page
      .locator("[data-kept-images]")
      .filter({ hasText: /Kept images use|No versions are kept yet/ })
      .waitFor({ timeout: 30_000 });
    const note = page.locator("[data-push-paused]");
    expect((await note.locator(".nz-pending-text").textContent())?.trim()).toBe(
      PUSH_DEPLOYS_PAUSED_NOTE,
    );
    await shot(page, "compose.png");
    await note.getByRole("button", { name: "Resume push deploys" }).click();
    expect(await toast("Push deploys resumed")).toContain("Push deploys resumed");
    await note.waitFor({ state: "detached", timeout: 20_000 });
  }, 60_000);
});

describe("phone width (spec 21.8, 32.9)", () => {
  test("at 375px nothing scrolls sideways and the row menus open inside the screen", async () => {
    // An earlier rollback pauses push deploys again, so the pages show the note.
    const again = await api.call<{ deployment: { id: string } }>(
      "POST",
      `/deployments/${web.a}/rollback`,
    );
    await waitForStatus(again.deployment.id, "active");
    for (const theme of THEMES) {
      const phone = await browser.newContext({
        viewport: { width: 375, height: 812 },
        isMobile: true,
        hasTouch: true,
      });
      await phone.addCookies([
        { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
        { name: "nz_theme", value: theme, url: stack.consoleUrl },
      ]);
      const small = await phone.newPage();
      watch(small, `375px ${theme}: `);
      const pages = [
        `/${slug}/dashboard/deployments`,
        deploymentPath(web.a),
        deploymentPath(again.deployment.id),
        deploymentPath(db.previous),
        servicePath(web.id),
        servicePath(web.id, "settings"),
        servicePath(shop.id),
      ];
      for (const path of pages) {
        await open(small, path);
        await small.waitForLoadState("networkidle");
        expect(await overflow(small), `${theme} ${path}`).toBeLessThanOrEqual(0);
      }

      // The list's menu: reachable, inside the screen.
      await open(small, `/${slug}/dashboard/deployments`);
      const button = small.locator(`[data-deployment-row="${web.a}"] [popovertarget]`);
      expect(await button.isVisible()).toBe(true);
      await button.tap();
      const menu = small.locator(`#nz-deploy-menu-${web.a}`);
      await menu.waitFor({ state: "visible" });
      const box = await menu.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= 375).toBe(true);
      expect(small.url()).toContain("/dashboard/deployments");
      expect(new URL(small.url()).pathname.endsWith(web.a)).toBe(false);
      await shot(small, `phone-list-${theme}.png`);
      await small.keyboard.press("Escape");

      // An earlier version's page on a phone: Open service and ⋯ in the title row, with
      // Redeploy and Redeploy this version under ⋯, inside the screen.
      await open(small, deploymentPath(web.a));
      const head = small.locator(".nz-service-actions");
      expect(
        (await head.locator(".nz-btn:visible").allTextContents()).map((text) => text.trim()),
      ).toEqual(["Open service", ""]);
      await head.getByRole("button", { name: "More actions for this deployment" }).tap();
      const headMenu = small.locator("#nz-deployment-more");
      await headMenu.waitFor({ state: "visible" });
      expect(
        (await headMenu.getByRole("menuitem").allTextContents()).map((text) => text.trim()),
      ).toEqual(["Redeploy", "Redeploy this version"]);
      const headBox = await headMenu.boundingBox();
      expect(headBox && headBox.x >= 0 && headBox.x + headBox.width <= 375).toBe(true);
      await small.keyboard.press("Escape");

      // The panel's menu, beside its row.
      await open(small, servicePath(web.id));
      await small.locator("details.nz-fold--rows > summary").click({ position: { x: 24, y: 10 } });
      const item = small.locator(`[data-deploy-item="${web.a}"]`);
      await item.scrollIntoViewIfNeeded();
      await item.locator("[popovertarget]").tap();
      const panelMenu = small.locator(`#nz-deploy-menu-${web.a}`);
      await panelMenu.waitFor({ state: "visible" });
      const panelBox = await panelMenu.boundingBox();
      expect(panelBox && panelBox.x >= 0 && panelBox.x + panelBox.width <= 375).toBe(true);
      expect(await small.locator("#nz-deployment-log[open]").count()).toBe(0);
      await panelMenu.getByRole("menuitem", { name: "Redeploy this version" }).tap();
      const dialog = small.locator("#nz-confirm-action");
      await dialog.waitFor({ state: "visible" });
      const dialogBox = await dialog.boundingBox();
      expect(dialogBox && dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= 375).toBe(true);
      await shot(small, `phone-panel-${theme}.png`);
      await dialog.getByRole("button", { name: "Cancel" }).tap();

      await open(small, servicePath(web.id, "settings"));
      // A tap on the title opens the fold; its ⓘ (spec 21.14) sits near the middle on a phone.
      await small.locator("#nz-deploy-settings summary .nz-fold-title").tap();
      await small
        .locator("[data-kept-images]")
        .filter({ hasText: "Kept images use" })
        .waitFor({ timeout: 30_000 });
      expect(await overflow(small), `${theme} settings, open`).toBeLessThanOrEqual(0);
      await shot(small, `phone-settings-${theme}.png`);
      await open(small, deploymentPath(again.deployment.id));
      await shot(small, `phone-rollback-${theme}.png`);
      await phone.close();
    }
    expect(problems).toEqual([]);
  }, 300_000);
});
