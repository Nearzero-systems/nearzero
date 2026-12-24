import { DOMAIN_RECHECK_MS, domainCheckedText, ownDomainCheck } from "../lib/domains.ts";
import { asApiError, callApi, clearErrors, refreshPage, showErrors } from "./api.ts";
import { rememberLiveAt } from "./deploys.ts";
import { openDialog } from "./dialogs.ts";
import { recordFields, recordRow } from "./records.ts";
import { showToast } from "./toasts.ts";

/**
 * A service's Add domain dialog (spec 10.6). Generate asks GET …/hostnames/suggestion ("It will
 * be live at https://…", the server's missing record with Check again, or nothing to generate
 * under with "Open Domains"); Use my own domain previews the name (POST /domains/hostnames/preview:
 * the A record, and whether it already points at the service's server). Port and path come from
 * the service; Compose services pick the inner service. Adding is all or nothing: a route that
 * can't be written saves nothing, and the reason is shown.
 */

interface Suggestion {
  available: boolean;
  hostname?: string;
  message: string;
  record?: { type: string; name: string; value: string | null; message: string; status: string };
  composeServices?: { name: string; port: number | null }[];
  servicePort?: number | null;
}

interface Preview {
  valid: boolean;
  message: string;
  record: {
    type: string;
    name: string;
    fullName?: string;
    zone?: string;
    value: string | null;
  } | null;
  canAdd: boolean;
  hint?: string | null;
  proxyWarning?: string | null;
  addressHelp?: string | null;
  dns?: { status: string; proxiedBy: string | null; warnings: string[]; checkedAt: string | null };
}

let ticket = 0;
let previewTimer: number | undefined;
/** The next check by itself, while a record isn't there yet (spec 32.35). */
let recheckTimer: number | undefined;

/** A click on Check now shows "Checking…" at least this long, so it is seen to run. */
const CHECKING_AT_LEAST_MS = 400;

function setChecking(button: HTMLElement | null, checking: boolean): void {
  if (!button) return;
  if (checking) {
    button.dataset.label ??= button.textContent ?? "";
    button.textContent = "Checking…";
    button.setAttribute("aria-disabled", "true");
    button.setAttribute("aria-busy", "true");
  } else {
    if (button.dataset.label !== undefined) button.textContent = button.dataset.label;
    button.removeAttribute("aria-disabled");
    button.removeAttribute("aria-busy");
  }
}

/** Checks again by itself in a while, as long as the dialog still shows the same thing. */
function checkAgainLater(box: HTMLFormElement, still: () => boolean, check: () => void): void {
  window.clearTimeout(recheckTimer);
  recheckTimer = window.setTimeout(() => {
    if (box.closest("dialog")?.open && still()) check();
  }, DOMAIN_RECHECK_MS);
}

function form(): HTMLFormElement | null {
  return document.querySelector<HTMLFormElement>("[data-add-domain]");
}

function serviceOf(box: HTMLFormElement): { id: string; kind: string; port: string } {
  const option = box.querySelector<HTMLSelectElement>("[data-domain-service]")?.selectedOptions[0];
  return {
    id: option?.value ?? "",
    kind: option?.dataset.kind ?? "",
    port: option?.dataset.port ?? "",
  };
}

function modeOf(box: HTMLFormElement): "generate" | "own" {
  return box.querySelector<HTMLInputElement>('input[name="mode"]:checked')?.value === "own"
    ? "own"
    : "generate";
}

function fillCompose(
  box: HTMLFormElement,
  services: { name: string; port: number | null }[],
): void {
  const select = box.querySelector<HTMLSelectElement>("[data-domain-compose-select]");
  if (!select) return;
  const current = select.value;
  select.replaceChildren(
    new Option("Choose a service", ""),
    ...services.map(
      (item) => new Option(item.port ? `${item.name} (port ${item.port})` : item.name, item.name),
    ),
  );
  if (services.some((item) => item.name === current)) select.value = current;
  else if (services.length === 1) select.value = services[0]?.name ?? "";
}

