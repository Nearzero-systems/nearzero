/**
 * The Previews tab's search (board Main): instant, over each open pull request's number, title,
 * branch and author; "#42" and "42" both find #42. The count beside "Open pull requests" reads
 * "2 of 4" while a search hides some, and a line says when nothing matches.
 */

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
  document.addEventListener("input", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.matches("[data-preview-search]")) return;
    const root = input.closest<HTMLElement>("[data-previews]");
    if (root) apply(root, input.value);
  });
}
