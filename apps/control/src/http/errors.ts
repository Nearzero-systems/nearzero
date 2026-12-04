import {
  type ApiErrorBody,
  AppError,
  ERROR_STATUS,
  type ErrorCode,
  unknownErrorMessage,
} from "@nearzero/shared";
import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { redactDeep } from "../access/redact.ts";
import type { AppEnv } from "./context.ts";

const CODE_BY_STATUS = new Map<number, ErrorCode>(
  Object.entries(ERROR_STATUS).map(([code, status]) => [status, code as ErrorCode]),
);

function send(c: Context<AppEnv>, error: AppError) {
  // A limit says when to try again (31d G4-14), in the body's words and the standard header.
  const retryAfter = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  if (typeof retryAfter === "number" && retryAfter > 0) {
    c.header("retry-after", String(Math.ceil(retryAfter)));
  }
  return c.json<ApiErrorBody>(error.toBody(c.get("requestId")), error.status);
}

/**
 * A message may name a server the person wasn't given, such as a runner that isn't connected
 * on their service's server: that name is taken out (spec 32.11).
 */
async function withoutUnseenServers(c: Context<AppEnv>, error: AppError): Promise<AppError> {
  const access = c.get("access");
  if (!access) return error;
  const redact = await access.serverRedactor().catch(() => null);
  if (!redact) return error;
  const message = redact(error.message);
  const fields = error.fields ? redactDeep(error.fields, redact) : undefined;
  if (message === error.message && fields === error.fields) return error;
  const copy = new AppError(error.code, message, { ...(fields ? { fields } : {}), cause: error });
  const retryAfter = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  if (retryAfter !== undefined) Object.assign(copy, { retryAfterSeconds: retryAfter });
  return copy;
}

/**
 * Turns anything a handler throws into the standard error body. Known errors keep their own
 * words; anything else gets a message with the request id, which is logged with the full error
 * (spec 23.8: never "Internal server error" when the cause is known).
 */
export const handleError: ErrorHandler<AppEnv> = async (error, c) => {
  const log = c.get("log");
  if (error instanceof AppError) {
    if (error.status >= 500) log.error("request failed", { error });
    return send(c, await withoutUnseenServers(c, error));
  }
  if (error instanceof HTTPException && error.status < 500) {
    const code = CODE_BY_STATUS.get(error.status) ?? "invalid_request";
    const message =
      error.message || "The request could not be read. Check what was sent and try again.";
    return send(c, new AppError(code, message));
  }
  log.error("unexpected error", { error });
  const reference = c.get("requestId");
  return send(c, new AppError("internal", unknownErrorMessage(reference)));
};

export const handleNotFound: NotFoundHandler<AppEnv> = (c) =>
  send(
    c,
    new AppError(
      "not_found",
      `There is no API endpoint at ${c.req.method} ${c.req.path}. Check the address; if the console sent this request, reload the page so it matches the running version.`,
    ),
  );
