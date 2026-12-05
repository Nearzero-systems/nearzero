import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerLinkAddress } from "@nearzero/shared";
import {
  causeWords,
  controlAddressView,
  hostKind,
  nameKind,
  parseReach,
  REACH_SECONDS,
  type ReachAttempt,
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

/**
 * Runs the script under this machine's sh with stand-ins for the server's tools, as shell
 * functions (they come before PATH): `timeout` runs what it is given, and `bash` and `nc` do what
 * the case needs. What nc was called with is written to `nc.args`.
 */
async function runWithTools(
  script: string,
  tools: { bash?: string; nc?: string },
): Promise<{ out: string; ncArgs: string }> {
  const dir = await mkdtemp(join(tmpdir(), "nz-reach-"));
  try {
    const file = join(dir, "step");
    await Bun.write(file, script);
    const functions = [
      'timeout() { shift; "$@"; }',
      tools.bash ? `bash() { ${tools.bash}; }` : "",
      tools.nc ? `nc() { printf '%s|' "$@" >> "$NZ_DIR/nc.args"; ${tools.nc}; }` : "",
    ].join("\n");
    const child = Bun.spawn(["sh", "-c", `${functions}\n. "$NZ_DIR/step"`], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NZ_DIR: dir },
    });
    const out = await new Response(child.stdout).text();
    await child.exited;
    const args = Bun.file(join(dir, "nc.args"));
    return { out, ncArgs: (await args.exists()) ? await args.text() : "" };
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
    // Outside the bash it starts, /dev/tcp appears only as text a bash without it says (32.23c).
    const outside = script
      .replace(/bash -c '[^']*'/g, "bash -c …")
      .replace(/^\s*#.*$/gm, "")
      .replace('*/dev/tcp/*"No such file or directory"*)', "…)");
    expect(outside).not.toMatch(/\[\[ |\bfunction\b|^\s*local\s|<<<|\$\{[^}]*[:/]|\/dev\/tcp/m);
    expect(script).toContain(`timeout ${REACH_SECONDS} "$@"`);
    // nc gets `--` before the address, so no address is ever read as an option (32.23c).
    expect(script).toContain(`nc -z -w ${REACH_SECONDS} -- "$2" "$3"`);
    // Addresses are quoted for the shell.
    expect(reachScript([{ url: "https://x", host: "a'b", port: 1 }])).toContain(`'a'"'"'b'`);
  });
});

/**
 * What each tool says when the server can't look the name up, word for word: captured from the
 * real tools in throwaway containers (Docker's resolver answers NXDOMAIN for `.invalid`), each run
 * as the check runs it, for nearzero-reach-test.invalid port 443:
 * - bash on Ubuntu 24.04 (glibc) and on Alpine 3.22 (musl; setup installs bash there, so the
 *   check uses it when setup runs again): `bash -c 'exec 3<>"/dev/tcp/$1/$2"' nz-reach <host> 443`;
 *   bash says what the lookup said, then that the redirection failed;
 * - `nc -z -w 5 -- <host> 443` with BusyBox nc (Alpine 3.22, BusyBox 1.37.0), OpenBSD netcat
 *   (Ubuntu's nc, netcat-openbsd 1.226), netcat-traditional 1.10 (Ubuntu) and Nmap's ncat 7.92
 *   (Rocky Linux 9's nc). GNU netcat isn't packaged for Ubuntu 24.04 or Alpine 3.22.
 */
const LOOKUP_FAILURES: { tool: string; via: "bash" | "nc"; rc: number; output: string }[] = [
  {
    tool: "bash, Ubuntu 24.04",
    via: "bash",
    rc: 1,
    output:
      "nz-reach: line 1: nearzero-reach-test.invalid: Name or service not known\nnz-reach: line 1: /dev/tcp/nearzero-reach-test.invalid/443: Invalid argument\n",
  },
  {
    tool: "bash, Alpine 3.22 (musl)",
    via: "bash",
    rc: 1,
    output:
      "nz-reach: line 1: nearzero-reach-test.invalid: Name does not resolve\nnz-reach: line 1: /dev/tcp/nearzero-reach-test.invalid/443: Invalid argument\n",
  },
  {
    tool: "BusyBox nc, Alpine 3.22",
    via: "nc",
    rc: 1,
    output: "nc: bad address 'nearzero-reach-test.invalid'\n",
  },
  {
    tool: "OpenBSD nc, Ubuntu 24.04",
    via: "nc",
    rc: 1,
    output:
      'nc: getaddrinfo for host "nearzero-reach-test.invalid" port 443: Name or service not known\n',
  },
  {
    tool: "netcat-traditional, Ubuntu 24.04",
    via: "nc",
    rc: 1,
    output: "nearzero-reach-test.invalid: forward host lookup failed: Unknown host\n",
  },
  {
    tool: "Nmap ncat, Rocky Linux 9",
    via: "nc",
    rc: 2,
    output:
      'Ncat: Could not resolve hostname "nearzero-reach-test.invalid": Name or service not known. QUITTING.\n',
  },
];

