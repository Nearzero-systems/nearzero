import { createHash } from "node:crypto";
import type { ModelMakerId } from "@nearzero/shared";
import { errorFor } from "./openrouter.ts";
import { ProviderError } from "./provider.ts";

/**
 * The model makers' own APIs (spec 19.10). Requests go to these fixed addresses only, never one a
 * person enters, and the key goes in a header, never in the address. Tests point them at their
 * own servers through the Agent's settings.
 */

/** How one maker's OpenAI-compatible Chat Completions API differs from OpenAI's. */
export interface CompatSpec {
  kind: "compat";
  baseUrl: string;
  /** Newer OpenAI models refuse `max_tokens`. */
  maxTokensField: "max_tokens" | "max_completion_tokens";
  /** OpenAI's reasoning models refuse any temperature but their own, so none is sent there. */
  temperature: boolean;
  /** Takes images as `image_url` pieces. */
  images: boolean;
  /** Takes PDFs as `file` pieces with `file_data`. */
  pdfs: boolean;
  /**
   * Gemini wants a thought signature on earlier action calls. The history kept here doesn't hold
   * the real one, so the call carries the value Google documents for history from elsewhere.
   */
  thoughtSignature: boolean;
  /** Action call ids this API accepts; others are swapped for a stable one of its own shape. */
  toolCallId: (id: string) => string;
}

export interface AnthropicSpec {
  kind: "anthropic";
  baseUrl: string;
  version: string;
}

export type MakerSpec = CompatSpec | AnthropicSpec;

/** The same id in, the same id out, so an action call and its result still match. */
const stableId = (prefix: string, id: string, length: number) =>
  `${prefix}${createHash("sha256").update(id).digest("hex").slice(0, length)}`;

/** OpenAI: letters, digits, _ and -, at most 40 characters. */
export const openAiId = (id: string) =>
  /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : stableId("call_", id, 24);

/** Mistral: exactly nine letters or digits. */
export function mistralId(id: string): string {
  if (/^[A-Za-z0-9]{9}$/.test(id)) return id;
  const digest = createHash("sha256").update(id).digest();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let index = 0; index < 9; index++) {
    out += alphabet[(digest[index] ?? 0) % alphabet.length];
  }
  return out;
}

/** Anthropic: letters, digits, _ and -. */
export const anthropicId = (id: string) =>
  /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : stableId("toolu_", id, 24);

export const MAKERS: Record<ModelMakerId, MakerSpec> = {
  openai: {
    kind: "compat",
    baseUrl: "https://api.openai.com/v1",
    maxTokensField: "max_completion_tokens",
    temperature: false,
    images: true,
    pdfs: true,
    thoughtSignature: false,
    toolCallId: openAiId,
  },
  anthropic: { kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", version: "2023-06-01" },
  google: {
    kind: "compat",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    maxTokensField: "max_tokens",
    temperature: true,
    images: true,
    pdfs: false,
    thoughtSignature: true,
    toolCallId: openAiId,
  },
  xai: {
    kind: "compat",
    baseUrl: "https://api.x.ai/v1",
    maxTokensField: "max_tokens",
    temperature: true,
    images: true,
    pdfs: false,
    thoughtSignature: false,
    toolCallId: openAiId,
  },
  mistral: {
    kind: "compat",
    baseUrl: "https://api.mistral.ai/v1",
    maxTokensField: "max_tokens",
    temperature: true,
    images: true,
    pdfs: false,
    thoughtSignature: false,
    toolCallId: mistralId,
  },
};

/** Words a provider uses when the account is out of credit or past a limit its owner set. */
const ACCOUNT_LIMIT =
  /credit|quota|billing|usage limit|spend(?:ing)? limit|payment|insufficient_quota/i;
/** Words a provider uses when it doesn't accept the key itself. */
const KEY_REFUSED =
  /api[ _-]?key|incorrect.{0,40}key|invalid.{0,40}key|key.{0,40}(?:invalid|not valid|expired|revoked|disabled)|unauthori[sz]ed|authenticat|permission_denied/i;

/**
 * What an error on a workspace's own key is about, from its status and words. Providers differ:
 * Google and xAI refuse a bad key with a 400, Anthropic says a credit balance is too low with a
 * 400, OpenAI says a quota is used up with a 429, and xAI says a team has no credit with a 403.
 *   key: the provider doesn't accept the key.
 *   limit: the account is out of credit or past its limit.
 *   null: something else (the request, the model, a passing failure).
 */
export function keyProblem(status: number, words: string): "key" | "limit" | null {
  if (status === 401) return "key";
  if (status === 429)
    return /insufficient_quota|exceeded your current quota/i.test(words) ? "limit" : null;
  if (status !== 400 && status !== 402 && status !== 403) return null;
  if (status === 402 || ACCOUNT_LIMIT.test(words)) return "limit";
  return KEY_REFUSED.test(words) ? "key" : null;
}

/** A maker's refusal as the kinds of error the Agent explains (spec 19.6, 19.10). */
export function makerErrorFor(
  maker: string,
  status: number,
  words: string,
  retryAfterMs: number | null = null,
): ProviderError {
  const text = words.slice(0, 300);
  const problem = keyProblem(status, text);
  if (problem === "key") {
    return new ProviderError("rejected_key", `${maker} rejected the API key.`, status);
  }
  if (problem === "limit") return new ProviderError("out_of_credits", "Out of credits.", status);
  // A 403 that isn't about the key (a flagged prompt, a region the model isn't offered in).
  if (status === 403) {
    return new ProviderError(
      "bad_request",
      `The model provider refused this request: ${text || `${maker} answered 403.`}`,
      status,
    );
  }
  return errorFor(status, text, retryAfterMs);
}

/** A provider's error answer: `{ error: { message } }`, or Google's list of them. */
export async function errorWords(response: Response): Promise<string> {
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    return "";
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const body = (Array.isArray(parsed) ? parsed[0] : parsed) as {
      error?: { message?: unknown; code?: unknown; type?: unknown } | string;
      message?: unknown;
    } | null;
    if (typeof body?.error === "string") return body.error;
    const parts = [body?.error?.message, body?.error?.code, body?.error?.type, body?.message]
      .filter((part): part is string => typeof part === "string" && part !== "")
      .join(" ");
    return parts;
  } catch {
    return raw.slice(0, 300);
  }
}
