import type { Capability } from "@nearzero/shared";
import { emptyScope, grantSources } from "../lib/access-tree.ts";
import {
  chosenCount,
  FINISH_POLICY_FIRST,
  keptPoliciesNote,
  POLICY_NAME_REQUIRED,
  policyIndex,
  policyName,
} from "../lib/add-user.ts";
import { browserCopyEnvironment, COPIED_MESSAGE, copyText } from "../lib/copy-text.ts";
import type { AccessScope, MemberAccess } from "../lib/data/types.ts";
import { generatePassword } from "../lib/passwords.ts";
import { fillEditor, readEditor, showSources } from "./access-editor.ts";
import {
  asApiError,
  callApi,
  clearErrors,
  formBody,
  refreshPage,
  showErrors,
  showFormError,
} from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * Settings → Members & access (spec 04 4.7): the People filter, Add user (invite or set a
 * password, with policies and "New policy", spec 32.6) and its results, invitation links and
 * resends, a member's access with "From <policy>" marks, the policy dialog, and the invitation
 * emails dialog.
 */

interface PolicyData {
  id: string;
  name: string;
  description: string;
  capabilities: Capability[];
  scope: AccessScope;
}

interface Delivery {
  emailed: boolean;
  reason?: string;
  link: string;
}

function policies(): PolicyData[] {
  const raw = document.getElementById("nz-policies-data")?.textContent ?? "[]";
  try {
    return JSON.parse(raw) as PolicyData[];
  } catch {
    return [];
  }
}

function dialog(id: string): HTMLDialogElement | null {
  const element = document.getElementById(id);
  return element instanceof HTMLDialogElement ? element : null;
}

// ---------- People filter and tabs

function filterPeople(input: HTMLInputElement): void {
  const root = input.closest<HTMLElement>("[data-people]");
  if (!root) return;
  const query = input.value.trim().toLowerCase();
  let shown = 0;
  for (const row of root.querySelectorAll<HTMLElement>("[data-people-row]")) {
    const match = !query || (row.dataset.search ?? "").includes(query);
    row.hidden = !match;
    if (match) shown++;
  }
  const none = root.querySelector<HTMLElement>("[data-people-no-match]");
  if (none) none.hidden = shown > 0 || !query;
}

// ---------- Invitation links

function openLinkDialog(link: string, text: string, opener?: Element | null): void {
  const box = dialog("nz-invitation-link");
  if (!box) return;
  const url = box.querySelector<HTMLElement>("[data-invitation-link-url]");
  if (url) {
    url.textContent = link;
    url.title = link;
  }
  const copy = box.querySelector<HTMLElement>("[data-invitation-link-copy]");
  if (copy) copy.dataset.copy = link;
  const note = box.querySelector<HTMLElement>("[data-invitation-link-text]");
  if (note) note.textContent = text;
  openDialog(box, opener);
}

async function copyInvitationLink(button: HTMLElement): Promise<void> {
  const id = button.dataset.invitationCopy ?? "";
  const email = button.dataset.invitationEmail ?? "";
  try {
    const { link } = await callApi<{ link: string }>(
      "GET",
      `/workspace/invitations/${encodeURIComponent(id)}/link`,
    );
    if (await copyText(link, browserCopyEnvironment())) {
      showToast(COPIED_MESSAGE, { tone: "success" });
    } else {
      openLinkDialog(link, `Send this link to ${email}.`, button);
    }
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  }
}

async function resendInvitation(button: HTMLElement): Promise<void> {
  const id = button.dataset.invitationResend ?? "";
  const email = button.dataset.invitationEmail ?? "";
  button.setAttribute("aria-disabled", "true");
  try {
    const { delivery } = await callApi<{ delivery: Delivery }>(
      "POST",
      `/workspace/invitations/${encodeURIComponent(id)}/resend`,
    );
    if (delivery.emailed) {
      showToast(`Emailed to ${email}.`, { tone: "success" });
      await refreshPage();
    } else {
      // Not emailed: the link dialog opens instead (spec 04 4.5).
      openLinkDialog(
        delivery.link,
        delivery.reason ?? `Not emailed. Send this link to ${email} yourself.`,
        button,
      );
      dialog("nz-invitation-link")?.setAttribute("data-refresh-on-close", "");
    }
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

// ---------- Add user

function addRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-add-user]");
}

