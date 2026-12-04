import { z } from "zod";

/**
 * Removing Nearzero from a server it manages (spec 32.10). A new command kind of the runner
 * protocol (runner-protocol.ts spreads it into its list), so an older runner answers it with
 * "unsupported".
 *
 * `server.uninstall` tears down what Nearzero created on the runner's server and nothing else:
 * - containers, volumes, networks and images carrying `dev.nearzero.edition=1` (apps, databases,
 *   Compose stacks, the router, a DNS server, the BuildKit builder and its cache volume);
 * - the networks of the Compose stacks it deployed, found by their project names: the projects
 *   of its labelled containers and volumes, and the stack folders in its work folder
 *   (`<work>/compose/<project>`), which only it writes;
 * - the images it recorded bringing onto the server (`<work>/pulled-images`: buildpacks' images,
 *   Compose stacks' images that weren't there before, and the router's, DNS server's and backup
 *   helpers' images it pulled) and the build cache records it recorded
 *   its builds making (`<work>/build-cache`), unless something else uses them;
 * - the host firewall rules it added for published ports (its `firewall.json` record);
 * - then, after it answered, its files and itself: the runner's service, binary, settings,
 *   credential, state and work folders, the router's folder and the builders.
 *
 * The Nearzero host's runner (in a container) refuses: the uninstaller on the host removes it.
 */

export const uninstallCommandSchemas = {
  "server.uninstall": z.object({
    /** Seconds the runner waits after answering before it stops and removes its files. */
    delaySeconds: z.number().int().min(0).max(120).default(5),
  }),
} as const;

export type UninstallCommandKind = keyof typeof uninstallCommandSchemas;

/** What `server.uninstall` answers. */
export interface ServerUninstallAnswer {
  removed: {
    containers: number;
    volumes: number;
    networks: number;
    images: number;
    buildCache: number;
    firewallRules: number;
  };
  /** What stayed, each in plain words ("the image x, which a container of yours uses"). */
  kept: string[];
  /**
   * `removing`: the runner stops and removes its files and service after answering.
   * `no_rights`: it runs as a user who can't (no root, no passwordless sudo), so they stay and
   * the uninstaller on the server removes them.
   */
  files: "removing" | "no_rights";
}
