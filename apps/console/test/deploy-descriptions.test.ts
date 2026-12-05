import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deploySummary } from "../src/lib/agent/deploy-summary.ts";
import { deployDescription, listTrigger } from "../src/lib/deploys.ts";

/**
 * Spec 32.18: a deployment's description (commit message, short commit and trigger) is one line
 * in every list, the message cut with an ellipsis and the commit and trigger never cut, with the
 * whole line on hover and keyboard focus; the Deployments table fits the page with Status always
 * visible, and stacks below 1024px. The layout itself is measured in a browser by
 * e2e/deploy-descriptions.e2e.ts; these check the words and the rules that make it.
 */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");
const LONG = "fix(seo): update social preview title, description & OG image for WhatsApp links";

/** The declarations of the first rule whose selector list is exactly `selector`. */
function rule(css: string, selector: string): string {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const at = text.indexOf(`${selector} {`);
  if (at < 0) throw new Error(`No rule for ${selector}`);
  const start = text.indexOf("{", at) + 1;
  return text.slice(start, text.indexOf("}", start));
}

describe("a deployment's description (spec 32.18)", () => {
  test("the message, then the short commit and the trigger, as one line", () => {
    const text = deployDescription(LONG, "e7a3c0e", "push");
    expect(text).toEqual({
      message: LONG,
      commit: "e7a3c0e",
      trigger: "push",
      full: `${LONG} · e7a3c0e · push`,
    });
  });

  test("a message with line breaks reads as one line", () => {
    expect(deployDescription("Fix the build\n\nand the  tests ", null, null)).toEqual({
      message: "Fix the build and the tests",
      commit: null,
      trigger: null,
      full: "Fix the build and the tests",
    });
    expect(deployDescription("Redeploy", null, "redeploy").full).toBe("Redeploy · redeploy");
  });

  test('the trigger words lists use ("push", "redeploy"), none for a manual deploy', () => {
    expect(listTrigger("push")).toBe("push");
    expect(listTrigger("redeploy")).toBe("redeploy");
    expect(listTrigger("agent")).toBe("Agent");
    expect(listTrigger("manual")).toBeNull();
    expect(listTrigger(null)).toBeNull();
  });
});

describe("the one-line rule in every list (spec 32.18)", () => {
  const operations = read("styles/operations.css");

  test("the message is cut with an ellipsis and the commit and trigger never are", () => {
    const line = rule(operations, ".nz-deploy-desc");
    expect(line).toContain("display: flex");
    expect(line).toContain("white-space: nowrap");
    expect(line).toContain("min-width: 0");
    const message = rule(operations, ".nz-deploy-desc-text");
    expect(message).toContain("overflow: hidden");
    expect(message).toContain("text-overflow: ellipsis");
    expect(message).toContain("min-width: 0");
    expect(message).toMatch(/flex: 0 1 auto/);
    // The commit and trigger don't shrink or wrap.
    const meta = rule(operations, ".nz-deploy-desc-meta");
    expect(meta).toContain("flex: none");
    expect(meta).toContain("white-space: pre");
  });

  test("keyboard focus on its row shows the whole line, wrapped", () => {
    const focused = rule(
      operations,
      ":focus-visible:not([data-quiet-focus]) .nz-deploy-desc,\n  .nz-deploy-desc:focus-visible",
    );
    expect(focused).toContain("display: block");
    expect(focused).toContain("white-space: normal");
  });

  test("the Deployments page, the service's Deployments tab and the bell use it, with the full line as the title", () => {
    const component = read("components/deploys/DeployDescription.astro");
    expect(component).toContain("title={text.full}");
    expect(component).toContain('class="nz-deploy-desc-text"');
    expect(component).toContain('class="nz-deploy-desc-meta"');
    const page = read("pages/[workspace]/dashboard/deployments/index.astro");
    expect(page).toContain("<DeployDescription title={item.title}");
    expect(page).not.toContain("{item.title}\n");
    expect(read("components/deploys/DeploymentsPanel.astro")).toContain("<DeployDescription");
    expect(read("components/shell/Bell.astro")).toContain("<DeployDescription");
    // The bell redraws its cards in the browser with the same markup.
    const bell = read("client/bell.ts");
    expect(bell).toContain('"nz-deploy-desc nz-bell-card-title"');
    expect(bell).toContain("line.title = text.full");
    expect(bell).toContain('"nz-deploy-desc-text"');
    expect(bell).toContain('"nz-deploy-desc-meta"');
    expect(read("components/agent/Conversation.tsx")).toContain(
      'className="nz-deploy-desc" title={row.full}',
    );
  });
});

