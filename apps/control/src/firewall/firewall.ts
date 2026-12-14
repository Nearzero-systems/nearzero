import {
  AppError,
  canonicalNetwork,
  defaultFirewallConfig,
  FIREWALL_MESSAGES,
  type FirewallConfig,
  type FirewallView,
  firewallConfigSchema,
  routerFirewallSpec,
} from "@nearzero/shared";
import { type ColumnType, type Kysely, sql, type Updateable } from "kysely";
import { recordAudit } from "../audit/audit.ts";
import type { Database } from "../db/schema.ts";
import { listHostnames } from "../domains/hostnames.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { displayName } from "../identity/names.ts";
import { RunnerCommandError } from "../runners/hub.ts";
import type { Target } from "../servers/targets.ts";
import type { ControlServices } from "../services.ts";

/**
 * The Firewall's rules (spec 37.2): each server's firewall, the Nearzero host's included, kept
 * in `router_firewall` (0997). Save keeps a draft that is the server's, not the person's; Publish
 * makes it what the server runs and sends it to the server's runner, which turns it into its
 * router's configuration (spec 37.3, runner/src/router/firewall.ts). Strict mode is on until a
 * time, published at once like Block now. A server's row goes with the server.
 *
 * Who may see a server sees its firewall; who manages it (32.11) may change it; the host is for
 * instance administrators (servers/targets.ts).
 */

export interface RouterFirewallTable {
  target: string;
  published: ColumnType<FirewallConfig, string, string>;
  published_version: ColumnType<number, number | undefined, number>;
  published_at: Date | null;
  published_by: string | null;
  draft: ColumnType<FirewallConfig | null, string | null, string | null>;
  draft_saved_at: Date | null;
  draft_saved_by: string | null;
  revision: ColumnType<number, number | undefined, number>;
  strict_until: Date | null;
  applied_version: number | null;
  applied_at: Date | null;
  apply_error: string | null;
}

declare module "../db/schema.ts" {
  interface Database {
    router_firewall: RouterFirewallTable;
  }
}

type Row = NonNullable<Awaited<ReturnType<typeof readRow>>>;

async function readRow(db: Kysely<Database>, target: string) {
  return db
    .selectFrom("router_firewall")
    .selectAll()
    .where("target", "=", target)
    .executeTakeFirst();
}

/** A stored config read again through the schema: older rows get any new field's default. */
function config(value: unknown): FirewallConfig {
  const parsed = firewallConfigSchema.safeParse(value);
  return parsed.success ? parsed.data : defaultFirewallConfig();
}

async function names(db: Kysely<Database>, ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map();
  const people = await db
    .selectFrom("person")
    .select(["id", "first_name", "last_name", "email"])
    .where("id", "in", wanted)
    .execute();
  return new Map(people.map((person) => [person.id, displayName(person)]));
}

/** Whether this person may change the target's firewall (spec 37.2: who manages the server). */
export function canEditFirewall(actor: WorkspaceActor, target: Target): boolean {
  if (!target.serverId) return true; // resolveTarget already required instance administration.
  return actor.access.can("server.manage", { kind: "server", id: target.serverId });
}

async function requireEdit(actor: WorkspaceActor, target: Target): Promise<void> {
  if (!target.serverId) return;
  await actor.access.require("server.manage", { kind: "server", id: target.serverId });
}

export async function firewallView(
  services: ControlServices,
  actor: WorkspaceActor,
  target: Target,
): Promise<FirewallView> {
  const row = await readRow(services.db, target.key);
  const named = await names(services.db, [row?.published_by ?? null, row?.draft_saved_by ?? null]);
  const strictUntil =
    row?.strict_until && row.strict_until.getTime() > Date.now() ? row.strict_until : null;
  const canEdit = canEditFirewall(actor, target);
  // Someone who may see the server but not manage it may not see every app on it (32.23a): the
  // rules name only the domains they can see.
  const shown = canEdit ? null : await visibleHostnames(services, actor);
  const hiddenDomains: Record<string, number> = {};
  const forActor = (value: FirewallConfig, count: boolean): FirewallConfig =>
    shown === null
      ? value
      : {
          ...value,
          rules: value.rules.map((rule) => {
            const domains = rule.domains.filter((domain) => shown.has(domain));
            const hidden = rule.domains.length - domains.length;
            if (count && hidden > 0) hiddenDomains[rule.id] = hidden;
            return { ...rule, domains };
          }),
        };
  return {
    target: target.key,
    canEdit,
    published: forActor(row ? config(row.published) : defaultFirewallConfig(), !row?.draft),
    draft: row?.draft ? forActor(config(row.draft), true) : null,
    hiddenDomains,
    revision: row?.revision ?? 0,
    publishedAt: row?.published_at?.toISOString() ?? null,
    publishedBy: row?.published_by ? (named.get(row.published_by) ?? null) : null,
    draftSavedAt: row?.draft_saved_at?.toISOString() ?? null,
    draftSavedBy: row?.draft_saved_by ? (named.get(row.draft_saved_by) ?? null) : null,
    strictUntil: strictUntil?.toISOString() ?? null,
    applying: row ? row.published_version > (row.applied_version ?? 0) : false,
    applyError: row?.apply_error ?? null,
  };
}

