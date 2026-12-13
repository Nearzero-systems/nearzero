import { describe, expect, test } from "bun:test";
import type { DeploymentView } from "../src/lib/data/operations-types.ts";
import { agoText, productionDeployments, projectLetter } from "../src/lib/project-cards.ts";
import { recentPreviews } from "../src/lib/project-previews.ts";

/** The Projects page's cards and its Production card, from the newest deployments. */

const NOW = new Date("2026-12-14T12:00:00Z");

function deployment(
  id: string,
  service: string,
  status: string,
  minutesAgo: number,
  extra: Partial<{ project: string; environment: string }> = {},
): DeploymentView {
  return {
    id,
    status,
    statusLabel: status,
    title: `Deploy ${id}`,
    service: { id: service, name: service },
    project: { id: extra.project ?? "shop", name: "Shop" },
    environment: { id: extra.environment ?? "shop-prod", name: "production" },
    source: {},
    createdAt: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
  } as unknown as DeploymentView;
}

describe("a project card (spec 5.1)", () => {
  test("short times and letters", () => {
    expect(agoText(new Date(NOW.getTime() - 30_000), NOW)).toBe("just now");
    expect(agoText(new Date(NOW.getTime() - 2 * 86_400_000), NOW)).toBe("2d ago");
    expect(projectLetter(" shop")).toBe("S");
    expect(projectLetter("")).toBe("?");
  });
});

describe("the Production card", () => {
  test("each production service's newest deployment, newest first", () => {
    const projects = [
      {
        environments: [
          { id: "shop-prod", name: "production", isDefault: false, isProduction: true },
          { id: "shop-dev", name: "development", isDefault: true, isProduction: false },
        ],
      },
    ];
    const list = productionDeployments(
      [
        deployment("dev", "web", "active", 1, { environment: "shop-dev" }),
        deployment("web-new", "web", "active", 5),
        deployment("web-old", "web", "previous", 50),
        deployment("api", "api", "failed", 20),
        deployment("gone", "worker", "removed", 2),
      ],
      projects,
    );
    expect(list.map((item) => item.id)).toEqual(["web-new", "api"]);
  });
});

describe("recent previews", () => {
  test("there are none outside development samples", () => {
    expect(recentPreviews(new URL("https://console.example.com/acme/dashboard/projects"))).toEqual(
      [],
    );
  });
});
