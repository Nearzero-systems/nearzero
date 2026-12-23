import { describe, expect, test } from "bun:test";
import { SECURITY_UPDATES_TEXT, securitySummaryText } from "@nearzero/shared";
import { runView, STEP_ADDED_LATER } from "../src/server-setup/runs.ts";
import { storedCheck } from "../src/server-setup/security-summary.ts";
import {
  checkDue,
  checkOf,
  cleanOutput,
  failureOf,
  modeFor,
  parseSecurityOutput,
  securityRunnerScript,
  securityScript,
} from "../src/server-setup/security-updates.ts";

/** Automatic security updates (spec 46): what the script prints, read back, and what it means. */

const DEBIAN_CHECK = [
  "::nz::family apt",
  "::nz::system Debian GNU/Linux 13 (trixie)",
  "::nz::automatic off",
  "::nz::managed no",
  "::nz::securitypkg libc6",
  "::nz::securitypkg openssl",
  "::nz::security 2",
  "::nz::other 3",
  "::nz::restart yes",
  "::nz::restartpkg libc6",
  "::nz::restartpkg libc6",
  "::nz::restartpkg linux-image-6.12.9-arm64",
  "::nz::lastinstalled 2026-12-23T12:23:55Z",
  "::nz::done",
].join("\n");

describe("reading the script's output (46.4)", () => {
  test("a full apt check", () => {
    const out = parseSecurityOutput(DEBIAN_CHECK);
    expect(out).toMatchObject({
      family: "apt",
      system: "Debian GNU/Linux 13 (trixie)",
      automatic: false,
      managed: false,
      waiting: 2,
      waitingPackages: ["libc6", "openssl"],
      other: 3,
      restart: true,
      restartPackages: ["libc6", "linux-image-6.12.9-arm64"],
      lastInstalledAt: "2026-12-23T12:23:55.000Z",
      done: true,
      sudo: null,
    });
    expect(checkOf(out, null)).toEqual({
      system: "Debian GNU/Linux 13 (trixie)",
      family: "apt",
      unsupported: null,
      automatic: false,
      managed: false,
      waiting: 2,
      waitingPackages: ["libc6", "openssl"],
      other: 3,
      restart: true,
      restartPackages: ["libc6", "linux-image-6.12.9-arm64"],
      lastInstalledAt: "2026-12-23T12:23:55.000Z",
    });
  });

  test("a check that didn't finish is no check", () => {
    expect(checkOf(parseSecurityOutput(DEBIAN_CHECK.replace("::nz::done", "")), null)).toBeNull();
    expect(checkOf(parseSecurityOutput("::nz::family apt\n::nz::done"), null)).toBeNull();
  });

  test("a resumed run fills the family and system from the check before", () => {
    const earlier = checkOf(parseSecurityOutput(DEBIAN_CHECK), null);
    const resumed = parseSecurityOutput("::nz::automatic on\n::nz::security 0\n::nz::done");
    expect(checkOf(resumed, earlier)).toMatchObject({
      family: "apt",
      system: "Debian GNU/Linux 13 (trixie)",
      automatic: true,
      waiting: 0,
      restart: false,
      restartPackages: [],
    });
  });

  test("systems Nearzero can't patch say why (46.1)", () => {
    const other = checkOf(
      parseSecurityOutput(
        "::nz::family other\n::nz::system Alpine Linux v3.21\n::nz::unsupported system\n::nz::done",
      ),
      null,
    );
    expect(other?.unsupported).toBe(SECURITY_UPDATES_TEXT.unsupported("Alpine Linux v3.21"));
    expect(other).toMatchObject({ automatic: false, waiting: 0, restart: false });
    const centos = checkOf(
      parseSecurityOutput("::nz::family dnf\n::nz::unsupported centos\n::nz::done"),
      null,
    );
    expect(centos?.unsupported).toBe(SECURITY_UPDATES_TEXT.unsupportedCentos);
    const noSystemd = checkOf(
      parseSecurityOutput(
        "::nz::family dnf\n::nz::system Rocky Linux 9.4\n::nz::unsupported nosystemd\n::nz::done",
      ),
      null,
    );
    expect(noSystemd?.unsupported).toBe(
      SECURITY_UPDATES_TEXT.unsupportedNoSystemd("Rocky Linux 9.4"),
    );
  });

  test("Update now's count and the switch it changed", () => {
    const out = parseSecurityOutput("::nz::changed on\n::nz::installed 7\n::nz::automatic on");
    expect(out.changed).toBe(true);
    expect(out.installed).toBe(7);
    expect(parseSecurityOutput("::nz::changed off").changed).toBe(false);
  });

  test("at most 50 waiting packages are kept", () => {
    const many = Array.from({ length: 60 }, (_, i) => `::nz::securitypkg p${i}`).join("\n");
    expect(parseSecurityOutput(many).waitingPackages).toHaveLength(50);
  });
});

describe("why a check or a run didn't finish", () => {
  test("sudo missing or refused names the user", () => {
    expect(failureOf(parseSecurityOutput("::nz-sudo::missing"), "deploy")).toBe(
      SECURITY_UPDATES_TEXT.noSudo("deploy"),
    );
    expect(failureOf(parseSecurityOutput("sudo: a password is required"), "deploy")).toBe(
      "the user deploy needs passwordless sudo",
    );
  });

  test("otherwise the last thing it said, without apt's progress lines", () => {
    const out = parseSecurityOutput(
      "::nz-doing::Installing\nE: Could not get lock /var/lib/dpkg/lock-frontend.\n(Reading database ... 45%\n\n",
    );
    expect(failureOf(out, "root")).toBe("E: Could not get lock /var/lib/dpkg/lock-frontend.");
    expect(failureOf(parseSecurityOutput(""), "root")).toBe(
      "the script stopped without saying why.",
    );
  });
});

