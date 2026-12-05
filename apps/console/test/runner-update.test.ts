import { describe, expect, test } from "bun:test";
import {
  RUNNER_UPDATE_MESSAGES,
  runnerUpdateFailedMessage,
  runnerUpdateWaitingMessage,
  runnerUpdatingMessage,
} from "@nearzero/shared/browser";
import type { RunnerView, ServerRecord } from "../src/lib/data/operations-types.ts";
import { runnerUpdateLine, runnerUpdateOpen, serverCardModel } from "../src/lib/servers.ts";

/**
 * Spec 32.25 "What people see": the card and the Overview say "Updating the runner to …" while
 * an update runs, and why it failed after one failed (with Update runner, for who may set the
 * server up, only while the runner is older and no update runs); the Overview also says when one
 * waits its turn, and the page keeps watching the server until it ends.
 */

const FAILED = runnerUpdateFailedMessage(
  "1.0.0-dev",
  "1.1.0-dev",
  "Couldn't connect to your server — the SSH key was not accepted.",
);

function server(runner: Partial<RunnerView>): ServerRecord {
  return {
    id: "srv_1",
    name: "Nolimit",
    description: "",
    address: "65.1.243.111",
    port: 22,
    sshUser: "ubuntu",
    sshKey: { id: "key_1", name: "deploy" },
    label: "nolimit",
    hostKeyFingerprint: null,
    publicIPv4: null,
    setup: { state: "ready", error: null, startedAt: null, finishedAt: null },
    readiness: "ready",
    dockerCleanup: false,
    runner: {
      state: "online",
      version: "1.0.0-dev",
      message: null,
      updateNeeded: false,
      nearzeroVersion: "1.1.0-dev",
      outdated: true,
      update: null,
      canUpdate: false,
      ...runner,
    },
    services: 2,
    createdAt: "2026-11-29T09:00:00.000Z",
    updatedAt: "2026-11-29T10:00:00.000Z",
  };
}

const at = "2026-12-01T10:00:00.000Z";

describe("a runner update on the card and the Overview (spec 32.25)", () => {
  test("while it runs: the same words on both, no Update runner", () => {
    const running = server({
      update: {
        state: "running",
        from: "1.0.0-dev",
        to: "1.1.0-dev",
        waitingFor: null,
        message: runnerUpdatingMessage("1.1.0-dev"),
        reason: null,
        at,
      },
    });
    const card = serverCardModel(running);
    expect(card.runnerUpdate).toEqual({ text: "Updating the runner to 1.1.0-dev", tone: "run" });
    expect(card.offerRunnerUpdate).toBe(false);
    expect(card.label).toBe("Ready");
    expect(runnerUpdateLine(running.runner, "overview")).toEqual(card.runnerUpdate);
    expect(runnerUpdateOpen(running.runner)).toBe(true);
  });

  test("after it failed: the reason in red, and Update runner", () => {
    const failed = server({
      update: {
        state: "failed",
        from: "1.0.0-dev",
        to: "1.1.0-dev",
        waitingFor: null,
        message: FAILED,
        reason: "Couldn't connect to your server — the SSH key was not accepted.",
        at,
      },
      canUpdate: true,
    });
    const card = serverCardModel(failed);
    expect(card.runnerUpdate).toEqual({ text: FAILED, tone: "fail" });
    expect(FAILED).toBe(
      "This server's runner is 1.0.0-dev and Nearzero is 1.1.0-dev. Updating it failed: Couldn't connect to your server — the SSH key was not accepted.",
    );
    expect(card.offerRunnerUpdate).toBe(true);
    expect(runnerUpdateLine(failed.runner, "overview")).toEqual({ text: FAILED, tone: "fail" });
    // Nothing to watch any more.
    expect(runnerUpdateOpen(failed.runner)).toBe(false);
    expect(RUNNER_UPDATE_MESSAGES.button).toBe("Update runner");
  });

  test("waiting its turn: said on the Overview only, and watched", () => {
    const waiting = server({
      update: {
        state: "waiting",
        from: "1.0.0-dev",
        to: "1.1.0-dev",
        waitingFor: "work",
        message: runnerUpdateWaitingMessage("1.1.0-dev", "work"),
        reason: null,
        at,
      },
    });
    expect(serverCardModel(waiting).runnerUpdate).toBeNull();
    expect(runnerUpdateLine(waiting.runner, "overview")).toEqual({
      text: "The runner is updated to 1.1.0-dev once the work running on this server has finished.",
      tone: "wait",
    });
    expect(runnerUpdateOpen(waiting.runner)).toBe(true);
  });

  test("no update: nothing is said; a runner refused for its protocol may offer Update runner", () => {
    const quiet = server({ outdated: false });
    expect(serverCardModel(quiet)).toMatchObject({ runnerUpdate: null, offerRunnerUpdate: false });
    expect(runnerUpdateLine(quiet.runner, "overview")).toBeNull();
    const refused = server({
      state: "update_needed",
      updateNeeded: true,
      message:
        "This server's runner (version 0.9.0, protocol 0) is older than this Nearzero supports (protocol 1 or newer). Run setup again on the server's page to update it.",
      canUpdate: true,
    });
    // The refusal still names Run setup again; Update runner is offered beside it.
    expect(refused.runner.message).toContain("Run setup again");
    expect(serverCardModel(refused).offerRunnerUpdate).toBe(true);
    // A view from before 32.25 (no update fields) reads as no update.
    const older = server({});
    delete older.runner.update;
    delete older.runner.canUpdate;
    expect(serverCardModel(older)).toMatchObject({ runnerUpdate: null, offerRunnerUpdate: false });
  });
});
