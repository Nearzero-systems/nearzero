import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { type AgentStack, startAgentStack } from "../test-support/agent-stack.ts";

/**
 * Spec 32.18 in the browser: long deployment descriptions don't push the table.
 * - The Deployments page at 1024, 1100, 1130, 1279, 1280 and 1440px in Light, Dark and Dusk: no
 *   sideways scroll (page or table), every column header and every Status pill inside the table
 *   and uncut, the long message cut with an ellipsis on one line, its short commit and trigger
 *   whole after it, and ordinary project, environment and server names ("checkout-redesign-v2",
 *   "production", "Nearzero host") at their natural width, uncut, from 1130px (1100px before
 *   the row menus' column, spec 33.2a). Below it only "production" is sure to stay whole; the
 *   others are cut only as far as needed (Service at its narrowest), their whole text in their
 *   titles.
 * - A pathological project name is cut only so the table stays on the page (Service at its
 *   narrowest, the other names whole), and shows whole on hover (its title) and, wrapped, while
 *   its row has keyboard focus, with no column changing width.
 * - At 375, 390 and 768px: stacked rows (service, one-line description, status and time), with
 *   nothing scrolling sideways.
 * - The whole line on hover (the title) and on keyboard focus (the line wraps), not on a click.
 * - The same in the service's Deployments list, the bell (as rendered and as redrawn by the
 *   browser) and the Agent's deploy summary; and with reduced motion.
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
/** Ordinary names (spec 32.18: natural width): a 20-character project and "production". */
const PROJECT = "checkout-redesign-v2";
const ENVIRONMENT = "production";
const SERVER = "Nearzero host";
const ENDLESS = `customer-portal-${"and-billing-dashboard-".repeat(5)}rewrite`;

let agent: AgentStack;
let browser: Browser;
let base = "";
const problems: string[] = [];

