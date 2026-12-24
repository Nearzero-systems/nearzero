import { callApi } from "./api.ts";

/**
 * Settings → Audit log (spec 49.7). In "Keep audit events for", choosing a shorter time says how
 * many events it deletes before it's saved. The filters are client/filter-forms.ts.
 */

let asked = 0;

async function sayWhatGoes(select: HTMLSelectElement): Promise<void> {
  const form = select.closest<HTMLFormElement>("[data-audit-retention]");
  const line = form?.querySelector<HTMLElement>("[data-audit-removes]");
  if (!form || !line) return;
  const turn = ++asked;
  line.hidden = true;
  if (Number(select.value) >= Number(form.dataset.current)) return;
  try {
    const { removes } = await callApi<{ removes: number }>(
      "GET",
      `/audit-events/retention?days=${encodeURIComponent(select.value)}`,
    );
    if (turn !== asked) return;
    line.textContent =
      removes === 0
        ? "No events are that old yet."
        : `${removes.toLocaleString("en-US")} ${removes === 1 ? "event is" : "events are"} older than that and will be deleted. Export them first if you need them.`;
  } catch {
    if (turn !== asked) return;
    line.textContent =
      "Events older than that will be deleted. Export them first if you need them.";
  }
  line.hidden = false;
}

export function initAuditLog(): void {
  document.addEventListener("change", (event) => {
    const select = event.target;
    if (select instanceof HTMLSelectElement && select.closest("[data-audit-retention]")) {
      void sayWhatGoes(select);
    }
  });
}
