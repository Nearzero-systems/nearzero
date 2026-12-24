import { readDomainList, SSO_PROVIDERS } from "../lib/sso-providers.ts";
import {
  asApiError,
  callApi,
  clearErrors,
  formBody,
  refreshPage,
  sendForm,
  setBusy,
  showFormError,
} from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * Settings → Sign-in & security (spec 49.4, 49.6): "Test sign-in" goes to the identity provider
 * and back, a new SCIM token is shown once, and the single sign-on form shows only what the
 * chosen provider and protocol need and goes straight on to the test once it is saved. Everything
 * else on the page is plain forms (client/api.ts).
 */

function busy(button: HTMLElement, on: boolean): void {
  if (on) button.setAttribute("aria-disabled", "true");
  else button.removeAttribute("aria-disabled");
}

/** The submit under way came from the "Save" button. */
let saveOnly = false;

/** This page was left for the identity provider. */
let atProvider = false;

/**
 * Begins a test and goes to the identity provider. A provider that refuses shows its own error
 * and sends nobody back, so Back opens `home`, the page that says what to check, as it is by then.
 */
async function beginTest(home: string): Promise<void> {
  const { url } = await callApi<{ url: string }>("POST", "/workspace/security/sso/test");
  atProvider = true;
  history.replaceState(history.state, "", home);
  location.assign(url);
}

async function test(button: HTMLElement): Promise<void> {
  busy(button, true);
  try {
    await beginTest(`${location.pathname}#single-sign-on`);
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
    busy(button, false);
  }
}

async function makeToken(button: HTMLElement): Promise<void> {
  busy(button, true);
  try {
    const answer = await callApi<{ token: string; url: string; message: string }>(
      "POST",
      "/workspace/security/scim/token",
    );
    button.closest("dialog")?.close();
    const dialog = document.querySelector<HTMLDialogElement>("#nz-sec-scim-token");
    const put = (text: string, copy: string, value: string) => {
      const shown = dialog?.querySelector<HTMLElement>(text);
      const copied = dialog?.querySelector<HTMLElement>(copy);
      if (shown) shown.textContent = value;
      if (copied) copied.dataset.copy = value;
    };
    put("[data-scim-url]", "[data-scim-copy-url]", answer.url);
    put("[data-scim-secret]", "[data-scim-copy-token]", answer.token);
    showToast(answer.message, { tone: "success" });
    if (dialog) openDialog(dialog);
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    busy(button, false);
  }
}

const picked = (form: HTMLFormElement, name: string): string =>
  form.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value ?? "";

/** Shows the parts of the form the chosen provider and protocol need. */
function arrange(form: HTMLFormElement): void {
  const kind = picked(form, "kind");
  const provider = picked(form, "provider");
  for (const part of form.querySelectorAll<HTMLElement>("[data-sso-kind]")) {
    part.hidden = part.dataset.ssoKind !== kind;
  }
  for (const part of form.querySelectorAll<HTMLElement>("[data-sso-guide]")) {
    part.hidden = part.dataset.ssoGuide !== `${provider}-${kind}`;
  }
  const typed = form.querySelector<HTMLDetailsElement>("[data-sso-typed]")?.open ?? false;
  // The metadata or the three values, never both: what is hidden is neither checked nor sent.
  for (const part of form.querySelectorAll<HTMLElement>("[data-sso-metadata]")) part.hidden = typed;
  for (const part of form.querySelectorAll<HTMLElement>("[data-sso-typed-fields]")) {
    part.hidden = !typed;
  }
  const access = form.querySelector<HTMLElement>("[data-sso-policies]");
  if (access) {
    const adds = form.querySelector<HTMLInputElement>('[name="addPeople"]')?.checked ?? true;
    access.hidden = !adds || picked(form, "newRole") === "admin";
    const role = form.querySelector<HTMLElement>("[data-sso-role]");
    if (role) role.hidden = !adds;
  }
}

