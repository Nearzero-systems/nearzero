/**
 * Whether the primary sidebar is open or folded to its icon rail (spec 21.6, 50.19). It starts
 * folded on a project's pages, which have a menu of their own, and open everywhere else; once
 * the person opens or folds it, that choice holds on every page until they change it. Kept in a
 * cookie so the server renders it on first paint.
 */

export type NavState = "open" | "closed";
export type NavPage = "agent" | "project" | "other";

export const NAV_COOKIE = "nz_nav";
export const NAV_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;

export function parseNavState(value: unknown): NavState | null {
  return value === "open" || value === "closed" ? value : null;
}

export function resolveNavState(saved: unknown, page: NavPage): NavState {
  return parseNavState(saved) ?? (page === "project" ? "closed" : "open");
}