/** The hostnames the actor may see, in this workspace. */
async function visibleHostnames(services: ControlServices, actor: WorkspaceActor) {
  const { hostnames } = await listHostnames(services, actor);
  return new Set(hostnames.map((entry) => entry.hostname));
}

/**
 * Runs `change` on the target's row, locked, after checking the revision the person started
 * from. A target without a row starts from the default firewall.
 */
async function changeRow(
  services: ControlServices,
  target: Target,
  revision: number,
  change: (row: {
    published: FirewallConfig;
    draft: FirewallConfig | null;
    revision: number;
    publishedVersion: number;
  }) => Updateable<RouterFirewallTable> | null,
): Promise<boolean> {
  return services.db.transaction().execute(async (trx) => {
    await trx
      .insertInto("router_firewall")
      .values({ target: target.key, published: JSON.stringify(defaultFirewallConfig()) })
      .onConflict((c) => c.column("target").doNothing())
      .execute();
    const row = await trx
      .selectFrom("router_firewall")
      .select(["published", "draft", "revision", "published_version"])
      .where("target", "=", target.key)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (row.revision !== revision) throw new AppError("conflict", FIREWALL_MESSAGES.stale);
    const values = change({
      published: config(row.published),
      draft: row.draft ? config(row.draft) : null,
      revision: row.revision,
      publishedVersion: row.published_version,
    });
    if (!values) return false;
    await trx
      .updateTable("router_firewall")
      .set({ ...values, revision: row.revision + 1 })
      .where("target", "=", target.key)
      .execute();
    return true;
  });
}

const same = (a: FirewallConfig, b: FirewallConfig) => JSON.stringify(a) === JSON.stringify(b);

export async function saveFirewallDraft(
  services: ControlServices,
  actor: WorkspaceActor,
  target: Target,
  revision: number,
  draft: FirewallConfig,
): Promise<void> {
  await requireEdit(actor, target);
  await changeRow(services, target, revision, (row) => ({
    // A draft the same as what runs is no draft: nothing is left to publish.
    draft: same(draft, row.published) ? null : JSON.stringify(draft),
    draft_saved_at: new Date(),
    draft_saved_by: actor.personId,
  }));
}

export async function discardFirewallDraft(
  services: ControlServices,
  actor: WorkspaceActor,
  target: Target,
  revision: number,
): Promise<void> {
  await requireEdit(actor, target);
  await changeRow(services, target, revision, (row) =>
    row.draft ? { draft: null, draft_saved_at: null, draft_saved_by: null } : null,
  );
}

/** What changed between two configs, for the audit log ("Publishing is audited with what changed"). */
export function firewallChanges(
  before: FirewallConfig,
  after: FirewallConfig,
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  const ruleKey = (rule: FirewallConfig["rules"][number]) => JSON.stringify(rule);
  const beforeRules = new Map(before.rules.map((rule) => [rule.id, rule]));
  const afterRules = new Map(after.rules.map((rule) => [rule.id, rule]));
  const added = after.rules.filter((rule) => !beforeRules.has(rule.id)).map((rule) => rule.name);
  const removed = before.rules.filter((rule) => !afterRules.has(rule.id)).map((rule) => rule.name);
  const changed = after.rules
    .filter((rule) => {
      const old = beforeRules.get(rule.id);
      return old !== undefined && ruleKey(old) !== ruleKey(rule);
    })
    .map((rule) => rule.name);
  if (added.length > 0) changes.rulesAdded = added;
  if (removed.length > 0) changes.rulesRemoved = removed;
  if (changed.length > 0) changes.rulesChanged = changed;
  for (const list of ["blocked", "allowed"] as const) {
    const key = (value: string) => canonicalNetwork(value) ?? value;
    const was = new Set(before[list].map((entry) => key(entry.value)));
    const now = new Set(after[list].map((entry) => key(entry.value)));
    const plus = after[list]
      .filter((entry) => !was.has(key(entry.value)))
      .map((entry) => entry.value);
    const minus = before[list]
      .filter((entry) => !now.has(key(entry.value)))
      .map((entry) => entry.value);
    if (plus.length > 0) changes[`${list}Added`] = plus;
    if (minus.length > 0) changes[`${list}Removed`] = minus;
  }
  for (const part of ["source", "strict", "defaults"] as const) {
    if (JSON.stringify(before[part]) !== JSON.stringify(after[part])) changes[part] = after[part];
  }
  return changes;
}

function auditTarget(actor: WorkspaceActor, target: Target) {
  return {
    workspaceId: target.serverId ? actor.workspace.id : null,
    target: { kind: target.serverId ? "server" : "host", id: target.key },
  };
}

