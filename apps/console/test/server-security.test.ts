import { describe, expect, test } from "bun:test";
import {
  SECURITY_UPDATES_TEXT,
  SERVER_RESTART_TEXT,
  type SecurityUpdatesView,
  type ServerRestartView,
} from "@nearzero/shared/browser";
import { packagesLine, sentence, updateStates } from "../src/lib/server-security.ts";

/**
 * What the Security tab says of a server's updates (spec 46.3): what went wrong, then what goes on,
 * then what waits for the person, each with the one button that helps.
 */

const check = {
  at: "2026-12-25T10:00:00.000Z",
  system: "Ubuntu 24.04 LTS",
  family: "apt" as const,
  unsupported: null,
  automatic: true,
  waiting: 0,
  waitingPackages: [] as string[],
  other: 4,
  restart: false,
  restartPackages: [] as string[],
  lastInstalledAt: null,
};

function view(patch: Partial<SecurityUpdatesView> = {}): SecurityUpdatesView {
  return {
    automatic: true,
    check,
    checkError: null,
    checking: false,
    installing: false,
    lastRun: null,
    lastRestart: null,
    ...patch,
  };
}

function states(
  shown: SecurityUpdatesView | null,
  more: Partial<Parameters<typeof updateStates>[0]> = {},
) {
  return updateStates({
    name: "web-1",
    setUp: true,
    ready: true,
    canManage: true,
    view: shown,
    failed: null,
    ...more,
  });
}

const brief = (list: ReturnType<typeof updateStates>) =>
  list.map((state) => [state.title, state.tone, state.action]);

const restart = (patch: Partial<ServerRestartView>): ServerRestartView => ({
  at: "2026-12-25T10:00:00.000Z",
  state: "restarting",
  step: "waiting",
  finishedAt: null,
  services: 2,
  down: [],
  error: null,
  away: false,
  ...patch,
});

describe("where a server's security updates stand (spec 46.3)", () => {
  test("up to date stands alone, with nothing to press", () => {
    expect(brief(states(view()))).toEqual([[SECURITY_UPDATES_TEXT.upToDate, "ok", null]]);
  });

  test("updates waiting name their packages and offer Update now", () => {
    const waiting = view({
      check: { ...check, waiting: 3, waitingPackages: ["libc6", "openssl", "curl"] },
    });
    const [state] = states(waiting);
    expect(state).toMatchObject({
      title: SECURITY_UPDATES_TEXT.waiting(3),
      detail: "libc6, openssl, curl",
      tone: "warn",
      action: "update",
    });
    // Someone who can't manage the server reads the line without the button.
    expect(states(waiting, { canManage: false })[0]?.action).toBeNull();
  });

  test("a restart and new updates each have their own line and button", () => {
    const both = view({
      check: { ...check, waiting: 1, waitingPackages: ["curl"], restart: true },
    });
    expect(brief(states(both))).toEqual([
      [SECURITY_UPDATES_TEXT.restartNeeded, "warn", "restart"],
      [SECURITY_UPDATES_TEXT.waiting(1), "warn", "update"],
    ]);
    // A server that isn't Ready can't be restarted from here.
    expect(states(both, { ready: false })[0]?.action).toBeNull();
  });

  test("a restart going hides the rest, and one that failed says why", () => {
    const needed = { ...check, restart: true };
    expect(brief(states(view({ check: needed, lastRestart: restart({}) })))).toEqual([
      [SERVER_RESTART_TEXT.step("web-1", "waiting"), "run", null],
    ]);
    const failed = states(
      view({
        check: needed,
        lastRestart: restart({ state: "failed", step: null, error: "the runner isn't connected" }),
      }),
    );
    expect(failed[0]).toMatchObject({
      title: SERVER_RESTART_TEXT.failedTitle("web-1"),
      detail: "The runner isn't connected.",
      tone: "fail",
    });
    expect(failed[1]?.action).toBe("restart");
  });

  test("a check that failed, one running and one never made", () => {
    const failed = view({
      check: null,
      checkError: { at: check.at, message: "its runner isn't connected" },
    });
    expect(states(failed)).toEqual([
      expect.objectContaining({
        title: SECURITY_UPDATES_TEXT.checkFailedTitle("web-1"),
        detail: "Its runner isn't connected.",
        tone: "fail",
      }),
    ]);
    expect(brief(states(view({ check: null, checking: true })))).toEqual([
      [SECURITY_UPDATES_TEXT.checking, "run", null],
    ]);
    expect(brief(states(view({ check: null })))).toEqual([
      [SECURITY_UPDATES_TEXT.notChecked, "idle", null],
    ]);
  });

  test("a view that couldn't be read offers Try again, and one on its way says so", () => {
    expect(states(null, { failed: "The answer didn't come through." })).toEqual([
      expect.objectContaining({
        title: SECURITY_UPDATES_TEXT.loadFailed("web-1"),
        detail: "The answer didn't come through.",
        action: "retry",
      }),
    ]);
    expect(brief(states(null))).toEqual([[SECURITY_UPDATES_TEXT.loading, "idle", null]]);
  });

  test("a system Nearzero can't update reads as a title and what to do", () => {
    const [state] = states(
      view({
        check: {
          ...check,
          unsupported: "Automatic updates aren't available on Alpine yet. Use apk instead.",
        },
      }),
    );
    expect(state).toMatchObject({
      title: "Automatic updates aren't available on Alpine yet",
      detail: "Use apk instead.",
      tone: "idle",
    });
  });
});

describe("the words", () => {
  test("a long list of packages ends in how many more", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    expect(packagesLine(names, 12)).toBe(`a, b, c, d, e, f ${SECURITY_UPDATES_TEXT.andMore(6)}`);
    expect(packagesLine(["a"], 1)).toBe("a");
  });

  test("a reason reads as a sentence of its own", () => {
    expect(sentence("its runner isn't connected")).toBe("Its runner isn't connected.");
    expect(sentence("Done already!")).toBe("Done already!");
    expect(sentence("  ")).toBe("");
  });
});
