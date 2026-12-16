/**
 * Things a page shows in place fade in (spec 21.7): when a script un-hides an element (a field's
 * error, a form's message, a notice, a panel or option a choice reveals, a search's results
 * coming back, a row a filter brings back), it fades in over 180ms with a 4px rise, as new
 * content does. Hiding stays instant, so nothing lingers once it no longer applies.
 *
 * Left alone: a page's first paint and a page swapped in by in-app navigation (until it has been
 * drawn twice; the page has its own rise), anything already moving on its own (tab panels,
 * dialogs, menus, toasts), what a dialog or popover shows as it opens (it arrives with it),
 * anything not drawn, an element marked `data-no-reveal` and what is inside it (a chart's
 * crosshair and tooltip, which follow the pointer), and everything under reduced motion. An
 * element with a transform of its own only fades, so it never jumps from where it sits.
 */

const DURATION = 180;
const RISE: Keyframe[] = [
  { opacity: 0, transform: "translateY(4px)" },
  { opacity: 1, transform: "none" },
];
const FADE: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }];

/** The fade each element is in the middle of, so hiding it again stops it at once. */
const fading = new WeakMap<HTMLElement, Animation>();

let quiet = true;

function settleSoon(): void {
  quiet = true;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      quiet = false;
    }),
  );
}

/** Parts that move on their own when shown: tab panels (panel-fade.ts), dialogs, menus, toasts. */
const OWN_MOTION =
  ".nz-tab-panels > *, [role='tabpanel'], dialog, [popover], [role='menu'], [role='listbox'], [role='status'].nz-toast";

/** When each dialog or popover last opened: what it shows as it opens arrives with it. */
const openedAt = new WeakMap<Element, number>();
const OPENING_MS = 300;

function opening(element: HTMLElement): boolean {
  const host = element.closest("dialog, [popover]");
  if (!host) return false;
  return performance.now() - (openedAt.get(host) ?? Number.NEGATIVE_INFINITY) < OPENING_MS;
}

function reveal(element: HTMLElement): void {
  if (element.hidden || !element.isConnected || element.closest("[data-no-reveal]")) return;
  if (element.matches(OWN_MOTION)) return;
  // A dialog being opened (dialogs.ts): its contents arrive with it.
  if (element.closest("[data-motion-pause]") || opening(element)) return;
  // Not drawn: an ancestor is hidden, or it is display: contents.
  if (element.getClientRects().length === 0) return;
  if (element.getAnimations().some((animation) => animation.playState === "running")) return;
  const transformed = getComputedStyle(element).transform !== "none";
  const animation = element.animate(transformed ? FADE : RISE, {
    duration: DURATION,
    easing: "ease-out",
  });
  fading.set(element, animation);
  animation.finished.then(
    () => fading.delete(element),
    () => fading.delete(element),
  );
}

export function initReveal(): void {
  if (typeof MutationObserver === "undefined" || typeof Element.prototype.animate !== "function") {
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  document.addEventListener("astro:before-swap", () => {
    quiet = true;
  });
  document.addEventListener("astro:page-load", settleSoon);
  // Popovers say when they open; toggle doesn't bubble, so it is heard on the way down.
  document.addEventListener(
    "toggle",
    (event) => {
      if ((event as ToggleEvent).newState === "open" && event.target instanceof Element) {
        openedAt.set(event.target, performance.now());
      }
    },
    true,
  );
  if (document.readyState === "complete") settleSoon();
  else window.addEventListener("load", settleSoon, { once: true });

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const element = record.target;
      // A dialog opening (showModal sets open), often just after its parts were un-hidden.
      if (record.attributeName === "open") {
        if (element instanceof HTMLDialogElement && record.oldValue === null && element.open) {
          openedAt.set(element, performance.now());
        }
        continue;
      }
      // Hiding is instant: an element hidden again in the middle of its fade stops fading.
      if (element instanceof HTMLElement && record.oldValue === null && element.hidden) {
        fading.get(element)?.cancel();
      }
    }
    if (quiet || reduced.matches) return;
    const root = document.documentElement;
    if (root.hasAttribute("data-navigating") || root.hasAttribute("data-motion-pause")) return;
    const shown = new Set<HTMLElement>();
    for (const record of records) {
      const element = record.target;
      if (record.attributeName !== "hidden") continue;
      // It had the attribute before this change and doesn't now: it was just shown.
      if (element instanceof HTMLElement && record.oldValue !== null && !element.hidden) {
        shown.add(element);
      }
    }
    for (const element of shown) {
      // Shown inside another shown in the same change: it fades in with that one.
      let within = false;
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (shown.has(parent)) {
          within = true;
          break;
        }
      }
      if (!within) reveal(element);
    }
  });
  observer.observe(document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "open"],
    attributeOldValue: true,
  });
}
