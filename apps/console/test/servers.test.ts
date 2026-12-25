import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEGACY_REMOVAL,
  openingTab,
  SERVER_DIALOG_TABS,
  SERVER_RESTART_TEXT,
  SERVER_STATUS,
  SETUP_MESSAGES,
  SETUP_STOPPED_REPORTING_MS,
  type ServerRestartView,
  serverSignIn,
  serverStatus,
  VERSION,
} from "@nearzero/shared/browser";
import type { ServerRecord } from "../src/lib/data/operations-types.ts";
import {
  authorizeKeyCommand,
  dnsCardError,
  isSettling,
  mayHaveStoppedReporting,
  noticeForRun,
  noticeForView,
  overviewGroups,
  runnerWords,
  SERVER_STATUS_FILTERS,
  type SetupNotice,
  serverBadge,
  serverCardModel,
  setUpChanged,
} from "../src/lib/servers.ts";
import { calendarTime } from "../src/lib/time.ts";

/**
 * What the console says about a server (spec 09 9.1, 32.1, 32.2): one status badge and its
 * words everywhere, the card's phone line, the dialog's opening tab and its Overview groups.
 * The browser repaints a card with the same function the server rendered it with, so a server
 * whose setup finished can't read Ready in the dialog and Setup needed on its card.
 */

function server(patch: Partial<ServerRecord> = {}): ServerRecord {
  return {
    id: "srv_1",
    name: "Nolimit",
    description: "Shop and API, Frankfurt.",
    address: "198.51.100.7",
    port: 22,
    sshUser: "ubuntu",
    sshKey: { id: "key_1", name: "deploy" },
    label: "nolimit",
    hostKeyFingerprint: "SHA256:mJxR0lW6c3o8q2hA9kV4sT7uY1eB5nD0fG3iK6lP8zQ",
    publicIPv4: null,
    setup: {
      state: "ready",
      error: null,
      startedAt: "2026-11-29T09:50:00.000Z",
      finishedAt: "2026-11-29T10:00:00.000Z",
    },
    readiness: "ready",
    dockerCleanup: false,
    runner: { state: "online", version: VERSION, message: null, updateNeeded: false },
    services: 2,
    createdAt: "2026-11-29T09:00:00.000Z",
    updatedAt: "2026-11-29T10:00:00.000Z",
    ...patch,
  };
}

describe("a server's status, in one set of words (spec 32.1)", () => {
  test("the five badges", () => {
    expect(
      Object.fromEntries(Object.entries(SERVER_STATUS).map(([key, value]) => [key, value.label])),
    ).toEqual({
      ready: "Ready",
      setup_running: "Setting up",
      setup_needed: "Setup needed",
      setup_failed: "Failed",
      inactive: "Not reporting",
    });
    expect(serverStatus("ready").tone).toBe("ok");
    expect(serverStatus("setup_failed").tone).toBe("fail");
    expect(serverStatus("nonsense")).toEqual(SERVER_STATUS.setup_needed);
  });

  test("the status filter uses the badge's words", () => {
    expect(SERVER_STATUS_FILTERS.map((item) => item.label)).toEqual([
      "All statuses",
      "Ready",
      "Setting up",
      "Setup needed",
      "Failed",
      "Not reporting",
    ]);
  });

  test("a server that needs setup opens on Setup; any other on Overview", () => {
    expect(SERVER_DIALOG_TABS.map((tab) => tab.label)).toEqual([
      "Overview",
      "Monitoring",
      "Checks",
      "Security",
      "DNS",
      "Setup",
    ]);
    expect(openingTab("setup_needed")).toBe("setup");
    expect(openingTab("setup_running")).toBe("setup");
    expect(openingTab("setup_failed")).toBe("setup");
    expect(openingTab("ready")).toBe("overview");
    expect(openingTab("inactive")).toBe("overview");
  });

  test("the header's address and user, with the port only when it isn't 22", () => {
    expect(serverSignIn(server())).toBe("ubuntu@198.51.100.7");
    expect(serverSignIn(server({ port: 2222 }))).toBe("ubuntu@198.51.100.7:2222");
  });
});

