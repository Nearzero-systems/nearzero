import { formBody, sendForm } from "./api.ts";
import { showToast } from "./toasts.ts";

/**
 * The Previews tab (spec 33.1). Its search: instant, over each open pull request's number, title,
 * branch and author; "#42" and "42" both find #42. The count beside "Open pull requests" reads
 * "2 of 4" while a search hides some, and a line says when nothing matches. Its settings form
 * sends the base branches typed with commas as a list, and Remove names the pull request in the
 * remove dialog's form.
 */

/** "main, release" or "main release" as ["main", "release"], without blanks or repeats. */
export function branchesOf(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((branch) => branch.trim())
        .filter(Boolean),
    ),
  ];
}

function apply(root: HTMLElement, value: string): void {
  const query = value.trim().toLowerCase().replace(/^#/, "");
  const cards = Array.from(root.querySelectorAll<HTMLElement>("[data-preview-card]"));
  let shown = 0;
  for (const card of cards) {
    const match = !query || (card.dataset.search ?? "").includes(query);
    card.hidden = !match;
    if (match) shown++;
  }
  const count = root.querySelector<HTMLElement>("[data-preview-count]");
  if (count)
    count.textContent = shown === cards.length ? `${cards.length}` : `${shown} of ${cards.length}`;
  const none = root.querySelector<HTMLElement>("[data-preview-no-match]");
  if (none) none.hidden = shown > 0 || cards.length === 0;
  const grid = root.querySelector<HTMLElement>("[data-preview-grid]");
  if (grid) grid.hidden = shown === 0;
}

export function initPreviews(): void {
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-preview-settings]")) return;
    event.preventDefault();
    if (form.hasAttribute("data-busy")) return;
    const body = formBody(form);
    body.baseBranches = branchesOf(String(body.baseBranches ?? ""));
    void sendForm(form, body);
  });
  // What the person must still do, like ticking pull request events on a webhook added by hand
  // (33.1): the save answers it once, so it stays until closed.
  document.addEventListener("nz:api-success", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-preview-settings]")) return;
    const notice = (event as CustomEvent<{ notice?: unknown }>).detail?.notice;
    if (typeof notice === "string" && notice !== "") showToast(notice, { persist: true });
  });
  document.addEventListener("click", (event) => {
    const opener = (event.target as Element | null)?.closest<HTMLElement>("[data-preview-remove]");
    if (!opener) return;
    const field = document.querySelector<HTMLInputElement>("[data-preview-remove-number]");
    if (field) field.value = opener.dataset.previewRemove ?? "";
    const title = document.getElementById("nz-preview-remove-title");
    if (title) title.textContent = `Remove the preview of #${opener.dataset.previewRemove}?`;
  });
  document.addEventListener("input", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.matches("[data-preview-search]")) return;
    const root = input.closest<HTMLElement>("[data-previews]");
    if (root) apply(root, input.value);
  });
}
