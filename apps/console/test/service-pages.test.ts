import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SAMPLE_SCREENSHOT, screenshotOf, screenshotUrl } from "../src/lib/screenshots.ts";

/** Service pages, previews and the services list, redesigned (spec 42). */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

/** The markup from `start` to the first `end` after it. */
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from === -1) throw new Error(`No ${start}`);
  return text.slice(from, text.indexOf(end, from));
}

describe("screenshots (spec 42.3 to 42.5)", () => {
  const view = { screenshot: { takenAt: "2026-12-19T10:00:00.000Z", width: 1280, height: 800 } };

  test("a view without a screenshot, or from an older control plane, has none", () => {
    expect(screenshotOf({})).toBeNull();
    expect(screenshotOf({ screenshot: null })).toBeNull();
    expect(screenshotOf({ screenshot: { width: 1280 } })).toBeNull();
    expect(screenshotOf(null)).toBeNull();
    expect(screenshotUrl("svc_1", {})).toBeNull();
    expect(screenshotUrl(null, view)).toBeNull();
  });

  test("the address names when it was taken, so a new screenshot is a new address", () => {
    expect(screenshotUrl("svc_1", view)).toBe(
      "/api/v1/services/svc_1/screenshot?v=2026-12-19T10%3A00%3A00.000Z",
    );
    expect(screenshotOf({ screenshot: { takenAt: "x" } })).toEqual({
      takenAt: "x",
      width: 1280,
      height: 800,
    });
    expect(screenshotUrl("svc_1", view, true)).toBe(SAMPLE_SCREENSHOT);
  });

  test("the sample only shows on a development server", () => {
    const lib = read("lib/screenshots.ts");
    expect(lib).toContain('if (import.meta.env.DEV && url.searchParams.has("sample"))');
    expect(lib).toContain('if (service.kind !== "application") return null;');
  });

  test("a picture that fails to load leaves the quiet frame, not a broken image", () => {
    const shots = read("client/shots.ts");
    expect(shots).toContain('image.closest("[data-shot]")?.classList.add("nz-shot--none");');
    expect(read("client/boot.ts")).toContain("initShots();");
  });
});

describe("the Previews tab (spec 42.2)", () => {
  const row = read("components/previews/PreviewRow.astro");
  const panel = read("components/previews/PreviewsPanel.astro");

  test("each open pull request is a row with its screenshot and ⋯", () => {
    expect(row).toContain('<SiteShot src={shot} size="row"');
    const menu = between(row, "<Menu", "</Menu>");
    for (const item of ["Visit", "View pull request", "Redeploy", "Remove preview"]) {
      expect(menu).toContain(item);
    }
    for (const icon of [
      'icon="external"',
      'icon="pull-request"',
      'icon="deployments"',
      'icon="trash"',
    ]) {
      expect(menu).toContain(icon);
    }
    expect(menu).toContain('data-dialog-open="nz-preview-remove"');
  });

  test("closed rows have no screenshot and no menu", () => {
    expect(row).toContain("{!closed && <SiteShot");
    expect(row).toContain("const hasMenu = !closed && (");
  });

  test("the bar says what is on, and Settings opens the dialog", () => {
    const bar = between(panel, 'class="nz-card nz-pv-bar"', "</section>");
    expect(bar).toContain("slots in use");
    expect(bar).toContain('data-dialog-open="nz-preview-settings"');
    expect(panel).toContain('class="nz-pv-steps"');
  });
});

describe("the Services page (spec 42.5)", () => {
  const list = read("components/projects/ServicesList.astro");
  const pages = read("styles/pages.css");

  test("services are cards with an application's screenshot and ⋯", () => {
    const card = between(list, 'class="nz-service-row nz-service-card"', "{pick}");
    expect(card).toContain("src={shots[service.id] ?? null}");
    expect(card).toContain('size="card"');
    expect(card).toContain("{menu}");
    expect(between(list, "const menu =", "const pick")).toContain("data-service-delete-open");
    expect(pages).toMatch(/\.nz-services--page > \.nz-service-list \{[^}]*display: grid;/);
  });

  test("a card's head leaves its name line the width; the status sits beside the source", () => {
    expect(pages).toMatch(
      /\.nz-service-card-head \{[^}]*grid-template-columns: 32px minmax\(0, 1fr\) auto;/,
    );
    const line = between(list, '<div class="nz-service-card-line">', "</div>");
    expect(line).toContain("nz-service-source");
    expect(line).toContain("nz-service-dot");
  });
});

describe("Source code (spec 42.6)", () => {
  test("the account menu and Settings link the release's source", () => {
    expect(read("lib/routes.ts")).toContain(
      "https://github.com/Nearzero-systems/nearzero/tree/v${encodeURIComponent(version)}",
    );
    expect(read("components/shell/UserMenu.astro")).toContain(
      '<MenuItem href={sourceUrl(VERSION)} target="_blank">Source code</MenuItem>',
    );
    expect(read("pages/[workspace]/dashboard/settings/index.astro")).toContain("AGPL 3.0");
  });
});
