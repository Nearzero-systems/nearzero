import { describe, expect, test } from "bun:test";
import { CLEANUP_CONTAINER_MESSAGES } from "@nearzero/shared";
import type { DockerCleanup } from "../src/lib/data/operations-types.ts";
import {
  cleanupDidWords,
  cleanupLastLine,
  cleanupNoteWords,
  cleanupResult,
} from "../src/lib/docker-cleanup.ts";

type Last = NonNullable<DockerCleanup["last"]>;

const AT = "2026-12-13T09:30:00.000Z";

function last(fields: Partial<Last> = {}): Last {
  return { at: AT, freedBytes: 2_100_000_000, freedText: "2.1 GB", error: null, ...fields };
}

describe("what a cleanup says (spec 32.41, 36)", () => {
  test("without containers, the words are as before", () => {
    expect(cleanupLastLine(last())).toBe("Last run 2026-12-13 09:30 UTC, freed 2.1 GB.");
    expect(cleanupResult(last())).toEqual({
      tone: "success",
      text: "Cleanup finished: freed 2.1 GB.",
    });
    expect(cleanupResult(last({ freedBytes: 0, freedText: null }))).toEqual({
      tone: "success",
      text: "Cleanup finished: nothing was left to remove.",
    });
    expect(cleanupDidWords(last({ removedContainers: null, containersNote: null }))).toBe(
      "freed 2.1 GB",
    );
    expect(cleanupNoteWords(last())).toBe("");
  });

  test("removed containers are counted, after what was freed", () => {
    const three = last({ removedContainers: 3, containersNote: null });
    expect(cleanupDidWords(three)).toBe("freed 2.1 GB and removed 3 stopped containers");
    expect(cleanupLastLine(three)).toBe(
      "Last run 2026-12-13 09:30 UTC, freed 2.1 GB and removed 3 stopped containers.",
    );
    expect(cleanupResult(three).text).toBe(
      "Cleanup finished: freed 2.1 GB and removed 3 stopped containers.",
    );
    const one = last({ freedText: null, removedContainers: 1 });
    expect(cleanupResult(one).text).toBe("Cleanup finished: removed 1 stopped container.");
    expect(cleanupDidWords(last({ freedText: null }))).toBe("freed 0 B");
  });

  test("the note says which stayed and why", () => {
    const kept = last({
      removedContainers: 1,
      containersNote: "1 stopped container stayed: scratch (it started again).",
    });
    expect(cleanupResult(kept).text).toBe(
      "Cleanup finished: freed 2.1 GB and removed 1 stopped container. 1 stopped container stayed: scratch (it started again).",
    );
    expect(cleanupLastLine(kept)).toBe(
      "Last run 2026-12-13 09:30 UTC, freed 2.1 GB and removed 1 stopped container. 1 stopped container stayed: scratch (it started again).",
    );
    const old = last({
      removedContainers: 0,
      containersNote: CLEANUP_CONTAINER_MESSAGES.oldRunner,
    });
    expect(cleanupResult(old).text).toBe(
      `Cleanup finished: freed 2.1 GB. ${CLEANUP_CONTAINER_MESSAGES.oldRunner}`,
    );
  });

  test("a failure says why, and nothing else", () => {
    const failed = last({ error: "the runner went away", removedContainers: null });
    expect(cleanupResult(failed)).toEqual({
      tone: "error",
      text: "The cleanup failed: the runner went away",
    });
    expect(cleanupLastLine(failed)).toBe(
      "Last run 2026-12-13 09:30 UTC failed: the runner went away",
    );
    expect(cleanupLastLine(null)).toBeNull();
  });
});
