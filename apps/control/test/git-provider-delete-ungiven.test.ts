import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ACCESS_MESSAGES } from "@nearzero/shared";
import { sql } from "kysely";
import { HIDDEN, type HiddenBeside, hiddenBeside } from "./support/hidden-beside.ts";

/**
 * Spec 32.23a: deleting a Git provider takes the Git source from every service that uses it, so
 * its delete plan counts only the services the person sees, and someone who doesn't see every
 * one may not delete it; the refusal names and counts nothing. Mia connected the provider and
 * shared it; alphaweb, given to her, and zuluweb, not given, deploy from it.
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

async function sourceOf(id: string): Promise<string | null> {
  return (
    await w.harness.test.db
      .selectFrom("service")
      .select(sql<string | null>`settings -> 'source' ->> 'providerId'`.as("providerId"))
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).providerId;
}

describe("deleting a Git provider counts only what the person sees (32.23a)", () => {
  test("Mia's provider, which zuluweb uses too, can't be deleted by her and is counted without zuluweb", async () => {
    const provider = (
      await w.harness.test.db
        .insertInto("git_provider")
        .values({
          workspace_id: w.workspaceId,
          owner_person_id: w.miaId,
          kind: "gitea",
          name: "Mia's Gitea",
          shared: true,
          status: "ready",
          settings: JSON.stringify({ baseUrl: "https://gitea.example.com" }) as never,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const source = JSON.stringify({
      type: "provider",
      providerId: provider,
      repository: "team/web",
      branch: "main",
    });
    await w.harness.test.db
      .updateTable("service")
      .set({ settings: sql<string>`jsonb_set(settings, '{source}', ${source}::jsonb)` })
      .where("id", "in", [w.alphaweb, w.zuluweb])
      .execute();

    const plan = await w.mia.get(`/git-providers/${provider}/delete-plan`);
    expect(plan.status).toBe(200);
    expect(plan.body.plan).toMatchObject({
      apps: 1,
      composeServices: 0,
      canDelete: false,
      needsUnderstood: false,
      refusal: ACCESS_MESSAGES.gitProviderUsedByUngiven,
    });
    expect(JSON.stringify(plan.body)).not.toContain("2 apps");
    expect(JSON.stringify(plan.body)).not.toMatch(HIDDEN);
    for (const path of [
      `/git-providers/${provider}`,
      `/git-providers/${provider}?understood=true`,
    ]) {
      const refused = await w.mia.delete(path);
      expect(refused.status).toBe(403);
      expect(refused.body.error.message).toBe(ACCESS_MESSAGES.gitProviderUsedByUngiven);
    }
    // zuluweb keeps its Git source, and so does alphaweb.
    expect(await sourceOf(w.zuluweb)).toBe(provider);
    expect(await sourceOf(w.alphaweb)).toBe(provider);

    // The owner and Ada see both, and are told about both.
    for (const reader of [w.owner, w.ada]) {
      const theirs = await reader.get(`/git-providers/${provider}/delete-plan`);
      expect(theirs.body.plan).toMatchObject({
        apps: 2,
        canDelete: true,
        refusal: null,
        warning:
          "2 apps and 0 compose services use this provider. They will stop deploying from Git until you pick another provider.",
      });
    }

    // Once only alphaweb uses it, Mia may delete it, and only alphaweb loses its source.
    await w.harness.test.db
      .updateTable("service")
      .set({ settings: sql<string>`settings - 'source'` })
      .where("id", "=", w.zuluweb)
      .execute();
    const mine = await w.mia.get(`/git-providers/${provider}/delete-plan`);
    expect(mine.body.plan).toMatchObject({
      apps: 1,
      canDelete: true,
      needsUnderstood: true,
      refusal: null,
    });
    const deleted = await w.mia.delete(`/git-providers/${provider}?understood=true`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.servicesWithoutSource).toBe(1);
    expect(await sourceOf(w.alphaweb)).toBeNull();
  });
});
