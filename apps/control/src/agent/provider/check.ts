import { type ModelProviderId, modelProvider, type ProviderModel } from "@nearzero/shared";
import type { HttpFetch } from "../../services.ts";
import { errorWords, keyProblem, MAKERS } from "./makers.ts";

/**
 * Asks a provider whether it takes a key, and which models it offers for it (spec 19.10).
 * OpenRouter's key endpoint says whether it takes the key and its model list says what it runs;
 * a maker's model list says both. The key goes in a header to the provider's fixed address,
 * never in the address. Only models the Agent can use are kept: chat models that take tools.
 */
export type KeyCheck =
  | { status: "working"; models: ProviderModel[] | null }
  | { status: "refused"; problem: string }
  | { status: "limit"; problem: string; models: ProviderModel[] | null }
  | { status: "unreachable"; problem: string; models: ProviderModel[] | null };

const CHECK_TIMEOUT_MS = 15_000;
/** Anthropic lists its models in pages. */
const MAX_PAGES = 5;
/** More than any provider lists today; a list is stored with the key. */
const MAX_MODELS = 1_000;

export function keyCheckWords(
  provider: ModelProviderId,
  status: KeyCheck["status"],
  code = 0,
): string {
  const name = modelProvider(provider).name;
  switch (status) {
    case "refused":
      return `${name} refused this key. Check that you copied all of it and that it is still active.`;
    case "limit":
      return `${name} took this key, but the account behind it is out of credit or past its spending limit. Check your ${name} billing.`;
    case "working":
      return `${name} took this key.`;
    default:
      return code === 429 || code === 529 || code === 503
        ? `${name} is busy right now. Try again in a minute.`
        : code > 0
          ? `${name} answered with an error (HTTP ${code}). Try again in a minute.`
          : `Couldn't reach ${name}. Try again in a minute.`;
  }
}

type Failure = Exclude<KeyCheck, { status: "working" }>;

async function failed(provider: ModelProviderId, response: Response): Promise<Failure> {
  const words = await errorWords(response);
  const problem = keyProblem(response.status, words);
  if (problem === "key") return { status: "refused", problem: keyCheckWords(provider, "refused") };
  if (problem === "limit") {
    return { status: "limit", problem: keyCheckWords(provider, "limit"), models: null };
  }
  return {
    status: "unreachable",
    problem: keyCheckWords(provider, "unreachable", response.status),
    models: null,
  };
}

// ---- Which listed models the Agent can use

interface ListedModel {
  id?: unknown;
  name?: unknown;
  display_name?: unknown;
  aliases?: unknown;
  supported_parameters?: unknown;
  architecture?: { output_modalities?: unknown } | null;
  capabilities?: { completion_chat?: unknown; function_calling?: unknown } | null;
}

/** Per maker: the ids of its chat models that take tools (the rest are images, audio, embeddings). */
const KEEP: Record<Exclude<ModelProviderId, "openrouter">, (id: string) => boolean> = {
  anthropic: (id) => id.startsWith("claude"),
  openai: (id) =>
    /^(gpt-|o\d)/.test(id) &&
    !/(audio|realtime|tts|transcribe|image|search|instruct|embedding|moderation|codex|deep-research|computer-use|-pro\b)/.test(
      id,
    ),
  google: (id) =>
    id.startsWith("gemini") &&
    !/(embedding|image|tts|live|native-audio|computer-use|robotics)/.test(id),
  xai: (id) => id.startsWith("grok") && !/(image|imagine)/.test(id),
  mistral: (id) => !/(embed|moderation|ocr|transcribe)/.test(id),
};

