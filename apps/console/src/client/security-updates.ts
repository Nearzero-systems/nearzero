import {
  SECURITY_UPDATES_TEXT,
  type SecurityUpdatesView,
  serverIsSetUp,
} from "@nearzero/shared/browser";
import { type UpdateState, updateStates } from "../lib/server-security.ts";
import { fullLocalDate, pastTime } from "../lib/time.ts";
import { asApiError, callApi, clearErrors, showErrors } from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * A server's security updates on the server dialog's Security tab (spec 46.3): where the server
 * stands (lib/server-security.ts) with the button that helps, the switch and Check now. Update now
 * and Restart (client/server-restart.ts) each ask first in a small dialog. A check, an install or
 * a restart going is followed until it ends; an install says what it did in a toast. Opening the
 * tab on a check older than an hour checks again (46.4).
 */

const POLL_MS = 3_000;
const STALE_AFTER_MS = 3_600_000;

/** What the dialog knows of the server shown. */
export interface UpdatesContext {
  serverId: string;
  name: string;
  readiness: string;
  /** Nearzero restarts it now (46.7). */
  restarting: boolean;
  canManage: boolean;
}

interface Follow {
  serverId: string;
  view: SecurityUpdatesView | null;
  /** Why the view couldn't be read, until it is. */
  failed: string | null;
  timer: number | undefined;
  /** Check now was clicked, so a failed check says so. */
  asked: boolean;
  /** The tab already asked for a fresh check. */
  refreshed: boolean;
}

let current: Follow | null = null;

function q<T extends Element = HTMLElement>(root: ParentNode, selector: string): T | null {
  return root.querySelector<T>(selector);
}

function ago(iso: string): string {
  return pastTime(new Date(iso));
}

/** A fact's row: its words, with the exact time on hover, or no row. */
function fact(group: HTMLElement, name: string, words: string, at: string | null = null): void {
  const row = q(group, `[data-updates-${name}-row]`);
  const value = q(group, `[data-updates-${name}]`);
  if (!row || !value) return;
  row.hidden = !words;
  if (value.textContent !== words) value.textContent = words;
  value.title = at ? fullLocalDate(new Date(at)) : "";
}

/**
 * The block at the top: where the server stands, one line each. A line that is still true keeps
 * its place and its button, so nothing jumps and the focus stays.
 */
function paintStates(
  group: HTMLElement,
  context: UpdatesContext | null,
  states: readonly UpdateState[],
): void {
  const list = q(group, "[data-updates-states]");
  const template = q<HTMLTemplateElement>(group, "[data-updates-state-template]");
  if (!list || !template) return;
  const before = new Map(
    [...list.querySelectorAll<HTMLElement>("[data-state]")].map((row) => [
      row.dataset.state ?? "",
      row,
    ]),
  );
  states.forEach((state, index) => {
    const row =
      before.get(state.id) ??
      (template.content.firstElementChild?.cloneNode(true) as HTMLElement | undefined);
    if (!row) return;
    before.delete(state.id);
    row.dataset.state = state.id;
    row.dataset.tone = state.tone;
    for (const icon of row.querySelectorAll<HTMLElement>("[data-state-icon]"))
      icon.hidden = icon.dataset.stateIcon !== state.icon;
    const title = q(row, "[data-state-title]");
    if (title && title.textContent !== state.title) title.textContent = state.title;
    const detail = q(row, "[data-state-detail]");
    if (detail) {
      detail.textContent = state.detail ?? "";
      detail.hidden = !state.detail;
    }
    for (const button of row.querySelectorAll<HTMLElement>("[data-state-action]"))
      button.hidden = button.dataset.stateAction !== state.action;
    const restart = q(row, "[data-server-restart]");
    if (restart) {
      restart.dataset.serverRestart = context?.serverId ?? "";
      restart.dataset.serverName = context?.name ?? "";
    }
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
  });
  for (const gone of before.values()) gone.remove();
}

