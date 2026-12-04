import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerScript, firewallScript, PATHS } from "../src/server-setup/scripts.ts";

/**
 * Setup writes down what it adds that doesn't carry Nearzero's name (spec 32.23b), so the
 * uninstaller and the runner remove exactly that: a firewall rule only when setup opened it, a
 * Docker CLI plugin only when setup installed it, and the plugins' folders only when setup made
 * them. The firewall step runs here against stand-in ufw, firewalld and iptables, its paths moved
 * into a temporary folder.
 */

async function runFirewallStep(
  standIns: string,
  times = 1,
): Promise<{ record: string; calls: string }> {
  const root = await mkdtemp(join(tmpdir(), "nz1-setup-added-"));
  try {
    const script = firewallScript().replaceAll("/var/lib/nearzero", `${root}/var/lib/nearzero`);
    for (let run = 0; run < times; run++) {
      const child = Bun.spawn(["bash", "-c", `ROOT=${root}\n${standIns}\n${script}`], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(err).toBe("");
      expect(code).toBe(0);
    }
    const read = (path: string) => readFile(path, "utf8").catch(() => "");
    return {
      record: await read(join(root, "var/lib/nearzero/setup-added")),
      calls: await read(join(root, "calls")),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("what setup adds is written down (spec 32.23b)", () => {
  test("ufw: only the rules it opened, once each however often setup runs", async () => {
    const { record } = await runFirewallStep(
      `ufw() {
  case "$1" in
    status) echo "Status: active" ;;
    allow)
      if grep -qx "$2" "$ROOT/rules" 2>/dev/null; then echo "Skipping adding existing rule"; echo "Skipping adding existing rule (v6)"
      else echo "$2" >>"$ROOT/rules"; echo "Rule added"; echo "Rule added (v6)"; fi ;;
  esac
}
[ -e "$ROOT/rules" ] || echo 80/tcp >"$ROOT/rules"`,
      2,
    );
    // 80/tcp was the person's own before setup.
    expect(record).toBe("firewall ufw 443/tcp\nfirewall ufw 443/udp\n");
  });

  test("firewalld: only the ports it wasn't open on yet", async () => {
    const { record, calls } = await runFirewallStep(`firewall-cmd() {
  printf '%s\\n' "firewall-cmd $*" >>"$ROOT/calls"
  case "$*" in
    "--state") return 0 ;;
    "--permanent --query-port=443/tcp") return 0 ;;
    "--permanent --query-port="*) return 1 ;;
  esac
}`);
    expect(record).toBe("firewall firewalld 80/tcp\nfirewall firewalld 443/udp\n");
    expect(calls).toContain("firewall-cmd --permanent --add-port=80/tcp\n");
    expect(calls).not.toContain("--add-port=443/tcp");
    expect(calls).toContain("firewall-cmd --reload\n");
  });

  test("iptables: only the rules it inserted", async () => {
    const { record, calls } = await runFirewallStep(`iptables() {
  printf '%s\\n' "iptables $*" >>"$ROOT/calls"
  case "$*" in
    "-S INPUT") echo "-P INPUT DROP" ;;
    "-C INPUT -p tcp --dport 80 -j ACCEPT") return 0 ;;
    "-C INPUT "*) return 1 ;;
  esac
}`);
    expect(record).toBe("firewall iptables 443/tcp\nfirewall iptables 443/udp\n");
    expect(calls).toContain("iptables -I INPUT 1 -p udp --dport 443 -j ACCEPT\n");
    expect(calls).not.toContain("-I INPUT 1 -p tcp --dport 80");
  });

  test("no active firewall: nothing is opened and nothing written down", async () => {
    const { record } = await runFirewallStep("");
    expect(record).toBe("");
  });

  test("the Docker step writes down the plugins it installs and the folders it makes for them", () => {
    const script = dockerScript({
      facts: { architecture: "amd64", family: "alpine", init: "none" },
      user: "root",
    } as unknown as Parameters<typeof dockerScript>[0]);
    for (const plugin of ["docker-compose", "docker-buildx"]) {
      expect(script).toContain(`nz_added cli-plugin ${plugin}\n`);
    }
    expect(script).toContain(
      `if [ ! -d ${PATHS.cliPlugins} ]; then nz_added folder ${PATHS.cliPlugins}; fi`,
    );
    expect(script).toContain(
      `if [ ! -d ${PATHS.cliPluginsParent} ]; then nz_added folder ${PATHS.cliPluginsParent}; fi`,
    );
    // Written before the folder is made, so one that was there already is never listed.
    expect(script.indexOf(`nz_added folder ${PATHS.cliPlugins}`)).toBeLessThan(
      script.indexOf(`install -d -m 0755 ${PATHS.cliPlugins}`),
    );
    // Setup's lines are the uninstaller's: it acts on these and nothing else.
    expect(script).toContain(`touch ${PATHS.setupAdded}`);
  });
});
