import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PUSH_DEPLOYS_PAUSED_NOTE, ROLLBACK_DATABASE_NOTE } from "@nearzero/shared/browser";
import { aroundLink, rollbackConfirm, rollbackVersion, rolledBackTo } from "../src/lib/deploys.ts";

/**
 * Rollbacks in the console (spec 33.2, 33.2a): the confirmation's words, the link to the
 * version a rollback went back to and the database note's link.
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
