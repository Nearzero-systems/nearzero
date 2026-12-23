import {
  MODEL_PROVIDER_IDS,
  type ModelMakerId,
  type ModelProviderId,
  modelProvider,
  type ProviderModel,
  pickModel,
  RECOMMENDED_MODELS,
} from "@nearzero/shared";
import { sql } from "kysely";
import type { ModelKeyKind, ModelKeyState } from "../../db/schema.ts";
import { secretContext } from "../../email/transport.ts";
import type { ControlServices } from "../../services.ts";
import { type AgentSettings, agentSettings } from "../settings.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { keyCheckWords } from "./check.ts";
import { CompatProvider } from "./compat.ts";
import { MAKERS } from "./makers.ts";
import type {
  ChatRequest,
  ModelInputs,
  ModelProvider,
  StreamChunk,
  StreamOptions,
} from "./provider.ts";
import { ProviderError } from "./provider.ts";
import { ResponsesProvider } from "./responses.ts";

/**
 * Which provider and model run a workspace's Agent (spec 19.10). One model provider at a time:
 * the workspace keeps one model key, and the Agent uses the model the workspace chose from that
 * provider's list, or Automatic's: the install's model with OpenRouter, a maker's recommended
 * model with the maker's own key.
 */

export const MODEL_KEY_KIND: Record<ModelProviderId, ModelKeyKind> = {
  openrouter: "model-key",
  openai: "model-key-openai",
  anthropic: "model-key-anthropic",
  google: "model-key-google",
  xai: "model-key-xai",
  mistral: "model-key-mistral",
};

export const MODEL_KEY_KINDS: ModelKeyKind[] = MODEL_PROVIDER_IDS.map((id) => MODEL_KEY_KIND[id]);

export function providerOfKind(kind: string): ModelProviderId | null {
  return MODEL_PROVIDER_IDS.find((id) => MODEL_KEY_KIND[id] === kind) ?? null;
}

export interface SavedModelKey {
  provider: ModelProviderId;
  /** null: saved, but the install secret changed, so it can't be opened. */
  value: string | null;
  masked: string;
  state: ModelKeyState | null;
  problem: string | null;
  /** The models the provider offers for the key that the Agent can use; null: not fetched. */
  models: ProviderModel[] | null;
  checkedAt: Date | null;
  lastUsedAt: Date | null;
  addedAt: Date;
  addedBy: string | null;
}

/** A stored model list: {id, name} entries. */
export function storedModels(value: unknown): ProviderModel[] | null {
  if (!Array.isArray(value)) return null;
  const models: ProviderModel[] = [];
  for (const entry of value) {
    if (typeof entry === "string") models.push({ id: entry, name: entry });
    else if (entry && typeof (entry as ProviderModel).id === "string") {
      const { id, name } = entry as ProviderModel;
      models.push({ id, name: typeof name === "string" && name ? name : id });
    }
  }
  return models;
}

/** The workspace's model key: the newest, should an older one have been left behind. */
export async function activeModelKey(
  services: ControlServices,
  workspaceId: string,
): Promise<SavedModelKey | null> {
  const row = await services.db
    .selectFrom("workspace_secret")
    .select([
      "kind",
      "sealed",
      "masked",
      "check_state",
      "check_problem",
      "checked_at",
      "models",
      "last_used_at",
      "added_at",
      "added_by",
    ])
    .where("workspace_id", "=", workspaceId)
    .where("kind", "in", MODEL_KEY_KINDS)
    .orderBy("added_at", "desc")
    .executeTakeFirst();
  const provider = row ? providerOfKind(row.kind) : null;
  if (!row || !provider) return null;
  const opened = services.secrets.open(row.sealed, secretContext(workspaceId, row.kind));
  return {
    provider,
    value: opened.ok ? opened.value : null,
    masked: row.masked,
    state: row.check_state,
    problem: row.check_problem,
    models: storedModels(row.models),
    checkedAt: row.checked_at,
    lastUsedAt: row.last_used_at,
    addedAt: row.added_at,
    addedBy: row.added_by,
  };
}

export interface ModelChoice {
  model: string;
  provider: ModelProviderId;
  savedAt: Date | null;
  savedBy: string | null;
}

