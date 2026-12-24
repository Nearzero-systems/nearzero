/** The owner's guided setup after the first sign-in (spec 49.9), in order. "invite" is the team. */
export const OWNER_SETUP_STEPS = [
  "workspace",
  "email",
  "invite",
  "agent",
  "protect",
  "address",
  "ready",
] as const;

export type OwnerSetupStep = (typeof OWNER_SETUP_STEPS)[number];

/** Where someone's first sign-in stands: an owner's step, or an invited member's name. */
export type OnboardingStep = OwnerSetupStep | "name";
