import type { Page } from "playwright";

/**
 * Phone and tablet widths (spec 21.8, 32.9): what a page and its dialogs and menus must hold to
 * at 375 and 768px, beyond the page-wide sideways scroll the sweep already measures.
 *
 * `phonePageProblems` is what the sweeps run: it puts the page back at the top, as a person first
 * sees it, then runs `phoneProblems`. The checks before it can leave the page scrolled down (the
 * control check's `dialog.show()` scrolls to the dialog's first field at the end of the page),
 * which tucks controls under the sticky header that no one sees there. A control the header
 * covers with the page at the top is still reported (the sweep's behaviors prove it).
 *
 * `phoneProblems` runs inside a page (pass it to page.evaluate; it uses nothing from outside
 * itself):
 * - text cut off by its box (wider than the box, which hides the rest without an ellipsis);
 * - a control in view that something else covers, so a tap there lands on the other element.
 *   Only controls that can be reached count: one in an inert part of the page (behind an open
 *   sheet) is out of reach of pointer, keys and screen readers alike. One partly scrolled out
 *   of a box that scrolls is tested on the part that shows (spec 32.23c);
 * - each closed dialog, opened modally one at a time: it must fit the window's width, not scroll
 *   sideways, keep every part inside its box (a part may run wider only inside a box that
 *   scrolls sideways on purpose, like a log), and let every button be reached (on screen, or by
 *   scrolling the dialog). The same text and cover checks run inside it.
 *
 * `menuProblems` opens each menu or popover whose button is on screen (the user menu, the
 * workspace, project and environment switchers, the bell, row menus) through its button, as a
 * person would, and checks it stays inside the window and doesn't scroll sideways.
 */

/** The page at the top, then `phoneProblems` (see above). */
export async function phonePageProblems(page: Page): Promise<string[]> {
  const settled = await page.evaluate(settleAtTop);
  const problems = await page.evaluate(phoneProblems);
  return settled ? problems : ["the page didn't stay at the top for the phone checks", ...problems];
}

/**
 * Runs inside a page: scrolls it to the top and waits until it stays there and stops changing
 * size for two frames in a row (what scrolling brings into view can lay out late, like the
 * Agent's finished turns). False if it never settles within about two seconds.
 */
export async function settleAtTop(): Promise<boolean> {
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const scroller = document.scrollingElement ?? document.documentElement;
  const shape = () => `${scroller.scrollWidth}x${scroller.scrollHeight}`;
  let last = "";
  let still = 0;
  for (let tries = 0; tries < 120 && still < 2; tries++) {
    if (scrollX !== 0 || scrollY !== 0) window.scrollTo({ left: 0, top: 0, behavior: "instant" });
    await frame();
    const now = shape();
    still = now === last && scrollX === 0 && scrollY === 0 ? still + 1 : 0;
    last = now;
  }
  return still >= 2;
}

