import { describe, expect, test } from "bun:test";
import { fullLocalDate, messageTime } from "../src/lib/time.ts";

/** The time under a chat message and an answer (spec 35.2). */
describe("message times", () => {
  const now = new Date("2026-12-12T18:30:00Z");
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);

  test("seconds, minutes and hours for the first 23 hours", () => {
    expect(messageTime(ago(3), now)).toBe("Just now");
    expect(messageTime(ago(45), now)).toBe("45 seconds ago");
    expect(messageTime(ago(60), now)).toBe("1 minute ago");
    expect(messageTime(ago(12 * 60), now)).toBe("12 minutes ago");
    expect(messageTime(ago(3600), now)).toBe("1 hour ago");
    expect(messageTime(ago(22 * 3600 + 59 * 60), now)).toBe("22 hours ago");
  });

  test("then the time, in the person's own zone, until two days have passed", () => {
    expect(messageTime(ago(23 * 3600), now, "UTC")).toBe("Yesterday, 7:30 PM");
    // 6:30 PM in UTC is already the next day in India.
    expect(messageTime(ago(23 * 3600), now, "Asia/Kolkata")).toBe("Yesterday, 1:00 AM");
    const late = new Date("2026-12-12T23:40:00Z");
    expect(messageTime(new Date(late.getTime() - 23 * 3600 * 1000), late, "UTC")).toBe(
      "Today, 12:40 AM",
    );
    expect(messageTime(ago(30 * 3600), now, "America/New_York")).toBe("Yesterday, 7:30 AM");
  });

  test("then days, and the date after 30 days", () => {
    expect(messageTime(ago(2 * 86_400), now, "UTC")).toBe("2 days ago");
    expect(messageTime(ago(30 * 86_400), now, "UTC")).toBe("30 days ago");
    expect(messageTime(ago(45 * 86_400), now, "UTC")).toBe("Oct 28, 6:30 PM");
  });

  test("a time ahead of the page's clock reads as now", () => {
    expect(messageTime(new Date(now.getTime() + 5_000), now)).toBe("Just now");
  });

  test("the hover shows the full date with the zone", () => {
    expect(fullLocalDate(now, "UTC")).toBe("Saturday, December 12, 2026 at 6:30 PM UTC");
    expect(fullLocalDate(now, "Asia/Kolkata")).toContain("December 13, 2026 at 12:00 AM GMT+5:30");
  });
});
