import { describe, expect, test } from "bun:test";
import type { OnboardingView } from "../src/lib/data/types.ts";
import { onboardingPath, setupPath, setupReached } from "../src/lib/next-step.ts";
import { setupSummary } from "../src/lib/setup-summary.ts";

const view = (over: Partial<OnboardingView> = {}): OnboardingView => ({
  step: "ready",
  steps: ["workspace", "email", "invite", "agent", "protect", "address", "ready"],
  suggestedWorkspaceName: null,
  done: { email: false, team: 0, agent: null, twoFactor: false, address: null },
  ...over,
});

describe("the owner's setup (spec 49.9)", () => {
  test("opens the current step and the ones before it, never one ahead", () => {
    expect(setupReached("agent", "workspace")).toBe(true);
    expect(setupReached("agent", "agent")).toBe(true);
    expect(setupReached("agent", "protect")).toBe(false);
    // An invited member has one step of their own.
    expect(setupReached("name", "workspace")).toBe(false);
  });

  test("goes to the page of the step, and to the console once it has ended", () => {
    expect(setupPath({ step: "invite" })).toBe("/onboarding/team");
    expect(setupPath({ step: null })).toBe("/");
    for (const step of view().steps) expect(onboardingPath(step)).toStartWith("/onboarding/");
  });

  test("the last page says what is set up and what was skipped", () => {
    const skipped = setupSummary(view(), "Acme");
    expect(skipped.map((item) => [item.step, item.done])).toEqual([
      ["workspace", true],
      ["email", false],
      ["invite", false],
      ["agent", false],
      ["protect", false],
      ["address", false],
    ]);
    const all = setupSummary(
      view({
        done: {
          email: true,
          team: 1,
          agent: "OpenRouter",
          twoFactor: true,
          address: "nearzero.example.com",
        },
      }),
      "Acme",
    );
    expect(all.every((item) => item.done)).toBe(true);
    expect(all.map((item) => item.detail)).toEqual([
      "Acme",
      "Invitations and alerts are sent from your address.",
      "You invited 1 person.",
      "Runs on OpenRouter.",
      "On for your account.",
      "nearzero.example.com",
    ]);
  });

  test("leaves out the steps this server doesn't have", () => {
    const items = setupSummary(view({ steps: ["workspace", "invite", "agent", "ready"] }), "Acme");
    expect(items.map((item) => item.step)).toEqual(["workspace", "invite", "agent"]);
    expect(setupSummary(view({ done: null }), "Acme")).toEqual([]);
  });
});
