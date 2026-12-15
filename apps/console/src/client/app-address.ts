import type { AppAddressView } from "../lib/data/operations-types.ts";
import { addressAbout, addressSummary, addressTone } from "../lib/domains.ts";
import { asApiError, callApi } from "./api.ts";
import { showToast } from "./toasts.ts";

/**
 * App address lines in the browser (spec 32.3; components/domains/AppAddress.astro): painting a
 * line from its plain view, and Check again, which looks again and repaints the line in place.
 * On the Domains page it asks the target's check; in the server dialog it asks the server's DNS
 * card, and repaints every line of that server on the page (its Overview and DNS tab).
 */

/** What the server's DNS card adds for the DNS tab: the provider's steps. */
export interface AddressExtras {
  provider?: { name: string } | null;
  steps?: string[];
}

function part<T extends HTMLElement = HTMLElement>(root: HTMLElement, name: string): T | null {
  return root.querySelector<T>(`[data-address-${name}]`);
}

/** Opens or folds a row's record from its "DNS record" button. */
function setRecordOpen(root: HTMLElement, open: boolean): void {
  const record = part(root, "fold");
  const toggle = part<HTMLButtonElement>(root, "toggle");
  if (!record || !toggle) return;
  record.hidden = !open;
  toggle.setAttribute("aria-expanded", String(open));
}

/** The Domains panel's line at a glance (spec 39.1), from the rows as they now are. */
function refreshSummary(): void {
  const summary = document.querySelector<HTMLElement>("[data-auto-summary]");
  if (!summary) return;
  const statuses = [
    ...document.querySelectorAll<HTMLElement>("[data-auto-row] [data-address]"),
  ].flatMap((row) => {
    const status = row.dataset.addressStatus as AppAddressView["status"] | undefined;
    return status ? [status] : [];
  });
  const { text, tone } = addressSummary(statuses);
  summary.dataset.status = tone;
  const words = summary.querySelector<HTMLElement>("[data-auto-summary-text]");
  if (words) words.textContent = text;
}

export function paintAddress(
  root: HTMLElement,
  address: AppAddressView | null,
  extras: AddressExtras = {},
): void {
  root.hidden = !address;
  if (!address) return;
  root.dataset.targetId = address.targetId;
  root.dataset.addressStatus = address.status;
  const set = (name: string, text: string) => {
    const element = part(root, name);
    if (element) element.textContent = text;
  };
  set("server", address.server);
  set("host", address.hostname);
  set("sentence", address.sentence);
  set("about", addressAbout(address));
  set("hint", address.recordHint);
  const badge = part(root, "badge");
  if (badge) {
    badge.textContent = address.statusLabel;
    badge.dataset.status = addressTone(address.status);
  }
  const value = address.record.value;
  for (const key of ["type", "name", "value"] as const) {
    const text = key === "value" ? (value ?? "") : address.record[key];
    const code = root.querySelector<HTMLElement>(`[data-address-field="${key}"]`);
    if (code) code.textContent = key === "value" && !value ? "(server address unknown)" : text;
    const copy = root.querySelector<HTMLButtonElement>(`[data-address-copy="${key}"]`);
    if (copy) {
      copy.dataset.copy = text;
      copy.disabled = text === "";
    }
  }
  // Folded behind "DNS record" when nothing needs doing; otherwise open, with no way to fold it.
  const record = part(root, "fold");
  const toggle = part<HTMLButtonElement>(root, "toggle");
  if (record && toggle) {
    const wasFixed = record.hasAttribute("data-fixed");
    if (address.recordFolded) {
      record.removeAttribute("data-fixed");
      toggle.hidden = false;
      if (wasFixed) setRecordOpen(root, false);
    } else {
      record.setAttribute("data-fixed", "");
      toggle.hidden = true;
      record.hidden = false;
    }
  }
  const check = part<HTMLButtonElement>(root, "check");
  if (check) check.hidden = !address.canCheck;
  const give = root.querySelector<HTMLElement>('[data-auto-action="give"]');
  const actions = part(root, "actions");
  if (actions) actions.hidden = !address.canCheck && !(give && !give.hidden);
  const steps = part(root, "steps");
  const stepsWrap = part(root, "steps-wrap");
  if (steps && extras.steps !== undefined) {
    steps.replaceChildren(
      ...extras.steps.map((step) => {
        const item = document.createElement("li");
        item.textContent = step;
        return item;
      }),
    );
    set("steps-title", extras.provider ? `Steps for ${extras.provider.name}` : "Steps");
    if (stepsWrap) stepsWrap.hidden = extras.steps.length === 0;
  }
}

