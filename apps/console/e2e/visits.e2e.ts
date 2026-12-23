import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { handoffFolder } from "../test-support/fake-runner-link.ts";
import { M10Runner } from "../test-support/m10-runner.ts";
import { serviceOnHost } from "../test-support/servers.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Visits in a project's Logs (spec 37.4), in a real browser against a real stack whose host
 * router log is a pretend one (test-support/m10-runner.ts):
 * - one visitor's requests close together are one row, showing the newest and how many;
 * - a visit spans the project's services; another browser on the same address, or the same one
 *   after 30 quiet minutes, is another visit; a lone request is a plain row;
 * - a visit opens by click and by keyboard: its row gives way to a header (its times, address,
 *   browser and how many) over its requests, newest first and each listed once, lined up with
 *   every other row; each opens the request drawer; the header shuts it again;
 * - the summary still counts requests, the footer counts visits;
 * - at 375, 768 and 1440px in every theme nothing scrolls sideways and an opened visit's
 *   requests sit inside the table.
 * Screenshots go to test-artifacts/visits/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "visits");
const THEMES = ["light", "dark", "dusk"] as const;
type Theme = (typeof THEMES)[number];
const OWNER = { email: "maya@example.com", password: "visits-password-1" };

const CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SAFARI_PHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const MAYA_IP = "203.0.113.9";
const BOT_IP = "198.51.100.4";

let stack: Stack;
let host: M10Runner;
let api: ApiSession;
let browser: Browser;
let logsUrl = "";
const problems: string[] = [];

interface Services {
  web: string;
  api: string;
}

/**
 * Maya's Chrome loads the shop 45 minutes ago (6 requests to the site and its API, one a 502),
 * a bot fetches one page 5 minutes ago, Maya's iPhone on the same address loads one page 3
 * minutes ago, and her Chrome comes back a minute ago (2 requests): four visits.
 */
function seedLog(ids: Services): void {
  const now = Date.now();
  let port = 40000;
  const line = (
    minutesAgo: number,
    seconds: number,
    service: keyof Services,
    path: string,
    fields: Record<string, unknown> = {},
  ) => {
    const id = ids[service];
    port++;
    return JSON.stringify({
      ClientHost: MAYA_IP,
      ClientPort: String(port),
      DownstreamStatus: 200,
      DownstreamContentSize: 2048,
      Duration: 9_000_000,
      OriginStatus: 200,
      RequestHost: service === "web" ? "shop.example.com" : "api.shop.example.com",
      RequestMethod: "GET",
      RequestPath: path,
      RequestProtocol: "HTTP/2.0",
      RequestScheme: "https",
      RouterName: `nz-s-${id}-1a2b3c4d-https@file`,
      ServiceName: `nz-s-${id}-1a2b3c4d@file`,
      StartUTC: new Date(now - minutesAgo * 60_000 + seconds * 1_000).toISOString(),
      entryPointName: "websecure",
      "request_User-Agent": CHROME_MAC,
      ...fields,
    });
  };
  const lines = [
    line(45, 0, "web", "/", { DownstreamStatus: 307, OriginStatus: 307 }),
    line(45, 1, "web", "/shop"),
    line(45, 1, "web", "/_next/static/chunks/main.js"),
    line(45, 2, "api", "/v1/cart"),
    line(45, 2, "api", "/v1/prices", { DownstreamStatus: 502, OriginStatus: 502 }),
    line(45, 3, "web", "/sw.js"),
    line(5, 0, "web", "/robots.txt", { ClientHost: BOT_IP, "request_User-Agent": "curl/8.5.0" }),
    line(3, 0, "web", "/", { "request_User-Agent": SAFARI_PHONE }),
    line(1, 0, "web", "/checkout"),
    line(1, 2, "api", "/v1/orders", { RequestMethod: "POST", DownstreamStatus: 201 }),
  ];
  host.log += `${lines.join("\n")}\n`;
}

