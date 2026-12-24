import { readDomainList, SSO_PROVIDERS } from "../lib/sso-providers.ts";
import { asApiError, callApi, formBody, refreshPage, sendForm, showFormError } from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * Settings → Sign-in & security (spec 49.4, 49.6): "Test sign-in" goes to the identity provider
 * and back, a new SCIM token is shown once, and the single sign-on form shows only what the
 * chosen provider and protocol need. Everything else on the page is plain forms (client/api.ts).
 */

function busy(button: HTMLElement, on: boolean): void {
  if (on) button.setAttribute("aria-disabled", "true");
  else button.removeAttribute("aria-disabled");
}

async function test(button: HTMLElement): Promise<void> {
  busy(button, true);
  try {
    const { url } = await callApi<{ url: string }>("POST", "/workspace/security/sso/test");
    location.assign(url);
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
    access.hidden = !adds || picked(form, "newRole") !== "member";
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
  const issuer = form.querySelector<HTMLInputElement>('[name="issuer"]');
  if (issuer && provider.oidc) {
    issuer.placeholder = provider.oidc.issuer;
    const fixed = provider.key === "google" ? provider.oidc.issuer : "";
    if (issuer.value === "" || issuer.value === "https://accounts.google.com") issuer.value = fixed;
  }
}

async function save(form: HTMLFormElement): Promise<void> {
  // The picked provider is only the page's. What was typed in a part that is now hidden (the
  // other protocol, the metadata beside the three values) stays out.
  const { provider: _provider, domains, ...rest } = formBody(form);
  for (const field of form.querySelectorAll<HTMLInputElement>("[data-sso-kind] [name]")) {
    if (field.closest("[hidden]")) delete rest[field.name];
  }
  const saved = await sendForm(form, { ...rest, domains: readDomainList(String(domains ?? "")) });
  if (saved) location.assign(form.dataset.back ?? "/");
}

export function initCompanySignIn(): void {
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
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
    if (!form.hasAttribute("data-busy")) void save(form);
  });
}
