import {
  ANALYTICS_MESSAGES,
  countryFlag,
  countryName,
  countryTitle,
  durationText,
  lastRefreshedText,
} from "@nearzero/shared/browser";
import { busiestText, logTime, rangeButtonText } from "../lib/analytics-views.ts";
import {
  browserCopyEnvironment,
  COPIED_MESSAGE,
  COPY_REFUSED_MESSAGE,
  copyText,
} from "../lib/copy-text.ts";
import { type ChartSpec, chartTicks, timeText } from "../lib/line-chart.ts";
import { type CutText, requestText, requestUrl } from "../lib/long-text.ts";
import { customRangeOfDays, localInputValue, localTime } from "../lib/m10.ts";
import { servicePath } from "../lib/routes.ts";
import { refreshPage } from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * Analytics in the browser (spec 13.2): the toolbar (spec 35.3), whose time presets and filters
 * apply at once and whose custom days apply with Apply, in the browser's own time; times shown in
 * local time; and the request drawer with Copy URL, Copy JSON and Download JSON (all work over
 * plain HTTP, spec 21.9). The drawer's first line shows the request on one line, cut as the log's
 * Request cell is (spec 32.19). Refresh reads the log again in place, and "Last refreshed" keeps
 * counting in the browser's clock (spec 32.33).
 */

interface RequestRow {
  id: string;
  at: string;
  method: string;
  host: string;
  path: string;
  status: number;
  durationMs: number;
  client: string;
  country?: string | null;
  service?: {
    id: string;
    name: string;
    project: string | null;
    projectId?: string | null;
    environment: string | null;
    environmentId?: string | null;
  } | null;
  /** The server whose router answered (spec 37.1); missing in answers from before it. */
  server?: { id: string; name: string };
  fields: Record<string, unknown>;
}

/** "🇩🇪 Germany (DE)", "Private", "Unknown" or "—" (spec 32.20). */
function countryText(value: string | null | undefined): string {
  const flag = countryFlag(value);
  const code = countryTitle(value);
  return `${flag ? `${flag} ` : ""}${countryName(value)}${code ? ` (${code})` : ""}`;
}

let current: RequestRow | null = null;

function text(value: unknown): string {
  if (value === undefined || value === null || value === "") return "—";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function bytes(value: unknown): string {
  const size = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(size)) return "—";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * What a request carried after its headers. The router counts only that, so a GET, which has
 * none, would read "0 B" as if its size were lost.
 */
function requestBody(value: unknown): string {
  return value !== undefined && Number(value) === 0 ? "None" : bytes(value);
}

/** Rows of a drawer section: a label, its value and, for a value with a page of its own, its address. */
function facts(slot: HTMLElement | null, rows: [string, string, string?][]): void {
  if (!slot) return;
  slot.replaceChildren(
    ...rows.flatMap(([label, value, href]) => {
      const term = document.createElement("dt");
      term.textContent = label;
      const detail = document.createElement("dd");
      if (href) {
        const link = document.createElement("a");
        link.className = "nz-text-link";
        link.href = href;
        link.textContent = value;
        detail.append(link);
      } else detail.textContent = value;
      return [term, detail];
    }),
  );
}

/** The page of the service a request reached; none for another workspace's or a removed one. */
function serviceAddress(service: RequestRow["service"]): string | undefined {
  const workspace = decodeURIComponent(location.pathname.split("/")[1] ?? "");
  return service?.projectId && service.environmentId && workspace
    ? servicePath(workspace, service.projectId, service.environmentId, service.id)
    : undefined;
}

/** A long value on one line, as components/ui/CutText.astro draws it (spec 32.19). */
function cutLine(text: CutText): HTMLElement {
  const line = document.createElement("span");
  line.className = "nz-cut";
  line.title = text.full;
  line.dataset.cutText = "";
  for (const piece of text.pieces) {
    const part = document.createElement("span");
    if (piece.dim) part.className = "nz-dim";
    part.dataset.cut = String(piece.order);
    if (piece.long) part.dataset.long = "";
    part.textContent = piece.text;
    line.append(part);
  }
  return line;
}

/**
 * Opens or shuts a visit in the request lists (spec 37.4). Shut, its one row shows the newest request; opened, that row
 * gives way to the visit's header and every request in it. Focus follows to the row that stands
 * in place of the one pressed.
 */
function toggleVisit(row: HTMLElement): void {
  const body = row.closest("tbody");
  if (!body) return;
  const open = row.getAttribute("aria-expanded") !== "true";
  const summary = body.querySelector<HTMLElement>(":scope > tr.nz-visit-row");
  const head = body.querySelector<HTMLElement>(":scope > tr.nz-visit-head");
  const focused = document.activeElement === row;
  for (const other of body.querySelectorAll<HTMLElement>(":scope > tr")) {
    other.hidden = other === summary ? open : !open;
  }
  body.toggleAttribute("data-open", open);
  if (focused) (open ? head : summary)?.focus();
}

/** The visits standing open, by their first request, which stays the same as a visit grows. */
function openVisits(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>("tbody[data-visit][data-open]"),
    (body) => body.dataset.visit ?? "",
  );
}