function syncAddUser(root: HTMLElement): void {
  const form = root.querySelector<HTMLFormElement>("[data-add-user-form]");
  if (!form) return;
  const mode =
    form.querySelector<HTMLInputElement>("[data-add-mode]:checked")?.value === "password"
      ? "password"
      : "invite";
  const role = form.querySelector<HTMLInputElement>("[data-add-role]:checked")?.value ?? "member";
  const password = form.querySelector<HTMLElement>("[data-add-password]");
  if (password) password.hidden = mode !== "password";
  const note = form.querySelector<HTMLElement>("[data-add-invite-only]");
  if (note) note.hidden = mode === "password";
  // Policies are for members only; the API refuses them for admins.
  const policyBox = form.querySelector<HTMLElement>("[data-add-policies]");
  if (policyBox) policyBox.hidden = role !== "member";
  const submit = form.querySelector<HTMLElement>("[data-add-submit]");
  if (submit)
    submit.textContent =
      mode === "password" ? "Add user" : (root.dataset.inviteLabel ?? "Send invitation");
}

function resultField(label: string, value: string, secret = false): HTMLElement {
  const row = document.createElement("div");
  row.className = "nz-result-field";
  const name = document.createElement("span");
  name.className = "nz-dim";
  name.textContent = label;
  const text = document.createElement("code");
  text.className = "nz-url-text";
  text.textContent = value;
  if (secret) text.dataset.secret = "";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "nz-btn nz-btn--outline";
  copy.dataset.copy = value;
  copy.setAttribute("aria-label", `Copy ${label.toLowerCase()}`);
  copy.textContent = "Copy";
  row.append(name, text, copy);
  return row;
}

function showAddResult(
  root: HTMLElement,
  input: { title: string; text: string; fields: HTMLElement[] },
): void {
  const form = root.querySelector<HTMLFormElement>("[data-add-user-form]");
  const result = root.querySelector<HTMLElement>("[data-add-result]");
  if (!form || !result) return;
  form.hidden = true;
  result.hidden = false;
  const title = result.querySelector<HTMLElement>("[data-add-result-title]");
  if (title) title.textContent = input.title;
  const text = result.querySelector<HTMLElement>("[data-add-result-text]");
  if (text) text.textContent = input.text;
  result.querySelector<HTMLElement>("[data-add-result-fields]")?.replaceChildren(...input.fields);
  root.closest("dialog")?.setAttribute("data-refresh-on-close", "");
  result.querySelector<HTMLElement>("[data-dialog-close]")?.focus();
}

/**
 * Shows or hides Add user's password, and the Show button says what it does next (spec 32.38).
 * Show, Generate (which shows what it made) and reopening the dialog all go through here, so
 * the button never says Show over a password already shown, or the reverse.
 */
function showPassword(root: ParentNode, shown: boolean): void {
  const input = root.querySelector<HTMLInputElement>("#nz-add-user-password");
  if (input) input.type = shown ? "text" : "password";
  const button = root.querySelector<HTMLElement>("[data-password-show]");
  if (!button) return;
  button.setAttribute("aria-pressed", shown ? "true" : "false");
  const label = button.querySelector<HTMLElement>("[data-password-show-label]");
  if (label) label.textContent = shown ? "Hide" : "Show";
}

function resetAddUser(root: HTMLElement): void {
  const form = root.querySelector<HTMLFormElement>("[data-add-user-form]");
  const result = root.querySelector<HTMLElement>("[data-add-result]");
  if (form) {
    form.reset();
    clearErrors(form);
    form.hidden = false;
  }
  if (result) result.hidden = true;
  showPassword(root, false);
  closeInlinePolicy(root, false);
  createdHere.delete(root);
  showKeptPolicies(root);
  syncAddUser(root);
}

// ---------- Add user: New policy (spec 32.6)

/** Names of the policies made in this Add user dialog since it opened. */
const createdHere = new WeakMap<HTMLElement, string[]>();

function inlinePolicy(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>("[data-inline-policy]");
}

/** Open and on screen: not closed, and not hidden with the policies (an admin's role). */
function inlinePolicyOpen(root: HTMLElement): boolean {
  const box = inlinePolicy(root);
  return box !== null && !box.hidden && box.closest("[hidden]") === null;
}

