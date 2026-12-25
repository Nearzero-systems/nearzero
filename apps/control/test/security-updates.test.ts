import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECURITY_UPDATES_TEXT, securitySummaryText } from "@nearzero/shared";
import { migrate } from "../src/db/migrate.ts";
import { silentLogger } from "../src/log.ts";
import { runView, STEP_ADDED_LATER } from "../src/server-setup/runs.ts";
import { securitySummaries, storedCheck } from "../src/server-setup/security-summary.ts";
import SCRIPT from "../src/server-setup/security-updates.sh" with { type: "text" };
import {
  checkDue,
  checkOf,
  cleanOutput,
  failureOf,
  modeFor,
  parseSecurityOutput,
  recordOutput,
  securityRunnerScript,
  securityScript,
  securityTick,
} from "../src/server-setup/security-updates.ts";
import { createTestDatabase, MIGRATIONS_DIR, type TestDatabase } from "./support/database.ts";

setDefaultTimeout(60_000);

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
    // The restart the last check asked for was made: check at once, unless one failed since.
    const checked = { checked_at: hoursAgo(3), check_error_at: null };
    expect(checkDue(checked, now, hoursAgo(1))).toBe(true);
    expect(checkDue({ ...checked, check_error_at: hoursAgo(2) }, now, hoursAgo(1))).toBe(true);
    expect(checkDue({ ...checked, check_error_at: hoursAgo(0.5) }, now, hoursAgo(1))).toBe(false);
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

/** Runs a piece of the script on its own, with other commands standing in for the server's. */
function runPiece(pieces: string[], after: string, swap: [string, string][] = []): string {
  let script = "set -euo pipefail\n";
  for (const name of pieces) {
    const from = SCRIPT.indexOf(`\n${name}() {`) + 1;
    expect(from).toBeGreaterThan(0);
    script += SCRIPT.slice(from, SCRIPT.indexOf("\n}\n", from) + 3);
  }
  for (const [a, b] of swap) script = script.replaceAll(a, b);
  const result = Bun.spawnSync(["bash", "-c", `${script}\n${after}`]);
  expect(result.stderr.toString()).toBe("");
  return result.stdout.toString().trim();
}

describe("whether a newer kernel waits for a restart (46.4)", () => {
  function newer(running: string, ...others: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "nz-kernels-"));
    try {
      mkdirSync(join(root, "boot"));
      for (const name of [running, ...others]) {
        mkdirSync(join(root, "modules", name), { recursive: true });
        writeFileSync(join(root, "boot", `vmlinuz-${name}`), "");
      }
      return runPiece(
        ["nz_kernel_newer"],
        `uname() { echo '${running}'; }\nif nz_kernel_newer; then echo "$nz_kernel_new"; else echo none; fi`,
        [
          ["dir=/lib/modules", `dir='${root}/modules'`],
          ["/boot/", `${root}/boot/`],
        ],
      );
    } finally {
      rmSync(root, { recursive: true });
    }
  }
  test("Debian and Ubuntu", () => {
    expect(newer("6.8.0-51-generic", "6.8.0-9-generic")).toBe("none");
    expect(newer("6.8.0-51-generic", "6.8.0-100-generic")).toBe("6.8.0-100-generic");
    expect(newer("6.12.43+deb13-amd64", "6.12.41+deb13-amd64")).toBe("none");
    expect(newer("6.12.41+deb13-amd64", "6.12.41+deb13+1-amd64")).toBe("6.12.41+deb13+1-amd64");
  });
  test("a Raspberry Pi's kernels for other boards don't count", () => {
    expect(newer("6.6.51+rpt-rpi-2712", "6.6.51+rpt-rpi-v8")).toBe("none");
    expect(newer("6.6.51+rpt-rpi-2712", "6.6.62+rpt-rpi-2712", "6.6.62+rpt-rpi-v8")).toBe(
      "6.6.62+rpt-rpi-2712",
    );
  });
  test("the Red Hat family, whose first kernel has a shorter version", () => {
    const first = "4.18.0-553.el8_10.x86_64";
    const later = "4.18.0-553.5.1.el8_10.x86_64";
    expect(newer(later, first)).toBe("none");
    expect(newer(first, later)).toBe(later);
    expect(newer("5.14.0-362.8.1.el9_3.x86_64", "5.14.0-427.13.1.el9_4.x86_64")).toBe(
      "5.14.0-427.13.1.el9_4.x86_64",
    );
    expect(newer("6.1.112-124.190.amzn2023.x86_64", "6.1.115-126.197.amzn2023.x86_64")).toBe(
      "6.1.115-126.197.amzn2023.x86_64",
    );
  });
});

