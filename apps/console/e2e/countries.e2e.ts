import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildCountryTable,
  COUNTRY_MESSAGES,
  encodeCountryTable,
  parseRegistryFile,
  REGISTRY_SOURCES,
} from "@nearzero/shared";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from "playwright";
import { handoffFolder } from "../test-support/fake-runner-link.ts";
import { M10Runner } from "../test-support/m10-runner.ts";
import { serviceOnHost } from "../test-support/servers.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Spec 32.20 in the browser: countries in the Analytics request log.
 * - In Light, Dark and Dusk at 375, 768, 1024, 1280 and 1440px: a Country column (flag and name,
 *   with name and code on hover; from 640 to 1279px flag and code, the name on hover and while
 *   the row has keyboard focus, spec 32.23c; Private, Unknown, and "—" for a request from before
 *   countries were saved)
 *   with no cell drawing over another, nothing scrolling sideways, every header shown at 640px
 *   and up and stacked rows on phones (32.19's layout kept); a long country name cut inside its
 *   cell; the "Top countries" card beside Busiest hosts with requests and errors per country and
 *   the accuracy note; and the country filter, which narrows the table.
 * - Clicking a country in the card filters by it; the drawer shows the country with its code.
 * - A long country name ("U.S. Outlying Islands") shows whole on hover (its title) and while its
 *   row has keyboard focus, wrapped inside its cell, at every width (spec 32.19).
 * - A member given "See Analytics" and the owner of a second workspace open a request's detail,
 *   with its country, at 375 and 1440px, and see only their own services' requests and
 *   countries (spec 32.19 "Full text on demand").
 * - The same layout under reduced motion; no script or console errors.
 *
 *   bun test e2e/countries.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …        (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4192 and 4492 and a database named nz_ct_…. The
 * country table is built from the small registry fixtures (packages/shared/test/fixtures), plus
 * one long-named country, and given to the control plane with NEARZERO_COUNTRY_TABLE; the
 * host's router log is a pretend one. Screenshots go to test-artifacts/countries/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const FIXTURES = resolve(CONSOLE_ROOT, "../../packages/shared/test/fixtures/country-table");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "countries");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const THEMES = ["light", "dark", "dusk"] as const;
type Theme = (typeof THEMES)[number];
// The four widths the design rules name, and 1280, where the names come back.
const WIDTHS = [375, 768, 1024, 1280, 1440];

const LONG_PATH =
  "/assets/aistudio/Tum_Prem_Ho_Tum_Preet_Ho_Full_Song_With_Lyrics_From_The_Album_Radha_Krishna_Official_Video_By_Saregama_Records_dOA98jg.mp3";
const LONG_HOST = "preview-feature-branch-1234-checkout-redesign.apps.staging.example.com";
const IPV6 = "2001:4860:85a3:0000:0000:8a2e:0370:7334";

/** Each request's client, what the page should call its country, and its code on hover. */
const ROWS = [
  { client: "8.8.8.8", name: "United States", code: "US", flag: "\u{1F1FA}\u{1F1F8}" },
  { client: "193.0.0.10", name: "Netherlands", code: "NL", flag: "\u{1F1F3}\u{1F1F1}" },
  { client: "133.0.0.5", name: "Japan", code: "JP", flag: "\u{1F1EF}\u{1F1F5}", status: 404 },
  { client: "200.160.0.9", name: "Brazil", code: "BR", flag: "\u{1F1E7}\u{1F1F7}", status: 502 },
  {
    client: IPV6,
    name: "United States",
    code: "US",
    flag: "\u{1F1FA}\u{1F1F8}",
    path: LONG_PATH,
    host: "sp.example.in",
  },
  { client: "10.0.0.4", name: "Private", code: "", flag: "" },
  { client: "9.9.9.9", name: "Unknown", code: "", flag: "" },
  {
    client: "45.0.0.9",
    name: "U.S. Outlying Islands",
    code: "UM",
    flag: "\u{1F1FA}\u{1F1F2}",
    host: LONG_HOST,
  },
  { client: "196.216.0.5", name: "South Africa", code: "ZA", flag: "\u{1F1FF}\u{1F1E6}" },
] as const;
const OLD_CLIENT = "1.1.1.1";

let stack: Stack;
let host: M10Runner;
let api: ApiSession;
let browser: Browser;
let tableDir: string;
const problems: string[] = [];

/** The fixtures' table, plus a block for a country with a long name. */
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

async function writeTable(): Promise<string> {
  const files = await Promise.all(
    REGISTRY_SOURCES.map(async (source) => {
      let text = await readFile(join(FIXTURES, `delegated-${source.id}-extended-latest`), "utf8");
      if (source.id === "arin") text += "arin|UM|ipv4|45.0.0.0|256|20200101|assigned|x\n";
      return { source, parsed: parseRegistryFile(text) };
    }),
  );
  tableDir = await mkdtemp(join(tmpdir(), "nz-ct-e2e-"));
  const path = join(tableDir, "countries.bin");
  await writeFile(path, encodeCountryTable(buildCountryTable(files, new Date().toISOString())));
  return path;
}

function seedLog(): void {
  const now = Date.now();
  const line = (at: number, fields: Record<string, unknown>) =>
    JSON.stringify({
      ClientPort: "40000",
      DownstreamStatus: 200,
      DownstreamContentSize: 4096,
      Duration: 12_000_000,
      OriginStatus: 200,
      RequestHost: "shop.example.com",
      RequestMethod: "GET",
      RequestPath: "/",
      RequestProtocol: "HTTP/2.0",
      RequestScheme: "https",
      RouterName: "nz-web-https@file",
      ServiceName: "nz-web@file",
      StartUTC: new Date(at).toISOString(),
      entryPointName: "websecure",
      TLSVersion: "1.3",
      ...fields,
    });
  const lines = [
    // Recorded before countries were: two hours ago, before the control plane started.
    line(now - 2 * 3_600_000, { ClientHost: OLD_CLIENT, RequestPath: "/old" }),
    ...ROWS.map((row, index) =>
      line(now - (ROWS.length - index) * 100, {
        ClientHost: row.client,
        RequestPath: "path" in row ? row.path : `/page/${index}`,
        ...("host" in row ? { RequestHost: row.host } : {}),
        ...("status" in row ? { DownstreamStatus: row.status, OriginStatus: row.status } : {}),
      }),
    ),
  ];
  host.log += `${lines.join("\n")}\n`;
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

/**
 * Analytics' Requests view (spec 21.14), where the request log is: `query` is added to
 * `?view=requests`.
 */
async function openAnalytics(page: Page, query = "", workspace = "acme"): Promise<void> {
  const extra = query.replace(/^\?/, "");
  const response = await page.goto(
    `${stack.consoleUrl}/${workspace}/dashboard/analytics?view=requests${extra ? `&${extra}` : ""}`,
    { waitUntil: "load", timeout: 120_000 },
  );
  expect(response?.status()).toBe(200);
  // One row per visit (spec 51.1): open them all, so every request is on the page.
  await page.locator("tbody.nz-visit").first().waitFor();
  for (const row of await page.locator("tr.nz-visit-row").all()) await row.click();
  await page.locator("[data-request]").first().waitFor();
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

/** Analytics' Overview (spec 21.14): the numbers, the chart and the cards, with no request log. */
async function openOverview(page: Page, query = "", workspace = "acme"): Promise<void> {
  const response = await page.goto(`${stack.consoleUrl}/${workspace}/dashboard/analytics${query}`, {
    waitUntil: "load",
    timeout: 120_000,
  });
  expect(response?.status()).toBe(200);
  await page.locator("[data-top-countries]").waitFor();
  expect(await page.locator("[data-request]").count()).toBe(0);
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

/** The row of the request from `client`. */
function requestRow(page: Page, client: string) {
  return page.locator(`tbody tr[data-request*='"client":"${client}"']`);
}

async function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/** Every row: drawn text inside its own cell, no two cells overlapping (as 32.19's check). */
async function measureTable(page: Page) {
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

/** The long mp3 request's cell: its hostname and its file name's end drawn whole, on one line. */
async function requestKept(page: Page) {
  return page.evaluate(() => {
    const line = document.querySelector<HTMLElement>(
      'tr[aria-label*="Records_dOA98jg.mp3"] .nz-request-cell .nz-cut',
    );
    if (!line) throw new Error("no long request");
    const whole = [...line.querySelectorAll<HTMLElement>(":scope > [data-cut]")]
      .filter((piece) => piece.scrollWidth <= piece.clientWidth + 1 && piece.clientWidth > 0)
      .map((piece) => piece.textContent ?? "");
    const height = Number.parseFloat(getComputedStyle(line).lineHeight) || 16;
    const times = [...document.querySelectorAll<HTMLElement>("td.nz-logs-time")];
    return {
      timesWhole: times.every((cell) => cell.scrollWidth <= cell.clientWidth + 1),
      host: whole.includes("sp.example.in"),
      file: whole.includes("_Records_dOA98jg.mp3"),
      oneLine: line.getBoundingClientRect().height <= height * 1.5,
    };
  });
}

/** Each row's Country cell: what it says, its flag, its hover, whether it's cut and inside. */
async function countryCells(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("tbody tr[data-request]")].map((row) => {
      const entry = JSON.parse(row.dataset.request ?? "{}") as { client: string };
      const cell = row.querySelector<HTMLElement>("td.nz-logs-country") as HTMLElement;
      const country = cell.querySelector<HTMLElement>(".nz-country") as HTMLElement;
      const name = country.querySelector<HTMLElement>(".nz-country-name") as HTMLElement;
      const flag = country.querySelector<HTMLElement>(".nz-flag");
      const cellBox = cell.getBoundingClientRect();
      const box = country.getBoundingClientRect();
      const nameBox = name.getBoundingClientRect();
      const height = Number.parseFloat(getComputedStyle(name).lineHeight) || 18;
      return {
        client: entry.client,
        /** Phones: the second line's service, country and duration. */
        meta: [...row.querySelectorAll(".nz-logs-meta > span")].map(
          (part) => part.textContent ?? "",
        ),
        /** What shows: the flag and the name, or (640 to 1279px) the flag and the code. */
        shownText: [...country.children]
          .filter((part) => getComputedStyle(part).display !== "none")
          .map((part) => part.textContent ?? "")
          .join("")
          .replace(/\s+/g, ""),
        name: name.textContent ?? "",
        flag: flag?.textContent ?? "",
        title: country.title,
        shown: getComputedStyle(cell).display !== "none" && box.width > 0,
        cut: name.scrollWidth > name.clientWidth + 1,
        oneLine: nameBox.height <= height * 1.5,
        inside:
          box.left >= cellBox.left - 0.5 &&
          box.right <= cellBox.right + 0.5 &&
          nameBox.right <= cellBox.right + 0.5,
      };
    }),
  );
}

/**
 * A row's Country cell while the row has keyboard focus (spec 32.23c): what it shows, and that it
 * stays inside its cell. The row is focused as the keyboard focuses it, so it shows its focus.
 */
async function focusedCountry(page: Page, client: string) {
  const row = requestRow(page, client);
  await page.keyboard.press("Shift");
  await row.first().focus();
  const seen = await row.first().evaluate((element) => {
    const cell = element.querySelector<HTMLElement>("td.nz-logs-country") as HTMLElement;
    const country = cell.querySelector<HTMLElement>(".nz-country") as HTMLElement;
    const cellBox = cell.getBoundingClientRect();
    const parts = [...country.children].filter((part) => getComputedStyle(part).display !== "none");
    return {
      focusVisible: element.matches(":focus-visible"),
      shownText: parts
        .map((part) => part.textContent ?? "")
        .join("")
        .replace(/\s+/g, ""),
      inside: parts.every((part) => {
        const box = part.getBoundingClientRect();
        return box.left >= cellBox.left - 0.5 && box.right <= cellBox.right + 0.5;
      }),
      // Nothing shown is cut: the whole name is drawn.
      whole: parts.every((part) => part.scrollWidth <= part.clientWidth + 1),
    };
  });
  await row.first().evaluate((element) => (element as HTMLElement).blur());
  return seen;
}

/** The Top countries card: its place beside Busiest hosts, its lines, and the note. */
async function topCard(page: Page) {
  return page.evaluate(() => {
    const card = document.querySelector<HTMLElement>("[data-top-countries]");
    const hosts = document.querySelector<HTMLElement>(
      ".nz-analytics-hosts:not([data-top-countries])",
    );
    const chart = document.querySelector<HTMLElement>(".nz-analytics-chart");
    if (!card || !hosts || !chart) throw new Error("no cards");
    const box = card.getBoundingClientRect();
    const hostsBox = hosts.getBoundingClientRect();
    const chartBox = chart.getBoundingClientRect();
    const items = [...card.querySelectorAll<HTMLElement>("[data-top-country]")].map((link) => {
      const linkBox = link.getBoundingClientRect();
      const name = link.querySelector<HTMLElement>(".nz-country") as HTMLElement;
      const count = name.nextElementSibling as HTMLElement;
      const nameBox = name.getBoundingClientRect();
      const countBox = count.getBoundingClientRect();
      return {
        country: link.dataset.topCountry ?? "",
        name: name.querySelector(".nz-country-name")?.textContent ?? "",
        count: count.textContent?.trim() ?? "",
        inside:
          linkBox.left >= box.left - 0.5 &&
          linkBox.right <= box.right + 0.5 &&
          nameBox.left >= linkBox.left - 0.5 &&
          countBox.right <= linkBox.right + 0.5 &&
          countBox.left >= nameBox.right - 0.5,
        oneLine: nameBox.height <= 22,
      };
    });
    // The note on where countries come from is an ⓘ beside the title (spec 21.14).
    const note = card.querySelector<HTMLElement>("[data-country-note]") as HTMLElement;
    const noteBox = note.getBoundingClientRect();
    const title = card.querySelector<HTMLElement>("h2") as HTMLElement;
    const titleBox = title.getBoundingClientRect();
    return {
      title: title.textContent ?? "",
      items,
      note: note.querySelector("[data-infotip-bubble]")?.textContent ?? "",
      noteButton: note.querySelector("[data-infotip-button]")?.getAttribute("aria-label") ?? "",
      noteBesideTitle:
        noteBox.left >= titleBox.right - 0.5 &&
        noteBox.top < titleBox.bottom &&
        noteBox.bottom > titleBox.top,
      noteInside: noteBox.left >= box.left && noteBox.right <= box.right + 0.5,
      // Beside Busiest hosts (same row), or below it on phones.
      besideHosts: Math.abs(box.top - hostsBox.top) < 1 && box.left >= hostsBox.right - 0.5,
      belowHosts: box.top >= hostsBox.bottom - 0.5,
      // The lists sit under the three number cards (the requests chart is the first).
      belowChart: box.top >= chartBox.bottom - 0.5,
      insideScreen: box.left >= -0.5 && box.right <= window.innerWidth + 0.5,
    };
  });
}

async function filterGeometry(page: Page) {
  return page.evaluate(() => {
    const select = document.querySelector<HTMLSelectElement>("[data-analytics-country]");
    if (!select) throw new Error("no country filter");
    const box = select.getBoundingClientRect();
    const style = getComputedStyle(select);
    return {
      options: [...select.options].map((option) => [option.value, option.textContent ?? ""]),
      value: select.value,
      label: select.closest("label")?.textContent?.trim() ?? "",
      inside: box.left >= -0.5 && box.right <= window.innerWidth + 0.5 && box.width >= 80,
      padding: `${style.paddingTop} ${style.paddingLeft}`,
      radius: style.borderTopLeftRadius,
    };
  });
}

/** Opens the toolbar's Filters panel (spec 35.3), unless it is open already. */
async function openFilters(page: Page): Promise<void> {
  const panel = page.locator("#nz-analytics-filter-panel");
  if (!(await panel.isVisible())) {
    await page.locator('[popovertarget="nz-analytics-filter-panel"]').click();
  }
  await panel.waitFor({ state: "visible" });
}

/**
 * The toolbar (spec 35.3): what each control says (the search as "search"), whether they share
 * one line, and on phones whether the search has a line of its own above the buttons.
 */
async function toolbarGeometry(page: Page) {
  return page.evaluate(() => {
    const form = document.querySelector<HTMLElement>(".nz-an-toolbar");
    const search = form?.querySelector<HTMLElement>(".nz-an-search");
    if (!form || !search) throw new Error("no toolbar");
    const parts = [...form.children].filter(
      (element): element is HTMLElement =>
        element instanceof HTMLElement &&
        !element.matches("[popover]") &&
        element.getBoundingClientRect().width > 0,
    );
    const boxes = parts.map((element) => element.getBoundingClientRect());
    const buttons = boxes.filter((_, index) => parts[index]?.matches(".nz-btn"));
    const middle = (box: DOMRect) => box.top + box.height / 2;
    const level = (list: DOMRect[]) =>
      list.every((box) => Math.abs(middle(box) - middle(list[0] as DOMRect)) < 1);
    const searchBox = search.getBoundingClientRect();
    const heights = boxes.map((box) => box.height);
    return {
      names: parts.map((element) =>
        element === search ? "search" : (element.textContent ?? "").replace(/\s+/g, " ").trim(),
      ),
      oneLine: level(boxes),
      buttonsOneLine: level(buttons),
      searchAbove: buttons.every((box) => box.top >= searchBox.bottom - 0.5),
      sameHeight: Math.max(...heights) - Math.min(...heights) <= 1,
      inside: boxes.every((box) => box.left >= -0.5 && box.right <= window.innerWidth + 0.5),
    };
  });
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  const tablePath = await writeTable();
  const folder = await handoffFolder("ct");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "ct",
    controlPort: 4192,
    consolePort: 4492,
    databasePrefix: "nz_ct",
    env: { NEARZERO_RUNNER_HANDOFF_DIR: folder, NEARZERO_COUNTRY_TABLE: tablePath },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  host = await M10Runner.joinHost(stack.controlUrl, folder);
  // The requests come after the upgrade that added countries (the control plane's migration):
  // well after it, within the last second.
  await Bun.sleep(1_500);
  seedLog();
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  host?.stop();
  await browser?.close();
  await stack?.stop();
  if (tableDir) await rm(tableDir, { recursive: true, force: true });
});

const EXPECTED_TOP = [
  ["US", "United States", "2"],
  ["BR", "Brazil", "1 · 1 err"],
  ["JP", "Japan", "1 · 1 err"],
  ["NL", "Netherlands", "1"],
  ["private", "Private", "1"],
];

describe("countries in the request log (spec 32.20)", () => {
  test("the Country column, the Top countries card and the filter, in every theme and width", async () => {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(width, theme);
        await openAnalytics(page);
        const where = `${width}px ${theme}`;
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        const table = await measureTable(page);
        expect(table.rows, where).toBe(ROWS.length + 1);
        expect(table.scrolls, where).toBeLessThanOrEqual(0);
        expect(table.spills, where).toEqual([]);
        // 32.19 kept: the long request still shows its file name's end, and its hostname where
        // there is room for one (phones leave it to the drawer, spec 51.3).
        expect(await requestKept(page), where).toEqual({
          timesWhole: true,
          host: width >= 640,
          file: true,
          oneLine: true,
        });
        if (width >= 640) {
          expect(table.display, where).toBe("table-row");
          // The method is in the Request cell; the client and server are in the drawer (51.1).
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
          expect(table.display, where).toBe("grid");
        }
        // Each row's country: flag and name, name and code on hover; Private, Unknown and "—".
        // From 640 to 1279px the flag and code, and the name on hover (spec 32.23c).
        const cells = await countryCells(page);
        const codes = width >= 640 && width < 1280;
        for (const row of ROWS) {
          const cell = cells.find((item) => item.client === row.client);
          // Phones name the country on the row's second line (spec 51.3).
          if (width < 640) {
            expect(cell?.meta, `${where} ${row.client}`).toContain(row.name);
            continue;
          }
          expect(cell, `${where} ${row.client}`).toMatchObject({
            shownText: `${row.flag}${codes && row.code ? row.code : row.name}`.replace(/\s+/g, ""),
            name: row.name,
            flag: row.flag,
            title: row.code ? `${row.name} (${row.code})` : "",
            shown: true,
            oneLine: true,
            inside: true,
          });
        }
        // ...and the name while the row has keyboard focus, inside its cell (spec 32.23c).
        if (codes) {
          for (const row of [ROWS[1], ROWS[7]]) {
            expect(await focusedCountry(page, row.client), `${where} ${row.client}`).toEqual({
              focusVisible: true,
              shownText: `${row.flag}${row.name}`.replace(/\s+/g, ""),
              inside: true,
              whole: true,
            });
          }
        }
        const before = cells.find((item) => item.client === OLD_CLIENT);
        if (width < 640) expect(before?.meta, where).toEqual(["No service", "12 ms"]);
        else
          expect(before, where).toMatchObject({
            name: "—",
            flag: "",
            title: "",
            shown: true,
            inside: true,
          });
        // The toolbar (spec 35.3): the search, the time button and Filters on one line; on
        // phones the search has a line of its own and the buttons share the next.
        const toolbar = await toolbarGeometry(page);
        expect(toolbar.names, where).toEqual([
          "search",
          expect.stringMatching(/^Time range: ?Last 24 hours$/),
          "Filters",
        ]);
        expect(toolbar.inside && toolbar.sameHeight, where).toBe(true);
        if (width >= 640) expect(toolbar.oneLine, where).toBe(true);
        else expect(toolbar.searchAbove && toolbar.buttonsOneLine, where).toBe(true);
        // The filter, in the Filters panel: every country in the range, compact like every
        // other control.
        await page.evaluate(() => window.scrollTo(0, 0));
        await openFilters(page);
        await page.screenshot({ path: resolve(SHOTS, `filters-${theme}-${width}.png`) });
        const filter = await filterGeometry(page);
        expect(filter.label).toContain("Country");
        expect(filter.options[0]).toEqual(["", "All countries"]);
        expect(filter.options.map(([value]) => value).slice(1)).toEqual([
          "US",
          "BR",
          "JP",
          "NL",
          "private",
          "UM",
          "unknown",
          "ZA",
        ]);
        expect(filter.options.find(([value]) => value === "JP")?.[1]).toBe(
          "\u{1F1EF}\u{1F1F5} Japan",
        );
        expect(filter, where).toMatchObject({ value: "", inside: true, radius: "6px" });
        expect(filter.padding.startsWith("4px"), where).toBe(true);
        await page.keyboard.press("Escape");
        await page.locator("#nz-analytics-filter-panel").waitFor({ state: "hidden" });
        await page.locator(".nz-requests-card").scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(SHOTS, `countries-${theme}-${width}.png`) });
        // Picking Japan narrows the table at once; the panel opens again for the next filter.
        await openFilters(page);
        await Promise.all([
          page.waitForURL(/country=JP/),
          page.locator("[data-analytics-country]").selectOption("JP"),
        ]);
        await page.locator("[data-request]").first().waitFor();
        const filtered = await countryCells(page);
        expect(
          filtered.map((item) => item.name),
          where,
        ).toEqual(["Japan"]);
        expect((await filterGeometry(page)).value).toBe("JP");
        await page.locator("#nz-analytics-filter-panel").waitFor({ state: "visible" });
        expect(await page.evaluate(() => document.activeElement?.getAttribute("name"))).toBe(
          "country",
        );
        expect(await page.locator("a", { hasText: "Clear filters" }).count()).toBe(1);
        // The Filters button counts it, and Clear filters ends the line.
        await page.keyboard.press("Escape");
        const narrowedBar = await toolbarGeometry(page);
        expect(narrowedBar.names, where).toEqual([
          "search",
          expect.stringMatching(/^Time range: ?Last 24 hours$/),
          expect.stringMatching(/^Filters ?1 in use$/),
          "Clear filters",
        ]);
        if (width >= 640) expect(narrowedBar.oneLine, where).toBe(true);
        else expect(narrowedBar.searchAbove && narrowedBar.buttonsOneLine, where).toBe(true);
        expect(narrowedBar.inside, where).toBe(true);
        const narrowed = await measureTable(page);
        expect(narrowed.spills, `${where} filtered`).toEqual([]);
        expect(await pageOverflow(page), `${where} filtered`).toBeLessThanOrEqual(0);
        // The Overview (spec 21.14): the cards, with no request log under them.
        await openOverview(page);
        // The card: beside Busiest hosts on wide screens, below it on phones; its note.
        const card = await topCard(page);
        expect(card.title).toBe("Top countries");
        expect(
          card.items.map((item) => [item.country, item.name, item.count]),
          where,
        ).toEqual(EXPECTED_TOP);
        for (const item of card.items) {
          expect(item.inside && item.oneLine, `${where} ${item.country}`).toBe(true);
        }
        expect(card.note).toBe(COUNTRY_MESSAGES.note);
        expect(card.noteButton).toBe("Where countries come from");
        expect(card.noteInside && card.noteBesideTitle, where).toBe(true);
        expect(card.insideScreen, where).toBe(true);
        if (width >= 640) expect(card.besideHosts, where).toBe(true);
        else expect(card.belowHosts, where).toBe(true);
        expect(card.belowChart, where).toBe(true);
        // The note opens on a tap or click, inside the window, and Escape closes it.
        const noteButton = page.locator("[data-country-note] [data-infotip-button]");
        const noteBubble = page.locator("[data-country-note] [data-infotip-bubble]");
        await noteButton.click();
        await noteBubble.waitFor({ state: "visible" });
        const bubbleBox = await noteBubble.boundingBox();
        expect(
          bubbleBox !== null && bubbleBox.x >= 0 && bubbleBox.x + bubbleBox.width <= width,
          where,
        ).toBe(true);
        await page.keyboard.press("Escape");
        await noteBubble.waitFor({ state: "hidden" });
        expect(await pageOverflow(page), `${where} overview`).toBeLessThanOrEqual(0);
        await page.locator(".nz-analytics-grid").scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(SHOTS, `cards-${theme}-${width}.png`) });
        await context.close();
      }
    }
  }, 900_000);

  test("a country in the card filters by it; the drawer shows the country and its code", async () => {
    for (const width of [375, 1440]) {
      const { context, page } = await newPage(width, "dusk");
      await openOverview(page);
      await Promise.all([
        page.waitForURL(/country=BR/),
        page.locator('[data-top-country="BR"]').click(),
      ]);
      // The filter applies to both views: the Requests view keeps it (spec 21.14).
      await Promise.all([
        page.waitForURL((url) => url.searchParams.get("view") === "requests"),
        page.locator(".nz-analytics-views a", { hasText: "Requests" }).click(),
      ]);
      expect(new URL(page.url()).searchParams.get("country")).toBe("BR");
      await page.locator("[data-request]").first().waitFor();
      expect((await countryCells(page)).map((item) => item.client)).toEqual(["200.160.0.9"]);
      await page.locator("[data-request]").first().click();
      const drawer = page.locator("#nz-request-drawer");
      await drawer.waitFor({ state: "visible" });
      const country = await page.evaluate(() => {
        const term = [...document.querySelectorAll("#nz-request-drawer dt")].find(
          (dt) => dt.textContent === "Country",
        );
        return term?.nextElementSibling?.textContent ?? "";
      });
      expect(country).toBe("\u{1F1E7}\u{1F1F7} Brazil (BR)");
      await page.screenshot({ path: resolve(SHOTS, `drawer-dusk-${width}.png`) });
      await context.close();
    }
  }, 120_000);

  test("the toolbar's time button: presets by pointer and keyboard, custom days with Apply, then Clear filters (spec 35.3)", async () => {
    // A day as the date fields write it, in the browser's time zone. bun test runs in UTC, so the
    // browser is asked rather than this process.
    const localDay = (page: Page, offset: number) =>
      page.evaluate((days) => {
        const date = new Date(Date.now() + days * 86_400_000);
        return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
          .toISOString()
          .slice(0, 10);
      }, offset);
    const focusedValue = (page: Page) =>
      page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value);
    for (const width of [375, 1024]) {
      const { context, page } = await newPage(width, "light");
      await openAnalytics(page);
      const where = `${width}px`;
      const time = page.locator('[popovertarget="nz-analytics-time"]');
      const panel = page.locator("#nz-analytics-time");
      const label = page.locator("[data-analytics-range-label]");
      // The address changes before the new page is drawn: wait for the button to follow it.
      const says = (text: string | RegExp) =>
        page.locator("[data-analytics-range-label]", { hasText: text }).waitFor();
      expect((await label.textContent())?.trim(), where).toBe("Last 24 hours");
      expect(await page.locator("a", { hasText: "Clear filters" }).count(), where).toBe(0);

      // The panel: the four presets, the one in use ticked and focused, then the custom days.
      await time.click();
      await panel.waitFor({ state: "visible" });
      expect(
        (await panel.locator(".nz-an-preset").allTextContents()).map((text) => text.trim()),
        where,
      ).toEqual(["Last 24 hours", "Last 3 days", "Last 7 days", "Last 30 days"]);
      expect(await focusedValue(page), where).toBe("24h");
      const box = await panel.boundingBox();
      expect(box !== null && box.x >= 0 && box.x + box.width <= width, where).toBe(true);
      await page.screenshot({ path: resolve(SHOTS, `time-panel-light-${width}.png`) });

      // A preset applies at once; the button says it and is marked as filtering.
      await Promise.all([
        page.waitForURL(/range=7d/),
        panel.locator(".nz-an-preset", { hasText: "Last 7 days" }).click(),
      ]);
      await says("Last 7 days");
      expect(await time.getAttribute("data-filter-on"), where).toBe("true");
      expect(await page.locator("a", { hasText: "Clear filters" }).count(), where).toBe(1);

      // By keyboard: the arrows move without picking, Enter picks.
      await time.focus();
      await page.keyboard.press("Enter");
      await panel.waitFor({ state: "visible" });
      expect(await focusedValue(page), where).toBe("7d");
      await page.keyboard.press("ArrowDown");
      expect(await focusedValue(page), where).toBe("30d");
      expect(page.url(), where).toContain("range=7d");
      await Promise.all([page.waitForURL(/range=30d/), page.keyboard.press("Enter")]);
      await says("Last 30 days");

      // Custom days wait for Apply, then run from the first day's start to the last day's end,
      // in the browser's own time.
      await time.click();
      await panel.waitFor({ state: "visible" });
      await panel.locator('[data-analytics-day="from"]').fill(await localDay(page, -2));
      await panel.locator('[data-analytics-day="to"]').fill(await localDay(page, 0));
      expect(page.url(), where).toContain("range=30d");
      await Promise.all([
        page.waitForURL(/range=custom/),
        panel.getByRole("button", { name: "Apply" }).click(),
      ]);
      await says(/ – /);
      const address = new URL(page.url()).searchParams;
      expect(address.getAll("range"), where).toEqual(["custom"]);
      expect(address.get("from"), where).toBe(`${await localDay(page, -2)}T00:00:00.000`);
      expect(address.get("to"), where).toBe(`${await localDay(page, 0)}T23:59:59.999`);
      expect(address.get("tz"), where).toBe(
        await page.evaluate(() => String(new Date().getTimezoneOffset())),
      );
      expect((await label.textContent())?.trim(), where).toMatch(
        /^\d{1,2} [A-Z][a-z]{2}( \d{4})? – \d{1,2} [A-Z][a-z]{2}( \d{4})?$/,
      );

      // Clear filters goes back to the page as it first opens, in the same view (spec 21.14).
      await Promise.all([
        page.waitForURL((url) => url.search === "?view=requests"),
        page.locator("a", { hasText: "Clear filters" }).click(),
      ]);
      await says("Last 24 hours");
      expect(await page.locator("a", { hasText: "Clear filters" }).count(), where).toBe(0);
      expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
      await context.close();
    }
    expect(problems).toEqual([]);
  }, 300_000);

  test("a long country name shows whole on hover and on keyboard focus, at every width (32.19)", async () => {
    const long = ROWS[7];
    for (const width of [768, 1024, 1280, 1366, 1440]) {
      const { context, page } = await newPage(width, "light");
      await openAnalytics(page);
      const where = `${width}px`;
      const country = requestRow(page, long.client).locator("td.nz-logs-country .nz-country");
      // Its name and code on hover.
      expect(await hoverTip(page, country), where).toBe(`${long.name} (${long.code})`);
      // While its row has keyboard focus: the whole name, wrapped inside its cell.
      expect(await focusedCountry(page, long.client), where).toEqual({
        focusVisible: true,
        shownText: `${long.flag}${long.name}`.replace(/\s+/g, ""),
        inside: true,
        whole: true,
      });
      await context.close();
    }
  }, 300_000);

  test("under reduced motion the layout is the same", async () => {
    for (const width of [375, 1440]) {
      const { context, page } = await newPage(width, "dark", { reducedMotion: true });
      await openAnalytics(page);
      const table = await measureTable(page);
      expect(table.spills).toEqual([]);
      expect(table.scrolls).toBeLessThanOrEqual(0);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
      const cells = await countryCells(page);
      if (width >= 640) expect(cells.every((cell) => cell.inside && cell.shown)).toBe(true);
      await openOverview(page);
      const card = await topCard(page);
      expect(card.items).toHaveLength(5);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
      await context.close();
    }
  }, 120_000);

  test("no script or console errors", () => {
    expect(problems).toEqual([]);
  });
});

