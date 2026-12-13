import {
  ANALYTICS_MESSAGES,
  countryFlag,
  countryName,
  countryTitle,
  durationText,
  lastRefreshedText,
} from "@nearzero/shared/browser";
import { busiestText, logTime } from "../lib/analytics-views.ts";
import {
  browserCopyEnvironment,
  COPIED_MESSAGE,
  COPY_REFUSED_MESSAGE,
  copyText,
} from "../lib/copy-text.ts";
import { type ChartSpec, chartTicks, timeText } from "../lib/line-chart.ts";
import { type CutText, requestText, requestUrl } from "../lib/long-text.ts";
import { customRangeOfDays, localInputValue, localTime } from "../lib/m10.ts";
import { refreshPage } from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * Analytics in the browser (spec 13.2): range and status chips apply at once, custom ranges in
 * the browser's own time, times shown in local time, and the request drawer with Copy URL, Copy
 * JSON and Download JSON (all work over plain HTTP, spec 21.9). The drawer's first line shows the
 * request on one line, cut as the log's Request cell is (spec 32.19). Refresh reads the log
 * again in place, and "Last refreshed" keeps counting in the browser's clock (spec 32.33).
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
    name: string;
    project: string | null;
    environment: string | null;
  } | null;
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

function facts(slot: HTMLElement | null, rows: [string, string][]): void {
  if (!slot) return;
  slot.replaceChildren(
    ...rows.flatMap(([label, value]) => {
      const term = document.createElement("dt");
      term.textContent = label;
      const detail = document.createElement("dd");
      detail.textContent = value;
      return [term, detail];
    }),
  );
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
    ["Size", bytes(f.RequestContentSize)],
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
  facts(slot("routing"), [
    [
      "Service",
      service
        ? `${service.name}${service.project && service.environment ? ` (${service.project} · ${service.environment})` : ""}`
        : ANALYTICS_MESSAGES.noService,
    ],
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

/** "Last refreshed 13:42:27", then how long ago, in the browser's clock (spec 32.33). */
function showRefreshed(): void {
  for (const slot of document.querySelectorAll<HTMLElement>("[data-analytics-refreshed]")) {
    const at = new Date(slot.dataset.analyticsRefreshed ?? "");
    if (Number.isNaN(at.getTime())) continue;
    const text = lastRefreshedText(at, new Date());
    if (slot.textContent !== text) slot.textContent = text;
    slot.title = at.toLocaleString();
  }
}

/** Times drawn on the server are in its zone; show them in the browser's. */
function localize(): void {
  showRefreshed();
  for (const cell of document.querySelectorAll<HTMLElement>("[data-local-iso]")) {
    cell.textContent = localTime(cell.dataset.localIso ?? "", true);
  }
  // A project's Logs: the time alone today, with the day before.
  const now = new Date();
  for (const cell of document.querySelectorAll<HTMLElement>("[data-log-time]")) {
    cell.textContent = logTime(cell.dataset.logTime ?? "", now);
    cell.title = localTime(cell.dataset.logTime ?? "", true);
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
  // "Busiest at 17:00" on the Requests card, in the browser's zone.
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
 * A project's Logs with Follow on (`data-logs-follow-requests`, its newest page): the log is read
 * again every few seconds, but not while a request is open, a field has focus or the tab is away.
 */
const FOLLOW_EVERY_MS = 5_000;
let followTimer: number | undefined;

function follow(): void {
  window.clearTimeout(followTimer);
  if (!document.querySelector("[data-logs-follow-requests]")) return;
  followTimer = window.setTimeout(() => {
    const active = document.activeElement;
    const busy =
      document.hidden ||
      document.querySelector("dialog[open]") !== null ||
      (active instanceof HTMLElement &&
        active.matches("input:not([type=checkbox]), select, textarea"));
    if (busy) {
      follow();
      return;
    }
    void refreshPage();
  }, FOLLOW_EVERY_MS);
}

export function initAnalytics(): void {
  document.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement | null;
    const form = target?.closest<HTMLFormElement>("[data-analytics-filters]");
    if (form && target?.matches("[data-analytics-day]")) {
      // Picking a day makes a custom range from the start of the first day to the end of
      // the last, in the browser's own time.
      const day = (name: string) =>
        form.querySelector<HTMLInputElement>(`[data-analytics-day="${name}"]`)?.value ?? "";
      const from = day("from");
      const to = day("to");
      if (!from || !to) return;
      const set = (name: string, value: string) => {
        const input = form.querySelector<HTMLInputElement>(`input[type="hidden"][name="${name}"]`);
        if (input) input.value = value;
      };
      // Through the last millisecond of the last day (G3-13).
      const range = customRangeOfDays(from, to);
      set("from", range.from);
      set("to", range.to);
      const custom = form.querySelector<HTMLInputElement>('[name="range"][value="custom"]');
      if (custom) custom.checked = true;
      form.requestSubmit();
      return;
    }
    if (!form || !target?.matches("[data-analytics-auto]")) return;
    // Another project: the service picked belongs to the old one.
    if (target.matches("[data-analytics-project]")) {
      const service = form.querySelector<HTMLSelectElement>("[data-analytics-service]");
      if (service) service.value = "";
    }
    if (target.name === "range") {
      const custom = form.querySelector<HTMLElement>("[data-analytics-custom]");
      for (const segment of form.querySelectorAll<HTMLElement>(".nz-segment")) {
        segment.toggleAttribute("data-active", segment.contains(target) && target.checked);
      }
      if (target.value === "custom") {
        if (custom) custom.hidden = false;
        form.querySelector<HTMLInputElement>("[data-analytics-day]")?.focus();
        return;
      }
      for (const input of form.querySelectorAll<HTMLInputElement>("[data-local-time]"))
        input.disabled = true;
    }
    form.requestSubmit();
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-analytics-filters]")) return;
    const range = form.querySelector<HTMLInputElement>('[name="range"]:checked')?.value;
    if (range !== "custom") {
      for (const input of form.querySelectorAll<HTMLInputElement>(
        "[data-local-time], [data-analytics-tz]",
      ))
        input.disabled = true;
    }
  });

  document.addEventListener("click", async (event) => {
    const target = event.target as Element | null;
    const refresh = target?.closest<HTMLElement>("[data-analytics-refresh]");
    if (refresh) {
      event.preventDefault();
      if (refresh.getAttribute("aria-disabled") === "true") return;
      refresh.setAttribute("aria-disabled", "true");
      refresh.setAttribute("aria-busy", "true");
      try {
        await refreshPage();
      } finally {
        refresh.removeAttribute("aria-disabled");
        refresh.removeAttribute("aria-busy");
      }
      return;
    }
    // The Service cell links to the service; the rest of the row opens the drawer.
    if (target?.closest("a[href]")) return;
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
    if ((event.target as Element | null)?.closest?.("a[href]")) return;
    const row = (event.target as Element | null)?.closest?.<HTMLElement>("[data-request]");
    if (row && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      openDrawer(row);
    }
  });

  // "Last refreshed … · 3 min ago" keeps up while the page is open.
  setInterval(showRefreshed, 15_000);

  const routed = document.querySelector('meta[name="astro-view-transitions-enabled"]') !== null;
  document.addEventListener("astro:page-load", follow);
  document.addEventListener("astro:before-swap", () => window.clearTimeout(followTimer));
  if (routed) document.addEventListener("astro:page-load", localize);
  else if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", localize);
  else localize();
}
