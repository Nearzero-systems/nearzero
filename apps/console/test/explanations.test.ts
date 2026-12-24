import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

/** Explanations are behind an ⓘ, and an action is never hidden on a phone (spec 50.15, 50.16). */
const root = new URL("../src/", import.meta.url).pathname;
const files = await Promise.all(
  [...new Glob("**/*.astro").scanSync(root)].map(
    async (path) => [path, await Bun.file(root + path).text()] as const,
  ),
);
const read = (path: string) => files.find(([name]) => name === path)?.[1] ?? "";

describe("explanations on hover (spec 50.16)", () => {
  test("a field's and a switch's hint is a tip, not a paragraph under it", () => {
    expect(read("components/ui/Switch.astro")).toContain("<InfoTip");
    expect(read("components/ui/LabelTip.astro")).toContain("<InfoTip");
    expect(read("components/ui/Field.astro")).toContain("<InfoTip");
  });

  test("no page head has a paragraph under its title", () => {
    const wordy = files
      .filter(([, text]) => /<PageHead[^>]*\bdescription=/.test(text))
      .map(([path]) => path);
    expect(wordy).toEqual([]);
    expect(read("components/ui/PageHead.astro")).toContain("<InfoTip");
  });

  test("a choice with a tip inside its label keeps its own name for screen readers", () => {
    const doubled = files.flatMap(([path, text]) =>
      (text.match(/<label\b[\s\S]*?<\/label>/g) ?? [])
        .filter((label) => label.includes("<InfoTip") && !/<input[^>]*aria-label=/.test(label))
        .map(() => path),
    );
    expect(doubled).toEqual([]);
  });

  test("no table hides its actions on a phone", () => {
    const hidden = files
      .filter(([, text]) =>
        (text.match(/class="[^"]*"/g) ?? []).some(
          (names) => names.includes("nz-col-optional") && /nz-(cell|col)-actions/.test(names),
        ),
      )
      .map(([path]) => path);
    expect(hidden).toEqual([]);
  });
});
