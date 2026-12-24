import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from "playwright";
import { handoffFolder } from "../test-support/fake-runner-link.ts";
import { M10Runner } from "../test-support/m10-runner.ts";
import { serviceOnHost } from "../test-support/servers.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Spec 32.19 in the browser: in the Analytics request log long paths don't spill into other
 * columns.
 * - In Light, Dark and Dusk at 375, 768, 1024 and 1440px: no sideways scroll (page or table),
 *   every column header visible at 768px and up, stacked rows at 375px, and no cell's drawn text
 *   outside its own cell or over another cell.
 * - The long mp3 request is one line, cut in the middle of its path: the hostname and the file
 *   name's end ("Records_dOA98jg.mp3") whole, with an ellipsis between.
 * - A long hostname keeps its domain; a long client address is cut; the Busy hosts card too.
 * - The full URL on hover (the title) and on keyboard focus (the line wraps); in the drawer
 *   (URL, user agent and referrer whole, nothing wider than the drawer); Copy URL copies it.
 * - Busiest hosts: the long hostname whole on hover and on keyboard focus, at every width.
 * - Everyone who may see the log opens a request's detail and copies its URL (spec 32.19 "Full
 *   text on demand"), not only instance administrators: a member given "See Analytics" and one
 *   project, and the owner of a workspace other than the first, at 375 and 1440px, each seeing
 *   only the requests to their own services; recording and Delete all stay theirs who manage.
 * - The same under reduced motion.
 *
 *   bun test e2e/request-log.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …          (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4191 and 4491 and a database named nz_rl_….
 * The host's router log is a pretend one (test-support/m10-runner.ts). Screenshots go to
 * test-artifacts/request-log/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "request-log");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const THEMES = ["light", "dark", "dusk"] as const;
type Theme = (typeof THEMES)[number];
const WIDTHS = [375, 768, 1024, 1440];

const HOST = "sp.example.in";
const FILE =
  "Tum_Prem_Ho_Tum_Preet_Ho_Meri_Tum_Prem_Ho_Tum_Preet_Ho_Full_Song_With_Lyrics_From_The_Album_Radha_Krishna_Official_Video_By_Saregama_Records_dOA98jg.mp3";
const PATH = `/assets/aistudio/${FILE}`;
const URL_FULL = `https://${HOST}${PATH}`;
const LONG_HOST = "preview-feature-branch-1234-checkout-redesign.apps.staging.example.com";
const IPV6 = "2001:db8:85a3:0000:0000:8a2e:0370:7334";
const AGENT =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/489.0.0.53.81;IABMV/1;]";
const REFERER = `https://l.facebook.com/l.php?u=https%3A%2F%2F${HOST}%2Fassets%2Faistudio%2F${FILE}&h=AT0x9f8e7d6c5b4a3928170f1e2d3c4b5a69788796a5b4c3d2e1f0aabbccddeeff00112233445566778899`;
const QUERY_PATH = `/search?q=${"long+words+".repeat(16)}end&utm_source=newsletter&utm_campaign=december`;

let stack: Stack;
let host: M10Runner;
let api: ApiSession;
let browser: Browser;
const problems: string[] = [];

