import { STATUS_PAGE_TEXT } from "@nearzero/shared/browser";
import { asApiError, callApi, refreshPage } from "./api.ts";
import { showToast } from "./toasts.ts";

/**
 * The status page's settings (spec 47.3): the services on it save at once. Up and down move a
 * service, Remove takes it off, a label saves when its field is left, and Add services sends the
 * ticked ones, with a search over the list. Each change sends the whole ordered list
 * (PUT /status-page/services) and reloads the page's data in place. The preview's title follows
 * the Title field as it's typed. While the page's own domain
 * waits for DNS or its certificate, the page asks again every 15 seconds.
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

let saving = false;

async function save(list: Entry[], message: string, busy?: HTMLElement): Promise<boolean> {
  if (saving) return false;
  saving = true;
  busy?.setAttribute("aria-disabled", "true");
  try {
    await callApi("PUT", "/status-page/services", { services: list });
    showToast(message, { tone: "success" });
    await refreshPage();
    return true;
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
    return false;
  } finally {
    saving = false;
    busy?.removeAttribute("aria-disabled");
  }
}

function rowOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>("[data-sp-service]") : null;
}

async function move(button: HTMLElement, direction: "up" | "down"): Promise<void> {
  const row = rowOf(button);
  if (!row || button.hasAttribute("disabled")) return;
  const list = entries();
  const at = list.findIndex((item) => item.serviceId === row.dataset.spService);
  const to = direction === "up" ? at - 1 : at + 1;
  if (at < 0 || to < 0 || to >= list.length) return;
  const [item] = list.splice(at, 1);
  if (!item) return;
  list.splice(to, 0, item);
  const id = row.dataset.spService ?? "";
  if (await save(list, STATUS_PAGE_TEXT.servicesSaved, button)) {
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
  await save(
    entries().filter((item) => item.serviceId !== id),
    STATUS_PAGE_TEXT.servicesSaved,
    button,
  );
}

async function saveLabel(input: HTMLInputElement): Promise<void> {
  const row = rowOf(input);
  if (!row) return;
  const label = input.value.trim();
  if (label === (row.dataset.spLabel ?? "")) return;
  const list = entries().map((item) =>
    item.serviceId === row.dataset.spService ? { ...item, label: label || null } : item,
  );
  if (!(await save(list, STATUS_PAGE_TEXT.labelSaved))) input.value = row.dataset.spLabel ?? "";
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
  if (await save([...entries(), ...picked], STATUS_PAGE_TEXT.servicesSaved, submit)) {
    form.closest("dialog")?.close();
  }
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
    const busy =
      document.querySelector("dialog[open]") !== null ||
      (document.activeElement instanceof HTMLInputElement &&
        root()?.contains(document.activeElement) === true);
    if ((answer.domain?.state ?? null) !== shown && !busy) {
      await refreshPage();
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
    await refreshPage();
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

export function initStatusPageSettings(): void {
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
  document.addEventListener(
    "blur",
    (event) => {
      const input = event.target;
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
  document.addEventListener("astro:page-load", onPage);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && watched()) void askAgain();
  });
  if (document.readyState !== "loading") onPage();
  else document.addEventListener("DOMContentLoaded", onPage);
}
