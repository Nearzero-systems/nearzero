import {
  PREVIEW_LIMIT_DEFAULT,
  PREVIEW_LIMIT_MAX,
  PREVIEW_LIMIT_MIN,
  PREVIEW_STATE_LABELS,
  type PreviewsResponse,
  readPreviewSettings,
} from "@nearzero/shared";
import { z } from "zod";
import { removePreview } from "../../previews/lifecycle.ts";
import {
  appToManage,
  appToRemoveFrom,
  previewsOf,
  savePreviewSettings,
} from "../../previews/routes.ts";
import { serviceTarget } from "../../projects/objects.ts";
import { serviceForAction } from "../../service-runtime/runtime.ts";
import { defineCapability } from "../capability.ts";
import { InputRefusal } from "../context.ts";
import { count, findService, guardService, serviceInput, serviceRefs } from "./common.ts";

/**
 * Pull request previews for the Agent (spec 33.1): list an app's previews and their status, remove
 * one, and turn previews on, only for people who can deploy the app, after they confirm.
 */

function summary(view: PreviewsResponse) {
  return {
    on: view.settings.enabled,
    baseBranches:
      view.settings.baseBranches.length > 0 ? view.settings.baseBranches : [view.appBranch],
    mostAtOnce: view.settings.limit,
    forks: view.settings.forks,
    previews: view.open.map((preview) => ({
      pullRequest: `#${preview.number} ${preview.title}`,
      status: PREVIEW_STATE_LABELS[preview.state],
      note: preview.note,
      branch: preview.headBranch,
      commit: preview.commit.slice(0, 7),
      author: preview.author,
      address: preview.hostname ? `https://${preview.hostname}` : null,
      lastDeploy: preview.lastDeployment
        ? { status: preview.lastDeployment.status, at: preview.lastDeployment.createdAt }
        : null,
    })),
  };
}

export const listPreviewsCapability = defineCapability({
  name: "list_previews",
  area: "deploying",
  description:
    "List an app's pull request previews: whether they are on, and each open pull request's preview with its status (Waiting, Building, Ready, Failed, Not built), address, branch, commit and last deploy.",
  input: z.object(serviceInput),
  policies: [],
  changes: false,
  label: { running: "Listing previews", done: "Listed previews" },
  startTarget: (input) => input.service,
  async run(ctx, input) {
    const service = await findService(ctx, input);
    const row = await serviceForAction(ctx.services, ctx.actor, service.id, "service.see");
    const view = await previewsOf(
      ctx.services.db,
      row,
      ctx.actor,
      ctx.actor.access.can("service.deploy", serviceTarget(row)),
    );
    if (!view.available) throw new InputRefusal(view.reason ?? "This service has no previews.");
    return {
      target: count(view.open.length, "preview"),
      refs: serviceRefs(service),
      result: { service: service.name, ...summary(view) },
    };
  },
});

export const removePreviewCapability = defineCapability({
  name: "remove_preview",
  area: "deploying",
  description:
    "Remove one pull request's preview of an app: its container, address and volumes go. The pull request stays open, and its next push deploys a preview again.",
  input: z.object({
    ...serviceInput,
    pullRequest: z.number().int().min(1).describe("The pull request's number, like 42."),
  }),
  policies: ["services.deploy"],
  changes: true,
  label: { running: "Removing the preview", done: "Removed the preview" },
  startTarget: (input) => `#${input.pullRequest}`,
  async run(ctx, input) {
    const service = await findService(ctx, input);
    guardService(ctx, service);
    const row = await appToRemoveFrom(ctx.services, ctx.actor, service.id);
    await removePreview(ctx.services, row.id, input.pullRequest);
    return {
      target: `#${input.pullRequest} of ${service.name}`,
      refs: serviceRefs(service),
      result: {
        message: `The preview of pull request #${input.pullRequest} is being removed: its container, address and volumes.`,
      },
    };
  },
});

interface TurnOnConfirmation {
  serviceId: string;
  serviceName: string;
  limit: number;
  forks: boolean;
}

export const turnOnPreviewsCapability = defineCapability({
  name: "turn_on_previews",
  area: "deploying",
  description:
    "Turn pull request previews on for an app built from a connected Git repository: each pull request to its branch gets its own deploy at its own address, with the app's variables. Only for people who can deploy the app; they always confirm in a form first. Previews of pull requests from forks stay off unless asked.",
  input: z.object({
    ...serviceInput,
    mostAtOnce: z.number().int().min(PREVIEW_LIMIT_MIN).max(PREVIEW_LIMIT_MAX).optional(),
    forks: z.boolean().optional().describe("Also build pull requests from forks."),
  }),
  policies: ["services.deploy"],
  changes: true,
  label: { running: "Turning previews on", done: "Turned previews on" },
  startTarget: (input) => input.service,
  async run(ctx, input) {
    const service = await findService(ctx, input);
    guardService(ctx, service);
    const row = await appToManage(ctx.services, ctx.actor, service.id);
    const current = readPreviewSettings(row.settings?.previews);
    const confirmation: TurnOnConfirmation = {
      serviceId: service.id,
      serviceName: service.name,
      limit: input.mostAtOnce ?? (current.enabled ? current.limit : PREVIEW_LIMIT_DEFAULT),
      forks: input.forks ?? current.forks,
    };
    return {
      target: service.name,
      refs: serviceRefs(service),
      result: { waiting: "The person is asked to confirm in a form." },
      form: {
        form: {
          kind: "picker",
          purpose: "confirm",
          title: `Turn pull request previews on for ${service.name}? Each pull request gets its own deploy with the app's variables, at most ${confirmation.limit} at once${confirmation.forks ? ", pull requests from forks included" : ""}.`,
          options: [
            { value: "on", label: "Turn on" },
            { value: "cancel", label: "Cancel" },
          ],
          searchable: false,
        },
        waitLabel: "Waiting for your confirmation",
        context: { ...confirmation },
      },
    };
  },
  async answer(ctx, context, answer) {
    const confirmation = context as unknown as TurnOnConfirmation;
    if (answer.outcome !== "chosen" || answer.option !== "on") {
      return {
        target: confirmation.serviceName,
        result: { outcome: "The person chose not to turn previews on. Nothing changed." },
      };
    }
    const service = await findService(ctx, { service: confirmation.serviceId });
    guardService(ctx, service);
    const row = await appToManage(ctx.services, ctx.actor, service.id);
    const current = readPreviewSettings(row.settings?.previews);
    const view = await savePreviewSettings(ctx.services, ctx.actor, service.id, {
      ...current,
      enabled: true,
      limit: confirmation.limit,
      forks: confirmation.forks,
    });
    return {
      target: service.name,
      refs: serviceRefs(service),
      result: {
        message: `Previews are on for ${service.name}.`,
        ...(view.notice ? { notice: view.notice } : {}),
        ...summary(view),
      },
    };
  },
});

export const previewCapabilities = [
  listPreviewsCapability,
  removePreviewCapability,
  turnOnPreviewsCapability,
];