interface ServerCardAnswer {
  card: {
    shown: boolean;
    address?: AppAddressView;
    provider?: { name: string } | null;
    steps?: string[];
    checkToast?: string;
    ready?: boolean;
  };
}

/** Paints every line of a server on the page from its DNS card; answers the card. */
export function paintServerAddresses(serverId: string, answer: ServerCardAnswer["card"]): void {
  for (const root of document.querySelectorAll<HTMLElement>(
    `[data-address][data-address-check-with="server"]`,
  )) {
    if (root.dataset.serverId !== serverId) continue;
    paintAddress(root, answer.shown ? (answer.address ?? null) : null, {
      provider: answer.provider ?? null,
      steps: answer.steps ?? [],
    });
  }
}

/**
 * Reads a server's DNS card and paints its lines. A card that can't be read throws, and the lines
 * stay as they were: the caller says so (the DNS tab with Try again, Check again with a toast),
 * so nothing goes blank (spec 32.23c).
 */
export async function loadServerAddresses(
  serverId: string,
  fresh: boolean,
): Promise<ServerCardAnswer["card"]> {
  const answer = await callApi<ServerCardAnswer>(
    "GET",
    `/servers/${encodeURIComponent(serverId)}/dns-card${fresh ? "?fresh=1" : ""}`,
  );
  paintServerAddresses(serverId, answer.card);
  return answer.card;
}

async function checkAgain(root: HTMLElement, button: HTMLButtonElement): Promise<void> {
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  const message = part(root, "message");
  try {
    if (root.dataset.addressCheckWith === "server") {
      const serverId = root.dataset.serverId ?? "";
      const card = await loadServerAddresses(serverId, true);
      // Check again always ends by saying what it found (G3-07).
      if (card.checkToast)
        showToast(card.checkToast, { tone: card.address?.status === "ready" ? "success" : "info" });
      return;
    }
    const id = encodeURIComponent(root.dataset.targetId ?? "");
    const answer = await callApi<{
      row: { address: AppAddressView | null; without: number; actionLabel: string };
      message: string;
    }>("POST", `/domains/targets/${id}/check`);
    const give = root.querySelector<HTMLElement>('[data-auto-action="give"]');
    if (give) {
      give.hidden = answer.row.without === 0;
      give.textContent = answer.row.actionLabel;
    }
    paintAddress(root, answer.row.address);
    refreshSummary();
    if (message) message.textContent = "";
    showToast(answer.message, {
      tone: answer.row.address?.status === "ready" ? "success" : "info",
    });
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error", persist: true });
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}

export function initAppAddress(): void {
  document.addEventListener("click", (event) => {
    const toggle = (event.target as Element | null)?.closest<HTMLButtonElement>(
      "[data-address-toggle]",
    );
    const owner = toggle?.closest<HTMLElement>("[data-address]");
    if (toggle && owner) {
      setRecordOpen(owner, toggle.getAttribute("aria-expanded") !== "true");
      return;
    }
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>(
      "[data-address-check]",
    );
    const root = button?.closest<HTMLElement>("[data-address]");
    if (!button || !root) return;
    event.preventDefault();
    void checkAgain(root, button);
  });
}
