import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from "playwright";
import { type AgentStack, startAgentStack } from "../test-support/agent-stack.ts";
import { serviceOnHost } from "../test-support/servers.ts";

/**
 * Spec 32.18 in the browser: long deployment descriptions don't push the table.
 * - The Deployments page at 1024, 1100, 1280 and 1440px in Light, Dark and Dusk: no sideways
 *   scroll (page or table); the columns Service (the project under it), Environment ("Current"
 *   on the serving one), Status (the pill and the duration), Commit (the message, then the short
 *   commit and trigger, then why it failed), Deployed and the row menus' column, and no Type or
 *   Server column anywhere; every header and Status pill inside the table and uncut; the long
 *   message and the long failure each cut with an ellipsis on one line, whole in their titles;
 *   "production" always whole, and an ordinary project name ("checkout-redesign-v2") whole from
 *   1280px, before that cut with its whole text in its title.
 * - A pathological project name is cut inside the Service column, the table staying on the page
 *   with no column changing width, and shows whole on hover (its title) and, wrapped, while its
 *   row has keyboard focus.
 * - The whole message on hover (the title) and on keyboard focus (the line wraps), not on a
 *   click; why a deployment failed shows whole on keyboard focus too.
 * - At 375, 390 and 768px: stacked rows (the service and project with the status, the message,
 *   the environment with the time), with nothing scrolling sideways.
 * - The project, environment and status filters change the address, keep only the deployments
 *   of that very project (by id: deployments recorded under an earlier name stay in it) and
 *   environment, combine with the search and with each other, and the footer counts the rows.
 * - The same one-line rule in the service's Deployments list, the bell (as rendered and as
 *   redrawn by the browser) and the Agent's deploy summary; and with reduced motion.
 *
 *   bun test e2e/deploy-descriptions.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …                  (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4189 and 4489 and a database named nz_m11b_….
 * The model is the scripted one (test-support/fake-model.ts). Screenshots go to
 * test-artifacts/deploy-descriptions/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "deploy-descriptions");
const ADMIN_URL =
  process.env.NEARZERO_TEST_DATABASE_URL ??
  "postgres://nearzero:nearzero-dev@127.0.0.1:55440/nearzero";
const THEMES = ["light", "dark", "dusk"] as const;
type Theme = (typeof THEMES)[number];
const LONG =
  "fix(seo): update social preview title, description & OG image for WhatsApp links, Slack unfurls, iMessage previews, Telegram cards and every other messenger that reads Open Graph and Twitter card tags";
const FULL = `${LONG} · e7a3c0e · push`;
/** Why the failed deployment failed: longer than its column at every width. */
const FAILURE =
  "Build failed: the registry answered 503 Service Unavailable three times while pulling node:22-alpine, so the build stopped before its first step and nothing was changed";
/**
 * The names the deployments were recorded with (spec 32.18: natural width): a 20-character
 * project and "production". The project itself is called Shop: a deployment keeps the names it
 * had when it ran.
 */
const PROJECT = "checkout-redesign-v2";
const ENVIRONMENT = "production";
const SERVER = "Nearzero host";
const ENDLESS = `customer-portal-${"and-billing-dashboard-".repeat(5)}rewrite`;
/**
 * The Deployments table's columns, left to right; the last two (the row's ⓘ and its menu) are
 * named for screen readers only (spec 21.14).
 */
const COLUMNS = ["Service", "Status", "Commit", "Deployed", "Details", "Actions"];
/** What each seeded row's ⓘ holds, by its status (spec 21.14). */
const FACTS: Record<string, [string, string][]> = {
  active: [
    ["Environment", ENVIRONMENT],
    ["Commit", "e7a3c0e"],
    ["Started by", "push"],
    ["Took", "1m 12s"],
  ],
  previous: [
    ["Environment", ENVIRONMENT],
    ["Started by", "Agent"],
    ["Took", "1m 12s"],
  ],
  failed: [
    ["Environment", ENVIRONMENT],
    ["Commit", "a1b2c3d"],
    ["Started by", "webhook"],
    ["Took", "1m 12s"],
    ["Why it failed", FAILURE],
  ],
  cancelled: [
    ["Environment", ENVIRONMENT],
    ["Took", "1m 12s"],
  ],
};

let agent: AgentStack;
let browser: Browser;
let base = "";
const problems: string[] = [];

