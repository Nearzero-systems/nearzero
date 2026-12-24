import { defineMiddleware } from "astro:middleware";
import { API_PREFIX, CROSS_SITE_REFUSAL } from "@nearzero/shared";
import { connectionOf } from "./lib/control-api.ts";
import { FLASH_COOKIE, parseFlash } from "./lib/flash.ts";
import {
  controlLegacyLookup,
  forwardLegacyWebhook,
  legacyWebhookGet,
} from "./lib/legacy-lookup.ts";
import { legacyObjectTarget, legacyPublicTarget } from "./lib/legacy-paths.ts";
import { signInPath } from "./lib/next-step.ts";
import { refusedAsCrossSite } from "./lib/origin-check.ts";
import { consoleHttpsAddress, httpsTarget, mayMoveToHttps } from "./lib/plain-http.ts";
import { isStatusDomain, requestHost } from "./lib/public-status.ts";

type Context = Parameters<Parameters<typeof defineMiddleware>[0]>[0];
type Next = Parameters<Parameters<typeof defineMiddleware>[0]>[1];

function peerOf(context: Context): string | undefined {
  try {
    return context.clientAddress;
  } catch {
    return undefined;
  }
}

/** A plain-HTTP visit to the server's IP address, sent to the HTTPS address (spec 04 4.1). */
async function movedToHttps(context: Context): Promise<string | null> {
  const { request } = context;
  const movable = mayMoveToHttps({
    method: request.method,
    url: context.url,
    host: request.headers.get("host"),
    scheme: connectionOf(request, peerOf(context)).scheme,
  });
  return movable ? httpsTarget(context.url, await consoleHttpsAddress()) : null;
}

async function page(context: Context, next: Next): Promise<Response> {
  const secure = await movedToHttps(context);
  if (secure) return context.redirect(secure, 302);

  // Old sign-in, registration and invitation addresses (spec 29.5), with their query (a token).
  const moved = legacyPublicTarget(context.url.pathname, context.url.search);
  if (moved) return context.redirect(moved, 301);

  context.locals.flash = parseFlash(context.cookies.get(FLASH_COOKIE)?.value);

  const response = await next();
  // A message is used up by the page that shows it, not by one that only redirects ("/", a
  // workspace's old address), so "Invitation declined." reaches the page after "/" (C3-07).
  const redirected = response.status >= 300 && response.status < 400;
  if (context.locals.flash.length > 0 && !redirected) {
    context.cookies.delete(FLASH_COOKIE, { path: "/" });
  }
  // Pages hold per-person data and the saved theme: never let a shared cache keep them.
  if (response.headers.get("content-type")?.startsWith("text/html")) {
    response.headers.set("cache-control", "no-store");
  }
  return response;
}

/** The files a status page loads from its own domain: its scripts, styles, fonts and icons. */
const STATUS_FILES = new Set(["/favicon.svg", "/favicon.ico", "/apple-touch-icon.png"]);

function plainNotFound(): Response {
  return new Response("Not found\n", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * A request on a status page's own domain (spec 47.2): the page at /, its data at /status.json
 * and its files; everything else, the API and the console included, is a 404.
 */
function statusDomainRequest(
  context: Context,
  next: Next,
  host: string,
): Promise<Response> | Response {
  const { pathname } = context.url;
  const method = context.request.method;
  if (method !== "GET" && method !== "HEAD") return plainNotFound();
  // The page's own rendering, after the rewrite below.
  if (
    context.locals.statusHost === host &&
    (pathname === "/status/_own" || pathname === "/status/_own.json")
  ) {
    return next();
  }
  if (pathname === "/" || pathname === "/status.json") {
    context.locals.statusHost = host;
    return context.rewrite(pathname === "/" ? "/status/_own" : "/status/_own.json");
  }
  if (pathname.startsWith("/_astro/") || STATUS_FILES.has(pathname)) return next();
  return plainNotFound();
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { pathname } = context.url;
  const host = requestHost(context.request);
  if (host && (await isStatusDomain(host))) return statusDomainRequest(context, next, host);
  // The API's proxy checks its own requests and answers in the API's shape.
  if (pathname.startsWith(`${API_PREFIX}/`)) return next();
  // Every other change (sign-in, sign-out, the pages' own forms) comes from this console's pages
  // only (spec 22.4, 24 G11).
  if (refusedAsCrossSite(context.request, peerOf(context))) {
    return new Response(`${CROSS_SITE_REFUSAL}\n`, {
      status: 403,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const method = context.request.method;

  // A POST no page takes may be a 0.1.x webhook address a move kept (spec 29.5): the control
  // plane answers it like 1.0's own. The copy is taken before anything reads the body.
  if (method === "POST") {
    const copy = context.request.clone();
    const response = pathname.startsWith("/api/") ? await next() : await page(context, next);
    if (response.status !== 404) {
      // Not awaited: a cloned body's cancel only settles once the page's own copy was read to its
      // end, so a page that answers without reading the form would never answer at all.
      void copy.body?.cancel().catch(() => {});
      return response;
    }
    return forwardLegacyWebhook(copy, peerOf(context));
  }

  const response = pathname.startsWith("/api/") ? await next() : await page(context, next);
  // A GET to a 0.1.x webhook address a move kept says to use POST (31d G4-17).
  if (
    response.status === 404 &&
    (method === "GET" || method === "HEAD") &&
    !pathname.startsWith("/_astro/")
  ) {
    const webhook = await legacyWebhookGet(context.request, peerOf(context));
    if (webhook) return webhook;
  }
  if (pathname.startsWith("/api/")) return response;
  // An address no page takes may be where 0.1.x showed a project, service, deployment or server
  // (spec 29a.9.1): its 1.0 page opens instead, after sign-in when signed out.
  if (response.status === 404 && method === "GET" && !pathname.startsWith("/_astro/")) {
    const target = await legacyObjectTarget(pathname, controlLegacyLookup(context));
    if (target?.kind === "redirect") return context.redirect(target.to, 301);
    if (target?.kind === "sign-in") {
      return context.redirect(signInPath(`${pathname}${context.url.search}`), 302);
    }
  }
  return response;
});
