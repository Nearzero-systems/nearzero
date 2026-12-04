import type { ServerRecord } from "../lib/data/operations-types.ts";
import { isSettling, serverCardModel } from "../lib/servers.ts";
import { callApi } from "./api.ts";
import { dropPrefetched } from "./prefetch.ts";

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
 *   closed), the page asks for it every few seconds until it settles.
 */

export type ServerView = ServerRecord;

const views = new Map<string, ServerView>();
/** Servers a dialog's event stream follows right now: no need to ask for them. */
const followed = new Set<string>();
const WATCH_MS = 5_000;
/** A setup that hasn't moved for this long is left alone (it shows as stalled when opened). */
const WATCH_FOR_MS = 20 * 60_000;
/** When each server last changed, as far as this page saw. */
const changedAt = new Map<string, number>();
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
  // The menu: View always; Run setup again while it isn't ready, for who may set it up.
  for (const item of document.querySelectorAll<HTMLElement>(
    `[data-server-setup="${CSS.escape(server.id)}"]`,
  )) {
    item.hidden = !model.offerSetup;
  }
}

function sameView(a: ServerView | undefined | null, b: ServerView): boolean {
  return Boolean(a) && JSON.stringify(a) === JSON.stringify(b);
}

export function publishServer(server: ServerView): void {
  const before = views.get(server.id) ?? cardServer(server.id) ?? undefined;
  views.set(server.id, server);
  for (const card of cards(server.id)) paintServerCard(card, server);
  if (!sameView(before, server)) {
    changedAt.set(server.id, Date.now());
    // Pages fetched before this change would show the old state (spec 21.7).
    dropPrefetched();
    document.dispatchEvent(
      new CustomEvent("nz:server-state", { detail: { server, before: before ?? null } }),
    );
  }
  scheduleWatch();
}

/** A dialog's stream follows this server: the page doesn't need to ask for it. */
export function followServer(id: string, following: boolean): void {
  if (following) followed.add(id);
  else followed.delete(id);
  scheduleWatch();
}

/** Servers on the page still on their way somewhere that nothing follows. */
function watched(): string[] {
  const ids = new Set<string>();
  for (const card of document.querySelectorAll<HTMLElement>("[data-server-card]")) {
    const id = card.dataset.serverCard ?? "";
    const readiness = views.get(id)?.readiness ?? card.dataset.readiness ?? "";
    const since = changedAt.get(id) ?? Date.now();
    if (!changedAt.has(id)) changedAt.set(id, since);
    if (id && !followed.has(id) && isSettling(readiness) && Date.now() - since < WATCH_FOR_MS)
      ids.add(id);
  }
  return [...ids];
}

function scheduleWatch(): void {
  if (watchTimer || watched().length === 0) return;
  watchTimer = window.setTimeout(async () => {
    watchTimer = 0;
    const ids = watched();
    await Promise.all(
      ids.map(async (id) => {
        try {
          const answer = await callApi<{ server: ServerView }>(
            "GET",
            `/servers/${encodeURIComponent(id)}`,
          );
          // The card may have left the page meanwhile; publishing then only keeps the view.
          publishServer(answer.server);
        } catch {
          // A server deleted or out of reach meanwhile: the next look tries again, or stops.
        }
      }),
    );
    scheduleWatch();
  }, WATCH_MS);
}

/** Starts watching whatever the new page shows (call on every page load). */
export function watchServersOnPage(): void {
  views.clear();
  changedAt.clear();
  scheduleWatch();
}