async function loadSuggestion(box: HTMLFormElement, clicked = false): Promise<void> {
  const service = serviceOf(box);
  const mine = ++ticket;
  window.clearTimeout(recheckTimer);
  const button = box.querySelector<HTMLElement>("[data-domain-check]");
  const started = Date.now();
  if (clicked) setChecking(button, true);
  const text = box.querySelector<HTMLElement>("[data-domain-suggestion]");
  const recordCard = box.querySelector<HTMLElement>("[data-domain-record]");
  const openDomains = box.querySelector<HTMLElement>("[data-domain-open]");
  const submit = box.querySelector<HTMLButtonElement>("[data-domain-submit]");
  if (!service.id) return;
  try {
    const suggestion = await callApi<Suggestion>(
      "GET",
      `/services/${encodeURIComponent(service.id)}/hostnames/suggestion`,
    );
    if (mine !== ticket) return;
    if (text) text.textContent = suggestion.message;
    if (openDomains) openDomains.hidden = suggestion.available;
    if (submit && modeOf(box) === "generate") submit.disabled = !suggestion.available;
    if (recordCard) {
      recordCard.hidden = !suggestion.record;
      if (suggestion.record) {
        const message = box.querySelector<HTMLElement>("[data-domain-record-message]");
        if (message) message.textContent = suggestion.record.message;
        box
          .querySelector("[data-domain-record-row]")
          ?.replaceChildren(recordRow(suggestion.record));
        // The server's record is missing: look again by itself until it is there (32.35).
        if (suggestion.record.status !== "points_here")
          checkAgainLater(
            box,
            () => modeOf(box) === "generate" && serviceOf(box).id === service.id,
            () => void loadSuggestion(box),
          );
      }
    }
    fillCompose(box, suggestion.composeServices ?? []);
    const port = box.querySelector<HTMLInputElement>("[data-domain-port]");
    if (port && !port.dataset.edited && suggestion.servicePort)
      port.value = String(suggestion.servicePort);
  } catch (error) {
    if (mine !== ticket) return;
    if (text) text.textContent = asApiError(error).message;
    if (submit && modeOf(box) === "generate") submit.disabled = true;
  } finally {
    if (clicked) {
      await waitUntil(started + CHECKING_AT_LEAST_MS);
      setChecking(button, false);
    }
  }
}

function waitUntil(at: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, Math.max(0, at - Date.now())));
}

/**
 * Use my own domain: the record to add and whether DNS has it yet (spec 10.6, 32.35). Checks by
 * itself every 15 seconds until the name points here; Check now looks DNS up again at once.
 */
async function preview(
  box: HTMLFormElement,
  how: "typed" | "again" | "clicked" = "typed",
): Promise<void> {
  const clicked = how === "clicked";
  const host = box.querySelector<HTMLInputElement>("[data-domain-host]");
  const card = box.querySelector<HTMLElement>("[data-domain-own-record]");
  const submit = box.querySelector<HTMLButtonElement>("[data-domain-submit]");
  const button = box.querySelector<HTMLElement>("[data-domain-own-check]");
  const hostname = host?.value.trim() ?? "";
  window.clearTimeout(recheckTimer);
  if (!host || !card) return;
  if (!hostname) {
    card.hidden = true;
    return;
  }
  const mine = ++ticket;
  const started = Date.now();
  setChecking(button, true);
  try {
    const answer = await callApi<Preview>("POST", "/domains/hostnames/preview", {
      hostname,
      serviceId: serviceOf(box).id,
      // Checking again, by itself or with Check now, looks DNS up again (spec 32.35).
      ...(how === "typed" ? {} : { fresh: true }),
    });
    if (mine !== ticket) return;
    const slot = host.closest("[data-field]")?.querySelector<HTMLElement>("[data-field-error]");
    if (!answer.valid) {
      card.hidden = true;
      if (slot) {
        slot.textContent = answer.message;
        slot.hidden = false;
      }
      if (submit) submit.disabled = true;
      return;
    }
    if (slot) slot.hidden = true;
    card.hidden = !answer.record;
    if (answer.record) drawOwnRecord(box, answer);
    if (submit) submit.disabled = !answer.canAdd;
    const pointsHere = answer.dns?.status === "points_here";
    if (answer.record && !pointsHere) {
      checkAgainLater(
        box,
        () => modeOf(box) === "own" && host.value.trim() === hostname,
        () => void preview(box, "again"),
      );
    }
  } catch (error) {
    if (mine !== ticket) return;
    const status = box.querySelector<HTMLElement>("[data-domain-own-status]");
    if (status) status.textContent = asApiError(error).message;
  } finally {
    if (clicked) await waitUntil(started + CHECKING_AT_LEAST_MS);
    if (mine === ticket) setChecking(button, false);
  }
}

