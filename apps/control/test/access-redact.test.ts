import { describe, expect, test } from "bun:test";
import { nameRedactor, redactDeep } from "../src/access/redact.ts";

/** Spec 32.11: the names of servers a reader can't see, taken out of text written for anyone. */

describe("nameRedactor", () => {
  test("replaces each name where it stands as a whole word, and nothing else", () => {
    const redact = nameRedactor(["web", "Superblocks"]);
    expect(redact("Deploying api in Shop / development on Superblocks, started by manual.")).toBe(
      "Deploying api in Shop / development on another server, started by manual.",
    );
    expect(redact('The runner on "web" isn\'t connected; webpack and web-1 stay.')).toBe(
      'The runner on "another server" isn\'t connected; webpack and another server-1 stay.',
    );
    // One label of a longer dotted name, an address the reader was given, isn't touched.
    expect(redact("superblocks.apps.example.com")).toBe("superblocks.apps.example.com");
  });

  test("names with symbols, the longest first, and no names at all", () => {
    const redact = nameRedactor(["db (old)", "db", "a+b", " ", null, undefined]);
    expect(redact("db (old) and db and a+b")).toBe(
      "another server and another server and another server",
    );
    const none = nameRedactor([]);
    expect(none("Superblocks")).toBe("Superblocks");
  });

  test("redactDeep reaches every string in a value, and leaves the rest", () => {
    const at = new Date(0);
    const value = {
      message: "on Nolimit",
      list: ["Nolimit", 3, null],
      nested: { at, ok: true, text: "Nolimit's runner" },
    };
    expect(redactDeep(value, nameRedactor(["Nolimit"]))).toEqual({
      message: "on another server",
      list: ["another server", 3, null],
      nested: { at, ok: true, text: "another server's runner" },
    });
    expect(redactDeep(value, nameRedactor([]))).toBe(value);
  });
});
