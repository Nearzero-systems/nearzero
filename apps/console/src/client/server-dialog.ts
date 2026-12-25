import {
  AUDIT_STATE_LABELS,
  type AuditView,
  type ControlAddressView,
  currentValidation,
  type DockerCleanupView,
  LEGACY_REMOVAL,
  openingTab,
  SETUP_MESSAGES,
  SETUP_STEP_COUNT,
  SETUP_STEPS,
  type ServerDialogTab,
  type SetupRunView,
  type SetupView,
  serverIsSetUp,
  serverSignIn,
  suggestedUserButtonLabel,
  VALIDATION_CHECKING,
  VALIDATION_STATE_LABELS,
  type ValidationView,
} from "@nearzero/shared/browser";
import { browserCopyEnvironment, COPY_REFUSED_MESSAGE, copyText } from "../lib/copy-text.ts";
import { cleanupDidWords, cleanupNoteWords, cleanupResult } from "../lib/docker-cleanup.ts";
import { plainLog } from "../lib/log-text.ts";
import {
  dnsCardError,
  exactly,
  isRestarting,
  noticeForRun,
  noticeForView,
  overviewGroups,
  runnerUpdateLine,
  type SetupNotice,
  serverBadge,
  setUpChanged,
  whenInline,
} from "../lib/servers.ts";
import { pastTime } from "../lib/time.ts";
import { asApiError, callApi } from "./api.ts";
import { loadServerAddresses } from "./app-address.ts";
import { confirmedContainerIds, loadCleanupContainers } from "./cleanup-containers.ts";
import { openDialog } from "./dialogs.ts";
import { logLineElement } from "./log-lines.ts";
import {
  loadUpdates,
  onInstallSubmit,
  onUpdatesChange,
  onUpdatesClick,
  renderUpdates,
  repaintUpdates,
  stopUpdates,
  type UpdatesContext,
  updatesTabShown,
} from "./security-updates.ts";
import {
  followServer,
  latestServer,
  publishServer,
  type ServerView,
  updateRunner,
  watchSetup,
} from "./server-state.ts";
import { showToast } from "./toasts.ts";

/**
 * The server dialog in the browser (spec 09 9.3–9.5, 32.1; components/servers/ServerDialog.astro).
 *
 * The Servers page asks for it with `nz:server-setup` (Create, Run setup again: opens on Setup
 * and starts setup, or rejoins the run going) and `nz:server-details` (View) on `document`, with
 * `{ serverId, server }`; this module answers with `preventDefault()`. While it is open it
 * follows the server's setup events (docs/api/server-setup.md): the run's state and log, and
 * the server's own view, which it publishes to client/server-state.ts. Every place on the page
 * that shows the server (its card and menu, this header, the Overview, the app address lines)
 * paints from that one state, so finishing setup reads Ready everywhere at once.
 */

type PillStatus = "ok" | "run" | "warn" | "fail" | "idle";

interface Session {
  serverId: string;
  source: EventSource | null;
  runId: string | null;
  lines: string[];
  lastSeq: number;
  failureMessage: string | null;
  /** Runs whose success or failure was already announced. */
  announced: Set<string>;
  /** Runs this dialog saw going: only their outcome gets a toast, not an old one (G3-08). */
  followed: Set<string>;
  run: SetupRunView | null;
  /** The setup view has been read once: the Setup tab may say what it holds. */
  setupLoaded: boolean;
  canManage: boolean;
  /** The person picked a tab: live changes never move them off it. */
  tabChosen: boolean;
  /** The banner over the Setup tab (spec 32.12): shown only while it is true. */
  notice: SetupNotice | null;
  /** The Checks tab's result as the API gave it, re-worded when the server's state changes. */
  validation: ValidationView | null;
}

let session: Session | null = null;

function dialog(): HTMLDialogElement | null {
  return document.querySelector<HTMLDialogElement>("#nz-server-details");
}

/** The server shown, as the Security tab's security updates need it (spec 46.3). */
function updatesContext(): UpdatesContext | null {
  const root = dialog();
  if (!session || !root) return null;
  const server = latestServer(session.serverId);
  return {
    serverId: session.serverId,
    name: server?.name ?? "the server",
    readiness: server?.readiness ?? root.dataset.readiness ?? "",
    restarting: isRestarting(server),
    canManage: session.canManage,
  };
}

/** A tab was picked by click or key: the Security tab may check its updates again (46.4). */
function tabPicked(root: HTMLElement): void {
  window.setTimeout(() => updatesTabShown(root, updatesContext), 0);
}

function q<T extends Element = HTMLElement>(root: ParentNode, selector: string): T | null {
  return root.querySelector<T>(selector);
}

function text(root: ParentNode, selector: string, value: string): void {
  const element = q(root, selector);
  if (element) element.textContent = value;
}

function show(element: HTMLElement | null, visible: boolean): void {
  if (element) element.hidden = !visible;
}

/** "Checked 5 minutes ago", with the exact time on hover. */
function checkedAt(root: HTMLElement, selector: string, iso: string | null): void {
  const element = q(root, selector);
  if (!element) return;
  element.textContent = iso ? `Checked ${pastTime(new Date(iso))}` : "";
  element.title = exactly(iso);
}

function pill(element: HTMLElement | null, status: PillStatus, label: string): void {
  if (!element) return;
  element.dataset.status = status;
  element.textContent = label;
}

async function copy(value: string, done = "Copied to clipboard"): Promise<void> {
  const ok = await copyText(value, browserCopyEnvironment());
  showToast(ok ? done : COPY_REFUSED_MESSAGE, { tone: ok ? "success" : "error" });
}

const COPY_ICON =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/></svg>';

// ---- Tabs (spec 32.1): the WAI-ARIA tabs pattern; client/misc.ts moves between them by key.

export function currentTab(root: HTMLElement): ServerDialogTab {
  const tab = q<HTMLElement>(root, '[data-sd-tab][aria-selected="true"]');
  return (tab?.dataset.sdTab as ServerDialogTab | undefined) ?? "overview";
}