/** The model the workspace chose, with the provider it was chosen from; null for Automatic. */
export async function agentModelChoice(
  services: ControlServices,
  workspaceId: string,
): Promise<ModelChoice | null> {
  const row = await services.db
    .selectFrom("workspace_settings")
    .select(["agent_model", "agent_model_provider", "agent_model_saved_at", "agent_model_saved_by"])
    .where("workspace_id", "=", workspaceId)
    .executeTakeFirst();
  if (!row?.agent_model || !row.agent_model_provider) return null;
  return {
    model: row.agent_model,
    provider: row.agent_model_provider,
    savedAt: row.agent_model_saved_at,
    savedBy: row.agent_model_saved_by,
  };
}

/** A model by id: its entry in the provider's list, or the id itself when the list isn't known. */
function listed(models: ProviderModel[] | null, id: string): ProviderModel | null {
  if (!models) return { id, name: id };
  return models.find((model) => model.id === id) ?? null;
}

/** Whether the key's provider offers a model id (any id when its list isn't known). */
export function offers(key: Pick<SavedModelKey, "models">, id: string): boolean {
  return listed(key.models, id) !== null;
}

/**
 * Automatic: the install's model with OpenRouter; with a maker's key, the maker's recommended
 * model, else the first it lists. Null when the maker lists none the Agent can use.
 */
export function automaticModel(
  key: Pick<SavedModelKey, "provider" | "models">,
  settings: Pick<AgentSettings, "model">,
): ProviderModel | null {
  if (key.provider === "openrouter") {
    return (
      key.models?.find((model) => model.id === settings.model) ?? {
        id: settings.model,
        name: settings.model,
      }
    );
  }
  const wanted = RECOMMENDED_MODELS[key.provider].chat;
  if (!key.models) return { id: wanted[0] as string, name: wanted[0] as string };
  return pickModel(wanted, key.models) ?? key.models[0] ?? null;
}

/** The model the Agent uses: the choice when the key's provider still lists it, else Automatic's. */
export function currentModel(
  key: Pick<SavedModelKey, "provider" | "models">,
  choice: ModelChoice | null,
  settings: Pick<AgentSettings, "model">,
): { model: ProviderModel | null; chosen: ProviderModel | null; choiceGone: boolean } {
  const applies = choice !== null && choice.provider === key.provider;
  const chosen = applies ? listed(key.models, choice.model) : null;
  return {
    model: chosen ?? automaticModel(key, settings),
    chosen,
    choiceGone: applies && chosen === null,
  };
}

/** The small model for titles and follow-ups next to a chat model. */
function smallModelFor(
  key: Pick<SavedModelKey, "provider" | "models">,
  model: ProviderModel,
  settings: Pick<AgentSettings, "smallModel">,
): string {
  if (key.provider === "openrouter") return settings.smallModel;
  const small = RECOMMENDED_MODELS[key.provider].small;
  if (!key.models) return small[0] ?? model.id;
  return pickModel(small, key.models)?.id ?? model.id;
}

export interface ModelRoute {
  via: ModelProviderId;
  viaName: string;
  /** Calls the provider, recording what each call says about the key. */
  provider: ModelProvider;
  key: string;
  /** The model as the provider names it. */
  model: string;
  modelName: string;
  smallModel: string;
  /** What the model takes besides text; null: ask the provider's listing. */
  inputs: ModelInputs | null;
}

export type ModelRouteResult =
  | { status: "ok"; route: ModelRoute }
  /** No model key. */
  | { status: "missing" }
  /** The key is saved, but doesn't open (the install secret changed). */
  | { status: "unreadable"; provider: ModelProviderId }
  /** The provider refused the key. */
  | { status: "refused"; provider: ModelProviderId }
  /** The provider lists no model the Agent can use for the key. */
  | { status: "no_model"; provider: ModelProviderId };

function makerProvider(settings: AgentSettings, maker: ModelMakerId): ModelProvider {
  const spec = MAKERS[maker];
  const url = settings.makerUrls[maker] ?? spec.baseUrl;
  const name = modelProvider(maker).name;
  if (spec.kind === "anthropic") return new AnthropicProvider(spec, settings.fetch, url);
  if (spec.kind === "responses") return new ResponsesProvider(name, settings.fetch, url);
  return new CompatProvider(name, spec, settings.fetch, url);
}

