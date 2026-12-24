import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sourceUrl } from "../src/lib/routes.ts";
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
    // Off, or without a connected repository, the tab explains itself with one intro (spec 50.7).
    expect(panel).toContain("<PreviewsIntro");
    expect(read("components/previews/PreviewsIntro.astro")).toContain('class="nz-pv-steps"');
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

  test("a card's status sits beside its name; its facts share one grid under it (spec 50.14)", () => {
    expect(pages).toMatch(
      /\.nz-service-card-head \{[^}]*grid-template-columns: 32px minmax\(0, 1fr\) auto auto;/,
    );
    expect(pages).toMatch(/\.nz-service-fact \{[^}]*grid-template-columns: 32px minmax\(0, 1fr\);/);
    const head = between(list, '<div class="nz-service-card-head">', "{menu}");
    expect(head).toContain("nz-service-dot");
    const facts = between(list, '<div class="nz-service-facts">', "{pick}");
    expect(facts).toContain('{source?.text ?? ""}');
    // The branch is on the source's own line, which is cut with "…" and whole on hover.
    expect(facts.indexOf("nz-service-branch")).toBeLessThan(facts.indexOf("nz-service-visit"));
    expect(facts).toContain("title={source?.text}");
    expect(facts).not.toContain("nz-service-dot");
  });

  test("a card shows no commit: its time is under its message, a failure at the right (spec 50.14)", () => {
    expect(list).not.toContain("shortCommit");
    expect(list).not.toContain("nz-service-deploy-commit");
    const when = between(list, "{last.finishedAt && (", ")}\n");
    expect(when).toContain("{!failed && <span>Deployed</span>}");
    expect(when).toContain("<Time date={last.finishedAt}");
    expect(list).toContain('{failed && <StatusPill status="fail" label="Deploy failed" />}');
  });

  test("a running deploy is named once: its message, then where it is and since when (spec 48.4)", () => {
    expect(list).not.toContain("Deploying now");
    expect(list).toContain('<span class="nz-service-deploy-message">{running.title}</span>');
    // The source's own template literals, so the placeholders are text here.
    const since = "$" + "{pastTime(new Date(running.since), now)}";
    expect(list).toContain(`\`Building, started ${since}\``);
    expect(list).toContain(`\`Waiting to start, queued ${since}\``);
    expect(read("../../control/src/deploys/records.ts")).toContain(
      "since: (row.started_at ?? row.created_at).toISOString(),",
    );
  });

  test("a card with an address has Visit as an icon, not the address under its name (spec 51.4)", () => {
    const link = list.slice(
      list.indexOf("nz-service-visit") - 260,
      list.indexOf("nz-service-visit") + 420,
    );
    expect(link).toContain('icon="external"');
    expect(link).toContain('target="_blank"');
    expect(link).toMatch(/Visit \$\{service\.name\}/);
    expect(list).not.toContain(">Visit<");
  });
});

describe("The license (spec 42.6, 50.6)", () => {
  test("Settings links the release's source; the account menu doesn't (spec 50.6)", () => {
    expect(sourceUrl("1.4.7")).toBe("https://github.com/Nearzero-systems/nearzero/tree/v1.4.7");
    expect(read("components/shell/UserMenu.astro")).not.toContain("sourceUrl");
    const about = read("pages/[workspace]/dashboard/settings/index.astro");
    expect(about).toMatch(/href=\{sourceUrl\([^>]*>\s*AGPL 3\.0\s*<\/a>/);
    expect(about).not.toContain("Source code");
  });
});

describe("nothing pushes a page sideways or hides what it says (review fixes, spec 42)", () => {
  const components = read("styles/components.css");
  const previews = read("styles/previews.css");
  const pages = read("styles/pages.css");
  const list = read("components/projects/ServicesList.astro");

  test("a long source or branch wraps instead of staying on one line", () => {
    expect(components).not.toMatch(/\.nz-hero-source > \.nz-src \{\s*white-space: nowrap;/);
    expect(components).toMatch(/\.nz-src\.nz-src--flow \{[^}]*display: block;/);
    expect(
      read(
        "pages/[workspace]/dashboard/projects/[project]/[environment]/services/[service]/previews/[number].astro",
      ),
    ).toContain('class="nz-src nz-src--flow"');
    const facts = between(previews, ".nz-pv-bar-facts > li {", "}");
    expect(facts).not.toContain("nowrap");
    expect(facts).toContain("overflow-wrap: anywhere;");
  });

  test("a card keeps its last deploy's message to one line, cut with …, whole on hover (spec 48.4)", () => {
    expect(pages).not.toMatch(
      /\.nz-service-card \.nz-service-deploy-message \{[^}]*white-space: normal;/,
    );
    const message = between(pages, ".nz-service-deploy-message {", "}");
    expect(message).toContain("text-overflow: ellipsis;");
    expect(message).toContain("white-space: nowrap;");
    expect(list).toContain('<span class="nz-service-deploy-title" title={last.title}>');
  });

  test("a card's Visit opens the address the service page's Visit opens, path and all", () => {
    const section = read(
      "pages/[workspace]/dashboard/projects/[project]/[environment]/[section].astro",
    );
    expect(section).toContain("liveUrl(list?.hostnames ?? [])");
    expect(list).toContain('href={addresses[service.id] ?? undefined} target="_blank"');
    expect(list).not.toMatch(/https:\/\/\$\{addresses/);
  });

  test("a card names the branch its last deploy came from, and a failure even without a time", () => {
    // The failure is its own label at the right, so it never depends on a finish time.
    expect(list).toContain("const branch = last ? (last.branch ?? null) : branchOf(service);");
    expect(list).toContain('{failed && <StatusPill status="fail" label="Deploy failed" />}');
    expect(list).toContain("{branch && (");
    expect(read("../../control/src/deploys/records.ts")).toContain(
      "branch: branchOfSource(row.source),",
    );
  });

  test("Last deploy says how long ago, and a screenshot that failed early still gives way", () => {
    expect(read("components/services/AppOverview.astro")).toContain("{agoLabel(lastAt)}");
    expect(read("client/shots.ts")).toContain(
      "if (image.complete && image.naturalWidth === 0) giveUp(image);",
    );
  });
});
