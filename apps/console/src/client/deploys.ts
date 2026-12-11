import { navigate } from "astro:transitions/client";
import type { DeployStart } from "../lib/data/types.ts";
import { RUNTIME_ACTION_DONE, type RuntimeAction, startDeploy } from "../lib/deploys.ts";
import { asApiError, callApi, refreshPage } from "./api.ts";
import { openDeployLog } from "./deploy-log.ts";
import { openDialog } from "./dialogs.ts";
import { dismissToasts, showToast } from "./toasts.ts";

/**
 * Deploys and the service header's actions in the browser (spec 06 6.2, 07 7.2, 08 8.2, 11.2).
 * Deploying goes through the same `startDeploy` as the pages' data layer (lib/deploys.ts).
 *
 * - `data-service-action="deploy|redeploy|start|stop|reload"` with `data-service-id` and
 *   `data-confirm-text`, or `data-service-action="cancel|redeploy-deployment|rollback"` with
 *   `data-deployment-id`: "Confirm action" first, then the call, then a toast that names the
 *   action (errors stay until dismissed) and the page refreshes or follows the new deploy.
 *   `rollback` is "Redeploy this version" (spec 33.2), which opens the new deployment.
 * - `data-service-action="resume-push"` with `data-service-id`: Resume push deploys after a
 *   rollback (33.2a), the API's words as the toast.
 * - `data-deploy="<service id>"` deploys at once (inside dialogs that already asked).
 * - A form with `data-deploy-on-save="<service id>"` deploys after it saved ("Save & deploy").
 * - `[data-deploy-watch]` (a service page while a deploy runs) follows that deploy and refreshes
 *   the page when it ends.
 * - The "Live at" banner (`[data-live-at]`) shows once after the creation page or Create URL.
 * - After a change that applies on the next deploy, a toast offers to deploy (offerDeploy); it
 *   goes away once a deploy of that service starts, from anywhere (spec 32.29d).
 */

const LIVE_AT_KEY = "nz.liveAt.";
/** How often an offer to deploy checks whether a deploy of its service started elsewhere. */
const OFFER_CHECK_MS = 3000;

/** The tag of the toasts that offer to deploy a service (spec 32.27c, 32.29d). */
export function deployOfferTag(serviceId: string): string {
  return `deploy-offer:${serviceId}`;
}

export async function deploy(serviceId: string, redeploy = false): Promise<DeployStart> {
  const result = await startDeploy(
    <T>(method: string, path: string, body?: unknown) => callApi<T>(method, path, body),
    serviceId,
    { redeploy },
  );
  // Whatever started it (the banner, the header, Save & deploy), an offer to deploy the service
  // is answered now (spec 32.29d).
  if (result.status === "started") dismissToasts(deployOfferTag(serviceId));
  return result;
}

export async function deployAndTell(serviceId: string, redeploy = false): Promise<DeployStart> {
  const result = await deploy(serviceId, redeploy);
  if (result.status === "started") showToast(result.message, { tone: "success" });
  else showToast(result.message, { tone: "error", persist: true });
  return result;
}

/**
 * Opens a deploy's live log on the page: the service page's live panel when it follows that very
 * deploy, else the "Deployment logs" dialog with it. The panel may follow another one, such as
 * the deploy this one waits behind (spec 32.29d).
 */
function openLiveLog(deploymentId: string): void {
  const live = document.querySelector<HTMLDetailsElement>("details[data-deploy-watch]");
  const follows = live?.querySelector<HTMLElement>("[data-deploy-log]")?.dataset.deployLog;
  if (live && follows === deploymentId) {
    live.open = true;
    live.scrollIntoView({ block: "nearest" });
    return;
  }
  const dialog = document.querySelector<HTMLDialogElement>("#nz-deployment-log");
  const root = dialog?.querySelector<HTMLElement>("[data-deploy-log]");
  if (!dialog || !root) return;
  for (const [name, text] of [
    ["title", "Redeploy"],
    ["status", "Queued"],
  ] as const) {
    const slot = dialog.querySelector<HTMLElement>(`[data-fill-text="${name}"]`);
    if (slot) slot.textContent = text;
  }
  openDialog(dialog);
  openDeployLog(root, deploymentId, { live: true });
}

