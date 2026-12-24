import type { FirewallConfig, FirewallView } from "@nearzero/shared";
import {
  addressRowHtml,
  blankRule,
  canDelete,
  draftChanges,
  draftChangesText,
  type FirewallAddress,
  type FirewallClientData,
  type FirewallRule,
  hasAddress,
  inList,
  inRunOrder,
  isAddressOrRange,
  isRuleDomain,
  isScannerPath,
  KIND_LABELS,
  NO_COUNTS_NOTE,
  plural,
  type RuleKind,
  ruleChanges,
  ruleProblem,
  ruleRowHtml,
  ruleToConfig,
  SCANNER_PATH_HINT,
} from "../lib/firewall.ts";
import { iconSvg } from "../lib/icons.ts";
import { asApiError, callApi, refreshPage } from "./api.ts";
import { showToast } from "./toasts.ts";

/**
 * Firewall pages in the browser (Infrastructure → Firewall, spec 37.2). Every change on a page
 * (Save change in the rule editor, a rule's switch, an address added or removed, Save settings)
 * is saved at once as the server's draft (PUT /servers/:id/firewall/draft), which the frame's bar
 * then counts; Discard and Publish act on the whole draft, and Strict mode applies at once. In
 * the development sample (?sample) nothing is sent: the page changes alone. Every listener is on
 * the document, so in-app navigation needs nothing more.
 */

// ---------- The server's draft (the frame's JSON)

interface FrameState {
  target: string;
  serverName: string;
  revision: number;
  editable: boolean;
  sample: boolean;
  published: FirewallConfig;
  draft: FirewallConfig;
}

let frameCache: { root: HTMLElement; state: FrameState } | null = null;

function frameState(): FrameState | null {
  const root = document.querySelector<HTMLElement>("[data-fw-page]");
  if (!root) return null;
  if (frameCache?.root === root) return frameCache.state;
  try {
    const text = root.querySelector("[data-fw-state]")?.textContent ?? "";
    const state = JSON.parse(text) as FrameState;
    frameCache = { root, state };
    return state;
  } catch {
    return null;
  }
}

function firewallApi(state: FrameState, path = ""): string {
  return `/servers/${encodeURIComponent(state.target)}/firewall${path}`;
}

/** The bar's count and sentence for the draft as it is now. */
function renderBar(state: FrameState, saved = ""): void {
  const bar = document.querySelector<HTMLElement>("[data-fw-bar]");
  if (!bar) return;
  const parts = draftChanges(state.published, state.draft);
  const text = draftChangesText(parts);
  bar.hidden = parts.length === 0;
  const count = bar.querySelector("[data-fw-bar-count]");
  const sentence = bar.querySelector("[data-fw-bar-text]");
  const savedText = bar.querySelector("[data-fw-bar-saved]");
  if (count) count.textContent = `${text.count}:`;
  if (sentence) sentence.textContent = text.sentence;
  if (savedText && saved) savedText.textContent = saved;
}

/**
 * Saves go one after another, each with the revision the one before it got back, so two switches
 * flipped quickly don't refuse each other; Discard, Publish and Strict mode wait for them.
 */
let saving: Promise<unknown> = Promise.resolve();

/**
 * Saves a change to the draft: `change` edits a copy of the draft as it is when its turn comes,
 * which is sent whole with the revision the page has. A refusal (someone else changed it
 * meanwhile, a value the API won't take) is shown and the page's data is loaded again, so what
 * it shows is what is saved.
 */
function saveDraft(change: (draft: FirewallConfig) => void, message?: string): Promise<boolean> {
  const next = saving.then(() => saveNow(change, message));
  saving = next.catch(() => {});
  return next;
}

async function saveNow(
  change: (draft: FirewallConfig) => void,
  message?: string,
): Promise<boolean> {
  const state = frameState();
  if (!state?.editable) return false;
  const next = structuredClone(state.draft);
  change(next);
  if (state.sample) {
    state.draft = next;
    renderBar(state);
    if (message) showToast(`${message} (sample)`, { tone: "success" });
    return true;
  }
  try {
    const answer = await callApi<{ firewall: FirewallView; message: string }>(
      "PUT",
      firewallApi(state, "/draft"),
      { revision: state.revision, config: next },
    );
    state.revision = answer.firewall.revision;
    state.published = answer.firewall.published;
    state.draft = answer.firewall.draft ?? answer.firewall.published;
    renderBar(state, "Saved just now.");
    if (message) showToast(message, { tone: "success" });
    return true;
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
    await refreshPage();
    return false;
  }
}

/** Discard, Publish and Strict mode: one call, then the page's data again. */
async function act(
  method: string,
  path: string,
  body: Record<string, unknown>,
  button: HTMLButtonElement | null,
): Promise<void> {
  if (!frameState()?.editable) return;
  if (button) button.disabled = true;
  await saving;
  // A save may have moved the revision: read it as it is now.
  const state = frameState();
  if (!state) return;
  const sent = "revision" in body ? { ...body, revision: state.revision } : body;
  let restarting = false;
  try {
    const answer = await callApi<{ message: string; restarting?: boolean }>(
      method,
      firewallApi(state, path),
      sent,
    );
    restarting = answer.restarting === true;
    showToast(answer.message, { tone: "success" });
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    if (button) button.disabled = false;
  }
  if (restarting) await routerBack();
  await refreshPage();
}

