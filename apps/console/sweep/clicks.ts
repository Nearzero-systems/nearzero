import type { Page } from "playwright";

/**
 * Presses every button on a page, and every button that comes up after it: in a section it opens,
 * the items of its menu, and the buttons of its dialog (spec 50.20). It reports a button without a
 * name, one that something covers, one that answers with nothing at all, and one that sets off a
 * script error, a failed request or an error message; and a dialog or menu that leaves the window
 * or stays open after Escape. Buttons that send a form are left alone (the browser suites fill
 * those in), and so are the header and the menu on all but the first page, since they are the same
 * everywhere.
 */

const BUTTONS = 'button, summary, [role="button"], [role="tab"], [role="switch"]';

/** Where a button is: "" for the page itself, or the open menu or dialog it is in. */
interface Press {
  root: string;
  name: string;
  /** Which one of that name it is. */
  nth: number;
}

const key = (press: Press) => `${press.root} ${press.name}#${press.nth}`;

/** Lists the buttons a person could press now, and marks each one to be found again. */
function pressable(page: Page, root: string, shell: boolean): Promise<Press[]> {
  return page.evaluate(
    ({ selector, root, shell }) => {
      const seen = new Map<string, number>();
      const found: { root: string; name: string; nth: number }[] = [];
      const scope = root ? document.querySelector(root) : document;
      for (const button of scope?.querySelectorAll<HTMLElement>(selector) ?? []) {
        // Not in a closed section, whose buttons keep their size.
        if (!button.checkVisibility({ visibilityProperty: true })) continue;
        const box = button.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        if (!root && button.closest("dialog, [popover]")) continue;
        if (!shell && !root && button.closest(".nz-header, .nz-nav")) continue;
        if (button.matches(":disabled, [aria-disabled='true']") || button.closest("[inert]"))
          continue;
        if (button instanceof HTMLButtonElement && button.type === "submit" && button.form)
          continue;
        const by = button.getAttribute("aria-labelledby");
        const labels = button instanceof HTMLInputElement ? Array.from(button.labels ?? []) : [];
        const name = [
          button.getAttribute("aria-label"),
          by
            ?.split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent ?? "")
            .join(" "),
          button.textContent,
          labels.map((label) => label.textContent).join(" "),
        ]
          .map((text) => (text ?? "").trim().replace(/\s+/g, " "))
          .find((text) => text !== "");
        const short = (name ?? "").slice(0, 60);
        const nth = seen.get(short) ?? 0;
        seen.set(short, nth + 1);
        button.dataset.press = `${short}#${nth}`;
        found.push({ root, name: short, nth });
      }
      return found;
    },
    { selector: BUTTONS, root, shell },
  );
}

interface After {
  /** The dialog on top, and how many are open. */
  dialog: string | null;
  dialogs: number;
  menu: string | null;
  problems: string[];
}

/** What is open now, and whether it fits. */
function lookAfter(page: Page): Promise<After> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const leaves = (element: HTMLElement) => {
      const box = element.getBoundingClientRect();
      return (
        box.left < 0 || box.top < 0 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1
      );
    };
    const open = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]"));
    // Two can be open, one over the other: the one on top is the one under the window's middle.
    const middle = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    const dialog = open.find((element) => element.contains(middle)) ?? open.at(-1) ?? null;
    if (dialog) {
      if (leaves(dialog)) problems.push(`the dialog "${dialog.id}" goes past the window`);
      if (dialog.scrollWidth > dialog.clientWidth + 1)
        problems.push(`the dialog "${dialog.id}" scrolls sideways`);
    }
    const menu = Array.from(document.querySelectorAll<HTMLElement>("[popover]:popover-open")).find(
      (element) => element.id && !element.matches(".nz-hover-tip, .nz-toasts"),
    );
    if (menu && leaves(menu)) problems.push(`the menu "${menu.id}" goes past the window`);
    if (document.documentElement.scrollWidth > innerWidth)
      problems.push("the page scrolls sideways");
    for (const toast of document.querySelectorAll<HTMLElement>(".nz-toast[data-tone='error']"))
      problems.push(`an error message: ${toast.textContent.trim().slice(0, 140)}`);
    return { dialog: dialog?.id || null, dialogs: open.length, menu: menu?.id ?? null, problems };
  });
}

/** Counts what changes on the page from now on, leaving out the pointer's own doings. */
function countChanges(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const state = window as unknown as { nzChanged?: number; nzWatched?: boolean };
    state.nzChanged = 0;
    if (state.nzWatched) return document.activeElement?.tagName;
    state.nzWatched = true;
    new MutationObserver((records) => {
      for (const record of records) {
        const element = record.target as HTMLElement;
        if (element.closest?.(".nz-hover-tip")) continue;
        if (/^(title|data-nz-|data-pointer|data-quiet)/.test(record.attributeName ?? "")) continue;
        state.nzChanged = (state.nzChanged ?? 0) + 1;
      }
    }).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    return document.activeElement?.tagName;
  });
}

