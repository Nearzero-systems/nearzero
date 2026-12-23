import {
  type AgentModelView,
  AppError,
  type ModelKeyStatus,
  type ModelProviderId,
  type ModelSetupResponse,
  maskKey,
  modelProvider,
  type ProviderModel,
  withArticle,
} from "@nearzero/shared";
import { sql } from "kysely";
import { checkModelKey, type KeyCheck } from "../agent/provider/check.ts";
import { MAKERS } from "../agent/provider/makers.ts";
import {
  activeModelKey,
  agentModelChoice,
  automaticModel,
  currentModel,
  MODEL_KEY_KIND,
  offers,
  type SavedModelKey,
} from "../agent/provider/route.ts";
import { agentSettings } from "../agent/settings.ts";
import { recordAudit } from "../audit/audit.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { displayName } from "../identity/names.ts";
import type { ControlServices } from "../services.ts";
import { storeModelKey } from "./keys.ts";

/**
 * The Agent's model in Settings → API keys (spec 04 4.8, 19.10): one model provider at a time.
 * Its key is checked with the provider when it is saved, which also fetches the models the
 * provider offers for it; the key is shown only masked, with its state; and the workspace picks
 * the Agent's model from that list, or leaves it on Automatic.
 */

/** Other providers' keys look like this, so a key pasted under the wrong one is caught early. */
const KEY_SHAPES: { provider: ModelProviderId; prefix: string }[] = [
  { provider: "openrouter", prefix: "sk-or-" },
  { provider: "anthropic", prefix: "sk-ant-" },
  { provider: "google", prefix: "AIza" },
  { provider: "xai", prefix: "xai-" },
];

function baseUrlFor(services: ControlServices, provider: ModelProviderId): string {
  const settings = agentSettings(services);
  if (provider === "openrouter") return settings.providerUrl;
  return settings.makerUrls[provider] ?? MAKERS[provider].baseUrl;
}

function statusOf(key: SavedModelKey): ModelKeyStatus {
  if (key.value === null) return "unreadable";
  return key.state ?? "added";
}

async function personName(services: ControlServices, id: string | null) {
  if (!id) return null;
  const row = await services.db
    .selectFrom("person")
    .select(["id", "email", "first_name", "last_name"])
    .where("id", "=", id)
    .executeTakeFirst();
  return row ? { id: row.id, name: displayName(row) } : null;
}

export async function modelSetupView(
  services: ControlServices,
  workspaceId: string,
): Promise<ModelSetupResponse> {
  const key = await activeModelKey(services, workspaceId);
  if (!key) return { key: null, models: null, modelsFetchedAt: null, model: null };
  const settings = agentSettings(services);
  const choice = await agentModelChoice(services, workspaceId);
  const { model: current, chosen, choiceGone } = currentModel(key, choice, settings);
  const applies = choice !== null && choice.provider === key.provider;
  const model: AgentModelView = {
    choice: chosen,
    choiceGone,
    automatic: automaticModel(key, settings),
    current,
    savedAt: applies ? (choice.savedAt?.toISOString() ?? null) : null,
    savedBy: applies ? ((await personName(services, choice.savedBy))?.name ?? null) : null,
  };
  return {
    key: {
      provider: key.provider,
      providerName: modelProvider(key.provider).name,
      status: statusOf(key),
      masked: key.masked,
      problem: key.state === "refused" || key.state === "limit" ? key.problem : null,
      checkedAt: key.checkedAt?.toISOString() ?? null,
      lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
      addedAt: key.addedAt.toISOString(),
      addedBy: await personName(services, key.addedBy),
    },
    models: key.models,
    modelsFetchedAt: key.models
      ? (key.checkedAt?.toISOString() ?? key.addedAt.toISOString())
      : null,
    model,
  };
}

function keyError(text: string): AppError {
  return new AppError("invalid_request", text, { fields: { key: text } });
}

/** "12 models" */
const modelCount = (models: readonly ProviderModel[]) =>
  `${models.length} ${models.length === 1 ? "model" : "models"}`;

/**
 * Saves the workspace's model key after asking the provider about it (spec 19.10). It replaces
 * any other provider's key: the Agent runs on one provider at a time.
 */
