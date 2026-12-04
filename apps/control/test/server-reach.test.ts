import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerLinkAddress } from "@nearzero/shared";
import {
  causeWords,
  controlAddressView,
  hostKind,
  parseReach,
  REACH_SECONDS,
  reachScript,
  reachTarget,
} from "../src/server-setup/reach.ts";

/**
 * Setup's check that a server reaches Nearzero (spec 32.14): the script it runs on the server,
 * run here under this machine's own sh against a real listener and a closed port, what it
 * answers, and the address Add server and the setup dialog show.
 */

const FINGERPRINT = "a".repeat(64);

let open: Bun.TCPSocketListener<undefined>;
let closedPort = 0;

beforeAll(() => {
  open = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  closedPort = probe.port;
  probe.stop(true);
});

afterAll(() => {
  open?.stop(true);
});

/** Runs the script as setup does: saved to a file, then `sh <file> </dev/null`. */
async function runScript(script: string): Promise<{ code: number; out: string }> {
  const dir = await mkdtemp(join(tmpdir(), "nz-reach-"));
  try {
    const file = join(dir, "step");
    await Bun.write(file, script);
    const child = Bun.spawn(["sh", file], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text();
    return { code: await child.exited, out };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("the address the check connects to", () => {
  test("host and port from the runner's address, brackets off", () => {
    expect(reachTarget("https://203.0.113.7:3443")).toEqual({
      url: "https://203.0.113.7:3443",
      host: "203.0.113.7",
      port: 3443,
    });
    expect(reachTarget("https://nearzero.example.com")).toEqual({
      url: "https://nearzero.example.com",
      host: "nearzero.example.com",
      port: 443,
    });
    expect(reachTarget("https://[2001:db8::7]:3443")).toEqual({
      url: "https://[2001:db8::7]:3443",
      host: "2001:db8::7",
      port: 3443,
    });
  });
});

describe("the script, under a real sh", () => {
  test("an address that answers passes, and the check stops there", async () => {
    const { code, out } = await runScript(
      reachScript([
        { url: "https://127.0.0.1", host: "127.0.0.1", port: open.port },
        { url: "https://127.0.0.1", host: "127.0.0.1", port: closedPort },
      ]),
    );
    expect(code).toBe(0);
    const report = parseReach(out, 2);
    expect(report.tool).toBe("bash");
    expect(report.attempts).toEqual([{ ok: true, cause: null, said: "", ip: null }]);
  });

  test("a closed port is refused at once, then the fallback is tried", async () => {
    const started = Date.now();
    const { out } = await runScript(
      reachScript([
        { url: "https://127.0.0.1", host: "127.0.0.1", port: closedPort },
        { url: "https://127.0.0.1", host: "127.0.0.1", port: open.port },
      ]),
    );
    expect(Date.now() - started).toBeLessThan(REACH_SECONDS * 1_000);
    const report = parseReach(out, 2);
    expect(report.attempts[0]?.ok).toBe(false);
    expect(report.attempts[0]?.cause).toBe("refused");
    expect(report.attempts[1]?.ok).toBe(true);
  });

  test("a name is looked up on the server, as the server sees it", async () => {
    const { out } = await runScript(
      reachScript([{ url: "https://localhost", host: "localhost", port: closedPort }]),
    );
    const report = parseReach(out, 1);
    expect(report.attempts[0]?.ok).toBe(false);
    // getent isn't on every machine that runs these tests (it is on every supported server).
    if (report.attempts[0]?.ip) expect(["127.0.0.1", "::1"]).toContain(report.attempts[0].ip);
  });

  test("it sends nothing: the listener sees a connection and no bytes", async () => {
    let bytes = 0;
    let connections = 0;
    const quiet = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open() {
          connections++;
        },
        data(_socket, data) {
          bytes += data.length;
        },
      },
    });
    try {
      const { out } = await runScript(
        reachScript([{ url: "https://127.0.0.1", host: "127.0.0.1", port: quiet.port }]),
      );
      expect(parseReach(out, 1).attempts[0]?.ok).toBe(true);
      await Bun.sleep(100);
      expect(connections).toBe(1);
      expect(bytes).toBe(0);
    } finally {
      quiet.stop(true);
    }
  });

  test("the script is plain sh: no bash-only syntax outside the bash it starts", () => {
    const script = reachScript([{ url: "https://10.0.0.5:3443", host: "10.0.0.5", port: 3443 }]);
    const outside = script.replace(/bash -c '[^']*'/g, "bash -c …");
    expect(outside).not.toMatch(/\[\[ |\bfunction\b|^\s*local\s|<<<|\$\{[^}]*[:/]|\/dev\/tcp/m);
    expect(script).toContain(`timeout ${REACH_SECONDS} "$@"`);
    expect(script).toContain(`nc -z -w ${REACH_SECONDS}`);
    // Addresses are quoted for the shell.
    expect(reachScript([{ url: "https://x", host: "a'b", port: 1 }])).toContain(`'a'"'"'b'`);
  });
});

describe("reading the answer", () => {
  test("each cause, from what bash, BusyBox nc and timeout say", () => {
    const read = (rc: number, said: string) =>
      parseReach(`reach_tool=bash\nreach_0_rc=${rc}\nreach_0_said=${said}\n`, 1).attempts[0];
    expect(read(1, "bash: line 1: /dev/tcp/10.0.0.5/3443: Connection refused")?.cause).toBe(
      "refused",
    );
    expect(read(124, "")?.cause).toBe("timeout");
    expect(read(143, "Terminated")?.cause).toBe("timeout");
    expect(read(1, "bash: line 1: /dev/tcp/10.0.0.5/3443: No route to host")?.cause).toBe(
      "no_route",
    );
    expect(read(1, "bash: nz.example.com: Name or service not known")?.cause).toBe("lookup");
    expect(read(1, "nc: bad address 'nz.example.com'")?.cause).toBe("lookup");
    expect(read(1, "")?.cause).toBe("other");
    expect(causeWords({ ok: false, cause: "timeout", said: "", ip: null })).toBe(
      `no answer within ${REACH_SECONDS} seconds`,
    );
    expect(causeWords({ ok: false, cause: "other", said: "odd  thing", ip: null })).toBe(
      "the connection failed: odd thing",
    );
  });

  test("no tool, no answer, and an address the server resolved", () => {
    expect(parseReach("reach_tool=none\n", 1)).toEqual({ tool: null, attempts: [] });
    expect(parseReach("", 1)).toEqual({ tool: null, attempts: [] });
    const report = parseReach(
      "reach_tool=nc\nreach_0_rc=1\nreach_0_said=\nreach_0_ip=10.1.2.3\n",
      1,
    );
    expect(report.tool).toBe("nc");
    expect(report.attempts[0]?.ip).toBe("10.1.2.3");
    expect(
      parseReach("reach_tool=nc\nreach_0_rc=1\nreach_0_ip=garbage\n", 1).attempts[0]?.ip,
    ).toBeNull();
  });
});

describe("Servers reach Nearzero at <address>", () => {
  const view = (link: RunnerLinkAddress | null) =>
    controlAddressView({ runnerLink: async () => link });

  test("addresses by kind, and names", () => {
    expect(hostKind("127.0.0.1")).toBe("loopback");
    expect(hostKind("[::1]")).toBe("loopback");
    expect(hostKind("localhost")).toBe("loopback");
    expect(hostKind("app.localhost.")).toBe("loopback");
    expect(hostKind("10.0.0.5")).toBe("private");
    expect(hostKind("nearzero.example.com")).toBeNull();
  });

  test("a private address warns; a public one and a domain don't", async () => {
    const privateOne = await view({ url: "https://10.20.30.40:3443", fingerprint: FINGERPRINT });
    expect(privateOne).toMatchObject({
      url: "https://10.20.30.40:3443",
      host: "10.20.30.40",
      kind: "private",
      line: "Servers reach Nearzero at https://10.20.30.40:3443",
    });
    expect(privateOne.warning).toStartWith("10.20.30.40 is a private address");
    const linkLocal = await view({ url: "https://[fe80::1]:3443", fingerprint: FINGERPRINT });
    expect(linkLocal.kind).toBe("link_local");
    expect(linkLocal.warning).toStartWith("fe80::1 is a link-local address");
    const publicOne = await view({ url: "https://203.0.113.7:3443", fingerprint: FINGERPRINT });
    expect(publicOne.kind).toBe("public");
    expect(publicOne.warning).toBeNull();
    const domain = await view({ url: "https://nearzero.example.com", fingerprint: null });
    expect(domain).toMatchObject({ kind: null, warning: null });
  });

  test("no address setup would give a server: none, and why", async () => {
    for (const link of [
      null,
      { url: "http://203.0.113.7:3000", fingerprint: null },
      { url: "https://203.0.113.7:3443", fingerprint: null },
    ]) {
      const none = await view(link);
      expect(none.url).toBeNull();
      expect(none.warning).toContain("Run the install command again on the Nearzero host");
    }
  });
});