const textOf = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/** The models in a provider's list the Agent can use, by name. */
export function usableModels(provider: ModelProviderId, body: unknown): ProviderModel[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const found = new Map<string, ProviderModel>();
  const add = (id: string, name: string) => {
    if (!found.has(id) && found.size < MAX_MODELS) found.set(id, { id, name });
  };
  for (const entry of data as ListedModel[]) {
    const raw = textOf(entry?.id);
    if (!raw) continue;
    const id = raw.replace(/^models\//, "");
    const name = textOf(entry.display_name) ?? textOf(entry.name) ?? id;
    if (provider === "openrouter") {
      // OpenRouter says which models take tools and answer in text; a list without it keeps all.
      const params = entry.supported_parameters;
      if (Array.isArray(params) && !params.includes("tools")) continue;
      const output = entry.architecture?.output_modalities;
      if (Array.isArray(output) && !output.includes("text")) continue;
      add(id, name);
      continue;
    }
    if (provider === "mistral") {
      const can = entry.capabilities;
      if (can && (can.completion_chat === false || can.function_calling === false)) continue;
    }
    if (!KEEP[provider](id.toLowerCase())) continue;
    add(id, name);
    // Mistral lists its plain names ("mistral-large-latest") as aliases of dated ones.
    if (provider === "mistral" && Array.isArray(entry.aliases)) {
      for (const alias of entry.aliases) {
        const text = textOf(alias);
        if (text && KEEP.mistral(text.toLowerCase())) add(text, text);
      }
    }
  }
  return [...found.values()].sort((a, b) =>
    a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }),
  );
}

// ---- The calls

async function openRouterModels(
  http: HttpFetch,
  key: string,
  baseUrl: string,
  signal: AbortSignal,
): Promise<ProviderModel[] | null> {
  try {
    const response = await http(`${baseUrl}/models`, {
      method: "GET",
      headers: { authorization: `Bearer ${key}` },
      signal,
    });
    if (!response.ok) return null;
    return usableModels("openrouter", await response.json().catch(() => null));
  } catch {
    return null;
  }
}

export async function checkModelKey(
  http: HttpFetch,
  provider: ModelProviderId,
  key: string,
  /** The provider's address: OpenRouter's from the install's settings, a maker's own or a test's. */
  baseUrl: string,
): Promise<KeyCheck> {
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  try {
    if (provider === "openrouter") {
      const [response, models] = await Promise.all([
        http(`${baseUrl}/key`, {
          method: "GET",
          headers: { authorization: `Bearer ${key}` },
          signal,
        }).catch(() => null),
        openRouterModels(http, key, baseUrl, signal),
      ]);
      if (!response) {
        return { status: "unreachable", problem: keyCheckWords(provider, "unreachable"), models };
      }
      if (!response.ok) {
        const failure = await failed(provider, response);
        return failure.status === "refused" ? failure : { ...failure, models };
      }
      const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
      return body && typeof body.data === "object" && body.data !== null
        ? { status: "working", models }
        : {
            status: "unreachable",
            problem: keyCheckWords(provider, "unreachable", response.status),
            models,
          };
    }
    const spec = MAKERS[provider];
    if (spec.kind === "anthropic") {
      const data: unknown[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = after ? `?limit=1000&after_id=${encodeURIComponent(after)}` : "?limit=1000";
        const response = await http(`${baseUrl}/models${query}`, {
          method: "GET",
          headers: { "x-api-key": key, "anthropic-version": spec.version },
          signal,
        });
        if (!response.ok) return await failed(provider, response);
        const body = (await response.json().catch(() => null)) as {
          data?: unknown;
          has_more?: unknown;
          last_id?: unknown;
        } | null;
        if (Array.isArray(body?.data)) data.push(...body.data);
        if (body?.has_more !== true || typeof body.last_id !== "string") break;
        after = body.last_id;
      }
      return { status: "working", models: usableModels(provider, { data }) };
    }
    const response = await http(`${baseUrl}/models`, {
      method: "GET",
      headers: { authorization: `Bearer ${key}` },
      signal,
    });
    if (!response.ok) return await failed(provider, response);
    return {
      status: "working",
      models: usableModels(provider, await response.json().catch(() => null)),
    };
  } catch {
    return { status: "unreachable", problem: keyCheckWords(provider, "unreachable"), models: null };
  }
}