/**
 * After a Publish that restarts the server's router: on the Nearzero host this page comes
 * through it, so the page says so and waits until Nearzero answers again.
 */
async function routerBack(): Promise<void> {
  document.querySelector("[data-fw-bar]")?.toggleAttribute("hidden", true);
  const status = document.querySelector("[data-fw-status]");
  if (status) {
    status.textContent = "Applying: the router restarts, so apps don't answer for a few seconds.";
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    await new Promise((resolve) => window.setTimeout(resolve, 2_500));
    const up = await fetch("/api/v1/health", { cache: "no-store" })
      .then((response) => response.ok)
      .catch(() => false);
    if (up) return;
  }
}

interface RulesPage {
  root: HTMLElement;
  data: FirewallClientData;
  /** The rule in the editor and whether it is new; null with the editor closed. */
  editing: { rule: FirewallRule; isNew: boolean } | null;
  next: number;
}

const pages = new WeakMap<HTMLElement, RulesPage>();

function rulesPage(element: Element | null): RulesPage | null {
  const root = element?.closest<HTMLElement>("[data-fw-rules]");
  if (!root) return null;
  const known = pages.get(root);
  if (known) return known;
  const script = root.querySelector("[data-fw-data]");
  try {
    const data = JSON.parse(script?.textContent ?? "") as FirewallClientData;
    const page: RulesPage = { root, data, editing: null, next: data.draft.length + 1 };
    pages.set(root, page);
    return page;
  } catch {
    return null;
  }
}

const clone = <T>(value: T): T => structuredClone(value);

// ---------- The rules table and the unpublished changes

function renderRules(page: RulesPage): void {
  const { data } = page;
  const changes = ruleChanges(data.published, data.draft);
  const rows = page.root.querySelector<HTMLElement>("[data-fw-rows]");
  if (rows) {
    rows.innerHTML = inRunOrder(data.draft)
      .map((rule, index) =>
        ruleRowHtml(rule, index + 1, {
          editable: data.editable,
          blocked: data.blocked,
          serverAddress: data.serverAddress,
          change: changes.find((item) => item.id === rule.id)?.change,
          counted: data.counted,
          addressesHref: data.addressesHref,
        }),
      )
      .join("");
    const editing = page.editing?.rule.id;
    if (editing)
      rows
        .querySelector(`[data-fw-rule="${CSS.escape(editing)}"]`)
        ?.setAttribute("data-editing", "true");
  }
  const tab = document.querySelector<HTMLElement>(
    '.nz-fw-tabs a[href*="/firewall/rules"] .nz-count',
  );
  if (tab) tab.textContent = String(data.draft.length);
  const count = page.root.querySelector("[data-fw-rule-count]");
  if (count) count.textContent = String(data.draft.length);
}

/**
 * Delete rule (a rule New rule adds): it leaves the draft, so Discard brings it back and Publish
 * takes it off the server. The focus goes to the rule now in its place, else New rule.
 */
function deleteRule(page: RulesPage, id: string): void {
  if (!page.data.editable) return;
  const shown = inRunOrder(page.data.draft);
  const index = shown.findIndex((rule) => rule.id === id);
  const rule = shown[index];
  if (!rule || !canDelete(rule)) return;
  page.data.draft = page.data.draft.filter((item) => item.id !== id);
  if (page.editing?.rule.id === id) closeEditor(page);
  else renderRules(page);
  const rest = inRunOrder(page.data.draft);
  const next = rest[index] ?? rest[index - 1];
  const focus =
    (next
      ? page.root.querySelector<HTMLElement>(
          `[data-fw-rule="${CSS.escape(next.id)}"] [popovertarget]`,
        )
      : null) ?? page.root.querySelector<HTMLElement>("[data-fw-new]");
  focus?.focus();
  void saveDraft(
    (draft) => {
      draft.rules = page.data.draft.map(ruleToConfig);
    },
    page.data.published.some((item) => item.id === id)
      ? `${rule.name} deleted. Publish to take it off ${frameState()?.serverName ?? "the server"}.`
      : `${rule.name} deleted.`,
  );
}

/** Saves the Rules page's rules as the draft's. */
function saveRules(page: RulesPage): void {
  void saveDraft((draft) => {
    draft.rules = page.data.draft.map(ruleToConfig);
  });
}

/** An id no rule has yet. */
function newRuleId(page: RulesPage): string {
  const taken = new Set([...page.data.draft, ...page.data.published].map((rule) => rule.id));
  let id = `rule-${page.next++}`;
  while (taken.has(id)) id = `rule-${page.next++}`;
  return id;
}

// ---------- The rule editor

const GROUPS: Record<RuleKind, string[]> = {
  "allow-only": ["domains", "addresses", "answer"],
  "blocked-addresses": ["blocked"],
  "blocked-countries": ["countries"],
  "ip-address": [],
  "scanner-paths": ["domains", "paths"],
  "rate-limit": ["domains", "rate"],
  "at-once": ["domains", "at-once"],
};

function editorOf(page: RulesPage): HTMLElement | null {
  return page.root.querySelector<HTMLElement>("[data-fw-editor]");
}