async function newPage(
  width: number,
  theme: Theme,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: { width, height: width < 700 ? 812 : 900 },
  });
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: theme, url: stack.consoleUrl },
  ]);
  const page = await context.newPage();
  page.on("pageerror", (error) => problems.push(`${width}px ${theme}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`${width}px ${theme}: ${message.text()}`);
  });
  await page.goto(logsUrl);
  await page.locator("tbody.nz-visit").first().waitFor();
  return { context, page };
}

/** Waits for the rows that just opened to finish fading in (client/reveal.ts, 180ms). */
async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    (document.querySelector(".nz-logs-table")?.getAnimations({ subtree: true }) ?? []).every(
      (animation) => animation.playState !== "running",
    ),
  );
}

/** The visits as the table shows them, top to bottom. */
async function visitRows(page: Page) {
  return page.locator("tbody.nz-visit").evaluateAll((bodies) =>
    bodies.map((body) => {
      const head = body.querySelector<HTMLElement>(":scope > tr");
      const shown = [...body.querySelectorAll<HTMLElement>(":scope > tr")].filter(
        (row) => !row.hidden && row.getClientRects().length > 0,
      );
      return {
        toggle: head?.hasAttribute("data-visit-toggle") ?? false,
        expanded: head?.getAttribute("aria-expanded") ?? null,
        count: body.querySelector(".nz-visit-count")?.textContent ?? null,
        path: `${head?.querySelector(".nz-logs-method")?.textContent?.trim()} ${head?.querySelector(".nz-cut")?.textContent?.trim()}`,
        status: head?.querySelector(".nz-logs-status")?.textContent?.trim() ?? "",
        shownRows: shown.length,
      };
    }),
  );
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  const folder = await handoffFolder("vi");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "vi",
    controlPort: 4251,
    consolePort: 4551,
    databasePrefix: "nz_vi",
    env: { NEARZERO_RUNNER_HANDOFF_DIR: folder },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/skip-invitations");
  host = await M10Runner.joinHost(stack.controlUrl, folder);
  const shop = await api.call<{ project: { id: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "Shop" },
  );
  const web = await serviceOnHost(stack, api, shop.environmentId, {
    kind: "application",
    name: "storefront",
  });
  const backend = await serviceOnHost(stack, api, shop.environmentId, {
    kind: "application",
    name: "orders-api",
  });
  seedLog({ web: web.service.id, api: backend.service.id });
  logsUrl = `${stack.consoleUrl}/acme/dashboard/projects/${shop.project.id}/${shop.environmentId}/logs`;
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  host?.stop();
  await browser?.close();
  await stack?.stop();
});

describe("visits in a project's Logs (spec 37.4)", () => {
  test("one row per visit, the newest first, each showing its newest request and how many", async () => {
    const { context, page } = await newPage(1440, "light");
    expect(await visitRows(page)).toEqual([
      {
        toggle: true,
        expanded: "false",
        count: "2 requests",
        path: "POST api.shop.example.com/v1/orders",
        status: "201",
        shownRows: 1,
      },
      {
        toggle: false,
        expanded: null,
        count: null,
        path: "GET shop.example.com/",
        status: "200",
        shownRows: 1,
      },
      {
        toggle: false,
        expanded: null,
        count: null,
        path: "GET shop.example.com/robots.txt",
        status: "200",
        shownRows: 1,
      },
      {
        toggle: true,
        expanded: "false",
        count: "6 requests",
        path: "GET shop.example.com/sw.js",
        status: "200",
        shownRows: 1,
      },
    ]);
    // The summary counts requests; the footer counts visits.
    const summary = page.locator(".nz-logs-summary .nz-logs-stat").first();
    expect((await summary.locator(".nz-stat-value").textContent())?.trim()).toBe("10");
    expect((await page.locator(".nz-requests-foot > span").first().textContent())?.trim()).toBe(
      "1–4 of 4 visits",
    );
    await context.close();
  }, 120_000);

  test("a visit opens to its visitor and its requests, newest first, across services; each opens the drawer", async () => {
    const { context, page } = await newPage(1440, "light");
    const visit = page.locator("tbody.nz-visit").nth(3);
    const row = visit.locator("tr.nz-visit-row");
    const header = visit.locator("tr.nz-visit-head");
    // Shut, the visit's row lines its method up with every other row's.
    const methodX = (rows: string) =>
      page.evaluate(
        (selector) =>
          [...document.querySelectorAll<HTMLElement>(selector)]
            .filter((el) => el.getClientRects().length > 0)
            .map((el) => Math.round(el.getBoundingClientRect().left)),
        `${rows} .nz-logs-method`,
      );
    const plainX = (await methodX("tbody.nz-visit:not([data-visit]) > tr"))[0] ?? 0;
    expect(plainX).toBeGreaterThan(0);
    expect(await methodX("tr.nz-visit-row")).toEqual([plainX, plainX]);
    await row.click();
    // Opened, the row gives way to the header: the newest request isn't listed twice.
    expect(await row.isHidden()).toBe(true);
    expect(await header.isVisible()).toBe(true);
    expect(await header.getAttribute("aria-expanded")).toBe("true");
    expect(
      (await visit.locator(".nz-visit-span").textContent())?.replace(/\s+/g, " ").trim(),
    ).toMatch(/^\d{2}:\d{2}:\d{2} to \d{2}:\d{2}:\d{2}$/);
    const facts = (await visit.locator(".nz-visit-who").textContent())?.replace(/\s+/g, " ").trim();
    expect(facts).toContain(MAYA_IP);
    expect(facts).toContain("Chrome on macOS");
    expect(facts).toContain("6 requests");
    expect(facts).toContain("1 server error");
    expect(facts).not.toContain("Showing the newest");
    expect(await visit.locator("tr:not([hidden])").count()).toBe(7);
    const requests = visit.locator("tr.nz-visit-request");
    expect(await requests.count()).toBe(6);
    const listed = await requests.evaluateAll((rows) =>
      rows.map((row) => ({
        path: `${row.querySelector(".nz-logs-method")?.textContent?.trim()} ${row.querySelector(".nz-cut")?.textContent?.trim()}`,
        service: row.querySelector(".nz-logs-service")?.textContent?.trim(),
        shown: !(row as HTMLElement).hidden && row.getClientRects().length > 0,
      })),
    );
    expect(listed.map((row) => row.path)).toEqual([
      "GET shop.example.com/sw.js",
      "GET api.shop.example.com/v1/prices",
      "GET api.shop.example.com/v1/cart",
      "GET shop.example.com/_next/static/chunks/main.js",
      "GET shop.example.com/shop",
      "GET shop.example.com/",
    ]);
    expect(new Set(listed.map((row) => row.service))).toEqual(
      new Set(["storefront", "orders-api"]),
    );
    expect(listed.every((row) => row.shown)).toBe(true);
    // Its requests line up with every other row.
    expect(await methodX("tbody[data-open] > tr.nz-visit-request")).toEqual(Array(6).fill(plainX));
    // A request in it opens the drawer, as anywhere else.
    await requests.nth(1).click();
    const drawer = page.locator("#nz-request-drawer");
    await drawer.waitFor({ state: "visible" });
    const url = await drawer.evaluate((dialog) => {
      const term = [...dialog.querySelectorAll("dt")].find((dt) => dt.textContent === "URL");
      return term?.nextElementSibling?.textContent ?? "";
    });
    expect(url).toBe("https://api.shop.example.com/v1/prices");
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    await settled(page);
    await page.screenshot({ path: resolve(SHOTS, "opened-1440-light.png"), fullPage: true });
    // The header shuts it again.
    await header.click();
    expect(await row.isVisible()).toBe(true);
    expect(await header.isHidden()).toBe(true);
    expect(await visit.locator("tr:not([hidden])").count()).toBe(1);
    // A lone request is a plain row: a click opens the drawer.
    await page.locator("tbody.nz-visit").nth(2).locator("tr").click();
    await drawer.waitFor({ state: "visible" });
    await context.close();
  }, 120_000);

  test("Refresh keeps the visits that stand open open", async () => {
    const { context, page } = await newPage(1440, "light");
    const visit = page.locator("tbody.nz-visit").nth(3);
    await visit.locator("tr.nz-visit-row").click();
    await visit.locator("tr.nz-visit-head").waitFor({ state: "visible" });
    const refresh = page.locator("[data-analytics-refresh]");
    // The page's rows are new ones after a refresh.
    await visit.evaluate((body) => body.setAttribute("data-before", ""));
    await refresh.click();
    await page.waitForFunction(() => !document.querySelector("[data-before]"));
    await visit.locator("tr.nz-visit-head").waitFor({ state: "visible" });
    expect(await visit.locator("tr.nz-visit-row").isHidden()).toBe(true);
    expect(await page.locator("tbody.nz-visit[data-open]").count()).toBe(1);
    await context.close();
  }, 60_000);

  test("by keyboard: Enter and Space open and shut a visit", async () => {
    const { context, page } = await newPage(1024, "dark");
    const visit = page.locator("tbody.nz-visit").first();
    const focused = () =>
      page.evaluate(() => (document.activeElement as HTMLElement | null)?.className ?? "");
    await visit.locator("tr.nz-visit-row").focus();
    await page.keyboard.press("Enter");
    // Focus moves to the header that took the row's place.
    expect(await focused()).toContain("nz-visit-head");
    expect(await visit.locator("tr.nz-visit-request:not([hidden])").count()).toBe(2);
    await page.keyboard.press(" ");
    expect(await focused()).toContain("nz-visit-row");
    expect(await visit.locator("tr:not([hidden])").count()).toBe(1);
    // The drawer didn't open for the visit itself.
    expect(await page.locator("#nz-request-drawer").isVisible()).toBe(false);
    await context.close();
  }, 120_000);

  test("at every width and theme, an opened visit stays inside the table and nothing scrolls sideways", async () => {
    for (const width of [375, 768, 1440]) {
      for (const theme of THEMES) {
        const { context, page } = await newPage(width, theme);
        const where = `${width}px ${theme}`;
        await page.locator("tbody.nz-visit").nth(3).locator("tr.nz-visit-row").click();
        const measured = await page.evaluate(() => {
          const wrap = document.querySelector<HTMLElement>(".nz-logs-table") as HTMLElement;
          const box = wrap.getBoundingClientRect();
          const rows = [
            ...document.querySelectorAll<HTMLElement>("tbody.nz-visit tr:not([hidden])"),
          ];
          return {
            page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            table: wrap.scrollWidth - wrap.clientWidth,
            outside: rows.filter((row) => {
              const r = row.getBoundingClientRect();
              return r.left < box.left - 0.5 || r.right > box.right + 0.5;
            }).length,
            opened: rows.filter((row) => row.classList.contains("nz-visit-request")).length,
            factsShown: [...document.querySelectorAll<HTMLElement>(".nz-visit-head")].some(
              (row) => !row.hidden && row.getBoundingClientRect().height > 0,
            ),
          };
        });
        expect(measured, where).toEqual({
          page: 0,
          table: 0,
          outside: 0,
          opened: 6,
          factsShown: true,
        });
        await settled(page);
        await page.screenshot({
          path: resolve(SHOTS, `opened-${width}-${theme}.png`),
          fullPage: true,
        });
        await context.close();
      }
    }
    expect(problems).toEqual([]);
  }, 300_000);
});
