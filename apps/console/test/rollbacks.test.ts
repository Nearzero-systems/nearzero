import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DOCKER_CLEANUP_TEXT,
  KEEP_VERSIONS_REFUSED,
  MAX_KEEP_VERSIONS,
  MIN_KEEP_VERSIONS,
  PUSH_DEPLOYS_PAUSED_NOTE,
  ROLLBACK_DATABASE_NOTE,
} from "@nearzero/shared/browser";
import {
  aroundLink,
  keptImagesLine,
  rollbackConfirm,
  rollbackVersion,
  rolledBackTo,
} from "../src/lib/deploys.ts";
import { wholeNumberInRange } from "../src/lib/number-fields.ts";
import { deploySettings, keepVersionsOf } from "../src/lib/runtime-rules.ts";

/**
 * Rollbacks in the console (spec 33.2, 33.2a): the confirmation's words, the link to the
 * version a rollback went back to, the database note's link, "Versions kept for rollback" and
 * the disk space line under it, and the daily cleanup's words. rollbacks.e2e.ts checks them in
 * a browser.
 */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

const COMMIT = "4f2a91c0e9d1b2a3c4d5e6f708192a3b4c5d6e7f";

describe("Redeploy this version (spec 33.2)", () => {
  test("the confirmation names the short commit and the title, and keeps today's settings", () => {
    const version = {
      commit: COMMIT,
      title: "Fix checkout totals",
      finishedAt: "2026-12-09T14:05:41.000Z",
      createdAt: "2026-12-09T14:03:00.000Z",
    };
    expect(rollbackVersion(version)).toBe("4f2a91c");
    expect(rollbackConfirm(version)).toBe(
      'Go back to 4f2a91c "Fix checkout totals"? Your current variables and settings are kept.',
    );
  });

  test("a version without a commit is named by when it went live, else when it was created", () => {
    const image = {
      commit: null,
      title: "Manual deployment",
      finishedAt: "2026-12-09T14:05:41.000Z",
      createdAt: "2026-12-09T14:03:00.000Z",
    };
    expect(rollbackVersion(image)).toBe("the version of 2026-12-09 14:05 UTC");
    expect(rollbackConfirm(image)).toBe(
      'Go back to the version of 2026-12-09 14:05 UTC "Manual deployment"? Your current variables and settings are kept.',
    );
    expect(rollbackVersion({ ...image, finishedAt: null })).toBe(
      "the version of 2026-12-09 14:03 UTC",
    );
  });

  test("a rollback links the version it went back to by its commit and title", () => {
    expect(rolledBackTo({ commit: COMMIT, title: "Fix checkout totals" })).toBe(
      '4f2a91c "Fix checkout totals"',
    );
    expect(rolledBackTo({ commit: null, title: "Manual deployment" })).toBe("Manual deployment");
  });

  test("the database note links its Backups tab in the shared words", () => {
    const note = aroundLink(ROLLBACK_DATABASE_NOTE, "Backups tab");
    expect(note).toEqual({
      before: "Databases can't be rolled back. Restore a backup on the ",
      link: "Backups tab",
      after: ".",
    });
    expect(aroundLink("No such phrase here.", "Backups tab")).toBeNull();
  });

  test("the pages and row menus use the shared words and the same action", () => {
    const detail = read("pages/[workspace]/dashboard/deployments/[id].astro");
    const list = read("pages/[workspace]/dashboard/deployments/index.astro");
    const panel = read("components/deploys/DeploymentsPanel.astro");
    for (const page of [detail, list, panel]) {
      expect(page).toContain('data-service-action="rollback"');
      expect(page).toContain('data-confirm-label="Redeploy this version"');
      expect(page).toContain("rollbackConfirm(");
      expect(page).toContain("can.rollback");
    }
    // The list asks first: its page has the "Confirm action" dialog.
    expect(list).toContain("<ConfirmActionDialog />");
    expect(detail).toContain("ROLLBACK_DATABASE_NOTE");
    expect(read("components/deploys/PushDeploysPaused.astro")).toContain(
      "PUSH_DEPLOYS_PAUSED_NOTE",
    );
    expect(PUSH_DEPLOYS_PAUSED_NOTE).toBe("Push deploys are paused because you rolled back.");
    const client = read("client/deploys.ts");
    expect(client).toContain("/push-deploys/resume");
    expect(client).toContain('action === "rollback"');
  });
});