function field<T extends HTMLElement>(editor: HTMLElement, selector: string): T | null {
  return editor.querySelector<T>(selector);
}

function chipValues(editor: HTMLElement, name: string): string[] {
  return Array.from(
    editor.querySelectorAll<HTMLElement>(`[data-fw-chips="${name}"] [data-chip]`),
    (chip) => chip.dataset.chip ?? "",
  );
}

function renderChips(editor: HTMLElement, name: string, values: readonly string[]): void {
  const list = editor.querySelector<HTMLElement>(`[data-fw-chips="${name}"] [data-fw-chip-list]`);
  if (!list) return;
  list.replaceChildren(
    ...values.map((value) => {
      const item = document.createElement("li");
      item.className = "nz-fw-chip";
      item.dataset.chip = value;
      const text = document.createElement("span");
      text.textContent = value;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "nz-fw-chip-remove";
      remove.dataset.fwChipRemove = "";
      remove.setAttribute("aria-label", `Remove ${value}`);
      remove.innerHTML = iconSvg("close");
      item.append(text, remove);
      return item;
    }),
  );
}

/**
 * Takes a chip away and moves the focus to where it was: the next chip's remove button, else the
 * one before, else the box's own field.
 */
function removeChip(chip: Element): void {
  const box = chip.closest<HTMLElement>("[data-fw-chips]");
  const next = chip.nextElementSibling ?? chip.previousElementSibling;
  chip.remove();
  const target =
    next?.querySelector<HTMLElement>("[data-fw-chip-remove]") ??
    box?.querySelector<HTMLElement>(".nz-fw-chip-input");
  target?.focus();
}

/**
 * After a list row's Remove: the focus goes to the row now in its place, else the one before,
 * else `fallback` (the field that adds to the list). Rows a filter hides are passed over.
 */
function focusAfterRemove(
  rows: Element | null | undefined,
  list: string,
  index: number,
  fallback: HTMLElement | null | undefined,
): void {
  const shown = Array.from(
    rows?.querySelectorAll<HTMLButtonElement>(
      `[data-fw-remove="${CSS.escape(list)}"]:not(:disabled)`,
    ) ?? [],
  ).filter((button) => !button.closest("[hidden]"));
  const at = (button: HTMLButtonElement) => Number(button.dataset.index);
  const after = shown.find((button) => at(button) >= index);
  const before = [...shown].reverse().find((button) => at(button) < index);
  (after ?? before ?? fallback)?.focus();
}

function renderEditorAddresses(page: RulesPage): void {
  const editor = editorOf(page);
  const rule = page.editing?.rule;
  const list = editor?.querySelector<HTMLElement>("[data-fw-address-list]");
  if (!editor || !rule || !list) return;
  list.innerHTML = rule.addresses
    .map((entry, index) => addressRowHtml(entry, { list: "rule", editable: true, index }))
    .join("");
  renderLockout(page);
}

function renderLockout(page: RulesPage): void {
  const editor = editorOf(page);
  const rule = page.editing?.rule;
  const line = editor?.querySelector<HTMLElement>("[data-fw-lockout]");
  const text = line?.querySelector("[data-fw-lockout-text]");
  if (!editor || !rule || !line || !text) return;
  const address = page.data.viewerAddress;
  if (rule.kind !== "allow-only" || !address) {
    line.hidden = true;
    return;
  }
  line.hidden = false;
  // The console's own address is never filtered (spec 37.3), so no rule can shut anyone out of
  // the console; what this line warns about is the rule's own domains.
  const domains = chipValues(editor, "domains");
  const answer = field<HTMLSelectElement>(editor, "#nz-fw-answer")?.value === "404" ? 404 : 403;
  const consoleNote =
    page.data.consoleHost && domains.includes(page.data.consoleHost)
      ? ` The console at ${page.data.consoleHost} is never filtered, so this rule leaves it alone.`
      : "";
  if (inList(address, rule.addresses)) {
    line.dataset.state = "ok";
    text.textContent = `Your address, ${address}, is in the list, so you can still open these domains.${consoleNote}`;
  } else if (domains.length > 0) {
    line.dataset.state = "warn";
    text.textContent = `Your address, ${address}, is not in the list, so these domains will answer you ${answer}. You keep access to the console.${consoleNote}`;
  } else {
    line.dataset.state = "ok";
    text.textContent = `Your address, ${address}, is not in the list. You keep access to the console, which is never filtered.`;
  }
}

function testedText(page: RulesPage, rule: FirewallRule, isNew: boolean): string {
  if (!page.data.counted) return `Nothing to test it on yet. ${NO_COUNTS_NOTE}`;
  if (isNew || !rule.tested) return "No requests to test it on yet.";
  const { requests, addresses, fromList } = rule.tested;
  const refused = `${plural(requests, "request", "requests")} from ${plural(addresses, "address", "addresses")} would be refused.`;
  if (rule.kind !== "allow-only") return refused;
  return `${refused} ${fromList === 0 ? "None came from an address in the list." : `${plural(fromList, "came", "came")} from addresses in the list.`}`;
}

/** What each kind New rule offers does, under its dropdown. */
const KIND_HINTS: Partial<Record<RuleKind, string>> = {
  "allow-only": "Only the addresses you list may open the domains you pick.",
  "rate-limit": "Slows any one address that sends too many requests a second.",
  "at-once": "Caps how many requests one address may have open at the same time.",
};

