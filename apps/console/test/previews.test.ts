import { describe, expect, test } from "bun:test";
import {
  agoLabel,
  branchList,
  isFilePath,
  notSharedLabel,
  previewFiles,
  previewLine,
  usedSlots,
} from "../src/lib/previews.ts";

/** A preview as the control plane sends it, with only what a test sets changed. */
function preview(change: Record<string, unknown> = {}) {
  return {
    number: 42,
    title: "Add the header",
    state: "ready",
    note: null,
    headBranch: "feature",
    baseBranch: "main",
    commit: "a".repeat(40),
    author: "maya",
    url: null,
    fromFork: false,
    hostname: "pr-42-web.apps.example.com",
    serviceId: "s1",
    openedAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    closedAt: null,
    place: null,
    lastDeployment: null,
    ...change,
  } as Parameters<typeof previewLine>[0];
}

describe("pull request previews in the console (spec 33.1)", () => {
  test("Not shared: variables by name, mounted files by their path", () => {
    expect(isFilePath("/run/key.pem")).toBe(true);
    expect(isFilePath("STRIPE_SECRET")).toBe(false);
    expect(notSharedLabel([])).toBe("None");
    expect(notSharedLabel(["A"])).toBe("1 variable");
    expect(notSharedLabel(["A", "B"])).toBe("2 variables");
    expect(notSharedLabel(["/run/key.pem"])).toBe("1 file");
    expect(notSharedLabel(["A", "/run/key.pem", "/etc/app.json"])).toBe("1 variable and 2 files");
  });

  test("an app's files are its file mounts' paths, nothing else", () => {
    expect(
      previewFiles({
        mounts: [
          { type: "volume", id: "v1", name: "data", containerPath: "/data" },
          { type: "file", id: "f1", containerPath: "/run/key.pem" },
          { type: "bind", id: "b1", hostPath: "/srv", containerPath: "/srv" },
          { type: "file", id: "f2", containerPath: "" },
        ],
      }),
    ).toEqual(["/run/key.pem"]);
    expect(previewFiles(null)).toEqual([]);
    expect(previewFiles({})).toEqual([]);
  });

  test("a waiting preview says why: the limit, or its previous preview still being removed", () => {
    expect(previewLine(preview({ state: "waiting" }), 3)).toBe(
      "No preview: this app already has 3 open previews. It builds when another closes.",
    );
    const leftover =
      "The previous preview of this pull request is still being removed. This one starts right after.";
    expect(previewLine(preview({ state: "waiting", note: leftover }), 3)).toBe(leftover);
  });

  test("slots, branches and times read the way the tab shows them", () => {
    expect(usedSlots({ open: [preview(), preview({ state: "waiting", serviceId: null })] })).toBe(
      1,
    );
    expect(branchList(["main"])).toBe("main");
    const now = new Date("2026-12-16T01:00:00.000Z");
    expect(agoLabel(new Date("2026-12-16T00:59:30.000Z"), now)).not.toBe("");
  });
});
