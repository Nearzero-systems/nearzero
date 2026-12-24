import type { AboutAddress, DockerCleanup } from "../lib/data/index.ts";
import { cleanupLastLine, cleanupResult } from "../lib/docker-cleanup.ts";
import { asApiError, callApi, refreshPage } from "./api.ts";
import { confirmedContainerIds, loadCleanupContainers } from "./cleanup-containers.ts";
import { showToast } from "./toasts.ts";

/**
 * About Nearzero's switches for instance administrators (spec 18.2, 24 G3, 9.4): which
 * workspaces may keep deploying their services already on the host (no new ones go there, spec
 * 32.21), and the host's daily Docker cleanup. And Settings →
 * Domain's "Check again" (spec 32.5): DNS is asked now, then the page shows where it stands.
 * While DNS or the certificate is on its way, Settings → Domain and onboarding's address step
 * ask again every 15 seconds and show the new state once it moves (spec 45.2, 45.3); Change
 * opens the hostname form under the table.
 */

async function checkConsoleAddress(button: HTMLElement): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  const status = document.querySelector<HTMLElement>("[data-console-domain-checked]");
  if (status) status.textContent = "Checking DNS…";
  try {
    await callApi("POST", "/about/address/check");
    // With the hostname form open, the page is redrawn once it's closed (askAgain).
    if (editingAddress()) {
      if (status) status.textContent = CHECKED_NOW;
    } else await refreshPage({ keepTyped: true });
  } catch (error) {
    if (status) status.textContent = "";
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

// ---------- Watching the console's address (spec 45.2, 45.3)

const WATCH_MS = 15_000;
const CHECKED_NOW = "Checked just now";
let watching: number | undefined;
let asking = false;

/** The page's address panel while it shows a waiting state (DNS, or the certificate). */
function watchedAddress(): HTMLElement | null {
  const root = document.querySelector<HTMLElement>("[data-console-domain-watch]");
  return root?.dataset.consoleDomainWatch ? root : null;
}

/** Whether the hostname form is open under the address, with something perhaps typed in it. */
function editingAddress(): boolean {
  const form = document.getElementById("nz-console-domain-edit");
  return form !== null && !form.hidden;
}

/** Asks DNS again in 15 seconds while the page shows a waiting state. */
function watchConsoleAddress(): void {
  window.clearTimeout(watching);
  if (watchedAddress()) watching = window.setTimeout(askAgain, WATCH_MS);
}

/** Asks now, and reloads the page once the state moves. */
async function askAgain(): Promise<void> {
  const root = watchedAddress();
  // A tab in the background asks again once it's looked at (the visibilitychange listener).
  if (!root || asking || document.hidden) return;
  const shown = root.dataset.consoleDomainWatch;
  asking = true;
  try {
    const answer = await callApi<AboutAddress>("POST", "/about/address/check");
    // The page may have moved on while DNS was asked.
    if (!root.isConnected) return;
    // With the hostname form or a dialog open, the reload waits until they're closed: it would
    // throw away what's being typed or asked.
    const busy = editingAddress() || document.querySelector("dialog[open]");
    if (answer.checklist.consoleAddress.state !== shown && !busy) {
      await refreshPage();
      return;
    }
    // Only when it changes: screen readers read the line out each time it's written.
    const checked = document.querySelector<HTMLElement>("[data-console-domain-checked]");
    if (checked && checked.textContent !== CHECKED_NOW) checked.textContent = CHECKED_NOW;
  } catch {
    // A blip: ask again next time.
  } finally {
    asking = false;
  }
  if (root.isConnected) watchConsoleAddress();
}

/** Change shows the hostname form under the table and puts the cursor in it; Cancel hides it. */
function toggleAddressForm(open: boolean): void {
  const form = document.getElementById("nz-console-domain-edit");
  if (!form) return;
  form.hidden = !open;
  for (const button of Array.from(
    document.querySelectorAll<HTMLElement>("[data-console-domain-edit]"),
  )) {
    button.setAttribute("aria-expanded", open ? "true" : "false");
  }
  if (open) document.getElementById("nz-public-host")?.focus();
  else document.querySelector<HTMLElement>("[data-console-domain-edit]")?.focus();
}

// ---------- Clean up now (spec 32.41)

const CLEANUP_PATH = "/servers/host/docker-cleanup";
const CLEANUP_POLL_MS = 3_000;
let following: number | undefined;

/** The button says whether a cleanup is going on; the line under the switch, when one ran. */
function showCleanup(root: HTMLElement, cleanup: DockerCleanup): void {
  const running = cleanup.running === true;
  root.dataset.running = running ? "true" : "false";
  const button = root.querySelector<HTMLButtonElement>("[data-host-cleanup-open]");
  if (button) {
    button.disabled = running;
    if (running) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
    button.textContent = running ? "Cleaning up…" : "Clean up now";
  }
  const line = document.querySelector<HTMLElement>("[data-host-cleanup-last]");
  const text = cleanupLastLine(cleanup.last);
  if (line) {
    line.textContent = text ?? "";
    line.hidden = text === null;
  }
}

/** Asks every few seconds until the cleanup ends, then says what it freed (or why it failed). */
function followCleanup(root: HTMLElement): void {
  window.clearTimeout(following);
  following = window.setTimeout(async () => {
    if (!root.isConnected) return;
    try {
      const { cleanup } = await callApi<{ cleanup: DockerCleanup }>("GET", CLEANUP_PATH);
      showCleanup(root, cleanup);
      if (cleanup.running) {
        followCleanup(root);
        return;
      }
      const result = cleanupResult(cleanup.last);
      showToast(result.text, { tone: result.tone, persist: result.tone === "error" });
    } catch {
      // A blip: ask again.
      followCleanup(root);
    }
  }, CLEANUP_POLL_MS);
}

async function startCleanup(go: HTMLButtonElement): Promise<void> {
  const root = document.querySelector<HTMLElement>("[data-host-cleanup]");
  if (!root) return;
  const dialog = go.closest("dialog");
  // The stopped containers listed and ticked (spec 36); none while the box is unticked.
  const containers = dialog ? confirmedContainerIds(dialog) : [];
  go.disabled = true;
  try {
    const { cleanup } = await callApi<{ cleanup: DockerCleanup }>("POST", `${CLEANUP_PATH}/run`, {
      containers,
    });
    go.closest("dialog")?.close();
    showCleanup(root, cleanup);
    showToast("Cleaning up the Nearzero host. This can take a few minutes.", { tone: "success" });
    followCleanup(root);
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error", persist: true });
  } finally {
    go.disabled = false;
  }
}

export function initAbout(): void {
  document.addEventListener("click", (event) => {
    const button = (event.target as Element | null)?.closest<HTMLElement>(
      "[data-console-domain-check]",
    );
    if (!button) return;
    event.preventDefault();
    void checkConsoleAddress(button);
  });

  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const change = target?.closest<HTMLElement>("[data-console-domain-edit]");
    const cancel = target?.closest<HTMLElement>("[data-console-domain-edit-cancel]");
    if (!change && !cancel) return;
    event.preventDefault();
    toggleAddressForm(Boolean(change) && change?.getAttribute("aria-expanded") !== "true");
  });

  // Pages with the client router start the watch on each page load; the others, now.
  document.addEventListener("astro:page-load", watchConsoleAddress);
  // Back in front, the page asks at once rather than at its next turn.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !watchedAddress()) return;
    window.clearTimeout(watching);
    void askAgain();
  });
  watchConsoleAddress();

  // Clean up now (spec 32.41): the dialog's button starts it; a page that opens while one runs
  // follows it too.
  // Opening the dialog reads the host's stopped containers again (spec 36).
  document.addEventListener("click", (event) => {
    const open = (event.target as Element | null)?.closest<HTMLButtonElement>(
      "[data-host-cleanup-open]",
    );
    const dialog = document.getElementById("nz-host-cleanup-now");
    if (!open || !dialog) return;
    void loadCleanupContainers(
      dialog,
      "host",
      dialog.querySelector<HTMLButtonElement>("[data-host-cleanup-go]"),
    );
  });
  document.addEventListener("click", (event) => {
    const go = (event.target as Element | null)?.closest<HTMLButtonElement>(
      "[data-host-cleanup-go]",
    );
    if (!go) return;
    event.preventDefault();
    void startCleanup(go);
  });
  document.addEventListener("astro:page-load", () => {
    const root = document.querySelector<HTMLElement>('[data-host-cleanup][data-running="true"]');
    if (root) followCleanup(root);
  });

  // The host's daily Docker cleanup (spec 9.4, 18.2), for instance administrators.
  document.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement | null;
    if (!input?.matches?.("[data-docker-cleanup]")) return;
    const enabled = input.checked;
    input.disabled = true;
    void callApi(
      "PUT",
      `/servers/${encodeURIComponent(input.dataset.dockerCleanup ?? "")}/docker-cleanup`,
      {
        enabled,
      },
    )
      .then(() =>
        showToast(enabled ? "Daily Docker cleanup is on" : "Daily Docker cleanup is off", {
          tone: "success",
        }),
      )
      .catch((error) => {
        input.checked = !enabled;
        showToast(asApiError(error).message, { tone: "error", persist: true });
      })
      .finally(() => {
        input.disabled = false;
      });
  });

  document.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement | null;
    if (!input?.matches?.("[data-host-allow]")) return;
    const workspaceId = input.dataset.hostAllow ?? "";
    const allowed = input.checked;
    input.disabled = true;
    void callApi("PUT", `/host/allowed-workspaces/${encodeURIComponent(workspaceId)}`, { allowed })
      .then(() => {
        const name =
          input.closest(".nz-switch-row")?.querySelector(".nz-switch-label")?.textContent ??
          "The workspace";
        showToast(
          allowed
            ? `${name} may deploy to the Nearzero host`
            : `${name} can't deploy to the Nearzero host any more`,
          {
            tone: "success",
          },
        );
      })
      .catch((error) => {
        input.checked = !allowed;
        showToast(asApiError(error).message, { tone: "error", persist: true });
      })
      .finally(() => {
        input.disabled = false;
      });
  });
}
