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
    // A pull request preview's deploy names its pull request (spec 33.1).
    expect(listTrigger("preview", { number: 42 })).toBe("Preview #42");
    expect(listTrigger("preview")).toBe("preview");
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
    // The bell shows the message alone, like the Deployments page (spec 21.15); the commit and
    // trigger are in the row's hover title.
    const markup = read("components/shell/Bell.astro");
    expect(markup).toContain('<DeployDescription title={item.title} class="nz-bell-card-title" />');
    expect(markup).toContain("title={bellRowTitle(item)}");
    // The bell redraws its rows in the browser with the same markup.
    const bell = read("client/bell.ts");
    expect(bell).toContain('"nz-deploy-desc nz-bell-card-title"');
    expect(bell).toContain("deployDescription(item.title, null, null)");
    expect(bell).toContain("line.title = text.full");
    expect(bell).toContain('"nz-deploy-desc-text"');
    expect(bell).not.toContain('"nz-deploy-desc-meta"');
    expect(bell).toContain("card.title = bellRowTitle(item)");
    expect(read("components/agent/Conversation.tsx")).toContain(
      'className="nz-deploy-desc" title={row.full}',
    );
  });
});

describe("the Deployments table fits the page (spec 32.18)", () => {
  const css = read("styles/refresh-projects.css");
  const page = read("pages/[workspace]/dashboard/deployments/index.astro");

  test("Service with its project, Status, Commit, Deployed and an ⓘ; no Server (spec 21.14)", () => {
    const heads = [...page.matchAll(/<th class="[^"]*">([^<]+)<\/th>/g)].map((match) => match[1]);
    expect(heads).toEqual(["Service", "Status", "Commit", "Deployed"]);
    expect(page).toContain(
      '<th class="nz-deploy-col-more"><span class="nz-visually-hidden">Details</span></th>',
    );
    expect(page).not.toContain("item.server");
    expect(page).toContain('class="nz-deploy-col-status" data-status-cell');
    // The environment, branch, commit, who started it, the time taken and why it failed are in
    // the row's ⓘ; the time taken is still kept up to date there.
    expect(page).toContain('<td class="nz-deploy-col-more">');
    expect(page).toContain("data-duration-ms={item.durationMs");
    expect(page).toContain("data-deploy-error");
    expect(page).toContain('class="nz-deploy-col-time"><Time date={item.createdAt}');
    // The table is laid out in fixed columns inside its card, so it never scrolls sideways.
    expect(rule(css, ".nz-deployments-table .nz-table")).toContain("table-layout: fixed");
    expect(rule(css, ".nz-deploys-card")).toContain("overflow: hidden");
  });

  test("the commit's message is one line, whole on keyboard focus", () => {
    expect(page).toContain('<DeployDescription title={item.title} class="nz-deploy-message" />');
    // While its row has keyboard focus, the message shows whole too: it isn't inside the link.
    expect(
      rule(
        css,
        ".nz-deployments-table tr:has(:focus-visible:not([data-quiet-focus])) .nz-deploy-desc",
      ),
    ).toContain("white-space: normal");
    // So do the cut names.
    const focused = rule(
      css,
      ".nz-deployments-table\n    tr:has(:focus-visible:not([data-quiet-focus]))\n    :is(.nz-deploy-service, .nz-deploy-project)",
    );
    expect(focused).toContain("white-space: normal");
    expect(focused).toContain("overflow-wrap: anywhere");
  });

  test("below 1024px each deployment is two lines: service and status, then commit, time and ⓘ", () => {
    const narrow = css.slice(css.indexOf("@media (max-width: 1023.98px)"));
    expect(narrow.length).toBeGreaterThan(0);
    expect(rule(narrow, ".nz-deployments-table .nz-table thead")).toContain("display: none");
    const row = rule(narrow, ".nz-deployments-table .nz-table tbody tr");
    expect(row).toContain("display: grid");
    expect(row).toContain('"main status status"');
    expect(row).toContain('"commit time more"');
    expect(rule(narrow, ".nz-deployments-table td.nz-deploy-col-time")).toContain(
      "grid-area: time",
    );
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
