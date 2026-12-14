/**
 * Hover tips drawn by the console, flat like everything else (spec 21.9a: nothing has a shadow).
 * A browser draws an element's `title` as its own tooltip, with a shadow a page can't change. So
 * while a mouse or pen rests on an element with a title, the title moves to `data-nz-title` and
 * the same text shows here, in a bubble with a 1px line, under the element or above it when the
 * window has no room below. When the pointer leaves, the bubble goes and the title comes back.
 * An element named only by its title keeps that name while its title is away (`aria-label`).
 *
 * The sidebar's links show their names this way only in the rail, where the names are hidden
 * (`data-nav-tip`); next to a visible name a tip would only repeat it. Touch has no hover and
 * gets no tips. The bubble is a manual popover, so it shows above an open dialog too.
 */

const DELAY = 450;
const EDGE = 8;
const GAP = 6;

let bubble: HTMLElement | null = null;
let current: HTMLElement | null = null;
let timer = 0;

function bubbleElement(): HTMLElement {
  if (bubble?.isConnected) return bubble;
  bubble = document.createElement("div");
  bubble.className = "nz-hover-tip";
  bubble.setAttribute("role", "tooltip");
  bubble.setAttribute("popover", "manual");
  document.body.append(bubble);
  return bubble;
}

function hide(): void {
  if (bubble?.matches(":popover-open")) bubble.hidePopover();
}

/** Puts the title back on the element the pointer left, and hides the bubble. */
function release(): void {
  window.clearTimeout(timer);
  const element = current;
  current = null;
  hide();
  if (!element) return;
  const text = element.dataset.nzTitle;
  delete element.dataset.nzTitle;
  // A script may have set a new title meanwhile: that one stays.
  if (text !== undefined && !element.hasAttribute("title")) element.setAttribute("title", text);
  if (element.dataset.nzTipLabel !== undefined) {
    element.removeAttribute("aria-label");
    delete element.dataset.nzTipLabel;
  }
}

function place(anchor: HTMLElement, tip: HTMLElement): void {
  const box = anchor.getBoundingClientRect();
  const width = tip.offsetWidth;
  const height = tip.offsetHeight;
  const left = Math.min(
    Math.max(box.left + box.width / 2 - width / 2, EDGE),
    Math.max(window.innerWidth - width - EDGE, EDGE),
  );
  const below = box.bottom + GAP;
  const top = below + height <= window.innerHeight - EDGE ? below : box.top - GAP - height;
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(Math.max(top, EDGE))}px`;
}

function show(anchor: HTMLElement, text: string): void {
  if (current !== anchor || !anchor.isConnected) return;
  const tip = bubbleElement();
  tip.textContent = text;
  if (!tip.matches(":popover-open")) tip.showPopover();
  place(anchor, tip);
}

/** The element whose tip the pointer is on: one with a title, or a rail link. */
function anchorOf(target: Element | null): { element: HTMLElement; text: string } | null {
  if (!target || target.closest(".nz-hover-tip")) return null;
  const rail = target.closest<HTMLElement>(".nz-nav[data-state='closed'] [data-nav-tip]");
  if (rail?.dataset.navTip) return { element: rail, text: rail.dataset.navTip };
  const titled = target.closest<HTMLElement>("[title], [data-nz-title]");
  if (!titled || !(titled instanceof HTMLElement)) return null;
  const text = (titled.getAttribute("title") ?? titled.dataset.nzTitle ?? "").trim();
  return text ? { element: titled, text } : null;
}

export function initHoverTips(): void {
  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const found = anchorOf(event.target as Element | null);
    if (!found || found.element === current) return;
    release();
    const { element, text } = found;
    current = element;
    const title = element.getAttribute("title");
    if (title !== null) {
      element.dataset.nzTitle = title;
      element.removeAttribute("title");
      // Named only by its title (an icon button without a label): keep the name meanwhile.
      if (!element.hasAttribute("aria-label") && !element.textContent?.trim()) {
        element.setAttribute("aria-label", title);
        element.dataset.nzTipLabel = "";
      }
    }
    timer = window.setTimeout(() => show(element, text), DELAY);
  });

  document.addEventListener("pointerout", (event) => {
    if (!current) return;
    const to = event.relatedTarget as Node | null;
    if (to && current.contains(to)) return;
    release();
  });

  for (const type of ["pointerdown", "keydown", "scroll"]) {
    document.addEventListener(type, release, { capture: true, passive: true });
  }
  window.addEventListener("blur", release);
  document.addEventListener("astro:before-swap", release);
}
