import { asApiError, callApi, clearErrors, refreshPage } from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * Settings → Audit log (spec 49.7). In "Keep audit events for", choosing a shorter time says how
 * many events it deletes before it's saved. The filters are client/filter-forms.ts.
 *
 * Copies (spec 52.4): one dialog adds and edits a copy and shows the fields of the chosen kind, a
 * webhook's signing secret is shown once, "Send a test" says at once whether it arrived, and the
 * Export menu's last line opens the section.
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

// ---------- Copies

const dialogOf = (id: string) => document.querySelector<HTMLDialogElement>(`#${id}`);

function busy(button: HTMLElement, on: boolean): void {
  if (on) button.setAttribute("aria-disabled", "true");
  else button.removeAttribute("aria-disabled");
}

/** Shows the fields of the chosen kind. What is hidden is neither checked nor sent. */
function arrangeCopy(form: HTMLFormElement): void {
  const kind = form.querySelector<HTMLSelectElement>("[data-audit-copy-kind]")?.value ?? "storage";
  for (const part of form.querySelectorAll<HTMLElement>("[data-audit-copy-part]")) {
    part.hidden = part.dataset.auditCopyPart !== kind;
  }
  // Storage needs a backup destination: with none yet, the dialog says where to add one.
  const blocked =
    kind === "storage" && form.querySelector("[data-audit-copy-no-destination]") !== null;
  const submit = form.querySelector<HTMLButtonElement>("[data-audit-copy-submit]");
  if (submit) submit.disabled = blocked;
}

/** With "Remove the saved header" ticked there is no header to type: the field is switched off. */
function arrangeHeader(form: HTMLFormElement): void {
  const remove = form.querySelector<HTMLInputElement>("[data-audit-copy-remove-header]");
  const header = form.querySelector<HTMLInputElement>("[data-audit-copy-header]");
  if (header) header.disabled = remove?.checked === true && !remove.closest("[hidden]");
}

function openCopy(trigger: HTMLElement): void {
  const dialog = dialogOf("nz-audit-copy");
  const form = dialog?.querySelector<HTMLFormElement>("[data-audit-copy-form]");
  if (!dialog || !form) return;
  const edit = trigger.dataset.auditCopyOpen === "edit";
  form.reset();
  clearErrors(form);
  let values: Record<string, unknown> = {};
  try {
    values = JSON.parse(trigger.dataset.dialogFill ?? "{}") as Record<string, unknown>;
  } catch {
    values = {};
  }
  const set = (name: string, value: string) => {
    const field = form.querySelector<HTMLInputElement | HTMLSelectElement>(
      `[name="${CSS.escape(name)}"]`,
    );
    if (field) field.value = value;
  };
  // A hidden field keeps what it was given through a reset, so the id is always set here.
  set("id", "");
  if (edit) {
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === "string") set(name, value);
    }
  }
  form.dataset.api = edit ? "PATCH /audit-copies/{id}" : "POST /audit-copies";
  const title = dialog.querySelector<HTMLElement>(".nz-dialog-title");
  if (title) title.textContent = edit ? "Edit copy" : "Add a copy";
  const submit = form.querySelector<HTMLElement>("[data-audit-copy-submit]");
  if (submit) submit.textContent = edit ? "Save copy" : "Add copy";
  // A copy keeps its kind: editing shows that kind's fields and no choice.
  const kind = form.querySelector<HTMLElement>("[data-audit-copy-kind]");
  const kindField = kind?.closest<HTMLElement>("[data-field]");
  if (kindField) kindField.hidden = edit;
  const header = form.querySelector<HTMLInputElement>("[data-audit-copy-header]");
  if (header) {
    header.placeholder =
      edit && values.hasHeader === true
        ? "Saved, leave blank to keep"
        : "Authorization: Bearer abc123";
  }
  // A saved header can be taken off again: the box shows only where there is one.
  const removeRow = form.querySelector<HTMLElement>("[data-audit-copy-remove-header-row]");
  if (removeRow) removeRow.hidden = !(edit && values.hasHeader === true);
  arrangeHeader(form);
  const again = form.querySelector<HTMLElement>("[data-audit-copy-new-secret-open]");
  if (again) again.hidden = !(edit && values.kind === "webhook");
  arrangeCopy(form);
  openDialog(dialog, trigger);
}

/** Shows a signing secret, once. The page loads again when the dialog closes. */
function showSecret(secret: string, message: string): void {
  const dialog = dialogOf("nz-audit-copy-secret");
  const shown = dialog?.querySelector<HTMLElement>("[data-audit-copy-secret]");
  const copy = dialog?.querySelector<HTMLElement>("[data-audit-copy-secret-copy]");
  if (!dialog || !shown) {
    void refreshPage();
    return;
  }
  shown.textContent = secret;
  if (copy) copy.dataset.copy = secret;
  showToast(message, { tone: "success" });
  openDialog(dialog);
}