/**
 * Paints the group from the server's view; null while it loads, and with `failed` when it couldn't
 * be read: then the rest goes, since where the server stands isn't known, and Try again is there.
 */
export function renderUpdates(
  root: HTMLElement,
  view: SecurityUpdatesView | null,
  context: UpdatesContext | null,
  failed: string | null = null,
): void {
  const group = q(root, "[data-sd-updates]");
  if (!group) return;
  const setUp = context ? serverIsSetUp(context.readiness) : false;
  const check = view?.check ?? null;
  const unsupported = check?.unsupported ?? null;
  const restarting = view?.lastRestart?.state === "restarting";
  paintStates(
    group,
    context,
    updateStates({
      name: context?.name ?? "the server",
      setUp,
      ready: context?.readiness === "ready",
      canManage: Boolean(context?.canManage),
      view,
      failed,
    }),
  );

  const controls = q(group, "[data-updates-controls]");
  if (controls) controls.hidden = Boolean(unsupported) || failed !== null;
  const toggle = q<HTMLInputElement>(group, "[data-updates-switch]");
  if (toggle) {
    toggle.checked = view?.automatic ?? true;
    toggle.disabled = !view || !context?.canManage;
  }
  const description = q(group, "[data-updates-controls] [data-infotip-bubble]");
  if (description)
    description.textContent = SECURITY_UPDATES_TEXT.description(check?.system ?? null);

  const known = check && !unsupported ? check : null;
  fact(group, "others", known?.other ? SECURITY_UPDATES_TEXT.othersCount(known.other) : "");
  fact(
    group,
    "installed",
    known?.lastInstalledAt ? sentenceStart(ago(known.lastInstalledAt)) : "",
    known?.lastInstalledAt,
  );
  fact(
    group,
    "checked",
    !view || !setUp
      ? ""
      : view.checking
        ? SECURITY_UPDATES_TEXT.checking
        : check
          ? sentenceStart(ago(check.at))
          : SECURITY_UPDATES_TEXT.notChecked,
    check?.at,
  );
  const checkButton = q<HTMLButtonElement>(group, "[data-updates-check-now]");
  if (checkButton) {
    checkButton.disabled = Boolean(view?.checking) || restarting;
    if (view?.checking) checkButton.setAttribute("aria-busy", "true");
    else checkButton.removeAttribute("aria-busy");
  }

  const output = q<HTMLDetailsElement>(group, "[data-updates-output]");
  if (output) {
    const words = view?.lastRun?.output ?? "";
    output.hidden = !words;
    const log = q(output, "[data-updates-log]");
    if (log && log.textContent !== words) log.textContent = words;
  }
}

