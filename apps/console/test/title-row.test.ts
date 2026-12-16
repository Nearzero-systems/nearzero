import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Buttons in the title row, one row of tabs, white switchers (spec 21.15). */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");
const header = read("components/services/ServiceHeader.astro");
const deployment = read("pages/[workspace]/dashboard/deployments/[id].astro");
const preview = read(
  "pages/[workspace]/dashboard/projects/[project]/[environment]/services/[service]/previews/[number].astro",
);
const layout = read("layouts/ProjectLayout.astro");
const tokens = read("styles/tokens.css");
const components = read("styles/components.css");
const motion = read("styles/motion.css");
const projects = read("styles/projects.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** The markup from `start` to the first `end` after it. */
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from === -1) throw new Error(`No ${start}`);
  return text.slice(from, text.indexOf(end, from));
}

/** Every value of `attribute` on elements with class nz-head-extra, in order. */
function extras(text: string, attribute: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/<Button\b[^>]*?class="nz-head-extra"[^>]*>/g)) {
    const value = new RegExp(`${attribute}=\\{?"?([^"}\\s]+)`).exec(match[0]);
    if (value?.[1]) found.push(value[1]);
  }
  return found;
}

describe("a service page's title row (spec 21.15)", () => {
  const title = between(header, 'class="nz-strip nz-strip--service', "{\n  tabs.length > 1");
  const tabs = between(header, "tabs.length > 1 && (", "<PendingChanges");

  test("the actions sit in the title strip and the tabs strip holds only the tabs", () => {
    expect(title).toContain('class="nz-service-actions"');
    for (const action of [
      "actions.primary",
      "actions.redeploy",
      "actions.runtime",
      "cancel",
      "visit",
      "createUrl",
    ]) {
      expect(title).toContain(action);
    }
    expect(tabs).toContain("<LinkTabs");
    expect(tabs).not.toContain("<Button");
  });

  test("every action hidden on phones is in the More menu with the same attributes", () => {
    const menu = between(title, "<Menu id={moreId}", "</Menu>");
    expect(extras(title, "data-service-action")).toEqual(["redeploy", "action"]);
    for (const attribute of [
      'data-service-action="redeploy"',
      "data-service-action={action}",
      "data-terminal-open={service.id}",
    ]) {
      expect(menu).toContain(attribute);
    }
    // Stop asks in red in both places.
    expect(menu).toContain('data-confirm-danger={action === "stop" ? "true" : undefined}');
    // The main action, Cancel and Visit stay on phones.
    for (const kept of ['data-service-action="cancel"', "href={visit}", "data-create-url"]) {
      const at = title.indexOf(kept);
      const tag = title.slice(title.lastIndexOf("<Button", at), title.indexOf(">", at));
      expect(tag).toStartWith("<Button");
      expect(tag).not.toContain("nz-head-extra");
    }
  });

  test("More shows on phones only, and only when it has something", () => {
    expect(header).toContain(
      "const extras = actions.redeploy || actions.runtime.length > 0 || actions.terminal;",
    );
    expect(projects).toMatch(/\.nz-service-actions > \.nz-btn\.nz-head-more \{\s*display: none;/);
    expect(projects).toMatch(
      /@media \(max-width: 639\.98px\) \{\s*\.nz-service-actions > \.nz-btn\.nz-head-extra \{\s*display: none;\s*\}\s*\.nz-service-actions > \.nz-btn\.nz-head-more \{\s*display: inline-flex;/,
    );
  });

  test("the deployment and preview pages put their extras under More too", () => {
    const deploymentMenu = between(deployment, '<Menu id="nz-deployment-more"', "</Menu>");
    expect(deploymentMenu).toContain("{openLabel}");
    expect(deployment).toContain('deployment?.preview ? "Open preview" : "Open service"');
    expect(deploymentMenu).toContain('data-service-action="rollback"');
    expect(extras(deployment, "data-service-action")).toEqual(["rollback"]);
    const previewMenu = between(preview, '<Menu id="nz-preview-more"', "</Menu>");
    expect(previewMenu).toContain('data-dialog-open="nz-preview-phone"');
    expect(previewMenu).toContain('data-dialog-open="nz-preview-remove"');
    // On desktop each of them is a button of its own, Remove included.
    expect(extras(preview, "data-dialog-open")).toEqual(["nz-preview-phone", "nz-preview-remove"]);
    expect(extras(preview, "form")).toEqual(["nz-preview-redeploy"]);
    expect(previewMenu).toContain('form="nz-preview-redeploy"');
  });
});

describe("one row of tabs (spec 21.15)", () => {
  test("a service's pages leave out the project's row of tabs", () => {
    expect(layout).toContain('menu && section !== "service" && (\n      <div slot="subnav"');
  });
});

describe("white switchers (spec 21.15)", () => {
  test("Dark and Dusk choose white with black text; Light keeps its tint", () => {
    const dark = between(tokens, ':root[data-tone="dark"] {', "}");
    expect(dark).toContain("--nz-switch-fill: #fafafa;");
    expect(dark).toContain("--nz-switch-text: #000000;");
    const dusk = between(tokens, ':root[data-theme="dusk"] {', "}");
    expect(dusk).not.toContain("--nz-switch-");
    const light = between(tokens, ":root {", "}");
    expect(light).toContain("--nz-switch-fill: var(--nz-accent-tint);");
  });

  test("tabs and segmented parts use the switch colors", () => {
    expect(between(components, '.nz-tab[aria-selected="true"],', "}")).toContain(
      "background: var(--nz-switch-fill);",
    );
    expect(
      between(components, '.nz-segmented > .nz-segment[aria-selected="true"] {', "}"),
    ).toContain("color: var(--nz-switch-text);");
  });

  test("a chosen part's count reads on the white fill, links included; underline tabs keep theirs", () => {
    // Analytics' views are links (aria-current), not buttons (aria-selected).
    const segmented = between(
      components,
      '.nz-segmented > .nz-tab:is([aria-selected="true"], [aria-current="page"]) .nz-count {',
      "}",
    );
    expect(segmented).toContain("background: var(--nz-switch-count-fill);");
    expect(segmented).toContain("color: var(--nz-switch-count-text);");
    // Underline tabs have no fill, so the chosen count keeps its grey box and grey text.
    expect(components.replace(/\s+/g, " ")).toContain(
      '.nz-tabs:not(.nz-tabs--underline) .nz-tab:is([aria-selected="true"], [aria-current="page"]) .nz-count { color: var(--nz-switch-count-text); }',
    );
    expect(components).not.toMatch(
      /\n {2}\.nz-tab:is\(\[aria-selected="true"\], \[aria-current="page"\]\) \.nz-count/,
    );
  });

  test("while the white highlight slides, labels stay readable and Compose's text tabs have none", () => {
    const gliding = between(
      motion,
      ':root[data-tone="dark"] .nz-tabs[data-gliding]:not(.nz-tabs--underline) > .nz-tab {',
      "}",
    );
    expect(gliding).toContain("mix-blend-mode: difference;");
    expect(gliding).toContain("transition: none;");
    expect(motion).toContain(".nz-cs-tabs .nz-tab-glider {\n    display: none;");
  });
});

describe("unfinished pages and the Firewall's Server dropdown (spec 21.15, 37)", () => {
  test("only a development server shows the unfinished pages, whatever NODE_ENV a build ran under", () => {
    const unfinished = read("lib/unfinished.ts");
    expect(unfinished).toContain(
      'export const SHOW_UNFINISHED: boolean = import.meta.env.MODE === "development";',
    );
    expect(unfinished).not.toContain("import.meta.env.DEV");
  });

  test("Server is a labelled dropdown in the title row, however many servers there are", () => {
    const frame = read("components/firewall/FirewallFrame.astro");
    const title = between(frame, '<PageHead title="Firewall" class="nz-fw-title">', "</PageHead>");
    expect(title).toContain('<label class="nz-fw-server-label" for="nz-fw-server">Server</label>');
    expect(title).toContain('id="nz-fw-server"');
    expect(title).toContain("Strict mode");
    expect(between(frame, '<div class="nz-fw-head">', "</div>")).not.toContain("<select");
    expect(frame).not.toContain("nz-fw-servers");
    expect(frame).not.toContain("data-few");
  });

  test("a range group's links centre their label", () => {
    const m10 = read("styles/m10.css");
    expect(between(m10, ".nz-range-group .nz-segment {", "}")).toContain("display: inline-flex;");
  });
});