describe("the Deployments table fits the page (spec 32.18)", () => {
  const operations = read("styles/operations.css");

  test("names keep their natural width unless the table would scroll; the service column takes the rest", () => {
    const desktop = operations.slice(operations.indexOf("@media (min-width: 1024px) {"));
    expect(desktop.length).toBeGreaterThan(0);
    // One grid whose rows share its columns: Service the rest (never less than its own
    // minimum), Type natural, Project, Environment and Server natural unless there's no room,
    // then Deployed, Duration and Status natural.
    const table = rule(desktop, ".nz-deployments-table .nz-table");
    expect(table).toContain("display: grid");
    expect(table.replace(/\s+/g, " ")).toContain(
      "minmax(auto, 1fr) max-content repeat(3, minmax(auto, max-content)) max-content max-content max-content",
    );
    const rows = rule(
      desktop,
      ".nz-deployments-table .nz-table thead,\n    .nz-deployments-table .nz-table tbody,\n    .nz-deployments-table .nz-table tr",
    );
    expect(rows).toContain("grid-template-columns: subgrid");
    // A name cell's content doesn't hold its column open (its header does), so a name is cut
    // only when the room runs out; the whole name shows on hover (its title) and, wrapped,
    // while its row has keyboard focus.
    expect(rule(desktop, ".nz-deployments-table td.nz-deploy-name-cell")).toContain(
      "overflow: hidden",
    );
    expect(
      rule(
        desktop,
        ".nz-deployments-table tr:has(:focus-visible:not([data-quiet-focus])) .nz-deploy-name",
      ),
    ).toContain("white-space: normal");
    expect(rule(operations, ".nz-deployments-table .nz-deploy-name")).not.toContain("max-width");
    // Service's minimum: the short commit and trigger after about a letter of the message.
    expect(rule(desktop, ".nz-deployments-table .nz-deploy-desc")).toContain(
      "grid-template-columns: minmax(auto, max-content) max-content",
    );
    expect(rule(desktop, ".nz-deployments-table .nz-deploy-desc-text")).toContain("min-width: 1em");
    expect(rule(desktop, ".nz-deployments-table .nz-deploy-cell > .nz-truncate")).toContain(
      "contain: inline-size",
    );
    expect(rule(operations, ".nz-deployments-table .nz-deploy-cell")).toContain("min-width: 0");
    const page = read("pages/[workspace]/dashboard/deployments/index.astro");
    expect(
      page.match(
        /<td class="nz-cell-dim nz-deploy-col-more nz-deploy-name-cell"><span class="nz-truncate nz-deploy-name" title=\{item\.\w+\.name\}/g,
      ),
    ).toHaveLength(3);
  });

  test("on narrow desktops cells are tighter and the time and duration may take two lines", () => {
    const at = operations.indexOf("@media (min-width: 1024px) and (max-width: 1279.98px)");
    expect(at).toBeGreaterThan(0);
    const narrow = operations.slice(at);
    const cells = rule(
      narrow,
      ".nz-deployments-table .nz-table th,\n    .nz-deployments-table .nz-table td",
    );
    expect(cells).toContain("padding-left: 6px");
    expect(cells).toContain("padding-right: 6px");
    expect(rule(narrow, ".nz-deployments-table .nz-table :is(th, td):first-child")).toContain(
      "padding-left: 8px",
    );
    expect(rule(narrow, ".nz-deployments-table .nz-table :is(th, td):last-child")).toContain(
      "padding-right: 8px",
    );
    expect(rule(narrow, ".nz-deployments-table .nz-table").replace(/\s+/g, " ")).toContain(
      "min-content min-content max-content",
    );
  });

  test("below 1024px each deployment is a stacked row: service, description, status and time", () => {
    const narrow = operations.slice(operations.indexOf("@media (max-width: 1023.98px)"));
    expect(narrow.length).toBeGreaterThan(0);
    expect(rule(narrow, ".nz-deployments-table .nz-table thead")).toContain("display: none");
    const row = rule(narrow, ".nz-deployments-table .nz-table tbody tr");
    expect(row).toContain("display: grid");
    expect(row).toContain('"main status"');
    expect(row).toContain('"main time"');
    expect(
      rule(narrow, ".nz-table-wrap.nz-deployments-table .nz-table tbody tr td.nz-deploy-col-more"),
    ).toContain("display: none");
    const page = read("pages/[workspace]/dashboard/deployments/index.astro");
    // Type, project, environment, server and duration fold away; the rest stay.
    expect(page.match(/nz-deploy-col-more/g)).toHaveLength(5);
    expect(page).toContain('class="nz-deploy-col-status" data-status-cell');
    expect(page).toContain('class="nz-cell-dim nz-deploy-col-time"');
  });
});

