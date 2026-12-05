import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InitSystem } from "../src/server-setup/parse.ts";
import { STEP_PRELUDE } from "../src/server-setup/scripts.ts";
import {
  RUNNER_PATHS,
  type RunnerPaths,
  rollbackRunnerScript,
  stageRunnerScript,
  switchRunnerScript,
  UPDATE_EXIT,
} from "../src/server-setup/update-scripts.ts";

/**
 * Spec 32.25: the scripts that replace a server's runner, run under bash against a temporary
 * folder, with stand-ins for systemctl and rc-service and, without an init system, real processes
 * to stop. Only the runner's binary and its process are touched; the old binary is kept and put
 * back by the rollback.
 */

let dir = "";
let paths: RunnerPaths;
const started: number[] = [];

const OLD = "#!/bin/sh\necho nearzero-runner 1.0.0-dev\n";
const NEW = "#!/bin/sh\necho nearzero-runner 1.1.0-dev\n";

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nz-runner-update-"));
  await mkdir(join(dir, "bin"));
  await mkdir(join(dir, "proc"));
  paths = {
    runnerBinary: join(dir, "bin", "nearzero-runner"),
    runnerLauncher: join(dir, "runner-launch"),
    runnerLog: join(dir, "runner.log"),
    runnerPid: join(dir, "runner.pid"),
  };
  await writeFile(paths.runnerBinary, OLD);
  await chmod(paths.runnerBinary, 0o755);
  // The launcher setup wrote: here it says it ran and stays up like a runner.
  await writeFile(
    paths.runnerLauncher,
    `#!/bin/sh\necho launched >> ${join(dir, "launched")}\nexec sleep 300\n`,
  );
  await chmod(paths.runnerLauncher, 0o755);
});

