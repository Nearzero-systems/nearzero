import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AGENT_STARTERS } from "@nearzero/shared/browser";
import { STARTER_ICONS, STARTER_NOTES } from "../src/lib/agent/starters.ts";
import {
  answerWords,
  SHOWCASE_EARLIER_SESSIONS,
  SHOWCASE_SCENES,
} from "../src/lib/auth-showcase.ts";

/**
 * The sign-in picture's Agent (spec 45.1) shows only what the real one does: each step is one of
 * its tools with that tool's own labels, read from the control plane's catalog, and the words it
 * shows are the console's.
 */

const CATALOG = resolve(import.meta.dir, "..", "..", "control", "src", "agent", "catalog");

/** Every "running → done" label pair the Agent's tools show. */
function catalogLabels(): Set<string> {
  const pairs = new Set<string>();
  for (const file of readdirSync(CATALOG).filter((name) => name.endsWith(".ts"))) {
    const source = readFileSync(resolve(CATALOG, file), "utf8");
    for (const match of source.matchAll(/label: \{ running: "([^"]+)", done: "([^"]+)" \}/g)) {
      pairs.add(`${match[1]} → ${match[2]}`);
    }
  }
  return pairs;
}

describe("the sign-in picture's Agent", () => {
  test("every step is a real tool, with the labels it shows while running and when done", () => {
    const labels = catalogLabels();
    expect(labels.size).toBeGreaterThan(40);
    for (const scene of SHOWCASE_SCENES) {
      for (const step of scene.steps)
        expect(labels.has(`${step.running} → ${step.done}`)).toBe(true);
    }
  });

  test("four requests, each with a session name, steps, an answer and two suggestions", () => {
    expect(SHOWCASE_SCENES).toHaveLength(4);
    expect(new Set(SHOWCASE_SCENES.map((scene) => scene.title)).size).toBe(4);
    for (const scene of SHOWCASE_SCENES) {
      expect(scene.ask.length).toBeGreaterThan(0);
      expect(scene.steps.length).toBeGreaterThan(2);
      expect(scene.workedSeconds).toBeGreaterThan(0);
      expect(scene.suggestions).toHaveLength(2);
      for (const step of scene.steps) expect(step.ms).toBeGreaterThan(0);
    }
    expect(SHOWCASE_EARLIER_SESSIONS.length).toBeGreaterThan(0);
  });

  test("its words: console apostrophes, no hyphen between words, only documentation addresses", () => {
    const text = SHOWCASE_SCENES.flatMap((scene) => [
      scene.ask,
      scene.title,
      scene.answer,
      ...scene.suggestions,
      ...scene.steps.map((step) => step.target),
    ]).join("\n");
    expect(text).not.toContain("’");
    expect(text).not.toMatch(/[a-z] - [a-z]|—/i);
    for (const address of text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) {
      expect(address).toMatch(/^(192\.0\.2|198\.51\.100|203\.0\.113)\./);
    }
  });

  test("an answer splits into words that keep their bold and code marks and read back whole", () => {
    const words = answerWords("The start ran `npm run serve`, so **web** is live.");
    expect(words.map((word) => word.text).join("")).toBe(
      "The start ran npm run serve, so web is live.",
    );
    expect(words.filter((word) => word.code).map((word) => word.text)).toEqual(["npm run serve"]);
    expect(words.filter((word) => word.bold).map((word) => word.text)).toEqual(["web"]);
    for (const scene of SHOWCASE_SCENES) {
      const plain = scene.answer.replaceAll("**", "").replaceAll("`", "");
      expect(
        answerWords(scene.answer)
          .map((word) => word.text)
          .join(""),
      ).toBe(plain);
    }
  });

  test("the home's starters have an icon and a note each, as the Agent home shows them", () => {
    expect(STARTER_ICONS).toHaveLength(AGENT_STARTERS.length);
    expect(STARTER_NOTES).toHaveLength(AGENT_STARTERS.length);
  });
});
