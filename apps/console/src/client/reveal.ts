/**
 * Things a page shows in place fade in (spec 21.7): when a script un-hides an element (a field's
 * error, a form's message, a notice, a panel or option a choice reveals, a search's results
 * coming back, a row a filter brings back), it fades in over 180ms with a 4px rise, as new
 * content does. Hiding stays instant, so nothing lingers once it no longer applies.
 *
 * Left alone: a page's first paint and a page swapped in by in-app navigation (until it has been
 * drawn twice; the page has its own rise), anything already moving on its own (tab panels,
 * dialogs, menus, toasts), anything not drawn, an element marked `data-no-reveal` and what is
 * inside it, and everything under reduced motion. An element with a transform of its own only
 * fades, so it never jumps from where it sits.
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
  ".nz-tab-panels > *, dialog, [popover], [role='menu'], [role='listbox'], [role='status'].nz-toast";

function reveal(element: HTMLElement): void {
  if (element.hidden || !element.isConnected || element.closest("[data-no-reveal]")) return;
  if (element.matches(OWN_MOTION)) return;
  // A dialog being opened (dialogs.ts): its contents arrive with it.
  if (element.closest("[data-motion-pause]")) return;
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
  if (document.readyState === "complete") settleSoon();
  else window.addEventListener("load", settleSoon, { once: true });

  const observer = new MutationObserver((records) => {
    // Hiding is instant: an element hidden again in the middle of its fade stops fading.
    for (const record of records) {
      const element = record.target;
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
    attributeFilter: ["hidden"],
    attributeOldValue: true,
  });
}
