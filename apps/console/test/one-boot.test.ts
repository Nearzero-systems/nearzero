import { describe, expect, test } from "bun:test";
import { bootStep, RELOAD_GUARD_MS } from "../src/lib/one-boot.ts";

const now = 1_800_000_000_000;

describe("one console script per page (spec 32.38)", () => {
  test("the page's own script starts", () => {
    expect(bootStep({ running: false, readyState: "interactive", lastReload: null, now })).toBe(
      "boot",
    );
    expect(bootStep({ running: false, readyState: "loading", lastReload: null, now })).toBe("boot");
  });

  test("a newer release's script next to a running one loads the page afresh", () => {
    expect(bootStep({ running: true, readyState: "complete", lastReload: null, now })).toBe(
      "reload",
    );
    // An older release doesn't say it's running; a script starting on a complete page still knows.
    expect(bootStep({ running: false, readyState: "complete", lastReload: null, now })).toBe(
      "reload",
    );
    // A fresh load long ago doesn't count.
    expect(
      bootStep({
        running: true,
        readyState: "complete",
        lastReload: now - RELOAD_GUARD_MS - 1,
        now,
      }),
    ).toBe("reload");
  });

  test("never loops: right after a fresh load it never starts twice, and starts if nothing runs", () => {
    const lastReload = now - 2_000;
    expect(bootStep({ running: true, readyState: "complete", lastReload, now })).toBe("skip");
    expect(bootStep({ running: false, readyState: "complete", lastReload, now })).toBe("boot");
    // A fresh load just now doesn't stop the page's own first script.
    expect(bootStep({ running: false, readyState: "interactive", lastReload, now })).toBe("boot");
  });
});
