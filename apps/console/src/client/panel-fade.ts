import { afterTransition, cancelAfterTransition } from "../lib/motion.ts";

/**
 * In-place tab panels that fade (spec 21.7, 32.26), for a tab list marked `data-panels-fade`
 * whose panels share one `.nz-tab-panels` parent: the chosen panel fades in with a 4px rise over
 * 180ms, as new page content does, while the one it replaces fades out laid over it, so the page
 * takes the new panel's height at once and nothing below jumps twice. The durations live in
 * styles/motion.css, so under reduced motion (0ms) the panels just swap. A change midway starts
 * from wherever things are: a panel fading out that is chosen again comes straight back, and fast
 * clicks never queue.
 */

const ENTERING = "data-panel-entering";
const LEAVING = "data-panel-leaving";

function enter(panel: HTMLElement): void {
  if (!panel.hidden && !panel.hasAttribute(LEAVING)) return;
  const back = panel.hasAttribute(LEAVING);
  cancelAfterTransition(panel);
  panel.removeAttribute(LEAVING);
  panel.inert = false;
  panel.hidden = false;
  // Chosen again while it faded out: it is still there, so it comes straight back.
  if (back) return;
  panel.removeAttribute(ENTERING);
  void panel.offsetWidth;
  panel.setAttribute(ENTERING, "");
  const rise = panel
    .getAnimations()
    .find((animation) => (animation as CSSAnimation).animationName === "nz-rise-in");
  if (!rise) {
    panel.removeAttribute(ENTERING);
    return;
  }
  // Cancelled (a newer change took the attribute away): nothing to tidy.
  void rise.finished.then(
    () => panel.removeAttribute(ENTERING),
    () => {},
  );
}

function leave(panel: HTMLElement): void {
  if (panel.hidden || panel.hasAttribute(LEAVING)) return;
  panel.removeAttribute(ENTERING);
  // Out of the way of clicks, focus and screen readers while it fades.
  panel.inert = true;
  panel.setAttribute(LEAVING, "");
  afterTransition(panel, () => {
    panel.hidden = true;
    panel.inert = false;
    panel.removeAttribute(LEAVING);
  });
}

/** Shows or hides one of a fading tab list's panels. */
export function fadePanel(panel: HTMLElement, shown: boolean): void {
  if (shown) enter(panel);
  else leave(panel);
}