function showGroups(editor: HTMLElement, kind: RuleKind, isNew: boolean): void {
  const shown = new Set(GROUPS[kind]);
  if (isNew) shown.add("kind");
  const kindHint = editor.querySelector("[data-fw-kind-hint]");
  if (kindHint) kindHint.textContent = KIND_HINTS[kind] ?? "";
  for (const group of editor.querySelectorAll<HTMLElement>("[data-fw-group]")) {
    const name = group.dataset.fwGroup ?? "";
    if (group.hasAttribute("data-fw-lockout")) continue;
    group.hidden = !shown.has(name);
  }
  const hint = editor.querySelector("[data-fw-domains-hint]");
  if (hint) {
    hint.textContent =
      kind === "allow-only"
        ? "The domains it guards. Everyone not in the list gets the answer below."
        : "Leave it empty for every domain on this server.";
  }
}

function fillEditor(page: RulesPage): void {
  const editor = editorOf(page);
  const editing = page.editing;
  if (!editor || !editing) return;
  const { rule, isNew } = editing;
  const order =
    inRunOrder(isNew ? [...page.data.draft, rule] : page.data.draft).findIndex(
      (item) => item.id === rule.id,
    ) + 1;
  const total = isNew ? page.data.draft.length + 1 : page.data.draft.length;
  const change = isNew
    ? "new"
    : ruleChanges(page.data.published, page.data.draft).find((item) => item.id === rule.id)?.change;
  const title = field(editor, "[data-fw-editor-title]");
  if (title) title.textContent = isNew ? "New rule" : `Edit rule ${order}`;
  const meta = field(editor, "[data-fw-editor-meta]");
  if (meta) {
    meta.textContent = `Rule ${order} of ${total}`;
    if (change === "edited" || change === "new") {
      const label = document.createElement("span");
      label.className = "nz-pill";
      label.dataset.status = "warn";
      label.dataset.kind = "label";
      label.textContent = change === "new" ? "New" : "Edited";
      meta.append(" ", label);
    }
  }
  const kind = field<HTMLSelectElement>(editor, "#nz-fw-kind");
  if (kind) kind.value = rule.kind;
  const name = field<HTMLInputElement>(editor, "#nz-fw-name");
  if (name) name.value = rule.name;
  renderChips(editor, "domains", rule.domains);
  renderChips(editor, "countries", rule.countries);
  renderChips(editor, "paths", rule.paths);
  const answer = field<HTMLSelectElement>(editor, "#nz-fw-answer");
  if (answer) answer.value = String(rule.answer);
  for (const [selector, value] of [
    ["#nz-fw-per-second", rule.perSecond],
    ["#nz-fw-burst", rule.burst],
    ["#nz-fw-at-once", rule.atOnce],
  ] as const) {
    const input = field<HTMLInputElement>(editor, selector);
    if (input) input.value = String(value);
  }
  for (const error of editor.querySelectorAll<HTMLElement>(".nz-field-error")) error.hidden = true;
  const tested = field(editor, "[data-fw-tested-text]");
  if (tested) tested.textContent = testedText(page, rule, isNew);
  showGroups(editor, rule.kind, isNew);
  renderEditorAddresses(page);
}

function openEditor(page: RulesPage, rule: FirewallRule, isNew: boolean): void {
  const editor = editorOf(page);
  if (!editor) return;
  page.editing = { rule: clone(rule), isNew };
  fillEditor(page);
  editorError(page, null);
  editor.hidden = false;
  page.root.querySelector("[data-fw-layout]")?.setAttribute("data-editing", "true");
  document.documentElement.toggleAttribute("data-fw-editing", true);
  renderRules(page);
  const name = field<HTMLInputElement>(editor, isNew ? "#nz-fw-kind" : "#nz-fw-name");
  name?.focus({ preventScroll: true });
  if (window.matchMedia("(min-width: 768px)").matches) {
    editor.scrollIntoView({ block: "nearest" });
  } else {
    editor.scrollTop = 0;
  }
}

function closeEditor(page: RulesPage): void {
  const editor = editorOf(page);
  const id = page.editing?.rule.id;
  page.editing = null;
  if (editor) editor.hidden = true;
  page.root.querySelector("[data-fw-layout]")?.removeAttribute("data-editing");
  document.documentElement.removeAttribute("data-fw-editing");
  renderRules(page);
  // Back to the rule's name in the table; a new rule that wasn't saved (or a rule Discard took
  // away) has none, so New rule takes the focus instead of the page.
  const back =
    (id ? page.root.querySelector<HTMLElement>(`[data-fw-edit="${CSS.escape(id)}"]`) : null) ??
    page.root.querySelector<HTMLElement>("[data-fw-new]");
  back?.focus();
}

/** The line under the editor's fields: why the rule can't be saved, or nothing. */
function editorError(page: RulesPage, problem: string | null): void {
  const editor = editorOf(page);
  const error = editor ? field(editor, "[data-fw-editor-error]") : null;
  if (!error) return;
  error.textContent = problem ?? "";
  error.hidden = !problem;
}

