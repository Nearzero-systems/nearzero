import { STATUS_PAGE_TEXT } from "@nearzero/shared/browser";
import { asApiError, callApi, refreshPage } from "./api.ts";
import { showToast } from "./toasts.ts";

/**
 * The status page's settings (spec 47.3): the services on it save at once. Up and down move a
 * service, Remove takes it off, a label saves when its field is left, and Add services sends the
 * ticked ones, with a search over the list. Each change sends the whole ordered list
 * (PUT /status-page/services) with the services it was made from, so a page opened before someone
 * else's change can't undo it. Changes made quickly wait for each other, and the page's data
 * reloads in place once the last one is saved, keeping what is typed elsewhere on it. The
 * preview's title follows the Title field as it's typed. While the page's own domain waits for
 * DNS or its certificate, the page asks again every 15 seconds.
 */

const WATCH_MS = 15_000;

interface Entry {
  serviceId: string;
  label: string | null;
}

function root(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-status-settings]");
}

/** The services on the page, in their order, with each one's saved label. */
function entries(): Entry[] {
  return Array.from(root()?.querySelectorAll<HTMLElement>("[data-sp-service]") ?? []).map(
    (row) => ({
      serviceId: row.dataset.spService ?? "",
      label: row.dataset.spLabel ? row.dataset.spLabel : null,
    }),
  );
}

const REDRAW_MS = 30_000;

/** Changes run one after the other, each on the list the one before it saved. */
let queue: Promise<unknown> = Promise.resolve();
let waiting = 0;
/** The list as last saved, until the page shows it. */
let latest: Entry[] | null = null;
/** The page shows an older list than the one saved. */
let stale = false;

/** Leaving a label saves it before the click that left it lands: the page isn't redrawn until then. */
let pressed: Promise<void> | null = null;
function watchPointer(): void {
  document.addEventListener(
    "pointerdown",
    () => {
      pressed = new Promise((resolve) => {
        const done = () => {
          document.removeEventListener("pointerup", done, true);
          document.removeEventListener("pointercancel", done, true);
          // The click comes right after the pointer is up.
          window.setTimeout(() => {
            pressed = null;
            resolve();
          }, 0);
        };
        document.addEventListener("pointerup", done, true);
        document.addEventListener("pointercancel", done, true);
      });
    },
    true,
  );
}

/**
 * Saves the list with one change made to it: `edit` gets the list as it is when its turn comes,
 * and gives null when there's nothing to change any more. Resolves true once saved.
 */
function change(
  edit: (list: Entry[]) => Entry[] | null,
  message: string,
  busy?: HTMLElement,
): Promise<boolean> {
  waiting += 1;
  busy?.setAttribute("aria-disabled", "true");
  const run = queue.then(async () => {
    let saved = false;
    try {
      const current = latest ?? entries();
      const next = root() ? edit(current) : null;
      if (next) {
        await callApi("PUT", "/status-page/services", {
          services: next,
          known: current.map((item) => item.serviceId),
        });
        latest = next;
        saved = true;
        stale = true;
        showToast(message, { tone: "success" });
      }
    } catch (error) {
      const problem = asApiError(error);
      showToast(problem.message, { tone: "error" });
      // Someone else changed the list: show it as it is now.
      if (problem.code === "conflict") stale = true;
    } finally {
      busy?.removeAttribute("aria-disabled");
    }
    await pressed;
    waiting -= 1;
    if (waiting === 0 && stale) {
      stale = false;
      // A page that never comes doesn't hold up the next change: it goes on from `latest`.
      const late = new Promise<void>((resolve) => window.setTimeout(resolve, REDRAW_MS));
      if (root()) await Promise.race([refreshPage({ keepTyped: true }), late]);
    }
    return saved;
  });
  queue = run.catch(() => {});
  return run;
}

function rowOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>("[data-sp-service]") : null;
}

