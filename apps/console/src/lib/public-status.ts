import { API_PREFIX, type PublicStatusPage } from "@nearzero/shared";
import { controlUrl } from "./control-api.ts";

/**
 * The public status page's data (spec 47): asked of the control plane with no cookies, so a
 * visitor who is also signed in to this console sends nothing of their session, and the page
 * never sets one. A status page's own domain is told apart by asking once and remembering the
 * answer for half a minute.
 */

const TIMEOUT_MS = 10_000;
/** Telling a status page's domain apart is asked on every request to a new host: kept short. */
const LOOKUP_TIMEOUT_MS = 2_000;

async function ask(
  path: string,
  timeoutMs = TIMEOUT_MS,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(new URL(`${API_PREFIX}${path}`, controlUrl()), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

/** A published page by its address name; null for none (a 404). Throws when unreachable. */
export async function statusBySlug(slug: string): Promise<PublicStatusPage | null> {
  const { status, body } = await ask(`/public/status/${encodeURIComponent(slug)}`);
  if (status === 404) return null;
  if (status !== 200) throw new Error(`The control plane answered ${status}.`);
  return (body as { page: PublicStatusPage }).page;
}

/** The page on a status page's own domain, when it is published; null otherwise. */
export async function statusByHost(host: string): Promise<PublicStatusPage | null> {
  const { status, body } = await ask(`/public/status-by-host/${encodeURIComponent(host)}`);
  if (status < 500) {
    remember(host, status === 200 || (body as { statusDomain?: unknown })?.statusDomain === true);
  }
  if (status === 404) return null;
  if (status !== 200) throw new Error(`The control plane answered ${status}.`);
  return (body as { page: PublicStatusPage }).page;
}

const KEEP_MS = 30_000;
/** An answer that couldn't be had is asked again sooner. */
const KEEP_FAILED_MS = 5_000;
const known = new Map<string, { until: number; statusDomain: boolean }>();

function remember(host: string, statusDomain: boolean, keepMs = KEEP_MS): void {
  if (known.size > 1_000) known.clear();
  known.set(host, { until: Date.now() + keepMs, statusDomain });
}

/** The host a request came in on, lowercase and without its port; null for an IP or localhost. */
export function requestHost(request: Request): string | null {
  const raw = request.headers.get("host")?.trim().toLowerCase() ?? "";
  if (!raw || raw.startsWith("[")) return null;
  const host = raw.replace(/:\d+$/, "").replace(/\.$/, "");
  if (!/^[a-z0-9.-]{1,253}$/.test(host)) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host === "localhost" || !host.includes(".")) {
    return null;
  }
  return host;
}

/**
 * Whether a host is a status page's own domain, published or not: there, only the page, its
 * data and its files answer (47.2). When the control plane can't be asked, it isn't one.
 */
export async function isStatusDomain(host: string): Promise<boolean> {
  const hit = known.get(host);
  if (hit && Date.now() < hit.until) return hit.statusDomain;
  try {
    const { status, body } = await ask(
      `/public/status-by-host/${encodeURIComponent(host)}`,
      LOOKUP_TIMEOUT_MS,
    );
    if (status >= 500) {
      remember(host, hit?.statusDomain ?? false, KEEP_FAILED_MS);
      return hit?.statusDomain ?? false;
    }
    const statusDomain =
      status === 200 || (body as { statusDomain?: unknown } | null)?.statusDomain === true;
    remember(host, statusDomain);
    return statusDomain;
  } catch {
    // The console's own pages say the control plane can't be reached; a status domain keeps
    // what it was last known as.
    remember(host, hit?.statusDomain ?? false, KEEP_FAILED_MS);
    return hit?.statusDomain ?? false;
  }
}

/** Forgets what was learned about hosts; tests use it. */
export function forgetStatusDomains(): void {
  known.clear();
}
