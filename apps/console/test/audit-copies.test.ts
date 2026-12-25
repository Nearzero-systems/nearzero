import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AUDIT_COPY_MESSAGES,
  auditCopyFolder,
  auditCopyFolderProblem,
  auditCopyHeader,
  auditCopyHeaderProblem,
  auditCopyNameProblem,
  auditCopyUrlProblem,
} from "@nearzero/shared/browser";
import { copiesNeedALook, copyFill, copyState, eventsText } from "../src/lib/audit-copies.ts";
import type { AuditCopyView } from "../src/lib/data/operations-types.ts";

const copy = (over: Partial<AuditCopyView> = {}): AuditCopyView => ({
  id: "0b0f4c9e-6c0e-4a39-9d55-1f2f8f3a7c10",
  kind: "webhook",
  name: "Splunk",
  destination: null,
  folder: null,
  url: "https://logs.example.com/nearzero",
  hasHeader: false,
  where: "logs.example.com",
  eventsSent: 0,
  lastSentAt: null,
  error: null,
  createdAt: "2026-12-26T09:00:00.000Z",
  ...over,
});

describe("copies of the audit log (spec 52.4)", () => {
  test("how a copy stands, in words", () => {
    expect(copyState(copy())).toEqual({ kind: "waiting", text: "Waiting for the first send" });
    expect(copyState(copy({ lastSentAt: "2026-12-26T10:00:00.000Z", eventsSent: 1234 }))).toEqual({
      kind: "sent",
      text: "Last sent",
      at: "2026-12-26T10:00:00.000Z",
      sent: "1,234 events so far",
    });
    expect(copyState(copy({ lastSentAt: "2026-12-26T10:00:00.000Z", eventsSent: 1 })).kind).toBe(
      "sent",
    );
    // A failure is what the row says, whatever was sent before it.
    expect(
      copyState(
        copy({
          lastSentAt: "2026-12-26T10:00:00.000Z",
          eventsSent: 40,
          error: { message: "logs.example.com answered 503.", since: "2026-12-26T10:05:00.000Z" },
        }),
      ),
    ).toEqual({
      kind: "failing",
      text: "Failing since",
      at: "2026-12-26T10:05:00.000Z",
      reason: "logs.example.com answered 503.",
    });
    expect([eventsText(0), eventsText(1), eventsText(100000)]).toEqual([
      "0 events",
      "1 event",
      "100,000 events",
    ]);
  });

  test("the section opens by itself only when a copy is failing", () => {
    expect(copiesNeedALook([])).toBe(false);
    expect(copiesNeedALook([copy(), copy({ lastSentAt: "2026-12-26T10:00:00.000Z" })])).toBe(false);
    expect(
      copiesNeedALook([
        copy(),
        copy({ error: { message: "x", since: "2026-12-26T10:05:00.000Z" } }),
      ]),
    ).toBe(true);
  });

  test("Edit opens with the copy's own values and never a header", () => {
    expect(JSON.parse(copyFill(copy({ hasHeader: true })))).toEqual({
      id: "0b0f4c9e-6c0e-4a39-9d55-1f2f8f3a7c10",
      kind: "webhook",
      name: "Splunk",
      destinationId: "",
      folder: "audit-log",
      url: "https://logs.example.com/nearzero",
      header: "",
      hasHeader: true,
    });
    const stored = copy({
      kind: "storage",
      url: null,
      destination: { id: "d1", name: "Offsite", bucket: "acme", providerLabel: "Cloudflare R2" },
      // The top of the bucket stays the top of the bucket.
      folder: "",
    });
    expect(JSON.parse(copyFill(stored))).toMatchObject({
      destinationId: "d1",
      folder: "",
      url: "",
    });
  });

  test("the rules the dialog and the server share", () => {
    expect(auditCopyNameProblem("  ")).toBe("Enter a name for this copy.");
    expect(auditCopyNameProblem("Security archive")).toBeNull();
    expect(auditCopyFolder(" /logs/nearzero/ ")).toBe("logs/nearzero");
    expect([
      auditCopyFolderProblem(""),
      auditCopyFolderProblem("audit-log"),
      auditCopyFolderProblem("team_a/audit.log/2026"),
    ]).toEqual([null, null, null]);
    for (const bad of ["../up", "a//b", "a b", "a/./b", "x".repeat(201), "a\\b", "a?b"]) {
      expect([bad, auditCopyFolderProblem(bad) !== null]).toEqual([bad, true]);
    }
    expect(auditCopyUrlProblem("https://logs.example.com/in?source=nearzero")).toBeNull();
    expect(auditCopyUrlProblem("http://logs.example.com/in")).toBe(
      "The address starts with https://.",
    );
    expect(auditCopyUrlProblem("https://maya:secret@logs.example.com/")).toBe(
      "Put a token in the extra header, not in the address.",
    );
    expect(auditCopyUrlProblem("https://logs.example.com/#top")).toBe(
      "Leave the # part off the address.",
    );
    expect(auditCopyUrlProblem("logs.example.com")).toContain("full URL");
    expect(auditCopyHeader("Authorization:  Bearer abc123 ")).toEqual({
      name: "Authorization",
      value: "Bearer abc123",
    });
    expect(auditCopyHeaderProblem("")).toBeNull();
    expect(auditCopyHeaderProblem("DD-API-KEY: 0a1b2c3d")).toBeNull();
    expect(auditCopyHeaderProblem("Authorization: a\r\nX-Other: b")).not.toBeNull();
    for (const own of ["Host: a", "Content-Type: a", "X-Nearzero-Signature: a", "user-agent: a"]) {
      expect([own, auditCopyHeaderProblem(own)?.startsWith("Nearzero sets")]).toEqual([own, true]);
    }
  });

  test("the words follow the console's rules", () => {
    const words = [
      ...Object.values(AUDIT_COPY_MESSAGES),
      readFileSync(new URL("../src/components/audit/AuditCopies.astro", import.meta.url), "utf8"),
      readFileSync(
        new URL("../src/components/audit/AuditCopyDialogs.astro", import.meta.url),
        "utf8",
      ),
    ].join("\n");
    // Straight apostrophes, and never these words (spec 50, 51).
    expect(words).not.toMatch(/[\u2018\u2019\u201c\u201d]/);
    expect(words).not.toMatch(/source code|platform domain/i);
    // Nothing is sent to Nearzero, and the page says so.
    expect(AUDIT_COPY_MESSAGES.info).toContain("Nothing is sent to Nearzero.");
  });
});