function readEditor(page: RulesPage): FirewallRule | null {
  const editor = editorOf(page);
  const editing = page.editing;
  if (!editor || !editing) return null;
  const rule = clone(editing.rule);
  const number = (selector: string, fallback: number) => {
    const value = Number(field<HTMLInputElement>(editor, selector)?.value);
    return Number.isInteger(value) && value > 0 ? value : fallback;
  };
  rule.name =
    field<HTMLInputElement>(editor, "#nz-fw-name")?.value.trim() || KIND_LABELS[rule.kind];
  rule.domains = chipValues(editor, "domains");
  rule.countries = chipValues(editor, "countries");
  rule.paths = chipValues(editor, "paths");
  rule.answer = field<HTMLSelectElement>(editor, "#nz-fw-answer")?.value === "404" ? 404 : 403;
  rule.perSecond = number("#nz-fw-per-second", rule.perSecond);
  rule.burst = number("#nz-fw-burst", rule.burst);
  rule.atOnce = number("#nz-fw-at-once", rule.atOnce);
  return rule;
}

function saveEditor(page: RulesPage): void {
  const rule = readEditor(page);
  const editing = page.editing;
  const editor = editorOf(page);
  if (!rule || !editing || !editor || !page.data.editable) return;
  const problem = ruleProblem(rule);
  editorError(page, problem);
  if (problem) return;
  if (editing.isNew) {
    page.data.draft.push(rule);
  } else {
    const index = page.data.draft.findIndex((item) => item.id === rule.id);
    if (index >= 0) page.data.draft[index] = rule;
  }
  closeEditor(page);
  saveRules(page);
}

function addChip(editor: HTMLElement, input: HTMLInputElement): boolean {
  const box = input.closest<HTMLElement>("[data-fw-chips]");
  const name = box?.dataset.fwChips ?? "";
  const raw = input.value.trim().replace(/,$/, "");
  const error = box?.parentElement?.querySelector<HTMLElement>("[data-fw-chip-error]");
  if (!raw || !box) return false;
  let value = raw;
  let problem: string | null = null;
  if (name === "domains") {
    value = raw.toLowerCase();
    if (!isRuleDomain(value) || !value.includes("."))
      problem = "Enter a domain, like app.example.com.";
  } else if (name === "countries") {
    value = raw.toUpperCase();
    if (!/^[A-Z]{2}$/.test(value)) problem = "Enter a two letter country code, like NL.";
  } else if (name === "paths") {
    if (!value.startsWith("/")) value = `/${value}`;
    if (!isScannerPath(value)) problem = SCANNER_PATH_HINT;
  }
  if (error) {
    error.textContent = problem ?? "";
    error.hidden = !problem;
  }
  if (problem) return true;
  const values = chipValues(editor, name);
  if (!values.includes(value)) renderChips(editor, name, [...values, value]);
  input.value = "";
  return true;
}

function addAllowed(page: RulesPage): void {
  const editor = editorOf(page);
  const rule = page.editing?.rule;
  if (!editor || !rule) return;
  const valueInput = field<HTMLInputElement>(editor, "[data-fw-address-value]");
  const noteInput = field<HTMLInputElement>(editor, "[data-fw-address-note]");
  const error = field(editor, "[data-fw-address-error]");
  const value = valueInput?.value.trim() ?? "";
  if (!valueInput || !value) {
    valueInput?.focus();
    return;
  }
  const problem = isAddressOrRange(value)
    ? hasAddress(rule.addresses, value)
      ? "That address is in the list already."
      : null
    : "Enter an address or a range, like 192.0.2.10 or 198.51.100.0/24.";
  if (error) {
    error.textContent = problem ?? "";
    error.hidden = !problem;
  }
  valueInput.setAttribute("aria-invalid", problem ? "true" : "false");
  if (problem) return;
  rule.addresses.push({ value, note: noteInput?.value.trim() ?? "" });
  valueInput.value = "";
  if (noteInput) noteInput.value = "";
  renderEditorAddresses(page);
  valueInput.focus();
}

// ---------- The Addresses page

interface ListsData {
  blocked: FirewallAddress[];
  allowed: FirewallAddress[];
  editable: boolean;
}

const lists = new WeakMap<HTMLElement, ListsData>();

function listsOf(element: Element | null): { root: HTMLElement; data: ListsData } | null {
  const root = element?.closest<HTMLElement>("[data-fw-addresses]");
  if (!root) return null;
  let data = lists.get(root);
  if (!data) {
    try {
      data = JSON.parse(root.querySelector("[data-fw-lists]")?.textContent ?? "") as ListsData;
    } catch {
      return null;
    }
    lists.set(root, data);
  }
  return { root, data };
}

function renderList(root: HTMLElement, data: ListsData, name: "blocked" | "allowed"): void {
  const section = root.querySelector<HTMLElement>(`[data-fw-list="${name}"]`);
  const rows = section?.querySelector<HTMLElement>("[data-fw-list-rows]");
  if (!section || !rows) return;
  const entries = data[name];
  rows.innerHTML =
    entries.length > 0
      ? entries
          .map((entry, index) =>
            addressRowHtml(entry, { list: name, editable: data.editable, index }),
          )
          .join("")
      : `<li class="nz-fw-address nz-fw-address--empty nz-dim">${rows.dataset.empty ?? ""}</li>`;
  const count = section.querySelector("[data-fw-list-count]");
  if (count) count.textContent = String(entries.length);
  filterList(section);
  const tab = document.querySelector<HTMLElement>(
    '.nz-fw-tabs a[href*="/firewall/addresses"] .nz-count',
  );
  if (tab) tab.textContent = String(data.blocked.length + data.allowed.length);
}

