import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { toastLifetime } from "../src/client/toasts.ts";

/**
 * "Redeploy now" toasts don't go stale (spec 32.29d): the toast after saving variables, ports,
 * mounts or build settings fades like other toasts, after a while, goes away once a deploy of
 * its service starts, and its log is the deploy it started. projects.e2e.ts checks each in a
 * browser.
 */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

describe("offers to deploy (spec 32.29d)", () => {
  test("a toast with an action fades too, after 10 seconds; one that persists stays", () => {
    expect(toastLifetime({})).toBe(5000);
    const action = { label: "Redeploy now", run: () => {} };
    expect(toastLifetime({ action })).toBe(10_000);
    expect(toastLifetime({ action, persist: true })).toBeNull();
    // The slow-page toast's Retry stays until used, as before.
    const navigation = read("client/navigation.ts");
    const slow = navigation.slice(navigation.indexOf("This page is taking too long to load."));
    expect(slow.slice(0, slow.indexOf("});"))).toContain("persist: true");
  });

  test("every offer is one tagged toast, answered when a deploy of its service starts", () => {
    const deploys = read("client/deploys.ts");
    expect(deploys).toContain("tag: deployOfferTag(serviceId)");
    expect(deploys).toContain(
      'if (result.status === "started") dismissToasts(deployOfferTag(serviceId));',
    );
    // Variables, Ports, Mounts and Build settings all offer it through offerDeploy.
    expect(read("client/variables.ts")).toContain("offerDeploy(serviceId, SAVED_REDEPLOY, true)");
    const page = read("client/service-page.ts");
    expect(page).toContain("offerDeploy(serviceId, text, deployed)");
    expect(page).not.toContain("redeployAndFollow");
    // Its log is the deploy it started: the page's live panel only when it follows that one.
    expect(deploys).toContain("follows === deploymentId");
  });
});
