/**
 * The model providers a workspace can run the Agent on (spec 19.10): OpenRouter, which runs
 * models from every maker, and five makers' own APIs. One provider at a time: the workspace keeps
 * one model key, and saving another provider's key replaces it. Only API keys: the makers' terms
 * don't let another app use a chat subscription.
 */
export const MODEL_PROVIDER_IDS = [
  "openrouter",
  "openai",
  "anthropic",
  "google",
  "xai",
  "mistral",
] as const;
export type ModelProviderId = (typeof MODEL_PROVIDER_IDS)[number];
/** A maker with its own API: every provider but OpenRouter. */
export type ModelMakerId = Exclude<ModelProviderId, "openrouter">;

export interface ModelProviderInfo {
  id: ModelProviderId;
  name: string;
  /** Where the organization makes a key. */
  keysUrl: string;
  keysLabel: string;
  /** One line under the provider's name. */
  keyHelp: string;
  placeholder: string;
}

export const MODEL_PROVIDERS: readonly ModelProviderInfo[] = [
  {
    id: "openrouter",
    name: "OpenRouter",
    keysUrl: "https://openrouter.ai/settings/keys",
    keysLabel: "openrouter.ai",
    keyHelp: "Models from every maker through one key, billed to your OpenRouter account.",
    placeholder: "sk-or-v1-…",
  },
  {
    id: "openai",
    name: "OpenAI",
    keysUrl: "https://platform.openai.com/api-keys",
    keysLabel: "platform.openai.com",
    keyHelp: "GPT models, billed to your OpenAI account.",
    placeholder: "sk-proj-…",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    keysUrl: "https://platform.claude.com/settings/keys",
    keysLabel: "platform.claude.com",
    keyHelp: "Claude models, billed to your Anthropic account.",
    placeholder: "sk-ant-…",
  },
  {
    id: "google",
    name: "Google",
    keysUrl: "https://aistudio.google.com/apikey",
    keysLabel: "aistudio.google.com",
    keyHelp: "Gemini models, with a Gemini API key from Google AI Studio.",
    placeholder: "AIza…",
  },
  {
    id: "xai",
    name: "xAI",
    keysUrl: "https://console.x.ai",
    keysLabel: "console.x.ai",
    keyHelp: "Grok models, billed to your xAI account.",
    placeholder: "xai-…",
  },
  {
    id: "mistral",
    name: "Mistral",
    keysUrl: "https://console.mistral.ai/api-keys",
    keysLabel: "console.mistral.ai",
    keyHelp: "Mistral models, billed to your Mistral account.",
    placeholder: "Mistral API key",
  },
];

export function isModelProviderId(value: string): value is ModelProviderId {
  return (MODEL_PROVIDER_IDS as readonly string[]).includes(value);
}

export function modelProvider(id: ModelProviderId): ModelProviderInfo {
  const found = MODEL_PROVIDERS.find((provider) => provider.id === id);
  if (!found) throw new Error(`Unknown model provider ${id}`);
  return found;
}

/**
 * What Automatic picks with each maker's key (spec 19.10): the first of `chat` the maker lists for
 * the key, and the first of `small` for chat titles and follow-up suggestions. With OpenRouter,
 * Automatic is the install's own model (NEARZERO_AGENT_MODEL). From the makers' model lists on
 * 23 December 2026.
 */
export const RECOMMENDED_MODELS: Record<
  ModelMakerId,
  { chat: readonly string[]; small: readonly string[] }
> = {
  anthropic: { chat: ["claude-sonnet-5-6", "claude-opus-5-6"], small: ["claude-haiku-5-5"] },
  openai: { chat: ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra"], small: ["gpt-6-luna"] },
  google: { chat: ["gemini-4-neon", "gemini-4-hydrogen"], small: ["gemini-3.8-flash"] },
  xai: { chat: ["grok-4.7", "grok-4.3"], small: ["grok-4.3"] },
  mistral: { chat: ["mistral-large-latest"], small: ["mistral-small-latest"] },
};

/** A model a provider offers for a key, under the provider's own id. */
export interface ProviderModel {
  id: string;
  name: string;
}

/** Dots and dashes count as the same, and Google's "models/" in front is not part of the name. */
const normalize = (id: string) =>
  id
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/\./g, "-");
/** A name with a date at the end: claude-x-20260101 or gpt-x-2026-01-01. */
const DATED = /^(.+)-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * The listed model for a wanted name: the same name first (dots and dashes alike), else its
 * newest dated version. Null when the provider doesn't list it.
 */
export function matchModel(
  wanted: string,
  available: readonly ProviderModel[],
): ProviderModel | null {
  const want = normalize(wanted);
  if (!want) return null;
  let newest: { model: ProviderModel; key: string } | null = null;
  for (const model of available) {
    const key = normalize(model.id);
    if (key === want) return model;
    const dated = DATED.exec(key);
    if (dated?.[1] === want && (!newest || key > newest.key)) newest = { model, key };
  }
  return newest?.model ?? null;
}

/** The first of the wanted names the provider lists. */
export function pickModel(
  wanted: readonly string[],
  available: readonly ProviderModel[],
): ProviderModel | null {
  for (const id of wanted) {
    const found = matchModel(id, available);
    if (found) return found;
  }
  return null;
}

/** "Claude Sonnet 5.6, Claude Opus 5.6 and Claude Haiku 5.5" */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// ---- API (the request schemas are in identity.ts, beside the other key requests)

/**
 * The workspace's model key as Settings shows it. The key itself is never sent back, only masked.
 *   added: saved and not checked yet (an OpenRouter key is checked on its first use).
 *   working: the provider took it at its last check or use.
 *   refused: the provider refused the key itself; the Agent doesn't use it until it is saved again.
 *   limit: the account behind it is out of credit or past its limit; used again once it works.
 *   unreadable: saved, but the install secret changed, so it must be added again.
 */
export type ModelKeyStatus = "added" | "working" | "refused" | "limit" | "unreadable";

export interface ModelKeyView {
  provider: ModelProviderId;
  providerName: string;
  status: ModelKeyStatus;
  masked: string;
  problem: string | null;
  checkedAt: string | null;
  lastUsedAt: string | null;
  addedAt: string;
  addedBy: { id: string; name: string } | null;
}

export interface AgentModelView {
  /** The model the workspace chose from the provider's list, or null for Automatic. */
  choice: ProviderModel | null;
  /** The chosen model is no longer in the provider's list, so Automatic answers. */
  choiceGone: boolean;
  /** What Automatic picks with this key. */
  automatic: ProviderModel | null;
  /** What the Agent uses now: the choice, else Automatic's. */
  current: ProviderModel | null;
  savedAt: string | null;
  savedBy: string | null;
}

/**
 * Settings → API keys, Agent model (spec 19.10): one model provider at a time. Its key, the
 * models it offers for the key that the Agent can use (they take tools), fetched from the
 * provider when the key is saved or checked, and the model the Agent uses.
 */
export interface ModelSetupResponse {
  key: ModelKeyView | null;
  /** null: not fetched (the provider couldn't be reached), or no key. */
  models: ProviderModel[] | null;
  /** When the models were last fetched. */
  modelsFetchedAt: string | null;
  model: AgentModelView | null;
}
