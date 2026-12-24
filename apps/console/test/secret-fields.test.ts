import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Password and key fields, and the order of the sign-in page (spec 50.1, 50.2, 50.3). */

const src = resolve(import.meta.dir, "../src");
const files = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.(astro|tsx)$/.test(file))
  .map((file) => ({ file, text: readFileSync(join(src, file), "utf8") }));

describe("password and key fields", () => {
  test("a plain input for a secret stands in a .nz-secret with the eye beside it", () => {
    const bare: string[] = [];
    for (const { file, text } of files) {
      for (const match of text.matchAll(/<input\b(?:[^>"]|"[^"]*")*?type="password"/g)) {
        const before = text.slice(0, match.index);
        const opened = before.lastIndexOf('"nz-secret"');
        // The wrapper opens just before the input, and nothing closes it in between.
        if (opened === -1 || before.slice(opened).includes("</span>")) bare.push(file);
      }
    }
    expect(bare).toEqual([]);
  });

  test("the eye needs a placeholder to know the field is empty", () => {
    const missing: string[] = [];
    for (const { file, text } of files) {
      for (const match of text.matchAll(/<(?:input|Field)\b(?:[^>"{]|"[^"]*"|\{[^}]*\})*>/g)) {
        if (/type="password"/.test(match[0]) && !/placeholder=/.test(match[0])) {
          missing.push(`${file}: ${match[0].replace(/\s+/g, " ").slice(0, 80)}`);
        }
      }
    }
    // Field and SecretInput fill one in when they get none.
    const field = files.find(({ file }) => file === "components/ui/Field.astro")?.text ?? "";
    const filled = /placeholder/.test(field);
    expect(missing.filter((line) => !filled || line.includes("<input"))).toEqual([]);
  });
});

test("single sign-on stands under the password form", () => {
  const card = readFileSync(join(src, "components/auth/SignInCard.astro"), "utf8");
  const form = card.indexOf("</form>");
  expect(form).toBeGreaterThan(-1);
  expect(card.lastIndexOf("<SsoButton")).toBeGreaterThan(form);
  expect(card.indexOf("<SsoButton")).toBeGreaterThan(form);
});

test("no text box can be dragged bigger, no text has a gradient, no cursor is a question mark", () => {
  const styles = readdirSync(join(src, "styles"))
    .filter((file) => file.endsWith(".css"))
    .map((file) => readFileSync(join(src, "styles", file), "utf8"))
    .join("\n");
  expect(styles.match(/resize:\s*(?:vertical|horizontal|both)/g)).toBeNull();
  expect(styles.match(/background-clip:\s*text/g)).toBeNull();
  expect(styles.match(/cursor:\s*help/g)).toBeNull();
});
