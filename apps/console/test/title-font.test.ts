import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// Spec 50.17: every title is in the landing's font, in every theme.
const SRC = resolve(import.meta.dir, "..", "src");
const css = Object.fromEntries(
  readdirSync(resolve(SRC, "styles"))
    .filter((name) => name.endsWith(".css"))
    .map((name) => [name, readFileSync(resolve(SRC, "styles", name), "utf8")]),
);
const all = Object.values(css).join("\n");

describe("titles", () => {
  test("one title font, set once, for every theme", () => {
    expect(all.match(/--nz-font-title:[^;]+;/g)).toEqual([
      '--nz-font-title: "Bricolage Grotesque Variable", var(--nz-font-system);',
    ]);
  });

  test("the page, sign-in, status page, greeting and account titles use it", () => {
    for (const [file, selector] of [
      ["base.css", ".nz-title"],
      ["auth.css", ".nz-gate-title"],
      ["status-page.css", ".nz-statuspage-title"],
      ["agent.css", ".nz-greeting"],
      ["profile.css", ".nz-account-title"],
      ["projects.css", ".nz-newapp-title"],
      ["compose.css", ".nz-cs-title"],
    ] as const) {
      const rule = css[file]?.split(`\n  ${selector} {`)[1]?.split("}")[0] ?? "";
      expect([selector, rule]).toEqual([selector, expect.stringContaining("var(--nz-font-title)")]);
    }
  });

  test("no rule gives a page title another font", () => {
    for (const rule of all.match(/[^{}]*\.nz-title\b[^{}]*\{[^}]*\}/g) ?? [])
      expect(rule).not.toMatch(/font-family:(?! var\(--nz-font-title\))/);
  });

  test("both documents load the font, and the serif is gone", () => {
    for (const name of ["Document.astro", "StatusDocument.astro"]) {
      const text = readFileSync(resolve(SRC, "layouts", name), "utf8");
      expect(text).toContain("@fontsource-variable/bricolage-grotesque/opsz.css");
      expect(text).not.toContain("instrument-serif");
    }
  });
});