describe("what a check job does on the server (46.2)", () => {
  const on = { automatic: true, unsupported: null };
  const off = { automatic: false, unsupported: null };
  test("an undecided server is turned on", () => {
    expect(modeFor(null, null)).toBe("enable");
    expect(modeFor(null, off)).toBe("enable");
    expect(modeFor(null, on)).toBe("enable");
  });
  test("the server is made to match the choice, else only read", () => {
    expect(modeFor(true, on)).toBe("check");
    expect(modeFor(false, off)).toBe("check");
    expect(modeFor(true, off)).toBe("enable");
    expect(modeFor(false, on)).toBe("disable");
    expect(modeFor(true, null)).toBe("enable");
    expect(modeFor(false, null)).toBe("disable");
  });
  test("the system's own setting without Nearzero's file is written over either way", () => {
    expect(modeFor(true, { ...on, managed: false })).toBe("enable");
    expect(modeFor(false, { ...on, managed: false })).toBe("disable");
    expect(modeFor(false, { ...off, managed: false })).toBe("disable");
  });
  test("a system that can't have them is never changed", () => {
    expect(modeFor(true, { automatic: false, unsupported: "Not here." })).toBe("check");
    expect(modeFor(null, { automatic: false, unsupported: "Not here." })).toBe("check");
  });
});

describe("the daily check (46.4)", () => {
  const now = Date.parse("2026-12-23T12:00:00Z");
  const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000);
  test("due a day after the last, or never checked", () => {
    expect(checkDue(null, now)).toBe(true);
    expect(checkDue({ checked_at: hoursAgo(23), check_error_at: null }, now)).toBe(false);
    expect(checkDue({ checked_at: hoursAgo(24), check_error_at: null }, now)).toBe(true);
  });
  test("6 hours after one that failed", () => {
    expect(checkDue({ checked_at: hoursAgo(30), check_error_at: hoursAgo(5) }, now)).toBe(false);
    expect(checkDue({ checked_at: hoursAgo(30), check_error_at: hoursAgo(6) }, now)).toBe(true);
    // A failure older than the last good check doesn't hold it back.
    expect(checkDue({ checked_at: hoursAgo(25), check_error_at: hoursAgo(26) }, now)).toBe(true);
  });
});

describe("the scripts", () => {
  test("each mode carries the prelude, the mode and the lists' age", () => {
    const script = securityScript("check", 600);
    expect(script).toContain("set -eEuo pipefail");
    expect(script).toContain("nz_mode=check");
    expect(script).toContain("nz_lists_max_age=600");
    expect(securityScript("update")).toContain("nz_mode=update");
  });
  test("the runner's script runs it as root, through sudo -n when it isn't", () => {
    const script = securityRunnerScript("check", 600);
    expect(script.startsWith("nz_body='")).toBe(true);
    expect(script).toContain('exec sudo -n -- bash -c "$nz_body"');
    expect(script).toContain('echo "::nz-sudo::missing"; exit 3');
    // The single quotes inside survive the quoting.
    const result = Bun.spawnSync(["bash", "-n", "-c", script]);
    expect(result.exitCode).toBe(0);
  });
  test("Update now's output keeps what people read", () => {
    expect(
      cleanOutput(
        "::nz::family apt\n::nz-doing::Installing the security updates\nUnpacking libc6\n::nz-note::Lists were old.\n::nz::done\n::nz-failed::1::x",
      ),
    ).toBe("Installing the security updates…\nUnpacking libc6\nLists were old.");
  });
});

describe("stored checks and the server card (46.3)", () => {
  test("a stored check reads back, and junk doesn't", () => {
    const check = checkOf(parseSecurityOutput(DEBIAN_CHECK), null);
    expect(storedCheck(JSON.parse(JSON.stringify(check)))).toEqual(check);
    expect(storedCheck({ automatic: "yes" })).toBeNull();
    expect(storedCheck(null)).toBeNull();
  });
  test("the card says a restart first, then updates waiting", () => {
    expect(securitySummaryText(null)).toBeNull();
    expect(securitySummaryText({ restart: false, waiting: 0 })).toBeNull();
    expect(securitySummaryText({ restart: true, waiting: 4 })).toBe("Restart needed");
    expect(securitySummaryText({ restart: false, waiting: 4 })).toBe("4 security updates waiting");
  });
});

describe("setup runs from before step 16 (spec 9.3)", () => {
  const at = new Date("2026-12-01T10:00:00Z");
  const row = (
    state: "succeeded" | "failed",
    steps: { state: "done" | "waiting" | "failed"; note: null }[],
  ) =>
    ({
      id: "run-1",
      server_id: "server-1",
      state,
      step: state === "failed" ? 3 : 15,
      steps,
      failure: null,
      retried_stalled: false,
      started_at: at,
      last_activity_at: at,
      finished_at: at,
    }) as unknown as Parameters<typeof runView>[0];
  test("a finished run shows the new step as skipped, saying it came later", () => {
    const view = runView(
      row(
        "succeeded",
        Array.from({ length: 15 }, () => ({ state: "done", note: null })),
      ),
    );
    expect(view.steps).toHaveLength(16);
    expect(view.steps[15]).toEqual({
      number: 16,
      title: "Turn on automatic security updates",
      state: "skipped",
      note: STEP_ADDED_LATER,
    });
  });
  test("a failed run shows it waiting, like the other steps it never reached", () => {
    const steps = [
      { state: "done" as const, note: null },
      { state: "done" as const, note: null },
      { state: "failed" as const, note: null },
      ...Array.from({ length: 12 }, () => ({ state: "waiting" as const, note: null })),
    ];
    expect(runView(row("failed", steps)).steps[15]?.state).toBe("waiting");
  });
});
