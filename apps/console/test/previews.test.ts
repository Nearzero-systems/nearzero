import { describe, expect, test } from "bun:test";
import { PREVIEW_REMOVED_BY_PERSON } from "@nearzero/shared/browser";
import {
  agoLabel,
  branchList,
  canRedeployPreview,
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

  test("Redeploy is offered only where the API takes it", () => {
    const view = (change: Record<string, unknown> = {}) =>
      ({
        settings: { enabled: true, baseBranches: [], limit: 3, forks: false, notShared: [] },
        appBranch: "main",
        available: true,
        reason: null,
        canManage: true,
        notice: null,
        open: [],
        closed: [],
        branches: ["main"],
        sample: false,
        ...change,
      }) as Parameters<typeof canRedeployPreview>[0];
    expect(canRedeployPreview(view(), preview())).toBe(true);
    expect(canRedeployPreview(view({ canManage: false }), preview())).toBe(false);
    expect(canRedeployPreview(view({ available: false }), preview())).toBe(false);
    expect(
      canRedeployPreview(
        view({
          settings: { enabled: false, baseBranches: [], limit: 3, forks: false, notShared: [] },
        }),
        preview(),
      ),
    ).toBe(false);
    for (const state of ["waiting", "not_built"]) {
      expect(canRedeployPreview(view(), preview({ state }))).toBe(false);
    }
    expect(canRedeployPreview(view(), preview({ closedAt: "2026-12-16T00:00:00.000Z" }))).toBe(
      false,
    );
    // Removed by a person: Redeploy brings it back. Taken down by the settings: it doesn't.
    const removed = { state: "removed", serviceId: null, note: PREVIEW_REMOVED_BY_PERSON };
    expect(canRedeployPreview(view(), preview(removed))).toBe(true);
    expect(canRedeployPreview(view(), preview({ ...removed, baseBranch: "develop" }))).toBe(false);
    expect(canRedeployPreview(view(), preview({ ...removed, fromFork: true }))).toBe(false);
    expect(
      canRedeployPreview(
        view(),
        preview({ ...removed, note: "This app now builds another repository." }),
      ),
    ).toBe(false);
  });
});
