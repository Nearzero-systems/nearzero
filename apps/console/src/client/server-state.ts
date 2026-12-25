import {
  RUNNER_UPDATE_MESSAGES,
  restartProblem,
  SERVER_RESTART_TEXT,
} from "@nearzero/shared/browser";
import type { ServerRecord } from "../lib/data/operations-types.ts";
import {
  isRestarting,
  isSettling,
  mayHaveStoppedReporting,
  runnerUpdateOpen,
  serverCardModel,
} from "../lib/servers.ts";
import { asApiError, callApi } from "./api.ts";
import { dropPrefetched } from "./prefetch.ts";
import { showToast } from "./toasts.ts";

/**
 * One live state per server in the browser (spec 32.1): every place on the page that shows a
 * server paints itself from the newest view of it. The server dialog feeds it from its event
 * stream (the same events that drive its header and Setup tab), so when setup finishes the
 * dialog, the Servers list's card and its menu say Ready together, with no reload.
 *
 * - `publishServer(view)` keeps the view, repaints the server's cards, drops prefetched pages
 *   (they were rendered before the change) and fires `nz:server-state` { server, before } on
 *   `document` for anything else that shows it.
 * - While a server on the page is still setting up and no stream follows it (its dialog was
 *   closed), the page asks for it every few seconds until it settles, however long that takes
 *   (spec 32.23c). Once its run is old enough to have stopped reporting, the page also reads its
 *   setup view now and then, which ends a run that did ("Setup stopped reporting."), so the card
 *   turns Failed and offers Run setup again.
 * - `watchSetup(id)`: a setup was just started from this page (its dialog may already be closed):
 *   the page reads the server now, so its card says Setting up and is watched from there.
 * - A server whose runner update waits or runs (spec 32.25) is watched the same way, so its card
 *   and Overview say "Updating the runner to …" and then how it ended. `updateRunner(id)` is
 *   Update runner, from the card's menu and the Overview.
 * - A server Nearzero restarts (spec 46.7) is watched too: its card says Restarting until its
 *   services run again, and a toast says how it went. `watchRestart(id)` starts that.
 */

export type ServerView = ServerRecord;

const views = new Map<string, ServerView>();
/** Servers a dialog's event stream follows right now: no need to ask for them. */
const followed = new Set<string>();
const WATCH_MS = 5_000;
/** How often a setup that may have stopped reporting has its setup view read. */
const SETUP_LOOK_MS = 30_000;
/** When the page last read each server's setup view. */
const setupLookedAt = new Map<string, number>();
let watchTimer = 0;

export function latestServer(id: string): ServerView | null {
  return views.get(id) ?? cardServer(id);
}

function cards(id: string): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(`[data-server-card="${CSS.escape(id)}"]`),
  );
}

/** The view a card was rendered with (its data-server attribute). */
function cardServer(id: string): ServerView | null {
  const card = cards(id)[0];
  try {
    return card?.dataset.server ? (JSON.parse(card.dataset.server) as ServerView) : null;
  } catch {
    return null;
  }
}

/** Repaints a card on the Servers page from a view (components/servers/ServerCard.astro). */
export function paintServerCard(card: HTMLElement, server: ServerView): void {
  const model = serverCardModel(server);
  card.dataset.server = JSON.stringify(server);
  card.dataset.readiness = server.readiness;
  const badge = card.querySelector<HTMLElement>("[data-server-badge]");
  if (badge) {
    badge.textContent = model.label;
    badge.dataset.status = model.tone;
  }
  const name = card.querySelector<HTMLElement>("[data-server-title]");
  if (name) {
    name.textContent = server.name;
    name.title = model.title;
  }
  const meta = card.querySelector<HTMLElement>("[data-server-meta]");
  if (meta) meta.textContent = model.meta;
  const error = card.querySelector<HTMLElement>("[data-server-error]");
  if (error) {
    error.textContent = model.error ?? "";
    error.hidden = !model.error;
  }
  const runnerLine = card.querySelector<HTMLElement>("[data-server-runner-line]");
  if (runnerLine) {
    runnerLine.textContent = model.runnerUpdate?.text ?? "";
    runnerLine.hidden = !model.runnerUpdate;
    runnerLine.dataset.tone = model.runnerUpdate?.tone ?? "";
    runnerLine.classList.toggle("nz-danger-text", model.runnerUpdate?.tone === "fail");
    runnerLine.classList.toggle("nz-dim", model.runnerUpdate?.tone !== "fail");
  }
  // Who may restart it has the button in place of "Restart needed" (spec 46.7).
  const restart = card.querySelector<HTMLElement>("[data-server-restart]");
  if (restart) {
    restart.hidden = !model.offerRestart;
    restart.dataset.serverName = server.name;
  }
  const security = card.querySelector<HTMLElement>("[data-server-security]");
  if (security) {
    security.textContent = model.security ?? "";
    security.hidden = !model.security || (restart !== null && model.offerRestart);
    security.classList.toggle("nz-danger-text", model.securityTone === "fail");
  }
  // The menu: View always; Run setup again while it isn't ready, for who may set it up.
  for (const item of document.querySelectorAll<HTMLElement>(
    `[data-server-setup="${CSS.escape(server.id)}"]`,
  )) {
    item.hidden = !model.offerSetup;
  }
  // Update runner while the runner is older and no update runs (spec 32.25).
  for (const item of document.querySelectorAll<HTMLElement>(
    `[data-server-runner-update="${CSS.escape(server.id)}"]`,
  )) {
    item.hidden = !model.offerRunnerUpdate;
  }
}