describe("the server's card (spec 9.1, 32.2)", () => {
  test("a ready card: Ready, its phone line, and no Run setup again", () => {
    expect(serverCardModel(server())).toEqual({
      label: "Ready",
      tone: "ok",
      signIn: "ubuntu@198.51.100.7",
      meta: "198.51.100.7 · 2 services",
      title: "ubuntu@198.51.100.7\nShop and API, Frankfurt.\n2 services · Key deploy",
      error: null,
      offerSetup: false,
      runnerUpdate: null,
      offerRunnerUpdate: false,
      security: null,
      securityTone: "warn",
      offerRestart: false,
    });
    expect(serverCardModel(server({ services: 1 })).meta).toBe("198.51.100.7 · 1 service");
  });

  test("security updates (spec 46.3): a restart first, then updates left waiting", () => {
    expect(
      serverCardModel(server({ securityUpdates: { restart: false, waiting: 0 } })).security,
    ).toBe(null);
    expect(
      serverCardModel(server({ securityUpdates: { restart: false, waiting: 3 } })).security,
    ).toBe("3 security updates waiting");
    expect(
      serverCardModel(server({ securityUpdates: { restart: false, waiting: 1 } })).security,
    ).toBe("1 security update waiting");
    expect(
      serverCardModel(server({ securityUpdates: { restart: true, waiting: 3 } })).security,
    ).toBe("Restart needed");
    expect(serverCardModel(server({ securityUpdates: null })).security).toBe(null);
  });

  test("a restart (spec 46.7): the button, Restarting, and what it left down", () => {
    const needed = { securityUpdates: { restart: true, waiting: 0 } };
    const last: ServerRestartView = {
      state: "restarting",
      step: "waiting",
      at: "2026-12-25T09:00:00.000Z",
      finishedAt: null,
      services: 2,
      down: [],
      error: null,
      away: false,
    };
    expect(serverCardModel(server(needed)).offerRestart).toBe(true);
    // A server that isn't ready has setup to run first.
    expect(serverCardModel(server({ ...needed, readiness: "inactive" })).offerRestart).toBe(false);

    const going = serverCardModel(server({ ...needed, lastRestart: last }));
    expect(going).toMatchObject({
      label: "Restarting",
      tone: "run",
      security: null,
      offerRestart: false,
    });
    expect(serverBadge(server({ readiness: "inactive", lastRestart: last })).label).toBe(
      "Restarting",
    );

    const ended = { ...last, state: "done" as const, step: null };
    expect(serverCardModel(server({ lastRestart: ended }))).toMatchObject({
      label: "Ready",
      security: null,
    });
    expect(
      serverCardModel(server({ lastRestart: { ...ended, down: ["Shop API"] } })),
    ).toMatchObject({
      security: SERVER_RESTART_TEXT.down(server().name, ["Shop API"]),
      securityTone: "fail",
    });
    expect(
      serverCardModel(server({ lastRestart: { ...ended, state: "failed", away: true } })),
    ).toMatchObject({ security: SERVER_RESTART_TEXT.away(server().name), securityTone: "fail" });
    // It couldn't be restarted: the button stays, to try again.
    expect(
      serverCardModel(
        server({ ...needed, lastRestart: { ...ended, state: "failed", error: "it said no." } }),
      ),
    ).toMatchObject({ security: "Restart needed", offerRestart: true });
  });

  test("a failed setup shows its error; one running again doesn't show the old one", () => {
    const failed = server({
      readiness: "setup_failed",
      setup: { state: "failed", error: "Couldn't connect.", startedAt: null, finishedAt: null },
    });
    expect(serverCardModel(failed)).toMatchObject({
      label: "Failed",
      error: "Couldn't connect.",
      offerSetup: true,
    });
    expect(
      serverCardModel({
        ...failed,
        readiness: "setup_running",
        setup: { ...failed.setup, state: "running" },
      }),
    ).toMatchObject({ label: "Setting up", error: null, offerSetup: true });
  });

  test("the bug: the same view paints Ready on the card as in the dialog, once setup finished", () => {
    const before = server({
      readiness: "setup_running",
      setup: { state: "running", error: null, startedAt: null, finishedAt: null },
      runner: { state: "never_connected", version: null, message: null, updateNeeded: false },
    });
    expect(serverCardModel(before).label).toBe("Setting up");
    expect(isSettling(before.readiness)).toBe(true);
    const after = server();
    expect(serverCardModel(after).label).toBe("Ready");
    expect(isSettling(after.readiness)).toBe(false);
    // Moving from needing setup to set up reads the app addresses again (Not set up → DNS).
    expect(setUpChanged(before.readiness, after.readiness)).toBe(true);
    expect(setUpChanged("ready", "inactive")).toBe(false);
    expect(setUpChanged(undefined, "ready")).toBe(false);
  });
});