function database(): SQL {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${agent.stack.databaseName}`;
  return new SQL(url.toString());
}

/**
 * What hovering shows. The console draws an element's title in its own flat bubble while the
 * pointer rests on it, holding the title in `data-nz-title` meanwhile (client/hover-tips.ts).
 */
async function hoverTip(page: Page, target: Locator): Promise<string | null> {
  // A scroll closes a tip, so the scroll that brings the element into view settles first.
  await page.mouse.move(0, 0);
  await target.scrollIntoViewIfNeeded();
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await target.hover();
  const tip = page.locator(".nz-hover-tip");
  await tip.waitFor({ state: "visible" });
  const text = await tip.textContent();
  // Leaving puts the title back for the steps after.
  await page.mouse.move(0, 0);
  await tip.waitFor({ state: "hidden" });
  return text;
}

async function seedDeployments(): Promise<void> {
  const db = database();
  try {
    const [service] = (await db`
      select s.id, s.workspace_id, s.name, s.app_name, e.id as environment_id, e.name as environment_name,
             p.id as project_id, p.name as project_name
      from service s join environment e on e.id = s.environment_id join project p on p.id = e.project_id
      where s.id = ${agent.serviceId}`) as Record<string, string>[];
    if (!service) throw new Error("The seeded service is missing.");
    const rows: [string, string, string, string | null, number, string | null][] = [
      ["active", "push", LONG, "e7a3c0e9d1", 1, null],
      ["previous", "agent", "Deploy from the Agent", null, 2, null],
      ["failed", "webhook", `${LONG} (second try)`, "a1b2c3d4e5", 3, FAILURE],
      ["cancelled", "manual", "Manual deployment", null, 4, null],
    ];
    for (const [status, trigger, title, commit, hoursAgo, error] of rows) {
      const at = new Date(Date.now() - hoursAgo * 3_600_000);
      await db`
        insert into deployment (workspace_id, service_id, project_id, environment_id, service_kind,
          service_name, app_name, project_name, environment_name, server_id, server_name, status,
          trigger, title, commit_hash, error, created_at, started_at, finished_at)
        values (${service.workspace_id}, ${service.id}, ${service.project_id}, ${service.environment_id},
          'application', ${service.name}, ${service.app_name}, ${PROJECT},
          ${ENVIRONMENT}, null, ${SERVER}, ${status}, ${trigger}, ${title},
          ${commit}, ${error}, ${at}, ${at}, ${new Date(at.getTime() + 72_000)})`;
    }
  } finally {
    await db.close();
  }
}

async function newPage(
  width: number,
  theme: Theme,
  options: { reducedMotion?: boolean } = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: { width, height: width < 700 ? 812 : width < 1024 ? 1024 : 800 },
    reducedMotion: options.reducedMotion ? "reduce" : "no-preference",
  });
  await context.addCookies([
    { name: "nz_session", value: agent.owner.sessionToken(), url: base },
    { name: "nz_theme", value: theme, url: base },
  ]);
  const page = await context.newPage();
  page.on("pageerror", (error) => problems.push(`${width}px ${theme}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of 4\d\d/.test(message.text())) {
      problems.push(`${width}px ${theme}: ${message.text()}`);
    }
  });
  return { context, page };
}

async function open(page: Page, path: string): Promise<void> {
  const response = await page.goto(`${base}${path}`, { waitUntil: "load", timeout: 120_000 });
  expect(response?.status()).toBe(200);
}

/** No sideways scroll on the page. */
async function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

interface LineMeasure {
  cut: boolean;
  /** Some of the message shows (at least its first letter and the ellipsis). */
  shows: boolean;
  oneLine: boolean;
  metaWhole: boolean;
  metaInside: boolean;
  title: string;
  text: string;
}

/** How a description line draws: cut, on one line, its commit and trigger whole and inside. */
/** What each of the bell's rows says, with its time (spec 50.5). */
function bellRows(page: Page) {
  return page.locator("#nz-bell-panel .nz-bell-row").evaluateAll((rows) =>
    rows.map((row) => ({
      text: (row.querySelector(".nz-bell-text")?.textContent ?? "").replace(/\s+/g, " ").trim(),
      when: (row.querySelector("time")?.textContent ?? "").trim(),
      title: row.querySelector("time")?.getAttribute("title") ?? "",
      mark: (row.querySelector(".nz-bell-mark") as HTMLElement | null)?.dataset.status ?? "",
      drawn: row.querySelector(".nz-bell-mark svg, .nz-bell-mark .nz-spinner") !== null,
    })),
  );
}

async function measureLine(page: Page, selector: string, index = 0): Promise<LineMeasure> {
  return page.evaluate(
    ({ selector, index }) => {
      const line = document.querySelectorAll<HTMLElement>(selector)[index];
      if (!line) throw new Error(`no ${selector}`);
      const text = line.querySelector<HTMLElement>(".nz-deploy-desc-text");
      const meta = line.querySelector<HTMLElement>(".nz-deploy-desc-meta");
      if (!text) throw new Error("no message");
      const lineBox = line.getBoundingClientRect();
      const height = Number.parseFloat(getComputedStyle(text).lineHeight) || 16;
      // The nearest box that clips: the row, the card or the table's own box.
      let clip: HTMLElement | null = line.parentElement;
      while (clip && getComputedStyle(clip).overflowX === "visible") clip = clip.parentElement;
      const clipBox = (clip ?? document.documentElement).getBoundingClientRect();
      const metaBox = meta?.getBoundingClientRect();
      return {
        cut: text.scrollWidth > text.clientWidth + 1,
        shows: text.clientWidth >= 8,
        oneLine: lineBox.height <= height * 1.5,
        metaWhole: meta ? meta.scrollWidth <= meta.clientWidth + 1 : true,
        metaInside: metaBox
          ? metaBox.right <= Math.min(clipBox.right, window.innerWidth) + 1 &&
            metaBox.right <= lineBox.right + 1
          : true,
        title: line.title,
        text: line.textContent ?? "",
      };
    },
    { selector, index },
  );
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  agent = await startAgentStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "dd",
    controlPort: 4189,
    consolePort: 4489,
  });
  base = agent.stack.consoleUrl;
  await seedDeployments();
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await agent?.stop();
});