/**
 * "Redeploy now" after a save (spec 32.27c): the person chose it in the toast, so it starts at
 * once, then the page refreshes (the banner gives way to the running deploy) and its log opens.
 */
export async function redeployAndFollow(serviceId: string): Promise<void> {
  const result = await deployAndTell(serviceId, true);
  if (result.status !== "started") return;
  await refreshPage();
  openLiveLog(result.deploymentId);
}

/**
 * Offers to deploy a service after a change that applies on its next deploy (spec 6.8, 32.27c):
 * "Redeploy now" once a version ran, which starts it and opens its log, else "Deploy now". The
 * toast fades after a while like the others, and goes away as soon as a deploy of the service
 * starts, here or elsewhere: another tab, the Agent, a push (spec 32.29d).
 */
export function offerDeploy(serviceId: string, message: string, deployed: boolean): void {
  const toast = showToast(message, {
    tone: "success",
    tag: deployOfferTag(serviceId),
    action: deployed
      ? { label: "Redeploy now", run: () => void redeployAndFollow(serviceId) }
      : {
          label: "Deploy now",
          run: () => void deployAndTell(serviceId).then(() => refreshPage()),
        },
  });
  void watchOffer(toast, serviceId);
}

/**
 * The id of a service's newest deployment (null: none yet), or undefined when it can't be read.
 * Read with fetch, not callApi, so checking changes nothing on the page.
 */
async function newestDeployment(serviceId: string): Promise<string | null | undefined> {
  try {
    const response = await fetch(`/api/v1/services/${encodeURIComponent(serviceId)}/deployments`, {
      headers: { accept: "application/json" },
      credentials: "same-origin",
    });
    if (!response.ok) return undefined;
    const answer = (await response.json()) as { deployments?: { id: string }[] };
    return answer.deployments?.[0]?.id ?? null;
  } catch {
    return undefined;
  }
}

/**
 * While an offer shows, checks every few seconds whether a deploy of its service started
 * elsewhere: its newest deployment is another than when the offer showed. Then it goes away.
 */
async function watchOffer(toast: HTMLElement, serviceId: string): Promise<void> {
  const shows = () => !toast.hasAttribute("data-leaving");
  const first = await newestDeployment(serviceId);
  if (first === undefined) return;
  while (shows()) {
    await new Promise((done) => window.setTimeout(done, OFFER_CHECK_MS));
    if (!shows()) return;
    const newest = await newestDeployment(serviceId);
    if (newest === undefined) return;
    if (newest !== first) {
      dismissToasts(deployOfferTag(serviceId));
      return;
    }
  }
}

/** Remembers an address for the service page's "Live at" banner (shown once). */
export function rememberLiveAt(serviceId: string, url: string): void {
  try {
    sessionStorage.setItem(`${LIVE_AT_KEY}${serviceId}`, url);
  } catch {
    // Without storage the banner just isn't shown; the address is on the page anyway.
  }
}

function takeLiveAt(serviceId: string): string | null {
  try {
    const key = `${LIVE_AT_KEY}${serviceId}`;
    const url = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return url;
  } catch {
    return null;
  }
}

function showLiveAt(): void {
  for (const banner of document.querySelectorAll<HTMLElement>("[data-live-at]")) {
    const url = takeLiveAt(banner.dataset.liveAt ?? "");
    if (!url) continue;
    const text = banner.querySelector<HTMLElement>("[data-live-at-url]");
    if (text) text.textContent = url;
    for (const button of banner.querySelectorAll<HTMLElement>("[data-copy]")) {
      button.dataset.copy = url;
    }
    const visit = banner.querySelector<HTMLAnchorElement>("[data-live-at-visit]");
    if (visit) visit.href = url;
    banner.hidden = false;
  }
}

