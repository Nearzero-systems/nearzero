import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { rangeButtonText } from "../src/lib/analytics-views.ts";

/** The Analytics toolbar (spec 35.3): one line, a time button, a Filters panel, Clear filters. */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");
const page = read("pages/[workspace]/dashboard/analytics/index.astro");
const css = read("styles/refresh-analytics.css").replace(/\/\*[\s\S]*?\*\//g, "");
const client = read("client/analytics.ts");

/** The body of the first rule written exactly as `selector {` in `text`. */
function rule(text: string, selector: string): string {
  const found = new RegExp(`\\n\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{`).exec(
    text,
  );
  if (!found) throw new Error(`No rule for ${selector}`);
  const start = text.indexOf("{", found.index) + 1;
  return text.slice(start, text.indexOf("}", start));
}

/** The markup of the panel (a `<Menu>`) with this id. */
function panel(id: string): string {
  const start = page.indexOf(`<Menu id="${id}"`);
  if (start === -1) throw new Error(`No panel ${id}`);
  return page.slice(start, page.indexOf("</Menu>", start));
}

describe("what the time button says (spec 35.3)", () => {
  test("the presets read as the last hours or days", () => {
    expect(rangeButtonText("24h")).toBe("Last 24 hours");
    expect(rangeButtonText("3d")).toBe("Last 3 days");
    expect(rangeButtonText("7d")).toBe("Last 7 days");
    expect(rangeButtonText("30d")).toBe("Last 30 days");
    // Anything else is the default range, as the page reads it.
    expect(rangeButtonText("90d")).toBe("Last 24 hours");
  });

  test("a custom range reads as its first and last days, in this runtime's time zone", () => {
    const now = new Date(2026, 11, 14, 12);
    const from = new Date(2026, 11, 13, 0, 0, 0, 0).toISOString();
    const to = new Date(2026, 11, 14, 23, 59, 59, 999).toISOString();
    expect(rangeButtonText("custom", from, to, now)).toBe("13 Dec – 14 Dec");
    // One day alone.
    const end = new Date(2026, 11, 13, 23, 59, 59, 999).toISOString();
    expect(rangeButtonText("custom", from, end, now)).toBe("13 Dec");
  });

  test("days outside this year carry their years", () => {
    const now = new Date(2026, 0, 5, 9);
    const from = new Date(2025, 11, 28).toISOString();
    const to = new Date(2026, 0, 3, 23, 59, 59, 999).toISOString();
    expect(rangeButtonText("custom", from, to, now)).toBe("28 Dec 2025 – 3 Jan 2026");
  });

  test("days that can't be read say Custom range", () => {
    expect(rangeButtonText("custom")).toBe("Custom range");
    expect(rangeButtonText("custom", "not a day", "2026-12-14T00:00:00.000Z")).toBe("Custom range");
  });
});

describe("the toolbar's markup (spec 35.3)", () => {
  test("one form, sent as an address; the old rows, segments and chips are gone", () => {
    expect(
      page.match(
        /<form class="nz-an-toolbar" method="get" action=\{base\} data-analytics-filters>/g,
      ),
    ).toHaveLength(1);
    // (The Overview and Requests switcher above the toolbar is a LinkTabs, nz-segmented.)
    for (const old of ["nz-filter-row", "nz-segment", "nz-filter-chip", "nz-filter-active"]) {
      expect(page).not.toMatch(new RegExp(`${old}(?![\\w-])`));
    }
  });

  test("the search, the time button, the Filters button and Clear filters, in that order", () => {
    const start = page.indexOf('<form class="nz-an-toolbar"');
    const form = page.slice(start, page.indexOf("</form>", start));
    const order = [
      'name="q"',
      'popovertarget="nz-analytics-time"',
      'popovertarget="nz-analytics-filter-panel"',
      ">Clear filters</Button>",
    ].map((part) => form.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Clear filters drops everything but the view, and shows only while anything filters.
    expect(form).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the page's own source, word for word
      '{filtered && <Button variant="ghost" href={view === "requests" ? `${base}?view=requests` : base} class="nz-an-clear">Clear filters</Button>}',
    );
  });

  test("the time panel: the four presets, then the custom days with Apply", () => {
    const time = panel("nz-analytics-time");
    expect(time).toContain('role="dialog"');
    expect(time).toContain('<input type="radio" name="range" value={value}');
    expect(page).toContain(
      'const presets = ANALYTICS_RANGES.filter((value) => value !== "custom");',
    );
    expect(time).toContain('data-analytics-day="from"');
    expect(time).toContain('data-analytics-day="to"');
    expect(time).toContain(
      '<input type="hidden" name="range" value="custom" disabled={range !== "custom"} data-analytics-range-custom />',
    );
    for (const name of ["from", "to", "tz"]) expect(time).toContain(`name="${name}"`);
    expect(time).toContain("data-analytics-apply>Apply</Button>");
  });

  test("the Filters panel holds the country, project, service and status filters", () => {
    const filters = panel("nz-analytics-filter-panel");
    expect(filters).toContain("data-analytics-keep-open");
    for (const name of ["country", "project", "service", "status"]) {
      expect(filters).toContain(`name="${name}"`);
    }
    // Outside it: only the search and the range.
    const outside = page.replace(filters, "");
    for (const name of ["country", "project", "service", "status"]) {
      expect(outside).not.toContain(`name="${name}"`);
    }
    // The button counts them, for screen readers too.
    expect(page).toContain('<span class="nz-visually-hidden"> in use</span>');
  });

  test("Refresh is an icon button that names the last refresh", () => {
    // A bare icon with no box (spec 21.13), so it is no longer marked outlined.
    expect(page).toContain(
      '<Button variant="icon" icon="refresh" label={ANALYTICS_MESSAGES.refresh}',
    );
    expect(page).not.toContain("outlined");
    expect(page).toContain('aria-describedby="nz-analytics-refreshed"');
    expect(page).toContain('id="nz-analytics-refreshed" data-analytics-refreshed={page.readAt}');
    // The browser keeps its hover text up to date with "Last refreshed".
    expect(client).toContain("[data-analytics-refresh][aria-describedby=");
    expect(client).toContain("button.title = ");
  });
});

describe("the toolbar's styles (spec 35.3)", () => {
  test("one line above phone widths; the search takes the room left", () => {
    const line = rule(css, ".nz-an-toolbar");
    expect(line).toContain("display: flex");
    expect(line).toContain("flex-wrap: nowrap");
    expect(rule(css, ".nz-an-toolbar > .nz-an-search")).toContain("flex: 1 1 12rem");
    expect(rule(css, ".nz-an-toolbar > .nz-btn")).toContain("flex: none");
  });

  test("phones: the search on its own line, the buttons under it", () => {
    const phone = css.slice(css.indexOf("@media (max-width: 639.98px)"));
    expect(rule(phone, ".nz-an-toolbar")).toContain("flex-wrap: wrap");
    expect(rule(phone, ".nz-an-toolbar > .nz-an-search")).toContain("flex: 1 1 100%");
  });

  test("every colour is a theme token", () => {
    const start = css.indexOf(".nz-an-toolbar {");
    const end = css.indexOf(".nz-an-cards {");
    const block = css.slice(start, end);
    expect(block.length).toBeGreaterThan(0);
    expect(block).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });
});
