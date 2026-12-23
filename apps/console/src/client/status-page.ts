import type { PublicStatusPage } from "@nearzero/shared/browser";
import { type StatusView, statusView } from "../lib/status-view.ts";

/**
 * The public status page's script (spec 47.1): draws the page again in the visitor's own time
 * zone, asks for fresh data every minute without reloading, keeps "Last checked" current, and
 * shows each day's bar label when it's hovered or focused. A day's bars are one stop for the
 * keyboard: the arrow keys, Home and End move between days.
 */

const REFRESH_MS = 60_000;
const TICK_MS = 10_000;

const root = document.querySelector<HTMLElement>("[data-status-root]");
let page: PublicStatusPage | null = null;
try {
  const raw = root?.querySelector("[data-status-data]")?.textContent ?? "";
  page = raw ? ((JSON.parse(raw) as { page: PublicStatusPage }).page ?? null) : null;
} catch {
  page = null;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function serviceNode(service: StatusView["services"][number]): HTMLElement {
  const article = element("article", "nz-statuspage-service");
  const head = element("div", "nz-statuspage-service-head");
  head.append(element("h2", "nz-statuspage-name", service.name));
  const state = element("span", "nz-statuspage-state");
  state.dataset.state = service.state;
  const dot = element("span", "nz-statuspage-dot");
  dot.setAttribute("aria-hidden", "true");
  state.append(dot, document.createTextNode(service.stateText));
  head.append(state);
  article.append(head);
  if (service.cause) article.append(element("p", "nz-statuspage-cause", service.cause));
  const bars = element("ol", "nz-statuspage-bars");
  bars.setAttribute("aria-label", `${service.name}, day by day`);
  service.days.forEach((day, index) => {
    const bar = element("li", "nz-statuspage-bar");
    bar.dataset.tone = day.tone;
    bar.dataset.label = day.label;
    bar.setAttribute("aria-label", day.label);
    bar.tabIndex = index === service.days.length - 1 ? 0 : -1;
    bars.append(bar);
  });
  article.append(bars);
  const scale = element("div", "nz-statuspage-scale");
  scale.append(
    element("span", "nz-statuspage-scale-long", "90 days ago"),
    element("span", "nz-statuspage-scale-short", "30 days ago"),
    element("span", "nz-statuspage-uptime", service.uptime),
    element("span", "", "Today"),
  );
  article.append(scale);
  return article;
}

function draw(data: PublicStatusPage): void {
  if (!root) return;
  const view = statusView(data, Date.now());
  const title = root.querySelector("[data-status-title]");
  if (title) title.textContent = view.title;
  const card = root.querySelector<HTMLElement>("[data-status-overall-card]");
  if (card) card.dataset.tone = view.tone;
  const overall = root.querySelector("[data-status-overall]");
  if (overall && overall.textContent !== view.overall) overall.textContent = view.overall;
  const list = root.querySelector("[data-status-services]");
  if (list) {
    const focused =
      document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
        ? Array.from(list.querySelectorAll(".nz-statuspage-bar")).indexOf(document.activeElement)
        : -1;
    list.replaceChildren(
      ...(view.services.length === 0
        ? [element("p", "nz-statuspage-empty", "No services are on this page yet.")]
        : view.services.map(serviceNode)),
    );
    if (focused >= 0) list.querySelectorAll<HTMLElement>(".nz-statuspage-bar")[focused]?.focus();
  }
  const recent = root.querySelector("[data-status-recent]");
  if (recent) {
    if (view.recent.length === 0) {
      recent.replaceChildren(
        element("p", "nz-statuspage-empty", "No downtime in the last 14 days."),
      );
    } else {
      const items = element("ul", "nz-statuspage-incidents");
      for (const item of view.recent) {
        const li = element("li", "nz-statuspage-incident");
        if (item.to === null) li.dataset.ongoing = "";
        li.append(
          element("p", "nz-statuspage-incident-title", item.title),
          element(
            "p",
            "nz-statuspage-incident-meta",
            item.when ? `${item.when} · ${item.cause}` : item.cause,
          ),
        );
        items.append(li);
      }
      recent.replaceChildren(items);
    }
  }
  tick();
}

function tick(): void {
  if (!root || !page) return;
  const checked = root.querySelector("[data-status-checked]");
  const text = statusView({ ...page, services: [] }, Date.now()).checked;
  if (checked && checked.textContent !== text) checked.textContent = text;
}

async function refresh(): Promise<void> {
  const url = root?.dataset.statusJson;
  if (!url) return;
  try {
    const response = await fetch(url, { cache: "no-store", credentials: "omit" });
    if (!response.ok) return;
    const body = (await response.json()) as { page?: PublicStatusPage };
    if (!body.page) return;
    page = body.page;
    hideTip();
    draw(page);
  } catch {
    // The next minute tries again.
  }
}

// ---- The day labels

const tip = root?.querySelector<HTMLElement>("[data-status-tip]") ?? null;

function showTip(bar: HTMLElement): void {
  if (!tip || !root) return;
  tip.textContent = bar.dataset.label ?? "";
  tip.hidden = false;
  const area = root.getBoundingClientRect();
  const box = bar.getBoundingClientRect();
  const width = tip.offsetWidth;
  const left = Math.min(
    Math.max(box.left + box.width / 2 - width / 2, area.left),
    area.right - width,
  );
  tip.style.left = `${left - area.left}px`;
  tip.style.top = `${box.top - area.top - tip.offsetHeight - 6}px`;
  bar.setAttribute("aria-describedby", tip.id);
}

function hideTip(): void {
  if (tip) tip.hidden = true;
}

function barOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof HTMLElement ? target.closest<HTMLElement>(".nz-statuspage-bar") : null;
}

root?.addEventListener("pointerover", (event) => {
  const bar = barOf(event.target);
  if (bar) showTip(bar);
});
root?.addEventListener("pointerout", (event) => {
  if (barOf(event.target) && !barOf(event.relatedTarget)) hideTip();
});
root?.addEventListener("focusin", (event) => {
  const bar = barOf(event.target);
  if (bar) showTip(bar);
});
root?.addEventListener("focusout", () => hideTip());
root?.addEventListener("keydown", (event) => {
  const bar = barOf(event.target);
  if (!bar) return;
  if (event.key === "Escape") {
    hideTip();
    return;
  }
  const bars = Array.from(bar.parentElement?.children ?? []).filter(
    (item): item is HTMLElement => item instanceof HTMLElement && item.offsetParent !== null,
  );
  const at = bars.indexOf(bar);
  const next =
    event.key === "ArrowLeft"
      ? bars[at - 1]
      : event.key === "ArrowRight"
        ? bars[at + 1]
        : event.key === "Home"
          ? bars[0]
          : event.key === "End"
            ? bars[bars.length - 1]
            : undefined;
  if (!next) return;
  event.preventDefault();
  bar.tabIndex = -1;
  next.tabIndex = 0;
  next.focus();
});

if (page) {
  draw(page);
  setInterval(tick, TICK_MS);
  setInterval(() => void refresh(), REFRESH_MS);
}