/** The Deployments table as drawn: what each column holds and whether it fits. */
async function measureTable(page: Page) {
  return page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>(".nz-deployments-table");
    if (!wrap) throw new Error("no table");
    const box = wrap.getBoundingClientRect();
    const all = (selector: string) => [...wrap.querySelectorAll<HTMLElement>(selector)];
    const whole = (element: HTMLElement) => element.scrollWidth <= element.clientWidth + 1;
    // Inside its own cell, and the cell inside the table.
    const inside = (element: HTMLElement) => {
      const cell = element.closest("td, th") as HTMLElement;
      const right = element.getBoundingClientRect().right;
      return right <= cell.getBoundingClientRect().right + 1 && right <= box.right + 1;
    };
    const name = (element: HTMLElement) => ({
      text: element.textContent ?? "",
      title: element.title,
      whole: whole(element),
      inside: inside(element),
    });
    return {
      scrolls: wrap.scrollWidth - wrap.clientWidth,
      heads: all("thead th").map((th) => ({
        text: th.textContent?.trim() ?? "",
        inside: th.getBoundingClientRect().right <= box.right + 1,
        whole: whole(th),
      })),
      columns: all("thead th").map((th) => Math.round(th.getBoundingClientRect().width)),
      pills: all("[data-status-cell] .nz-pill").map((pill) => ({
        text: pill.textContent?.trim() ?? "",
        inside: inside(pill),
        whole: whole(pill),
      })),
      // How long each took: in the row's ⓘ, kept up to date there (spec 21.14).
      durations: all("td.nz-deploy-col-more [data-duration-fact] [data-duration-ms]").map(
        (duration) => duration.textContent?.trim() ?? "",
      ),
      services: all("tbody .nz-deploy-service").map(name),
      projects: all("tbody .nz-deploy-project").map(name),
      // Each row's ⓘ: what it holds (shown or not, the facts it lists), and its button inside
      // the table.
      facts: all("tbody [data-deployment-row]").map((row) => ({
        status: row.dataset.status ?? "",
        facts: [...row.querySelectorAll<HTMLElement>("td.nz-deploy-col-more .nz-infotip-fact")]
          .filter((fact) => !fact.hidden)
          .map((fact) => [
            fact.querySelector(".nz-infotip-label")?.textContent?.trim() ?? "",
            fact.querySelector(".nz-infotip-value")?.textContent?.trim() ?? "",
          ]),
      })),
      more: all("tbody td.nz-deploy-col-more [data-infotip-button]").map((button) =>
        inside(button),
      ),
      // The rows with "Current" by their status, and whether each such label fits its cell.
      current: all("tbody [data-deployment-row]")
        .filter((row) => row.querySelector(".nz-deploy-current"))
        .map((row) => row.dataset.status ?? ""),
      currentFits: all("tbody .nz-deploy-current").every((pill) => inside(pill) && whole(pill)),
      // No line of the row holds the environment, the branch and commit, or why it failed.
      moved: wrap.querySelectorAll(".nz-deploy-env, .nz-deploy-ref, .nz-deploy-error").length,
      times: all("tbody .nz-deploy-col-time time").map((time) => inside(time)),
      menus: all("tbody .nz-deploy-col-actions .nz-btn").map((button) => inside(button)),
      // What the old table had: a Type pill, a Server column and its names.
      gone: wrap.querySelectorAll(".nz-type-pill, .nz-deploy-name, [class*='nz-deploy-col-server']")
        .length,
      text: wrap.textContent ?? "",
    };
  });
}

/** The rows on the page: their project as shown, their environment (in the ⓘ), their status. */
async function shownRows(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-deployment-row]")].map((row) => ({
      project: row.querySelector(".nz-deploy-project")?.textContent ?? "",
      environment:
        [...row.querySelectorAll<HTMLElement>("td.nz-deploy-col-more .nz-infotip-fact")]
          .find((fact) => fact.querySelector(".nz-infotip-label")?.textContent === "Environment")
          ?.querySelector(".nz-infotip-value")?.textContent ?? "",
      status: row.dataset.status ?? "",
    })),
  );
}

/** Picks an option in the Filters panel (spec 21.14), opening the panel first. */
async function pickFilter(page: Page, name: string, label: string): Promise<void> {
  const panel = page.locator("#nz-deploys-filter-panel");
  if (!(await panel.isVisible())) {
    await page.locator('[popovertarget="nz-deploys-filter-panel"]').click();
    await panel.waitFor({ state: "visible" });
  }
  await page.selectOption(`select[name="${name}"]`, { label });
}