function openDrawer(row: HTMLElement): void {
  const dialog = document.querySelector<HTMLDialogElement>("[data-request-drawer]");
  if (!dialog) return;
  try {
    current = JSON.parse(row.dataset.request ?? "") as RequestRow;
  } catch {
    return;
  }
  const entry = current;
  const f = entry.fields;
  const url = requestUrl(entry);
  const summary = dialog.querySelector<HTMLElement>("[data-request-summary]");
  if (summary) {
    const method = document.createElement("span");
    method.className = "nz-code";
    method.textContent = entry.method;
    summary.replaceChildren(method, cutLine(requestText(entry.host, entry.path, url)));
  }
  const slot = (name: string) =>
    dialog.querySelector<HTMLElement>(`[data-request-facts="${name}"]`);
  facts(slot("request"), [
    ["Time", localTime(entry.at, true)],
    ["Method", entry.method],
    ["URL", url],
    ["Host", entry.host || "—"],
    ["Path", entry.path],
    ["Protocol", text(f.RequestProtocol)],
    ["Scheme", text(f.RequestScheme)],
    ["Body", requestBody(f.RequestContentSize)],
  ]);
  facts(slot("response"), [
    ["Status", String(entry.status)],
    ["Duration", durationText(entry.durationMs)],
    ["Size", bytes(f.DownstreamContentSize)],
    ["App's status", text(f.OriginStatus)],
    [
      "App's time",
      typeof f.OriginDuration === "number" ? durationText(f.OriginDuration / 1e6) : "—",
    ],
  ]);
  facts(slot("client"), [
    ["Address", entry.client || "—"],
    ["Country", countryText(entry.country)],
    ["Port", text(f.ClientPort)],
    ["User agent", text(f["request_User-Agent"])],
    ["Referer", text(f.request_Referer)],
  ]);
  const service = entry.service;
  // A project's pages never name a server (spec 37.1): its Logs leave Server out.
  const inProject = row.closest("[data-project-logs]") !== null;
  facts(slot("routing"), [
    [
      "Service",
      service
        ? `${service.name}${service.project && service.environment ? ` (${service.project} · ${service.environment})` : ""}`
        : ANALYTICS_MESSAGES.noService,
      serviceAddress(service),
    ],
    ...(inProject
      ? []
      : ([["Server", entry.server?.name ?? ANALYTICS_MESSAGES.hostServer]] as [string, string][])),
    ["Router", text(f.RouterName)],
    ["Router's service", text(f.ServiceName)],
    ["Upstream", text(f.ServiceURL ?? f.ServiceAddr)],
    ["Entry point", text(f.entryPointName)],
    ["TLS", f.TLSVersion ? [f.TLSVersion, f.TLSCipher].filter(Boolean).map(text).join(" · ") : "—"],
    ["Retries", text(f.RetryAttempts)],
  ]);
  const json = dialog.querySelector<HTMLElement>("[data-request-json]");
  if (json) json.textContent = JSON.stringify(f, null, 2);
  openDialog(dialog, row);
}

