import { describe, expect, test } from "bun:test";
import { structuredLevel, structuredLog } from "../src/lib/log-json.ts";
import { parseLogLine } from "../src/lib/log-text.ts";

const STAMP = "2026-12-15T05:30:19.836412345Z";

/** A request line as pino-http writes it, the way the owner's app logs. */
const PINO_REQUEST = JSON.stringify({
  level: 30,
  time: "2026-12-15T05:30:19.836Z",
  service: "shop-api",
  name: "shop-api",
  req: { id: "f78efbb9-f0f0-422b-9e21-a67641fb595f", method: "GET", url: "/api/threads" },
  res: { statusCode: 304 },
  responseTime: 617,
  msg: "request completed",
});

describe("structured log lines (spec 38)", () => {
  test("a pino request line reads as its level, method, path, status, time taken and message", () => {
    const line = parseLogLine(`${STAMP} ${PINO_REQUEST}`);
    expect(line.stamp).toBe(STAMP);
    const entry = line.structured;
    expect(entry).not.toBeNull();
    expect(entry?.level).toBe("info");
    expect(entry?.levelText).toBe("30");
    expect(entry?.http).toEqual({
      method: "GET",
      path: "/api/threads",
      status: 304,
      duration: "617 ms",
    });
    expect(entry?.message).toBe("request completed");
    // The app's name and the request's id say nothing on the line; the detail keeps them.
    expect(entry?.extras).toEqual([]);
    expect(entry?.fields).toContainEqual({
      key: "req.id",
      value: "f78efbb9-f0f0-422b-9e21-a67641fb595f",
    });
    expect(entry?.fields).toContainEqual({ key: "res.statusCode", value: "304" });
    expect(entry?.fields.map((field) => field.key)).toEqual([
      "level",
      "time",
      "service",
      "name",
      "req.id",
      "req.method",
      "req.url",
      "res.statusCode",
      "responseTime",
      "msg",
    ]);
    // An info line gets no marker; Copy and Download keep the JSON as written.
    expect(line.level).toBeNull();
    expect(line.plain).toBe(PINO_REQUEST);
  });

  test("an aborted stream is still a 200 with its long time", () => {
    const entry = structuredLog(
      JSON.stringify({
        level: 30,
        req: { method: "GET", url: "/api/events" },
        res: { statusCode: 200 },
        responseTime: 22244,
        msg: "request aborted",
      }),
    );
    expect(entry?.http).toEqual({
      method: "GET",
      path: "/api/events",
      status: 200,
      duration: "22.2 s",
    });
  });

  test("pino's numbers and every logger's words become one of six levels", () => {
    expect([10, 20, 30, 40, 50, 60].map((level) => structuredLevel(level))).toEqual([
      "trace",
      "debug",
      "info",
      "warn",
      "error",
      "fatal",
    ]);
    expect(
      ["verbose", "DEBUG", "notice", "Warning", "dpanic", "CRITICAL", "panic", "50"].map((word) =>
        structuredLevel(word),
      ),
    ).toEqual(["trace", "debug", "info", "warn", "error", "fatal", "fatal", "error"]);
    expect(structuredLevel("loud")).toBeNull();
    expect(structuredLevel(true)).toBeNull();
  });

  test("a pino error line is marked as an error and shows the error's type and message", () => {
    const line = parseLogLine(
      `${STAMP} ${JSON.stringify({
        level: 50,
        err: {
          type: "TypeError",
          message: "Cannot read properties of undefined",
          stack:
            "TypeError: Cannot read properties of undefined\n    at handler (/app/index.js:12:5)",
        },
        msg: "Cannot read properties of undefined",
      })}`,
    );
    expect(line.level).toBe("error");
    expect(line.structured?.level).toBe("error");
    expect(line.structured?.message).toBe("Cannot read properties of undefined");
    expect(line.structured?.error).toBe("TypeError: Cannot read properties of undefined");
    expect(line.structured?.fields).toContainEqual({
      key: "err.stack",
      value: "TypeError: Cannot read properties of undefined\n    at handler (/app/index.js:12:5)",
    });
  });

  test("winston: level words, message, its own timestamp when Docker gave none, short fields", () => {
    const line = parseLogLine(
      JSON.stringify({
        level: "warn",
        message: "Disk almost full",
        timestamp: "2026-12-15T05:30:00.000Z",
        free: "2GB",
        mount: "/data",
      }),
    );
    expect(line.level).toBe("warn");
    expect(line.at?.toISOString()).toBe("2026-12-15T05:30:00.000Z");
    expect(line.structured?.http).toBeNull();
    expect(line.structured?.extras).toEqual([
      { key: "free", value: "2GB" },
      { key: "mount", value: "/data" },
    ]);
  });

  test("zap: epoch seconds, a caller left off the line, a port kept on it", () => {
    const entry = structuredLog(
      '{"level":"info","ts":1765776600.5,"caller":"main.go:42","msg":"listening","port":8080}',
    );
    expect(entry?.at?.toISOString()).toBe("2025-12-15T05:30:00.500Z");
    expect(entry?.message).toBe("listening");
    expect(entry?.extras).toEqual([{ key: "port", value: "8080" }]);
  });

  test("Google Cloud, Elastic and structlog shapes", () => {
    expect(structuredLog('{"severity":"ERROR","message":"boom"}')?.level).toBe("error");
    const ecs = structuredLog(
      JSON.stringify({
        "@timestamp": "2026-12-15T05:30:00.000Z",
        "log.level": "info",
        message: "GET /health",
        "ecs.version": "1.6.0",
        "service.name": "shop",
        "http.request.method": "GET",
        "url.path": "/health",
        "http.response.status_code": 200,
      }),
    );
    expect(ecs?.level).toBe("info");
    expect(ecs?.http).toEqual({ method: "GET", path: "/health", status: 200, duration: null });
    expect(ecs?.extras).toEqual([]);
    const structlog = structuredLog('{"event":"user signed up","level":"info","user_id":42}');
    expect(structlog?.message).toBe("user signed up");
    expect(structlog?.extras).toEqual([{ key: "user_id", value: "42" }]);
  });

  test("a duration the app wrote with its unit is shown as written", () => {
    const entry = structuredLog(
      '{"level":"info","msg":"served","method":"post","path":"/login","status":401,"latency":"1.204ms"}',
    );
    expect(entry?.http).toEqual({
      method: "POST",
      path: "/login",
      status: 401,
      duration: "1.204ms",
    });
  });

  test("request ids stay off a request's line, and long values are cut", () => {
    const entry = structuredLog(
      JSON.stringify({
        msg: "done",
        method: "GET",
        url: "/",
        status: 200,
        requestId: "abc",
        note: "x".repeat(120),
        a: 1,
        b: 2,
        c: 3,
        d: 4,
      }),
    );
    expect(entry?.extras.map((field) => field.key)).toEqual(["note", "a", "b", "c"]);
    expect(entry?.extras[0]?.value).toHaveLength(80);
    expect(entry?.extras[0]?.value.endsWith("…")).toBe(true);
  });

  test("anything that isn't one structured JSON object stays the text it was", () => {
    for (const text of [
      "GET /api/threads 304 617 ms",
      '{"level":30,"msg":"cut off mid',
      "[1, 2, 3]",
      '{"a":1,"b":{"c":2}}',
      "{not json}",
      "",
    ]) {
      expect(structuredLog(text), text).toBeNull();
      expect(parseLogLine(text).structured, text).toBeNull();
    }
    // A path with "error" in it is no error.
    expect(
      parseLogLine(
        '{"level":30,"msg":"request completed","req":{"method":"GET","url":"/api/error-reports"},"res":{"statusCode":200}}',
      ).level,
    ).toBeNull();
  });

  test("an error with no level still marks the line", () => {
    const line = parseLogLine('{"error":"connection refused","host":"db"}');
    expect(line.structured?.error).toBe("connection refused");
    expect(line.level).toBe("error");
  });
});