/** A list's filter (shown on long lists): rows whose address or note has the text. */
function filterList(section: Element): void {
  const input = section.querySelector<HTMLInputElement>("[data-fw-filter]");
  if (!input) return;
  const query = input.value.trim().toLowerCase();
  const rows = section.querySelectorAll<HTMLElement>("[data-fw-list-rows] > [data-search]");
  let shown = 0;
  for (const row of rows) {
    row.hidden = query !== "" && !(row.dataset.search ?? "").includes(query);
    if (!row.hidden) shown++;
  }
  const none = section.querySelector<HTMLElement>("[data-fw-filter-none]");
  if (none) none.hidden = shown > 0 || rows.length === 0;
}

// ---------- Wiring

function onClick(event: MouseEvent): void {
  const target = event.target as Element | null;
  if (!target?.closest?.("[data-fw-page]")) return;

  const edit = target.closest<HTMLElement>("[data-fw-edit]");
  if (edit) {
    const page = rulesPage(edit);
    const rule = page?.data.draft.find((item) => item.id === edit.dataset.fwEdit);
    if (page && rule) openEditor(page, rule, false);
    return;
  }
  const remove = target.closest<HTMLElement>("[data-fw-delete]");
  if (remove) {
    const page = rulesPage(remove);
    if (page) deleteRule(page, remove.dataset.fwDelete ?? "");
    return;
  }
  if (target.closest("[data-fw-new]")) {
    const page = rulesPage(target);
    if (!page) return;
    const rule = blankRule("allow-only", newRuleId(page));
    rule.on = true;
    rule.name = "Allow only some addresses";
    Object.assign(rule, page.data.defaults);
    openEditor(page, rule, true);
    return;
  }
  if (target.closest("[data-fw-cancel]")) {
    const page = rulesPage(target);
    if (page) closeEditor(page);
    return;
  }
  if (target.closest("[data-fw-address-add-button]")) {
    const page = rulesPage(target);
    if (page) addAllowed(page);
    return;
  }
  const chipRemove = target.closest<HTMLElement>("[data-fw-chip-remove]");
  if (chipRemove) {
    const page = rulesPage(target);
    const chip = chipRemove.closest(".nz-fw-chip");
    if (chip) removeChip(chip);
    if (page) renderLockout(page);
    return;
  }
  const removeAddress = target.closest<HTMLButtonElement>("[data-fw-remove]");
  if (removeAddress && !removeAddress.disabled) {
    const index = Number(removeAddress.dataset.index);
    if (removeAddress.dataset.fwRemove === "rule") {
      const page = rulesPage(removeAddress);
      const editor = page ? editorOf(page) : null;
      page?.editing?.rule.addresses.splice(index, 1);
      if (page) renderEditorAddresses(page);
      focusAfterRemove(
        editor?.querySelector("[data-fw-address-list]"),
        "rule",
        index,
        editor?.querySelector<HTMLElement>("[data-fw-address-value]"),
      );
      return;
    }
    const found = listsOf(removeAddress);
    const name = removeAddress.dataset.fwRemove === "allowed" ? "allowed" : "blocked";
    if (found?.data.editable) {
      found.data[name].splice(index, 1);
      renderList(found.root, found.data, name);
      saveLists(found.data);
      const section = found.root.querySelector(`[data-fw-list="${name}"]`);
      focusAfterRemove(
        section?.querySelector("[data-fw-list-rows]"),
        name,
        index,
        section?.querySelector<HTMLElement>('input[name="value"]'),
      );
    }
    return;
  }
  const toggle = target.closest<HTMLInputElement>("[data-fw-toggle]");
  if (toggle) {
    const page = rulesPage(toggle);
    const rule = page?.data.draft.find((item) => item.id === toggle.dataset.fwToggle);
    if (!page || !rule || !page.data.editable) return;
    // Turning on a rule that isn't ready (an allow list with no domain, scanner paths with no
    // path) would be refused when saved: the editor opens on it instead, saying what it needs.
    const problem = toggle.checked ? ruleProblem({ ...rule, on: true }) : null;
    if (problem) {
      toggle.checked = false;
      openEditor(page, { ...rule, on: true }, false);
      editorError(page, problem);
      return;
    }
    rule.on = toggle.checked;
    renderRules(page);
    page.root.querySelector<HTMLElement>(`[data-fw-toggle="${CSS.escape(rule.id)}"]`)?.focus();
    saveRules(page);
    return;
  }
  const discard = target.closest<HTMLButtonElement>("[data-fw-discard]");
  if (discard && !discard.disabled) {
    const state = frameState();
    if (!state) return;
    if (state.sample) {
      const page = rulesPage(document.querySelector("[data-fw-rules]"));
      if (page) {
        page.data.draft = clone(page.data.published);
        if (page.editing) closeEditor(page);
        else renderRules(page);
      }
      state.draft = clone(state.published);
      renderBar(state);
      return;
    }
    void act("DELETE", "/draft", { revision: state.revision }, discard);
    return;
  }
  const publish = target.closest<HTMLButtonElement>("[data-fw-publish]");
  if (publish && !publish.disabled) {
    const state = frameState();
    if (!state) return;
    if (state.sample) {
      const page = rulesPage(document.querySelector("[data-fw-rules]"));
      if (page) {
        page.data.published = clone(page.data.draft);
        if (page.editing) closeEditor(page);
        else renderRules(page);
      }
      state.published = clone(state.draft);
      renderBar(state);
      showToast(`Published to ${state.serverName} (sample).`, { tone: "success" });
      return;
    }
    void act("POST", "/publish", { revision: state.revision }, publish);
    return;
  }
  const block = target.closest<HTMLButtonElement>("[data-fw-block]");
  if (block && !block.disabled) {
    const blocked = block.dataset.blocked !== "true";
    block.dataset.blocked = blocked ? "true" : "false";
    block.textContent = blocked ? "Unblock" : "Block";
    const cell = block.closest("tr")?.querySelector<HTMLElement>("[data-fw-stopped-by]");
    if (cell) cell.textContent = blocked ? "Blocked address" : (cell.dataset.was ?? "");
  }
}