function download(): void {
  if (!current) return;
  const blob = new Blob([`${JSON.stringify(current.fields, null, 2)}\n`], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `request-${current.at.replace(/[:.]/g, "-")}.json`;
  const host = document.querySelector("dialog[open]") ?? document.body;
  host.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** "Last refreshed 1:42 PM", then how long ago, in the browser's clock (spec 32.33). */
function showRefreshed(): void {
  for (const slot of document.querySelectorAll<HTMLElement>("[data-analytics-refreshed]")) {
    const at = new Date(slot.dataset.analyticsRefreshed ?? "");
    if (Number.isNaN(at.getTime())) continue;
    const text = lastRefreshedText(at, new Date());
    if (slot.textContent !== text) slot.textContent = text;
    slot.title = at.toLocaleString();
    // The icon-only Refresh button says it on hover too (it reads it as its description).
    if (!slot.id) continue;
    for (const button of document.querySelectorAll<HTMLElement>(
      `[data-analytics-refresh][aria-describedby="${CSS.escape(slot.id)}"]`,
    )) {
      button.title = `${ANALYTICS_MESSAGES.refresh}\n${text}`;
    }
  }
}

/** Times drawn on the server are in its zone; show them in the browser's. */
function localize(): void {
  showRefreshed();
  // The request lists: the time alone today, with the day before; to the second on hover.
  const now = new Date();
  for (const cell of document.querySelectorAll<HTMLElement>("[data-log-time]")) {
    cell.textContent = logTime(cell.dataset.logTime ?? "", now);
    cell.title = localTime(cell.dataset.logTime ?? "", true);
  }
  // A visit within one minute names that minute once: "18:35", else "18:35 to 18:41".
  for (const to of document.querySelectorAll<HTMLElement>(".nz-visit-to")) {
    const [from, last] = [to.previousElementSibling, to.querySelector("time")];
    to.hidden = from?.textContent === last?.textContent;
  }
  for (const input of document.querySelectorAll<HTMLInputElement>("[data-local-time][data-utc]")) {
    const iso = input.dataset.utc;
    if (!iso || input.value) continue;
    // To the millisecond, so a range ending 23:59:59.999 keeps its last minute when the form
    // is sent again (G3-13).
    input.value = localInputValue(new Date(iso));
  }
  // The two date fields show the window's first and last days in the browser's zone.
  for (const input of document.querySelectorAll<HTMLInputElement>("[data-analytics-day]")) {
    const iso = input.dataset.dayUtc;
    if (!iso) continue;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) continue;
    input.value = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 10);
  }
  // The time button's custom days ("13 Dec – 14 Dec"), in the browser's zone.
  for (const label of document.querySelectorAll<HTMLElement>(
    "[data-analytics-range-label][data-from]",
  )) {
    label.textContent = rangeButtonText("custom", label.dataset.from, label.dataset.to);
  }
  // "Busiest at 5:00 PM" on the Requests card, in the browser's zone.
  for (const slot of document.querySelectorAll<HTMLElement>("[data-busiest]")) {
    const start = Number(slot.dataset.busiest);
    if (!Number.isFinite(start)) continue;
    slot.textContent = busiestText(
      start,
      Number(slot.dataset.bucketMs ?? "0"),
      Number(slot.dataset.spanMs ?? "0"),
    );
  }
  for (const zone of document.querySelectorAll<HTMLInputElement>("[data-analytics-tz]")) {
    zone.value = String(new Date().getTimezoneOffset());
  }
  for (const chart of document.querySelectorAll<HTMLElement>(
    "[data-analytics-page] [data-line-chart]",
  )) {
    let spec: ChartSpec;
    try {
      spec = JSON.parse(chart.dataset.lineChart ?? "") as ChartSpec;
    } catch {
      continue;
    }
    const labels = chart.querySelectorAll<HTMLElement>(".nz-chart-x span");
    const ticks = chartTicks(spec.xs.length);
    labels.forEach((label, order) => {
      const index = ticks[order];
      if (index !== undefined) label.textContent = timeText(spec.xs[index] as number, spec.xLabel);
    });
  }
}

/**
 * The toolbar's panels (spec 35.3). A change in the Filters panel applies at once, as every filter
 * does, and the page that comes back opens the panel again with the same field focused, so several
 * filters can be set in a row. What to open again is kept across the swap; closing the panel
 * before the page comes back forgets it.
 */
let reopen: { panel: string; field: string } | null = null;
/** The field to focus when a toolbar panel opens next (else its first one). */
let focusOnOpen: string | null = null;

/** A selector that finds the same field on the next page. */
function fieldSelector(field: HTMLInputElement | HTMLSelectElement): string {
  const name = `[name="${CSS.escape(field.name)}"]`;
  return field instanceof HTMLInputElement && (field.type === "checkbox" || field.type === "radio")
    ? `${name}[value="${CSS.escape(field.value)}"]`
    : name;
}

/**
 * Apply in the time panel: a custom range from the start of the first day to the end of the last
 * (G3-13), in the browser's own time. A day left empty gets the focus instead.
 */
