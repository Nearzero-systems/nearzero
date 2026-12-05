/**
 * In-place tab panels that fade (spec 21.7, 32.26), for a tab list marked `data-panels-fade`
 * whose panels share one `.nz-tab-panels` parent: the panel it replaces goes at once, and the
 * chosen panel fades in with a 4px rise over 180ms, as new page content does. The two never show
 * together, so their text never overlaps mid-switch, and the page takes the new panel's height at
 * once. The duration lives in styles/motion.css, so under reduced motion the panels just swap. A
 * change midway starts the new panel's rise over, and fast clicks never queue.
 */

const ENTERING = "data-panel-entering";

function enter(panel: HTMLElement): void {
  if (!panel.hidden) return;
  panel.hidden = false;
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
  panel.removeAttribute(ENTERING);
  panel.hidden = true;
}

/** Shows or hides one of a fading tab list's panels. */
export function fadePanel(panel: HTMLElement, shown: boolean): void {
  if (shown) enter(panel);
  else leave(panel);
}
