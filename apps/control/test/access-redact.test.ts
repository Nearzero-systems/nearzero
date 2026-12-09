import { describe, expect, test } from "bun:test";
import {
  bothRedactors,
  nameRedactor,
  redactDeep,
  wildcardRecordsRedactor,
} from "../src/access/redact.ts";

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

describe("wildcardRecordsRedactor (spec 32.28c)", () => {
  const redact = wildcardRecordsRedactor(["k3x9q2ab", null, ""]);

  test("the record a hidden server needs, whole, with its address, says another server", () => {
    expect(
      redact(
        "web1.k3x9q2ab.apps.example.com is assigned, but it won't load until this DNS record exists: *.k3x9q2ab.apps.example.com A 198.51.100.7 (DNS only, not proxied). HTTPS starts on its own once it does.",
      ),
    ).toBe(
      "web1.k3x9q2ab.apps.example.com is assigned, but it won't load until another server has its DNS record. HTTPS starts on its own once it does.",
    );
    expect(
      redact(
        "It loads once another server has this DNS record: *.K3X9Q2AB.apps.example.com A 198.51.100.7 (DNS only, not proxied).",
      ),
    ).toBe("It loads once another server has its DNS record.");
    expect(redact("Add *.k3x9q2ab.apps.example.com at your DNS provider.")).toBe(
      "Add another server's DNS record at your DNS provider.",
    );
  });

  test("a hostname under the label, and other servers' records, stay", () => {
    expect(redact("https://web1.k3x9q2ab.apps.example.com")).toBe(
      "https://web1.k3x9q2ab.apps.example.com",
    );
    expect(redact("*.prod-1.apps.example.com A 198.51.100.8")).toBe(
      "*.prod-1.apps.example.com A 198.51.100.8",
    );
    expect(wildcardRecordsRedactor([null, " "])("*.k3x9q2ab.apps.example.com")).toBe(
      "*.k3x9q2ab.apps.example.com",
    );
  });

  test("with the names redactor after it: neither the record nor the name is left", () => {
    const both = bothRedactors(redact, nameRedactor(["Zuluserver", "198.51.100.7"]));
    expect(
      both(
        "Deploying on Zuluserver. Waiting until this DNS record exists: *.k3x9q2ab.apps.example.com A 198.51.100.7 (DNS only, not proxied).",
      ),
    ).toBe("Deploying on another server. Waiting until another server has its DNS record.");
  });
});
