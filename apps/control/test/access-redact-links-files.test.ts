import { describe, expect, test } from "bun:test";
import { provisionalTitle } from "@nearzero/shared";
import { namesRedactor, UNSEEN_WORDS } from "../src/access/redact.ts";
import { linkRedactor } from "../src/agent/links.ts";

/**
 * Spec 32.23a, "Shared Agent chats follow the viewer": a file named after something hidden shows
 * that name redacted, extension and all, and a link to something the viewer wasn't given (a
 * hostname, a page in the console) is words only, redacted like any other. Beside each hidden
 * thing stands a given one that keeps its name and its link.
 */

const HIDDEN_PROJECT = "0b0f6a52-5a4f-4c9e-9a51-6f3f0e7d2c11";
const GIVEN_PROJECT = "7c1d2e3f-4a5b-4c6d-8e7f-901a2b3c4d5e";

const names = namesRedactor(
  [
    { name: "Superblocks", stand: UNSEEN_WORDS.server },
    { name: "198.51.100.32", stand: UNSEEN_WORDS.address },
    { name: "zuluproj", stand: UNSEEN_WORDS.project },
    { name: "zuluweb", stand: UNSEEN_WORDS.service },
    { name: "shop.example.org", stand: UNSEEN_WORDS.hostname },
  ],
  ["Nolimit", "alphaproj", "alpha.example.org"],
);
const redact = linkRedactor(names, new Set([HIDDEN_PROJECT]));

describe("a file's name follows the viewer (32.23a)", () => {
  test("a hidden name before a file's extension goes; one label of a longer address stays", () => {
    expect(names("superblocks.png")).toBe("another server.png");
    expect(names("SUPERBLOCKS.tar.gz")).toBe("another server.tar.gz");
    expect(names("backup.zuluproj.sql")).toBe("backup.another project.sql");
    expect(names("198.51.100.32.log")).toBe("another server's address.log");
    expect(names("shop.example.org.txt")).toBe("another service's address.txt");
    expect(names("nolimit.png and alphaproj.log")).toBe("nolimit.png and alphaproj.log");
    // An address, not a file: the hidden name is one label of it.
    expect(names("superblocks.apps.example.com")).toBe("superblocks.apps.example.com");
    expect(names("superblocks.png.example.com")).toBe("superblocks.png.example.com");
  });

  test("a provisional title keeps an apostrophe inside a word, so the name in it is found", () => {
    const title = provisionalTitle("What's on zuluweb's page and 'alphaproj'?");
    expect(title).toBe("What's on zuluweb's page and alphaproj?");
    expect(names(title ?? "")).toBe("What's on another service's page and alphaproj?");
  });
});

describe("links follow the viewer (32.23a)", () => {
  test("a link to a hidden hostname is its words, redacted; a given one stays a link", () => {
    expect(
      redact(
        "Open [the shop](https://shop.example.org/cart) or [alpha](https://alpha.example.org/cart).",
      ),
    ).toBe("Open the shop or [alpha](https://alpha.example.org/cart).");
    expect(redact('[Shop for zuluweb](https://SHOP.example.org "Zuluweb") now')).toBe(
      "Shop for another service now",
    );
    expect(
      redact("![shot](https://shop.example.org/a.png) ![alpha](https://alpha.example.org/a.png)"),
    ).toBe("shot ![alpha](https://alpha.example.org/a.png)");
  });

  test("a bare or angled address to a hidden hostname is words the chat won't draw as a link", () => {
    expect(redact("See https://shop.example.org/help, or https://alpha.example.org/help.")).toBe(
      "See another service's address/help, or https://alpha.example.org/help.",
    );
    expect(redact("See <https://shop.example.org> and <https://alpha.example.org>")).toBe(
      "See another service's address and <https://alpha.example.org>",
    );
    expect(redact("Mail <mailto:ops@shop.example.org>")).toBe("Mail ops@another service's address");
    expect(redact("Try http://198.51.100.32:8080/ or https://superblocks.png")).toBe(
      "Try another server's address:8080/ or another server.png",
    );
  });

  test("a link to a console page of a hidden project is its words; a given project's stays", () => {
    const hidden = `/acme/dashboard/projects/${HIDDEN_PROJECT}/services`;
    const given = `/acme/dashboard/projects/${GIVEN_PROJECT}/services`;
    expect(redact(`[its services](${hidden}) and [alphaproj's](${given})`)).toBe(
      `its services and [alphaproj's](${given})`,
    );
    expect(redact(`https://nz.example.com${hidden.toUpperCase()}`)).toBe(
      `nz.example.com${hidden.toUpperCase()}`,
    );
    expect(redact(`https://nz.example.com${given}`)).toBe(`https://nz.example.com${given}`);
  });

  test("words with no link are redacted as before", () => {
    expect(redact("zuluweb runs on Superblocks; alphaproj on Nolimit.")).toBe(
      "another service runs on another server; alphaproj on Nolimit.",
    );
    expect(redact("")).toBe("");
  });
});
