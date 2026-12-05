import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
import { HIDDEN, type HiddenBeside, hiddenBeside } from "./support/hidden-beside.ts";

/**
 * Spec 32.23a: deleting an environment counts only the services the person sees, and one that
 * holds a service they weren't given is refused with one sentence that names and counts nothing.
 * Giving Mia alphaweb gives her its environment, staging, where zuluweb sits beside it.
 */

setDefaultTimeout(120_000);

let w: HiddenBeside;

beforeAll(async () => {
  w = await hiddenBeside();
}, 180_000);

afterAll(async () => {
  w?.harness.services.runners.stop();
  await w?.harness.drop();
}, 60_000);

describe("deleting an environment counts only what the person sees (32.23a)", () => {
  test("staging, which holds zuluweb, is refused for Mia without a count; the owner and Ada are told both", async () => {
    const refused = await w.mia.delete(`/environments/${w.staging}`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(ACCESS_MESSAGES.environmentHasUngiven);
    expect(refused.body.error.message).not.toMatch(/\d/);
    expect(JSON.stringify(refused.body)).not.toMatch(HIDDEN);
    // Her view of staging counts alphaweb only.
    expect((await w.mia.get(`/environments/${w.staging}`)).body.environment.serviceCount).toBe(1);
    for (const reader of [w.owner, w.ada]) {
      const told = await reader.delete(`/environments/${w.staging}`);
      expect(told.status).toBe(409);
      expect(told.body.error.message).toBe("Delete or move its 2 services first.");
    }
    const left = await w.harness.test.db
      .selectFrom("environment")
      .select("id")
      .where("id", "=", w.staging)
      .execute();
    expect(left).toHaveLength(1);
  });

  test("qa, all of it hers, is counted as it is", async () => {
    const told = await w.mia.delete(`/environments/${w.qa}`);
    expect(told.status).toBe(409);
    expect(told.body.error.message).toBe("Delete or move its 1 service first.");
  });
});
