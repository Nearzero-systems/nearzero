/**
 * One console script per page (spec 32.38). A release that lands while a tab is open names the
 * console script under a new address, and the next in-app page runs it next to the one already
 * running: every click handler then fires twice, so Show, the sidebar button and every other
 * toggle undo themselves. The newer copy loads the page afresh instead, once, so the new release
 * takes over cleanly.
 */

export type BootStep = "boot" | "reload" | "skip";

export interface BootSeen {
  /** A console script from this release on is already running in this tab. */
  running: boolean;
  /**
   * document.readyState as the script starts. The page's first script starts before the page is
   * complete; one that starts on a complete page came with an in-app page, next to an older
   * release's script that doesn't say it's running.
   */
  readyState: DocumentReadyState;
  /** When this tab last loaded afresh for this reason (ms since the epoch), if it has. */
  lastReload: number | null;
  now: number;
}

/** A second fresh load this soon after the last one would be a loop: don't. */
export const RELOAD_GUARD_MS = 10_000;

export function bootStep(seen: BootSeen): BootStep {
  const another = seen.running || seen.readyState === "complete";
  if (!another) return "boot";
  const justReloaded = seen.lastReload !== null && seen.now - seen.lastReload < RELOAD_GUARD_MS;
  if (!justReloaded) return "reload";
  // Never two at once; and on a complete page with nothing saying it's running, starting beats
  // a page whose buttons do nothing.
  return seen.running ? "skip" : "boot";
}
