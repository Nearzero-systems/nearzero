import {
  restartProblem,
  SECURITY_UPDATES_TEXT,
  SERVER_RESTART_TEXT,
  type SecurityUpdatesView,
  type ServerRestartView,
  serverIsSetUp,
} from "@nearzero/shared/browser";
import { pastTime } from "../lib/time.ts";
import { asApiError, callApi } from "./api.ts";
import { showToast } from "./toasts.ts";

/**
 * A server's security updates on the server dialog's Security tab (spec 46.3): the switch, where
 * the server stands (up to date, updates waiting, a restart needed or going), Check now, and Update
 * now, which asks first. Restart opens its own dialog (client/server-restart.ts). A check or an install going is followed until it ends; an install says what
 * it did in a toast. Opening the tab on a check older than an hour checks again (46.4).
 */

const POLL_MS = 3_000;
const STALE_AFTER_MS = 3_600_000;
const PACKAGES_SHOWN = 6;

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

function line(words: string, tone: "plain" | "dim" | "warn" | "danger" = "plain"): HTMLElement {
  const p = document.createElement("p");
  p.className = "nz-small";
  if (tone === "dim") p.classList.add("nz-dim");
  if (tone === "danger") p.classList.add("nz-danger-text");
  if (tone === "warn") p.classList.add("nz-sd-updates-warn");
  p.textContent = words;
  return p;
}

function ago(iso: string): string {
  return pastTime(new Date(iso));
}

function packagesLine(names: string[], total: number): string {
  const shown = names.slice(0, PACKAGES_SHOWN);
  const more = total - shown.length;
  return more > 0 ? `${shown.join(", ")} ${SECURITY_UPDATES_TEXT.andMore(more)}` : shown.join(", ");
}