describe("the Agent's deploy summaries (spec 32.18)", () => {
  const result = JSON.stringify(
    {
      service: "web",
      deployments: [
        {
          id: "",
          status: "Active",
          title: LONG,
          trigger: "push",
          commit: "e7a3c0e",
          error: null,
          startedAt: "2026-12-04T10:00:00.000Z",
          finishedAt: "2026-12-04T10:01:00.000Z",
        },
        {
          id: "",
          status: "Failed",
          title: "Deploy from the Agent",
          trigger: "agent",
          commit: null,
          error: "Build failed",
          startedAt: "2026-12-04T09:00:00.000Z",
          finishedAt: null,
        },
        {
          id: "",
          status: "Previous version",
          title: "Manual deployment",
          trigger: "manual",
          commit: "abc1234",
          startedAt: "not a time",
        },
      ],
    },
    null,
    2,
  );

  test("a List deployments step shows each deployment's one-line description, status and time", () => {
    const rows = deploySummary({ capability: "list_deployments", state: "succeeded", result });
    expect(rows).not.toBeNull();
    expect(rows?.map((row) => [row.full, row.status, row.tone])).toEqual([
      [`${LONG} · e7a3c0e · push`, "Active", "ok"],
      ["Deploy from the Agent · Agent", "Failed", "fail"],
      ["Manual deployment · abc1234", "Previous version", "idle"],
    ]);
    expect(rows?.[0]?.commit).toBe("e7a3c0e");
    expect(rows?.[0]?.trigger).toBe("push");
    expect(rows?.[0]?.at?.toISOString()).toBe("2026-12-04T10:00:00.000Z");
    expect(rows?.[2]?.at).toBeNull();
  });

  test("other steps, unfinished ones and results that aren't a list show none", () => {
    expect(deploySummary({ capability: "read_service", state: "succeeded", result })).toBeNull();
    expect(deploySummary({ capability: "list_deployments", state: "failed", result })).toBeNull();
    expect(
      deploySummary({ capability: "list_deployments", state: "succeeded", result: null }),
    ).toBeNull();
    expect(
      deploySummary({
        capability: "list_deployments",
        state: "succeeded",
        result: result.slice(0, 200),
      }),
    ).toBeNull();
    expect(
      deploySummary({
        capability: "list_deployments",
        state: "succeeded",
        result: JSON.stringify({ service: "web", deployments: [] }),
      }),
    ).toBeNull();
  });

  test("the summary's rows sit beside the status and time, which are never cut", () => {
    const agent = read("styles/agent.css");
    expect(rule(agent, ".nz-action-deploy > .nz-deploy-desc")).toContain("flex: 1 1 auto");
    const side = rule(agent, ".nz-action-deploy-status,\n  .nz-action-deploy-time");
    expect(side).toContain("flex: none");
    expect(side).toContain("white-space: nowrap");
  });
});
