import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { longestTime, parseTime, spanTransform } from "../src/lib/motion.ts";

const STYLES = resolve(import.meta.dir, "..", "src", "styles");
const motion = readFileSync(resolve(STYLES, "motion.css"), "utf8");

/** Each `transition` and `transition-property` value in a stylesheet, comments removed. */
function transitionValues(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return Array.from(text.matchAll(/transition(?:-property)?\s*:\s*([^;{}]+);/g), (m) =>
    (m[1] ?? "").replace(/\s+/g, " ").trim(),
  );
}

describe("motion helpers (spec 21.7)", () => {
  test("CSS times read in milliseconds", () => {
    expect(parseTime("0.18s")).toBe(180);
    expect(parseTime("120ms")).toBe(120);
    expect(parseTime("0s")).toBe(0);
    expect(parseTime("")).toBe(0);
  });

  test("the longest transition counts its delay, and short lists repeat", () => {
    expect(longestTime("0.1s, 0.2s", "0.1s, 0s")).toBe(200);
    expect(longestTime("0.1s", "0.1s")).toBe(200);
    expect(longestTime("0.1s, 0.14s", "0s")).toBe(140);
    expect(longestTime("0s, 0s", "0s, 0s")).toBe(0);
  });

  test("a tab's highlight is drawn from the old tab with a shift and a scale from its left edge", () => {
    expect(spanTransform({ left: 10, width: 50 }, { left: 80, width: 100 })).toBe(
      "translateX(-70px) scaleX(0.5)",
    );
    expect(spanTransform({ left: 80, width: 100 }, { left: 80, width: 100 })).toBe("none");
  });
});