/** The requests the log holds, newest last: the long ones and some ordinary ones. */
function seedLog(): void {
  const now = Date.now();
  const line = (index: number, fields: Record<string, unknown>) =>
    JSON.stringify({
      ClientHost: `203.0.113.${index + 1}`,
      ClientPort: String(40000 + index),
      DownstreamStatus: 200,
      DownstreamContentSize: 4096,
      RequestContentSize: 0,
      Duration: (12 + index) * 1_000_000,
      OriginStatus: 200,
      RequestHost: "shop.example.com",
      RequestMethod: "GET",
      RequestPath: "/",
      RequestProtocol: "HTTP/2.0",
      RequestScheme: "https",
      RouterName: "nz-web-https@file",
      ServiceName: "nz-web@file",
      ServiceURL: "http://web-abc123:3000",
      StartUTC: new Date(now - (20 - index) * 60_000).toISOString(),
      entryPointName: "websecure",
      TLSVersion: "1.3",
      "request_User-Agent": "Mozilla/5.0 (fake)",
      ...fields,
    });
  const lines = [
    line(0, {
      RequestPath: "/api/items/12",
      RequestMethod: "POST",
      DownstreamStatus: 201,
      RequestContentSize: 1234,
    }),
    line(1, { RequestHost: LONG_HOST, DownstreamStatus: 404, OriginStatus: 404 }),
    line(2, { ClientHost: IPV6, RequestPath: "/api/items/7" }),
    line(3, { RequestPath: QUERY_PATH, DownstreamStatus: 502, OriginStatus: 502 }),
    line(4, { RequestPath: "/" }),
    line(5, {
      RequestHost: HOST,
      RequestPath: PATH,
      DownstreamStatus: 206,
      OriginStatus: 206,
      Duration: 1_234_000_000,
      "request_User-Agent": AGENT,
      request_Referer: REFERER,
    }),
  ];
  host.log += `${lines.join("\n")}\n`;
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

async function newPage(
  width: number,
  theme: Theme,
  options: { reducedMotion?: boolean; session?: ApiSession } = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: { width, height: width < 700 ? 812 : width < 1024 ? 1024 : 900 },
    reducedMotion: options.reducedMotion ? "reduce" : "no-preference",
  });
  await context.addCookies([
    { name: "nz_session", value: (options.session ?? api).sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: theme, url: stack.consoleUrl },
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

/** Analytics' Requests view (spec 21.14), where the request log is. */
async function openAnalytics(page: Page, workspace = "acme"): Promise<void> {
  const response = await page.goto(
    `${stack.consoleUrl}/${workspace}/dashboard/analytics?view=requests`,
    { waitUntil: "load", timeout: 120_000 },
  );
  expect(response?.status()).toBe(200);
  // One row per visit (spec 51.1): open them all, so every request is on the page.
  await page.locator("tbody.nz-visit").first().waitFor();
  for (const row of await page.locator("tr.nz-visit-row").all()) await row.click();
  await page.locator("[data-request]").first().waitFor();
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

/** Analytics' Overview (spec 21.14): the numbers, the chart and the cards. */
async function openOverview(page: Page, workspace = "acme"): Promise<void> {
  const response = await page.goto(`${stack.consoleUrl}/${workspace}/dashboard/analytics`, {
    waitUntil: "load",
    timeout: 120_000,
  });
  expect(response?.status()).toBe(200);
  await page.locator("a.nz-busy-host").first().waitFor();
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

async function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

interface TableMeasure {
  scrolls: number;
  heads: { text: string; shown: boolean; whole: boolean }[];
  rows: number;
  /** Drawn text outside its own cell, or cells drawn over each other. */
  spills: string[];
  display: string;
}

/**
 * Every row's cells: the text each one draws (each text box clipped by the boxes between it and
 * its cell that clip) must sit inside the cell, and no two cells of a row may overlap.
 */
async function measureTable(page: Page): Promise<TableMeasure> {
  return page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>(".nz-logs-table");
    if (!wrap) throw new Error("no table");
    const spills: string[] = [];
    const rows = [...wrap.querySelectorAll<HTMLElement>("tbody tr[data-request]")];
    rows.forEach((row, rowIndex) => {
      const cells = [...row.querySelectorAll<HTMLElement>(":scope > td")];
      const boxes = cells.map((cell) => cell.getBoundingClientRect());
      // On phones the request's cell has no box of its own (spec 51.3): its text sits in the row,
      // and no two pieces of it may be drawn over each other.
      const rowBox = row.getBoundingClientRect();
      const pieces: {
        node: Node;
        text: string;
        left: number;
        right: number;
        top: number;
        bottom: number;
      }[] = [];
      cells.forEach((cell, cellIndex) => {
        const own = boxes[cellIndex] as DOMRect;
        const box = getComputedStyle(cell).display === "contents" ? rowBox : own;
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent?.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) {
            let left = rect.left;
            let right = rect.right;
            let top = rect.top;
            let bottom = rect.bottom;
            for (
              let clip = node.parentElement;
              clip && clip !== cell.parentElement;
              clip = clip.parentElement
            ) {
              if (getComputedStyle(clip).overflowX === "visible") continue;
              const edge = clip.getBoundingClientRect();
              left = Math.max(left, edge.left);
              right = Math.min(right, edge.right);
              top = Math.max(top, edge.top);
              bottom = Math.min(bottom, edge.bottom);
            }
            if (right - left < 0.5 || bottom - top < 0.5) continue;
            pieces.push({ node, text: node.textContent.slice(0, 30), left, right, top, bottom });
            if (
              left < box.left - 0.5 ||
              right > box.right + 0.5 ||
              top < box.top - 0.5 ||
              bottom > box.bottom + 0.5
            ) {
              spills.push(
                `row ${rowIndex} cell ${cellIndex}: "${node.textContent.slice(0, 30)}" draws ${Math.round(left)}–${Math.round(right)} in ${Math.round(box.left)}–${Math.round(box.right)}`,
              );
            }
          }
        }
      });
      pieces.forEach((one, index) => {
        for (const two of pieces.slice(index + 1)) {
          // A cut text has a box for its whole and one for what shows.
          if (one.node === two.node) continue;
          const x = Math.min(one.right, two.right) - Math.max(one.left, two.left);
          const y = Math.min(one.bottom, two.bottom) - Math.max(one.top, two.top);
          if (x > 1 && y > 4) {
            spills.push(
              `row ${rowIndex}: "${one.text}" and "${two.text}" are drawn over each other`,
            );
          }
        }
      });
      for (let a = 0; a < boxes.length; a++) {
        for (let b = a + 1; b < boxes.length; b++) {
          const one = boxes[a] as DOMRect;
          const two = boxes[b] as DOMRect;
          if (one.width === 0 || two.width === 0) continue;
          const x = Math.min(one.right, two.right) - Math.max(one.left, two.left);
          const y = Math.min(one.bottom, two.bottom) - Math.max(one.top, two.top);
          if (x > 1 && y > 1) spills.push(`row ${rowIndex}: cells ${a} and ${b} overlap`);
        }
      }
    });
    const box = wrap.getBoundingClientRect();
    const heads = [...wrap.querySelectorAll<HTMLElement>("thead th")].map((th) => {
      const edge = th.getBoundingClientRect();
      return {
        // biome-ignore lint/performance/useDomNodeTextContent: the header as drawn, not hidden forms.
        text: th.innerText.trim(),
        shown:
          getComputedStyle(th).display !== "none" &&
          edge.width > 0 &&
          edge.left >= box.left - 1 &&
          edge.right <= box.right + 1,
        whole: th.scrollWidth <= th.clientWidth + 1,
      };
    });
    return {
      scrolls: wrap.scrollWidth - wrap.clientWidth,
      heads,
      rows: rows.length,
      spills,
      display: getComputedStyle(rows[0] as HTMLElement).display,
    };
  });
}