/**
 * Publishes the draft and sends it to the server. A change to where addresses come from restarts
 * the server's router, which on the Nearzero host carries this very request: that one is sent
 * without waiting, and the answer says the router restarts (`restarting`).
 */
export async function publishFirewall(
  services: ControlServices,
  actor: WorkspaceActor,
  target: Target,
  revision: number,
): Promise<{ restarting: boolean }> {
  await requireEdit(actor, target);
  let details: Record<string, unknown> = {};
  let restarting = false;
  const published = await changeRow(services, target, revision, (row) => {
    if (!row.draft || same(row.draft, row.published)) return null;
    details = firewallChanges(row.published, row.draft);
    restarting =
      services.runners.isOnline(target.key) &&
      routerFirewallSpec(row.published, null).proxyRanges.join() !==
        routerFirewallSpec(row.draft, null).proxyRanges.join();
    return {
      published: JSON.stringify(row.draft),
      published_version: row.publishedVersion + 1,
      published_at: new Date(),
      published_by: actor.personId,
      draft: null,
      draft_saved_at: null,
      draft_saved_by: null,
    };
  });
  if (!published) throw new AppError("invalid_request", FIREWALL_MESSAGES.nothingToPublish);
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "firewall.published",
    ...auditTarget(actor, target),
    details,
  });
  if (restarting) void applyFirewall(services, target.key);
  else await applyFirewall(services, target.key);
  return { restarting };
}

/** Turns strict mode on for `minutes`, or off with null: at once, like Block now (spec 37.2). */
export async function setStrictMode(
  services: ControlServices,
  actor: WorkspaceActor,
  target: Target,
  minutes: number | null,
): Promise<void> {
  await requireEdit(actor, target);
  const until = minutes === null ? null : new Date(Date.now() + minutes * 60_000);
  await services.db
    .insertInto("router_firewall")
    .values({ target: target.key, published: JSON.stringify(defaultFirewallConfig()) })
    .onConflict((c) => c.column("target").doNothing())
    .execute();
  await services.db
    .updateTable("router_firewall")
    .set({ strict_until: until, published_version: sql<number>`published_version + 1` })
    .where("target", "=", target.key)
    .execute();
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: minutes === null ? "firewall.strict-off" : "firewall.strict-on",
    ...auditTarget(actor, target),
    details: minutes === null ? {} : { minutes, until: until?.toISOString() },
  });
  await applyFirewall(services, target.key);
}

/** One apply at a time per server, so the runner gets them in order. */
const applying = new Map<string, Promise<void>>();

function reasonOf(error: unknown): string {
  // A runner from before 1.4.3 doesn't know the command.
  if (error instanceof RunnerCommandError && error.runnerCode === "unsupported") {
    return FIREWALL_MESSAGES.oldRunner;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sends the published firewall to the target's runner when it is connected (one that isn't gets
 * it when it connects). The row can change while the command is on its way, so it is read again
 * after each one and sent again if it moved; the version that ends applied is the one recorded.
 */
export function applyFirewall(services: ControlServices, target: string): Promise<void> {
  const previous = applying.get(target) ?? Promise.resolve();
  const next = previous.then(() => applyNow(services, target)).catch(() => {});
  applying.set(target, next);
  void next.finally(() => {
    if (applying.get(target) === next) applying.delete(target);
  });
  return next;
}

async function applyNow(services: ControlServices, target: string): Promise<void> {
  if (!services.runners.isOnline(target)) {
    await services.db
      .updateTable("router_firewall")
      .set({ apply_error: FIREWALL_MESSAGES.offline })
      .where("target", "=", target)
      .where("published_version", ">", sql<number>`coalesce(applied_version, 0)`)
      .execute();
    return;
  }
  let row: Row | undefined = await readRow(services.db, target);
  for (let attempt = 0; row && attempt < 3; attempt++) {
    const version = row.published_version;
    try {
      await services.runners.command(
        target,
        "router-firewall.apply",
        { spec: routerFirewallSpec(config(row.published), row.strict_until) },
        { timeoutMs: 120_000 },
      );
    } catch (error) {
      await services.db
        .updateTable("router_firewall")
        .set({ apply_error: reasonOf(error) })
        .where("target", "=", target)
        .execute();
      services.log.warn("couldn't apply a server's Firewall", { target, error });
      return;
    }
    row = await readRow(services.db, target);
    if (!row || row.published_version === version) {
      await services.db
        .updateTable("router_firewall")
        .set({ applied_version: version, applied_at: new Date(), apply_error: null })
        .where("target", "=", target)
        .execute();
      return;
    }
  }
}

/** A runner that connects gets its server's published firewall, if it was ever published. */
export async function onFirewallRunnerReady(
  services: ControlServices,
  target: string,
): Promise<void> {
  const row = await readRow(services.db, target);
  if (row && row.published_version > 0) await applyFirewall(services, target);
}