function updateChosenCount(fold: HTMLElement): void {
  const count = fold.querySelectorAll("[data-capability]:checked").length;
  const badge = fold.querySelector<HTMLElement>("[data-capability-count]");
  if (!badge) return;
  badge.textContent = chosenCount(count);
  badge.hidden = count === 0;
}

function clearInlineErrors(box: HTMLElement): void {
  const name = box.querySelector<HTMLInputElement>("[data-inline-policy-name]");
  name?.removeAttribute("aria-invalid");
  const slot = box.querySelector<HTMLElement>("[data-field-error]");
  if (slot) {
    slot.textContent = "";
    slot.hidden = true;
  }
  const general = box.querySelector<HTMLElement>("[data-inline-policy-error]");
  if (general) {
    general.textContent = "";
    general.hidden = true;
  }
}

function inlineError(box: HTMLElement, message: string, field: boolean): void {
  clearInlineErrors(box);
  const name = box.querySelector<HTMLInputElement>("[data-inline-policy-name]");
  if (field && name) {
    const slot = box.querySelector<HTMLElement>("[data-field-error]");
    name.setAttribute("aria-invalid", "true");
    if (slot) {
      slot.textContent = message;
      slot.hidden = false;
    }
    name.focus();
    return;
  }
  const general = box.querySelector<HTMLElement>("[data-inline-policy-error]");
  if (general) {
    general.textContent = message;
    general.hidden = false;
    general.scrollIntoView?.({ block: "nearest" });
  }
}

function resetInlinePolicy(box: HTMLElement): void {
  const name = box.querySelector<HTMLInputElement>("[data-inline-policy-name]");
  if (name) name.value = "";
  for (const input of box.querySelectorAll<HTMLInputElement>("[data-capability]")) {
    input.checked = false;
  }
  for (const fold of box.querySelectorAll<HTMLElement>("[data-capability-fold]")) {
    updateChosenCount(fold);
  }
  clearInlineErrors(box);
}

function setPolicyButton(root: HTMLElement, open: boolean): HTMLElement | null {
  const actions = root.querySelector<HTMLElement>("[data-add-policy-actions]");
  if (actions) actions.hidden = open;
  const button = root.querySelector<HTMLElement>("[data-add-policy-new]");
  button?.setAttribute("aria-expanded", open ? "true" : "false");
  return button;
}

function openInlinePolicy(root: HTMLElement): void {
  const box = inlinePolicy(root);
  if (!box) return;
  resetInlinePolicy(box);
  box.hidden = false;
  // The groups fold on phones and start open on wider screens.
  const phone = window.matchMedia("(max-width: 639.98px)").matches;
  for (const fold of box.querySelectorAll<HTMLDetailsElement>("[data-capability-fold]")) {
    fold.open = !phone;
  }
  setPolicyButton(root, true);
  box.querySelector<HTMLInputElement>("[data-inline-policy-name]")?.focus();
}

/** Cancel: the new policy is discarded; the rest of the dialog stays as it was. */
function closeInlinePolicy(root: HTMLElement, focusButton: boolean): void {
  const box = inlinePolicy(root);
  if (!box || box.hidden) return;
  resetInlinePolicy(box);
  box.hidden = true;
  const button = setPolicyButton(root, false);
  if (focusButton) button?.focus();
}

/** Adds a just-made policy to the list, ticked, where the server would list it. */
function addPolicyChoice(
  root: HTMLElement,
  policy: { id: string; name: string },
): HTMLInputElement {
  const list = root.querySelector<HTMLElement>("[data-add-policy-list]");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.name = "policyIds";
  input.value = policy.id;
  input.dataset.json = "list";
  input.checked = true;
  const label = document.createElement("label");
  label.className = "nz-check";
  const name = document.createElement("span");
  name.textContent = policy.name;
  label.append(input, name);
  if (list) {
    const rows = Array.from(list.querySelectorAll<HTMLElement>(":scope > label"));
    const names = rows.map((row) => row.textContent?.trim() ?? "");
    list.insertBefore(label, rows[policyIndex(names, policy.name)] ?? null);
  }
  const empty = root.querySelector<HTMLElement>("[data-add-policy-empty]");
  if (empty) empty.hidden = true;
  return input;
}