describe("the dialog's Overview, in titled groups (spec 32.1)", () => {
  test("connection, setup and runner, and the description", () => {
    const groups = overviewGroups(server());
    expect(groups.map((group) => group.title)).toEqual([
      "Connection",
      "Setup and runner",
      "Description",
    ]);
    expect(groups[0]?.fields.map((field) => field.label)).toEqual([
      "Address",
      "Port",
      "User",
      "SSH key",
      "Host key fingerprint",
    ]);
    expect(groups[0]?.fields[4]).toMatchObject({ copy: true, code: true, wide: true });
    expect(groups[1]?.fields.map((field) => [field.label, field.value])).toEqual([
      ["Setup finished", calendarTime(new Date("2026-11-29T10:00:00.000Z"))],
      ["Runner", "Connected"],
      ["Runner version", VERSION],
    ]);
    expect(groups[2]?.fields[0]?.value).toBe("Shop and API, Frankfurt.");
  });

  test("a server not set up yet, and one whose runner is away", () => {
    const fresh = overviewGroups(
      server({
        readiness: "setup_needed",
        description: "",
        hostKeyFingerprint: null,
        setup: { state: "not_started", error: null, startedAt: null, finishedAt: null },
        runner: { state: "never_connected", version: null, message: null, updateNeeded: false },
      }),
    );
    expect(fresh[0]?.fields[4]).toEqual({
      label: "Host key fingerprint",
      value: "Recorded on the first connection",
      wide: true,
    });
    expect(fresh[1]?.fields.map((field) => field.value)).toEqual(["—", "Never connected", "—"]);
    expect(fresh[2]?.fields[0]?.value).toBe("");
    expect(
      runnerWords({ state: "offline", version: VERSION, message: null, updateNeeded: false }),
    ).toEqual({ state: "Not connected", version: VERSION });
  });
});

describe("the Setup tab's banner tells the truth (spec 32.12)", () => {
  const running = { state: "running" };
  const already = (): SetupNotice => ({
    text: SETUP_MESSAGES.alreadyRunning,
    tone: "run",
    dns: false,
    local: false,
  });

  test("for each run state: only a running run keeps words about a run in progress", () => {
    const shown = Object.fromEntries(
      ["running", "failed", "succeeded"].map((state) => [
        state,
        noticeForRun(already(), { state })?.text ?? null,
      ]),
    );
    expect(shown).toEqual({
      running: SETUP_MESSAGES.alreadyRunning,
      failed: null,
      succeeded: null,
    });
    // No run at all, or none read yet: nothing is in progress.
    expect(noticeForRun(already(), null)).toBeNull();
    expect(noticeForRun(already(), undefined)).toBeNull();
    // The stalled retry and the 0.1.x removal speak of a run in progress too.
    for (const text of [SETUP_MESSAGES.stalledRetrying, LEGACY_REMOVAL.started]) {
      const notice: SetupNotice = { text, tone: "run", dns: false, local: true };
      expect(noticeForRun(notice, running)).toEqual(notice);
      expect(noticeForRun(notice, { state: "failed" })).toBeNull();
    }
  });

  test("words about a finished run stay, whatever comes next", () => {
    const dns: SetupNotice = {
      text: SETUP_MESSAGES.completedDnsPending,
      tone: "done",
      dns: true,
      local: false,
    };
    expect(noticeForRun(dns, { state: "succeeded" })).toEqual(dns);
    expect(noticeForRun(dns, null)).toEqual(dns);
  });

  test("the owner's case: running, then stopped, failed or finished goes at once, with no reload", () => {
    for (const end of ["failed", "succeeded"]) {
      // The dialog opens on a run in progress: the control plane says so.
      let notice = noticeForView(null, {
        notice: SETUP_MESSAGES.alreadyRunning,
        run: running,
      });
      expect(notice?.text).toBe(SETUP_MESSAGES.alreadyRunning);
      // Live states from the run's event stream: still running, then over.
      notice = noticeForRun(notice, running);
      expect(notice?.text).toBe(SETUP_MESSAGES.alreadyRunning);
      notice = noticeForRun(notice, { state: end });
      expect(notice, end).toBeNull();
      // A later state can't bring it back.
      expect(noticeForRun(notice, running)).toBeNull();
    }
  });

  test("the setup view: its own notice, else the dialog's words for the run it started", () => {
    // Opening on a run that already failed: the control plane gives no notice, and none shows.
    expect(noticeForView(already(), { notice: null, run: { state: "failed" } })).toBeNull();
    // Even a stale notice beside a run that ended isn't shown.
    expect(
      noticeForView(null, { notice: SETUP_MESSAGES.alreadyRunning, run: { state: "failed" } }),
    ).toBeNull();
    // Remove 0.1.x sets its words before the run starts; the run's first view keeps them.
    const removing: SetupNotice = {
      text: LEGACY_REMOVAL.started,
      tone: "run",
      dns: false,
      local: true,
    };
    expect(noticeForView(removing, { notice: null, run: running })).toEqual(removing);
    // A notice the control plane gave earlier isn't kept by a view that has none.
    expect(noticeForView(already(), { notice: null, run: running })).toBeNull();
    // The control plane's words win over the dialog's.
    expect(
      noticeForView(removing, { notice: SETUP_MESSAGES.stalledRetrying, run: running })?.text,
    ).toBe(SETUP_MESSAGES.stalledRetrying);
  });
});