describe("a name the server can't look up (spec 32.14), from what each real tool says", () => {
  const unknown = [
    {
      url: "https://nearzero-reach-test.invalid",
      host: "nearzero-reach-test.invalid",
      port: 443,
    },
  ];
  /** A stand-in that says exactly what the real tool said, on stderr, and exits as it did. */
  const saying = (output: string, rc: number) =>
    `printf '%s' '${output.replaceAll("'", `'"'"'`)}' >&2; return ${rc}`;

  for (const failure of LOOKUP_FAILURES) {
    test(`${failure.tool}: read as a name that couldn't be looked up, not a firewall`, async () => {
      const { out } = await runWithTools(
        // A server with only nc: the check uses it (Alpine before setup installs bash).
        failure.via === "nc"
          ? reachScript(unknown).replaceAll("command -v bash", "command -v nz-no-such-bash")
          : reachScript(unknown),
        failure.via === "bash"
          ? { bash: saying(failure.output, failure.rc) }
          : { nc: saying(failure.output, failure.rc) },
      );
      const report = parseReach(out, 1);
      expect(report.tool).toBe(failure.via);
      expect(report.attempts).toEqual([
        {
          ok: false,
          cause: "lookup",
          // Every line the tool said, in order.
          said: failure.output.trimEnd(),
          ip: null,
        },
      ]);
      expect(causeWords(report.attempts[0] as ReachAttempt)).toBe("its name couldn't be looked up");
    });
  }
});