function applyDays(form: HTMLFormElement): void {
  const from = form.querySelector<HTMLInputElement>('[data-analytics-day="from"]');
  const to = form.querySelector<HTMLInputElement>('[data-analytics-day="to"]');
  if (!from || !to) return;
  const empty = [from, to].find((input) => !input.value);
  if (empty) {
    empty.focus();
    return;
  }
  const range = customRangeOfDays(from.value, to.value);
  for (const [name, value] of [
    ["from", range.from],
    ["to", range.to],
  ] as const) {
    const input = form.querySelector<HTMLInputElement>(`input[type="hidden"][name="${name}"]`);
    if (!input) continue;
    input.value = value;
    input.disabled = false;
  }
  for (const preset of form.querySelectorAll<HTMLInputElement>(
    'input[type="radio"][name="range"]',
  )) {
    preset.checked = false;
  }
  const custom = form.querySelector<HTMLInputElement>("[data-analytics-range-custom]");
  if (custom) custom.disabled = false;
  reopen = null;
  form.requestSubmit();
}

/** After the swap: the Filters panel open again, once the page has risen into place. */
function reopenPanel(): void {
  const kept = reopen;
  reopen = null;
  if (!kept) return;
  const panel = document.getElementById(kept.panel);
  const button = document.querySelector<HTMLElement>(`[popovertarget="${CSS.escape(kept.panel)}"]`);
  if (!panel?.matches("[data-analytics-keep-open]") || !button) return;
  const content = panel.closest<HTMLElement>("[data-page-content]");
  const settling = content?.getAnimations().map((animation) => animation.finished) ?? [];
  void Promise.allSettled(settling).then(() => {
    if (!panel.isConnected || panel.matches(":popover-open")) return;
    focusOnOpen = kept.field;
    // From its button, as a click opens it: closing it gives the focus back there, and the
    // button (`source`) closes it rather than opening it again.
    button.focus({ preventScroll: true });
    const show = panel.showPopover as (options?: { source?: HTMLElement }) => void;
    show.call(panel, { source: button });
  });
}

const PRESET_STEPS: Readonly<Record<string, number>> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

/**
 * Keys in the toolbar. The time presets move like a menu's items: the arrows, Home and End move
 * without picking, Space or Enter picks (Enter on the range in use closes the panel). Enter in a
 * custom day applies the days, and Enter in the search applies it. True when the key was handled.
 */
function toolbarKey(event: KeyboardEvent, input: HTMLInputElement): boolean {
  const form = input.closest<HTMLFormElement>("[data-analytics-filters]");
  if (!form || event.isComposing) return false;
  if (input.type === "radio" && input.name === "range") {
    const panel = input.closest<HTMLElement>("[data-analytics-pop]");
    if (!panel) return false;
    const presets = Array.from(
      panel.querySelectorAll<HTMLInputElement>('input[type="radio"][name="range"]'),
    );
    const index = presets.indexOf(input);
    const step = PRESET_STEPS[event.key];
    let next: HTMLInputElement | undefined;
    if (step) next = presets[(index + step + presets.length) % presets.length];
    else if (event.key === "Home") next = presets[0];
    else if (event.key === "End") next = presets[presets.length - 1];
    else if (event.key === "Enter") {
      event.preventDefault();
      if (input.checked) panel.hidePopover();
      else input.click();
      return true;
    } else return false;
    event.preventDefault();
    next?.focus();
    return true;
  }
  if (event.key !== "Enter") return false;
  if (input.matches("[data-analytics-day]")) {
    event.preventDefault();
    applyDays(form);
    return true;
  }
  if (input.type === "search") {
    event.preventDefault();
    reopen = null;
    form.requestSubmit();
    return true;
  }
  return false;
}