/** Buttons that would end the check's own session. */
const LEFT_ALONE = /^log out/i;
/** Closing a terminal asks first while its shell is open, so Escape doesn't close it. */
const ASKS_FIRST = ["nz-terminal"];
/** How deep to follow: a section, its menu, the menu's dialog. */
const DEEPEST = 3;

export async function clickProblems(
  page: Page,
  load: () => Promise<void>,
  shell: boolean,
): Promise<{ pressed: number; problems: string[] }> {
  const problems: string[] = [];
  let pressed = 0;
  let what = "";
  const note = (text: string) => problems.push(`${what}: ${text}`);
  page.on("pageerror", (error) => note(`script error: ${error.message}`));
  page.on("response", (response) => {
    // 400 is how an empty form is told what it needs, 409 how two people changing one thing are
    // (these checks run side by side), and 503 how a server that is off answers; a page that
    // shows one as an error message is noted below.
    if (response.status() < 400 || [400, 409, 503].includes(response.status())) return;
    if (response.request().resourceType() !== "document")
      note(`${response.status()} from ${new URL(response.url()).pathname}`);
  });

  /**
   * Presses one button. "gone" when it isn't there any more: another press changed what the page
   * shows, as creating the URL it offered does.
   */
  const press = async (button: Press, quietly = false): Promise<After | "gone" | "left"> => {
    await pressable(page, button.root, shell);
    const mark = `${button.name}#${button.nth}`.replace(/["\\]/g, "\\$&");
    const target = page.locator(`${button.root} [data-press="${mark}"]`).first();
    if ((await target.count()) === 0) return "gone";
    const before = await countChanges(page);
    const address = page.url();
    let asked = false;
    const onAsk = () => {
      asked = true;
    };
    page.on("request", onAsk);
    page.on("download", onAsk);
    page.context().on("page", onAsk);
    try {
      await target.click({ timeout: 3000 });
      if (!quietly) pressed++;
      await page.waitForTimeout(280);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const why = message.match(/<[^>]+>[^\n]* intercepts pointer events/)?.[0];
      // An open menu or tip over the button: a person closes it first.
      if (
        why?.includes('role="menu"') ||
        why?.includes('role="menuitem"') ||
        why?.includes('role="tooltip"')
      )
        return "gone";
      const log = message.split("\n").filter((line) => /element|visible|stable|view/.test(line));
      if (await target.isVisible().catch(() => false))
        note(`can't be pressed: ${(why ?? log.at(-1) ?? message).trim()}`);
      return "gone";
    } finally {
      page.off("request", onAsk);
      page.off("download", onAsk);
      page.context().off("page", onAsk);
    }
    if (page.url() !== address) return "left";
    const now = await page
      .evaluate(() => ({
        changed: (window as unknown as { nzChanged?: number }).nzChanged ?? 1,
        focus: document.activeElement?.tagName,
      }))
      .catch(() => null);
    // The page was drawn again: the press did something.
    if (!now) return "left";
    if (quietly) return lookAfter(page);
    if (now.changed === 0 && !asked && now.focus === before) note("nothing happens");
    const after = await lookAfter(page);
    for (const problem of after.problems) note(problem);
    return after;
  };

  await load();
  const seen = new Set<string>();
  const queue: Press[][] = [];
  const add = (path: Press[], found: Press[]) => {
    for (const button of found) {
      if (seen.has(key(button))) continue;
      seen.add(key(button));
      if (!button.name) {
        what = path.map((step) => `"${step.name}"`).join(" › ") || "the page";
        note("has a button without a name");
      }
      if (!LEFT_ALONE.test(button.name)) queue.push([...path, button]);
    }
  };
  add([], await pressable(page, "", shell));
  // The page is as it was loaded: nothing pressed since could have changed it.
  let fresh = true;
  for (let path = queue.shift(); path; path = queue.shift()) {
    const last = path.at(-1);
    if (!last) continue;
    what = path.map((step) => `"${step.name}"`).join(" › ");
    if (!fresh) await load();
    fresh = false;
    let reached = true;
    for (const step of path.slice(0, -1)) {
      const answer = await press(step, true);
      if (answer === "gone" || answer === "left") reached = false;
    }
    if (!reached) continue;
    const after = await press(last);
    if (after === "gone" || after === "left") continue;
    if (path.length < DEEPEST) {
      const open = after.dialog ?? after.menu;
      add(path, await pressable(page, open ? `[id="${open}"]` : "", shell));
    }
    if (after.dialog || after.menu) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(240);
      let still = await lookAfter(page);
      // A form opened inside the dialog closes first, and the next Escape closes the dialog.
      if (after.dialog && still.dialogs >= after.dialogs) {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(240);
        still = await lookAfter(page);
      }
      if (after.dialog && !ASKS_FIRST.includes(after.dialog) && still.dialogs >= after.dialogs)
        note(`Escape doesn't close the dialog "${after.dialog}"`);
      if (after.menu && still.menu === after.menu)
        note(`Escape doesn't close the menu "${after.menu}"`);
    } else if (last.name.startsWith("About ")) {
      // An ⓘ only shows its tip: the next button can be pressed on the same page.
      await page.keyboard.press("Escape");
      await page.mouse.move(0, 0);
      fresh = true;
    }
  }
  return { pressed, problems };
}
