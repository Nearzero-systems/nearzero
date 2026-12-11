import { describe, expect, test } from "bun:test";
import { stripTerminalCodes } from "../src/index.ts";

describe("log text the Agent quotes has no terminal codes (spec 32.32)", () => {
  test("colours, cursor moves, a lone escape and progress redraws go; newlines and tabs stay", () => {
    const ESC = "\u001b";
    expect(
      stripTerminalCodes(
        `${ESC}[0mGET /api ${ESC}[32m200${ESC}[0m 3 ms\r\n${ESC}[2Kpull 10%\rpull 100%\nend\tok${ESC}`,
      ),
    ).toBe("GET /api 200 3 ms\npull 100%\nend\tok");
  });
});
