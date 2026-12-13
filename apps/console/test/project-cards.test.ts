import { describe, expect, test } from "bun:test";
import type { DeploymentView } from "../src/lib/data/operations-types.ts";
import {
  agoText,
  byProject,
  productionDeployments,
  projectLetter,
  projectState,
  recentByProject,
} from "../src/lib/project-cards.ts";
import { recentPreviews } from "../src/lib/project-previews.ts";

/** The Projects page's cards and Production card, from the newest deployments and hostnames. */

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
  test("its pill: Building while any service builds, else Error while any service's last deploy failed", () => {
    expect(projectState([deployment("a", "web", "active", 5)])).toBeNull();
    expect(
      projectState([deployment("a", "web", "active", 5), deployment("b", "api", "building", 1)]),
    ).toEqual({ status: "run", label: "Building" });
    expect(
      projectState([deployment("a", "web", "failed", 5), deployment("b", "web", "active", 60)]),
    ).toEqual({ status: "fail", label: "Error" });
    // A failure that a newer deploy of the same service replaced doesn't count.
    expect(
      projectState([deployment("a", "web", "active", 5), deployment("b", "web", "failed", 60)]),
    ).toBeNull();
  });

  test("deployments group by project, newest first", () => {
    const groups = byProject([
      deployment("old", "web", "previous", 90),
      deployment("new", "web", "active", 2),
      deployment("blog", "site", "active", 1, { project: "blog" }),
    ]);
    expect(groups.get("shop")?.map((item) => item.id)).toEqual(["new", "old"]);
    expect(groups.get("blog")?.map((item) => item.id)).toEqual(["blog"]);
  });

  test("short times and letters", () => {
    expect(agoText(new Date(NOW.getTime() - 30_000), NOW)).toBe("just now");
    expect(agoText(new Date(NOW.getTime() - 2 * 86_400_000), NOW)).toBe("2d ago");
    expect(projectLetter(" shop")).toBe("S");
    expect(projectLetter("")).toBe("?");
  });

  test("projects the newest page left out are looked up by name, only when there are more", async () => {
    const asked: (string | undefined)[] = [];
    const rows = [deployment("a", "web", "active", 5)];
    const load = async (query: { search?: string }) => {
      asked.push(query.search);
      if (query.search === "Blog") {
        return {
          deployments: [
            deployment("x", "site", "active", 600, { project: "blog" }),
            deployment("y", "other", "active", 700, { project: "blogroll" }),
          ],
          total: 2,
          page: 1,
          pageSize: 25,
        };
      }
      return { deployments: rows, total: 300, page: 1, pageSize: 100 };
    };
    const projects = [
      { id: "shop", name: "Shop", serviceCount: 1 },
      { id: "blog", name: "Blog", serviceCount: 1 },
      { id: "empty", name: "Empty", serviceCount: 0 },
    ];
    const recent = await recentByProject(load, projects);
    expect(asked).toEqual([undefined, "Blog"]);
    expect(recent.byProject.get("blog")?.map((item) => item.id)).toEqual(["x"]);
    expect(recent.newest).toEqual(rows);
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