interface LineMeasure {
  title: string;
  text: string;
  cut: boolean;
  oneLine: boolean;
  /** The pieces that are drawn whole, by their text. */
  whole: string[];
  inside: boolean;
}

/** How a one-line value draws: cut, on one line, which pieces whole, inside its box. */
async function measureLine(page: Page, selector: string): Promise<LineMeasure> {
  return page.evaluate((selector) => {
    const line = document.querySelector<HTMLElement>(selector);
    if (!line) throw new Error(`no ${selector}`);
    const pieces = [...line.querySelectorAll<HTMLElement>(":scope > [data-cut]")];
    const box = line.getBoundingClientRect();
    const height = Number.parseFloat(getComputedStyle(line).lineHeight) || 16;
    let clip: HTMLElement | null = line.parentElement;
    while (clip && getComputedStyle(clip).overflowX === "visible") clip = clip.parentElement;
    const clipBox = (clip ?? document.documentElement).getBoundingClientRect();
    return {
      title: line.title,
      text: line.textContent ?? "",
      cut: pieces.some((piece) => piece.scrollWidth > piece.clientWidth + 1),
      oneLine: box.height <= height * 1.5,
      whole: pieces
        .filter((piece) => piece.scrollWidth <= piece.clientWidth + 1 && piece.clientWidth > 0)
        .map((piece) => piece.textContent ?? ""),
      inside:
        box.right <= Math.min(clipBox.right, window.innerWidth) + 1 &&
        pieces.every((piece) => piece.getBoundingClientRect().right <= box.right + 1),
    };
  }, selector);
}

