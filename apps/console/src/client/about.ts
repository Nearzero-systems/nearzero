import type { DockerCleanup } from "../lib/data/index.ts";
import { cleanupLastLine, cleanupResult } from "../lib/docker-cleanup.ts";
import { asApiError, callApi, refreshPage } from "./api.ts";
import { confirmedContainerIds, loadCleanupContainers } from "./cleanup-containers.ts";
import { showToast } from "./toasts.ts";

/**
 * About Nearzero's switches for instance administrators (spec 18.2, 24 G3, 9.4): which
 * workspaces may keep deploying their services already on the host (no new ones go there, spec
 * 32.21), and the host's daily Docker cleanup. And Settings →
 * Domain's "Check again" (spec 32.5): DNS is asked now, then the page shows where it stands.
 */

async function checkConsoleAddress(button: HTMLElement): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  const status = document.querySelector<HTMLElement>("[data-console-domain-checked]");
  if (status) status.textContent = "Checking DNS…";
  try {
    await callApi("POST", "/about/address/check");
    await refreshPage();
  } catch (error) {
    if (status) status.textContent = "";
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button.removeAttribute("aria-disabled");
  }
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
          input.closest("label")?.querySelector(".nz-switch-label")?.textContent ?? "The workspace";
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