/** "just now" reads "Just now" on its own; "3 days ago" stays. */
function sentenceStart(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Asks the server for its view again, and keeps asking while a check, install or restart goes. */
function poll(root: HTMLElement, context: () => UpdatesContext | null, afterMs = POLL_MS): void {
  const follow = current;
  if (!follow) return;
  window.clearTimeout(follow.timer);
  follow.timer = window.setTimeout(async () => {
    if (current !== follow) return;
    const now = context();
    if (!now || now.serverId !== follow.serverId) return;
    try {
      const { updates } = await callApi<{ updates: SecurityUpdatesView }>(
        "GET",
        `/servers/${encodeURIComponent(follow.serverId)}/security-updates`,
      );
      if (current !== follow) return;
      show(root, updates, context);
    } catch {
      // A blip: ask again.
      poll(root, context);
    }
  }, afterMs);
}

/** Paints a new view and says what ended since the last one. */
function show(
  root: HTMLElement,
  view: SecurityUpdatesView,
  context: () => UpdatesContext | null,
): void {
  const follow = current;
  if (!follow) return;
  const before = follow.view;
  follow.view = view;
  const now = context();
  renderUpdates(root, view, now);
  const name = now?.name ?? "the server";
  if (before?.installing && !view.installing) {
    const run = view.lastRun;
    if (run?.error) {
      showToast(SECURITY_UPDATES_TEXT.runFailed(name, run.error), {
        tone: "error",
        persist: true,
      });
    } else if (run?.installed !== null && run?.installed !== undefined) {
      showToast(SECURITY_UPDATES_TEXT.installed(run.installed, name), { tone: "success" });
    }
  }
  if (before?.checking && !view.checking && follow.asked) {
    follow.asked = false;
    if (view.checkError) {
      showToast(SECURITY_UPDATES_TEXT.checkFailed(name, view.checkError.message), {
        tone: "error",
      });
    }
  }
  if (view.checking || view.installing || view.lastRestart?.state === "restarting") {
    poll(root, context);
  }
}

/** Loads the view as the dialog opens on a server, and checks again when the last is old. */
export async function loadUpdates(
  root: HTMLElement,
  serverId: string,
  context: () => UpdatesContext | null,
  options: { again?: boolean } = {},
): Promise<void> {
  stopUpdates();
  current = {
    serverId,
    view: null,
    failed: null,
    timer: undefined,
    asked: false,
    refreshed: false,
  };
  const follow = current;
  // Trying again keeps the button in place, busy, until the answer.
  if (!options.again) renderUpdates(root, null, context());
  try {
    const { updates } = await callApi<{ updates: SecurityUpdatesView }>(
      "GET",
      `/servers/${encodeURIComponent(serverId)}/security-updates`,
    );
    if (current !== follow) return;
    show(root, updates, context);
    void refreshIfOld(root, context);
  } catch (error) {
    if (current !== follow) return;
    follow.failed = asApiError(error).message;
    renderUpdates(root, null, context(), follow.failed);
  }
}

/** The tab shown on a check older than an hour (or none) checks again, once (46.4). */
async function refreshIfOld(
  root: HTMLElement,
  context: () => UpdatesContext | null,
): Promise<void> {
  const follow = current;
  const now = context();
  const view = follow?.view;
  if (!follow || !now || !view || follow.refreshed || view.checking || view.installing) return;
  if (!serverIsSetUp(now.readiness) || now.restarting) return;
  const panel = q<HTMLElement>(root, "[data-sd-panel='security']");
  if (!panel || panel.hidden || !(root as HTMLDialogElement).open) return;
  const last = view.check ? Date.parse(view.check.at) : 0;
  const failed = view.checkError ? Date.parse(view.checkError.at) : 0;
  if (Date.now() - Math.max(last, failed) < STALE_AFTER_MS) return;
  follow.refreshed = true;
  try {
    const { updates } = await callApi<{ updates: SecurityUpdatesView }>(
      "POST",
      `/servers/${encodeURIComponent(follow.serverId)}/security-updates/check`,
    );
    if (current === follow) show(root, updates, context);
  } catch {
    // The daily check still comes.
  }
}

/** The Security tab came into view. */
export function updatesTabShown(root: HTMLElement, context: () => UpdatesContext | null): void {
  void refreshIfOld(root, context);
}

/** The server's readiness, its restart or the person's rights changed: paint again. */
export function repaintUpdates(root: HTMLElement, context: () => UpdatesContext | null): void {
  const now = context();
  if (!current || !now || current.serverId !== now.serverId) return;
  renderUpdates(root, current.view, now, current.failed);
  // A restart began or ended since the view was read: read it again now.
  const known = current.view?.lastRestart?.state === "restarting";
  if (current.view && now.restarting !== known) poll(root, context, 0);
}

export function stopUpdates(): void {
  if (current) window.clearTimeout(current.timer);
  current = null;
}

/** Runs a button's request with the button busy, then paints the group as it now stands. */
async function busy(
  root: HTMLElement,
  button: HTMLButtonElement,
  context: () => UpdatesContext | null,
  work: () => Promise<void>,
): Promise<void> {
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    await work();
  } finally {
    button.removeAttribute("aria-busy");
    button.disabled = false;
    if (current?.view) renderUpdates(root, current.view, context());
  }
}

/**
 * The group's clicks: Check now, Try again and Update now, which asks first. Answers whether it
 * handled the click.
 */