export function selectTab(root: HTMLElement, id: ServerDialogTab): void {
  for (const tab of root.querySelectorAll<HTMLElement>("[data-sd-tab]")) {
    const selected = tab.dataset.sdTab === id;
    tab.setAttribute("aria-selected", selected ? "true" : "false");
    tab.tabIndex = selected ? 0 : -1;
    // Opening the dialog puts focus on the chosen tab (client/dialogs.ts).
    tab.toggleAttribute("autofocus", selected);
  }
  for (const panel of root.querySelectorAll<HTMLElement>("[data-sd-panel]")) {
    panel.hidden = panel.dataset.sdPanel !== id;
  }
  // The chosen tab scrolls into view on a phone, where the strip scrolls sideways.
  const strip = q<HTMLElement>(root, "[data-sd-tabs]");
  const chosen = q<HTMLElement>(root, `[data-sd-tab="${id}"]`);
  if (strip && chosen && strip.scrollWidth > strip.clientWidth) {
    strip.scrollLeft = chosen.offsetLeft - (strip.clientWidth - chosen.offsetWidth) / 2;
  }
}

// ---- The header and the Overview

function field(
  label: string,
  value: string,
  options: { code?: boolean; copy?: boolean; wide?: boolean; hint?: string },
) {
  const row = document.createElement("div");
  if (options.wide) row.className = "nz-details-wide";
  const term = document.createElement("dt");
  term.textContent = label;
  const detail = document.createElement("dd");
  const span = document.createElement(options.code ? "code" : "span");
  if (options.code) span.className = "nz-code";
  span.textContent = value;
  if (options.hint) span.title = options.hint;
  detail.append(span);
  if (options.copy && value && value !== "—") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "nz-btn nz-btn--icon";
    button.setAttribute("aria-label", `Copy ${label.toLowerCase()}`);
    button.title = `Copy ${label.toLowerCase()}`;
    button.dataset.copy = value;
    button.innerHTML = COPY_ICON;
    detail.append(button);
  }
  row.append(term, detail);
  return row;
}

function renderServer(root: HTMLElement, server: ServerView): void {
  text(root, "[data-sd-name]", server.name);
  text(root, "[data-sd-target]", serverSignIn(server));
  const status = serverBadge(server);
  pill(q(root, "[data-sd-badge]"), status.tone, status.label);
  root.dataset.readiness = server.readiness;
  for (const group of overviewGroups(server)) {
    if (group.id === "description") {
      const words = group.fields[0]?.value ?? "";
      text(root, "[data-sd-description]", words);
      show(q(root, "[data-sd-description-group]"), words !== "");
      continue;
    }
    q(root, `[data-sd-fields="${group.id}"]`)?.replaceChildren(
      ...group.fields.map((item) => field(item.label, item.value, item)),
    );
  }
  // Forget host key (spec 9.2: "it can be forgotten later"), for who may set the server up.
  show(
    q(root, "[data-details-forget-key]"),
    Boolean(server.hostKeyFingerprint) && Boolean(session?.canManage),
  );
  renderRunnerUpdate(root, server);
  renderSetupButton(root);
  renderCleanupButton(root);
}

/**
 * The runner's update after an upgrade (spec 32.25): "Updating the runner to …" while it runs,
 * when it waits its turn, or why it failed (in red); Update runner while the runner is older and
 * no update runs, for who may set the server up.
 */
function renderRunnerUpdate(root: HTMLElement, server: ServerView): void {
  const line = runnerUpdateLine(server.runner, "overview");
  const element = q(root, "[data-sd-runner-update]");
  if (element) {
    element.textContent = line?.text ?? "";
    element.hidden = !line;
    element.dataset.tone = line?.tone ?? "";
    element.classList.toggle("nz-danger-text", line?.tone === "fail");
    element.classList.toggle("nz-dim", line !== null && line.tone !== "fail");
  }
  show(
    q(root, "[data-sd-update-runner]"),
    Boolean(session?.canManage) && server.runner.canUpdate === true,
  );
}

// ---- Checks (spec 9.4)

/** A check that shows a version reads it on its badge ("28.5.1"); others read Ready. */
function versionWord(check: ValidationView["checks"][number]): string | null {
  if (check.state !== "version") return null;
  const first = check.value?.split(" ")[0] ?? "";
  return /^v?\d/.test(first) ? first : null;
}

/** While a check runs, the tab says so and shows no older result (R3-06). */
function renderChecking(root: HTMLElement): void {
  if (session) session.validation = null;
  const verdict = q(root, "[data-validation-verdict]");
  if (verdict) {
    verdict.textContent = VALIDATION_CHECKING;
    delete verdict.dataset.ok;
  }
  text(root, "[data-validation-checked]", "");
  q(root, "[data-validation-checks]")?.replaceChildren();
}

/**
 * The Checks tab's result. Its verdict names the state the header badge shows now (spec 32.23c
 * "One name per state"), so it is re-worded whenever the server's state changes while it shows.
 */
function renderValidation(root: HTMLElement, found: ValidationView | null): void {
  if (session) session.validation = found;
  const server = session ? latestServer(session.serverId) : null;
  const view = found && server ? currentValidation(found, server) : found;
  const verdict = q(root, "[data-validation-verdict]");
  if (verdict) {
    verdict.textContent =
      view?.verdict ?? "Not checked yet. Setup checks the server when it finishes.";
    if (view) verdict.dataset.ok = String(view.ok);
    else delete verdict.dataset.ok;
  }
  checkedAt(root, "[data-validation-checked]", view?.checkedAt ?? null);
  q(root, "[data-validation-checks]")?.replaceChildren(
    ...(view?.checks ?? []).map((check) => {
      const item = document.createElement("div");
      item.className = "nz-check-item";
      const words = document.createElement("p");
      words.className = "min-w-0";
      const label = document.createElement("span");
      label.className = "nz-block";
      label.textContent = check.mandatory ? check.label : `${check.label} (optional)`;
      const value = document.createElement("span");
      value.className = "nz-block nz-small nz-dim nz-check-value";
      value.textContent = check.value ?? "";
      words.append(label, value);
      const badge = document.createElement("span");
      badge.className = "nz-pill";
      const status: PillStatus =
        check.state === "not_ready"
          ? check.mandatory
            ? "fail"
            : "idle"
          : check.state === "unknown"
            ? "idle"
            : "ok";
      pill(badge, status, versionWord(check) ?? VALIDATION_STATE_LABELS[check.state]);
      item.append(words, badge);
      return item;
    }),
  );
}