describe("the motion stylesheet (spec 21.7)", () => {
  test("the spec's durations are the ones written", () => {
    for (const duration of ["200ms", "220ms", "180ms", "140ms", "100ms", "160ms", "120ms"]) {
      expect(motion).toContain(duration);
    }
    // Sidebar, sheet, menus, dialogs, toasts, expandable parts, tabs.
    expect(motion).toMatch(/\.nz-nav \{\s+transition: width 200ms ease-out;/);
    expect(motion).toMatch(/\.nz-sheet:not\(\.nz-sheet--right\)\[open\] \{[^}]*220ms/);
    expect(motion).toMatch(/\.nz-pop \{[^}]*opacity 140ms ease-out,\s+transform 140ms/);
    expect(motion).toMatch(/\.nz-dialog\[open\],\s+\.nz-sheet--right\[open\] \{[^}]*180ms/);
    expect(motion).toMatch(/\.nz-toast\[data-leaving\] \{[^}]*opacity 140ms/);
    expect(motion).toMatch(/\.nz-expand \{[^}]*height 180ms/);
    expect(motion).toMatch(/\.nz-tab-glider \{[^}]*transform 180ms/);
  });

  test("a switcher's new panel rises in over 180ms and the old one has no fade-out to overlap it (spec 32.26)", () => {
    expect(motion).toMatch(
      /\.nz-tab-panels > \[data-panel-entering\] \{\s+animation: nz-rise-in 180ms ease-out;/,
    );
    expect(motion).not.toContain("data-panel-leaving");
    const reduced = motion.slice(motion.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.nz-tab-panels > \[data-panel-entering\],[^{]*\{\s+animation: none;/);
  });

  test("nothing animates a shadow, and only the sidebar, columns and expandable parts animate size", () => {
    const allowed = new Set([
      "opacity",
      "transform",
      "scale",
      "translate",
      "color",
      "background-color",
      "border-color",
      "display",
      "overlay",
      "content-visibility",
      "none",
      "width",
      "height",
    ]);
    for (const file of readdirSync(STYLES).filter((name) => name.endsWith(".css"))) {
      const css = readFileSync(resolve(STYLES, file), "utf8");
      for (const value of transitionValues(css)) {
        expect(`${file}: ${value}`).not.toMatch(/shadow|filter/);
        if (file !== "motion.css") continue;
        for (const part of value.split(",")) {
          const property = part.trim().split(" ")[0] ?? "";
          expect(`${file}: ${property}`).toBe(`${file}: ${allowed.has(property) ? property : "?"}`);
        }
      }
    }
    // Width only on the sidebar and the secondary columns; height only on expandable parts.
    const text = motion.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of text.matchAll(/([^{}]+)\{[^{}]*transition[^:]*:[^;]*\bwidth\b[^;]*;/g)) {
      expect(match[1]?.trim()).toMatch(/^\.nz-(nav|secondary)$/);
    }
    for (const match of text.matchAll(/([^{}]+)\{[^{}]*transition[^:]*:[^;]*\bheight\b[^;]*;/g)) {
      expect(match[1]?.trim()).toMatch(/nz-expand|data-height-motion|details-content/);
    }
  });

  test("reduced motion sets every duration to 0, unlayered so it wins", () => {
    const reduced = motion.slice(motion.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/transition-duration: 0s;/);
    expect(reduced).toMatch(/animation-duration: 0s;/);
    expect(reduced).not.toContain("@layer");
    // Every motion rule above it lives in the components layer.
    const beforeReduced = motion.slice(0, motion.indexOf("@media (prefers-reduced-motion"));
    const unlayered = beforeReduced
      .replace(/@layer components \{[\s\S]*?\n\}\n/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(unlayered).not.toMatch(/transition:(?!\s*none)/);
  });
});

describe("the sidebar icons' animations (spec 32.4)", () => {
  const text = motion.replace(/\/\*[\s\S]*?\*\//g, "");
  const icons = ["agent", "projects", "deployments", "tasks", "analytics", "servers", "domains"];

  /** Each rule for one icon's parts: its animation's duration plus delay, in milliseconds. */
  function ends(icon: string): number[] {
    const found: number[] = [];
    let duration = 0;
    for (const match of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!match[1]?.includes(`.nz-nav-icon--${icon}`)) continue;
      const body = match[2] ?? "";
      // "<name> <duration> <easing> [<delay>]", as the stylesheet writes them.
      const shorthand =
        /animation:\s*var\(--nz-icon-[a-z]+, none\)\s+(\d+)ms\s+[a-z-]+(?:\s+(\d+)ms)?/.exec(body);
      if (shorthand) {
        duration = Number(shorthand[1]);
        found.push(duration + Number(shorthand[2] ?? 0));
      }
      const delay = /animation-delay:\s*(\d+)ms;/.exec(body);
      if (delay) found.push(duration + Number(delay[1]));
    }
    return found;
  }

  test("every main sidebar icon has one, 400 to 800ms in all", () => {
    for (const icon of icons) {
      const times = ends(icon);
      expect(`${icon}: ${times.length > 0}`).toBe(`${icon}: true`);
      const longest = Math.max(...times);
      expect(longest).toBeGreaterThanOrEqual(400);
      expect(longest).toBeLessThanOrEqual(800);
    }
  });

  test("they run only while the link is hovered or keyboard-focused, and never under reduced motion", () => {
    // The parts read the animation's name from the link; nothing else sets it.
    expect(text).toMatch(
      /\.nz-nav-item:hover:not\(\[data-pointer-rest\] \*\),\s+\.nz-nav-item:focus-visible:not\(\[data-quiet-focus\]\),\s+\.nz-social-link:hover:not\(\[data-pointer-rest\] \*\),\s+\.nz-social-link:focus-visible:not\(\[data-quiet-focus\]\) \{[^}]*--nz-icon-pulse: nz-icon-pulse;/,
    );
    for (const match of text.matchAll(/--nz-icon-[a-z]+:\s*nz-icon/g)) {
      expect(match.index).toBeGreaterThan(text.indexOf(".nz-nav-item:hover:not"));
      expect(match.index).toBeLessThan(text.indexOf(".nz-nav-icon {"));
    }
    for (const match of text.matchAll(/animation(?:-name)?:\s*([^;]*nz-icon[^;]*);/g)) {
      expect(match[1]).toMatch(/^var\(--nz-icon-[a-z]+, none\)/);
    }
    const reduced = motion.slice(motion.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.nz-nav-icon \* \{\s+animation: none;/);
  });
});
