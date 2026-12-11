import { describe, expect, test } from "bun:test";
import {
  logLevel,
  logSegments,
  parseLogLine,
  plainLog,
  shortLogTime,
} from "../src/lib/log-text.ts";

const ESC = "\u001b";

describe("readable log lines (spec 32.32)", () => {
  test("a request log's colour codes become coloured pieces, and its timestamp stands apart", () => {
    const raw = `2026-12-11T08:12:27.731682563Z ${ESC}[0mGET /api/admin_will/tracks ${ESC}[32m200${ESC}[0m 3.035 ms - 8441${ESC}[0m`;
    const line = parseLogLine(raw);
    expect(line.stamp).toBe("2026-12-11T08:12:27.731682563Z");
    expect(line.at?.toISOString()).toBe("2026-12-11T08:12:27.731Z");
    expect(line.plain).toBe("GET /api/admin_will/tracks 200 3.035 ms - 8441");
    expect(line.plain).not.toContain("[");
    expect(line.segments.map((segment) => [segment.text, segment.fg])).toEqual([
      ["GET /api/admin_will/tracks ", null],
      ["200", 2],
      [" 3.035 ms - 8441", null],
    ]);
    expect(line.level).toBeNull();
  });

  test("bold, dim, bright, 256-colour and true-colour codes take the console's 16 colours", () => {
    const pieces = logSegments(
      `${ESC}[1;31mfail${ESC}[22m ${ESC}[2mquiet${ESC}[0m ${ESC}[93mbright${ESC}[39m ${ESC}[38;5;196mred${ESC}[0m ${ESC}[38;2;0;200;0mgreen${ESC}[0m`,
    );
    expect(pieces.map(({ text, fg, bold, dim }) => [text, fg, bold, dim])).toEqual([
      ["fail", 1, true, false],
      [" ", 1, false, false],
      ["quiet", 1, false, true],
      [" ", null, false, false],
      ["bright", 11, false, false],
      [" ", null, false, false],
      ["red", 9, false, false],
      [" ", null, false, false],
      ["green", 2, false, false],
    ]);
  });

  test("cursor moves, titles and control characters go; a redrawn progress bar keeps its last state", () => {
    expect(parseLogLine(`${ESC}]0;title${ESC}\\${ESC}[2Kdone\u0007\u0000`).plain).toBe("done");
    expect(parseLogLine("Downloading 10%\rDownloading 55%\rDownloading 100%\r").plain).toBe(
      "Downloading 100%",
    );
    expect(parseLogLine("tab\tstays").plain).toBe("tab\tstays");
  });

  test("a line without a timestamp keeps everything as text", () => {
    const line = parseLogLine("#28 27.31 Error occurred prerendering page");
    expect(line.stamp).toBeNull();
    expect(line.plain).toBe("#28 27.31 Error occurred prerendering page");
  });

  test("levels only when the line plainly says so", () => {
    expect(logLevel("[auth][error] MissingSecret: Please define a `secret`.")).toBe("error");
    expect(logLevel("Error: Failed to find Server Action")).toBe("error");
    expect(logLevel("TypeError: Cannot read properties of null")).toBe("error");
    expect(logLevel('{"level":"error","msg":"boom"}')).toBe("error");
    expect(logLevel("time=1 level=warn msg=slow")).toBe("warn");
    expect(logLevel("⚠ You are using a non-standard NODE_ENV value")).toBe("warn");
    expect(logLevel("WARN deprecated option")).toBe("warn");
    expect(logLevel("GET /api/error-reports 200 1.2 ms")).toBeNull();
    expect(logLevel("Compiled with 0 errors")).toBeNull();
    expect(logLevel("Ready in 1.2s")).toBeNull();
  });

  test("Copy and Download get plain text with the timestamps in full", () => {
    expect(
      plainLog(
        `2026-12-11T08:12:27.731682563Z ${ESC}[0mGET / ${ESC}[36m304${ESC}[0m\r\nnext 1%\rnext 100%\n`,
      ),
    ).toBe("2026-12-11T08:12:27.731682563Z GET / 304\nnext 100%\n");
  });

  test("the short time: today's lines show the time, older ones the day too", () => {
    const at = new Date("2026-12-11T08:12:27.731Z");
    expect(shortLogTime(at, new Date("2026-12-11T20:00:00Z"), "UTC")).toBe("08:12:27");
    expect(shortLogTime(at, new Date("2026-12-12T09:00:00Z"), "UTC")).toBe("Dec 11 08:12:27");
  });
});