/**
 * Paints the group from the server's view; null while it loads, and with `failed` when it couldn't
 * be read: then the switch goes, since what it stands at isn't known, and Try again takes its place.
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

  const lines: HTMLElement[] = [];
  if (view && !check && !setUp) lines.push(line(SECURITY_UPDATES_TEXT.notSetUpLine, "dim"));
  if (unsupported) lines.push(line(unsupported, "dim"));
  else if (check) {
    if (check.waiting === 0) lines.push(line(SECURITY_UPDATES_TEXT.upToDate));
    else {
      lines.push(line(SECURITY_UPDATES_TEXT.waiting(check.waiting), "warn"));
      if (check.waitingPackages.length > 0)
        lines.push(line(packagesLine(check.waitingPackages, check.waiting), "dim"));
    }
    if (check.other > 0) lines.push(line(SECURITY_UPDATES_TEXT.others(check.other), "dim"));
    if (check.lastInstalledAt)
      lines.push(line(SECURITY_UPDATES_TEXT.lastInstalled(ago(check.lastInstalledAt)), "dim"));
  }
  const name = context?.name ?? "the server";
  if (failed !== null) lines.push(line(SECURITY_UPDATES_TEXT.loadFailed(name, failed), "danger"));
  if (view?.checkError && !view.checking)
    lines.push(line(SECURITY_UPDATES_TEXT.checkFailed(name, view.checkError.message), "danger"));
  const run = view?.lastRun;
  if (run?.error && run.finishedAt && !view?.installing)
    lines.push(line(SECURITY_UPDATES_TEXT.runFailed(name, run.error), "danger"));
  const last = view?.lastRestart ?? null;
  const restarting = last?.state === "restarting";
  const wentWrong =
    restartProblem(name, last) ?? (last?.error ? SERVER_RESTART_TEXT.failed(name, last.error) : "");
  if (wentWrong) lines.push(line(wentWrong, "danger"));
  q(group, "[data-updates-lines]")?.replaceChildren(...lines);
  renderRestart(group, context, last, check?.restart ?? false);

  const checked = q(group, "[data-updates-checked]");
  if (checked) {
    checked.textContent = !view
      ? ""
      : view.checking
        ? SECURITY_UPDATES_TEXT.checking
        : check
          ? SECURITY_UPDATES_TEXT.checked(ago(check.at))
          : setUp
            ? SECURITY_UPDATES_TEXT.notChecked
            : "";
  }
  const checkButton = q<HTMLButtonElement>(group, "[data-updates-check]");
  if (checkButton) {
    checkButton.hidden = failed === null && (!view || !setUp);
    checkButton.disabled = Boolean(view?.checking) || restarting;
    checkButton.textContent = view?.checking
      ? SECURITY_UPDATES_TEXT.checking
      : failed !== null
        ? SECURITY_UPDATES_TEXT.tryAgain
        : SECURITY_UPDATES_TEXT.checkNow;
    if (view?.checking) checkButton.setAttribute("aria-busy", "true");
    else checkButton.removeAttribute("aria-busy");
  }

  const installing = Boolean(view?.installing);
  const offer =
    Boolean(context?.canManage) &&
    setUp &&
    !unsupported &&
    !restarting &&
    (installing || (check?.waiting ?? 0) > 0);
  const updateButton = q<HTMLButtonElement>(group, "[data-updates-open]");
  if (updateButton) {
    updateButton.hidden = !offer;
    updateButton.disabled = installing;
    updateButton.textContent = installing
      ? SECURITY_UPDATES_TEXT.installing
      : SECURITY_UPDATES_TEXT.updateNow;
    if (installing) updateButton.setAttribute("aria-busy", "true");
    else updateButton.removeAttribute("aria-busy");
  }
  const confirm = q(group, "[data-updates-confirm]");
  if (confirm && (!offer || installing)) confirm.hidden = true;
  const heading = q(group, "[data-updates-confirm-heading]");
  if (heading) heading.textContent = SECURITY_UPDATES_TEXT.confirm(check?.waiting ?? 0, name);

  const output = q<HTMLDetailsElement>(group, "[data-updates-output]");
  if (output) {
    const words = run?.output ?? "";
    output.hidden = !words;
    const log = q(output, "[data-updates-log]");
    if (log && log.textContent !== words) log.textContent = words;
  }
}

/** A restart needed, with its button for who may restart it, or how one goes (46.7). */
function renderRestart(
  group: HTMLElement,
  context: UpdatesContext | null,
  last: ServerRestartView | null,
  needed: boolean,
): void {
  const row = q(group, "[data-updates-restart]");
  const words = q(group, "[data-updates-restart-line]");
  const button = q<HTMLButtonElement>(group, "[data-updates-restart-open]");
  if (!row || !words || !button) return;
  const restarting = last?.state === "restarting";
  row.hidden = !restarting && !needed;
  const say = restarting
    ? SERVER_RESTART_TEXT.step(context?.name ?? "the server", last.step)
    : SECURITY_UPDATES_TEXT.restartNeeded;
  if (words.textContent !== say) words.textContent = say;
  words.classList.toggle("nz-sd-updates-warn", !restarting);
  button.hidden = restarting || !context?.canManage || context.readiness !== "ready";
  button.dataset.serverRestart = context?.serverId ?? "";
  button.dataset.serverName = context?.name ?? "";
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
 * The group's clicks: Check now, Update now (which asks first), Cancel and Install updates.
 * Answers whether it handled the click.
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
  const confirm = q(group, "[data-updates-confirm]");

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
  if (target.closest("[data-updates-open]") && confirm) {
    confirm.hidden = false;
    confirm.scrollIntoView({ block: "nearest" });
    q<HTMLButtonElement>(confirm, "[data-updates-go]")?.focus();
    return true;
  }
  if (target.closest("[data-updates-cancel]") && confirm) {
    confirm.hidden = true;
    q<HTMLButtonElement>(group, "[data-updates-open]")?.focus();
    return true;
  }
  const go = target.closest<HTMLButtonElement>("[data-updates-go]");
  if (go && confirm) {
    void busy(root, go, context, async () => {
      try {
        const { updates } = await callApi<{ updates: SecurityUpdatesView }>(
          "POST",
          `/servers/${id}/security-updates/run`,
        );
        confirm.hidden = true;
        if (current !== follow) return;
        show(root, updates, context);
      } catch (error) {
        showToast(asApiError(error).message, { tone: "error", persist: true });
      }
    });
    return true;
  }
  return false;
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