/** The card: where to add it, Type, Name and Value to copy, the status, and when it was checked. */
function drawOwnRecord(box: HTMLFormElement, answer: Preview): void {
  const record = answer.record;
  if (!record) return;
  const full = record.fullName ?? record.name;
  const where = box.querySelector<HTMLElement>("[data-domain-own-where]");
  if (where)
    where.textContent = `Add it at your DNS provider${record.zone ? `, in the records of ${record.zone}` : ""}. Keep the proxy off (DNS only): Let's Encrypt has to reach this server directly.`;
  box
    .querySelector("[data-domain-own-fields]")
    ?.replaceChildren(recordFields({ type: record.type, name: record.name, value: record.value }));
  const fullLine = box.querySelector<HTMLElement>("[data-domain-own-full]");
  if (fullLine) {
    fullLine.hidden = record.name === full;
    fullLine.textContent = `Some providers want the full name: ${full}`;
  }
  const status = answer.dns?.status ?? "unknown";
  const view = ownDomainCheck({
    status,
    name: full,
    message: answer.message,
    proxiedBy: answer.dns?.proxiedBy ?? null,
    canAdd: answer.canAdd,
    addressKnown: !answer.addressHelp,
  });
  const pill = box.querySelector<HTMLElement>("[data-domain-own-pill]");
  if (pill) {
    pill.dataset.status = view.tone;
    pill.textContent = view.label;
  }
  const text = box.querySelector<HTMLElement>("[data-domain-own-status]");
  if (text) {
    const warnings = status === "points_here" ? (answer.dns?.warnings ?? []) : [];
    text.textContent = [view.text, ...warnings].join(" ");
  }
  const help = box.querySelector<HTMLElement>("[data-domain-own-help]");
  if (help) {
    help.hidden = !answer.addressHelp;
    help.textContent = answer.addressHelp ?? "";
  }
  const checked = box.querySelector<HTMLElement>("[data-domain-own-checked]");
  if (checked)
    checked.textContent = domainCheckedText(
      answer.dns?.checkedAt ?? null,
      status !== "points_here",
    );
}

function sync(box: HTMLFormElement, serviceChanged: boolean): void {
  const service = serviceOf(box);
  const compose = box.querySelector<HTMLElement>("[data-domain-compose]");
  if (compose) compose.hidden = service.kind !== "compose";
  const port = box.querySelector<HTMLInputElement>("[data-domain-port]");
  if (port && serviceChanged) {
    port.value = service.port;
    delete port.dataset.edited;
  }
  const mode = modeOf(box);
  for (const panel of box.querySelectorAll<HTMLElement>("[data-domain-panel]")) {
    panel.hidden = panel.dataset.domainPanel !== mode;
  }
  const submit = box.querySelector<HTMLButtonElement>("[data-domain-submit]");
  if (submit) {
    submit.textContent = mode === "own" ? "Add domain" : "Generate domain";
    submit.disabled = mode === "own";
  }
  clearErrors(box);
  if (mode === "generate") void loadSuggestion(box);
  else void preview(box);
}