function showKeptPolicies(root: HTMLElement): void {
  const note = root.querySelector<HTMLElement>("[data-add-policy-kept]");
  if (!note) return;
  const text = keptPoliciesNote(createdHere.get(root) ?? []);
  note.textContent = text ?? "";
  note.hidden = text === null;
}

async function saveInlinePolicy(root: HTMLElement, form: HTMLFormElement): Promise<void> {
  const box = inlinePolicy(root);
  if (!box) return;
  const nameInput = box.querySelector<HTMLInputElement>("[data-inline-policy-name]");
  const name = policyName(nameInput?.value ?? "");
  if (!name) {
    inlineError(box, POLICY_NAME_REQUIRED, true);
    return;
  }
  clearInlineErrors(box);
  // The Access policies tab's own route and rules: a name and capabilities, reaching nothing
  // until projects, servers, Git accounts and the other kinds are chosen there (spec 32.13).
  const capabilities = Array.from(box.querySelectorAll<HTMLInputElement>("[data-capability]"))
    .filter((input) => input.checked)
    .map((input) => input.value);
  form.setAttribute("data-busy", "");
  const save = document.querySelector<HTMLElement>(`button[type="submit"][form="${form.id}"]`);
  save?.setAttribute("aria-disabled", "true");
  try {
    const { policy } = await callApi<{ policy: { id: string; name: string } }>(
      "POST",
      "/workspace/policies",
      { name, capabilities },
    );
    const choice = addPolicyChoice(root, policy);
    createdHere.set(root, [...(createdHere.get(root) ?? []), policy.name]);
    // The page's lists (Access policies, a member's access) catch up when the dialog closes.
    root.closest("dialog")?.setAttribute("data-refresh-on-close", "");
    closeInlinePolicy(root, false);
    choice.focus();
    showToast(`Policy created: ${policy.name}`, { tone: "success" });
  } catch (error) {
    const problem = asApiError(error);
    const field = problem.fields.name;
    inlineError(box, field ?? problem.message, field !== undefined);
  } finally {
    form.removeAttribute("data-busy");
    save?.removeAttribute("aria-disabled");
  }
}

async function submitAddUser(form: HTMLFormElement): Promise<void> {
  const root = addRoot();
  if (!root) return;
  // Making a policy and adding the person are two steps: one at a time.
  const box = inlinePolicy(root);
  if (box && inlinePolicyOpen(root)) {
    inlineError(box, FINISH_POLICY_FIRST, false);
    box.querySelector<HTMLInputElement>("[data-inline-policy-name]")?.focus();
    for (const button of form.querySelectorAll('button[type="submit"]'))
      button.removeAttribute("aria-disabled");
    return;
  }
  // The note about kept policies belongs to a failed try; a new one starts without it.
  const note = root.querySelector<HTMLElement>("[data-add-policy-kept]");
  if (note) note.hidden = true;
  const body = formBody(form) as {
    mode?: string;
    email: string;
    role: string;
    policyIds?: string[];
    password?: string;
  };
  const mode = body.mode === "password" ? "password" : "invite";
  const payload: Record<string, unknown> = {
    email: body.email,
    role: body.role,
    policyIds: body.role === "member" ? (body.policyIds ?? []) : [],
  };
  form.setAttribute("data-busy", "");
  try {
    if (mode === "password") {
      payload.password = body.password ?? "";
      const answer = await callApi<{ signIn: { address: string; email: string } }>(
        "POST",
        "/workspace/members",
        payload,
      );
      showAddResult(root, {
        title: `${answer.signIn.email} can sign in now`,
        text: "Send them these sign-in details. They finish their profile when they first sign in.",
        fields: [
          resultField("Address", answer.signIn.address),
          resultField("Email", answer.signIn.email),
          resultField("Password", String(payload.password), true),
        ],
      });
      return;
    }
    const answer = await callApi<{ delivery: Delivery }>("POST", "/workspace/invitations", payload);
    const { delivery } = answer;
    showAddResult(root, {
      title: delivery.emailed
        ? `Emailed to ${body.email}.`
        : `Invitation created for ${body.email}`,
      text: delivery.emailed
        ? "They can also use this link. It works only for their address and lasts 7 days."
        : (delivery.reason ?? "Not emailed: email isn't set up for this workspace or this server."),
      fields: [resultField("Link", delivery.link)],
    });
  } catch (error) {
    showErrors(form, asApiError(error));
    // A policy made here was saved on its own, so it stays; the dialog says so (spec 32.6).
    showKeptPolicies(root);
  } finally {
    form.removeAttribute("data-busy");
    for (const button of form.querySelectorAll('button[type="submit"]'))
      button.removeAttribute("aria-disabled");
  }
}