const MP3 = `tr[aria-label*="${FILE.slice(-30)}"] .nz-request-cell .nz-cut`;
const LONG_HOST_ROW = `tr[aria-label*="${LONG_HOST}"] .nz-request-cell .nz-cut`;
/** The IPv6 request: its drawer names its client whole. */
const IPV6_ROW = `tr[data-request*="${IPV6}"]`;

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  const folder = await handoffFolder("rl");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "rl",
    controlPort: 4191,
    consolePort: 4491,
    databasePrefix: "nz_rl",
    env: { NEARZERO_RUNNER_HANDOFF_DIR: folder },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  host = await M10Runner.joinHost(stack.controlUrl, folder);
  seedLog();
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  host?.stop();
  await browser?.close();
  await stack?.stop();
});

describe("the request log (spec 32.19)", () => {
  test("no cell draws over another, nothing scrolls sideways, and the long path is cut in its middle", async () => {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(width, theme);
        await openAnalytics(page);
        const where = `${width}px ${theme}`;
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        const table = await measureTable(page);
        expect(table.rows, where).toBe(6);
        expect(table.scrolls, where).toBeLessThanOrEqual(0);
        expect(table.spills, where).toEqual([]);
        if (width >= 640) {
          expect(table.display, where).toBe("table-row");
          expect(table.heads.map((head) => head.text)).toEqual([
            "Time",
            "Status",
            "Service",
            "Request",
            "Country",
            "Duration",
          ]);
          for (const head of table.heads) {
            expect(head.shown && head.whole, `${where}: ${head.text}`).toBe(true);
          }
        } else {
          // Stacked rows; the header keeps only the Time sort.
          expect(table.display, where).toBe("grid");
          expect(table.heads.filter((head) => head.shown).map((head) => head.text)).toEqual([
            "Time",
          ]);
        }
        const mp3 = await measureLine(page, MP3);
        expect(mp3, where).toMatchObject({ cut: true, oneLine: true, inside: true });
        expect(mp3.title).toBe(URL_FULL);
        expect(mp3.text).toBe(`${HOST}${PATH}`);
        // The hostname and the file name's end are drawn whole; the cut is between them. Phones
        // leave the hostname to the drawer (spec 51.3).
        if (width >= 640) expect(mp3.whole, where).toContain(HOST);
        else expect(mp3.whole, where).not.toContain(HOST);
        expect(mp3.whole, where).toContain("_Records_dOA98jg.mp3");
        const longHost = await measureLine(page, LONG_HOST_ROW);
        if (width >= 640) {
          expect(longHost, where).toMatchObject({ oneLine: true, inside: true });
          expect(longHost.whole, where).toContain(".example.com");
        }
        // The long IPv6 client: whole in the request's drawer, inside the window.
        await page.locator(IPV6_ROW).click();
        const client = page.locator("#nz-request-drawer dd", { hasText: IPV6 }).first();
        await client.waitFor({ state: "visible" });
        const clientBox = await client.boundingBox();
        expect(
          clientBox !== null && clientBox.x >= 0 && clientBox.x + clientBox.width <= width,
          where,
        ).toBe(true);
        await page.keyboard.press("Escape");
        await page.locator("#nz-request-drawer").waitFor({ state: "hidden" });
        await page.locator(".nz-requests-card").scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(SHOTS, `requests-${theme}-${width}.png`) });
        // The Busy hosts card, on the Overview: the long hostname on one line inside its card,
        // its domain kept.
        await openOverview(page);
        const busy = await page.evaluate((name) => {
          const line = [...document.querySelectorAll<HTMLElement>(".nz-busy-host .nz-cut")].find(
            (item) => item.title === name,
          );
          if (!line) throw new Error("no busy host");
          const card = (line.closest(".nz-busy-host") as HTMLElement).getBoundingClientRect();
          const box = line.getBoundingClientRect();
          const count = line.nextElementSibling?.getBoundingClientRect();
          return {
            inside: box.left >= card.left && box.right <= card.right + 0.5,
            apart: count ? count.left >= box.right - 0.5 && count.right <= card.right + 0.5 : false,
            oneLine: box.height <= 20,
            kept: line.lastElementChild?.textContent ?? "",
          };
        }, LONG_HOST);
        expect(busy, where).toEqual({
          inside: true,
          apart: true,
          oneLine: true,
          kept: ".example.com",
        });
        expect(await pageOverflow(page), `${where} overview`).toBeLessThanOrEqual(0);
        await context.close();
      }
    }
  }, 600_000);

  test("hover shows the full URL; keyboard focus shows it wrapped, still inside its cell", async () => {
    for (const width of [375, 1024]) {
      const { context, page } = await newPage(width, "dusk");
      await openAnalytics(page);
      const line = page.locator(MP3);
      expect(await hoverTip(page, line)).toBe(URL_FULL);
      const hovered = await measureLine(page, MP3);
      expect(hovered.oneLine).toBe(true);
      // Tab to the mp3 row.
      const row = `tr[aria-label*="${FILE.slice(-30)}"]`;
      let focused = false;
      for (let step = 0; step < 60 && !focused; step++) {
        await page.keyboard.press("Tab");
        focused = await page.evaluate(
          (target) => document.activeElement?.matches(target) ?? false,
          row,
        );
      }
      expect(focused).toBe(true);
      const shown = await page.evaluate((selector) => {
        const element = document.querySelector<HTMLElement>(selector) as HTMLElement;
        // Phones: the text sits in the row, not in a cell with a box (spec 51.3).
        const cell = element.closest(innerWidth < 640 ? "tr" : "td") as HTMLElement;
        return {
          whole: element.scrollWidth <= element.clientWidth + 1,
          lines: element.getBoundingClientRect().height,
          inside: element.getBoundingClientRect().right <= cell.getBoundingClientRect().right + 1,
          text: element.textContent ?? "",
        };
      }, MP3);
      expect(shown.whole, `${width}px`).toBe(true);
      expect(shown.lines, `${width}px`).toBeGreaterThan(24);
      expect(shown.inside, `${width}px`).toBe(true);
      expect(shown.text).toBe(`${HOST}${PATH}`);
      const table = await measureTable(page);
      expect(table.spills, `${width}px focused`).toEqual([]);
      expect(table.scrolls).toBeLessThanOrEqual(0);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: resolve(SHOTS, `focus-dusk-${width}.png`) });
      await context.close();
    }
  }, 120_000);

  test("the drawer shows the whole request, user agent and referrer; Copy URL copies the full URL", async () => {
    for (const theme of THEMES) {
      for (const width of [375, 1440]) {
        const { context, page } = await newPage(width, theme);
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: stack.consoleUrl,
        });
        await openAnalytics(page);
        await page.locator(MP3).click();
        const drawer = page.locator("#nz-request-drawer");
        await drawer.waitFor({ state: "visible" });
        await page.waitForTimeout(400);
        const where = `${width}px ${theme}`;
        const facts = await page.evaluate(() => {
          const dialog = document.querySelector<HTMLElement>("#nz-request-drawer") as HTMLElement;
          const box = dialog.getBoundingClientRect();
          const value = (label: string) => {
            const term = [...dialog.querySelectorAll("dt")].find((dt) => dt.textContent === label);
            const detail = term?.nextElementSibling as HTMLElement | undefined;
            return {
              text: detail?.textContent ?? "",
              inside: detail
                ? detail.getBoundingClientRect().right <= box.right + 0.5 &&
                  detail.scrollWidth <= detail.clientWidth + 1
                : false,
            };
          };
          const body = dialog.querySelector<HTMLElement>(".nz-sheet-body") as HTMLElement;
          return {
            url: value("URL"),
            path: value("Path"),
            agent: value("User agent"),
            referer: value("Referer"),
            scrolls: body.scrollWidth - body.clientWidth,
            insideScreen: box.right <= window.innerWidth + 0.5 && box.left >= -0.5,
          };
        });
        expect(facts.url, where).toEqual({ text: URL_FULL, inside: true });
        expect(facts.path, where).toEqual({ text: PATH, inside: true });
        expect(facts.agent, where).toEqual({ text: AGENT, inside: true });
        expect(facts.referer, where).toEqual({ text: REFERER, inside: true });
        expect(facts.scrolls, where).toBeLessThanOrEqual(0);
        expect(facts.insideScreen, where).toBe(true);
        // The first line: the request on one line, cut in the middle, then Copy URL.
        const summary = await measureLine(page, "[data-request-summary] .nz-cut");
        expect(summary, where).toMatchObject({ oneLine: true, inside: true });
        expect(summary.title).toBe(URL_FULL);
        expect(summary.whole, where).toContain("_Records_dOA98jg.mp3");
        const head = await page.evaluate(() => {
          const sheet = document.querySelector("#nz-request-drawer") as HTMLElement;
          const box = sheet.getBoundingClientRect();
          return [
            ...sheet.querySelectorAll<HTMLElement>(".nz-request-line > *, .nz-sheet-head > *"),
          ].every(
            (item) =>
              item.getBoundingClientRect().right <= box.right + 0.5 &&
              item.scrollWidth <= item.clientWidth + 1,
          );
        });
        expect(head, where).toBe(true);
        await page.screenshot({ path: resolve(SHOTS, `drawer-${theme}-${width}.png`) });
        await drawer.getByRole("button", { name: "Copy URL" }).click();
        await page.locator(".nz-toast", { hasText: "Copied" }).last().waitFor();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(URL_FULL);
        await context.close();
      }
    }
  }, 300_000);

  test("a request without a body says None, never 0 B; one with a body says how big it was (spec 13.2)", async () => {
    const { context, page } = await newPage(1440, "dark");
    await openAnalytics(page);
    const drawer = page.locator("#nz-request-drawer");
    const facts = async (path: string) => {
      await page.locator(`tr[data-request*='"${path}"']`).first().click();
      await drawer.waitFor({ state: "visible" });
      const rows = await drawer
        .locator('[data-request-facts="request"] :is(dt, dd)')
        .allTextContents();
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      return rows;
    };
    const get = await facts("/api/items/7");
    expect(get[get.indexOf("Body") + 1]).toBe("None");
    expect(get).not.toContain("Size");
    expect(get).not.toContain("0 B");
    const post = await facts("/api/items/12");
    expect(post[post.indexOf("Body") + 1]).toBe("1.2 KB");
    await context.close();
  }, 120_000);

  test("Busiest hosts: the long hostname shows whole on hover and on keyboard focus, at every width", async () => {
    for (const width of [375, 768, 1024, 1280, 1440]) {
      const { context, page } = await newPage(width, "dusk");
      await openOverview(page);
      const where = `${width}px`;
      const link = page.locator("a.nz-busy-host").filter({
        has: page.locator(`.nz-cut[title="${LONG_HOST}"]`),
      });
      const measure = () =>
        link.evaluate((element) => {
          const line = element.querySelector<HTMLElement>(".nz-cut") as HTMLElement;
          const card = element.getBoundingClientRect();
          const pieces = [...line.querySelectorAll<HTMLElement>(":scope > [data-cut]")];
          const box = line.getBoundingClientRect();
          return {
            whole:
              line.scrollWidth <= line.clientWidth + 1 &&
              pieces.every((piece) => piece.scrollWidth <= piece.clientWidth + 1),
            inside: box.left >= card.left - 0.5 && box.right <= card.right + 0.5,
            text: line.textContent ?? "",
            focusVisible: element.matches(":focus-visible"),
          };
        });
      // Cut on one line where the card is narrow, the whole hostname on hover.
      if (width === 375) expect((await measure()).whole, where).toBe(false);
      expect(await hoverTip(page, link.locator(".nz-cut"))).toBe(LONG_HOST);
      // Keyboard focus shows it whole, wrapped inside its card.
      await page.keyboard.press("Shift");
      await link.focus();
      expect(await measure(), where).toEqual({
        whole: true,
        inside: true,
        text: LONG_HOST,
        focusVisible: true,
      });
      expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
      await page.locator(".nz-analytics-grid").scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(SHOTS, `busy-host-focus-${width}.png`) });
      await context.close();
    }
  }, 300_000);

  test("Copy URL works on plain HTTP too (no clipboard API)", async () => {
    const { context, page } = await newPage(1024, "light");
    await context.addInitScript(`(() => {
      for (const [owner, name] of [[Navigator.prototype, "clipboard"]]) {
        try { delete owner[name]; } catch {}
      }
      window.__copied = [];
      const exec = document.execCommand.bind(document);
      document.execCommand = (command, ...rest) => {
        if (command === "copy") {
          const field = document.activeElement;
          window.__copied.push(field && "value" in field ? field.value : "");
        }
        return exec(command, ...rest);
      };
    })();`);
    await openAnalytics(page);
    await page.locator(MP3).click();
    const drawer = page.locator("#nz-request-drawer");
    await drawer.waitFor({ state: "visible" });
    await drawer.getByRole("button", { name: "Copy URL" }).click();
    await page.locator(".nz-toast").last().waitFor();
    expect(
      await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied),
    ).toEqual([URL_FULL]);
    await context.close();
  }, 120_000);

  test("under reduced motion the layout is the same and the drawer opens at once", async () => {
    for (const width of [375, 1440]) {
      const { context, page } = await newPage(width, "dark", { reducedMotion: true });
      await openAnalytics(page);
      const table = await measureTable(page);
      expect(table.spills).toEqual([]);
      expect(table.scrolls).toBeLessThanOrEqual(0);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
      const mp3 = await measureLine(page, MP3);
      expect(mp3).toMatchObject({ cut: true, oneLine: true, inside: true });
      await page.locator(MP3).click();
      await page.locator("#nz-request-drawer").waitFor({ state: "visible" });
      const timing = await page.evaluate(() => {
        const sheet = document.querySelector("#nz-request-drawer") as HTMLElement;
        const row = document.querySelector(".nz-request-row") as HTMLElement;
        const longest = (element: Element) =>
          Math.max(
            ...getComputedStyle(element)
              .transitionDuration.split(",")
              .map((value) => Number.parseFloat(value) || 0),
            ...getComputedStyle(element)
              .animationDuration.split(",")
              .map((value) => Number.parseFloat(value) || 0),
          );
        return { sheet: longest(sheet), row: longest(row) };
      });
      expect(timing).toEqual({ sheet: 0, row: 0 });
      await context.close();
    }
  }, 120_000);

  test("no script or console errors", () => {
    expect(problems).toEqual([]);
  });
});

