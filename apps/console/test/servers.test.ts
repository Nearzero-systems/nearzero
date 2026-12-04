import { describe, expect, test } from "bun:test";
import {
  openingTab,
  SERVER_DIALOG_TABS,
  SERVER_STATUS,
  serverSignIn,
  serverStatus,
} from "@nearzero/shared/browser";
import type { ServerRecord } from "../src/lib/data/operations-types.ts";
import {
  isSettling,
  overviewGroups,
  runnerWords,
  SERVER_STATUS_FILTERS,
  serverCardModel,
  setUpChanged,
} from "../src/lib/servers.ts";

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
    address: "65.1.243.111",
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
    runner: { state: "online", version: "1.0.0-dev", message: null, updateNeeded: false },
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
    expect(serverSignIn(server())).toBe("ubuntu@65.1.243.111");
    expect(serverSignIn(server({ port: 2222 }))).toBe("ubuntu@65.1.243.111:2222");
  });
});

describe("the server's card (spec 9.1, 32.2)", () => {
  test("a ready card: Ready, its phone line, and no Run setup again", () => {
    expect(serverCardModel(server())).toEqual({
      label: "Ready",
      tone: "ok",
      signIn: "ubuntu@65.1.243.111",
      meta: "65.1.243.111 · 2 services",
      title: "ubuntu@65.1.243.111\nShop and API, Frankfurt.\n2 services · Key deploy",
      error: null,
      offerSetup: false,
    });
    expect(serverCardModel(server({ services: 1 })).meta).toBe("65.1.243.111 · 1 service");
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
      ["Setup finished", new Date("2026-11-29T10:00:00.000Z").toLocaleString()],
      ["Runner", "Connected"],
      ["Runner version", "1.0.0-dev"],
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
    expect(fresh[2]?.fields[0]?.value).toBe("No description.");
    expect(
      runnerWords({ state: "offline", version: "1.0.0-dev", message: null, updateNeeded: false }),
    ).toEqual({ state: "Not connected", version: "1.0.0-dev" });
  });
});