async function loadValidation(root: HTMLElement, serverId: string): Promise<void> {
  const button = q<HTMLButtonElement>(root, "[data-validation-run]");
  if (button) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
  }
  renderChecking(root);
  try {
    // A set-up server is checked now unless its stored check is under a minute old (R3-06).
    const answer = await callApi<{ validation: ValidationView | null }>(
      "GET",
      `/servers/${encodeURIComponent(serverId)}/validation?fresh=1`,
    );
    if (session?.serverId === serverId) renderValidation(root, answer.validation);
  } catch (error) {
    if (session?.serverId !== serverId) return;
    renderValidation(root, null);
    text(root, "[data-validation-checked]", asApiError(error).message);
  } finally {
    if (button && session?.serverId === serverId) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }
}

// ---- Security (spec 9.4)

function renderAudit(root: HTMLElement, view: AuditView | null): void {
  checkedAt(root, "[data-audit-checked]", view?.checkedAt ?? null);
  const list = q(root, "[data-audit-items]");
  if (!list) return;
  if (view?.error) {
    const item = document.createElement("li");
    item.className = "nz-danger-text nz-small";
    item.textContent = view.error;
    list.replaceChildren(item);
    return;
  }
  if (!view) {
    const item = document.createElement("li");
    item.className = "nz-small nz-dim";
    item.textContent = "Not run yet.";
    list.replaceChildren(item);
    return;
  }
  list.replaceChildren(
    ...view.items.map((entry) => {
      const item = document.createElement("li");
      item.className = "nz-audit-item";
      const title = document.createElement("p");
      const strong = document.createElement("strong");
      strong.textContent = entry.label;
      const value = document.createElement("span");
      value.className = "nz-dim";
      value.textContent = ` · ${entry.value}`;
      title.append(strong, value);
      const advice = document.createElement("p");
      advice.className = "nz-small nz-dim";
      // "Nothing to do." is what its Good badge says already.
      advice.textContent = entry.recommendation.replace(/^Nothing to do\.\s*/, "");
      advice.hidden = !advice.textContent;
      const badge = document.createElement("span");
      badge.className = "nz-pill";
      pill(
        badge,
        entry.state === "good" ? "ok" : entry.state === "attention" ? "warn" : "idle",
        AUDIT_STATE_LABELS[entry.state],
      );
      item.append(title, badge, advice);
      return item;
    }),
  );
}

// ---- Maintenance (spec 9.4, 36)

const CLEANUP_POLL_MS = 3_000;
let cleanupTimer: number | undefined;

function renderCleanup(root: HTMLElement, view: DockerCleanupView | null): void {
  const toggle = q<HTMLInputElement>(root, "[data-cleanup-switch]");
  if (toggle) toggle.checked = Boolean(view?.enabled);
  let words = "";
  if (view?.last?.error) words = `Last cleanup failed: ${view.last.error}`;
  else if (view?.last)
    words = `Last cleanup ${pastTime(new Date(view.last.at))} ${cleanupDidWords(view.last)}.${cleanupNoteWords(view.last)}`;
  if (view?.enabled && view.nextRunAt) {
    words = `${words}${words ? " " : ""}Next: ${whenInline(view.nextRunAt)} (${view.timeZone} on the server).`;
  }
  text(root, "[data-cleanup-last]", words);
  root.dataset.cleanupLoaded = view ? "true" : "false";
  root.dataset.cleanupRunning = view?.running ? "true" : "false";
  renderCleanupButton(root);
}

/**
 * The daily switch and Clean up now (spec 36), for who may add and remove servers there: anyone
 * else sees whether it is on, and can't turn it. The button comes once the server is Ready:
 * "Cleaning up…" and disabled while a cleanup waits or runs. The confirmation goes away when the
 * button does, or while one runs.
 */
function renderCleanupButton(root: HTMLElement): void {
  const toggle = q<HTMLInputElement>(root, "[data-cleanup-switch]");
  if (toggle) toggle.disabled = root.dataset.cleanupLoaded !== "true" || !session?.canManage;
  const button = q<HTMLButtonElement>(root, "[data-sd-cleanup-open]");
  const confirm = q(root, "[data-sd-cleanup-confirm]");
  const allowed =
    Boolean(session?.canManage) &&
    root.dataset.readiness === "ready" &&
    root.dataset.cleanupLoaded === "true";
  const running = root.dataset.cleanupRunning === "true";
  if (button) {
    show(button, allowed);
    button.disabled = running;
    if (running) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
    button.textContent = running ? "Cleaning up…" : "Clean up now";
  }
  if (!allowed || running) show(confirm, false);
}

/** Reads the cleanup every few seconds until it ends, then says what it freed and removed. */
function followCleanup(root: HTMLDialogElement, serverId: string): void {
  window.clearTimeout(cleanupTimer);
  cleanupTimer = window.setTimeout(async () => {
    if (session?.serverId !== serverId || !root.open) return;
    try {
      const { cleanup } = await callApi<{ cleanup: DockerCleanupView }>(
        "GET",
        `/servers/${encodeURIComponent(serverId)}/docker-cleanup`,
      );
      if (session?.serverId !== serverId) return;
      renderCleanup(root, cleanup);
      if (cleanup.running) {
        followCleanup(root, serverId);
        return;
      }
      const result = cleanupResult(cleanup.last);
      showToast(result.text, { tone: result.tone, persist: result.tone === "error" });
    } catch {
      // A blip: ask again.
      followCleanup(root, serverId);
    }
  }, CLEANUP_POLL_MS);
}

// ---- App addresses (spec 32.3)

/**
 * Reads the server's DNS card and shows it. The DNS tab never goes blank (spec 32.23c): a card
 * that can't be read says so, with Try again.
 */