async function testCopy(button: HTMLElement): Promise<void> {
  busy(button, true);
  try {
    const answer = await callApi<{ ok: boolean; message: string }>(
      "POST",
      `/audit-copies/${encodeURIComponent(button.dataset.auditCopyTest ?? "")}/test`,
    );
    showToast(answer.message, { tone: answer.ok ? "success" : "error" });
    // The test is in the log now, and a failing copy that it reached is trying again. A dialog
    // opened meanwhile stays as it is: the reload would throw away what's being typed in it, or
    // a signing secret that is shown once.
    if (button.isConnected && !document.querySelector("dialog[open]")) {
      await refreshPage({ keepTyped: true });
    }
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    busy(button, false);
  }
}

async function newSecret(button: HTMLElement): Promise<void> {
  const confirm = button.closest<HTMLDialogElement>("dialog");
  busy(button, true);
  try {
    const answer = await callApi<{ secret: string; message: string }>(
      "POST",
      `/audit-copies/${encodeURIComponent(confirm?.dataset.auditCopyId ?? "")}/secret`,
    );
    confirm?.close();
    showSecret(answer.secret, answer.message);
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    busy(button, false);
  }
}

/** The Export menu's last line, and a link to #copies, open the section and bring it into view. */
function openCopiesSection(): void {
  if (location.hash !== "#copies") return;
  const fold = document.querySelector<HTMLDetailsElement>("details#copies");
  if (!fold) return;
  fold.open = true;
  fold.scrollIntoView({ block: "nearest" });
}

export function initAuditLog(): void {
  document.addEventListener("change", (event) => {
    const select = event.target;
    if (!(select instanceof HTMLSelectElement)) return;
    if (select.closest("[data-audit-retention]")) void sayWhatGoes(select);
    const form = select.closest<HTMLFormElement>("[data-audit-copy-form]");
    if (form && select.matches("[data-audit-copy-kind]")) arrangeCopy(form);
  });

  document.addEventListener("change", (event) => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || !box.matches("[data-audit-copy-remove-header]"))
      return;
    const form = box.closest<HTMLFormElement>("[data-audit-copy-form]");
    if (form) arrangeHeader(form);
  });

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const opener = target?.closest<HTMLElement>("[data-audit-copy-open]");
    if (opener) {
      openCopy(opener);
      return;
    }
    const link = target?.closest<HTMLElement>("[data-audit-copies-link]");
    if (link) {
      link.closest<HTMLElement>("[popover]")?.hidePopover();
      // The address may already end in #copies, when no hashchange would follow.
      queueMicrotask(() => {
        if (location.hash !== "#copies") history.replaceState(history.state, "", "#copies");
        openCopiesSection();
      });
      event.preventDefault();
      return;
    }
    const again = target?.closest<HTMLElement>("[data-audit-copy-new-secret-open]");
    if (again) {
      const edit = again.closest<HTMLDialogElement>("dialog");
      const confirm = dialogOf("nz-audit-copy-new-secret");
      const id = edit?.querySelector<HTMLInputElement>('[name="id"]')?.value ?? "";
      if (!confirm || !id) return;
      confirm.dataset.auditCopyId = id;
      edit?.close();
      openDialog(confirm);
      return;
    }
    const button = target?.closest<HTMLElement>(
      "[data-audit-copy-test], [data-audit-copy-new-secret]",
    );
    if (!button || button.getAttribute("aria-disabled") === "true") return;
    void (button.matches("[data-audit-copy-test]") ? testCopy(button) : newSecret(button));
  });

  // Added or saved: a webhook's new secret is shown once, anything else just loads the page again.
  document.addEventListener("nz:api-success", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-audit-copy-form]")) return;
    const answer = (event as CustomEvent<{ secret?: string | null; message?: string }>).detail;
    form.closest("dialog")?.close();
    const message = answer?.message ?? "Saved";
    if (answer?.secret) {
      showSecret(answer.secret, message);
      return;
    }
    showToast(message, { tone: "success" });
    void refreshPage();
  });

  // The secret is gone with its dialog, and the page then shows the copy.
  document.addEventListener(
    "close",
    (event) => {
      const dialog = event.target;
      if (!(dialog instanceof HTMLDialogElement) || dialog.id !== "nz-audit-copy-secret") return;
      const shown = dialog.querySelector<HTMLElement>("[data-audit-copy-secret]");
      const copy = dialog.querySelector<HTMLElement>("[data-audit-copy-secret-copy]");
      if (shown) shown.textContent = "";
      if (copy) copy.dataset.copy = "";
      void refreshPage();
    },
    true,
  );

  window.addEventListener("hashchange", openCopiesSection);
  document.addEventListener("astro:page-load", openCopiesSection);
}