export async function saveProviderKey(
  services: ControlServices,
  actor: WorkspaceActor,
  provider: ModelProviderId,
  key: string,
): Promise<{ setup: ModelSetupResponse; message: string }> {
  await actor.access.require("api-keys.manage");
  const name = modelProvider(provider).name;
  const other = KEY_SHAPES.find(
    (shape) => shape.provider !== provider && key.startsWith(shape.prefix),
  );
  if (other) {
    const otherName = modelProvider(other.provider).name;
    throw keyError(`This looks like ${withArticle(otherName)} key. Choose ${otherName} above.`);
  }
  const check: KeyCheck = await checkModelKey(
    agentSettings(services).fetch,
    provider,
    key,
    baseUrlFor(services, provider),
  );
  if (check.status === "refused") throw keyError(check.problem);
  // A maker's key is saved once the maker answered: its model list is the Agent's choice.
  if (check.status === "unreachable" && provider !== "openrouter") throw keyError(check.problem);
  if (check.status === "working" && check.models?.length === 0 && provider !== "openrouter") {
    throw keyError(`${name} took this key, but offers no model with it that the Agent can use.`);
  }
  const replaced = await storeModelKey(
    services,
    actor.workspace.id,
    provider,
    key,
    actor.personId,
    {
      state: check.status === "unreachable" ? null : check.status,
      problem: check.status === "limit" ? check.problem : null,
      models: check.models,
    },
  );
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "keys.model-saved",
    workspaceId: actor.workspace.id,
    details: { provider, masked: maskKey(key), ...(replaced ? { replaced } : {}) },
  });
  const setup = await modelSetupView(services, actor.workspace.id);
  const parts = [
    replaced
      ? `Saved. The Agent now runs on ${name}; the ${modelProvider(replaced).name} key was removed.`
      : "Saved.",
  ];
  if (check.status === "limit") parts.push(check.problem);
  else if (check.status === "unreachable") {
    parts.push(
      `${name} couldn't be reached to check it; it's checked the first time the Agent uses it.`,
    );
  } else {
    parts.push(
      check.models
        ? `${name} took the key and offers ${modelCount(check.models)} the Agent can use.`
        : `${name} took the key.`,
    );
  }
  return { setup, message: parts.join(" ") };
}

/** Asks the provider about the saved key again, and fetches its models again. */
export async function checkSavedProviderKey(
  services: ControlServices,
  actor: WorkspaceActor,
  provider: ModelProviderId,
): Promise<{ setup: ModelSetupResponse; message: string; ok: boolean }> {
  await actor.access.require("api-keys.manage");
  const name = modelProvider(provider).name;
  const saved = await activeModelKey(services, actor.workspace.id);
  if (!saved || saved.provider !== provider) {
    throw new AppError("not_found", `No ${name} key is saved.`);
  }
  if (saved.value === null) {
    throw new AppError(
      "conflict",
      `The saved ${name} key can't be read since the install's secret changed. Add it again.`,
    );
  }
  const check = await checkModelKey(
    agentSettings(services).fetch,
    provider,
    saved.value,
    baseUrlFor(services, provider),
  );
  const models = check.status === "refused" ? null : check.models;
  if (check.status !== "unreachable" || models) {
    await services.db
      .updateTable("workspace_secret")
      .set({
        ...(check.status === "unreachable"
          ? {}
          : {
              check_state: check.status,
              check_problem: check.status === "working" ? null : check.problem,
              checked_at: sql<Date>`now()`,
            }),
        ...(models ? { models: JSON.stringify(models) } : {}),
      })
      .where("workspace_id", "=", actor.workspace.id)
      .where("kind", "=", MODEL_KEY_KIND[provider])
      .execute();
  }
  const message =
    check.status === "working"
      ? models
        ? `${name} took the key and offers ${modelCount(models)} the Agent can use.`
        : `${name} took the key.`
      : check.problem;
  return {
    setup: await modelSetupView(services, actor.workspace.id),
    message,
    ok: check.status === "working",
  };
}

export async function removeProviderKey(
  services: ControlServices,
  actor: WorkspaceActor,
  provider: ModelProviderId,
): Promise<void> {
  await actor.access.require("api-keys.manage");
  const removed = await services.db
    .deleteFrom("workspace_secret")
    .where("workspace_id", "=", actor.workspace.id)
    .where("kind", "=", MODEL_KEY_KIND[provider])
    .executeTakeFirst();
  if (Number(removed.numDeletedRows) > 0) {
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "keys.model-removed",
      workspaceId: actor.workspace.id,
      details: { provider },
    });
  }
}

/** The Agent's model, from the provider's list, or Automatic (null). */
export async function saveAgentModel(
  services: ControlServices,
  actor: WorkspaceActor,
  model: string | null,
): Promise<{ setup: ModelSetupResponse; message: string }> {
  await actor.access.require("api-keys.manage");
  const key = await activeModelKey(services, actor.workspace.id);
  if (!key) {
    throw new AppError("conflict", "Add a model provider's API key first.");
  }
  if (model !== null && !offers(key, model)) {
    const text = `${modelProvider(key.provider).name} doesn't offer that model. Choose one from the list.`;
    throw new AppError("invalid_request", text, { fields: { model: text } });
  }
  const now = new Date();
  const values = {
    agent_model: model,
    agent_model_provider: model ? key.provider : null,
    agent_model_saved_by: model ? actor.personId : null,
    agent_model_saved_at: model ? now : null,
  };
  await services.db
    .insertInto("workspace_settings")
    .values({ workspace_id: actor.workspace.id, ...values, updated_at: now })
    .onConflict((conflict) =>
      conflict.column("workspace_id").doUpdateSet({ ...values, updated_at: now }),
    )
    .execute();
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "agent.model-chosen",
    workspaceId: actor.workspace.id,
    details: { provider: key.provider, model: model ?? "automatic" },
  });
  const setup = await modelSetupView(services, actor.workspace.id);
  const current = setup.model?.current;
  const message = model
    ? `The Agent now uses ${current?.name ?? model}.`
    : current
      ? `The Agent now picks its model: ${current.name}.`
      : "The Agent now picks its model.";
  return { setup, message };
}