afterEach(async () => {
  const pid = Number((await readFile(paths.runnerPid, "utf8").catch(() => "")).trim());
  for (const each of [...started, pid]) {
    if (each > 0) {
      try {
        process.kill(each, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  started.length = 0;
  await rm(dir, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

/** Runs a script under bash with stand-in service managers that write what they were asked. */
async function run(
  script: string,
  options: { openrcRunning?: boolean } = {},
): Promise<{ code: number; out: string; calls: string[] }> {
  const calls = join(dir, "calls");
  const fakes = [
    `systemctl() { echo "systemctl $*" >> ${calls}; }`,
    `rc-service() { echo "rc-service $*" >> ${calls}; if [ "$2" = status ]; then return ${options.openrcRunning === false ? 3 : 0}; fi; }`,
    // macOS has no sha256sum on every version; the servers do.
    'command -v sha256sum >/dev/null 2>&1 || sha256sum() { shasum -a 256 "$@"; }',
  ].join("\n");
  const child = Bun.spawn(["bash", "-c", `${fakes}\n${script}`], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NZ_PROC: join(dir, "proc") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  const said = (await readFile(calls, "utf8").catch(() => "")).trim();
  return { code, out: out + err, calls: said ? said.split("\n") : [] };
}

async function upload(content = NEW): Promise<string> {
  const file = join(dir, "upload");
  await writeFile(file, content);
  return file;
}

describe("staging the new runner beside the old one", () => {
  test("checked against Nearzero's SHA-256, then put beside the old one, which stays", async () => {
    const file = await upload();
    const result = await run(stageRunnerScript(file, sha256(NEW), paths));
    expect(result.code).toBe(0);
    expect(result.out).toContain("new_version=nearzero-runner 1.1.0-dev");
    expect(result.out).toContain(`installed_sha256=${sha256(OLD)}`);
    expect(await readFile(`${paths.runnerBinary}.new`, "utf8")).toBe(NEW);
    expect(await readFile(paths.runnerBinary, "utf8")).toBe(OLD);
    expect(await Bun.file(file).exists()).toBe(false);
    expect(result.calls).toEqual([]);
  });

  test("a runner that doesn't match its SHA-256 isn't installed", async () => {
    const file = await upload("#!/bin/sh\necho tampered\n");
    const result = await run(stageRunnerScript(file, sha256(NEW), paths));
    expect(result.code).toBe(UPDATE_EXIT.checksum);
    expect(result.out).toContain("so it wasn't installed");
    expect(await Bun.file(`${paths.runnerBinary}.new`).exists()).toBe(false);
    expect(await readFile(paths.runnerBinary, "utf8")).toBe(OLD);
  });

  test("a runner that doesn't run on this server changes nothing", async () => {
    const broken = "#!/bin/sh\necho 'exec format error' >&2\nexit 126\n";
    const file = await upload(broken);
    const result = await run(stageRunnerScript(file, sha256(broken), paths));
    expect(result.code).toBe(UPDATE_EXIT.doesNotRun);
    expect(result.out).toContain("The new runner doesn't run on this server: exec format error");
    expect(await Bun.file(`${paths.runnerBinary}.new`).exists()).toBe(false);
    expect(await readFile(paths.runnerBinary, "utf8")).toBe(OLD);
  });
});

describe("switching to the new runner with the server's service manager", () => {
  async function staged(): Promise<void> {
    await writeFile(`${paths.runnerBinary}.new`, NEW);
    await chmod(`${paths.runnerBinary}.new`, 0o755);
  }

  test("systemd: the old binary is kept as .previous, and only the runner restarts", async () => {
    await staged();
    const result = await run(switchRunnerScript(sha256(NEW), "systemd", paths));
    expect(result.code).toBe(0);
    expect(await readFile(paths.runnerBinary, "utf8")).toBe(NEW);
    expect(await readFile(`${paths.runnerBinary}.previous`, "utf8")).toBe(OLD);
    expect(await Bun.file(`${paths.runnerBinary}.new`).exists()).toBe(false);
    expect(result.out).toContain("Installed nearzero-runner 1.1.0-dev.");
    expect(result.calls).toEqual(["systemctl restart nearzero-runner"]);
  });

  test("OpenRC: restarted when it runs, started when it doesn't", async () => {
    await staged();
    const running = await run(switchRunnerScript(sha256(NEW), "openrc", paths));
    expect(running.code).toBe(0);
    expect(running.calls).toEqual([
      "rc-service nearzero-runner status",
      "rc-service nearzero-runner restart",
    ]);
    await rm(join(dir, "calls"));
    await staged();
    const stopped = await run(switchRunnerScript(sha256(NEW), "openrc", paths), {
      openrcRunning: false,
    });
    expect(stopped.code).toBe(0);
    expect(stopped.calls).toEqual([
      "rc-service nearzero-runner status",
      "rc-service nearzero-runner start",
    ]);
    expect(await readFile(`${paths.runnerBinary}.previous`, "utf8")).toBe(OLD);
  });

  test("no init system: the old process is stopped, the launcher starts the new one", async () => {
    await staged();
    // The runner setup started (its pid file), and a stray one found by its command line.
    const first = Bun.spawn(["sleep", "300"]);
    const stray = Bun.spawn(["sleep", "300"]);
    started.push(first.pid, stray.pid);
    await writeFile(paths.runnerPid, `${first.pid}\n`);
    await mkdir(join(dir, "proc", String(stray.pid)));
    await writeFile(
      join(dir, "proc", String(stray.pid), "cmdline"),
      `${paths.runnerBinary}\0run\0`,
    );
    // Something else on the server is left alone.
    const other = Bun.spawn(["sleep", "300"]);
    started.push(other.pid);
    await mkdir(join(dir, "proc", String(other.pid)));
    await writeFile(join(dir, "proc", String(other.pid), "cmdline"), "/usr/bin/dockerd\0");
    const result = await run(switchRunnerScript(sha256(NEW), "none", paths));
    expect(result.code).toBe(0);
    expect(await first.exited).not.toBe(0);
    expect(await stray.exited).not.toBe(0);
    expect(other.killed).toBe(false);
    expect(() => process.kill(other.pid, 0)).not.toThrow();
    const pid = Number((await readFile(paths.runnerPid, "utf8")).trim());
    expect(pid).toBeGreaterThan(0);
    expect(pid).not.toBe(first.pid);
    expect(() => process.kill(pid, 0)).not.toThrow();
    for (let i = 0; i < 50 && !(await Bun.file(join(dir, "launched")).exists()); i++) {
      await Bun.sleep(50);
    }
    expect(await readFile(join(dir, "launched"), "utf8")).toBe("launched\n");
    expect(result.calls).toEqual([]);
  });

  test("the runner already in place is only restarted, and the kept one stays", async () => {
    await writeFile(paths.runnerBinary, NEW);
    await writeFile(`${paths.runnerBinary}.previous`, OLD);
    await staged();
    const result = await run(switchRunnerScript(sha256(NEW), "systemd", paths));
    expect(result.code).toBe(0);
    expect(result.out).toContain("This runner was already in place; restarting it.");
    expect(await readFile(`${paths.runnerBinary}.previous`, "utf8")).toBe(OLD);
    expect(result.calls).toEqual(["systemctl restart nearzero-runner"]);
  });

  test("nothing staged: nothing changes", async () => {
    const result = await run(switchRunnerScript(sha256(NEW), "systemd", paths));
    expect(result.code).toBe(UPDATE_EXIT.notStaged);
    expect(await readFile(paths.runnerBinary, "utf8")).toBe(OLD);
    expect(result.calls).toEqual([]);
  });
});

describe("putting the old runner back", () => {
  for (const init of ["systemd", "openrc"] as InitSystem[]) {
    test(`${init}: .previous takes its place again and the runner restarts`, async () => {
      await writeFile(paths.runnerBinary, NEW);
      await writeFile(`${paths.runnerBinary}.previous`, OLD);
      await chmod(`${paths.runnerBinary}.previous`, 0o755);
      const result = await run(rollbackRunnerScript(init, paths));
      expect(result.code).toBe(0);
      expect(await readFile(paths.runnerBinary, "utf8")).toBe(OLD);
      expect(await Bun.file(`${paths.runnerBinary}.previous`).exists()).toBe(false);
      expect(result.out).toContain("Put back nearzero-runner 1.0.0-dev.");
      expect(result.calls.at(-1)).toBe(
        init === "systemd"
          ? "systemctl restart nearzero-runner"
          : "rc-service nearzero-runner restart",
      );
    });
  }

  test("no init system: the new process is stopped and the old runner started", async () => {
    await writeFile(paths.runnerBinary, NEW);
    await writeFile(`${paths.runnerBinary}.previous`, OLD);
    const newer = Bun.spawn(["sleep", "300"]);
    started.push(newer.pid);
    await writeFile(paths.runnerPid, `${newer.pid}\n`);
    const result = await run(rollbackRunnerScript("none", paths));
    expect(result.code).toBe(0);
    expect(await newer.exited).not.toBe(0);
    expect(await readFile(paths.runnerBinary, "utf8")).toBe(OLD);
    const pid = Number((await readFile(paths.runnerPid, "utf8")).trim());
    expect(pid).not.toBe(newer.pid);
    expect(() => process.kill(pid, 0)).not.toThrow();
  });

  test("with no old runner kept, it says so and changes nothing", async () => {
    await writeFile(paths.runnerBinary, NEW);
    const result = await run(rollbackRunnerScript("systemd", paths));
    expect(result.code).toBe(UPDATE_EXIT.noPrevious);
    expect(result.out).toContain("There is no old runner on the server to put back.");
    expect(await readFile(paths.runnerBinary, "utf8")).toBe(NEW);
    expect(result.calls).toEqual([]);
  });
});

describe("nothing else of setup runs (spec 32.25)", () => {
  test("the scripts touch only the runner's binary and its process", () => {
    for (const init of ["systemd", "openrc", "none"] as InitSystem[]) {
      for (const script of [
        stageRunnerScript("/tmp/nearzero-runner.upload.abc123", "0".repeat(64)),
        switchRunnerScript("0".repeat(64), init),
        rollbackRunnerScript(init),
      ]) {
        expect(script.startsWith(STEP_PRELUDE)).toBe(true);
        const body = script.slice(STEP_PRELUDE.length);
        expect(body).not.toMatch(
          /docker|router|runner\.env|enroll|join|ufw|firewall|iptables|sshd|daemon-reload|enable|apt|apk|dnf|swap|usermod|rclone/i,
        );
        expect(body).toContain(RUNNER_PATHS.runnerBinary);
      }
    }
    // Only the runner's own unit is named.
    expect(switchRunnerScript("0".repeat(64), "systemd")).toContain(
      "systemctl restart nearzero-runner\n",
    );
  });
});