async function move(button: HTMLElement, direction: "up" | "down"): Promise<void> {
  const row = rowOf(button);
  if (!row || button.hasAttribute("disabled")) return;
  const id = row.dataset.spService ?? "";
  const saved = await change(
    (current) => {
      const list = [...current];
      const at = list.findIndex((item) => item.serviceId === id);
      const to = direction === "up" ? at - 1 : at + 1;
      const [item] = at < 0 || to < 0 || to >= list.length ? [] : list.splice(at, 1);
      if (!item) return null;
      list.splice(to, 0, item);
      return list;
    },
    STATUS_PAGE_TEXT.servicesSaved,
    button,
  );
  if (saved && waiting === 0) {
    // Keep the keyboard on the same button of the same service after the reload.
    const again = document.querySelector<HTMLElement>(
      `[data-sp-service="${CSS.escape(id)}"] [data-sp-move="${direction}"]`,
    );
    if (again && !again.hasAttribute("disabled")) again.focus();
    else
      document
        .querySelector<HTMLElement>(
          `[data-sp-service="${CSS.escape(id)}"] [data-sp-move]:not([disabled])`,
        )
        ?.focus();
  }
}

async function remove(button: HTMLElement): Promise<void> {
  const row = rowOf(button);
  if (!row) return;
  const id = row.dataset.spService;
  const next = row.nextElementSibling ?? row.previousElementSibling;
  const neighbour = next instanceof HTMLElement ? next.dataset.spService : undefined;
  const saved = await change(
    (list) =>
      list.some((item) => item.serviceId === id)
        ? list.filter((item) => item.serviceId !== id)
        : null,
    STATUS_PAGE_TEXT.servicesSaved,
    button,
  );
  if (!saved || waiting > 0) return;
  // The button is gone: the keyboard goes on from the next service, or from Add services.
  const after = neighbour
    ? document.querySelector<HTMLElement>(
        `[data-sp-service="${CSS.escape(neighbour)}"] [data-sp-remove]`,
      )
    : root()?.querySelector<HTMLElement>('[data-dialog-open="nz-sp-add"]');
  after?.focus({ preventScroll: true });
}

async function saveLabel(input: HTMLInputElement): Promise<void> {
  const row = rowOf(input);
  if (!row) return;
  const id = row.dataset.spService;
  const label = input.value.trim().replace(/\s+/g, " ");
  // Enter saves it, and leaving the field afterwards has nothing new to save.
  if (label === (input.dataset.spSending ?? row.dataset.spLabel ?? "")) return;
  const before = input.defaultValue;
  input.dataset.spSending = label;
  // Sent as it is now: only what is typed after this is kept as unsaved.
  input.defaultValue = input.value;
  const saved = await change(
    (list) =>
      list.map((item) => (item.serviceId === id ? { ...item, label: label || null } : item)),
    STATUS_PAGE_TEXT.labelSaved,
  );
  if (saved) return;
  if (input.dataset.spSending === label) delete input.dataset.spSending;
  if (input.value === input.defaultValue) input.value = row.dataset.spLabel ?? "";
  input.defaultValue = before;
}

// ---- Add services

function filterOptions(form: HTMLFormElement): void {
  const query =
    form.querySelector<HTMLInputElement>("[data-sp-search]")?.value.trim().toLowerCase() ?? "";
  let any = false;
  for (const group of form.querySelectorAll<HTMLElement>("[data-sp-group]")) {
    let shown = 0;
    for (const option of group.querySelectorAll<HTMLElement>("[data-sp-option]")) {
      const match = !query || (option.dataset.spOption ?? "").includes(query);
      option.hidden = !match;
      if (match) shown += 1;
    }
    group.hidden = shown === 0;
    if (shown > 0) any = true;
  }
  const none = form.querySelector<HTMLElement>("[data-sp-none]");
  if (none) none.hidden = any;
}

function updateAddButton(form: HTMLFormElement): void {
  const count = form.querySelectorAll<HTMLInputElement>("[data-sp-pick]:checked").length;
  const submit = form.querySelector<HTMLButtonElement>("[data-sp-add-submit]");
  if (!submit) return;
  submit.disabled = count === 0;
  submit.textContent = count > 1 ? `Add ${count} services` : "Add";
}

async function addServices(form: HTMLFormElement): Promise<void> {
  const picked = Array.from(form.querySelectorAll<HTMLInputElement>("[data-sp-pick]:checked")).map(
    (input) => ({ serviceId: input.value, label: null }),
  );
  if (picked.length === 0) return;
  const submit = form.querySelector<HTMLElement>("[data-sp-add-submit]") ?? undefined;
  const saved = await change(
    (list) => {
      const fresh = picked.filter(
        (item) => !list.some((other) => other.serviceId === item.serviceId),
      );
      return fresh.length > 0 ? [...list, ...fresh] : null;
    },
    STATUS_PAGE_TEXT.servicesSaved,
    submit,
  );
  if (saved) form.closest("dialog")?.close();
}