export function onUpdatesClick(
  root: HTMLElement,
  target: Element,
  context: () => UpdatesContext | null,
): boolean {
  const group = target.closest<HTMLElement>("[data-sd-updates]");
  const follow = current;
  const now = context();
  if (!group || !follow || !now || now.serverId !== follow.serverId) return false;
  const id = encodeURIComponent(follow.serverId);

  const checkButton = target.closest<HTMLButtonElement>("[data-updates-check]");
  if (checkButton && !follow.view) {
    void busy(root, checkButton, context, () =>
      loadUpdates(root, follow.serverId, context, { again: true }),
    );
    return true;
  }
  if (checkButton) {
    void busy(root, checkButton, context, async () => {
      try {
        const { updates } = await callApi<{ updates: SecurityUpdatesView }>(
          "POST",
          `/servers/${id}/security-updates/check`,
        );
        if (current !== follow) return;
        follow.asked = true;
        show(root, updates, context);
      } catch (error) {
        showToast(asApiError(error).message, { tone: "error" });
      }
    });
    return true;
  }
  const open = target.closest<HTMLElement>("[data-updates-open]");
  if (open) {
    askToInstall(open, now, follow.view?.check?.waiting ?? 0);
    return true;
  }
  return false;
}

/** "Install 3 security updates on <server> now?" (components/servers/UpdateServerDialog.astro). */
function askToInstall(opener: HTMLElement, context: UpdatesContext, waiting: number): void {
  const dialog = document.querySelector<HTMLDialogElement>("#nz-server-update");
  const form = dialog?.querySelector<HTMLFormElement>("[data-server-update-form]");
  if (!dialog || !form) return;
  form.dataset.serverId = context.serverId;
  const title = dialog.querySelector(".nz-dialog-title");
  if (title) title.textContent = SECURITY_UPDATES_TEXT.confirm(waiting, context.name);
  clearErrors(form);
  openDialog(dialog, opener);
}

/** Install updates in that dialog: asks the server for it, then the tab follows it to its end. */
export async function onInstallSubmit(
  form: HTMLFormElement,
  root: HTMLElement,
  context: () => UpdatesContext | null,
): Promise<void> {
  const go = q<HTMLButtonElement>(form, "[data-updates-go]");
  const id = form.dataset.serverId ?? "";
  if (!go || go.disabled || !id) return;
  clearErrors(form);
  go.disabled = true;
  go.setAttribute("aria-busy", "true");
  try {
    const { updates } = await callApi<{ updates: SecurityUpdatesView }>(
      "POST",
      `/servers/${encodeURIComponent(id)}/security-updates/run`,
    );
    form.closest("dialog")?.close();
    if (current?.serverId === id) show(root, updates, context);
  } catch (error) {
    showErrors(form, asApiError(error));
  } finally {
    go.disabled = false;
    go.removeAttribute("aria-busy");
  }
}

/** The switch: turns automatic installs on or off for the server. Answers whether it was it. */
export function onUpdatesChange(
  root: HTMLElement,
  toggle: HTMLInputElement,
  context: () => UpdatesContext | null,
): boolean {
  if (!toggle.matches("[data-updates-switch]")) return false;
  const follow = current;
  const now = context();
  if (!follow || !now || now.serverId !== follow.serverId) return true;
  const automatic = toggle.checked;
  toggle.disabled = true;
  void callApi<{ updates: SecurityUpdatesView }>(
    "PUT",
    `/servers/${encodeURIComponent(follow.serverId)}/security-updates`,
    { automatic },
  )
    .then(({ updates }) => {
      if (current === follow) show(root, updates, context);
      showToast(
        automatic
          ? SECURITY_UPDATES_TEXT.turnedOn(now.name)
          : SECURITY_UPDATES_TEXT.turnedOff(now.name),
        { tone: "success" },
      );
    })
    .catch((error) => {
      toggle.checked = !automatic;
      toggle.disabled = false;
      showToast(asApiError(error).message, { tone: "error" });
    });
  return true;
}