// ---------- A member's access

let accessTarget: { personId: string; name: string } | null = null;

function accessForm(): HTMLFormElement | null {
  return document.querySelector<HTMLFormElement>("[data-member-access-form]");
}

function updateSources(form: HTMLFormElement): void {
  const attached = new Set(
    Array.from(form.querySelectorAll<HTMLInputElement>("[data-access-policy]"))
      .filter((input) => input.checked)
      .map((input) => input.value),
  );
  const editor = form.querySelector<HTMLElement>("[data-access-editor]");
  if (editor) showSources(editor, grantSources(policies(), attached));
}

async function openMemberAccess(trigger: HTMLElement): Promise<void> {
  const box = dialog("nz-member-access");
  const form = accessForm();
  if (!box || !form) return;
  const personId = trigger.dataset.memberAccess ?? "";
  const name = trigger.dataset.memberName ?? "";
  accessTarget = { personId, name };
  trigger.closest<HTMLElement>("[popover]")?.hidePopover();
  const title = box.querySelector<HTMLElement>(".nz-dialog-title");
  if (title) title.textContent = `Access for ${name}`;
  const field = form.querySelector<HTMLInputElement>('[name="personId"]');
  if (field) field.value = personId;
  const loading = form.querySelector<HTMLElement>("[data-access-loading]");
  const body = form.querySelector<HTMLElement>("[data-access-body]");
  const save = form.querySelector<HTMLButtonElement>("[data-access-save]");
  if (loading) {
    loading.hidden = false;
    loading.textContent = "Loading their access…";
  }
  if (body) body.hidden = true;
  if (save) save.disabled = true;
  clearErrors(form);
  openDialog(box, trigger);
  try {
    const access = await callApi<MemberAccess>(
      "GET",
      `/workspace/members/${encodeURIComponent(personId)}/access`,
    );
    if (accessTarget?.personId !== personId) return;
    const attached = new Set(access.policies.map((policy) => policy.id));
    for (const input of form.querySelectorAll<HTMLInputElement>("[data-access-policy]")) {
      input.checked = attached.has(input.value);
    }
    const editor = form.querySelector<HTMLElement>("[data-access-editor]");
    if (editor) fillEditor(editor, access.direct);
    updateSources(form);
    if (loading) loading.hidden = true;
    if (body) body.hidden = false;
    if (save) save.disabled = false;
    form.querySelector<HTMLElement>("[data-access-policy], [data-capability]")?.focus();
  } catch (error) {
    if (loading) loading.hidden = true;
    showFormError(form, asApiError(error).message);
  }
}

async function saveMemberAccess(form: HTMLFormElement): Promise<void> {
  if (!accessTarget) return;
  const editor = form.querySelector<HTMLElement>("[data-access-editor]");
  if (!editor) return;
  const grants = readEditor(editor);
  const policyIds = Array.from(form.querySelectorAll<HTMLInputElement>("[data-access-policy]"))
    .filter((input) => input.checked)
    .map((input) => input.value);
  form.setAttribute("data-busy", "");
  try {
    await callApi("PUT", `/workspace/members/${encodeURIComponent(accessTarget.personId)}/access`, {
      policyIds,
      capabilities: grants.capabilities,
      scope: grants.scope,
    });
    showToast(`Access saved for ${accessTarget.name}`, { tone: "success" });
    form.closest("dialog")?.close();
    await refreshPage();
  } catch (error) {
    showErrors(form, asApiError(error));
  } finally {
    form.removeAttribute("data-busy");
    for (const button of form.querySelectorAll('button[type="submit"]'))
      button.removeAttribute("aria-disabled");
  }
}

// ---------- Policies