describe("Versions kept for rollback (spec 33.2a)", () => {
  test("a saved value reads as the control plane reads it: 1 to 20, else 5", () => {
    expect(deploySettings({ deploy: { keepVersions: 8 } }).keepVersions).toBe(8);
    // A Compose service saved before 33.2 has none.
    expect(deploySettings({ deploy: { autodeploy: true } }).keepVersions).toBe(5);
    expect(deploySettings({}).keepVersions).toBe(5);
    expect(keepVersionsOf(0)).toBe(MIN_KEEP_VERSIONS);
    expect(keepVersionsOf(99)).toBe(MAX_KEEP_VERSIONS);
    expect(keepVersionsOf(2.6)).toBe(3);
    expect(keepVersionsOf("7")).toBe(5);
    expect(keepVersionsOf(Number.NaN)).toBe(5);
  });

  test("the field takes a whole number from 1 to 20 and refuses anything else", () => {
    for (const text of ["1", "5", "20", " 12 ", "05"]) {
      expect(wholeNumberInRange(text, MIN_KEEP_VERSIONS, MAX_KEEP_VERSIONS), text).toBe(true);
    }
    for (const text of ["", "0", "21", "-1", "2.5", "1e1", "five", "+3"]) {
      expect(wholeNumberInRange(text, MIN_KEEP_VERSIONS, MAX_KEEP_VERSIONS), text).toBe(false);
    }
    // A number input the browser couldn't read reports an empty value.
    expect(wholeNumberInRange("", 1, 20, true)).toBe(false);
    const field = read("components/services/KeepVersionsField.astro");
    expect(field).toContain("data-whole={KEEP_VERSIONS_REFUSED}");
    expect(field).toContain("min={MIN_KEEP_VERSIONS}");
    expect(field).toContain("max={MAX_KEEP_VERSIONS}");
    expect(read("client/forms.ts")).toContain("wholeNumberInRange(value, min, max, unreadable)");
    expect(KEEP_VERSIONS_REFUSED).toBe("Keep from 1 to 20 versions.");
  });

  test("the line under it: the kept images' size on the server, or why it couldn't be read", () => {
    const versions = [
      {
        deploymentId: "d1",
        commit: COMMIT,
        title: "Fix checkout totals",
        image: "nearzero/web-abc123:4f2a91c0",
        present: true,
        bytes: 1_342_177_280,
      },
    ];
    expect(keptImagesLine({ keep: 5, versions, totalBytes: 1_342_177_280 }, "prod-1")).toBe(
      "Kept images use 1.25 GB on prod-1.",
    );
    expect(keptImagesLine({ keep: 5, versions, totalBytes: 52_428_800 }, "Nearzero host")).toBe(
      "Kept images use 50.0 MB on Nearzero host.",
    );
    // A server the person wasn't given isn't named.
    expect(keptImagesLine({ keep: 5, versions, totalBytes: 52_428_800 }, null)).toBe(
      "Kept images use 50.0 MB on its server.",
    );
    expect(
      keptImagesLine(
        { keep: 5, versions: [], totalBytes: null, unavailable: "prod-1 isn't connected." },
        "prod-1",
      ),
    ).toBe("Couldn't read the kept images: prod-1 isn't connected.");
    expect(keptImagesLine({ keep: 5, versions: [], totalBytes: 0 }, "prod-1")).toBe(
      "No versions are kept yet.",
    );
  });
});

describe("the daily Docker cleanup (spec 33.2a)", () => {
  test("the server dialog's switch says versions kept for rollback stay", () => {
    expect(DOCKER_CLEANUP_TEXT).toBe(
      "Removes unused images and build cache every day at 23:50 server time. Versions kept for rollback stay.",
    );
    const dialog = read("components/servers/ServerDialog.astro");
    expect(dialog).toContain("description={DOCKER_CLEANUP_TEXT}");
    expect(dialog).not.toContain('every day at 23:50 server time."');
  });
});
