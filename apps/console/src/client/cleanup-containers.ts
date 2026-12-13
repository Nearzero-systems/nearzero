import {
  CLEANUP_CONTAINER_MESSAGES,
  type CleanupContainersView,
  stoppedContainersText,
} from "@nearzero/shared/browser";
import { asApiError, callApi } from "./api.ts";

/**
 * The stopped containers "Clean up now" may remove (spec 36), in CleanupNowContent.astro: read
 * from the server each time the confirmation opens and listed by name, with a box that is ticked
 * to remove them. Only what was listed is ever sent, and only while the box is ticked.
 */

type BoxState = "idle" | "loading" | "ready" | "none" | "blocked" | "failed";

/** Tells one read from the next (a counter: crypto.randomUUID is missing over plain HTTP). */
let reads = 0;

function parts(root: ParentNode) {
  const box = root.querySelector<HTMLElement>("[data-cleanup-containers]");
  if (!box) return null;
  return {
    box,
    status: box.querySelector<HTMLElement>("[data-cleanup-containers-status]"),
    pick: box.querySelector<HTMLElement>("[data-cleanup-containers-pick]"),
    check: box.querySelector<HTMLInputElement>("[data-cleanup-containers-check]"),
    label: box.querySelector<HTMLElement>("[data-cleanup-containers-label]"),
    list: box.querySelector<HTMLElement>("[data-cleanup-containers-list]"),
    warning: box.querySelector<HTMLElement>("[data-cleanup-containers-warning]"),
  };
}

function show(root: ParentNode, state: BoxState, words: string): void {
  const found = parts(root);
  if (!found) return;
  found.box.dataset.state = state;
  if (found.status) {
    found.status.textContent = words;
    found.status.hidden = words === "";
  }
  const ready = state === "ready";
  if (found.pick) found.pick.hidden = !ready;
  if (found.list) found.list.hidden = !ready;
  if (found.warning) found.warning.hidden = !ready;
  if (!ready) {
    found.box.dataset.ids = "";
    if (found.list) found.list.replaceChildren();
  }
}

function render(root: ParentNode, view: CleanupContainersView): void {
  if (view.blocked) {
    show(root, "blocked", view.blocked.message);
    return;
  }
  if (view.containers.length === 0) {
    show(root, "none", CLEANUP_CONTAINER_MESSAGES.none);
    return;
  }
  const found = parts(root);
  if (!found) return;
  found.list?.replaceChildren(
    ...view.containers.map((container) => {
      const item = document.createElement("li");
      item.className = "nz-cleanup-container";
      const name = document.createElement("span");
      name.className = "nz-cleanup-container-name";
      name.textContent = container.name;
      const about = document.createElement("span");
      about.className = "nz-cleanup-container-about";
      about.textContent = `${container.image} · ${container.status}`;
      item.append(name, about);
      return item;
    }),
  );
  if (found.label)
    found.label.textContent = `Remove these ${stoppedContainersText(view.containers.length)}`;
  if (found.check) found.check.checked = true;
  found.box.dataset.ids = view.containers.map((container) => container.id).join(",");
  show(root, "ready", "");
}

/**
 * Reads the target's stopped containers and lists them. While it reads, `go` (the confirm
 * button) waits, so a cleanup never starts from a list that isn't there yet.
 */
export async function loadCleanupContainers(
  root: ParentNode,
  targetId: string,
  go: HTMLButtonElement | null,
): Promise<void> {
  const found = parts(root);
  if (!found) return;
  reads += 1;
  const token = String(reads);
  found.box.dataset.loading = token;
  show(root, "loading", "Looking for stopped containers…");
  if (go) go.disabled = true;
  try {
    const view = await callApi<CleanupContainersView>(
      "GET",
      `/servers/${encodeURIComponent(targetId)}/docker-cleanup/containers`,
    );
    if (found.box.dataset.loading !== token) return;
    render(root, view);
  } catch (error) {
    if (found.box.dataset.loading !== token) return;
    show(root, "failed", CLEANUP_CONTAINER_MESSAGES.listFailed(asApiError(error).message));
  } finally {
    if (found.box.dataset.loading === token && go) go.disabled = false;
  }
}

/** The ids to send: those listed, while the box is ticked; none otherwise. */
export function confirmedContainerIds(root: ParentNode): string[] {
  const found = parts(root);
  if (found?.box.dataset.state !== "ready" || !found.check?.checked) return [];
  return (found.box.dataset.ids ?? "").split(",").filter((id) => id !== "");
}
