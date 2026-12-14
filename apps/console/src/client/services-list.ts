/**
 * Picking services to delete on the Services page (spec 05 5.2, 21.12). The rows show no
 * checkboxes until the page header's "Select" button turns the list into select mode: then a tap
 * anywhere on a row picks it (a visually hidden checkbox under the row keeps keyboard and screen
 * reader use), and a floating bar shows the count, "Select all", "Cancel" and "Delete N
 * services", which opens the teardown dialog for the picked ones (client/teardown.ts). "Cancel",
 * Escape or the header button again leave select mode and clear the picks.
 */

const BOXES = "[data-service-select]:not(:disabled)";

function listFor(toggle: HTMLElement): HTMLElement | null {
  const id = toggle.getAttribute("aria-controls");
  const list = id ? document.getElementById(id) : null;
  return list?.matches("[data-services-list]") ? list : null;
}

function togglesFor(list: HTMLElement): HTMLElement[] {
  if (!list.id) return [];
  return Array.from(
    document.querySelectorAll<HTMLElement>(`[data-select-toggle][aria-controls="${list.id}"]`),
  );
}

function sync(list: HTMLElement): void {
  const boxes = Array.from(list.querySelectorAll<HTMLInputElement>(BOXES));
  const picked = boxes.filter((box) => box.checked).length;
  const count = list.querySelector<HTMLElement>("[data-selected-count]");
  if (count) count.textContent = picked === 0 ? "Pick services to delete" : `${picked} selected`;
  const all = list.querySelector<HTMLButtonElement>("[data-service-select-all]");
  if (all) {
    const everything = boxes.length > 0 && picked === boxes.length;
    all.textContent = everything ? "Clear" : "Select all";
    all.disabled = boxes.length === 0;
  }
  const remove = list.querySelector<HTMLButtonElement>("[data-bulk-delete]");
  if (remove) {
    remove.disabled = picked === 0;
    const label = remove.querySelector<HTMLElement>("[data-bulk-label]");
    if (label) {
      label.textContent =
        picked === 0 ? "Delete" : `Delete ${picked} ${picked === 1 ? "service" : "services"}`;
    }
  }
}

function setSelecting(list: HTMLElement, on: boolean): void {
  list.toggleAttribute("data-selecting", on);
  const bar = list.querySelector<HTMLElement>("[data-select-bar]");
  if (bar) bar.hidden = !on;
  if (!on) {
    for (const box of list.querySelectorAll<HTMLInputElement>("[data-service-select]")) {
      box.checked = false;
    }
  }
  for (const toggle of togglesFor(list)) {
    toggle.setAttribute("aria-pressed", String(on));
    const label = toggle.querySelector<HTMLElement>("[data-select-label]");
    if (label) label.textContent = on ? "Cancel" : "Select";
  }
  sync(list);
  if (on) list.querySelector<HTMLInputElement>(BOXES)?.focus({ preventScroll: true });
}

function overlayOpen(): boolean {
  if (document.querySelector("dialog[open]")) return true;
  try {
    return document.querySelector(":popover-open") !== null;
  } catch {
    return false;
  }
}

export function initServicesList(): void {
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const toggle = target?.closest<HTMLElement>("[data-select-toggle]");
    if (toggle) {
      const list = listFor(toggle);
      if (list) setSelecting(list, !list.hasAttribute("data-selecting"));
      return;
    }
    const list = target?.closest<HTMLElement>("[data-services-list]");
    if (!list) return;
    if (target?.closest("[data-select-cancel]")) {
      setSelecting(list, false);
      togglesFor(list)[0]?.focus();
      return;
    }
    if (target?.closest("[data-service-select-all]")) {
      const boxes = Array.from(list.querySelectorAll<HTMLInputElement>(BOXES));
      const everything = boxes.length > 0 && boxes.every((box) => box.checked);
      for (const box of boxes) box.checked = !everything;
      sync(list);
    }
  });

  document.addEventListener("change", (event) => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || !box.matches("[data-service-select]")) return;
    const list = box.closest<HTMLElement>("[data-services-list]");
    if (list) sync(list);
  });

  // Escape leaves select mode, unless a dialog or menu is open and Escape is closing that.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (overlayOpen()) return;
    const list = document.querySelector<HTMLElement>("[data-services-list][data-selecting]");
    if (!list) return;
    setSelecting(list, false);
    togglesFor(list)[0]?.focus();
  });
}