/** Someone who may see the log but not manage it, and what they should find in it. */
interface Viewer {
  who: string;
  session: ApiSession;
  workspace: string;
  /** The hostnames of their services: the only requests they see. */
  hosts: string[];
  /** The request they open, by a piece of its row's label, and its full URL. */
  row: string;
  url: string;
}

/** A hostname of a service, as connecting one leaves it (its routes don't matter here). */
async function hostnameOf(db: SQL, serviceId: string, name: string): Promise<void> {
  await db`
    insert into hostname (workspace_id, host, source, service_id, target)
    select workspace_id, ${name}, 'own', id, 'host' from service where id = ${serviceId}`;
}

/**
 * Mia, a member of Acme given "See Analytics" and the Shop project, whose service answers
 * shop.example.com; and Owen, a member of Acme given nothing, who owns his own workspace (not the
 * first, so he doesn't administer the install), whose service answers the mp3's host and the
 * long hostname.
 */
async function seedViewers(): Promise<Viewer[]> {
  const db = new SQL(stack.env.DATABASE_URL as string);
  try {
    const shop = await api.call<{ project: { id: string }; environmentId: string }>(
      "POST",
      "/projects",
      { name: "Shop" },
    );
    const shopService = await serviceOnHost(stack, api, shop.environmentId, {
      kind: "application",
      name: "shop",
    });
    await hostnameOf(db, shopService.service.id, "shop.example.com");
    const mia = await api.call<{ member: { person: { id: string } } }>(
      "POST",
      "/workspace/members",
      { email: "mia@example.com", role: "member", password: "member-password-1" },
    );
    await api.call("PUT", `/workspace/members/${mia.member.person.id}/access`, {
      capabilities: ["analytics.see"],
      scope: { projectIds: [shop.project.id] },
    });
    const miaSession = await ApiSession.signIn(
      stack.consoleUrl,
      "mia@example.com",
      "member-password-1",
    );
    await miaSession.call("POST", "/onboarding/name", { name: "Mia" }).catch(() => {});

    const owen = await api.call<{ member: { person: { id: string } } }>(
      "POST",
      "/workspace/members",
      { email: "owen@example.com", role: "member", password: "member-password-2" },
    );
    const owenSession = await ApiSession.signIn(
      stack.consoleUrl,
      "owen@example.com",
      "member-password-2",
    );
    await owenSession.call("POST", "/onboarding/name", { name: "Owen" }).catch(() => {});
    const [own] = (await db`
      select workspace_id from membership
      where person_id = ${owen.member.person.id} and role = 'owner'`) as { workspace_id: string }[];
    if (!own) throw new Error("Owen has no workspace of his own.");
    await owenSession.call("POST", `/workspaces/${own.workspace_id}/switch`);
    const owenWorkspace = (
      await owenSession.call<{ workspace: { slug: string } }>("GET", "/workspace")
    ).workspace.slug;
    const blog = await owenSession.call<{ project: { id: string }; environmentId: string }>(
      "POST",
      "/projects",
      { name: "Blog" },
    );
    const blogService = await serviceOnHost(stack, owenSession, blog.environmentId, {
      kind: "application",
      name: "blog",
    });
    await hostnameOf(db, blogService.service.id, HOST);
    await hostnameOf(db, blogService.service.id, LONG_HOST);
    return [
      {
        who: "a member with See Analytics",
        session: miaSession,
        workspace: "acme",
        hosts: ["shop.example.com"],
        row: "utm_campaign=december",
        url: `https://shop.example.com${QUERY_PATH}`,
      },
      {
        who: "the owner of a second workspace",
        session: owenSession,
        workspace: owenWorkspace,
        hosts: [HOST, LONG_HOST].sort(),
        row: FILE.slice(-30),
        url: URL_FULL,
      },
    ];
  } finally {
    await db.close();
  }
}