function sameView(a: ServerView | undefined | null, b: ServerView): boolean {
  return Boolean(a) && JSON.stringify(a) === JSON.stringify(b);
}

export function publishServer(server: ServerView): void {
  const before = views.get(server.id) ?? cardServer(server.id) ?? undefined;
  views.set(server.id, server);
  for (const card of cards(server.id)) paintServerCard(card, server);
  if (isRestarting(before) && !isRestarting(server)) sayRestartEnded(server);
  if (!sameView(before, server)) {
    // Pages fetched before this change would show the old state (spec 21.7).
    dropPrefetched();
    document.dispatchEvent(
      new CustomEvent("nz:server-state", { detail: { server, before: before ?? null } }),
    );
  }
  scheduleWatch();
}

/** How a restart this page followed went (spec 46.7): good news passes by, the rest stays. */
function sayRestartEnded(server: ServerView): void {
  const last = server.lastRestart;
  if (!last) return;
  const problem =
    restartProblem(server.name, last) ??
    (last.error ? SERVER_RESTART_TEXT.failed(server.name, last.error) : null);
  if (problem) showToast(problem, { tone: "error", persist: true });
  else showToast(SERVER_RESTART_TEXT.done(server.name, last.services), { tone: "success" });
}

/** A dialog's stream follows this server: the page doesn't need to ask for it. */
export function followServer(id: string, following: boolean): void {
  if (following) followed.add(id);
  else followed.delete(id);
  scheduleWatch();
}

/** Servers on the page still on their way somewhere that nothing follows, with no time limit. */
function watched(): string[] {
  const ids = new Set<string>();
  for (const card of document.querySelectorAll<HTMLElement>("[data-server-card]")) {
    const id = card.dataset.serverCard ?? "";
    const readiness = views.get(id)?.readiness ?? card.dataset.readiness ?? "";
    const view = views.get(id) ?? cardServer(id);
    const moving = isSettling(readiness) || runnerUpdateOpen(view?.runner) || isRestarting(view);
    if (id && !followed.has(id) && moving) {
      ids.add(id);
    }
  }
  return [...ids];
}

/** Reads a server and publishes it; a server deleted or out of reach meanwhile is skipped. */
async function look(id: string): Promise<void> {
  const path = `/servers/${encodeURIComponent(id)}`;
  const known = latestServer(id);
  const now = Date.now();
  if (
    known &&
    mayHaveStoppedReporting(known, now) &&
    now - (setupLookedAt.get(id) ?? 0) >= SETUP_LOOK_MS
  ) {
    setupLookedAt.set(id, now);
    // Reading the setup view ends a run that stopped reporting (spec 32.23c).
    await callApi("GET", `${path}/setup`).catch(() => null);
  }
  try {
    const answer = await callApi<{ server: ServerView }>("GET", path);
    // The card may have left the page meanwhile; publishing then only keeps the view.
    publishServer(answer.server);
  } catch {
    // The next look tries again, or stops when the card goes.
  }
}

function scheduleWatch(): void {
  if (watchTimer || watched().length === 0) return;
  watchTimer = window.setTimeout(async () => {
    watchTimer = 0;
    await Promise.all(watched().map(look));
    scheduleWatch();
  }, WATCH_MS);
}

/**
 * A setup was just started from this page (spec 32.23c): reads the server at once, so its card
 * says Setting up and the page watches it until it settles, even when no dialog follows it.
 */
export async function watchSetup(id: string): Promise<void> {
  if (followed.has(id)) return;
  await look(id);
  scheduleWatch();
}

/**
 * A restart was just asked for (spec 46.7): the server says so at once, as the answer has it, and
 * the page follows it until it is over. So one that ends before the first look is still told.
 */
export async function watchRestart(
  id: string,
  lastRestart: ServerView["lastRestart"],
): Promise<void> {
  const known = latestServer(id);
  if (known && lastRestart) publishServer({ ...known, lastRestart });
  await look(id);
  scheduleWatch();
}

/**
 * Update runner (spec 32.25): updates the server's runner now, or tries a failed update again,
 * then reads the server so its card and Overview say "Updating the runner to …".
 */
export async function updateRunner(id: string): Promise<boolean> {
  try {
    await callApi("POST", `/servers/${encodeURIComponent(id)}/runner/update`);
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
    return false;
  }
  showToast(RUNNER_UPDATE_MESSAGES.started, { tone: "success" });
  await look(id);
  scheduleWatch();
  return true;
}

/** Starts watching whatever the new page shows (call on every page load). */
export function watchServersOnPage(): void {
  views.clear();
  setupLookedAt.clear();
  scheduleWatch();
}
