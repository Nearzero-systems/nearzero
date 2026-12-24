import { describe, expect, test } from "bun:test";
import { auditQuery, auditSearch } from "../src/lib/audit-page.ts";

describe("the audit log's address (spec 49.7)", () => {
  test("reads its own filters, trimmed, and nothing else", () => {
    expect(
      auditQuery(new URLSearchParams("q=%20lee%20&area=people&who=&page=3&to=2026-12-24")),
    ).toEqual({ q: "lee", area: "people", to: "2026-12-24" });
    expect(auditQuery(new URLSearchParams({ q: "a".repeat(500) })).q).toHaveLength(200);
  });

  test("a link keeps the filters and adds what it needs", () => {
    const query = { q: "lee & sam", area: "people" };
    expect(new URLSearchParams(auditSearch(query, { before: "120", after: null }))).toEqual(
      new URLSearchParams({ q: "lee & sam", area: "people", before: "120" }),
    );
    expect(auditSearch({})).toBe("");
  });
});