export async function resolveModelRoute(
  services: ControlServices,
  workspaceId: string,
  openRouter: ModelProvider,
): Promise<ModelRouteResult> {
  const settings = agentSettings(services);
  const key = await activeModelKey(services, workspaceId);
  if (!key) return { status: "missing" };
  if (key.value === null) return { status: "unreadable", provider: key.provider };
  if (key.state === "refused") return { status: "refused", provider: key.provider };
  const choice = await agentModelChoice(services, workspaceId);
  const { model } = currentModel(key, choice, settings);
  if (!model) return { status: "no_model", provider: key.provider };
  const via = key.provider;
  const name = modelProvider(via).name;
  const record = (outcome: KeyOutcome) =>
    recordKeyOutcome(services, workspaceId, via, outcome).catch((error) =>
      services.log.warn("couldn't record a model key's result", { provider: via, error }),
    );
  let inner: ModelProvider = openRouter;
  let inputs: ModelInputs | null = null;
  if (via !== "openrouter") {
    inner = makerProvider(settings, via);
    const pdfs = MAKERS[via].kind !== "compat";
    inputs = { images: true, pdfs, video: false, pdfsAsText: !pdfs };
  }
  return {
    status: "ok",
    route: {
      via,
      viaName: name,
      provider: new KeyedProvider(inner, name, record),
      key: key.value,
      model: model.id,
      modelName: model.name,
      smallModel: smallModelFor(key, model, settings),
      inputs,
    },
  };
}

export type KeyOutcome = { kind: "working" } | { kind: "refused" } | { kind: "limit" };

/**
 * What a call says about the key that made it: refused, out of credit, or working (written at
 * most once an hour while nothing changes, so each call isn't a database write).
 */
export async function recordKeyOutcome(
  services: ControlServices,
  workspaceId: string,
  provider: ModelProviderId,
  outcome: KeyOutcome,
): Promise<void> {
  const kind = MODEL_KEY_KIND[provider];
  if (outcome.kind === "working") {
    await services.db
      .updateTable("workspace_secret")
      .set({
        check_state: "working",
        check_problem: null,
        checked_at: sql<Date>`now()`,
        last_used_at: sql<Date>`now()`,
      })
      .where("workspace_id", "=", workspaceId)
      .where("kind", "=", kind)
      .where((eb) =>
        eb.or([
          eb("check_state", "is", null),
          eb("check_state", "!=", "working"),
          eb("last_used_at", "is", null),
          eb("last_used_at", "<", sql<Date>`now() - interval '1 hour'`),
        ]),
      )
      .execute();
    return;
  }
  await services.db
    .updateTable("workspace_secret")
    .set({
      check_state: outcome.kind,
      check_problem: keyCheckWords(provider, outcome.kind),
      checked_at: sql<Date>`now()`,
    })
    .where("workspace_id", "=", workspaceId)
    .where("kind", "=", kind)
    .execute();
}

function outcomeOf(error: ProviderError): KeyOutcome | null {
  if (error.kind === "rejected_key") return { kind: "refused" };
  if (error.kind === "out_of_credits") return { kind: "limit" };
  return null;
}

/**
 * Room for a model to think before a short answer (a title, a follow-up): every provider counts
 * thinking toward the answer's limit, so a limit fit for the words alone leaves none of them.
 */
export const THINKING_ROOM_TOKENS = 4_096;

/** A provider whose calls record what they say about the key, and whose errors name it. */
export class KeyedProvider implements ModelProvider {
  constructor(
    private readonly inner: ModelProvider,
    readonly name: string,
    private readonly record: (outcome: KeyOutcome) => unknown,
  ) {}

  #noted(error: unknown): unknown {
    if (error instanceof ProviderError) {
      error.providerName ??= this.name;
      const outcome = outcomeOf(error);
      if (outcome) this.record(outcome);
    }
    return error;
  }

  async *stream(
    key: string,
    request: ChatRequest,
    options: StreamOptions,
  ): AsyncIterable<StreamChunk> {
    try {
      yield* this.inner.stream(key, request, options);
      this.record({ kind: "working" });
    } catch (error) {
      throw this.#noted(error);
    }
  }

  async complete(key: string, request: ChatRequest, options: StreamOptions): Promise<string> {
    try {
      const text = await this.inner.complete(
        key,
        request.maxTokens
          ? { ...request, maxTokens: request.maxTokens + THINKING_ROOM_TOKENS }
          : request,
        options,
      );
      this.record({ kind: "working" });
      return text;
    } catch (error) {
      throw this.#noted(error);
    }
  }

  modelInputs(key: string, model: string, signal: AbortSignal): Promise<ModelInputs | null> {
    return this.inner.modelInputs(key, model, signal);
  }
}