export function phoneProblems(): string[] {
  const problems: string[] = [];
  const describe = (el: Element) => {
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    const cls =
      typeof el.className === "string"
        ? el.className.split(" ").filter(Boolean).slice(0, 2).join(".")
        : "";
    const id = el.id ? `#${el.id}` : "";
    return `<${el.tagName.toLowerCase()}${id}${cls ? `.${cls}` : ""}> "${text}"`;
  };
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    return (
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      box.width > 1 &&
      box.height > 1 &&
      !el.closest(".nz-visually-hidden, [aria-hidden='true']")
    );
  };
  /** Inside a box that scrolls sideways on purpose (a log, a code block, a wide table). */
  const inScroller = (el: Element, root: Element) => {
    for (let node = el.parentElement; node && node !== root; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowX;
      if (overflow === "auto" || overflow === "scroll") return true;
    }
    return false;
  };

  /** Text whose own box hides part of it without an ellipsis. */
  const clippedText = (root: Element | Document, where: string) => {
    for (const el of Array.from(root.querySelectorAll("*"))) {
      const ownText = Array.from(el.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim().length > 1,
      );
      if (!ownText || !visible(el)) continue;
      if (el.closest(".nz-nav[data-state='closed'], .nz-sky, svg, pre, code, textarea")) continue;
      const style = getComputedStyle(el);
      if (style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none") continue;
      const hides = style.overflowX === "hidden" || style.overflowX === "clip";
      if (hides && el.scrollWidth > el.clientWidth + 1) {
        problems.push(`clipped text${where}: ${describe(el)}`);
      }
    }
  };

  /**
   * The part of a control that shows: its box, less what boxes that scroll (the chat, a
   * dialog's body) hide of it while it is scrolled partly out of them. A person scrolls those
   * back, so they don't make it covered. Boxes that clip without scrolling still count, since
   * what they hide can't be reached.
   */
  const shownPart = (el: Element) => {
    const box = el.getBoundingClientRect();
    let { left, top, right, bottom } = box;
    for (let node = el.parentElement; node; node = node.parentElement) {
      if (node === document.body || node === document.documentElement) break;
      const style = getComputedStyle(node);
      const scrolls = [style.overflowX, style.overflowY].some(
        (value) => value === "auto" || value === "scroll",
      );
      if (!scrolls) continue;
      const outer = node.getBoundingClientRect();
      const innerLeft = outer.left + node.clientLeft;
      const innerTop = outer.top + node.clientTop;
      left = Math.max(left, innerLeft);
      top = Math.max(top, innerTop);
      right = Math.min(right, innerLeft + node.clientWidth);
      bottom = Math.min(bottom, innerTop + node.clientHeight);
    }
    return { left, top, right, bottom };
  };

  /**
   * A control in view whose middle is covered by another element. The middle is the middle of
   * the part that shows; one scrolled out of its box entirely is out of view, like one off the
   * screen.
   */
  const covered = (root: Element | Document, where: string) => {
    const controls = root.querySelectorAll(
      'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"]',
    );
    for (const el of Array.from(controls)) {
      if (!visible(el) || (el as HTMLButtonElement).disabled) continue;
      if (el.closest("[inert], .nz-nav[data-state='closed'] .nz-nav-label")) continue;
      const box = el.getBoundingClientRect();
      if (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth) {
        continue;
      }
      const shown = shownPart(el);
      if (shown.right - shown.left < 1 || shown.bottom - shown.top < 1) continue;
      const x = (shown.left + shown.right) / 2;
      const y = (shown.top + shown.bottom) / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || el.contains(hit) || hit.contains(el)) continue;
      // A label that is the control's own (a switch's or a checkbox's) takes its taps.
      const label = hit.closest("label");
      if (label && (label.contains(el) || (el.id && label.htmlFor === el.id))) continue;
      // The Agent's "Jump to latest" floats over the thread once it is scrolled up (35.2):
      // what passes under it scrolls clear of it.
      if (hit.closest(".nz-jump") && el.closest(".nz-chat-scroll")) continue;
      problems.push(`covered control${where}: ${describe(el)} under ${describe(hit)}`);
    }
  };

  clippedText(document, "");
  if (!document.querySelector("dialog[open]")) covered(document, "");

  for (const dialog of Array.from(document.querySelectorAll("dialog"))) {
    if (dialog.open) continue;
    const where = ` (in #${dialog.id || "dialog"})`;
    dialog.setAttribute("data-motion-pause", "");
    try {
      dialog.showModal();
    } catch {
      dialog.removeAttribute("data-motion-pause");
      continue;
    }
    const box = dialog.getBoundingClientRect();
    if (box.width > 1 && box.height > 1) {
      if (box.left < -0.5 || box.right > innerWidth + 0.5) {
        problems.push(
          `dialog wider than the window${where}: ${Math.round(box.left)} to ${Math.round(box.right)} in ${innerWidth}px`,
        );
      }
      if (dialog.scrollWidth > dialog.clientWidth + 1) {
        problems.push(
          `dialog scrolls sideways${where} (${dialog.scrollWidth}px in ${dialog.clientWidth}px)`,
        );
      }
      for (const el of Array.from(dialog.querySelectorAll("*"))) {
        if (!visible(el) || inScroller(el, dialog)) continue;
        const part = el.getBoundingClientRect();
        if (part.right > box.right + 1 || part.left < box.left - 1) {
          problems.push(`cut off at the dialog's edge${where}: ${describe(el)}`);
          break;
        }
      }
      // Every button can be reached: on screen, or below with the dialog (or a part of it)
      // scrolling to it.
      const scrolls = (el: Element) => {
        for (let node: Element | null = el; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (
            (style.overflowY === "auto" || style.overflowY === "scroll") &&
            node.scrollHeight > node.clientHeight + 1
          ) {
            return true;
          }
          if (node === dialog) break;
        }
        return false;
      };
      for (const button of Array.from(dialog.querySelectorAll("button, .nz-btn"))) {
        if (!visible(button)) continue;
        const rect = button.getBoundingClientRect();
        if ((rect.bottom > innerHeight + 1 || rect.top < -1) && !scrolls(button)) {
          problems.push(`button out of reach${where}: ${describe(button)}`);
        }
      }
      clippedText(dialog, where);
      covered(dialog, where);
    }
    dialog.close();
    dialog.removeAttribute("data-motion-pause");
  }
  return problems;
}

