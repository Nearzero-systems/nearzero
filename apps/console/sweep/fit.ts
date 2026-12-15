/**
 * What doesn't fit, for a person to look over (SWEEP_FIT=1 bun run sweep): at every width, text
 * cut short with an ellipsis or a line clamp, a short control or label (a button, pill, tab, table
 * heading, field label or eyebrow) broken over two lines, and anything pushed past the edge of a
 * box that hides its overflow. The sweep itself fails only on text cut off without an ellipsis
 * (phone.ts); these are a report, since some cuts are on purpose. fitReport runs in the page, so
 * it is one self-contained function; FitLog gathers its lines over pages, themes and widths.
 */
import type { Page } from "playwright";

/** What doesn't fit, gathered over a sweep's pages and written to one file (SWEEP_FIT=1). */
export class FitLog {
  readonly on = process.env.SWEEP_FIT === "1";
  private readonly seen = new Map<string, Set<string>>();

  constructor(private readonly file: string) {}

  /** Records what doesn't fit on the page as it is now; `where` names the page, not the width. */
  async check(page: Page, where: string, combination: string): Promise<void> {
    if (!this.on) return;
    for (const item of await page.evaluate(fitReport)) {
      const key = `${where}: ${item}`;
      const seen = this.seen.get(key) ?? new Set<string>();
      seen.add(combination);
      this.seen.set(key, seen);
    }
  }

  async write(): Promise<void> {
    if (!this.on) return;
    const lines = [...this.seen]
      .map(([key, seen]) => `${key} [${[...seen].sort().join(", ")}]`)
      .sort();
    await Bun.write(this.file, `${lines.join("\n")}\n`);
    console.log(`What doesn't fit: ${lines.length} line(s) in ${this.file}.`);
  }
}

export function fitReport(): string[] {
  const out = new Set<string>();
  const describe = (el: Element): string => {
    const classes =
      typeof el.className === "string"
        ? el.className
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .slice(0, 3)
            .map((name) => `.${name}`)
            .join("")
        : "";
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    return `${el.tagName.toLowerCase()}${classes} "${text}"`;
  };
  const shown = (el: Element): el is HTMLElement => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.closest(".nz-visually-hidden, [hidden], [aria-hidden='true']")) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.opacity !== "0";
  };
  const hasOwnText = (el: Element) =>
    Array.from(el.childNodes).some(
      (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "",
    );

  const all = Array.from(document.body.querySelectorAll("*"));
  for (const el of all) {
    if (!shown(el)) continue;
    const style = getComputedStyle(el);
    const text = (el.textContent ?? "").trim();
    if (text && style.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1) {
      out.add(`cut with an ellipsis: ${describe(el)}`);
    }
    const clamp = style.getPropertyValue("-webkit-line-clamp");
    if (text && clamp && clamp !== "none" && el.scrollHeight > el.clientHeight + 1) {
      out.add(`line-clamped: ${describe(el)}`);
    }
    // Past the edge of a box that hides its overflow (not a scroller, which can be scrolled).
    if (!hasOwnText(el) && !el.matches("button, a, input, select, textarea, img, svg")) continue;
    const rect = el.getBoundingClientRect();
    for (let box = el.parentElement; box && box !== document.body; box = box.parentElement) {
      const boxStyle = getComputedStyle(box);
      const hidesX = boxStyle.overflowX === "hidden" || boxStyle.overflowX === "clip";
      const hidesY = boxStyle.overflowY === "hidden" || boxStyle.overflowY === "clip";
      const scrolls = /auto|scroll/.test(`${boxStyle.overflowX} ${boxStyle.overflowY}`);
      if (scrolls) break;
      if (!hidesX && !hidesY) continue;
      const edge = box.getBoundingClientRect();
      // A visually hidden box (a table's header read only by screen readers): nothing to see.
      if (edge.width < 2 || edge.height < 2) break;
      const pastX = hidesX && (rect.right > edge.right + 1 || rect.left < edge.left - 1);
      const pastY = hidesY && (rect.bottom > edge.bottom + 1 || rect.top < edge.top - 1);
      if ((pastX || pastY) && style.textOverflow !== "ellipsis") {
        out.add(`past the edge of ${describe(box).split(" ")[0]}: ${describe(el)}`);
      }
      break;
    }
  }

  // Short controls and labels meant to read on one line.
  const short =
    "button, a.nz-btn, .nz-pill, th, [role=tab], [role=menuitem], .nz-eyebrow, label.nz-label, .nz-tab, .nz-nav-item";
  for (const el of Array.from(document.body.querySelectorAll(short))) {
    if (!shown(el)) continue;
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text || text.length > 48) continue;
    // A piece of text that itself breaks onto another line. Parts stacked on purpose (a name over
    // an email, a title over its time) are each one line, so they don't count.
    let lines = 1;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!(node.textContent ?? "").trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const tops = new Set<number>();
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width > 0 && rect.height > 0) tops.add(Math.round(rect.top));
      }
      lines = Math.max(lines, tops.size);
    }
    if (lines > 1) out.add(`on ${lines} lines: ${describe(el)}`);
  }
  return [...out];
}