describe("the Deployments page (spec 32.18)", () => {
  test("at desktop widths every column shows, Status is never cut and the message is", async () => {
    for (const theme of THEMES) {
      for (const width of [1024, 1100, 1280, 1440]) {
        const { context, page } = await newPage(width, theme);
        await open(page, `/${agent.workspace}/dashboard/deployments`);
        const where = `${width}px ${theme}`;
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        const table = await measureTable(page);
        expect(table.scrolls, `${where}: ${table.columns.join(" ")}`).toBeLessThanOrEqual(0);
        // Service, Status, Commit, Deployed, the ⓘ and the row menus: no Type, no Server, and
        // no Environment (it is in the ⓘ, spec 21.14).
        expect(table.heads.map((head) => head.text)).toEqual(COLUMNS);
        for (const head of table.heads) {
          expect(head.inside && head.whole, `${where}: ${head.text}`).toBe(true);
        }
        expect(table.gone, where).toBe(0);
        expect(table.text, where).not.toContain(SERVER);
        // Status: the pill, never cut, with "Current" beside the serving one's.
        expect(table.pills.map((pill) => pill.text)).toEqual([
          "Active",
          "Current",
          "Previous version",
          "Error",
          "Cancelled",
        ]);
        for (const pill of table.pills) {
          expect(pill.inside && pill.whole, `${where}: ${pill.text}`).toBe(true);
        }
        expect(table.durations).toEqual(Array(4).fill("1m 12s"));
        // Service with its project under it: the project whole from 1280px; before that it may
        // be cut, its whole text in its title.
        expect(table.services.map((service) => [service.text, service.whole])).toEqual(
          Array(4).fill(["web", true]),
        );
        for (const project of table.projects) {
          expect(project.text).toBe(PROJECT);
          expect(project.title).toBe(PROJECT);
          expect(project.inside, where).toBe(true);
          if (width >= 1280) expect(project.whole, `${where}: ${table.columns}`).toBe(true);
        }
        expect(table.projects).toHaveLength(4);
        // "Current" only on the serving deployment.
        expect(table.current).toEqual(["active"]);
        expect(table.currentFits, where).toBe(true);
        // Commit: the message on one line, cut; then the short commit and trigger, whole.
        const index = await page.evaluate(() =>
          [...document.querySelectorAll(".nz-deployments-table [data-deploy-desc]")].findIndex(
            (line) =>
              line.closest("[data-deployment-row]")?.getAttribute("data-status") === "active",
          ),
        );
        const line = await measureLine(page, ".nz-deployments-table [data-deploy-desc]", index);
        expect(line, where).toMatchObject({
          cut: true,
          shows: true,
          oneLine: true,
          metaWhole: true,
          metaInside: true,
        });
        expect(line.title).toBe(LONG);
        // The environment, the commit, how it was started, the time taken and why it failed
        // are in the row's ⓘ, not on lines of their own (spec 21.14).
        expect(table.moved, where).toBe(0);
        expect(table.facts).toEqual(
          ["active", "previous", "failed", "cancelled"].map((status) => ({
            status,
            facts: FACTS[status] ?? [],
          })),
        );
        expect(table.more.length === 4 && table.more.every(Boolean), where).toBe(true);
        // The failed row's ⓘ opens on a click, inside the window, with why it failed whole;
        // it never follows the row's link.
        const failedMore = page.locator(
          '[data-deployment-row][data-status="failed"] td.nz-deploy-col-more',
        );
        await failedMore.locator("[data-infotip-button]").click();
        const bubble = failedMore.locator("[data-infotip-bubble]");
        await bubble.waitFor({ state: "visible" });
        const shown = await bubble.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const error = element.querySelector<HTMLElement>("[data-deploy-error]") as HTMLElement;
          return {
            inside:
              box.left >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight,
            whole: error.scrollWidth <= error.clientWidth + 1,
            text: error.textContent ?? "",
          };
        });
        expect(shown, where).toEqual({ inside: true, whole: true, text: FAILURE });
        expect(page.url(), where).toMatch(/\/dashboard\/deployments$/);
        if (width === 1440) {
          await page.screenshot({ path: resolve(SHOTS, `deployments-info-${theme}-${width}.png`) });
        }
        await page.keyboard.press("Escape");
        await bubble.waitFor({ state: "hidden" });
        // Deployed, and the row menus, inside the table.
        expect(table.times).toEqual(Array(4).fill(true));
        expect(table.menus.every(Boolean), where).toBe(true);
        if (width === 1024 || width === 1440) {
          await page.screenshot({ path: resolve(SHOTS, `deployments-${theme}-${width}.png`) });
        }
        await context.close();
      }
    }
  }, 300_000);

  test("a pathological project name is cut only inside its column, and shows whole on hover and keyboard focus", async () => {
    const db = database();
    try {
      for (const width of [1024, 1280, 1440]) {
        const where = `${width}px`;
        const { context, page } = await newPage(width, "dusk");
        await db`update deployment set project_name = ${PROJECT} where status = 'active'`;
        await open(page, `/${agent.workspace}/dashboard/deployments`);
        const ordinary = await measureTable(page);
        await db`update deployment set project_name = ${ENDLESS} where status = 'active'`;
        await open(page, `/${agent.workspace}/dashboard/deployments`);
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        const long = (table: Awaited<ReturnType<typeof measureTable>>) =>
          table.projects.find((project) => project.text === ENDLESS);
        const resting = await measureTable(page);
        expect(resting.scrolls, where).toBeLessThanOrEqual(0);
        expect(
          resting.pills.every((pill) => pill.inside && pill.whole),
          where,
        ).toBe(true);
        // No column changes width for it, and the other names stay as they were.
        expect(resting.columns, where).toEqual(ordinary.columns);
        expect(long(resting), where).toEqual({
          text: ENDLESS,
          title: ENDLESS,
          whole: false,
          inside: true,
        });
        // Whole, wrapped in its column, while its row has keyboard focus.
        await page.keyboard.press("Shift");
        await page.locator('[data-deployment-row][data-status="active"] a.nz-row-link').focus();
        const focused = await measureTable(page);
        expect(long(focused), `${where} focused`).toMatchObject({ whole: true, inside: true });
        expect(focused.columns, `${where} focused`).toEqual(ordinary.columns);
        expect(focused.scrolls, `${where} focused`).toBeLessThanOrEqual(0);
        expect(await pageOverflow(page), `${where} focused`).toBeLessThanOrEqual(0);
        await page.screenshot({ path: resolve(SHOTS, `deployments-long-name-${width}.png`) });
        await context.close();
      }
    } finally {
      await db`update deployment set project_name = ${PROJECT} where status = 'active'`;
      await db.close();
    }
  }, 300_000);

  test("keyboard focus shows the whole line and why it failed; a click and the pointer don't change the row", async () => {
    const { context, page } = await newPage(1280, "light");
    await open(page, `/${agent.workspace}/dashboard/deployments`);
    const selector = '[data-deployment-row][data-status="active"] a.nz-row-link';
    let focused = false;
    for (let step = 0; step < 40 && !focused; step++) {
      await page.keyboard.press("Tab");
      focused = await page.evaluate(
        (target) => document.activeElement?.matches(target) ?? false,
        selector,
      );
    }
    expect(focused).toBe(true);
    const line = page.locator('[data-deployment-row][data-status="active"] [data-deploy-desc]');
    const shown = await line.evaluate((element) => {
      const text = element.querySelector<HTMLElement>(".nz-deploy-desc-text");
      return {
        whole: text ? text.scrollWidth <= text.clientWidth + 1 : false,
        lines: element.getBoundingClientRect().height,
      };
    });
    expect(shown.whole).toBe(true);
    expect(shown.lines).toBeGreaterThan(24);
    await page.screenshot({ path: resolve(SHOTS, "deployments-focus-light-1280.png") });
    // The failed row: why it failed shows whole, wrapped, when Tab reaches its ⓘ (spec 21.14);
    // Escape puts it away and keeps the focus there.
    const failed = '[data-deployment-row][data-status="failed"]';
    const failedMore = page.locator(`${failed} td.nz-deploy-col-more [data-infotip-button]`);
    let reached = false;
    for (let step = 0; step < 60 && !reached; step++) {
      await page.keyboard.press("Tab");
      reached = await failedMore.evaluate((element) => element === document.activeElement);
    }
    expect(reached).toBe(true);
    const bubble = page.locator(`${failed} td.nz-deploy-col-more [data-infotip-bubble]`);
    await bubble.waitFor({ state: "visible" });
    const error = await page.locator(`${failed} [data-deploy-error]`).evaluate((element) => ({
      whole: element.scrollWidth <= element.clientWidth + 1,
      lines: element.getBoundingClientRect().height,
    }));
    expect(error.whole).toBe(true);
    expect(error.lines).toBeGreaterThan(24);
    await page.keyboard.press("Escape");
    await bubble.waitFor({ state: "hidden" });
    expect(await failedMore.evaluate((element) => element === document.activeElement)).toBe(true);
    // Hover shows the title; the row keeps its one line.
    await page.mouse.click(5, 5);
    expect(await hoverTip(page, line)).toBe(LONG);
    const hovered = await line.evaluate((element) => element.getBoundingClientRect().height);
    expect(hovered).toBeLessThanOrEqual(24);
    // The deployment's own page shows the whole message, commit and trigger.
    await page.locator(selector).click();
    await page.waitForURL(/\/dashboard\/deployments\/[0-9a-f-]{36}$/);
    const facts = (await page.locator(".nz-deployment-facts").textContent()) ?? "";
    expect(facts).toContain(LONG);
    expect(facts).toContain("e7a3c0e");
    expect(facts).toContain("Push");
    expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
    await context.close();
  }, 120_000);

  test("at tablet and phone widths each deployment is two lines", async () => {
    for (const theme of THEMES) {
      for (const width of [375, 390, 768]) {
        const { context, page } = await newPage(width, theme);
        await open(page, `/${agent.workspace}/dashboard/deployments`);
        const where = `${width}px ${theme}`;
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        const rows = await page.evaluate(() => {
          const wrap = document.querySelector<HTMLElement>(".nz-deployments-table");
          if (!wrap) throw new Error("no table");
          const head = wrap.querySelector("thead");
          const visible = (element: Element | null) =>
            element instanceof HTMLElement &&
            element.offsetParent !== null &&
            element.getBoundingClientRect().right <= window.innerWidth + 1 &&
            element.getBoundingClientRect().left >= -1;
          return {
            scrolls: wrap.scrollWidth - wrap.clientWidth,
            headHidden: head ? getComputedStyle(head).display === "none" : true,
            rows: [...wrap.querySelectorAll<HTMLElement>("[data-deployment-row]")].map((row) => ({
              display: getComputedStyle(row).display,
              service: visible(row.querySelector(".nz-deploy-service")),
              project: visible(row.querySelector(".nz-deploy-project")),
              line: visible(row.querySelector("[data-deploy-desc]")),
              status: visible(row.querySelector("[data-status-cell] .nz-pill")),
              more: visible(row.querySelector("td.nz-deploy-col-more [data-infotip-button]")),
              time: visible(row.querySelector(".nz-deploy-col-time time")),
              type: visible(row.querySelector(".nz-type-pill")),
              // Two lines (spec 21.14): the service with the status, then the message with the
              // time and the ⓘ.
              twoLines: (() => {
                const middle = (selector: string) => {
                  const box = row.querySelector(selector)?.getBoundingClientRect();
                  return box ? box.top + box.height / 2 : Number.NaN;
                };
                const near = (a: number, b: number) => Math.abs(a - b) < 8;
                const service = middle(".nz-deploy-cell");
                const pill = middle("[data-status-cell] .nz-pill");
                const message = middle("[data-deploy-desc]");
                const time = middle(".nz-deploy-col-time time");
                const more = middle("td.nz-deploy-col-more [data-infotip-button]");
                return (
                  near(service, pill) &&
                  near(message, time) &&
                  near(message, more) &&
                  message > service + 8
                );
              })(),
            })),
          };
        });
        expect(rows.scrolls, where).toBeLessThanOrEqual(0);
        expect(rows.headHidden, where).toBe(true);
        expect(rows.rows).toHaveLength(4);
        for (const row of rows.rows) {
          expect(row, where).toEqual({
            display: "grid",
            service: true,
            project: true,
            line: true,
            status: true,
            more: true,
            time: true,
            type: false,
            twoLines: true,
          });
        }
        const index = await page.evaluate(() =>
          [...document.querySelectorAll(".nz-deployments-table [data-deploy-desc]")].findIndex(
            (line) =>
              line.closest("[data-deployment-row]")?.getAttribute("data-status") === "active",
          ),
        );
        const line = await measureLine(page, ".nz-deployments-table [data-deploy-desc]", index);
        expect(line, where).toMatchObject({
          cut: true,
          shows: true,
          oneLine: true,
          metaWhole: true,
          metaInside: true,
        });
        // Under the pointer the whole row takes one fill. A fill on each cell would show as
        // strips, with the gaps between the cells left bare.
        const first = page.locator(".nz-deployments-table [data-deployment-row]").first();
        await first.hover({ position: { x: 20, y: 5 } });
        await page.waitForTimeout(300);
        const paint = await first.evaluate((row) => ({
          row: getComputedStyle(row).backgroundColor,
          cells: [...row.children].map((cell) => getComputedStyle(cell).backgroundColor),
        }));
        expect(paint.row, where).not.toBe("rgba(0, 0, 0, 0)");
        expect([...new Set(paint.cells)], where).toEqual(["rgba(0, 0, 0, 0)"]);
        await page.mouse.move(0, 0);
        await page.waitForTimeout(200);
        if (width !== 390) {
          await page.screenshot({ path: resolve(SHOTS, `deployments-${theme}-${width}.png`) });
        }
        await context.close();
      }
    }
  }, 300_000);

  test("the project, environment and status filters keep only what they name, in the address too", async () => {
    // A second project, Blog, with one deployment in its own "development" environment.
    const blog = await agent.owner.call<{ project: { id: string }; environmentId: string }>(
      "POST",
      "/projects",
      { name: "Blog", description: "The blog" },
    );
    const site = await serviceOnHost(agent.stack, agent.owner, blog.environmentId, {
      kind: "application",
      name: "site",
      settings: { servicePort: 3000 },
    });
    const db = database();
    const ids: string[] = [];
    try {
      const [service] = (await db`
        select s.workspace_id, s.app_name, e.name as environment_name
        from service s join environment e on e.id = s.environment_id
        where s.id = ${site.service.id}`) as Record<string, string>[];
      if (!service) throw new Error("The Blog service is missing.");
      const at = new Date(Date.now() - 30 * 60_000);
      const [row] = (await db`
        insert into deployment (workspace_id, service_id, project_id, environment_id, service_kind,
          service_name, app_name, project_name, environment_name, server_id, server_name, status,
          trigger, title, commit_hash, created_at, started_at, finished_at)
        values (${service.workspace_id}, ${site.service.id}, ${blog.project.id}, ${blog.environmentId},
          'application', 'site', ${service.app_name}, 'Blog', ${service.environment_name}, null,
          ${SERVER}, 'active', 'push', 'Show reading time on posts', 'a91c4f0e2d', ${at}, ${at},
          ${new Date(at.getTime() + 47_000)})
        returning id`) as { id: string }[];
      if (row) ids.push(row.id);
      const blogEnvironment = service.environment_name as string;
      const { context, page } = await newPage(1280, "dusk");
      const path = `/${agent.workspace}/dashboard/deployments`;
      const total = () => page.locator("[data-deployments-total]").textContent();
      const rowsBecome = (count: number) =>
        page.waitForFunction(
          (count) => document.querySelectorAll("[data-deployment-row]").length === count,
          count,
        );
      await open(page, path);
      expect(await shownRows(page)).toHaveLength(5);
      expect(await total()).toBe("5 total");
      // The choices: every project by name, every environment name they have.
      const options = (name: string) =>
        page.locator(`select[name="${name}"] option`).allTextContents();
      expect(await options("project")).toEqual(["All projects", "Blog", "Shop"]);
      expect((await options("environment"))[0]).toBe("All environments");
      expect(await options("environment")).toContain(blogEnvironment);
      expect(await options("status")).toContain("All statuses");

      // The filters are in the Filters panel (spec 21.14); none in use, so no count or Clear.
      expect(await page.locator(".nz-deploys-pick .nz-an-count").count()).toBe(0);
      expect(await page.locator(".nz-deploys-clear").count()).toBe(0);
      // A project: by id, so Shop's deployments recorded as "checkout-redesign-v2" are Shop's.
      await pickFilter(page, "project", "Shop");
      await page.waitForURL((url) => url.searchParams.get("project") === agent.projectId);
      await rowsBecome(4);
      expect((await shownRows(page)).map((row) => row.project)).toEqual(Array(4).fill(PROJECT));
      expect(await total()).toBe("4 total");
      // The Filters button counts it and names it on hover; Clear filters shows.
      await page.locator(".nz-deploys-pick .nz-an-count", { hasText: "1 in use" }).waitFor();
      expect(await page.locator(".nz-deploys-pick").getAttribute("title")).toBe("Project: Shop");
      expect(await page.locator(".nz-deploys-clear").count()).toBe(1);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: resolve(SHOTS, "deployments-project-filter-dusk-1280.png") });

      // And an environment Shop's deployments weren't in: none, and the address has both.
      await pickFilter(page, "environment", blogEnvironment);
      await page.waitForURL(
        (url) =>
          url.searchParams.get("project") === agent.projectId &&
          url.searchParams.get("environment") === blogEnvironment,
      );
      await page.locator(".nz-empty-title", { hasText: "No deployments found" }).waitFor();
      expect(await shownRows(page)).toEqual([]);

      // Back to every project: only Blog's deployment is in that environment.
      await pickFilter(page, "project", "All projects");
      await page.waitForURL(
        (url) =>
          !url.searchParams.has("project") &&
          url.searchParams.get("environment") === blogEnvironment,
      );
      await rowsBecome(1);
      expect(await shownRows(page)).toEqual([
        { project: "Blog", environment: blogEnvironment, status: "active" },
      ]);
      expect(await total()).toBe("1 total");

      // From the address: an environment no project has any more still filters, and stays
      // chosen; status and search narrow a project's rows further.
      const filtered = async (query: Record<string, string>) => {
        await open(page, `${path}?${new URLSearchParams(query)}`);
        return shownRows(page);
      };
      expect(await filtered({ environment: ENVIRONMENT })).toHaveLength(4);
      expect(await page.locator('select[name="environment"]').inputValue()).toBe(ENVIRONMENT);
      expect(await filtered({ project: agent.projectId, status: "failed" })).toEqual([
        { project: PROJECT, environment: ENVIRONMENT, status: "failed" },
      ]);
      expect(await page.locator('select[name="status"]').inputValue()).toBe("failed");
      expect(await filtered({ project: blog.project.id, status: "failed" })).toEqual([]);
      expect(await filtered({ project: agent.projectId, q: "second try" })).toEqual([
        { project: PROJECT, environment: ENVIRONMENT, status: "failed" },
      ]);
      expect(await page.locator("[data-deployments-search]").inputValue()).toBe("second try");
      // A project the list doesn't have stays chosen, as "Another project", with nothing in it.
      expect(await filtered({ project: "no-such-project" })).toEqual([]);
      expect(await page.locator('select[name="project"]').inputValue()).toBe("no-such-project");
      expect(await page.locator('select[name="project"] option:checked').textContent()).toBe(
        "Another project",
      );
      await context.close();
    } finally {
      if (ids.length > 0) await db`delete from deployment where id in ${db(ids)}`;
      await db.close();
    }
  }, 180_000);
});

