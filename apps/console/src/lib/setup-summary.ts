import type { OnboardingView, OwnerSetupStep } from "./data/types.ts";

/** One line of the setup's last page (spec 49.9): what is set up, or what was skipped. */
export interface SetupItem {
  step: OwnerSetupStep;
  label: string;
  detail: string;
  done: boolean;
}

/** What the owner's setup did, in the order it asked; only the steps this server has. */
export function setupSummary(view: OnboardingView, workspaceName: string): SetupItem[] {
  const done = view.done;
  if (!done) return [];
  const people = `${done.team} ${done.team === 1 ? "person" : "people"}`;
  const items: SetupItem[] = [
    { step: "workspace", label: "Workspace", detail: workspaceName, done: true },
    {
      step: "email",
      label: "Email",
      detail: done.email
        ? "Invitations and alerts are sent from your address."
        : "Off. Each invitation gives you a link to send yourself.",
      done: done.email,
    },
    {
      step: "invite",
      label: "Team",
      detail: done.team > 0 ? `You invited ${people}.` : "It's only you so far.",
      done: done.team > 0,
    },
    {
      step: "agent",
      label: "Agent",
      detail: done.agent ? `Runs on ${done.agent}.` : "Needs an AI provider's key to answer.",
      done: done.agent !== null,
    },
    {
      step: "protect",
      label: "Two-factor sign-in",
      detail: done.twoFactor
        ? "On for your account."
        : "Off. Only your password protects your account.",
      done: done.twoFactor,
    },
    {
      step: "address",
      label: "Address",
      detail: done.address ?? "The console opens at this server's IP address.",
      done: done.address !== null,
    },
  ];
  return items.filter((item) => item.step === "workspace" || view.steps.includes(item.step));
}
