import { describe, expect, test } from "bun:test";
import type { ListeningAnswer, ListeningSocket } from "@nearzero/shared";
import {
  checkListening,
  durationWords,
  isLoopback,
  judge,
  type ListenRoute,
  listWords,
  waitingLine,
} from "../src/deploys/listen-check.ts";

/**
 * The deploy's listen check (spec 32.27b), with a fake runner answer and a fake clock: every
 * outcome and its exact words, the wait, the settling, and the skip.
 */

const ROUTE: ListenRoute = { host: "api.example.com", port: 3000, ownPort: false };
const all = (port: number, address = "0.0.0.0"): ListeningSocket => ({ port, address });

/** Runs the check against answers given in turn (the last one repeats), on a fake clock. */
async function run(
  answers: (ListeningSocket[] | ListeningAnswer)[],
  options: {
    routes?: ListenRoute[];
    servicePort?: number;
    typed?: boolean;
    stopped?: () => Promise<string | null>;
    wait?: { timeoutMs: number; pollMs: number; settleMs: number };
  } = {},
) {
  let clock = 0;
  let reads = 0;
  const lines: string[] = [];
  const outcome = await checkListening({
    routes: options.routes ?? [ROUTE],
    servicePort: options.servicePort ?? 3000,
    typed: options.typed ?? false,
    read: async () => {
      const answer = answers[Math.min(reads++, answers.length - 1)] as
        | ListeningSocket[]
        | ListeningAnswer;
      return Array.isArray(answer) ? { readable: true, via: "namespace", sockets: answer } : answer;
    },
    ...(options.stopped ? { stopped: options.stopped } : {}),
    log: (line) => lines.push(line),
    checkCancelled: () => {},
    wait: options.wait ?? { timeoutMs: 120_000, pollMs: 2_500, settleMs: 10_000 },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  return { outcome, lines, reads, elapsed: clock };
}

describe("words", () => {
  test("lists, durations, loopback addresses and the first line", () => {
    expect(listWords([8080])).toBe("8080");
    expect(listWords([8080, 9229])).toBe("8080 and 9229");
    expect(listWords([80, 8080, 9229])).toBe("80, 8080 and 9229");
    expect(durationWords(120_000)).toBe("2 minutes");
    expect(durationWords(60_000)).toBe("1 minute");
    expect(durationWords(15_000)).toBe("15 seconds");
    expect(durationWords(1_000)).toBe("1 second");
    for (const address of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1"])
      expect(isLoopback(address)).toBe(true);
    for (const address of ["0.0.0.0", "::", "::ffff:0.0.0.0", "172.18.0.5", "fd00::5"])
      expect(isLoopback(address)).toBe(false);
    expect(waitingLine([ROUTE])).toBe("Waiting for the app to listen on port 3000…");
    expect(waitingLine([ROUTE, { host: "b.example.com", port: 5000, ownPort: true }, ROUTE])).toBe(
      "Waiting for the app to listen on ports 3000 and 5000…",
    );
  });
});

describe("one look at the sockets", () => {
  const input = { routes: [ROUTE], servicePort: 3000, typed: false, final: false, timeoutMs: 1 };

  test("all addresses, IPv4 or IPv6, or the container's own address, are reachable", () => {
    for (const address of ["0.0.0.0", "::", "::ffff:0.0.0.0", "172.18.0.5"]) {
      expect(judge([all(3000, address)], input)).toEqual({ kind: "ok" });
    }
  });

  test("nothing yet, or loopback on another port, waits until the last look", () => {
    expect(judge([], input)).toEqual({ kind: "wait" });
    expect(judge([all(8080, "127.0.0.1")], input)).toEqual({ kind: "wait" });
  });
});

describe("the check", () => {
  test("no route, nothing to check", async () => {
    const result = await run([], { routes: [] });
    expect(result.outcome).toEqual({ kind: "ok" });
    expect(result.lines).toEqual([]);
    expect(result.reads).toBe(0);
  });

  test("listening on all addresses: traffic moves at once, after one line", async () => {
    const result = await run([[all(3000, "::"), all(3000)]]);
    expect(result.outcome).toEqual({ kind: "ok" });
    expect(result.lines).toEqual(["Waiting for the app to listen on port 3000…"]);
    expect(result.elapsed).toBe(0);
  });

  test("an app that starts its server a while later is waited for", async () => {
    const result = await run([[], [], [], [all(3000)]]);
    expect(result.outcome).toEqual({ kind: "ok" });
    expect(result.elapsed).toBe(7_500);
    expect(result.lines).toHaveLength(1);
  });

  test("only 127.0.0.1 or ::1: fails with how to fix it, once the sockets settle", async () => {
    const result = await run([[all(3000, "::1"), all(3000, "127.0.0.1")]]);
    expect(result.outcome).toEqual({
      kind: "failed",
      reason:
        'The app listens on 127.0.0.1:3000, which only the container itself can reach. Make it listen on 0.0.0.0, for example app.listen(port, "0.0.0.0").',
    });
    expect(result.elapsed).toBe(10_000);
    const v6 = await run([[all(3000, "::1")]]);
    expect(v6.outcome.kind === "failed" && v6.outcome.reason).toStartWith(
      "The app listens on [::1]:3000, which",
    );
    const mapped = await run([[all(3000, "::ffff:127.0.0.1")]]);
    expect(mapped.outcome.kind === "failed" && mapped.outcome.reason).toStartWith(
      "The app listens on 127.0.0.1:3000, which",
    );
  });

  test("another single port, none typed: traffic goes there", async () => {
    const result = await run([[all(8080, "::"), all(9229, "127.0.0.1")]]);
    expect(result.outcome).toEqual({
      kind: "moved",
      port: 8080,
      line: "The app listens on 8080, not 3000, so traffic goes to 8080.",
    });
  });

  test("a debugging port first, then the web port: never moved to the first", async () => {
    const result = await run([[all(9229)], [all(9229)], [all(9229), all(3000)]]);
    expect(result.outcome).toEqual({ kind: "ok" });
  });

  test("several other ports: fails and lists them", async () => {
    const result = await run([[all(9229), all(8080)]]);
    expect(result.outcome).toEqual({
      kind: "failed",
      reason:
        "The app listens on 8080 and 9229, not on 3000. Set the service port in Settings to the one that serves web traffic.",
    });
  });

  test("a typed port, or a hostname's own port, fails naming both", async () => {
    const typed = await run([[all(5000)]], { typed: true });
    expect(typed.outcome).toEqual({
      kind: "failed",
      reason:
        "api.example.com sends traffic to port 3000, but the app listens on 5000. Change the port in Settings (or that hostname's port on Domains) so they match.",
    });
    const own = await run([[all(3000), all(5000)]], {
      routes: [ROUTE, { host: "admin.example.com", port: 4000, ownPort: true }],
    });
    expect(own.outcome).toEqual({
      kind: "failed",
      reason:
        "admin.example.com sends traffic to port 4000, but the app listens on 3000 and 5000. Change the port in Settings (or that hostname's port on Domains) so they match.",
    });
  });

  test("a hostname's own port that listens is fine beside the service port", async () => {
    const result = await run([[all(3000), all(4000)]], {
      routes: [ROUTE, { host: "admin.example.com", port: 4000, ownPort: true }],
    });
    expect(result.outcome).toEqual({ kind: "ok" });
  });

  test("Docker's own DNS server in the container (127.0.0.11) is never taken for the app", async () => {
    // As read from a real container on a user-defined network that never listened.
    const resolver = all(38409, "127.0.0.11");
    const never = await run([[resolver]], {
      wait: { timeoutMs: 20_000, pollMs: 2_500, settleMs: 10_000 },
    });
    expect(never.outcome).toEqual({
      kind: "failed",
      reason:
        "The new version is running, but nothing accepts connections on port 3000 after 20 seconds, so visitors would get Bad Gateway. Check its logs: it may be stuck before it starts its server, or exit its server on an error.",
    });
    expect((await run([[resolver, all(3000, "::")]])).outcome).toEqual({ kind: "ok" });
    expect((await run([[resolver, all(8080)]])).outcome).toMatchObject({
      kind: "moved",
      port: 8080,
    });
    expect(
      (
        await run([[all(38409, "::ffff:127.0.0.11")]], {
          wait: { timeoutMs: 5_000, pollMs: 2_500, settleMs: 0 },
        })
      ).outcome,
    ).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("nothing accepts connections on port 3000"),
    });
  });

  test("nothing listening after the wait fails", async () => {
    const result = await run([[]]);
    expect(result.outcome).toEqual({
      kind: "failed",
      reason:
        "The new version is running, but nothing accepts connections on port 3000 after 2 minutes, so visitors would get Bad Gateway. Check its logs: it may be stuck before it starts its server, or exit its server on an error.",
    });
    expect(result.elapsed).toBe(120_000);
    const short = await run([[]], { wait: { timeoutMs: 15_000, pollMs: 1_000, settleMs: 0 } });
    expect(short.outcome.kind === "failed" && short.outcome.reason).toContain(
      "on port 3000 after 15 seconds,",
    );
  });

  test("loopback on another port only, after the wait, says so", async () => {
    const result = await run([[all(8080, "127.0.0.1")]]);
    expect(result.outcome).toEqual({
      kind: "failed",
      reason:
        'The app listens on 127.0.0.1:8080, which only the container itself can reach. Make it listen on 0.0.0.0, for example app.listen(port, "0.0.0.0").',
    });
    expect(result.elapsed).toBe(120_000);
  });

  test("sockets that can't be read: the check is skipped and says why", async () => {
    const result = await run([{ readable: false, reason: "The runner is older than this check." }]);
    expect(result.outcome).toEqual({
      kind: "skipped",
      line: "Couldn't check which ports the app listens on. The runner is older than this check.",
    });
    const quiet = await run([{ readable: false, reason: "" }]);
    expect(quiet.outcome).toEqual({
      kind: "skipped",
      line: "Couldn't check which ports the app listens on.",
    });
  });

  test("a container that stops while it is waited for fails as a failed start", async () => {
    let looks = 0;
    const result = await run([[]], {
      stopped: async () => (++looks > 2 ? "The new version exited with code 1." : null),
    });
    expect(result.outcome).toEqual({
      kind: "failed",
      reason: "The new version exited with code 1.",
    });
  });
});
