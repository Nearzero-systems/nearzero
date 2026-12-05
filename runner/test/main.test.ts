import { describe, expect, spyOn, test } from "bun:test";
import { VERSION } from "@nearzero/shared";
import { enrollThrough } from "../src/credentials.ts";
import { enrollLinks, readTokenLine, run } from "../src/main.ts";

describe("the runner command", () => {
  test("prints its version by default and with --version", () => {
    const out = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(run([])).toBe(0);
      expect(run(["--version"])).toBe(0);
      expect(out.mock.calls).toEqual([
        [`nearzero-runner ${VERSION}`],
        [`nearzero-runner ${VERSION}`],
      ]);
    } finally {
      out.mockRestore();
    }
  });

  test("an unknown command prints usage and fails", () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(run(["deploy"])).toBe(1);
      expect(String(err.mock.calls[0]?.[0])).toContain("Unknown command: deploy");
    } finally {
      err.mockRestore();
    }
  });

  test("B2-16: join reads the token from standard input, asking when it is a terminal", async () => {
    async function* lines(...items: string[]) {
      for (const item of items) yield item;
    }
    const prompts: string[] = [];
    expect(
      await readTokenLine(lines("", "  nzj1.secret  "), (text) => prompts.push(text), true),
    ).toBe("nzj1.secret");
    expect(prompts).toEqual(["Paste the one-time join token from Nearzero, then press Enter: "]);
    expect(await readTokenLine(lines("nzj1.piped"), () => prompts.push("x"), false)).toBe(
      "nzj1.piped",
    );
    expect(prompts).toHaveLength(1);
    expect(await readTokenLine(lines(), () => {}, false)).toBeNull();
  });

  test("join without an address prints usage", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await run(["join"])).toBe(1);
      expect(String(err.mock.calls[0]?.[0])).toContain("Usage: nearzero-runner join <control-url>");
    } finally {
      err.mockRestore();
    }
  });
});

describe("enroll joins at the address the check passed on (spec 32.14)", () => {
  const MAIN = { url: "https://nz.example.com", fingerprint: null };
  const LINK_PORT = { url: "https://203.0.113.7:3443", fingerprint: "c".repeat(64) };
  const ENROLLED = { serverId: "srv_1", serverName: "prod-1", credential: "nzr1.secret" };

  /** A fetch per address: the main one can't be reached, the link port answers `answer`. */
  function network(answer: Response | null) {
    const asked: string[] = [];
    const fetchFor = (link: { url: string }) =>
      (async (input: string | URL | Request) => {
        asked.push(String(input));
        if (link.url === MAIN.url) throw new Error("getaddrinfo ENOTFOUND nz.example.com");
        if (!answer) throw new Error("connect ETIMEDOUT 203.0.113.7:3443");
        return answer.clone();
      }) as unknown as typeof fetch;
    return { asked, fetchFor };
  }

  test("only when the main address gives no answer at all, at the pinned link port", async () => {
    const { asked, fetchFor } = network(Response.json(ENROLLED, { status: 201 }));
    const joined = await enrollThrough([MAIN, LINK_PORT], "nzj1.token", {}, fetchFor);
    expect(joined).toEqual({ ...ENROLLED, through: LINK_PORT });
    expect(asked).toEqual([
      "https://nz.example.com/api/v1/runner/enroll",
      "https://203.0.113.7:3443/api/v1/runner/enroll",
    ]);
  });

  test("an answer ends it, even a refusal: the token was read there", async () => {
    const refused = Response.json(
      { error: { message: "This join token was already used." } },
      { status: 400 },
    );
    const answered = (async () => refused.clone()) as unknown as typeof fetch;
    const tried: string[] = [];
    await expect(
      enrollThrough([MAIN, LINK_PORT], "nzj1.token", {}, (link) => {
        tried.push(link.url);
        return answered;
      }),
    ).rejects.toMatchObject({ message: "This join token was already used.", permanent: true });
    expect(tried).toEqual([MAIN.url]);
  });

  test("neither answers: it names both addresses and why", async () => {
    const { fetchFor } = network(null);
    await expect(enrollThrough([MAIN, LINK_PORT], "nzj1.token", {}, fetchFor)).rejects.toThrow(
      "Couldn't reach Nearzero at https://nz.example.com (getaddrinfo ENOTFOUND nz.example.com), nor at its link port https://203.0.113.7:3443 (connect ETIMEDOUT 203.0.113.7:3443). Check the address and that this server can reach it.",
    );
  });

  test("the link port is tried under the connection's own rule", () => {
    const settings = {
      controlUrl: MAIN.url,
      controlFingerprint: null,
      controlFallback: LINK_PORT,
      allowPlain: false,
    };
    expect(enrollLinks(settings)).toEqual([MAIN, LINK_PORT]);
    // Only pinned, never for the host's own runner on its private network, never twice.
    expect(enrollLinks({ ...settings, controlFallback: null })).toEqual([MAIN]);
    expect(
      enrollLinks({ ...settings, controlFallback: { url: LINK_PORT.url, fingerprint: null } }),
    ).toEqual([MAIN]);
    expect(enrollLinks({ ...settings, allowPlain: true })).toEqual([MAIN]);
    expect(
      enrollLinks({
        ...settings,
        controlUrl: LINK_PORT.url,
        controlFingerprint: LINK_PORT.fingerprint,
      }),
    ).toEqual([LINK_PORT]);
  });
});