describe("the same rule everywhere (spec 32.18)", () => {
  test("the service's Deployments list", async () => {
    for (const theme of THEMES) {
      for (const width of [375, 1440]) {
        const { context, page } = await newPage(width, theme);
        await open(
          page,
          `/${agent.workspace}/dashboard/projects/${agent.projectId}/${agent.environmentId}/services/${agent.serviceId}`,
        );
        const where = `${width}px ${theme}`;
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        // Closed until someone opens it (spec 50.4).
        await page.locator("details.nz-fold--rows > summary").click({ position: { x: 24, y: 10 } });
        await page.locator(".nz-deploy-row").first().waitFor({ state: "visible" });
        await page.waitForTimeout(300);
        const count = await page.locator(".nz-deploy-row [data-deploy-desc]").count();
        expect(count).toBe(4);
        const line = await measureLine(page, ".nz-deploy-row [data-deploy-desc]", 0);
        expect(line, where).toMatchObject({
          cut: true,
          shows: true,
          oneLine: true,
          metaWhole: true,
          metaInside: true,
        });
        expect(line.title).toBe(`${LONG} · e7a3c0e · Push`);
        await page.locator(".nz-deploy-row").first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(SHOTS, `service-${theme}-${width}.png`) });
        await context.close();
      }
    }
  }, 300_000);

  test("the bell, as rendered and as redrawn in the browser", async () => {
    for (const theme of THEMES) {
      const { context, page } = await newPage(375, theme);
      await open(page, `/${agent.workspace}/dashboard/deployments`);
      await page.locator("[data-bell-button]").click();
      await page.locator("#nz-bell-panel .nz-bell-row").first().waitFor();
      // A row says what happened to which service and when; the commit's message is on the
      // Deployments page (spec 50.5).
      const rows = await bellRows(page);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThanOrEqual(5);
      for (const row of rows) {
        expect(row.text, theme).toMatch(
          /^\S+.* (was deployed|failed to deploy|is deploying|is waiting to deploy|deploy was cancelled)$/,
        );
        expect(row.when).not.toBe("");
        expect(row.title).not.toBe("");
        expect(row.drawn).toBe(true);
      }
      expect(await page.locator("#nz-bell-panel").textContent()).not.toContain(LONG.slice(0, 30));
      expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector("#nz-bell-panel") as Element).opacity === "1",
      );
      await page.screenshot({ path: resolve(SHOTS, `bell-${theme}-375.png`) });
      if (theme === "light") {
        // Opening the bell on data older than 15 seconds draws the list again in the browser.
        await page.keyboard.press("Escape");
        await page.waitForTimeout(16_000);
        const reloaded = page.waitForResponse((response) =>
          response.url().endsWith("/api/v1/deployments/recent"),
        );
        await page.locator("[data-bell-button]").click();
        await reloaded;
        await page.waitForTimeout(300);
        const redrawn = await bellRows(page);
        expect(redrawn.map(({ when: _, ...row }) => row)).toEqual(
          rows.map(({ when: _, ...row }) => row),
        );
      }
      await context.close();
    }
  }, 300_000);

  test("the Agent's deploy summary", async () => {
    agent.model.queue.push(
      { toolCalls: [{ name: "list_deployments", arguments: { service: "web" } }] },
      { deltas: ["Those are the latest deployments of web."] },
    );
    const { context, page } = await newPage(1440, "dusk");
    await open(page, `/${agent.workspace}/dashboard/agent`);
    const box = page.locator("#nz-composer-input");
    await box.fill("Show me the recent deployments of web");
    await box.press("Enter");
    await page.locator(".nz-turn").last().locator(".nz-turn-foot").waitFor({ timeout: 120_000 });
    const session = new URL(page.url()).searchParams.get("session");
    expect(session).toBeTruthy();
    await context.close();
    for (const theme of THEMES) {
      for (const width of [375, 1440]) {
        const opened = await newPage(width, theme, { reducedMotion: theme === "light" });
        await open(opened.page, `/${agent.workspace}/dashboard/agent?session=${session}`);
        await opened.page.locator(".nz-action-deploys").first().waitFor({ timeout: 60_000 });
        const where = `${width}px ${theme}`;
        expect(await pageOverflow(opened.page), where).toBeLessThanOrEqual(0);
        expect(await opened.page.locator(".nz-action-deploy").count()).toBe(4);
        const index = await opened.page.evaluate(() =>
          [...document.querySelectorAll(".nz-action-deploy [data-deploy-desc]")].findIndex((line) =>
            line.textContent?.includes("e7a3c0e"),
          ),
        );
        const line = await measureLine(opened.page, ".nz-action-deploy [data-deploy-desc]", index);
        expect(line, where).toMatchObject({
          cut: true,
          shows: true,
          oneLine: true,
          metaWhole: true,
          metaInside: true,
        });
        expect(line.title).toBe(FULL);
        const sides = await opened.page.evaluate(() =>
          [
            ...document.querySelectorAll<HTMLElement>(
              ".nz-action-deploy-status, .nz-action-deploy-time",
            ),
          ].every(
            (side) =>
              side.scrollWidth <= side.clientWidth + 1 &&
              side.getBoundingClientRect().right <= window.innerWidth + 1,
          ),
        );
        expect(sides, where).toBe(true);
        await opened.page.screenshot({ path: resolve(SHOTS, `agent-${theme}-${width}.png`) });
        if (width === 1440 && theme === "dusk") {
          // Keyboard focus on a row shows its whole line.
          const row = opened.page.locator(".nz-action-deploy").nth(index);
          await opened.page.keyboard.press("Tab");
          await row.focus();
          const whole = await row.evaluate((element) => {
            const text = element.querySelector<HTMLElement>(".nz-deploy-desc-text");
            return text ? text.scrollWidth <= text.clientWidth + 1 : false;
          });
          expect(whole).toBe(true);
        }
        await opened.context.close();
      }
    }
  }, 300_000);

  test("the table stays still while durations tick (spec 32.40)", async () => {
    const db = database();
    const ids: string[] = [];
    try {
      const [service] = (await db`
        select s.id, s.workspace_id, s.name, s.app_name, e.id as environment_id, p.id as project_id
        from service s join environment e on e.id = s.environment_id join project p on p.id = e.project_id
        where s.id = ${agent.serviceId}`) as Record<string, string>[];
      if (!service) throw new Error("The seeded service is missing.");
      // One building deployment (a service has one at a time), started just before ten seconds
      // and then just before a minute.
      const startedAgo = async (seconds: number) => {
        const at = new Date(Date.now() - seconds * 1000);
        await db`update deployment set created_at = ${at}, started_at = ${at} where id = ${ids[0] ?? ""}`;
      };
      const at = new Date();
      const [row] = (await db`
        insert into deployment (workspace_id, service_id, project_id, environment_id, service_kind,
          service_name, app_name, project_name, environment_name, server_id, server_name, status,
          trigger, title, commit_hash, created_at, started_at)
        values (${service.workspace_id}, ${service.id}, ${service.project_id}, ${service.environment_id},
          'application', ${service.name}, ${service.app_name}, ${PROJECT}, ${ENVIRONMENT}, null,
          ${SERVER}, 'building', 'push', 'Building now', 'b0b0b0b0b0', ${at}, ${at})
        returning id`) as { id: string }[];
      if (row) ids.push(row.id);
      for (const width of [1100, 1280, 1440]) {
        const { context, page } = await newPage(width, "dark");
        const where = `${width}px`;
        const measure = () =>
          page.evaluate(() => {
            const heads = [...document.querySelectorAll(".nz-deployments-table thead th")];
            // The running time is in the row's ⓘ (spec 21.14), shown there and kept ticking.
            const ticking = document.querySelector<HTMLElement>(
              '.nz-deployments-table td.nz-deploy-col-more [data-duration-fact]:not([hidden]) [data-duration="running"]',
            );
            return {
              columns: heads.map((th) => {
                const box = th.getBoundingClientRect();
                return `${box.left.toFixed(1)}+${box.width.toFixed(1)}`;
              }),
              text: ticking?.textContent?.trim() ?? null,
            };
          });
        for (const [ago, crossing] of [
          [6, /^1\ds so far$/],
          [55, /^1m \d+s so far$/],
        ] as const) {
          await startedAgo(ago);
          await open(page, `/${agent.workspace}/dashboard/deployments`);
          const first = await measure();
          expect(first.text, where).toMatch(/so far$/);
          const seen = new Set<string>([first.text ?? ""]);
          for (let step = 0; step < 14; step++) {
            await page.waitForTimeout(500);
            const now = await measure();
            expect(now.columns, `${where} from ${ago}s, after ${(step + 1) * 0.5}s`).toEqual(
              first.columns,
            );
            seen.add(now.text ?? "");
          }
          // It did tick, past ten seconds or past a minute.
          const texts = [...seen];
          expect(
            texts.some((text) => crossing.test(text)),
            `${where}: ${texts}`,
          ).toBe(true);
        }
        await page.screenshot({ path: resolve(SHOTS, `ticking-${width}-dark.png`) });
        await context.close();
      }
    } finally {
      if (ids.length > 0) await db`delete from deployment where id in ${db(ids)}`;
      await db.close();
    }
  }, 180_000);

  test("no script or console errors", () => {
    expect(problems).toEqual([]);
  });
});
