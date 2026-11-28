import type { TransitionBeforeSwapEvent } from "astro:transitions/client";

/**
 * Page-wide motion rules (spec 21.7, styles/motion.css):
 * - only content swapped in by in-app navigation fades in; a page's first paint never animates;
 * - a theme switch repaints every color at once instead of easing some of them over the 120ms
 *   hover transition;
 * - the sidebar's icons play under the pointer only once it moves: every page draws its sidebar
 *   with data-pointer-rest, so a pointer resting where a link appears (after a click that
 *   navigated, or on a page's first paint) plays nothing until it moves over the sidebar
 *   (spec 32.4).
 */

function pauseMotion(): void {
  const root = document.documentElement;
  root.setAttribute("data-motion-pause", "");
  // Two frames: the new colors are drawn before transitions are back.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => root.removeAttribute("data-motion-pause")),
  );
}

export function initMotion(): void {
  document.addEventListener(
    "change",
    (event) => {
      if ((event.target as Element | null)?.matches?.("[data-theme-choice]")) pauseMotion();
    },
    // Before the theme picker applies the choice (client/theme.ts).
    true,
  );

  document.addEventListener(
    "pointermove",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      target
        ?.closest("[data-primary-nav][data-pointer-rest]")
        ?.removeAttribute("data-pointer-rest");
    },
    { capture: true, passive: true },
  );

  document.addEventListener("astro:before-swap", (event) => {
    (event as TransitionBeforeSwapEvent).newDocument.documentElement.setAttribute(
      "data-swapped",
      "",
    );
  });
}