function onKeydown(event: KeyboardEvent): void {
  const target = event.target as Element | null;
  // Escape closes the editor from any control in it: a field, a select, a chip, a button.
  if (
    event.key === "Escape" &&
    !event.defaultPrevented &&
    target?.closest?.("[data-fw-page] [data-fw-editor]")
  ) {
    const page = rulesPage(target);
    if (page?.editing) {
      event.preventDefault();
      closeEditor(page);
    }
    return;
  }
  const input = target;
  if (!(input instanceof HTMLInputElement) || !input.closest("[data-fw-page]")) return;
  if (input.matches(".nz-fw-chip-input")) {
    if (event.key === "Enter" || event.key === ",") {
      const editor = input.closest<HTMLElement>("[data-fw-editor]");
      if (editor && input.value.trim()) {
        event.preventDefault();
        addChip(editor, input);
        const page = rulesPage(input);
        if (page) renderLockout(page);
      } else if (event.key === "Enter") {
        event.preventDefault();
      }
    } else if (event.key === "Backspace" && input.value === "") {
      const last = input.closest("[data-fw-chips]")?.querySelector(".nz-fw-chip:last-child");
      if (last) {
        last.remove();
        const page = rulesPage(input);
        if (page) renderLockout(page);
      }
    }
    return;
  }
  if (
    input.closest("[data-fw-address-add]") &&
    input.closest("[data-fw-editor]") &&
    event.key === "Enter"
  ) {
    event.preventDefault();
    const page = rulesPage(input);
    if (page) addAllowed(page);
  }
}

function onChange(event: Event): void {
  const target = event.target as HTMLElement | null;
  if (!target?.closest?.("[data-fw-page]")) return;
  if (target.matches("#nz-fw-kind")) {
    const page = rulesPage(target);
    const editing = page?.editing;
    if (!page || !editing) return;
    const kind = (target as HTMLSelectElement).value as RuleKind;
    const rule = blankRule(kind, editing.rule.id);
    rule.on = true;
    if (kind === "allow-only") rule.name = "Allow only some addresses";
    Object.assign(rule, { ...page.data.defaults, kind });
    page.editing = { rule, isNew: true };
    fillEditor(page);
    return;
  }
  if (target.matches("#nz-fw-answer")) {
    const page = rulesPage(target);
    if (page) renderLockout(page);
    return;
  }
  if (target.matches("[data-fw-source]")) {
    const form = target.closest("form");
    const proxy = form?.querySelector<HTMLElement>("[data-fw-proxy]");
    if (proxy) proxy.hidden = (target as HTMLInputElement).value === "connection";
    return;
  }
  if (target.matches("[data-fw-proxy-kind]")) {
    const value = (target as HTMLSelectElement).value;
    for (const part of target
      .closest("form")
      ?.querySelectorAll<HTMLElement>("[data-fw-proxy-for]") ?? []) {
      part.hidden = part.dataset.fwProxyFor !== value;
    }
  }
}

