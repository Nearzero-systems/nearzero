import {
  parseEnv,
  type ResolveResult,
  readPreviewSettings,
  resolveVariables,
} from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import type { SecretBox } from "../security/secret-box.ts";
import { readVariables, UNREADABLE_VARIABLES } from "./store.ts";

/**
 * What a service receives at deploy (spec 05 5.5), for the deployment milestones: the
 * environment's shared variables, then the service's own, references replaced, through the pure
 * {@link resolveVariables}. A failure names what's missing; the deploy log shows it. Values are
 * secrets: callers never log them.
 */
export async function variablesForDeploy(
  db: Db,
  box: SecretBox,
  serviceId: string,
  target: "runtime" | "build",
): Promise<ResolveResult> {
  const [result] = await variablesForTargets(db, box, serviceId, [target]);
  return result as ResolveResult;
}

/**
 * The same for several targets from one read: the two sealed texts are opened once and
 * resolved for each target in turn (a service's "changes waiting" reads runtime and build).
 */
export async function variablesForTargets(
  db: Db,
  box: SecretBox,
  serviceId: string,
  targets: readonly ("runtime" | "build")[],
): Promise<ResolveResult[]> {
  const row = await db
    .selectFrom("service")
    .select(["id", "workspace_id", "environment_id", "kind", "preview_of"])
    .where("id", "=", serviceId)
    .executeTakeFirstOrThrow();
  // A pull request preview gets its app's variables, but none marked "Not shared with previews"
  // (spec 33.1): the app's own and the environment's shared ones alike.
  let notShared: ReadonlySet<string> = new Set();
  let service = row;
  if (row.preview_of) {
    const app = await db
      .selectFrom("service")
      .select(["id", "workspace_id", "environment_id", "kind", "preview_of", "settings"])
      .where("id", "=", row.preview_of)
      .executeTakeFirstOrThrow();
    notShared = new Set(readPreviewSettings(app.settings?.previews).notShared);
    service = { ...row, id: app.id };
  }
  const [shared, own] = await Promise.all([
    readVariables(db, box, {
      kind: "environment",
      id: service.environment_id,
      workspaceId: service.workspace_id,
    }),
    readVariables(db, box, { kind: "service", id: service.id, workspaceId: service.workspace_id }),
  ]);
  if (shared.text === null || own.text === null) {
    return targets.map(() => ({
      ok: false,
      errors: [{ name: "", message: UNREADABLE_VARIABLES }],
    }));
  }
  const values = (text: string) =>
    parseEnv(text)
      .variables.filter((variable) => !notShared.has(variable.name))
      .map((variable) => ({ name: variable.name, value: variable.value }));
  const sharedValues = values(shared.text);
  const ownValues = values(own.text);
  return targets.map((target) =>
    resolveVariables({
      shared: sharedValues,
      own: ownValues,
      target,
      compose: service.kind === "compose",
    }),
  );
}