/** A hostname of a service, as connecting one leaves it (its routes don't matter here). */
async function hostnameOf(db: SQL, serviceId: string, name: string): Promise<void> {
  await db`
    insert into hostname (workspace_id, host, source, service_id, target)
    select workspace_id, ${name}, 'own', id, 'host' from service where id = ${serviceId}`;
}

describe("everyone who may see the log opens a request with its country (spec 32.19)", () => {
  const viewers: {
    who: string;
    session: ApiSession;
    workspace: string;
    clients: string[];
    /** The Top countries card: exactly these, or (null) only countries of theirs. */
    top: string[] | null;
    open: (typeof ROWS)[number];
    url: string;
  }[] = [];

  beforeAll(async () => {
    const db = new SQL(stack.env.DATABASE_URL as string);
    try {
      // Mia: a member of Acme with "See Analytics" and the Shop project (shop.example.com).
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
      // Owen: given nothing in Acme, the owner of his own workspace, whose service answers the
      // mp3's host and the long hostname.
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
        where person_id = ${owen.member.person.id} and role = 'owner'`) as {
        workspace_id: string;
      }[];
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
      await hostnameOf(db, blogService.service.id, "sp.example.in");
      await hostnameOf(db, blogService.service.id, LONG_HOST);
      const shopRows = ROWS.filter((row) => !("host" in row));
      viewers.push(
        {
          who: "a member with See Analytics",
          session: miaSession,
          workspace: "acme",
          clients: [OLD_CLIENT, ...shopRows.map((row) => row.client)].sort(),
          top: null,
          open: ROWS[3],
          url: "https://shop.example.com/page/3",
        },
        {
          who: "the owner of a second workspace",
          session: owenSession,
          workspace: owenWorkspace,
          clients: [IPV6, "45.0.0.9"].sort(),
          top: ["UM", "US"],
          open: ROWS[7],
          url: `https://${LONG_HOST}/page/7`,
        },
      );
    } finally {
      await db.close();
    }
  }, 120_000);

  test("at 375 and 1440px: only their requests and countries, and the drawer with the country and its code", async () => {
    expect(viewers).toHaveLength(2);
    for (const viewer of viewers) {
      for (const width of [375, 1440]) {
        const where = `${viewer.who}, ${width}px`;
        const { context, page } = await newPage(width, "dark", { session: viewer.session });
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: stack.consoleUrl,
        });
        await openOverview(page, "", viewer.workspace);
        const card = await topCard(page);
        const top = card.items.map((item) => item.country).sort();
        if (viewer.top) expect(top, where).toEqual(viewer.top);
        else {
          // Mia's countries only: never the long-named one, whose request isn't hers.
          const theirs = new Set(
            ROWS.filter((row) => !("host" in row)).map((row) => row.code || row.name.toLowerCase()),
          );
          expect(top.length, where).toBe(5);
          for (const code of top) expect(theirs.has(code), `${where} ${code}`).toBe(true);
        }
        expect(await page.locator("#nz-analytics-logging, #nz-analytics-delete").count()).toBe(0);
        await openAnalytics(page, "", viewer.workspace);
        const cells = await countryCells(page);
        expect(cells.map((cell) => cell.client).sort(), where).toEqual(viewer.clients);
        expect(await page.locator("#nz-analytics-logging, #nz-analytics-delete").count()).toBe(0);
        const row = requestRow(page, viewer.open.client);
        if (width < 640) {
          await row.focus();
          await page.keyboard.press("Enter");
        } else {
          await row.click();
        }
        const drawer = page.locator("#nz-request-drawer");
        await drawer.waitFor({ state: "visible" });
        const country = await page.evaluate(() => {
          const term = [...document.querySelectorAll("#nz-request-drawer dt")].find(
            (dt) => dt.textContent === "Country",
          );
          return term?.nextElementSibling?.textContent ?? "";
        });
        expect(country, where).toBe(
          `${viewer.open.flag} ${viewer.open.name} (${viewer.open.code})`,
        );
        await page.screenshot({
          path: resolve(SHOTS, `drawer-viewer-${viewer.workspace}-${width}.png`),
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

describe("Analytics by service (spec 32.33)", () => {
  test("the Service column links to the service, the filter narrows to it, and Refresh reads new requests", async () => {
    const project = await api.call<{ project: { id: string }; environmentId: string }>(
      "POST",
      "/projects",
      { name: "Checkout" },
    );
    const created = await serviceOnHost(stack, api, project.environmentId, {
      kind: "application",
      name: "checkout-api",
    });
    const serviceId = created.service.id;
    const routed = (path: string, offset: number) =>
      JSON.stringify({
        ClientHost: "8.8.8.8",
        DownstreamStatus: 200,
        Duration: 4_000_000,
        RequestHost: "pay.example.com",
        RequestMethod: "POST",
        RequestPath: path,
        RouterName: `nz-s-${serviceId}-1a2b3c4d-https@file`,
        ServiceName: `nz-s-${serviceId}-1a2b3c4d@file`,
        StartUTC: new Date(Date.now() - offset).toISOString(),
      });
    host.log += `${[routed("/pay", 400), routed("/refund", 300)].join("\n")}\n`;
    // The control plane reads the log at most every 1.5 seconds.
    await Bun.sleep(1_600);
    const shots = resolve(CONSOLE_ROOT, "test-artifacts", "32-33");
    await mkdir(shots, { recursive: true });
    for (const theme of ["light", "dark"] as const) {
      for (const width of [375, 1280]) {
        const where = `${theme} ${width}px`;
        const { context, page } = await newPage(width, theme);
        await openAnalytics(page);
        if (width >= 640) {
          const heads = await page.locator(".nz-logs-table thead th").allInnerTexts();
          expect(
            heads.map((head) => head.trim()),
            where,
          ).toEqual(["Time", "Status", "Service", "Request", "Country", "Duration"]);
        }
        // A request to the service names it; one no route matched says so, and why on hover.
        const services = () =>
          page
            .locator("tbody.nz-visit td.nz-logs-service")
            .evaluateAll((cells) => [...new Set(cells.map((cell) => cell.textContent?.trim()))]);
        expect((await services()).sort(), where).toEqual(["Checkout · checkout-api", "No service"]);
        const none = page.locator("td.nz-logs-service", { hasText: "No service" }).first();
        expect(await none.getAttribute("title"), where).toContain("No app has this domain");
        expect(await pageOverflow(page), where).toBeLessThanOrEqual(0);
        const table = await measureTable(page);
        expect(table.spills, where).toEqual([]);

        // The filter, in the Filters panel: only the service's requests.
        await openFilters(page);
        await Promise.all([
          page.waitForURL(new RegExp(`service=${serviceId}`)),
          page.locator("[data-analytics-service]").selectOption(serviceId),
        ]);
        // The address changes before the new page is drawn: wait for the table to follow it.
        await page.waitForFunction(
          () => {
            const cells = [...document.querySelectorAll("tbody.nz-visit td.nz-logs-service")];
            return (
              cells.length > 0 &&
              cells.every((cell) => cell.textContent?.trim() === "Checkout · checkout-api")
            );
          },
          undefined,
          { timeout: 20_000 },
        );
        expect(await page.locator("[data-analytics-service]").inputValue(), where).toBe(serviceId);
        // The panel opens again after the page comes back; Escape puts it away.
        await page.locator("#nz-analytics-filter-panel").waitFor({ state: "visible" });
        await page.keyboard.press("Escape");
        await page.locator("#nz-analytics-filter-panel").waitFor({ state: "hidden" });

        // Refresh, an icon button, reads requests that came in since, in place; "Last refreshed"
        // moves on, and the button says it on hover.
        const before = await page
          .locator("[data-analytics-refreshed]")
          .getAttribute("data-analytics-refreshed");
        expect(await page.locator("[data-analytics-refreshed]").textContent(), where).toMatch(
          /^Last refreshed \d{1,2}:\d{2} [AP]M$/,
        );
        const refresh = page.locator("[data-analytics-refresh]");
        expect(await refresh.getAttribute("aria-label"), where).toBe("Refresh");
        expect(await refresh.getAttribute("title"), where).toMatch(
          /^Refresh\nLast refreshed \d{1,2}:\d{2} [AP]M$/,
        );
        const path = `/paid-${theme}-${width}`;
        host.log += `${routed(path, 0)}\n`;
        await page.waitForTimeout(1_600);
        await page.locator("[data-analytics-refresh]").click();
        await page
          .locator("[data-request]", { hasText: path })
          .first()
          .waitFor({ state: "attached", timeout: 20_000 });
        expect(page.url(), where).toContain(`service=${serviceId}`);
        const after = await page
          .locator("[data-analytics-refreshed]")
          .getAttribute("data-analytics-refreshed");
        expect(Date.parse(after ?? ""), where).toBeGreaterThan(Date.parse(before ?? ""));
        // The page fades in after an in-place refresh; let it settle before the picture.
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(800);
        await page.screenshot({
          path: resolve(shots, `analytics-service-${theme}-${width}.png`),
          fullPage: true,
        });

        // The drawer names the service and leads to its page.
        if (width >= 640) {
          const closed = page.locator("tr.nz-visit-row:visible").first();
          if (await closed.count()) await closed.click();
          await page.locator("[data-request]:visible").first().locator(".nz-logs-time").click();
          await page.locator("#nz-request-drawer").waitFor({ state: "visible" });
          const service = await page.evaluate(() => {
            const term = [...document.querySelectorAll("#nz-request-drawer dt")].find(
              (dt) => dt.textContent === "Service",
            );
            return term?.nextElementSibling?.textContent ?? "";
          });
          expect(service, where).toBe("checkout-api (Checkout · development)");
          await Promise.all([
            page.waitForURL(new RegExp(`/services/${serviceId}`)),
            page.locator("#nz-request-drawer dd a", { hasText: "checkout-api" }).click(),
          ]);
        }
        await context.close();
      }
    }
    expect(problems).toEqual([]);
  }, 300_000);
});