const DEVELOPERS_EXAMPLE: Omit<PolicyData, "id"> = {
  name: "Developers",
  description: "Builds and deploys the team's apps.",
  capabilities: [
    "projects.create",
    "environments.create",
    "services.create",
    "git.connect-own",
    "ssh-keys.use",
  ],
  scope: { ...emptyScope(), allServers: true, allSshKeys: true },
};

function openPolicy(trigger: HTMLElement, policy: Omit<PolicyData, "id"> & { id?: string }): void {
  const box = dialog("nz-policy");
  const form = box?.querySelector<HTMLFormElement>("[data-policy-form]");
  if (!box || !form) return;
  form.reset();
  clearErrors(form);
  const title = box.querySelector<HTMLElement>(".nz-dialog-title");
  if (title) title.textContent = policy.id ? `Edit ${policy.name}` : "New policy";
  const set = (name: string, value: string) => {
    const field = form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
    if (field) field.value = value;
  };
  set("policyId", policy.id ?? "");
  set("name", policy.name);
  set("description", policy.description);
  const editor = form.querySelector<HTMLElement>("[data-access-editor]");
  if (editor) fillEditor(editor, { capabilities: policy.capabilities, scope: policy.scope });
  openDialog(box, trigger);
}

async function savePolicy(form: HTMLFormElement): Promise<void> {
  const editor = form.querySelector<HTMLElement>("[data-access-editor]");
  if (!editor) return;
  const fields = formBody(form) as { policyId?: string; name: string; description: string };
  const grants = readEditor(editor);
  const body = {
    name: fields.name,
    description: fields.description,
    capabilities: grants.capabilities,
    scope: grants.scope,
  };
  form.setAttribute("data-busy", "");
  try {
    if (fields.policyId) {
      await callApi("PUT", `/workspace/policies/${encodeURIComponent(fields.policyId)}`, body);
    } else {
      await callApi("POST", "/workspace/policies", body);
    }
    showToast(fields.policyId ? "Policy saved" : "Policy created", { tone: "success" });
    form.closest("dialog")?.close();
    const url = new URL(location.href);
    url.searchParams.set("tab", "policies");
    history.replaceState(history.state, "", url);
    await refreshPage();
  } catch (error) {
    showErrors(form, asApiError(error));
  } finally {
    form.removeAttribute("data-busy");
    for (const button of form.querySelectorAll('button[type="submit"]'))
      button.removeAttribute("aria-disabled");
  }
}

// ---------- Wiring