describe("everyone who may see the log opens a request (spec 32.19 Full text on demand)", () => {
  let viewers: Viewer[] = [];

  beforeAll(async () => {
    viewers = await seedViewers();
  }, 120_000);

  test("a member with See Analytics and a second workspace's owner open the detail and copy the URL, at 375 and 1440px; managing stays out of reach", async () => {
    for (const viewer of viewers) {
      for (const [width, theme] of [
        [375, "light"],
        [1440, "dusk"],
      ] as const) {
        const where = `${viewer.who}, ${width}px ${theme}`;
        const { context, page } = await newPage(width, theme, { session: viewer.session });
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: stack.consoleUrl,
        });
        await openAnalytics(page, viewer.workspace);
        // Only the requests to their own services.
        const hosts = await page.evaluate(() => [
          ...new Set(
            [...document.querySelectorAll<HTMLElement>("tr[data-request]")].map(
              (row) => (JSON.parse(row.dataset.request ?? "{}") as { host: string }).host,
            ),
          ),
        ]);
        expect(hosts.sort(), where).toEqual(viewer.hosts);
        // Recording and Delete all are the install's: not offered, and not on the page.
        expect(await page.locator("#nz-analytics-logging, #nz-analytics-delete").count()).toBe(0);
        expect(
          await page
            .getByRole("button", { name: /request logging|Delete all request logs/ })
            .count(),
          where,
        ).toBe(0);
        // The row opens the detail: by keyboard on a phone, by a click on a desktop.
        const row = page.locator(`tr[aria-label*="${viewer.row}"]`);
        if (width < 640) {
          await row.focus();
          await page.keyboard.press("Enter");
        } else {
          await row.locator(".nz-request-cell .nz-cut").click();
        }
        const drawer = page.locator("#nz-request-drawer");
        await drawer.waitFor({ state: "visible" });
        await page.waitForTimeout(400);
        const facts = await page.evaluate(() => {
          const dialog = document.querySelector<HTMLElement>("#nz-request-drawer") as HTMLElement;
          const box = dialog.getBoundingClientRect();
          const term = [...dialog.querySelectorAll("dt")].find((dt) => dt.textContent === "URL");
          const detail = term?.nextElementSibling as HTMLElement | undefined;
          const body = dialog.querySelector<HTMLElement>(".nz-sheet-body") as HTMLElement;
          return {
            url: detail?.textContent ?? "",
            inside: detail
              ? detail.getBoundingClientRect().right <= box.right + 0.5 &&
                detail.scrollWidth <= detail.clientWidth + 1
              : false,
            scrolls: body.scrollWidth - body.clientWidth,
            insideScreen: box.right <= window.innerWidth + 0.5 && box.left >= -0.5,
          };
        });
        expect(facts, where).toEqual({
          url: viewer.url,
          inside: true,
          scrolls: 0,
          insideScreen: true,
        });
        await page.screenshot({
          path: resolve(SHOTS, `drawer-viewer-${viewer.workspace}-${theme}-${width}.png`),
        });
        await drawer.getByRole("button", { name: "Copy URL" }).click();
        await page.locator(".nz-toast", { hasText: "Copied" }).last().waitFor();
        expect(await page.evaluate(() => navigator.clipboard.readText()), where).toBe(viewer.url);
        await context.close();
      }
    }
    expect(problems).toEqual([]);
  }, 300_000);
});