// ---- The page's own domain

let watching: number | undefined;
let asking = false;

function watched(): HTMLElement | null {
  const section = root()?.querySelector<HTMLElement>("[data-sp-domain-watch]");
  return section?.dataset.spDomainWatch ? section : null;
}

function watchDomain(): void {
  window.clearTimeout(watching);
  if (watched()) watching = window.setTimeout(askAgain, WATCH_MS);
}

async function askAgain(): Promise<void> {
  const section = watched();
  if (!section || asking || document.hidden) {
    if (section) watchDomain();
    return;
  }
  const shown = section.dataset.spDomainWatch;
  asking = true;
  try {
    const answer = await callApi<{ domain: { state: string } | null }>(
      "POST",
      "/status-page/domain/check",
    );
    if (!section.isConnected) return;
    const busy = document.querySelector("dialog[open]") !== null || waiting > 0;
    if ((answer.domain?.state ?? null) !== shown && !busy) {
      await refreshPage({ keepTyped: true });
      return;
    }
  } catch {
    // A blip: ask again next time.
  } finally {
    asking = false;
  }
  if (section.isConnected) watchDomain();
}

async function checkDomain(button: HTMLElement): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  try {
    await callApi("POST", "/status-page/domain/check");
    await refreshPage({ keepTyped: true });
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

export function initStatusPageSettings(): void {
  watchPointer();
  // The preview's title follows the Title field as it's typed, before Save.
  document.addEventListener("input", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.id !== "nz-sp-title") return;
    const title = root()?.querySelector<HTMLElement>("[data-sp-preview-title]");
    if (title) title.textContent = input.value.trim() || (title.dataset.saved ?? "");
  });
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest("[data-status-settings]")) return;
    const moveButton = target.closest<HTMLElement>("[data-sp-move]");
    if (moveButton) {
      event.preventDefault();
      void move(moveButton, moveButton.dataset.spMove === "down" ? "down" : "up");
      return;
    }
    const removeButton = target.closest<HTMLElement>("[data-sp-remove]");
    if (removeButton) {
      event.preventDefault();
      void remove(removeButton);
      return;
    }
    const check = target.closest<HTMLElement>("[data-sp-domain-check]");
    if (check) {
      event.preventDefault();
      void checkDomain(check);
    }
  });
  // The page's data reloading in place takes the field away while it is being typed in, which the
  // browser also calls leaving it: that must not save half a word.
  let redrawing = false;
  document.addEventListener("astro:before-swap", () => {
    redrawing = true;
  });
  document.addEventListener("astro:after-swap", () => {
    redrawing = false;
  });
  document.addEventListener(
    "blur",
    (event) => {
      const input = event.target;
      if (redrawing) return;
      if (input instanceof HTMLInputElement && input.matches("[data-sp-label-input]")) {
        void saveLabel(input);
      }
    },
    true,
  );
  document.addEventListener("keydown", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.matches("[data-sp-label-input]")) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void saveLabel(input);
    } else if (event.key === "Escape") {
      input.value = rowOf(input)?.dataset.spLabel ?? "";
    }
  });
  document.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const form = target.closest<HTMLFormElement>("[data-sp-add-form]");
    if (!form) return;
    if (target.matches("[data-sp-search]")) filterOptions(form);
    if (target.matches("[data-sp-pick]")) updateAddButton(form);
  });
  document.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !target.matches("[data-sp-pick]")) return;
    const form = target.closest<HTMLFormElement>("[data-sp-add-form]");
    if (form) updateAddButton(form);
  });
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-sp-add-form]")) return;
    event.preventDefault();
    void addServices(form);
  });
  const onPage = () => watchDomain();
  document.addEventListener("astro:page-load", () => {
    latest = null;
    onPage();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && watched()) void askAgain();
  });
  if (document.readyState !== "loading") onPage();
  else document.addEventListener("DOMContentLoaded", onPage);
}