async function runtime(serviceId: string, action: RuntimeAction): Promise<boolean> {
  try {
    const answer = await callApi<{ message?: string }>(
      "POST",
      `/services/${encodeURIComponent(serviceId)}/${action}`,
    );
    showToast(answer.message ?? RUNTIME_ACTION_DONE[action], { tone: "success" });
    return true;
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error", persist: true });
    return false;
  }
}

async function cancelDeployment(deploymentId: string): Promise<boolean> {
  try {
    const answer = await callApi<{ message: string }>(
      "POST",
      `/deployments/${encodeURIComponent(deploymentId)}/cancel`,
    );
    showToast(answer.message || "Deployment cancelled", { tone: "success" });
    return true;
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error", persist: true });
    return false;
  }
}

/**
 * Starts a deployment from an earlier one and opens it: Redeploy (spec 11.2, "Redeployment
 * queued") and Redeploy this version (33.2, "Rollback started" or the queue's words). The
 * opener says "Redeploying" meanwhile; a refusal shows the API's words (a 409 for a version that
 * can't go back) and stays until dismissed.
 */
async function startFromDeployment(
  deploymentId: string,
  opener: HTMLElement,
  what: "redeploy" | "rollback",
): Promise<void> {
  // A row menu's item stays as it is: its menu has closed.
  const inMenu = opener.closest("[data-menu]") !== null;
  const label = opener.textContent;
  opener.setAttribute("aria-disabled", "true");
  if (!inMenu) opener.textContent = "Redeploying";
  try {
    const answer = await callApi<{
      deployment: { id: string; service?: { id: string | null } | null };
      message: string;
    }>("POST", `/deployments/${encodeURIComponent(deploymentId)}/${what}`);
    const serviceId = answer.deployment.service?.id;
    if (serviceId) dismissToasts(deployOfferTag(serviceId));
    showToast(
      answer.message || (what === "rollback" ? "Rollback started" : "Redeployment queued"),
      { tone: "success" },
    );
    if (!inMenu) opener.textContent = "Waiting for logs";
    const base = opener.dataset.deploymentBase;
    if (base) {
      await navigate(`${base}${encodeURIComponent(answer.deployment.id)}`);
      return;
    }
    await refreshPage();
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error", persist: true });
  } finally {
    opener.removeAttribute("aria-disabled");
    if (!inMenu) opener.textContent = label;
  }
}

/** Resume push deploys after a rollback (33.2a): the API's words, then the note goes away. */
async function resumePushDeploys(serviceId: string): Promise<boolean> {
  try {
    const answer = await callApi<{ resumed: boolean; message: string }>(
      "POST",
      `/services/${encodeURIComponent(serviceId)}/push-deploys/resume`,
    );
    showToast(answer.message || "Push deploys resumed. The next push deploys.", {
      tone: "success",
    });
    return true;
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error", persist: true });
    return false;
  }
}

