import { describe, expect, test } from "bun:test";
import { askedLabel } from "../../src/agent/capability.ts";

/** The row of an action that stopped to ask says what it asked (spec 19.4, C1-17, spec 35.2). */
describe("the row of an action that asked", () => {
  test("asks for something, or asks you to do something", () => {
    expect(askedLabel("Waiting for your confirmation")).toBe("Asked for your confirmation");
    expect(askedLabel("Waiting for a server")).toBe("Asked for a server");
    expect(askedLabel("Waiting for you to run the command or not")).toBe(
      "Asked you to run the command or not",
    );
    expect(askedLabel("Pick one")).toBe("Asked you");
  });
});