describe("a bash without /dev/tcp, and no tool at all (spec 32.23c)", () => {
  // What a bash built without /dev/tcp says: the redirection names a file that doesn't exist.
  const noDevTcp =
    'echo "nz-reach: line 1: /dev/tcp/$4/$5: No such file or directory" >&2; return 1';
  const targets = [
    { url: "https://10.0.0.5:3443", host: "10.0.0.5", port: 3443 },
    { url: "https://203.0.113.7:3443", host: "203.0.113.7", port: 3443 },
  ];

  test("falls back to nc, which gets -- before the address", async () => {
    const { out, ncArgs } = await runWithTools(reachScript(targets), {
      bash: noDevTcp,
      nc: '[ "$6" = 3443 ] && [ "$5" = 203.0.113.7 ] && return 0; echo "nc: 10.0.0.5 (10.0.0.5:3443): Connection refused" >&2; return 1',
    });
    const report = parseReach(out, 2);
    expect(report.tool).toBe("nc");
    expect(report.unchecked).toBeNull();
    expect(report.attempts).toEqual([
      {
        ok: false,
        cause: "refused",
        said: "nc: 10.0.0.5 (10.0.0.5:3443): Connection refused",
        ip: null,
      },
      { ok: true, cause: null, said: "", ip: null },
    ]);
    expect(ncArgs).toBe(
      `-z|-w|${REACH_SECONDS}|--|10.0.0.5|3443|-z|-w|${REACH_SECONDS}|--|203.0.113.7|3443|`,
    );
  });

  test("without nc either, it says the check can't run; it never reads as a firewall", async () => {
    // No nc on this server: the script asks for one by a name nothing answers to.
    const withoutNc = reachScript(targets).replaceAll("command -v nc", "command -v nz-no-such-nc");
    const none = await runWithTools(withoutNc, { bash: noDevTcp });
    expect(parseReach(none.out, 2)).toEqual({
      tool: null,
      unchecked: "no_dev_tcp",
      attempts: [],
    });
  });

  test("a bash that has /dev/tcp and is refused is still read as refused", async () => {
    const { out, ncArgs } = await runWithTools(reachScript(targets.slice(1)), {
      bash: 'echo "nz-reach: line 1: /dev/tcp/$4/$5: Connection refused" >&2; return 1',
      nc: "return 0",
    });
    expect(parseReach(out, 1)).toMatchObject({ tool: "bash", attempts: [{ cause: "refused" }] });
    expect(ncArgs).toBe("");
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
    // A name the server can't look up, as each tool says it (real outputs: see LOOKUP_FAILURES).
    for (const failure of LOOKUP_FAILURES) {
      const said = failure.output.trimEnd().split("\n").join("\t");
      expect({ tool: failure.tool, cause: read(failure.rc, said)?.cause }).toEqual({
        tool: failure.tool,
        cause: "lookup",
      });
    }
    expect(read(1, "")?.cause).toBe("other");
    expect(causeWords({ ok: false, cause: "timeout", said: "", ip: null })).toBe(
      `no answer within ${REACH_SECONDS} seconds`,
    );
    expect(causeWords({ ok: false, cause: "other", said: "odd  thing", ip: null })).toBe(
      "the connection failed: odd thing",
    );
  });

  test("no tool, no answer, and an address the server resolved", () => {
    expect(parseReach("reach_tool=none\nreach_why=no_tool\n", 1)).toEqual({
      tool: null,
      unchecked: "no_tool",
      attempts: [],
    });
    expect(parseReach("reach_tool=none\nreach_why=no_dev_tcp\n", 1).unchecked).toBe("no_dev_tcp");
    expect(parseReach("", 1)).toEqual({ tool: null, unchecked: "no_answer", attempts: [] });
    // A tool and no attempt at all is no answer either.
    expect(parseReach("reach_tool=bash\n", 1)).toEqual({
      tool: null,
      unchecked: "no_answer",
      attempts: [],
    });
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
  const view = (link: RunnerLinkAddress | null, names: Record<string, string[]> = {}) =>
    controlAddressView({
      runnerLink: async () => link,
      resolveHost: async (host) => {
        const found = names[host];
        if (!found) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
        return found;
      },
    });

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
    const domain = await view(
      { url: "https://nearzero.example.com", fingerprint: null },
      { "nearzero.example.com": ["203.0.113.7"] },
    );
    expect(domain).toMatchObject({ kind: null, warning: null });
  });

  test("a name that points to a private address gets the private-address warning (spec 32.23c)", async () => {
    const internal = await view(
      { url: "https://nz.internal", fingerprint: null },
      { "nz.internal": ["10.1.2.3"] },
    );
    expect(internal).toMatchObject({
      url: "https://nz.internal",
      host: "nz.internal",
      kind: "private",
    });
    expect(internal.warning).toBe(
      "nz.internal points to 10.1.2.3, a private address: only servers on the same network as the Nearzero host reach it. For servers elsewhere, give Nearzero a domain under Settings → Domain, or its public IP address by running the install command again on the Nearzero host.",
    );
    const linkLocal = await view(
      { url: "https://nz.lan:3443", fingerprint: FINGERPRINT },
      { "nz.lan": ["fe80::5", "169.254.0.9"] },
    );
    expect(linkLocal.kind).toBe("link_local");
    expect(linkLocal.warning).toStartWith("nz.lan points to fe80::5, a link-local address");
    // A name with any public address may be reached from elsewhere: no warning.
    const mixed = await view(
      { url: "https://nz.example.com", fingerprint: null },
      { "nz.example.com": ["10.1.2.3", "203.0.113.7"] },
    );
    expect(mixed).toMatchObject({ kind: null, warning: null });
    // A name that can't be looked up here isn't guessed at.
    const unknown = await view({ url: "https://nz.nowhere.example", fingerprint: null });
    expect(unknown).toMatchObject({ kind: null, warning: null });
  });

  test("a lookup that hangs doesn't hold the dialog: it gives up within two seconds", async () => {
    const started = Date.now();
    const hanging = await nameKind(() => new Promise(() => {}), "nz.slow.example");
    expect(hanging).toBeNull();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await nameKind(undefined, "nz.internal")).toBeNull();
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
