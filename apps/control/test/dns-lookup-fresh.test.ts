import { describe, expect, test } from "bun:test";
import { CachedChecks } from "../src/domains/dns-check.ts";
import { publicDnsLookup } from "../src/domains/settings.ts";
import { tinyDns } from "./support/tiny-dns.ts";

/**
 * Spec 32.35: a record added after the first check is seen at once. One resolver for the whole
 * process kept a "doesn't exist" answer for as long as the zone said (half an hour on
 * Cloudflare), so Add domain stayed off after the owner added the record.
 */
describe("a record added after a check that didn't find it (spec 32.35)", () => {
  test("the lookup asks again instead of keeping the answer that it didn't exist", async () => {
    const table = new Map<string, string>();
    const server = await tinyDns("example.com", table);
    try {
      const lookup = publicDnsLookup([server.address]);
      await expect(lookup.resolve4("app.example.com")).rejects.toMatchObject({
        kind: "not_found",
      });
      table.set("app.example.com", "203.0.113.10");
      expect(await lookup.resolve4("app.example.com")).toEqual(["203.0.113.10"]);
      expect(server.asked).toEqual(["app.example.com", "app.example.com"]);
    } finally {
      server.close();
    }
  });

  test("Check now turns Not found into Points here once the record is added", async () => {
    const table = new Map<string, string>();
    const server = await tinyDns("example.com", table);
    try {
      const checks = new CachedChecks(() => publicDnsLookup([server.address]));
      expect((await checks.check("app.example.com", "203.0.113.10")).status).toBe("no_record");
      table.set("app.example.com", "203.0.113.10");
      const now = await checks.check("app.example.com", "203.0.113.10", true);
      expect(now.status).toBe("points_here");
      expect(now.message).toBe("app.example.com points at this server (203.0.113.10).");
    } finally {
      server.close();
    }
  });
});
