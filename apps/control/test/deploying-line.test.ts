import { describe, expect, test } from "bun:test";
import { DEPLOY_TRIGGERS, type DeployTrigger } from "@nearzero/shared";
import { deployingLine } from "../src/deploys/pipeline.ts";

/** A deploy log's first line of its own (spec 6.5): what goes where, and what started it. */
describe("what a deploy log says it is deploying", () => {
  const line = (trigger: DeployTrigger) =>
    deployingLine(
      { name: "web", kind: "application" },
      {
        project_name: "shop",
        environment_name: "production",
        server_name: "web-1",
        trigger,
      },
    );

  test("names the service, its place and its server", () => {
    expect(line("push")).toBe(
      "Deploying web (Application) in shop / production on web-1, started by a push.",
    );
  });

  test("says in words what started it, for every way a deploy starts", () => {
    expect(DEPLOY_TRIGGERS.map((trigger) => line(trigger).split(", started by ")[1])).toEqual([
      "a push.",
      "a new tag.",
      "a webhook.",
      "hand.",
      "the Agent.",
      "a redeploy.",
      "a reload.",
      "a rollback.",
      "a pull request.",
    ]);
  });
});