/**
 * Opens each on-screen menu through its button and checks it fits the window: the page's, then
 * (below 1024px) the phone navigation sheet's own (the workspace switcher and the user menu).
 */
export async function menuProblems(page: Page): Promise<string[]> {
  const problems = await menusIn(page, null);
  const sheetButton = page
    .locator('[aria-controls="nz-nav-sheet"]:visible, button[aria-label="Open menu"]:visible')
    .first();
  if ((await sheetButton.count()) > 0) {
    try {
      await sheetButton.click({ timeout: 3_000 });
      await page.waitForTimeout(300);
      problems.push(
        ...(await menusIn(page, "#nz-nav-sheet")).map(
          (problem) => `${problem} (in the phone sheet)`,
        ),
      );
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
    } catch (error) {
      problems.push(
        `the phone sheet couldn't be opened: ${error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error)}`,
      );
    }
  }
  return problems;
}

/**
 * Menus checked per page (and per phone sheet), in page order: the header's switchers and bell
 * come first; past these, a list's row menus are the same menu again.
 */
const MAX_MENUS = 8;

async function menusIn(page: Page, scope: string | null): Promise<string[]> {
  const problems: string[] = [];
  const targets = await page.evaluate((scope) => {
    const root = scope ? document.querySelector(scope) : document;
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>("[popovertarget]"))
      .filter((button) => {
        const box = button.getBoundingClientRect();
        return (
          button.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          box.width > 1 &&
          box.height > 1 &&
          box.top >= 0 &&
          box.bottom <= innerHeight &&
          !button.closest("[popover]") &&
          (scope !== null || !button.closest("dialog"))
        );
      })
      .map((button) => button.getAttribute("popovertarget") ?? "")
      .filter((id, index, all) => id && all.indexOf(id) === index);
  }, scope);
  for (const id of targets.slice(0, MAX_MENUS)) {
    const trigger = page
      .locator(`${scope ? `${scope} ` : ""}[popovertarget="${id}"]:visible`)
      .first();
    try {
      await trigger.click({ timeout: 3_000 });
      await page.waitForTimeout(250);
      const found = await page.evaluate((id) => {
        const menu = document.getElementById(id);
        if (!menu?.matches(":popover-open")) return [];
        const out: string[] = [];
        const box = menu.getBoundingClientRect();
        if (box.left < -0.5 || box.right > innerWidth + 0.5) {
          out.push(
            `menu #${id} outside the window: ${Math.round(box.left)} to ${Math.round(box.right)} in ${innerWidth}px`,
          );
        }
        if (box.top < -0.5 || box.bottom > innerHeight + 0.5) {
          const style = getComputedStyle(menu);
          if (style.overflowY !== "auto" && style.overflowY !== "scroll") {
            out.push(`menu #${id} runs off the window's ${box.top < 0 ? "top" : "bottom"}`);
          }
        }
        if (menu.scrollWidth > menu.clientWidth + 1) {
          out.push(`menu #${id} scrolls sideways (${menu.scrollWidth}px in ${menu.clientWidth}px)`);
        }
        return out;
      }, id);
      problems.push(...found);
      // Escape closes the menu only (focus goes back to its button).
      await page.evaluate((id) => {
        const menu = document.getElementById(id);
        if (menu?.matches(":popover-open")) menu.hidePopover();
      }, id);
      await page.waitForTimeout(150);
    } catch (error) {
      problems.push(
        `menu #${id} couldn't be opened from its button: ${error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error)}`,
      );
    }
  }
  return problems;
}