async function seedDeployments(): Promise<void> {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${agent.stack.databaseName}`;
  const db = new SQL(url.toString());
  try {
    const [service] = (await db`
      select s.id, s.workspace_id, s.name, s.app_name, e.id as environment_id, e.name as environment_name,
             p.id as project_id, p.name as project_name
      from service s join environment e on e.id = s.environment_id join project p on p.id = e.project_id
      where s.id = ${agent.serviceId}`) as Record<string, string>[];
    if (!service) throw new Error("The seeded service is missing.");
    const rows: [string, string, string, string | null, number][] = [
      ["active", "push", LONG, "e7a3c0e9d1", 1],
      ["previous", "agent", "Deploy from the Agent", null, 2],
      ["failed", "webhook", `${LONG} (second try)`, "a1b2c3d4e5", 3],
      ["cancelled", "manual", "Manual deployment", null, 4],
    ];
    for (const [status, trigger, title, commit, hoursAgo] of rows) {
      const at = new Date(Date.now() - hoursAgo * 3_600_000);
      await db`
        insert into deployment (workspace_id, service_id, project_id, environment_id, service_kind,
          service_name, app_name, project_name, environment_name, server_id, server_name, status,
          trigger, title, commit_hash, created_at, started_at, finished_at)
        values (${service.workspace_id}, ${service.id}, ${service.project_id}, ${service.environment_id},
          'application', ${service.name}, ${service.app_name}, ${PROJECT},
          ${ENVIRONMENT}, null, ${SERVER}, ${status}, ${trigger}, ${title},
          ${commit}, ${at}, ${at}, ${new Date(at.getTime() + 72_000)})`;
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

describe("the Deployments page (spec 32.18)", () => {
  test("at desktop widths every column shows, Status is never cut and the message is", async () => {
    for (const theme of THEMES) {
      for (const width of [1024, 1100, 1130, 1279, 1280, 1440]) {
        const { context, page } = await newPage(width, theme);
        await open(page, `/${agent.workspace}/dashboard/deployments`);
        const where = `${width}px ${theme}`;
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        const table = await page.evaluate(() => {
          const wrap = document.querySelector<HTMLElement>(".nz-deployments-table");
          if (!wrap) throw new Error("no table");
          const box = wrap.getBoundingClientRect();
          const heads = [...wrap.querySelectorAll<HTMLElement>("thead th")].map((th) => ({
            text: th.textContent?.trim() ?? "",
            inside: th.getBoundingClientRect().right <= box.right + 1,
            whole: th.scrollWidth <= th.clientWidth + 1,
          }));
          const pills = [...wrap.querySelectorAll<HTMLElement>("[data-status-cell] .nz-pill")].map(
            (pill) => ({
              text: pill.textContent ?? "",
              inside: pill.getBoundingClientRect().right <= box.right + 1,
              whole: pill.scrollWidth <= pill.clientWidth + 1,
            }),
          );
          const widths = [...wrap.querySelectorAll<HTMLElement>("tbody tr:first-child td")].map(
            (td) => Math.round(td.getBoundingClientRect().width),
          );
          const names = [...wrap.querySelectorAll<HTMLElement>("tbody .nz-deploy-name")].map(
            (name) => ({
              text: name.textContent ?? "",
              title: name.title,
              whole: name.scrollWidth <= name.clientWidth + 1,
            }),
          );
          // The room the tightest row's message has: about 1em when Service is at its narrowest.
          const message = Math.min(
            ...[...wrap.querySelectorAll<HTMLElement>("tbody .nz-deploy-desc-text")].map(
              (text) => text.clientWidth,
            ),
          );
          return {
            scrolls: wrap.scrollWidth - wrap.clientWidth,
            heads,
            pills,
            widths,
            names,
            message,
            em: Number.parseFloat(getComputedStyle(wrap).fontSize),
            wrap: wrap.clientWidth,
          };
        });
        expect(
          table.scrolls,
          `${where}: ${table.widths.join(" ")} in ${table.wrap}`,
        ).toBeLessThanOrEqual(0);
        expect(table.heads.map((head) => head.text)).toEqual([
          "Service",
          "Type",
          "Project",
          "Environment",
          "Server",
          "Deployed",
          "Duration",
          "Status",
          // The row menus' column (spec 33.2), named for screen readers only.
          "Actions",
        ]);
        for (const head of table.heads) {
          expect(head.inside && head.whole, `${where}: ${head.text}`).toBe(true);
        }
        expect(table.pills.map((pill) => pill.text)).toEqual([
          "Active",
          "Previous version",
          "Error",
          "Cancelled",
        ]);
        for (const pill of table.pills) {
          expect(pill.inside && pill.whole, `${where}: ${pill.text}`).toBe(true);
        }
        // Project, environment and server at their natural width: from 1130px ordinary names
        // aren't cut (1100px before the row menus' column took its 34px, spec 33.2a). Below it
        // they can't all be whole (the columns' natural widths and Service's narrowest add up to
        // more than the page), so "production" stays whole and the others are cut only as far as
        // needed: Service is at its narrowest, its tightest message down to about one letter and
        // its ellipsis. Every cut name keeps its whole text in its title.
        expect(table.names).toHaveLength(12);
        const sizes = `${table.widths.join(" ")} in ${table.wrap}`;
        for (const name of table.names) {
          expect([PROJECT, ENVIRONMENT, SERVER]).toContain(name.text);
          expect(name.title).toBe(name.text);
          if (width >= 1130 || name.text === ENVIRONMENT) {
            expect(name.whole, `${where}: ${name.text} (${sizes})`).toBe(true);
          }
        }
        if (table.names.some((name) => !name.whole)) {
          expect(width, `${where}: a name is cut (${sizes})`).toBeLessThan(1130);
          expect(
            table.message,
            `${where}: Service isn't at its narrowest (${sizes})`,
          ).toBeLessThanOrEqual(table.em * 1.5);
        }
        const active = page.locator(
          '[data-deployment-row][data-status="active"] [data-deploy-desc]',
        );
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
        expect(line.title).toBe(FULL);
        expect(await active.getAttribute("title")).toBe(FULL);
        if (width === 1024 || width === 1440) {
          await page.screenshot({ path: resolve(SHOTS, `deployments-${theme}-${width}.png`) });
        }
        await context.close();
      }
    }
  }, 300_000);

  test("a pathological project name is cut only to keep the table on the page, and shows whole on hover and keyboard focus", async () => {
    const url = new URL(ADMIN_URL);
    url.pathname = `/${agent.stack.databaseName}`;
    const db = new SQL(url.toString());
    await db`update deployment set project_name = ${ENDLESS} where status = 'active'`;
    try {
      for (const width of [1024, 1100, 1130, 1279, 1440]) {
        const { context, page } = await newPage(width, "dusk");
        await open(page, `/${agent.workspace}/dashboard/deployments`);
        const where = `${width}px`;
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        const measure = () =>
          page.evaluate((endless) => {
            const wrap = document.querySelector<HTMLElement>(".nz-deployments-table");
            if (!wrap) throw new Error("no table");
            const box = wrap.getBoundingClientRect();
            const names = [...wrap.querySelectorAll<HTMLElement>("tbody .nz-deploy-name")];
            const long = names.find((name) => name.textContent === endless) as HTMLElement;
            const cell = long.closest("td") as HTMLElement;
            return {
              scrolls: wrap.scrollWidth - wrap.clientWidth,
              pills: [...wrap.querySelectorAll<HTMLElement>("[data-status-cell] .nz-pill")].every(
                (pill) =>
                  pill.getBoundingClientRect().right <= box.right + 1 &&
                  pill.scrollWidth <= pill.clientWidth + 1,
              ),
              // The other names that are whole (at 1024px only "production" can be, see above).
              others: names
                .filter((name) => name !== long && name.scrollWidth <= name.clientWidth + 1)
                .map((name) => name.textContent ?? ""),
              title: long.title,
              whole: long.scrollWidth <= long.clientWidth + 1,
              inside: long.getBoundingClientRect().right <= cell.getBoundingClientRect().right + 1,
              // Cut only as far as needed: Service is at its narrowest (its tightest message
              // down to about one letter and its ellipsis).
              message: Math.min(
                ...[...wrap.querySelectorAll<HTMLElement>("tbody .nz-deploy-desc-text")].map(
                  (text) => text.clientWidth,
                ),
              ),
              em: Number.parseFloat(getComputedStyle(wrap).fontSize),
              widths: [...wrap.querySelectorAll<HTMLElement>("tbody tr:first-child td")].map((td) =>
                Math.round(td.getBoundingClientRect().width),
              ),
            };
          }, ENDLESS);
        const resting = await measure();
        expect(resting, where).toMatchObject({
          scrolls: 0,
          pills: true,
          title: ENDLESS,
          inside: true,
        });
        if (width >= 1130 || width === 1024) {
          expect(resting.others.sort(), where).toEqual(
            width >= 1130
              ? [
                  ...Array(3).fill(PROJECT),
                  ...Array(4).fill(ENVIRONMENT),
                  ...Array(4).fill(SERVER),
                ].sort()
              : Array(4).fill(ENVIRONMENT),
          );
        } else {
          // In between, "production" is sure to be whole; the others may be cut.
          expect(
            resting.others.filter((name) => name === ENVIRONMENT),
            where,
          ).toHaveLength(4);
        }
        expect(resting.message, where).toBeLessThanOrEqual(resting.em * 1.5);
        // Too long for any of these widths: cut, and whole while its row has keyboard focus,
        // wrapped in its column: no column changes width.
        expect(resting.whole, where).toBe(false);
        await page.keyboard.press("Shift");
        await page.locator('[data-deployment-row][data-status="active"] a.nz-row-link').focus();
        expect(await measure(), `${where} focused`).toMatchObject({
          scrolls: 0,
          pills: true,
          whole: true,
          inside: true,
          widths: resting.widths,
        });
        expect(await pageOverflow(page), `${where} focused`).toBeLessThanOrEqual(0);
        await page.screenshot({ path: resolve(SHOTS, `deployments-long-name-${width}.png`) });
        await context.close();
      }
    } finally {
      await db`update deployment set project_name = ${PROJECT} where status = 'active'`;
      await db.close();
    }
  }, 300_000);

  test("keyboard focus shows the whole line; a click and the pointer don't change the row", async () => {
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
    const line = page.locator(`${selector} [data-deploy-desc]`);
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
    // Hover shows the title; the row keeps its one line.
    await page.mouse.click(5, 5);
    await line.hover();
    expect(await line.getAttribute("title")).toBe(FULL);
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

  test("at tablet and phone widths each deployment is a stacked row", async () => {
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
              service: visible(row.querySelector(".nz-deploy-cell > .nz-truncate")),
              line: visible(row.querySelector("[data-deploy-desc]")),
              status: visible(row.querySelector("[data-status-cell] .nz-pill")),
              time: visible(row.querySelector(".nz-deploy-col-time time")),
              type: visible(row.querySelector(".nz-type-pill")),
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
            line: true,
            status: true,
            time: true,
            type: false,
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
        if (width !== 390) {
          await page.screenshot({ path: resolve(SHOTS, `deployments-${theme}-${width}.png`) });
        }
        await context.close();
      }
    }
  }, 300_000);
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
      await page.locator("#nz-bell-panel .nz-bell-card").first().waitFor();
      const index = await page.evaluate(() =>
        [...document.querySelectorAll("#nz-bell-panel [data-deploy-desc]")].findIndex(
          (line) => line.textContent?.includes("e7a3c0e") ?? false,
        ),
      );
      expect(index).toBeGreaterThanOrEqual(0);
      const line = await measureLine(page, "#nz-bell-panel [data-deploy-desc]", index);
      expect(line, theme).toMatchObject({
        cut: true,
        shows: true,
        oneLine: true,
        metaWhole: true,
        metaInside: true,
      });
      expect(line.title).toBe(FULL);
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
        const redrawn = await measureLine(page, "#nz-bell-panel [data-deploy-desc]", index);
        expect(redrawn).toMatchObject({
          cut: true,
          shows: true,
          oneLine: true,
          metaWhole: true,
          metaInside: true,
        });
        expect(redrawn.title).toBe(FULL);
        expect(redrawn.text).toBe(line.text);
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
    const url = new URL(ADMIN_URL);
    url.pathname = `/${agent.stack.databaseName}`;
    const db = new SQL(url.toString());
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
            const ticking = document.querySelector(
              '.nz-deployments-table td[data-duration="running"]',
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