async function run(opener: HTMLElement): Promise<void> {
  const action = opener.dataset.serviceAction ?? "";
  const serviceId = opener.dataset.serviceId ?? "";
  if (action === "deploy" || action === "redeploy") {
    const result = await deployAndTell(serviceId, action === "redeploy");
    if (result.status === "started") await refreshPage();
  } else if (action === "start" || action === "stop" || action === "reload") {
    if (await runtime(serviceId, action)) await refreshPage();
  } else if (action === "cancel") {
    if (await cancelDeployment(opener.dataset.deploymentId ?? "")) await refreshPage();
  } else if (action === "redeploy-deployment") {
    await startFromDeployment(opener.dataset.deploymentId ?? "", opener, "redeploy");
  } else if (action === "rollback") {
    await startFromDeployment(opener.dataset.deploymentId ?? "", opener, "rollback");
  } else if (action === "resume-push") {
    if (await resumePushDeploys(serviceId)) await refreshPage();
  } else if (action === "make-public" || action === "make-private") {
    // Make public / Make private (spec 8.2): the API restarts a deployed database by itself.
    try {
      const answer = await callApi<{ message: string }>(
        "POST",
        `/services/${encodeURIComponent(serviceId)}/public`,
        { public: action === "make-public" },
      );
      showToast(answer.message || (action === "make-public" ? "Made public" : "Made private"), {
        tone: "success",
      });
      await refreshPage();
    } catch (error) {
      showToast(asApiError(error).message, { tone: "error", persist: true });
    }
  }
}

let pending: HTMLElement | null = null;

function ask(opener: HTMLElement): void {
  const dialog = document.querySelector<HTMLDialogElement>("#nz-confirm-action");
  if (!dialog) {
    void run(opener);
    return;
  }
  const text = dialog.querySelector<HTMLElement>("[data-confirm-action-text]");
  if (text) text.textContent = opener.dataset.confirmText ?? "";
  const go = dialog.querySelector<HTMLElement>("[data-confirm-action-go]");
  if (go) {
    go.textContent = opener.dataset.confirmLabel ?? "Confirm";
    go.className = `nz-btn ${opener.dataset.confirmDanger === "true" ? "nz-btn--danger" : "nz-btn--primary"}`;
  }
  pending = opener;
  openDialog(dialog, opener);
}

/** Follows the deploy a service page shows as running, and refreshes the page when it ends. */
function watchDeploys(): void {
  for (const watch of document.querySelectorAll<HTMLElement>("[data-deploy-watch]")) {
    const log = watch.querySelector<HTMLElement>("[data-deploy-log]") ?? watch;
    if (log.dataset.deployLog) openDeployLog(log);
    watch.addEventListener(
      "nz:deploy-end",
      (event) => {
        const detail = (event as CustomEvent<{ status: string; error: string | null }>).detail;
        if (detail.status === "failed") {
          showToast(detail.error ?? "The deployment failed. Its log says why.", {
            tone: "error",
            persist: true,
          });
        } else if (detail.status === "active" || detail.status === "not_running") {
          showToast("Deployment complete", { tone: "success" });
        }
        window.setTimeout(() => void refreshPage(), 600);
      },
      { once: true },
    );
  }
}

export function initDeployButtons(): void {
  // "Save & deploy" (spec 06 6.3): a saved form that names a service starts its deploy.
  document.addEventListener("nz:api-success", (event) => {
    const form = event.target as HTMLElement | null;
    const serviceId = form?.dataset?.deployOnSave;
    if (serviceId) void deployAndTell(serviceId);
  });

  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const go = target?.closest<HTMLElement>("[data-confirm-action-go]");
    if (go) {
      event.preventDefault();
      go.closest("dialog")?.close();
      const opener = pending;
      pending = null;
      if (opener) void run(opener);
      else if (go.dataset.deploy) void deployAndTell(go.dataset.deploy);
      return;
    }
    const action = target?.closest<HTMLElement>("[data-service-action]");
    if (action) {
      event.preventDefault();
      if (action.getAttribute("aria-disabled") === "true") return;
      action.closest<HTMLElement>("[popover]")?.hidePopover();
      if (action.dataset.noConfirm === "true") void run(action);
      else ask(action);
      return;
    }
    const button = target?.closest<HTMLElement>("[data-deploy]");
    if (!button) return;
    event.preventDefault();
    button.closest<HTMLElement>("[popover]")?.hidePopover();
    button.closest("dialog")?.close();
    void deployAndTell(button.dataset.deploy ?? "");
  });

  document.addEventListener("astro:page-load", () => {
    showLiveAt();
    watchDeploys();
  });
}
