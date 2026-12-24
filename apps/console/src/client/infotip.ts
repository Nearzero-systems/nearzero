/**
 * The ⓘ bubbles (components/ui/InfoTip.astro, spec 21.14). A bubble opens while the pointer rests
 * on its ⓘ or after the Tab key moved to it, and closes when both leave. Focus that a script or an
 * opening dialog puts on an ⓘ opens nothing. A tap or a click pins it open
 * (touch screens have no hover) until the next tap on the ⓘ, a tap elsewhere or Escape. One bubble
 * is open at a time. The click never reaches the row or the fold around the ⓘ, so opening details
 * doesn't also open a request drawer or fold a section.
 *
 * Bubbles are manual popovers, drawn in the top layer, and placed here: under the ⓘ, or above it
 * when the window has no room below, kept 8px inside the window's edges.
 */

const EDGE = 8;
const GAP = 6;
const OPEN_DELAY = 80;
const CLOSE_DELAY = 140;

let open: HTMLElement | null = null;
let pinned = false;
let openTimer = 0;
let closeTimer = 0;
/** Whether the last key or press was Tab: only then does focus open a bubble. */
let tabbing = false;

function partsOf(
  element: Element | null,
): { button: HTMLButtonElement; bubble: HTMLElement } | null {
  const tip = element?.closest<HTMLElement>("[data-infotip]");
  const button = tip?.querySelector<HTMLButtonElement>("[data-infotip-button]");
  const bubble = tip?.querySelector<HTMLElement>("[data-infotip-bubble]");
  return button && bubble ? { button, bubble } : null;
}

function place(button: HTMLElement, bubble: HTMLElement): void {
  const anchor = button.getBoundingClientRect();
  const width = bubble.offsetWidth;
  const height = bubble.offsetHeight;
  const room = window.innerWidth;
  const left = Math.min(
    Math.max(anchor.left + anchor.width / 2 - width / 2, EDGE),
    Math.max(room - width - EDGE, EDGE),
  );
  const below = anchor.bottom + GAP;
  const fitsBelow = below + height <= window.innerHeight - EDGE;
  const top = fitsBelow ? below : Math.max(anchor.top - GAP - height, EDGE);
  bubble.style.left = `${Math.round(left)}px`;
  bubble.style.top = `${Math.round(top)}px`;
  bubble.dataset.side = fitsBelow ? "below" : "above";
}

function show(button: HTMLButtonElement, bubble: HTMLElement): void {
  window.clearTimeout(closeTimer);
  if (open && open !== bubble) hide();
  if (!bubble.isConnected) return;
  bubble.dataset.open = "";
  if (typeof bubble.showPopover === "function" && !bubble.matches(":popover-open")) {
    try {
      bubble.showPopover();
    } catch {
      // A bubble outside the document or already shown elsewhere: the data-open style still holds.
    }
  }
  place(button, bubble);
  button.setAttribute("aria-expanded", "true");
  open = bubble;
}

function hide(): void {
  window.clearTimeout(openTimer);
  window.clearTimeout(closeTimer);
  const bubble = open;
  open = null;
  pinned = false;
  if (!bubble) return;
  delete bubble.dataset.open;
  if (typeof bubble.hidePopover === "function" && bubble.matches(":popover-open")) {
    try {
      bubble.hidePopover();
    } catch {
      // Already hidden.
    }
  }
  partsOf(bubble)?.button.setAttribute("aria-expanded", "false");
}

function hideSoon(): void {
  if (pinned) return;
  window.clearTimeout(openTimer);
  window.clearTimeout(closeTimer);
  closeTimer = window.setTimeout(hide, CLOSE_DELAY);
}

export function initInfoTips(): void {
  // Hover, with a mouse or a pen: touch opens on the tap below.
  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const target = event.target as Element | null;
    const parts = partsOf(target);
    if (!parts) return;
    // The pointer moved from the ⓘ onto its own bubble: it stays.
    if (target?.closest("[data-infotip-bubble]")) {
      window.clearTimeout(closeTimer);
      return;
    }
    if (!target?.closest("[data-infotip-button]")) return;
    window.clearTimeout(closeTimer);
    window.clearTimeout(openTimer);
    openTimer = window.setTimeout(() => show(parts.button, parts.bubble), OPEN_DELAY);
  });

  document.addEventListener("pointerout", (event) => {
    if (event.pointerType === "touch") return;
    const from = partsOf(event.target as Element | null);
    if (!from) return;
    const to = partsOf(event.relatedTarget as Element | null);
    if (to && to.bubble === from.bubble) return;
    if (document.activeElement === from.button) return;
    hideSoon();
  });

  document.addEventListener(
    "keydown",
    (event) => {
      tabbing = event.key === "Tab";
    },
    true,
  );
  document.addEventListener(
    "pointerdown",
    () => {
      tabbing = false;
    },
    true,
  );

  document.addEventListener("focusin", (event) => {
    const target = event.target as Element | null;
    if (!tabbing || !target?.matches?.("[data-infotip-button]")) return;
    const parts = partsOf(target);
    if (parts) show(parts.button, parts.bubble);
  });

  document.addEventListener("focusout", (event) => {
    const target = event.target as Element | null;
    if (!target?.matches?.("[data-infotip-button]") || pinned) return;
    hideSoon();
  });

  // A click on the ⓘ pins its bubble or unpins and closes it; nothing around it sees the click.
  // A click anywhere else closes a pinned bubble.
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target as Element | null;
      const button = target?.closest<HTMLButtonElement>("[data-infotip-button]");
      if (button) {
        event.preventDefault();
        event.stopPropagation();
        const parts = partsOf(button);
        if (!parts) return;
        if (open === parts.bubble && pinned) {
          hide();
          return;
        }
        show(parts.button, parts.bubble);
        pinned = true;
        return;
      }
      if (open && !target?.closest("[data-infotip-bubble]")) hide();
    },
    true,
  );

  // Enter and Space on the ⓘ act as the click above; they never open a row's drawer.
  document.addEventListener(
    "keydown",
    (event) => {
      const target = event.target as Element | null;
      if (event.key === "Escape" && open) {
        const button = partsOf(open)?.button;
        hide();
        if (button && target?.closest("[data-infotip]")) button.focus({ preventScroll: true });
        return;
      }
      if (
        (event.key === "Enter" || event.key === " ") &&
        target?.matches?.("[data-infotip-button]")
      ) {
        event.stopPropagation();
      }
    },
    true,
  );

  // The page scrolls under a bubble: a pinned one follows its ⓘ and closes when that leaves the
  // window, a hovered one closes (the pointer has left it). A resize closes either.
  let frame = 0;
  window.addEventListener(
    "scroll",
    () => {
      if (!open) return;
      if (!pinned) {
        hide();
        return;
      }
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const parts = open ? partsOf(open) : null;
        if (!parts) return;
        const { top, bottom } = parts.button.getBoundingClientRect();
        if (bottom < 0 || top > window.innerHeight) hide();
        else place(parts.button, parts.bubble);
      });
    },
    { capture: true, passive: true },
  );
  window.addEventListener("resize", () => open && hide(), { passive: true });
  document.addEventListener("astro:before-swap", hide);
}