async function loadAddresses(root: HTMLElement, serverId: string, fresh: boolean) {
  try {
    const card = await loadServerAddresses(serverId, fresh);
    if (session?.serverId !== serverId) return card;
    show(q(root, "[data-sd-address-group]"), Boolean(card.shown && card.address));
    show(q(root, "[data-sd-no-domain]"), !card.shown);
    show(q(root, "[data-sd-dns-error]"), false);
    show(q(root, "[data-sd-dns-loading]"), false);
    return card;
  } catch (error) {
    if (session?.serverId !== serverId) return null;
    text(root, "[data-sd-dns-error-text]", dnsCardError(asApiError(error).message));
    show(q(root, "[data-sd-no-domain]"), false);
    show(q(root, "[data-sd-dns-loading]"), false);
    show(q(root, "[data-sd-dns-error]"), true);
    return null;
  }
}

// ---- Setup (spec 9.3)

function lineKind(line: string, failure: string | null): string | null {
  if (/^\[\d+\/\d+\] /.test(line)) return "step";
  if (line === SETUP_MESSAGES.finished || line === SETUP_MESSAGES.completedToast) return "ok";
  if (failure && line === failure) return "fail";
  if (/^Setup stopped at step /.test(line)) return "fail";
  return null;
}

function appendLines(root: HTMLElement, lines: { seq: number; text: string }[]): void {
  const current = session;
  const box = q(root, "[data-setup-log]");
  if (!current || !box) return;
  // The first line replaces the "Waiting for logs…" placeholder.
  if (current.lines.length === 0 && lines.some((line) => line.seq > current.lastSeq))
    box.replaceChildren();
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  for (const line of lines) {
    if (line.seq <= current.lastSeq) continue;
    current.lastSeq = line.seq;
    current.lines.push(line.text);
    // Drawn readable (spec 32.32): colours kept, codes and progress redraws out.
    const row = logLineElement(line.text);
    const kind = lineKind(plainLog(line.text), current.failureMessage);
    if (kind) row.dataset.kind = kind;
    box.append(row);
  }
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function resetLog(root: HTMLElement, placeholder = "Waiting for logs…"): void {
  if (session) {
    session.lines = [];
    session.lastSeq = 0;
  }
  const row = document.createElement("div");
  row.className = "nz-log-line nz-dim";
  row.textContent = placeholder;
  q(root, "[data-setup-log]")?.replaceChildren(row);
}

const STEP_WORDS: Record<string, string> = {
  waiting: "Waiting",
  running: "Running",
  done: "Done",
  skipped: "Skipped",
  failed: "Failed",
};

function renderSteps(root: HTMLElement, run: SetupRunView | null): void {
  const list = q(root, "[data-setup-steps]");
  if (!list) return;
  const steps = run?.steps ?? [];
  show(list, Boolean(run));
  list.replaceChildren(
    ...Array.from({ length: SETUP_STEP_COUNT }, (_, index) => {
      const step = steps[index];
      // A run that ended while a step ran (it stopped reporting) stopped at that step.
      const state =
        step?.state === "running" && run?.state !== "running"
          ? "failed"
          : (step?.state ?? "waiting");
      const item = document.createElement("li");
      item.className = "nz-setup-step";
      item.dataset.state = state;
      const dot = document.createElement("span");
      dot.className = "nz-setup-step-dot";
      dot.setAttribute("aria-hidden", "true");
      const title = document.createElement("span");
      title.className = "nz-setup-step-title";
      title.textContent = `${index + 1}. ${step?.title ?? SETUP_STEPS[index] ?? ""}`;
      const word = document.createElement("span");
      word.className = "nz-visually-hidden";
      word.textContent = `: ${STEP_WORDS[state] ?? state}`;
      item.append(dot, title, word);
      if (step?.note) item.title = step.note;
      return item;
    }),
  );
  const done = steps.filter((step) => step.state === "done" || step.state === "skipped").length;
  text(root, "[data-setup-progress-text]", run ? `${done} of ${SETUP_STEP_COUNT} steps` : "");
}

/** "Run setup" before any run, "Run setup again" after; only for who may set the server up. */
function renderSetupButton(root: HTMLElement): void {
  const again = q<HTMLButtonElement>(root, "[data-setup-again]");
  if (!again || !session) return;
  const running = session.run?.state === "running";
  again.hidden = !session.canManage || running;
  again.textContent = session.run ? "Run setup again" : "Run setup";
}

/** Paints the banner over the Setup tab, or hides it. */
function paintNotice(root: HTMLElement, value: SetupNotice | null): void {
  if (session) session.notice = value;
  const notice = q(root, "[data-setup-notice]");
  if (!notice) return;
  text(notice, "[data-setup-notice-text]", value?.text ?? "");
  if (value?.tone === "done") notice.dataset.tone = "ok";
  else delete notice.dataset.tone;
  notice.hidden = !value;
  show(q(notice, "[data-setup-show-dns]"), Boolean(value?.dns));
}

/** Words the dialog says itself: before a run it starts (`run`), or after one finished. */
function noticeOf(
  root: HTMLElement,
  words: string | null,
  tone: "run" | "done",
  dns = false,
): void {
  paintNotice(root, words ? { text: words, tone, dns, local: tone === "run" } : null);
}

function renderRun(root: HTMLElement, run: SetupRunView | null): void {
  if (!session) return;
  session.run = run;
  // A run that stopped, failed or finished takes "Setup is already running…" with it (32.12).
  paintNotice(root, noticeForRun(session.notice, run));
  const failure = run?.state === "failed" ? run.failure : null;
  session.failureMessage = failure?.message ?? null;
  const server = latestServer(session.serverId);
  const stateLine =
    run?.stateLine ??
    (server && serverIsSetUp(server.readiness)
      ? SETUP_MESSAGES.joinedWithoutSetup
      : SETUP_MESSAGES.neverRun);
  text(root, "[data-setup-state]", stateLine);
  show(q(root, "[data-setup-live]"), run?.state === "running");
  renderSteps(root, run);
  const box = q(root, "[data-setup-failure]");
  show(box, Boolean(failure));
  if (failure) {
    text(root, "[data-setup-failure-message]", failure.message);
    q(root, "[data-setup-failure-hints]")?.replaceChildren(
      ...failure.hints.map((hint) => {
        const item = document.createElement("li");
        item.textContent = hint;
        return item;
      }),
    );
    show(q(root, "[data-setup-fix]"), Boolean(failure.fixCommand));
    text(root, "[data-setup-fix-command]", failure.fixCommand ?? "");
    const fixCopy = q(root, "[data-setup-fix-copy]");
    if (fixCopy) fixCopy.dataset.copy = failure.fixCommand ?? "";
  }
  const manage = session.canManage;
  const useUser = q<HTMLButtonElement>(root, "[data-setup-use-user]");
  if (useUser) {
    useUser.hidden = !manage || !failure?.suggestedUser;
    useUser.dataset.user = failure?.suggestedUser ?? "";
    text(
      useUser,
      "[data-setup-use-user-label]",
      failure?.suggestedUser ? suggestedUserButtonLabel(failure.suggestedUser) : "",
    );
  }
  const trust = q<HTMLButtonElement>(root, "[data-setup-trust]");
  if (trust) {
    trust.hidden = !manage || failure?.kind !== "host_key_unknown" || !failure.presentedFingerprint;
    trust.dataset.fingerprint = failure?.presentedFingerprint ?? "";
  }
  // A changed host key: the person can forget the old one here (R3-05).
  show(q(root, "[data-setup-forget]"), manage && failure?.kind === "host_key_changed");
  // Nearzero 0.1.x on the server (spec 32.10): the button, then what goes and the question.
  const legacy = manage && failure?.kind === "legacy_found" ? failure : null;
  show(q(root, "[data-setup-remove-legacy]"), Boolean(legacy) && !legacyAsked(root));
  if (!legacy) show(q(root, "[data-setup-legacy]"), false);
  q(root, "[data-setup-legacy-list]")?.replaceChildren(
    ...(legacy?.legacy?.lines ?? []).map((line) => {
      const item = document.createElement("li");
      item.textContent = line;
      return item;
    }),
  );
  renderSetupButton(root);
  if (run?.state === "running") session.followed.add(run.id);
  if (run?.state === "succeeded") void finished(root, run);
  // A run that fails while the dialog follows it says so, as a success does (G3-08).
  if (run?.state === "failed" && session.followed.has(run.id) && !session.announced.has(run.id)) {
    session.announced.add(run.id);
    showToast(SETUP_MESSAGES.failedToast, { tone: "error" });
  }
}

function legacyAsked(root: HTMLElement): boolean {
  return q(root, "[data-setup-legacy]")?.hidden === false;
}

/** Shows or hides the question of Remove 0.1.x in place of its button. */
function askLegacy(root: HTMLElement, open: boolean): void {
  show(q(root, "[data-setup-legacy]"), open);
  show(q(root, "[data-setup-remove-legacy]"), !open);
  const focus = open ? "[data-setup-legacy-confirm]" : "[data-setup-remove-legacy]";
  q<HTMLButtonElement>(root, focus)?.focus();
}

async function finished(root: HTMLElement, run: SetupRunView): Promise<void> {
  if (!session || session.announced.has(run.id) || !session.followed.has(run.id)) return;
  session.announced.add(run.id);
  const serverId = session.serverId;
  showToast(SETUP_MESSAGES.completedToast, { tone: "success" });
  const card = await loadAddresses(root, serverId, true);
  if (session?.serverId !== serverId) return;
  if (card?.shown && card.address && card.address.status !== "ready") {
    // The record is still missing: the dialog stays open and says where to add it (spec 9.3).
    noticeOf(root, SETUP_MESSAGES.completedDnsPending, "done", true);
    return;
  }
  // Nothing left to do: the card behind already says Ready (client/server-state.ts).
  noticeOf(root, null, "done");
  window.setTimeout(() => {
    const current = dialog();
    if (session?.serverId === serverId && current?.open) current.close();
  }, 1200);
}

/**
 * "Servers reach Nearzero at <address>", with its warning (spec 32.14): the same markup Add
 * server renders (components/servers/ControlAddress.astro).
 */
function paintControlAddress(box: HTMLElement | null, view: ControlAddressView | null): void {
  if (!box) return;
  box.hidden = !view;
  const line = q(box, "[data-control-address-line]");
  if (line) {
    if (view?.url && view.line.endsWith(view.url)) {
      const code = document.createElement("code");
      code.className = "nz-code nz-reach-url";
      code.textContent = view.url;
      line.replaceChildren(view.line.slice(0, view.line.length - view.url.length), code);
    } else line.textContent = view?.line ?? "";
  }
  const warning = q(box, "[data-control-address-warning]");
  if (warning) {
    warning.textContent = view?.warning ?? "";
    warning.hidden = !view?.warning;
  }
}

function renderSetup(root: HTMLElement, view: SetupView): void {
  if (!session) return;
  session.setupLoaded = true;
  session.canManage = view.canManage;
  renderCleanupButton(root);
  paintControlAddress(q(root, "[data-control-address]"), view.controlAddress ?? null);
  paintNotice(root, noticeForView(session.notice, view));
  if (view.run && view.run.id !== session.runId) {
    session.runId = view.run.id;
    resetLog(root);
  }
  renderRun(root, view.run);
  const server = latestServer(session.serverId);
  if (server) renderServer(root, server);
}

async function start(
  root: HTMLElement,
  serverId: string,
  body: Record<string, unknown> = {},
  path = "setup",
) {
  if (session?.serverId === serverId) text(root, "[data-setup-state]", SETUP_MESSAGES.starting);
  try {
    const answer = await callApi<{ setup: SetupView; started: boolean }>(
      "POST",
      `/servers/${encodeURIComponent(serverId)}/${path}`,
      body,
    );
    // A run this dialog started is followed from its first state, however fast it fails.
    if (answer.setup.run && session?.serverId === serverId)
      session.followed.add(answer.setup.run.id);
    if (session?.serverId === serverId) renderSetup(root, answer.setup);
    // Its card says Setting up and turns Ready with no reload, even with this dialog closed
    // before the run began (spec 32.23c).
    void watchSetup(serverId);
  } catch (error) {
    const message = asApiError(error).message;
    if (session?.serverId === serverId) {
      text(root, "[data-setup-state]", message);
      // No run started: words set for one ("Removing Nearzero 0.1.x…") go again.
      paintNotice(root, noticeForRun(session.notice, session.run));
    }
    showToast(message, { tone: "error" });
  }
}

function follow(root: HTMLElement, serverId: string): void {
  if (!session) return;
  session.source?.close();
  if (typeof EventSource === "undefined") return;
  const source = new EventSource(`/api/v1/servers/${encodeURIComponent(serverId)}/setup/events`, {
    withCredentials: true,
  });
  session.source = source;
  followServer(serverId, true);
  source.addEventListener("run", (event) => {
    if (!session || session.serverId !== serverId) return;
    try {
      const { run } = JSON.parse((event as MessageEvent).data) as { run: SetupRunView | null };
      if (run && run.id !== session.runId) {
        session.runId = run.id;
        resetLog(root);
      }
      renderRun(root, run);
    } catch {
      // A state that doesn't parse is skipped; the next one replaces it.
    }
  });
  source.addEventListener("log", (event) => {
    if (!session || session.serverId !== serverId) return;
    try {
      appendLines(root, [
        JSON.parse((event as MessageEvent).data) as { seq: number; text: string },
      ]);
    } catch {
      // Skipped; "Copy" reads the stored log.
    }
  });
  // The server's own view: the one live state every place that shows it paints from.
  source.addEventListener("server", (event) => {
    if (!session || session.serverId !== serverId) return;
    try {
      const { server } = JSON.parse((event as MessageEvent).data) as { server: ServerView };
      if (server?.id === serverId) publishServer(server);
    } catch {
      // The next one replaces it.
    }
  });
}

function reset(root: HTMLElement, server: ServerView | null): void {
  text(root, "[data-sd-name]", server?.name ?? "Server");
  text(root, "[data-sd-target]", server ? serverSignIn(server) : "");
  const status = server ? serverBadge(server) : null;
  pill(q(root, "[data-sd-badge]"), status?.tone ?? "idle", status?.label ?? "");
  for (const group of root.querySelectorAll("[data-sd-fields]")) group.replaceChildren();
  text(root, "[data-sd-description]", "");
  show(q(root, "[data-sd-description-group]"), false);
  show(q(root, "[data-details-forget-key]"), false);
  show(q(root, "[data-sd-update-runner]"), false);
  show(q(root, "[data-sd-runner-update]"), false);
  show(q(root, "[data-sd-address-group]"), false);
  show(q(root, "[data-sd-no-domain]"), false);
  show(q(root, "[data-sd-dns-error]"), false);
  show(q(root, "[data-sd-dns-loading]"), true);
  for (const address of root.querySelectorAll<HTMLElement>("[data-address]")) {
    address.hidden = true;
    address.dataset.serverId = server?.id ?? session?.serverId ?? "";
  }
  renderChecking(root);
  renderAudit(root, null);
  renderUpdates(root, null, null);
  renderCleanup(root, null);
  noticeOf(root, null, "run");
  paintControlAddress(q(root, "[data-control-address]"), null);
  show(q(root, "[data-setup-failure]"), false);
  for (const selector of [
    "[data-setup-use-user]",
    "[data-setup-trust]",
    "[data-setup-forget]",
    "[data-setup-remove-legacy]",
    "[data-setup-legacy]",
    "[data-setup-again]",
  ]) {
    show(q(root, selector), false);
  }
  text(root, "[data-setup-state]", "");
  show(q(root, "[data-setup-live]"), false);
  renderSteps(root, null);
  resetLog(root);
  if (server) renderServer(root, server);
}

export interface OpenOptions {
  /** Starts setup (or rejoins the run going, or retries a stalled one). */
  start?: boolean;
  /** The tab to open on; by default Setup for a server that needs setup, else Overview. */
  tab?: ServerDialogTab;
  opener?: Element | null;
  server?: ServerView | null;
}

export async function openServer(serverId: string, options: OpenOptions = {}): Promise<void> {
  const root = dialog();
  if (!root) return;
  if (session && session.serverId !== serverId) {
    session.source?.close();
    followServer(session.serverId, false);
  }
  const known = options.server ?? latestServer(serverId);
  const reopened = session?.serverId === serverId && root.open;
  if (!reopened) {
    session?.source?.close();
    session = {
      serverId,
      source: null,
      runId: null,
      lines: [],
      lastSeq: 0,
      failureMessage: null,
      announced: new Set(),
      followed: new Set(),
      run: null,
      setupLoaded: false,
      canManage: false,
      tabChosen: false,
      notice: null,
      validation: null,
    };
    reset(root, known);
    selectTab(root, options.tab ?? (known ? openingTab(known.readiness) : "overview"));
    openDialog(root, options.opener ?? null);
  } else if (options.tab) {
    selectTab(root, options.tab);
  }
  const current = session as Session;
  if (options.start) current.tabChosen = true;
  const id = encodeURIComponent(serverId);
  // The monitoring view and its alert settings follow the server shown (client/monitoring.ts).
  q(root, "[data-server-monitoring-mount] [data-monitoring]")?.dispatchEvent(
    new CustomEvent("nz:monitoring-target", { detail: { target: serverId }, bubbles: true }),
  );
  const [server, setup, audit, cleanup] = await Promise.allSettled([
    callApi<{ server: ServerView }>("GET", `/servers/${id}`),
    callApi<{ setup: SetupView }>("GET", `/servers/${id}/setup`),
    callApi<{ audit: AuditView | null }>("GET", `/servers/${id}/security-audit`),
    callApi<{ cleanup: DockerCleanupView }>("GET", `/servers/${id}/docker-cleanup`),
  ]);
  if (session?.serverId !== serverId) {
    // Closed before setup began: the person still asked for it, and the page watches it from
    // here (spec 32.23c).
    if (options.start) await start(root, serverId);
    return;
  }
  if (server.status === "fulfilled") {
    publishServer(server.value.server);
    // Opened before its view was known: a server that needs setup moves to Setup, unless the
    // person already picked a tab.
    if (!known && !current.tabChosen && !options.tab)
      selectTab(root, openingTab(server.value.server.readiness));
  } else showToast(asApiError(server.reason).message, { tone: "error" });
  if (setup.status === "fulfilled") renderSetup(root, setup.value.setup);
  else {
    session.setupLoaded = true;
    renderRun(root, null);
  }
  renderAudit(root, audit.status === "fulfilled" ? audit.value.audit : null);
  renderCleanup(root, cleanup.status === "fulfilled" ? cleanup.value.cleanup : null);
  // A cleanup already going (started here or elsewhere) is followed to its end (spec 36).
  if (cleanup.status === "fulfilled" && cleanup.value.cleanup.running)
    followCleanup(root, serverId);
  void loadValidation(root, serverId);
  void loadAddresses(root, serverId, false);
  void loadUpdates(root, serverId, updatesContext);
  if (options.start) await start(root, serverId);
  if (session?.serverId === serverId && root.open) follow(root, serverId);
}

async function busy(button: HTMLButtonElement, work: () => Promise<void>): Promise<void> {
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    await work();
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}

function onClick(event: MouseEvent): void {
  const root = dialog();
  const target = event.target as Element | null;
  if (!root || !target || !root.contains(target) || !session) return;
  const serverId = session.serverId;
  const id = encodeURIComponent(serverId);
  if (target.closest("[data-sd-tab]")) {
    session.tabChosen = true;
    tabPicked(root);
    return;
  }
  // Security updates (spec 46.3): Check now, Update now and its confirmation.
  if (onUpdatesClick(root, target, updatesContext)) return;
  // Clean up now (spec 36): asks first, listing the stopped containers it would remove.
  const cleanupConfirm = q(root, "[data-sd-cleanup-confirm]");
  if (target.closest("[data-sd-cleanup-open]") && cleanupConfirm) {
    cleanupConfirm.hidden = false;
    cleanupConfirm.scrollIntoView({ block: "nearest" });
    void loadCleanupContainers(
      cleanupConfirm,
      serverId,
      q<HTMLButtonElement>(cleanupConfirm, "[data-sd-cleanup-go]"),
    );
    return;
  }
  if (target.closest("[data-sd-cleanup-cancel]") && cleanupConfirm) {
    cleanupConfirm.hidden = true;
    q<HTMLButtonElement>(root, "[data-sd-cleanup-open]")?.focus();
    return;
  }
  const cleanupGo = target.closest<HTMLButtonElement>("[data-sd-cleanup-go]");
  if (cleanupGo && cleanupConfirm) {
    const containers = confirmedContainerIds(cleanupConfirm);
    const name = latestServer(serverId)?.name ?? "the server";
    void busy(cleanupGo, async () => {
      try {
        const answer = await callApi<{ cleanup: DockerCleanupView }>(
          "POST",
          `/servers/${id}/docker-cleanup/run`,
          { containers },
        );
        cleanupConfirm.hidden = true;
        if (session?.serverId !== serverId) return;
        renderCleanup(root, answer.cleanup);
        showToast(`Cleaning up ${name}. This can take a few minutes.`, { tone: "success" });
        followCleanup(root, serverId);
      } catch (error) {
        showToast(asApiError(error).message, { tone: "error", persist: true });
      }
    });
    return;
  }
  const updateButton = target.closest<HTMLButtonElement>("[data-sd-update-runner]");
  if (updateButton) {
    void busy(updateButton, async () => {
      await updateRunner(serverId);
    });
    return;
  }
  const useUser = target.closest<HTMLButtonElement>("[data-setup-use-user]");
  if (useUser) {
    void busy(useUser, async () => {
      resetLog(root);
      await start(root, serverId, { sshUser: useUser.dataset.user ?? "" });
    });
    return;
  }
  const trust = target.closest<HTMLButtonElement>("[data-setup-trust]");
  if (trust) {
    void busy(trust, async () => {
      try {
        await callApi("POST", `/servers/${id}/host-key/trust`, {
          fingerprint: trust.dataset.fingerprint ?? "",
        });
        resetLog(root);
        await start(root, serverId);
      } catch (error) {
        showToast(asApiError(error).message, { tone: "error" });
      }
    });
    return;
  }
  const forget = target.closest<HTMLButtonElement>("[data-setup-forget]");
  if (forget) {
    void busy(forget, async () => {
      try {
        await callApi("DELETE", `/servers/${id}/host-key`);
        resetLog(root);
        await start(root, serverId);
      } catch (error) {
        showToast(asApiError(error).message, { tone: "error" });
      }
    });
    return;
  }
  if (target.closest("[data-setup-remove-legacy]")) {
    askLegacy(root, true);
    return;
  }
  if (target.closest("[data-setup-legacy-cancel]")) {
    askLegacy(root, false);
    return;
  }
  const removeLegacy = target.closest<HTMLButtonElement>("[data-setup-legacy-confirm]");
  if (removeLegacy) {
    void busy(removeLegacy, async () => {
      show(q(root, "[data-setup-legacy]"), false);
      resetLog(root);
      noticeOf(root, LEGACY_REMOVAL.started, "run");
      await start(root, serverId, {}, "setup/remove-legacy");
    });
    return;
  }
  const again = target.closest<HTMLButtonElement>("[data-setup-again]");
  if (again) {
    void busy(again, async () => {
      resetLog(root);
      noticeOf(root, null, "run");
      await start(root, serverId);
    });
    return;
  }
  const dnsRetry = target.closest<HTMLButtonElement>("[data-sd-dns-retry]");
  if (dnsRetry) {
    // The message and its button stay while it looks again (the button reads busy).
    void busy(dnsRetry, async () => {
      const card = await loadAddresses(root, serverId, false);
      // Loaded: the button went with the message, so focus moves to what replaced it.
      if (card && session?.serverId === serverId)
        q<HTMLElement>(root, '[data-sd-panel="dns"]')?.focus();
    });
    return;
  }
  if (target.closest("[data-setup-show-dns]")) {
    session.tabChosen = true;
    selectTab(root, "dns");
    q<HTMLElement>(root, '[data-sd-tab="dns"]')?.focus();
    return;
  }
  if (target.closest("[data-setup-log-copy]") && event.isTrusted) {
    void copy(plainLog(session.lines.join("\n")), "Logs copied");
    return;
  }
  const validate = target.closest<HTMLButtonElement>("[data-validation-run]");
  if (validate) {
    void busy(validate, async () => {
      renderChecking(root);
      try {
        const answer = await callApi<{ validation: ValidationView }>(
          "POST",
          `/servers/${id}/validation`,
        );
        if (session?.serverId === serverId) renderValidation(root, answer.validation);
      } catch (error) {
        if (session?.serverId !== serverId) return;
        renderValidation(root, null);
        text(root, "[data-validation-checked]", asApiError(error).message);
      }
    });
    return;
  }
  const audit = target.closest<HTMLButtonElement>("[data-audit-run]");
  if (audit) {
    void busy(audit, async () => {
      text(root, "[data-audit-checked]", "Reading the server…");
      try {
        const answer = await callApi<{ audit: AuditView }>("POST", `/servers/${id}/security-audit`);
        if (session?.serverId === serverId) renderAudit(root, answer.audit);
      } catch (error) {
        text(root, "[data-audit-checked]", asApiError(error).message);
      }
    });
    return;
  }
  const forgetKey = target.closest<HTMLButtonElement>("[data-details-forget-key]");
  if (forgetKey) {
    void busy(forgetKey, async () => {
      try {
        await callApi("DELETE", `/servers/${id}/host-key`);
        const answer = await callApi<{ server: ServerView }>("GET", `/servers/${id}`);
        publishServer(answer.server);
        showToast("Host key forgotten. The next setup records the server's new one.", {
          tone: "success",
        });
      } catch (error) {
        showToast(asApiError(error).message, { tone: "error" });
      }
    });
  }
}

function onChange(event: Event): void {
  const toggle = event.target as HTMLInputElement | null;
  const root = dialog();
  if (!toggle?.matches || !root || !session || !root.contains(toggle)) return;
  if (onUpdatesChange(root, toggle, updatesContext)) return;
  if (!toggle.matches("[data-cleanup-switch]")) return;
  const serverId = session.serverId;
  const enabled = toggle.checked;
  toggle.disabled = true;
  void callApi<{ cleanup: DockerCleanupView }>(
    "PUT",
    `/servers/${encodeURIComponent(serverId)}/docker-cleanup`,
    { enabled },
  )
    .then((answer) => {
      if (session?.serverId === serverId) renderCleanup(root, answer.cleanup);
      showToast(enabled ? "Daily Docker cleanup is on" : "Daily Docker cleanup is off", {
        tone: "success",
      });
    })
    .catch((error) => {
      toggle.checked = !enabled;
      renderCleanupButton(root);
      showToast(asApiError(error).message, { tone: "error" });
    });
}

export function initServerDialog(): void {
  document.addEventListener("nz:server-setup", (event) => {
    if (!dialog()) return;
    const detail = (event as CustomEvent<{ serverId: string; server?: ServerView | null }>).detail;
    event.preventDefault();
    const server = detail.server ?? latestServer(detail.serverId);
    // A ready server has nothing to set up: it opens as View does.
    if (server?.readiness === "ready") {
      void openServer(detail.serverId, { server });
      return;
    }
    void openServer(detail.serverId, { start: true, tab: "setup", server });
  });

  document.addEventListener("nz:server-details", (event) => {
    if (!dialog()) return;
    const detail = (event as CustomEvent<{ serverId: string; server?: ServerView | null }>).detail;
    event.preventDefault();
    void openServer(detail.serverId, { server: detail.server ?? null });
  });

  // The open server's live state: its header, Overview and Setup tab follow; its app addresses
  // and checks are read again when it moves between needing setup and set up.
  document.addEventListener("nz:server-state", (event) => {
    const root = dialog();
    const { server, before } = (
      event as CustomEvent<{ server: ServerView; before: ServerView | null }>
    ).detail;
    if (!root || !session || session.serverId !== server.id) return;
    renderServer(root, server);
    repaintUpdates(root, updatesContext);
    if (session.setupLoaded && !session.run) renderRun(root, null);
    if (setUpChanged(before?.readiness, server.readiness)) {
      void loadAddresses(root, server.id, false);
      if (root.open) void loadValidation(root, server.id);
    } else if (session.validation) {
      // Still the same checks, in the words of the badge now (spec 32.23c).
      renderValidation(root, session.validation);
    }
  });

  document.addEventListener("click", onClick);
  document.addEventListener("keydown", (event) => {
    if (
      (event.target as Element | null)?.closest?.("#nz-server-details [data-sd-tab]") &&
      session
    ) {
      session.tabChosen = true;
      const root = dialog();
      if (root) tabPicked(root);
    }
  });
  document.addEventListener("change", onChange);
  document.addEventListener("submit", (event) => {
    const form = event.target as HTMLFormElement | null;
    const root = dialog();
    if (!root || !form?.matches("[data-server-update-form]")) return;
    event.preventDefault();
    void onInstallSubmit(form, root, updatesContext);
  });

  // Leaving the page with the dialog open (Open Domains) removes it without a close event.
  document.addEventListener("astro:after-swap", () => {
    if (!session || dialog()?.open) return;
    stopUpdates();
    session.source?.close();
    followServer(session.serverId, false);
    session = null;
  });

  // Closing stops following (setup keeps going on the server; the page keeps watching it).
  document.addEventListener(
    "close",
    (event) => {
      if (event.target !== dialog() || !session) return;
      window.clearTimeout(cleanupTimer);
      stopUpdates();
      session.source?.close();
      followServer(session.serverId, false);
      session = null;
    },
    true,
  );
}