export function initAnalytics(): void {
  document.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement | null;
    const form = target?.closest<HTMLFormElement>("[data-analytics-filters]");
    if (!form || !target?.matches("[data-analytics-auto]")) return;
    // Another project: the service picked belongs to the old one.
    if (target.matches("[data-analytics-project]")) {
      const service = form.querySelector<HTMLSelectElement>("[data-analytics-service]");
      if (service) service.value = "";
    }
    // A preset range: the custom days stay out of the address.
    if (target.name === "range") {
      for (const input of form.querySelectorAll<HTMLInputElement>(
        "[data-analytics-range-custom], [data-local-time]",
      ))
        input.disabled = true;
    }
    const panel = target.closest<HTMLElement>("[data-analytics-keep-open]");
    reopen = panel ? { panel: panel.id, field: fieldSelector(target) } : null;
    form.requestSubmit();
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-analytics-filters]")) return;
    // Analytics' custom range is a hidden field, on only while it applies; a project's Logs pick
    // theirs from a select.
    const custom = form.querySelector<HTMLInputElement>("[data-analytics-range-custom]");
    const range =
      custom && !custom.disabled
        ? custom.value
        : form.querySelector<HTMLInputElement>('[name="range"]:checked')?.value;
    if (range !== "custom") {
      for (const input of form.querySelectorAll<HTMLInputElement>(
        "[data-local-time], [data-analytics-tz]",
      ))
        input.disabled = true;
    }
  });

  // A toolbar panel that opens puts the focus in it: on the range in use (else the first custom
  // day), or on the Filters panel's first field; after a swap, on the field that changed.
  document.addEventListener("nz:menu-open", (event) => {
    const panel = event.target;
    if (!(panel instanceof HTMLElement) || !panel.matches("[data-analytics-pop]")) return;
    const wanted = focusOnOpen ? panel.querySelector<HTMLElement>(focusOnOpen) : null;
    focusOnOpen = null;
    const first = panel.querySelector<HTMLElement>(
      'input[name="range"]:checked, [data-analytics-day="from"], select',
    );
    (wanted ?? first)?.focus({ preventScroll: true });
  });

  // The panel closed before the page came back: it stays closed.
  document.addEventListener(
    "toggle",
    (event) => {
      const panel = event.target;
      if (
        reopen &&
        panel instanceof HTMLElement &&
        panel.id === reopen.panel &&
        (event as ToggleEvent).newState === "closed"
      ) {
        reopen = null;
      }
    },
    true,
  );

  document.addEventListener("click", async (event) => {
    const target = event.target as Element | null;
    const apply = target?.closest<HTMLElement>("[data-analytics-apply]");
    if (apply) {
      const form = apply.closest<HTMLFormElement>("[data-analytics-filters]");
      if (form) applyDays(form);
      return;
    }
    // The range in use, picked again: nothing changes, so its panel just closes.
    const preset = target?.closest<HTMLElement>("[data-analytics-preset]");
    if (preset) {
      const radio = preset.querySelector<HTMLInputElement>("input");
      if (!(target instanceof HTMLInputElement) && radio?.checked) {
        preset.closest<HTMLElement>("[popover]")?.hidePopover();
      }
      return;
    }
    const refresh = target?.closest<HTMLElement>("[data-analytics-refresh]");
    if (refresh) {
      event.preventDefault();
      if (refresh.getAttribute("aria-disabled") === "true") return;
      refresh.setAttribute("aria-disabled", "true");
      refresh.setAttribute("aria-busy", "true");
      const opened = openVisits();
      try {
        await refreshPage();
        for (const id of opened) {
          const row = document.querySelector<HTMLElement>(
            `tbody[data-visit="${CSS.escape(id)}"]:not([data-open]) > tr.nz-visit-row`,
          );
          if (row) toggleVisit(row);
        }
      } finally {
        refresh.removeAttribute("aria-disabled");
        refresh.removeAttribute("aria-busy");
      }
      return;
    }
    // The Service cell links to the service; the rest of the row opens the drawer.
    if (target?.closest("a[href]")) return;
    const visit = target?.closest<HTMLElement>("[data-visit-toggle]");
    if (visit) {
      toggleVisit(visit);
      return;
    }
    const row = target?.closest<HTMLElement>("[data-request]");
    if (row) {
      openDrawer(row);
      return;
    }
    if (target?.closest("[data-request-copy-url]") && current && event.isTrusted) {
      const ok = await copyText(requestUrl(current), browserCopyEnvironment());
      showToast(ok ? COPIED_MESSAGE : COPY_REFUSED_MESSAGE, { tone: ok ? "success" : "error" });
      return;
    }
    if (target?.closest("[data-request-copy]") && current && event.isTrusted) {
      const ok = await copyText(JSON.stringify(current.fields, null, 2), browserCopyEnvironment());
      showToast(ok ? COPIED_MESSAGE : COPY_REFUSED_MESSAGE, { tone: ok ? "success" : "error" });
      return;
    }
    if (target?.closest("[data-request-download]")) download();
  });

  document.addEventListener("keydown", (event) => {
    if (event.target instanceof HTMLInputElement && toolbarKey(event, event.target)) return;
    if ((event.target as Element | null)?.closest?.("a[href]")) return;
    const visit = (event.target as Element | null)?.closest?.<HTMLElement>("[data-visit-toggle]");
    if (visit && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      toggleVisit(visit);
      return;
    }
    const row = (event.target as Element | null)?.closest?.<HTMLElement>("[data-request]");
    if (row && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      openDrawer(row);
    }
  });

  // "Last refreshed … · 3 min ago" keeps up while the page is open.
  setInterval(showRefreshed, 15_000);

  const routed = document.querySelector('meta[name="astro-view-transitions-enabled"]') !== null;
  document.addEventListener("astro:page-load", reopenPanel);
  if (routed) document.addEventListener("astro:page-load", localize);
  else if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", localize);
  else localize();
}