function onSubmit(event: SubmitEvent): void {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  if (form.matches("[data-fw-editor-form]")) {
    event.preventDefault();
    const page = rulesPage(form);
    if (page) saveEditor(page);
    return;
  }
  const addTo = form.dataset.fwAddForm;
  if (addTo === "blocked" || addTo === "allowed") {
    event.preventDefault();
    const found = listsOf(form);
    if (!found?.data.editable) return;
    const value = (form.elements.namedItem("value") as HTMLInputElement | null)?.value.trim() ?? "";
    const note = (form.elements.namedItem("note") as HTMLInputElement | null)?.value.trim() ?? "";
    const error = form.parentElement?.querySelector<HTMLElement>("[data-fw-add-error]");
    const problem = !isAddressOrRange(value)
      ? "Enter an address or a range, like 192.0.2.10 or 198.51.100.0/24."
      : hasAddress(found.data[addTo], value)
        ? "That address is in the list already."
        : null;
    if (error) {
      error.textContent = problem ?? "";
      error.hidden = !problem;
    }
    if (problem) return;
    found.data[addTo].unshift({ value, note });
    form.reset();
    // The new address shows even when a filter is on: the filter is cleared for it.
    const filter = found.root.querySelector<HTMLInputElement>(
      `[data-fw-list="${addTo}"] [data-fw-filter]`,
    );
    if (filter) filter.value = "";
    renderList(found.root, found.data, addTo);
    saveLists(found.data);
    return;
  }
  if (form.matches("[data-fw-strict-form]")) {
    event.preventDefault();
    const state = frameState();
    if (!state?.editable) return;
    const off = form.hasAttribute("data-off");
    const select = form.querySelector<HTMLSelectElement>("select");
    const minutes = off ? null : Number(select?.value);
    form.closest("dialog")?.close();
    if (state.sample) {
      const label = select?.selectedOptions[0]?.textContent ?? "";
      showToast(`Strict mode is on for ${label} (sample).`, { tone: "success" });
      return;
    }
    void act("POST", "/strict", { minutes }, form.querySelector("button[type=submit]"));
    return;
  }
  if (form.matches("[data-fw-settings-form]")) {
    event.preventDefault();
    const settings = readSettings(form);
    if (!settings) return;
    void saveDraft((draft) => {
      draft.source = settings.source;
      draft.strict = settings.strict;
      draft.defaults = settings.defaults;
    }, "Settings saved. Publish to apply them on the server.");
  }
}

/** Saves the Addresses page's lists as the draft's. */
function saveLists(data: ListsData): void {
  void saveDraft((draft) => {
    draft.blocked = clone(data.blocked);
    draft.allowed = clone(data.allowed);
  });
}

/** The Settings form as the draft's settings, or null after showing what is wrong. */
function readSettings(
  form: HTMLFormElement,
): Pick<FirewallConfig, "source" | "strict" | "defaults"> | null {
  const value = (name: string) =>
    (form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | null)?.value ?? "";
  const whole = (name: string, max: number): number | null => {
    const number = Number(value(name));
    return Number.isInteger(number) && number >= 1 && number <= max ? number : null;
  };
  const checked = form.querySelector<HTMLInputElement>("[data-fw-source]:checked")?.value;
  const kind: FirewallConfig["source"]["kind"] =
    checked === "connection" ? "connection" : value("proxy") === "proxy" ? "proxy" : "cloudflare";
  const ranges =
    kind === "proxy"
      ? value("ranges")
          .split(/[\s,]+/)
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
  const numbers = {
    strictPerSecond: whole("strictPerSecond", 10_000),
    strictAtOnce: whole("strictAtOnce", 10_000),
    perSecond: whole("perSecond", 10_000),
    burst: whole("burst", 100_000),
    atOnce: whole("atOnce", 10_000),
  };
  const minutes = Number(value("strictMinutes"));
  const problem =
    kind === "proxy" && ranges.length === 0
      ? "Add the proxy's address ranges, or the header can't be believed from anyone."
      : ranges.find((range) => !isAddressOrRange(range))
        ? `${ranges.find((range) => !isAddressOrRange(range))} isn't an address or a range.`
        : Object.values(numbers).some((number) => number === null)
          ? "Limits are whole numbers from 1 (a burst can go to 100,000, the others to 10,000)."
          : null;
  if (problem) {
    showToast(problem, { tone: "error" });
    return null;
  }
  return {
    source: { kind, ranges },
    strict: {
      perSecond: numbers.strictPerSecond as number,
      atOnce: numbers.strictAtOnce as number,
      minutes: minutes as FirewallConfig["strict"]["minutes"],
    },
    defaults: {
      perSecond: numbers.perSecond as number,
      burst: numbers.burst as number,
      atOnce: numbers.atOnce as number,
    },
  };
}

/** Overview's "Set up" opens Rules at `#rule-<id>`: that rule is in view, marked, with focus. */
function showLinkedRule(): void {
  const id = /^#rule-(.+)$/.exec(location.hash)?.[1];
  if (!id) return;
  const name = document.querySelector<HTMLElement>(
    `[data-fw-rules] [data-fw-edit="${CSS.escape(decodeURIComponent(id))}"]`,
  );
  const row = name?.closest<HTMLElement>(".nz-fw-rule");
  if (!row) return;
  row.setAttribute("data-found", "");
  row.scrollIntoView({ block: "nearest" });
  row.querySelector<HTMLElement>("input:not([disabled]), button")?.focus({ preventScroll: true });
}

export function initFirewall(): void {
  document.addEventListener("astro:page-load", showLinkedRule);
  document.addEventListener("click", onClick);
  document.addEventListener("keydown", onKeydown);
  document.addEventListener("change", onChange);
  document.addEventListener("submit", onSubmit);
  document.addEventListener("input", (event) => {
    const input = event.target as HTMLElement | null;
    if (input?.matches?.("[data-fw-address-value]")) input.removeAttribute("aria-invalid");
    if (input?.matches?.("[data-fw-filter]")) {
      const section = input.closest("[data-fw-list]");
      if (section) filterList(section);
    }
  });
  // Leaving the page with the editor open (on a phone it covers the page) lets the page scroll.
  document.addEventListener("astro:after-swap", () =>
    document.documentElement.removeAttribute("data-fw-editing"),
  );
}
