import { showFormError } from "./api.ts";

/**
 * The owner's setup (spec 49.9): a step whose settings are saved from the page shows how it went
 * in place of its form, with "Continue"; "Change it" brings the form back. A test email that
 * failed keeps the form, with the reason, since the settings are what has to change.
 */

function show(step: HTMLElement, done: boolean): void {
  for (const part of step.querySelectorAll<HTMLElement>("[data-setup-form]")) part.hidden = done;
  for (const part of step.querySelectorAll<HTMLElement>("[data-setup-done]")) part.hidden = !done;
}

export function initSetup(): void {
  document.addEventListener("nz:api-success", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.dataset.apiThen !== "setup") return;
    const step = form.closest<HTMLElement>("[data-setup-step]");
    if (!step) return;
    const answer = (event as CustomEvent<{ testSent?: boolean; message?: string }>).detail ?? {};
    const message = answer.message ?? "Saved.";
    if (answer.testSent === false) {
      showFormError(form, message);
      return;
    }
    show(step, true);
    const line = step.querySelector<HTMLElement>("[data-setup-answer]");
    if (!line) return;
    line.textContent = message;
    line.focus({ preventScroll: true });
  });

  document.addEventListener("click", (event) => {
    const change = (event.target as Element | null)?.closest?.("[data-setup-change]");
    const step = change?.closest<HTMLElement>("[data-setup-step]");
    if (!step) return;
    show(step, false);
    step
      .querySelector<HTMLElement>("[data-setup-form] :is(input, select):not([type=hidden])")
      ?.focus();
  });
}
