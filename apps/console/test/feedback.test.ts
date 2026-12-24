import { describe, expect, test } from "bun:test";
import { feedbackIssue, feedbackMailto, feedbackTitle } from "../src/lib/feedback.ts";
import { DISCORD_URL, GITHUB_URL, socialLinks } from "../src/lib/routes.ts";

describe("Feedback and the menu's bottom (spec 50.18)", () => {
  test("an email carries the words and the version, with spaces email apps read as spaces", () => {
    const link = feedbackMailto("support@example.com", " Logs + tails\nare fast & clear ", "1.4.7");
    expect(link).toStartWith("mailto:support@example.com?subject=Nearzero%20feedback&body=");
    expect(link).not.toContain("+");
    const body = decodeURIComponent(link.split("&body=")[1] ?? "");
    expect(body).toBe("Logs + tails\r\nare fast & clear\r\n\r\nNearzero 1.4.7");
  });

  test("a GitHub issue is titled by the first line and holds the whole message", () => {
    const link = new URL(
      feedbackIssue(`${GITHUB_URL}/issues/new`, "Add a dark map?\nThe countries map.", "1.4.7"),
    );
    expect(link.origin + link.pathname).toBe(
      "https://github.com/Nearzero-systems/nearzero/issues/new",
    );
    expect(link.searchParams.get("title")).toBe("Add a dark map?");
    expect(link.searchParams.get("body")).toBe(
      "Add a dark map?\nThe countries map.\n\nNearzero 1.4.7",
    );
  });

  test("a long first line is cut at a word", () => {
    const title = feedbackTitle(`${"word ".repeat(30)}end`);
    expect(title).toEndWith("word…");
    expect(title.length).toBeLessThanOrEqual(71);
    expect(feedbackTitle("x".repeat(200))).toBe(`${"x".repeat(70)}…`);
  });

  test("every social icon leads to a real address; one without an address is left out", () => {
    const links = socialLinks();
    expect(links.map((link) => link.href)).toContain(DISCORD_URL);
    expect(links.map((link) => link.href)).toContain(GITHUB_URL);
    for (const link of links) expect(link.href).toStartWith("https://");
  });
});