describe("what a check of Debian or Ubuntu counts (46.4)", () => {
  test("a fix behind a newer ordinary update counts; Docker is for the person", () => {
    const out = runPiece(
      ["nz_apt_hidden", "nz_apt_check"],
      [
        'nz_out() { printf "::nz::%s\\n" "$*"; }',
        "nz_has() { return 1; }; nz_systemd() { return 1; }; nz_apt_timers() { return 0; }",
        "nz_apt_installed() { return 0; }; nz_restart_from_kernel() { :; }; nz_pkg_busy() { return 1; }",
        "stat() { date +%s; }",
        `apt-config() { echo "uu='1' all='1'"; }`,
        "apt-get() { cat <<'EOF'",
        "Inst openssl [3.0.13-0ubuntu3.4] (3.0.13-0ubuntu3.6 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])",
        "Inst curl [8.5.0-2ubuntu10.1] (8.5.0-2ubuntu10.7 Ubuntu:24.04/noble-updates [amd64])",
        "Inst vim [9.1.0-1] (9.1.0-2 Ubuntu:24.04/noble-updates [amd64])",
        "Inst containerd.io [1.7.1-1] (1.7.2-1 Docker:noble [amd64])",
        "Inst docker.io [26.1] (27.5 Ubuntu:24.04/noble-security [amd64])",
        "Conf openssl (3.0.13-0ubuntu3.6 Ubuntu:24.04/noble-updates [amd64])",
        "EOF",
        "}",
        "apt-cache() { cat <<'EOF'",
        "      curl | 8.5.0-2ubuntu10.7 | http://archive.ubuntu.com/ubuntu noble-updates/main amd64 Packages",
        "      curl | 8.5.0-2ubuntu10.6 | http://security.ubuntu.com/ubuntu noble-security/main amd64 Packages",
        "      curl | 8.5.0-2ubuntu10 | http://archive.ubuntu.com/ubuntu noble/main amd64 Packages",
        "       vim | 9.1.0-0 | http://security.ubuntu.com/ubuntu noble-security/main amd64 Packages",
        "EOF",
        "}",
        // Stands in for dpkg --compare-versions A gt B.
        'dpkg() { [ "$2" != "$4" ] && [ "$(printf "%s\\n%s\\n" "$2" "$4" | sort -V | tail -n 1)" = "$2" ]; }',
        "NZ_APT_KEEP='docker-ce docker.io containerd runc'; NZ_APT_CONF=/nowhere; nz_lists_max_age=600",
        "nz_apt_check",
      ].join("\n"),
    );
    const read = parseSecurityOutput(out);
    expect(read.waitingPackages).toEqual(["openssl", "curl"]);
    expect(read).toMatchObject({ waiting: 2, other: 3, automatic: true, managed: false });
  });
});

describe("how long updates have waited (46.3)", () => {
  let base: TestDatabase;
  beforeAll(async () => {
    base = await createTestDatabase();
    await migrate(base.db, { directory: MIGRATIONS_DIR });
  }, 120_000);
  afterAll(async () => {
    await base.drop();
  }, 60_000);

  test("counts from the package that waits longest, not from the first day any waited", async () => {
    const services = { db: base.db, log: silentLogger };
    const target = "8a3c1f52-4b8e-4d0a-9f2e-1b7c6d5e4f30";
    const record = (...names: string[]) =>
      recordOutput(
        services,
        target,
        parseSecurityOutput(
          [
            "::nz::family apt",
            "::nz::automatic on",
            ...names.map((name) => `::nz::securitypkg ${name}`),
            `::nz::security ${names.length}`,
            "::nz::restart no",
            "::nz::done",
          ].join("\n"),
        ),
        null,
      );
    const since = async () =>
      (
        await base.db
          .selectFrom("security_updates")
          .select("waiting_since")
          .where("target", "=", target)
          .executeTakeFirstOrThrow()
      ).waiting_since?.getTime() ?? null;
    await record("openssl", "curl");
    const first = (await since()) as number;
    await Bun.sleep(20);
    await record("curl", "vim");
    expect(await since()).toBe(first);
    await Bun.sleep(20);
    // curl was installed: vim came with the second check.
    await record("vim");
    const second = (await since()) as number;
    expect(second).toBeGreaterThan(first);
    await Bun.sleep(20);
    await record("bash");
    expect((await since()) as number).toBeGreaterThan(second);
    await record();
    expect(await since()).toBeNull();
  });
});

describe("a restart that was made (46.4)", () => {
  let base: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    base = await createTestDatabase();
    await migrate(base.db, { directory: MIGRATIONS_DIR });
  }, 120_000);
  afterAll(async () => {
    await base.drop();
  }, 60_000);

  test("takes the line off the card at once and brings the next check forward", async () => {
    const { db } = base;
    const target = "host";
    const measured = (at: Date, uptimeSeconds: number) =>
      db
        .insertInto("server_metric")
        .values({
          target,
          at,
          cpu_percent: 1,
          memory_used_bytes: 1,
          memory_total_bytes: 2,
          disk_used_bytes: 1,
          disk_total_bytes: 2,
          disk_available_bytes: 1,
          uptime_seconds: uptimeSeconds,
        })
        .execute();
    const card = async () => (await securitySummaries(db, [target])).get(target) ?? null;
    await recordOutput(
      { db, log: silentLogger },
      target,
      parseSecurityOutput(
        "::nz::family apt\n::nz::automatic on\n::nz::security 0\n::nz::restart yes\n::nz::done",
      ),
      null,
    );
    expect(await card()).toEqual({ restart: true, waiting: 0 });
    const now = Date.now();
    // Up for 40 days, as when it was checked: the restart is still to be made.
    await measured(new Date(now), 40 * 86_400);
    expect(await card()).toEqual({ restart: true, waiting: 0 });
    expect(await securityTick(db, now)).toBe(0);
    // Back from a restart ten minutes later: the card says nothing, and a check is due.
    await measured(new Date(now + 12 * 60_000), 120);
    expect(await card()).toBeNull();
    expect(await securityTick(db, now + 12 * 60_000)).toBe(1);
  }, 60_000);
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
