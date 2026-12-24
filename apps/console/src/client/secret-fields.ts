/**
 * The eye in password and key fields (spec 50.2). It turns the field's text on and off; the field
 * stays a secret one either way, which `isSecret` tells the forms that send it. What is shown
 * hides again when the form is sent or reset, when its dialog closes and when the field is
 * emptied, so the next thing typed there is never on show by surprise.
 */

/** Whether a field holds a password or a key, also while its text shows. */
export function isSecret(field: Element): boolean {
  return (
    field instanceof HTMLInputElement &&
    (field.type === "password" || field.parentElement?.classList.contains("nz-secret") === true)
  );
}

/** Shows or hides one field's text, and the eye says what it does next. */
export function showSecret(input: HTMLInputElement, shown: boolean): void {
  const wrap = input.closest<HTMLElement>(".nz-secret");
  if (!wrap) return;
  const { selectionStart, selectionEnd } = input;
  const type = shown ? "text" : "password";
  if (input.type !== type) {
    input.type = type;
    // Changing the type moves the cursor to the start.
    if (document.activeElement === input) input.setSelectionRange(selectionStart, selectionEnd);
  }
  wrap.toggleAttribute("data-shown", shown);
  const eye = wrap.querySelector<HTMLElement>("[data-secret-eye]");
  if (!eye) return;
  const label = `${shown ? "Hide" : "Show"} ${eye.dataset.what ?? "what you typed"}`;
  eye.setAttribute("aria-label", label);
  eye.title = label;
}

function hideIn(root: ParentNode): void {
  for (const input of root.querySelectorAll<HTMLInputElement>(".nz-secret[data-shown] > input")) {
    showSecret(input, false);
  }
}

export function initSecretFields(): void {
  document.addEventListener("click", (event) => {
    const eye =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-secret-eye]")
        : null;
    const input = eye?.closest(".nz-secret")?.querySelector<HTMLInputElement>("input");
    if (input) showSecret(input, input.type === "password");
  });
  // A click on the eye leaves the cursor in the field.
  document.addEventListener("mousedown", (event) => {
    if (event.target instanceof Element && event.target.closest("[data-secret-eye]")) {
      event.preventDefault();
    }
  });
  document.addEventListener("input", (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.value === "" && isSecret(input)) {
      showSecret(input, false);
    }
  });
  // A field a script emptied sends no input event.
  document.addEventListener("focusin", (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.value === "" && isSecret(input)) {
      showSecret(input, false);
    }
  });
  for (const type of ["submit", "reset", "close"]) {
    document.addEventListener(
      type,
      (event) => {
        if (event.target instanceof Element) hideIn(event.target);
      },
      true,
    );
  }
}
