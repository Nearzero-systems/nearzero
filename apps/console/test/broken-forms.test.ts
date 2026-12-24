import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { formText, readForm } from "../src/lib/page.ts";
import { peerOf } from "../src/lib/peer.ts";

/** A visitor who leaves while a page is on its way is not a server error (spec 50.15). */

const src = resolve(import.meta.dir, "../src");

const post = (body: BodyInit, type: string) =>
  new Request("http://127.0.0.1/sign-in", {
    method: "POST",
    headers: { "content-type": type },
    body,
  });

describe("a form that arrives broken", () => {
  test("reads as an empty form, whether it was cut off or never was one", async () => {
    const cut = post(
      '--edge\r\ncontent-disposition: form-data; name="email"\r\n\r\nmaya@exa',
      "multipart/form-data; boundary=edge",
    );
    expect([...(await readForm(cut)).keys()]).toEqual([]);
    expect([...(await readForm(post("{}", "application/json"))).keys()]).toEqual([]);
  });

  test("a whole form reads as it was sent", async () => {
    const form = await readForm(
      post("email=maya%40example.com&step=code", "application/x-www-form-urlencoded"),
    );
    expect(formText(form, "email")).toBe("maya@example.com");
    expect(formText(form, "step")).toBe("code");
  });
});

test("an address nobody can tell any more is undefined, not an error", () => {
  const gone = {
    get clientAddress(): string {
      throw new Error("ClientAddressNotAvailable");
    },
  };
  expect(peerOf(gone)).toBeUndefined();
  expect(peerOf({ clientAddress: "203.0.113.9" })).toBe("203.0.113.9");
});

test("pages read forms and addresses only through these", () => {
  const bare: string[] = [];
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!/\.(astro|ts)$/.test(file)) continue;
    const text = readFileSync(join(src, file), "utf8");
    // Log out reads its form its own safe way; the helper itself is the other place.
    if (/request\.formData\(\)(?!\.catch)/.test(text) && file !== "lib/page.ts") bare.push(file);
  }
  expect(bare).toEqual([]);
});