function placement(box: HTMLFormElement): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  // Only a port the person typed is saved on the hostname; the service port shown there is
  // followed instead, so it keeps up when the service port changes (spec 32.27b).
  const field = box.querySelector<HTMLInputElement>("[data-domain-port]");
  const port = field?.value.trim();
  if (port && field?.dataset.edited) body.port = Number(port);
  const path = box.querySelector<HTMLInputElement>('input[name="path"]')?.value.trim();
  if (path) body.path = path;
  if (serviceOf(box).kind === "compose") {
    const inner = box.querySelector<HTMLSelectElement>("[data-domain-compose-select]")?.value;
    if (inner) body.composeService = inner;
  }
  return body;
}

async function submit(box: HTMLFormElement): Promise<void> {
  const service = serviceOf(box);
  const mode = modeOf(box);
  box.setAttribute("data-busy", "");
  try {
    const answer =
      mode === "generate"
        ? await callApi<{
            hostname: { url: string };
            message: string;
            missingRecord: { message: string } | null;
          }>(
            "POST",
            `/services/${encodeURIComponent(service.id)}/hostnames/generate`,
            placement(box),
          )
        : await callApi<{ hostname: { url: string }; message: string; missingRecord?: null }>(
            "POST",
            "/domains/hostnames",
            {
              hostname:
                box.querySelector<HTMLInputElement>("[data-domain-host]")?.value.trim() ?? "",
              connect: { serviceId: service.id, ...placement(box) },
            },
          );
    showToast(answer.message, { tone: "success" });
    if (answer.missingRecord)
      showToast(answer.missingRecord.message, { tone: "info", persist: true });
    rememberLiveAt(service.id, answer.hostname.url);
    box.closest("dialog")?.close();
    await refreshPage();
  } catch (error) {
    const problem = asApiError(error);
    showErrors(box, problem);
  } finally {
    box.removeAttribute("data-busy");
  }
}

/**
 * Opens Add domain to generate a hostname for one service: for a Compose app whose file doesn't
 * say which of its services answers the web, so the person picks it (spec 10.6).
 */
export function chooseDomain(serviceId: string, opener: HTMLElement): boolean {
  const box = form();
  const dialog = box?.closest("dialog");
  const service = box?.querySelector<HTMLSelectElement>("[data-domain-service]");
  const generate = box?.querySelector<HTMLInputElement>('input[name="mode"][value="generate"]');
  if (!box || !dialog || !service || !generate) return false;
  service.value = serviceId;
  if (service.value !== serviceId) return false;
  generate.checked = true;
  openDialog(dialog, opener);
  sync(box, true);
  box.querySelector<HTMLElement>("[data-domain-compose-select]")?.focus();
  return true;
}

export function initAddDomain(): void {
  document.addEventListener("change", (event) => {
    const target = event.target as HTMLElement | null;
    const box = target?.closest<HTMLFormElement>("[data-add-domain]");
    if (box && !target?.matches("[data-domain-host], [data-domain-port], input[name='path']")) {
      sync(box, target?.matches("[data-domain-service]") ?? false);
    }
  });
  document.addEventListener("input", (event) => {
    const target = event.target as HTMLElement | null;
    const box = target?.closest<HTMLFormElement>("[data-add-domain]");
    if (!box) return;
    if (target?.matches("[data-domain-port]")) (target as HTMLInputElement).dataset.edited = "true";
    if (target?.matches("[data-domain-host]")) {
      window.clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => void preview(box), 500);
    }
  });
  // Runs after dialogs.ts filled the service and mode from the opener.
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    if (target?.closest('[data-dialog-open="nz-add-domain"]')) {
      const box = form();
      if (box) sync(box, true);
      return;
    }
    const box = target?.closest<HTMLFormElement>("[data-add-domain]");
    if (!box) return;
    const check = target?.closest<HTMLElement>("[data-domain-check], [data-domain-own-check]");
    if (!check) return;
    event.preventDefault();
    if (check.getAttribute("aria-busy") === "true") return;
    if (check.matches("[data-domain-check]")) void loadSuggestion(box, true);
    else void preview(box, "clicked");
  });
  document.addEventListener("submit", (event) => {
    const box = event.target;
    if (!(box instanceof HTMLFormElement) || !box.matches("[data-add-domain]")) return;
    event.preventDefault();
    if (!box.hasAttribute("data-busy")) void submit(box);
  });
}
