import { describe, expect, test } from "bun:test";
import {
  compareVersions,
  deployWaitsForRunnerUpdate,
  RUNNER_UPDATE_MESSAGES,
  RUNNER_UPDATE_WAIT_MS,
  runnerIsOlder,
  runnerNotPutBackReason,
  runnerUpdateFailedMessage,
  runnerUpdateWaitingMessage,
  runnerUpdatingMessage,
} from "../src/runner-update-rules.ts";

/** Spec 32.25: which runners are older, and the words people read about their update. */

describe("versions compare as semantic versions (spec 32.25)", () => {
  test("pre-releases come before their release, numbers compare as numbers", () => {
    const ordered = [
      "0.9.0",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-dev",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "1.1.0-dev",
      "1.1.0",
      "1.10.0",
      "2.0.0-dev",
    ];
    for (let i = 0; i < ordered.length; i++) {
      for (let j = 0; j < ordered.length; j++) {
        const a = ordered[i] as string;
        const b = ordered[j] as string;
        expect([a, b, compareVersions(a, b)]).toEqual([a, b, Math.sign(i - j)]);
      }
    }
    // Build metadata and a leading v don't count.
    expect(compareVersions("v1.1.0+build.7", "1.1.0")).toBe(0);
  });

  test("the spec's example: 1.0.0-dev is older than 1.1.0-dev, which is older than 1.1.0", () => {
    expect(runnerIsOlder("1.0.0-dev", "1.1.0-dev")).toBe(true);
    expect(runnerIsOlder("1.1.0-dev", "1.1.0")).toBe(true);
    expect(runnerIsOlder("1.0.0-dev", "1.0.0-dev")).toBe(false);
  });

  test("only a strictly older runner is updated; never one that can't be read", () => {
    expect(runnerIsOlder("1.1.0-dev", "1.1.0-dev")).toBe(false);
    expect(runnerIsOlder("1.2.0", "1.1.0-dev")).toBe(false);
    expect(runnerIsOlder("1.1.0", "1.1.0-dev")).toBe(false);
    expect(runnerIsOlder(null, "1.1.0-dev")).toBe(false);
    expect(runnerIsOlder("", "1.1.0-dev")).toBe(false);
    expect(runnerIsOlder("dev", "1.1.0-dev")).toBe(false);
    expect(runnerIsOlder("1.0", "1.1.0-dev")).toBe(false);
    expect(compareVersions("nonsense", "1.0.0")).toBeNull();
  });
});

describe("what people read (spec 32.25 What people see)", () => {
  test("while it runs, and after it failed with one of setup's messages", () => {
    expect(runnerUpdatingMessage("1.1.0-dev")).toBe("Updating the runner to 1.1.0-dev");
    expect(
      runnerUpdateFailedMessage(
        "1.0.0-dev",
        "1.1.0-dev",
        "Couldn't connect to your server — the SSH key was not accepted.",
      ),
    ).toBe(
      "This server's runner is 1.0.0-dev and Nearzero is 1.1.0-dev. Updating it failed: Couldn't connect to your server — the SSH key was not accepted.",
    );
    // Its own reason ends with exactly one period too.
    expect(
      runnerUpdateFailedMessage("1.0.0-dev", "1.1.0-dev", RUNNER_UPDATE_MESSAGES.neverConnected),
    ).toBe(
      "This server's runner is 1.0.0-dev and Nearzero is 1.1.0-dev. Updating it failed: The new runner didn't connect within 2 minutes, so the old one was put back and restarted.",
    );
    expect(RUNNER_UPDATE_MESSAGES.button).toBe("Update runner");
    expect(RUNNER_UPDATE_WAIT_MS).toBe(2 * 60_000);
  });

  test("no recorded host key says so plainly, and what to do", () => {
    expect(
      runnerUpdateFailedMessage(
        "1.0.0-dev",
        "1.1.0-dev",
        RUNNER_UPDATE_MESSAGES.hostKeyNotRecorded,
      ),
    ).toBe(
      "This server's runner is 1.0.0-dev and Nearzero is 1.1.0-dev. Updating it failed: This server's host key isn't recorded, so Nearzero didn't connect to it. Run setup again from the server's page: setup records the host key.",
    );
  });

  test("an old runner that couldn't be put back says so, and why", () => {
    // Each part's closing period is dropped, so the parts join with exactly one.
    expect(
      runnerNotPutBackReason(
        `${RUNNER_UPDATE_MESSAGES.newRunnerSilent}.`,
        "Signing in again failed: Couldn't connect to your server — the SSH key was not accepted.",
      ),
    ).toBe(
      "The new runner didn't connect within 2 minutes, and the old runner couldn't be put back. Signing in again failed: Couldn't connect to your server — the SSH key was not accepted. Run setup again from the server's page to install the runner",
    );
    expect(
      runnerUpdateFailedMessage(
        "1.0.0-dev",
        "1.1.0-dev",
        runnerNotPutBackReason(
          RUNNER_UPDATE_MESSAGES.newRunnerSilent,
          RUNNER_UPDATE_MESSAGES.noPreviousRunner,
        ),
      ),
    ).toBe(
      "This server's runner is 1.0.0-dev and Nearzero is 1.1.0-dev. Updating it failed: The new runner didn't connect within 2 minutes, and the old runner couldn't be put back. The server has no copy of the old runner. Run setup again from the server's page to install the runner.",
    );
  });

  test("a waiting update says what it waits for; a waiting deploy says why", () => {
    expect(runnerUpdateWaitingMessage("1.1.0-dev", "work")).toBe(
      "The runner is updated to 1.1.0-dev once the work running on this server has finished.",
    );
    expect(runnerUpdateWaitingMessage("1.1.0-dev", "workspace")).toBe(
      "The runner is updated to 1.1.0-dev after another server's runner in this workspace.",
    );
    expect(runnerUpdateWaitingMessage("1.1.0-dev", null)).toBe(
      "The runner is updated to 1.1.0-dev shortly.",
    );
    expect(deployWaitsForRunnerUpdate("prod-1", "1.1.0-dev")).toBe(
      "Queued: the runner on prod-1 is being updated to 1.1.0-dev. This deploy starts once that has finished.",
    );
  });
});