export function initMembers(): void {
  document.addEventListener("input", (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.matches("[data-people-filter]")) {
      filterPeople(input);
    }
  });

  document.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;
    if (input.matches("[data-add-mode], [data-add-role]")) {
      const root = addRoot();
      if (root) syncAddUser(root);
    } else if (input.matches("[data-capability-fold] [data-capability]")) {
      const fold = input.closest<HTMLElement>("[data-capability-fold]");
      if (fold) updateChosenCount(fold);
    } else if (input.matches("[data-access-policy]")) {
      const form = input.closest<HTMLFormElement>("form");
      if (form) updateSources(form);
    } else if (input.matches("[data-email-provider]")) {
      const form = input.closest<HTMLFormElement>("form");
      for (const section of form?.querySelectorAll<HTMLElement>("[data-provider-fields]") ?? []) {
        section.hidden = section.dataset.providerFields !== input.value;
      }
    }
  });

  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    if (!target) return;
    const copy = target.closest<HTMLElement>("[data-invitation-copy]");
    if (copy) {
      void copyInvitationLink(copy);
      return;
    }
    const resend = target.closest<HTMLElement>("[data-invitation-resend]");
    if (resend) {
      void resendInvitation(resend);
      return;
    }
    const access = target.closest<HTMLElement>("[data-member-access]");
    if (access) {
      event.preventDefault();
      void openMemberAccess(access);
      return;
    }
    const show = target.closest<HTMLElement>("[data-password-show]");
    if (show) {
      const root = show.closest<HTMLElement>("[data-add-user]") ?? document;
      const input = root.querySelector<HTMLInputElement>("#nz-add-user-password");
      if (input) showPassword(root, input.type === "password");
      return;
    }
    const generate = target.closest<HTMLElement>("[data-password-generate]");
    if (generate) {
      const root = generate.closest<HTMLElement>("[data-add-user]") ?? document;
      const input = root.querySelector<HTMLInputElement>("#nz-add-user-password");
      if (input) {
        input.value = generatePassword((count) => crypto.getRandomValues(new Uint8Array(count)));
        showPassword(root, true);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return;
    }
    if (target.closest("[data-add-policy-new]")) {
      const root = addRoot();
      if (root) openInlinePolicy(root);
      return;
    }
    if (target.closest("[data-inline-policy-cancel]")) {
      const root = addRoot();
      if (root) closeInlinePolicy(root, true);
      return;
    }
    if (target.closest("[data-add-another]")) {
      const root = addRoot();
      if (root) {
        resetAddUser(root);
        root.querySelector<HTMLElement>("#nz-add-user-email")?.focus();
      }
      return;
    }
    const newPolicy = target.closest<HTMLElement>("[data-policy-new]");
    if (newPolicy) {
      openPolicy(newPolicy, { name: "", description: "", capabilities: [], scope: emptyScope() });
      return;
    }
    const example = target.closest<HTMLElement>("[data-policy-example]");
    if (example) {
      openPolicy(example, DEVELOPERS_EXAMPLE);
      return;
    }
    const edit = target.closest<HTMLElement>("[data-policy-edit]");
    if (edit) {
      const found = policies().find((policy) => policy.id === edit.dataset.policyEdit);
      if (found) openPolicy(edit, found);
      return;
    }
    // Remembers the tab in the address, so reloading after a change stays on it.
    const tab = target.closest<HTMLElement>('#nz-members-tabs [role="tab"]');
    if (tab) {
      const url = new URL(location.href);
      if (tab.id.endsWith("-policies")) url.searchParams.set("tab", "policies");
      else url.searchParams.delete("tab");
      history.replaceState(history.state, "", url);
    }
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.matches("[data-add-user-form]")) {
      event.preventDefault();
      if (!form.hasAttribute("data-busy")) void submitAddUser(form);
    } else if (form.matches("[data-inline-policy-form]")) {
      event.preventDefault();
      const root = addRoot();
      if (root && !form.hasAttribute("data-busy")) void saveInlinePolicy(root, form);
    } else if (form.matches("[data-member-access-form]")) {
      event.preventDefault();
      if (!form.hasAttribute("data-busy")) void saveMemberAccess(form);
    } else if (form.matches("[data-policy-form]")) {
      event.preventDefault();
      if (!form.hasAttribute("data-busy")) void savePolicy(form);
    }
  });

  // Escape inside New policy closes only the new policy, as its Cancel does (spec 32.6).
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as Element | null;
      if (!target?.closest?.("[data-inline-policy]")) return;
      const root = addRoot();
      if (!root || !inlinePolicyOpen(root)) return;
      event.preventDefault();
      event.stopPropagation();
      closeInlinePolicy(root, true);
    },
    true,
  );

  // The email dialog, and API keys' Resend card (the same setting, spec 32.7): a saved setting
  // whose test failed is still saved, but says so.
  document.addEventListener("nz:api-success", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.dataset.apiThen !== "email") return;
    const answer = (event as CustomEvent<{ testSent?: boolean; message?: string }>).detail ?? {};
    showToast(answer.message ?? "Saved.", {
      tone: answer.testSent === false ? "error" : "success",
      persist: answer.testSent === false,
    });
    form.closest("dialog")?.close();
    void refreshPage();
  });

  // Dialogs that showed a result reload the page's lists when they close.
  document.addEventListener(
    "close",
    (event) => {
      const box = event.target;
      if (!(box instanceof HTMLDialogElement)) return;
      if (box.id === "nz-member-access") accessTarget = null;
      if (box.id === "nz-add-user") {
        const root = addRoot();
        if (root) resetAddUser(root);
      }
      if (box.hasAttribute("data-refresh-on-close")) {
        box.removeAttribute("data-refresh-on-close");
        void refreshPage();
      }
    },
    true,
  );

  document.addEventListener("astro:page-load", () => {
    const root = addRoot();
    if (root) syncAddUser(root);
    const filter = document.querySelector<HTMLInputElement>("[data-people-filter]");
    if (filter?.value) filterPeople(filter);
  });
}
