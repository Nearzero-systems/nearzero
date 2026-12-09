import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { jsonNumber, PORT_RANGE_MESSAGE, portFieldProblem } from "../src/lib/number-fields.ts";

/**
 * A mistyped port is refused (spec 32.29d): a number field never turns text that isn't a number
 * into null, which the service port reads as "automatic", and Settings' service port is checked
 * as a port before it is sent. projects.e2e.ts types "8O80" into it in a browser.
 */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

describe("number fields (spec 32.29d)", () => {
  test("empty is null, a number is a number, and anything else is sent as typed", () => {
    expect(jsonNumber("")).toBeNull();
    expect(jsonNumber("8080")).toBe(8080);
    expect(jsonNumber("1.5")).toBe(1.5);
    expect(jsonNumber("-3")).toBe(-3);
    // The API refuses these under the field.
    expect(jsonNumber("8O80")).toBe("8O80");
    expect(jsonNumber("80a")).toBe("80a");
    expect(jsonNumber("0x50")).toBe("0x50");
    expect(jsonNumber("1e3")).toBe("1e3");
    // A number input the browser couldn't read reports an empty value: it isn't empty.
    expect(jsonNumber("", true)).toBe("");
    expect(read("client/api.ts")).toContain("jsonNumber(value, unreadable)");
  });

  test("a port is empty or a whole number from 1 to 65535", () => {
    expect(PORT_RANGE_MESSAGE).toBe("Enter a port from 1 to 65535.");
    for (const fine of ["", "  ", "1", "80", " 8080 ", "65535"])
      expect(portFieldProblem(fine)).toBeNull();
    for (const wrong of ["8O80", "80a", "0", "65536", "-1", "80.5", "8 080", "0x50"])
      expect(portFieldProblem(wrong)).toBe(PORT_RANGE_MESSAGE);
    expect(portFieldProblem("", true)).toBe(PORT_RANGE_MESSAGE);
  });

  test("Settings' service port is checked as a port before it is sent", () => {
    const settings = read("components/services/AppSettings.astro");
    const field = settings.slice(settings.indexOf('id="nz-service-port"'));
    expect(field.slice(0, field.indexOf("/>"))).toContain("data-port");
    expect(read("client/forms.ts")).toContain("portFieldProblem(value, unreadable)");
  });
});
