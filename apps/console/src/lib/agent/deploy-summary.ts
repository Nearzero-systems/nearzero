import { DEPLOYMENT_STATUS_LABELS } from "@nearzero/shared/browser";
import {
  type DeployDescription,
  deployDescription,
  deploymentPill,
  listTrigger,
} from "../deploys.ts";

/**
 * The Agent's deploy summaries (spec 20.8, 32.18): when the Agent lists a service's recent
 * deployments, its step shows them as a short list under the row, each deployment's description
 * on one line as everywhere else (the message cut with an ellipsis, the short commit and the
 * trigger never cut), with its status and time. Read from the step's result, the same text the
 * raw result shows; a result that isn't a deployments list (cut at 6,000 characters, or a
 * refusal) shows no summary.
 */

/** The capability whose finished steps carry a deploy summary. */
export const DEPLOY_SUMMARY_CAPABILITY = "list_deployments";

export interface DeploySummaryRow extends DeployDescription {
  /** The status word the result carries ("Active", "Failed", "Previous version"). */
  status: string;
  tone: ReturnType<typeof deploymentPill>;
  /** When it started, or null when the result has no valid time. */
  at: Date | null;
}

const STATUS_BY_LABEL = new Map<string, string>(
  Object.entries(DEPLOYMENT_STATUS_LABELS).map(([status, label]) => [label, status]),
);

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

export function deploySummary(step: {
  capability: string;
  state: string;
  result: string | null;
}): DeploySummaryRow[] | null {
  if (step.capability !== DEPLOY_SUMMARY_CAPABILITY || step.state !== "succeeded") return null;
  if (!step.result) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(step.result);
  } catch {
    return null;
  }
  const list = (parsed as { deployments?: unknown } | null)?.deployments;
  if (!Array.isArray(list) || list.length === 0) return null;
  const rows: DeploySummaryRow[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const title = text(item.title);
    if (!title) continue;
    const status = text(item.status) ?? "";
    const started = text(item.startedAt);
    const at = started ? new Date(started) : null;
    rows.push({
      ...deployDescription(title, text(item.commit), listTrigger(text(item.trigger))),
      status,
      tone: deploymentPill(STATUS_BY_LABEL.get(status) ?? status),
      at: at && !Number.isNaN(at.getTime()) ? at : null,
    });
  }
  return rows.length > 0 ? rows : null;
}
