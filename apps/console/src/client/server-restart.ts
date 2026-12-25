import { SERVER_RESTART_TEXT, type SecurityUpdatesView } from "@nearzero/shared/browser";
import { asApiError, callApi, clearErrors, showErrors } from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { watchRestart } from "./server-state.ts";

/**
 * Restarting a server (spec 46.7): Restart to finish updates on its card and Restart on its
 * Security tab open one dialog, which says what stops and asks first. Once it is asked for, the
 * page follows the server (client/server-state.ts): the card and the tab say how it goes, and a
 * toast says how it went.
 */

function restartDialog(): HTMLDialogElement | null {
  return document.querySelector<HTMLDialogElement>("#nz-server-restart");
}

function open(button: HTMLElement): void {
  const dialog = restartDialog();
  const id = button.dataset.serverRestart ?? "";
  const form = dialog?.querySelector<HTMLFormElement>("[data-server-restart-form]");
  if (!dialog || !form || !id) return;
  const field = form.elements.namedItem("serverId") as HTMLInputElement;
  field.value = id;
  const title = dialog.querySelector(".nz-dialog-title");
  if (title) title.textContent = SERVER_RESTART_TEXT.heading(button.dataset.serverName ?? "");
  clearErrors(form);
  openDialog(dialog, button);
}

async function restart(form: HTMLFormElement): Promise<void> {
  const go = form.querySelector<HTMLButtonElement>("[data-server-restart-go]");
  const id = (form.elements.namedItem("serverId") as HTMLInputElement).value;
  if (!go || go.disabled || !id) return;
  clearErrors(form);
  go.disabled = true;
  go.setAttribute("aria-busy", "true");
  try {
    const answer = await callApi<{ updates: SecurityUpdatesView }>(
      "POST",
      `/servers/${encodeURIComponent(id)}/restart`,
    );
    form.closest("dialog")?.close();
    void watchRestart(id, answer.updates.lastRestart);
  } catch (error) {
    showErrors(form, asApiError(error));
  } finally {
    go.disabled = false;
    go.removeAttribute("aria-busy");
  }
}

export function initServerRestart(): void {
  document.addEventListener("click", (event) => {
    const button = (event.target as Element | null)?.closest?.<HTMLElement>(
      "button[data-server-restart]",
    );
    if (button) open(button);
  });
  document.addEventListener("submit", (event) => {
    const form = event.target as HTMLFormElement | null;
    if (!form?.matches("[data-server-restart-form]")) return;
    event.preventDefault();
    void restart(form);
  });
}