describe("spec 32.23c: setup and the console", () => {
  test("a setup is watched with no time limit, and one old enough may have stopped reporting", () => {
    const started = Date.parse("2026-11-29T09:50:00.000Z");
    const running = server({
      readiness: "setup_running",
      setup: {
        state: "running",
        error: null,
        startedAt: "2026-11-29T09:50:00.000Z",
        finishedAt: null,
      },
    });
    // Still watched a day later: nothing on the page gives up on it.
    expect(isSettling(running.readiness)).toBe(true);
    expect(mayHaveStoppedReporting(running, started + 9 * 60_000 + 59_999)).toBe(false);
    expect(mayHaveStoppedReporting(running, started + SETUP_STOPPED_REPORTING_MS)).toBe(true);
    expect(mayHaveStoppedReporting(running, started + 24 * 60 * 60_000)).toBe(true);
    // Only a setup still going, with a known start.
    expect(mayHaveStoppedReporting(server(), started + 60 * 60_000)).toBe(false);
    expect(
      mayHaveStoppedReporting(
        { ...running, setup: { ...running.setup, startedAt: null } },
        started + 60 * 60_000,
      ),
    ).toBe(false);
    expect(
      mayHaveStoppedReporting(
        { ...running, setup: { ...running.setup, startedAt: "not a date" } },
        started + 60 * 60_000,
      ),
    ).toBe(false);
    // A run that stopped reporting reads Failed with its message, and Run setup again is back.
    const ended = serverCardModel(
      server({
        readiness: "setup_failed",
        setup: {
          state: "failed",
          error: SETUP_MESSAGES.stoppedReporting,
          startedAt: running.setup.startedAt,
          finishedAt: null,
        },
      }),
    );
    expect(ended).toMatchObject({
      label: "Failed",
      error: "Setup stopped reporting.",
      offerSetup: true,
    });
  });

  test("the DNS tab says why its card couldn't be read", () => {
    expect(dnsCardError("The DNS lookup timed out. Try again.")).toBe(
      "Couldn't look up the server's DNS record: The DNS lookup timed out. Try again.",
    );
  });
});

describe("Create Server: putting the key on the server (spec 45.5)", () => {
  test("adds the public key once, with the modes SSH needs, quoted for any comment", () => {
    expect(authorizeKeyCommand("ssh-ed25519 AAAAC3Nza maya@laptop\n")).toBe(
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && grep -qxF 'ssh-ed25519 AAAAC3Nza maya@laptop' ~/.ssh/authorized_keys || printf '\\n%s\\n' 'ssh-ed25519 AAAAC3Nza maya@laptop' >> ~/.ssh/authorized_keys",
    );
    // On a file whose last line has no end, both keys stay whole; again, nothing changes.
    const home = mkdtempSync(join(tmpdir(), "nz-keys-"));
    try {
      const file = join(home, ".ssh", "authorized_keys");
      mkdirSync(join(home, ".ssh"));
      writeFileSync(file, "ssh-ed25519 AAAAFirst someone@else");
      for (let run = 0; run < 2; run += 1) {
        const line = authorizeKeyCommand("ssh-ed25519 AAAAC3Nza maya@laptop");
        expect(
          Bun.spawnSync(["sh", "-c", line], { env: { ...process.env, HOME: home } }).exitCode,
        ).toBe(0);
      }
      expect(readFileSync(file, "utf8").split("\n").filter(Boolean)).toEqual([
        "ssh-ed25519 AAAAFirst someone@else",
        "ssh-ed25519 AAAAC3Nza maya@laptop",
      ]);
    } finally {
      rmSync(home, { recursive: true });
    }
    // A quote in the comment can't end the quoting early.
    expect(authorizeKeyCommand("ssh-rsa AAAAB3Nza maya's key")).toContain(
      "'ssh-rsa AAAAB3Nza maya'\\''s key'",
    );
  });
});
