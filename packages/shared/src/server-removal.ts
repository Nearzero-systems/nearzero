/**
 * Deleting a server removes Nearzero from it (spec 32.28e): its runner does it (`server.uninstall`),
 * or, when the runner can't, the uninstaller of this version run over SSH; when neither can, the
 * server is still deleted and the result names the command that removes Nearzero later.
 */

/** What the person runs on a server Nearzero couldn't remove itself from. */
export const UNINSTALL_COMMAND = "curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash";

/** The delete dialog's first sentence. */
export const SERVER_DELETE_SENTENCE =
  "Nearzero removes itself from this server: its router, its files, and the firewall rules and Docker plugins setup added. Docker and anything of yours stay.";

/** The label every Nearzero control plane container carries (installer/compose.yml). */
export const CONTROL_PLANE_LABEL = "dev.nearzero.component=control";

/**
 * How removing Nearzero from the server went:
 * - `removed`: it was removed (what stayed, if anything, is in `kept`);
 * - `nothing`: Nearzero was never on it (setup never signed in, no runner ever joined);
 * - `host`: the server is the Nearzero host too, so nothing was removed from it;
 * - `unreachable`: neither its runner nor SSH reached it;
 * - `refused`: the uninstaller there stopped and said why: before removing anything (Docker
 *   stopped, Nearzero 0.1.x on it, a move from 0.1.x not finalized), or keeping Nearzero's files
 *   when some of its Docker objects wouldn't go.
 */
export type ServerRemovalOutcome = "removed" | "nothing" | "host" | "unreachable" | "refused";

export interface ServerRemovalResult {
  outcome: ServerRemovalOutcome;
  /** Who removed it: the server's runner, or the uninstaller over SSH. */
  via: "runner" | "ssh" | null;
  /** A sentence about it, when there is more to say than "Server deleted". */
  note: string | null;
  /** What was removed, each in plain words. */
  removed: string[];
  /** What stayed, each with why. */
  kept: string[];
  /** Commands that remove what stayed, run on the server. */
  commands: { what: string; command: string }[];
}

export function unreachableRemovalNote(server: string): string {
  return `Couldn't reach ${server} to remove Nearzero from it. To remove it later, run this on the server: ${UNINSTALL_COMMAND}`;
}

export function alsoHostRemovalNote(server: string): string {
  return `${server} is also the Nearzero host, so nothing was removed from it.`;
}

/** Why the uninstaller couldn't run over SSH: setup's user signed in, but has no passwordless sudo. */
export function noSudoRemovalReason(user: string): string {
  return `the user "${user}" has no passwordless sudo there, so the uninstaller couldn't run.`;
}

/** The uninstaller there refused, with its own reason (one sentence or more). */
export function refusedRemovalNote(server: string, reason: string): string {
  const said = reason.trim().replace(/[^.!?]$/, (last) => `${last}.`);
  return `Nearzero couldn't remove itself from ${server}: ${said} To remove it later, run this on the server: ${UNINSTALL_COMMAND}`;
}

export const SETUP_FIREWALLS = ["ufw", "firewalld", "iptables"] as const;
export type SetupFirewall = (typeof SETUP_FIREWALLS)[number];

/**
 * What closes 80/tcp, 443/tcp and 443/udp again in each firewall setup opens them in
 * (apps/control/src/server-setup/scripts.ts firewallScript), for servers set up before
 * 1.1.0-dev, which kept no record of whether setup added them.
 */
export const FIREWALL_CLOSE_COMMANDS: Record<SetupFirewall, string> = {
  ufw: "sudo ufw delete allow 80/tcp; sudo ufw delete allow 443/tcp; sudo ufw delete allow 443/udp",
  firewalld:
    "sudo firewall-cmd --permanent --remove-port=80/tcp --remove-port=443/tcp --remove-port=443/udp && sudo firewall-cmd --reload",
  iptables:
    "sudo iptables -D INPUT -p tcp --dport 80 -j ACCEPT; sudo iptables -D INPUT -p tcp --dport 443 -j ACCEPT; sudo iptables -D INPUT -p udp --dport 443 -j ACCEPT",
};

/** The kept line for the web ports a setup before 1.1.0-dev opened in a firewall. */
export function firewallKeptLine(firewall: SetupFirewall): string {
  return `the ${firewall} rules allowing 80/tcp, 443/tcp and 443/udp, because Nearzero can't tell whether its setup added them (it was set up before 1.1.0-dev, which kept no record)`;
}

/**
 * A server can't be deleted while setup runs there (spec 32.29b): the delete answers 409 with
 * this.
 */
export function deleteWhileSetupMessage(server: string): string {
  return `${server} is being set up. Cancel setup, or wait for it to finish, then delete it.`;
}

/** A server can't be deleted while its runner is being updated (spec 32.29b). */
export function deleteWhileRunnerUpdateMessage(server: string): string {
  return `${server}'s runner is being updated. Wait for it to finish, then delete it.`;
}

/**
 * Nothing new lands on a server being deleted (spec 32.29b): creating a service on it, moving
 * one to it, deploying to it, setting it up or updating its runner answers 409 with this.
 */
export function beingDeletedMessage(server: string): string {
  return `${server} is being deleted.`;
}