/** A provider's name and issuer fill in while nobody typed their own. */
function follow(form: HTMLFormElement): void {
  const provider = SSO_PROVIDERS.find((item) => item.key === picked(form, "provider"));
  if (!provider) return;
  const name = form.querySelector<HTMLInputElement>('[name="name"]');
  if (name && (name.value === "" || SSO_PROVIDERS.some((item) => item.name === name.value))) {
    name.value = provider.name;
  }
  // The issuer goes by the provider's own word for it; Google's is always the same.
  const { issuer } = provider.oidc;
  const field = form.querySelector<HTMLInputElement>('[name="issuer"]');
  const label = form.querySelector<HTMLElement>(`label[for="${field?.id}"]`);
  const part = field?.closest<HTMLElement>("[data-sso-issuer]");
  if (part) part.hidden = issuer === null;
  if (!field || !label || !issuer) return;
  label.textContent = issuer.label;
  field.placeholder = issuer.example;
  field.dataset.required = issuer.missing;
  // One provider's address or ID means nothing to the next.
  field.value = "";
  clearErrors(form);
}

async function save(form: HTMLFormElement, thenTest: boolean): Promise<void> {
  // The picked provider is only the page's. What was typed in a part that is now hidden (the
  // other protocol, the metadata beside the three values) stays out.
  const { provider: key, domains, ...rest } = formBody(form);
  for (const field of form.querySelectorAll<HTMLInputElement>("[data-sso-kind] [name]")) {
    if (field.closest("[hidden]")) delete rest[field.name];
  }
  const fixed = SSO_PROVIDERS.find((item) => item.key === key)?.oidc.fixed;
  if (rest.kind === "oidc" && fixed) rest.issuer = fixed;
  const saved = await sendForm(form, { ...rest, domains: readDomainList(String(domains ?? "")) });
  if (!saved) return;
  const back = form.dataset.back ?? "/";
  if (!thenTest) {
    location.assign(back);
    return;
  }
  setBusy(form, true);
  try {
    await beginTest(back);
  } catch (error) {
    setBusy(form, false);
    showFormError(form, `It's saved, but the test couldn't start. ${asApiError(error).message}`);
  }
}

export function initCompanySignIn(): void {
  // Back from the provider can show this page as it was left, and it is out of date by then.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && atProvider) location.reload();
  });

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    // "Save" beside "Save and test sign-in": the same form, checked the same way.
    const saver = target?.closest<HTMLButtonElement>('button[type="button"][data-sso-save]');
    if (saver?.form) {
      saveOnly = true;
      saver.form.requestSubmit();
      saveOnly = false;
      return;
    }
    const button = target?.closest<HTMLElement>("[data-sso-test], [data-scim-token]");
    if (!button || button.getAttribute("aria-disabled") === "true") return;
    void (button.matches("[data-sso-test]") ? test(button) : makeToken(button));
  });

  // The token is gone with its dialog, and the page then shows provisioning as on.
  document.addEventListener(
    "close",
    (event) => {
      const dialog = event.target;
      if (!(dialog instanceof HTMLDialogElement) || dialog.id !== "nz-sec-scim-token") return;
      const secret = dialog.querySelector<HTMLElement>("[data-scim-secret]");
      const copy = dialog.querySelector<HTMLElement>("[data-scim-copy-token]");
      if (secret) secret.textContent = "";
      if (copy) copy.dataset.copy = "";
      void refreshPage();
    },
    true,
  );

  document.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;
    const form = input.closest<HTMLFormElement>("[data-sso-form]");
    if (!form) return;
    if (input.matches("[data-sso-file]")) {
      const file = input.files?.[0];
      const into = form.querySelector<HTMLTextAreaElement>('[name="metadata"]');
      input.value = "";
      if (!file || !into) return;
      if (file.size > 400_000) {
        showFormError(form, "That file is too large to be a provider's metadata.");
        return;
      }
      void file.text().then((text) => {
        into.value = text;
        into.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return;
    }
    if (input.name === "provider") follow(form);
    arrange(form);
  });

  document.addEventListener(
    "toggle",
    (event) => {
      const fold = event.target;
      if (!(fold instanceof HTMLElement) || !fold.matches("[data-sso-typed]")) return;
      const form = fold.closest<HTMLFormElement>("[data-sso-form]");
      if (form) arrange(form);
    },
    true,
  );

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-sso-form]")) return;
    event.preventDefault();
    if (form.hasAttribute("data-busy")) return;
    void save(form, !saveOnly && !(event.submitter?.hasAttribute("data-sso-save") ?? false));
  });
}
