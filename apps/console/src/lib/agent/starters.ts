import type { IconName } from "../icons.ts";

/**
 * What the Agent home shows beside each of its four starters (spec 19.2), in AGENT_STARTERS'
 * order: the icon in its blue tile and one line on what happens. The Agent home and the sign-in
 * picture (spec 45.1) both read them, so the picture always matches the real home.
 */
export const STARTER_ICONS: IconName[] = ["git", "check", "alert", "server"];

export const STARTER_NOTES = [
  "Import a repository, build it and put it online",
  "Checks the setup of every server",
  "Reads the deploy's logs and finds the cause",
  "Connect a new server over SSH",
];
