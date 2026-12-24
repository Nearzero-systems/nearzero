import { feedbackIssue, feedbackMailto } from "../lib/feedback.ts";
import { showToast } from "./toasts.ts";

/**
 * The Feedback dialog (spec 50.18). It hands the message to the person's email app or to a new
 * GitHub issue and sends nothing itself. The message stays in the field, so nothing is lost when
 * no email app opens.
 */
export function initFeedback(): void {
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute("data-feedback-form")) return;
    event.preventDefault();
    // The form checks dim the buttons while a form sends (client/forms.ts); this one is done.
    for (const button of form.querySelectorAll('button[type="submit"]')) {
      button.removeAttribute("aria-disabled");
    }
    const { email = "", issues = "", version = "" } = form.dataset;
    const message = String(new FormData(form).get("message") ?? "");
    const by = event.submitter instanceof HTMLButtonElement ? event.submitter.value : "email";
    form.closest("dialog")?.close();
    if (by === "github") {
      window.open(feedbackIssue(issues, message, version), "_blank", "noopener,noreferrer");
      return;
    }
    location.href = feedbackMailto(email, message, version);
    showToast(`Send it from your email app. If none opened, write to ${email}.`);
  });
}
