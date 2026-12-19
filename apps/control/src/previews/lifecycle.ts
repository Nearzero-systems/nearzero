import {
  AppError,
  PREVIEW_FORK_NOT_BUILT,
  PREVIEW_FORK_UNREACHABLE,
  PREVIEW_NO_ADDRESS,
  PREVIEW_REMOVED_BY_PERSON,
  previewBases,
  previewLabel,
  previewLimitNote,
  readPreviewSettings,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import type { PreviewStateColumn, PullRequestPreviewTable } from "../db/schema.ts";
import type { ServiceTeardown } from "../deletion/teardown.ts";
import { requestDeploy } from "../deploys/queue.ts";
import { assignPreviewAddress } from "../domains/hostnames.ts";
import { clientFor } from "../git-providers/clients.ts";
import type { ProviderRow } from "../git-providers/records.ts";
import { type ProviderSource, providerSourceOf } from "../git-providers/sources.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import { RunnerCommandError } from "../runners/hub.ts";
import {
  insertPreviewService,
  refreshPreviewSettings,
  SERVICE_COLUMNS,
  type ServiceRow,
} from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { commentBody } from "./comment.ts";

/**
 * Pull request previews (spec 33.1, 42). An app with previews on gets, for each open pull request
 * to one of its base branches, a service of its own (`service.preview_of`): the app's settings
 * with the pull request's commit, its own container, volumes and address `pr-42-web.<server>`,
 * deployed with the trigger "preview". Closing the pull request removes that service the way a
 * service is deleted. Each app keeps at most `limit` previews; the others wait in line, oldest
 * first, and start as soon as a slot frees. One comment on the pull request says where things
 * stand, edited in place.
 *
 * Every change to an app's previews goes through {@link withAppLock}, so a webhook, a finished
 * deploy and a removal never decide over the same slots at once.
 */

export interface PullRequestEvent {
  /** opened or reopened; updated: new commits; edited: the title or base changed. */
  action: "opened" | "updated" | "edited" | "closed";
  repository: { id: string | null; fullName: string | null };
  number: number;
  title: string;
  headBranch: string;
  headCommit: string;
  /** Where the host keeps the pull request's commits in the base repository, if anywhere. */
  headRef: string | null;
  baseBranch: string;
  author: string;
  url: string | null;
  fromFork: boolean;
  /**
   * The pull request is open as the host sends this. An edit or a late delivery about a closed or
   * merged one is false, so it never brings the preview back.
   */
  open: boolean;
  /**
   * When the host last changed the pull request, as this event says, or null. An event older
   * than the newest one applied (a late or repeated delivery) changes nothing.
   */
  updatedAt: Date | null;
}

export interface PreviewResult {
  serviceId: string;
  number: number;
  state: PreviewStateColumn | "ignored";
  message: string;
}

export const REMOVE_PREVIEW_JOB = "previews.remove";

type PreviewRow = {
  [K in keyof PullRequestPreviewTable]: PullRequestPreviewTable[K] extends import("kysely").ColumnType<
    infer S,
    // biome-ignore lint/suspicious/noExplicitAny: only the select type matters here.
    any,
    // biome-ignore lint/suspicious/noExplicitAny: only the select type matters here.
    any
  >
    ? S
    : PullRequestPreviewTable[K];
};

const locks = new Map<string, Promise<unknown>>();

/** Runs `step` alone for this app: the next caller for the same app waits for it to end. */
export async function withAppLock<T>(appId: string, step: () => Promise<T>): Promise<T> {
  const before = locks.get(appId) ?? Promise.resolve();
  const run = before.catch(() => {}).then(step);
  locks.set(appId, run);
  try {
    return await run;
  } finally {
    if (locks.get(appId) === run) locks.delete(appId);
  }
}

function sameRepository(
  source: ProviderSource,
  repository: PullRequestEvent["repository"],
): boolean {
  if (repository.id && source.repositoryId && repository.id === source.repositoryId) return true;
  return (
    repository.fullName !== null &&
    repository.fullName.toLowerCase() === source.repository.toLowerCase()
  );
}

/** The apps a pull request event concerns: same provider and repository, not being deleted. */
async function appsFor(
  services: ControlServices,
  provider: ProviderRow,
  event: PullRequestEvent,
): Promise<ServiceRow[]> {
  const rows = await services.db
    .selectFrom("service as s")
    .select(SERVICE_COLUMNS)
    .where("s.workspace_id", "=", provider.workspace_id)
    .where("s.kind", "=", "application")
    .where("s.preview_of", "is", null)
    .where("s.deleting_run_id", "is", null)
    .where(sql<boolean>`s.settings -> 'source' ->> 'type' = 'provider'`)
    .where(sql<boolean>`s.settings -> 'source' ->> 'providerId' = ${provider.id}`)
    .execute();
  return (rows as ServiceRow[]).filter((row) => {
    const source = providerSourceOf(row.settings);
    return source !== null && sameRepository(source, event.repository);
  });
}

/** Runs `step` alone for this app, with the app as it is once the lock is held. */
async function withFreshApp<T>(
  services: ControlServices,
  appId: string,
  step: (app: ServiceRow | undefined) => Promise<T>,
): Promise<T> {
  return withAppLock(appId, async () => step(await appOf(services.db, appId)));
}

/** Handles one pull request event for every app it concerns (the webhook's answer lists them). */
export async function handlePullRequest(
  services: ControlServices,
  provider: ProviderRow,
  event: PullRequestEvent,
): Promise<PreviewResult[]> {
  const results: PreviewResult[] = [];
  for (const app of await appsFor(services, provider, event)) {
    results.push(
      await withFreshApp(services, app.id, (fresh) => applyEvent(services, fresh, app.id, event)),
    );
  }
  return results;
}

/**
 * One app's pull request event, from its own webhook on GitLab, Gitea or Bitbucket (16.6): the
 * event must be about the repository the app builds.
 */
export async function handlePullRequestForApp(
  services: ControlServices,
  appId: string,
  event: PullRequestEvent,
): Promise<PreviewResult> {
  const app = await appOf(services.db, appId);
  const source = app ? providerSourceOf(app.settings) : null;
  if (!app || !source || app.preview_of || app.deleting_run_id) {
    return { serviceId: appId, number: event.number, state: "ignored", message: "No app." };
  }
  if (!sameRepository(source, event.repository)) {
    return {
      serviceId: app.id,
      number: event.number,
      state: "ignored",
      message: `The pull request is on ${event.repository.fullName ?? "another repository"}; this app builds ${source.repository}.`,
    };
  }
  return withFreshApp(services, app.id, (fresh) => applyEvent(services, fresh, app.id, event));
}

async function previewRow(db: Db, appId: string, number: number): Promise<PreviewRow | undefined> {
  return (await db
    .selectFrom("pull_request_preview")
    .selectAll()
    .where("app_id", "=", appId)
    .where("number", "=", number)
    .executeTakeFirst()) as PreviewRow | undefined;
}

const SOURCE_GONE =
  "This app no longer builds from a repository through a connected Git account, so it has no previews.";
const PREVIEWS_OFF = "Previews are off for this app.";
const LEFTOVER =
  "The previous preview of this pull request is still being removed. This one starts right after.";
/** Said on the pull request too, so it never names the repository the app builds now. */
const OTHER_REPOSITORY = "This app now builds another repository.";

/**
 * Why a pull request can't have a preview now, or null when it can: the app's source, previews
 * on, the repository, the base branch and forks, checked whenever a preview would start or the
 * app's settings or source change.
 */
function refusal(
  app: ServiceRow,
  row: Pick<PreviewRow, "base_branch" | "from_fork" | "head_ref" | "repository" | "repository_id">,
): { state: "removed" | "not_built"; note: string } | null {
  const settings = readPreviewSettings(app.settings?.previews);
  const source = providerSourceOf(app.settings);
  if (app.kind !== "application" || !source?.providerId) {
    return { state: "removed", note: SOURCE_GONE };
  }
  if (!settings.enabled) return { state: "removed", note: PREVIEWS_OFF };
  // By the host's id when both are known: a renamed repository is still the same one.
  const elsewhere =
    row.repository_id && source.repositoryId
      ? row.repository_id !== source.repositoryId
      : row.repository !== null && row.repository.toLowerCase() !== source.repository.toLowerCase();
  if (elsewhere) return { state: "removed", note: OTHER_REPOSITORY };
  if (!previewBases(settings, source.branch).includes(row.base_branch)) {
    return { state: "removed", note: `Pull requests to ${row.base_branch} get no previews.` };
  }
  if (row.from_fork && !settings.forks) return { state: "not_built", note: PREVIEW_FORK_NOT_BUILT };
  // Bitbucket keeps a fork's commits in the fork only: no ref in the app's repository has them.
  if (row.from_fork && row.head_ref === null) {
    return { state: "not_built", note: PREVIEW_FORK_UNREACHABLE };
  }
  return null;
}

/** Takes a preview down for a refusal: removed (kept open), or not built. */
async function refuse(
  services: ControlServices,
  app: ServiceRow,
  row: PreviewRow,
  refused: { state: "removed" | "not_built"; note: string },
): Promise<void> {
  if (refused.state === "removed") {
    await closePreview(services, app, row, refused.note, { keepOpen: true });
    return;
  }
  if (row.service_id) await closePreview(services, app, row, refused.note, { keepOpen: true });
  await setState(services, app, { ...row, service_id: null }, "not_built", refused.note);
}

async function applyEvent(
  services: ControlServices,
  app: ServiceRow | undefined,
  appId: string,
  event: PullRequestEvent,
): Promise<PreviewResult> {
  const answer = (state: PreviewResult["state"], message: string): PreviewResult => ({
    serviceId: appId,
    number: event.number,
    state,
    message,
  });
  if (!app || app.deleting_run_id) return answer("ignored", "No app.");
  const settings = readPreviewSettings(app.settings?.previews);
  const source = providerSourceOf(app.settings);
  const existing = await previewRow(services.db, app.id, event.number);
  // A late or repeated delivery, older than an event already applied: nothing changes.
  if (existing?.event_at && event.updatedAt && event.updatedAt < existing.event_at) {
    return answer(existing.state, "An older event than one already applied; nothing changed.");
  }
  // Closed or merged, also an edit or a late delivery about one that is: its preview goes.
  if (event.action === "closed" || !event.open) {
    if (!existing || existing.closed_at) return answer("ignored", "No open preview.");
    const saved = await recordEvent(services.db, existing, event);
    await closePreview(services, app, saved, "The pull request was closed.");
    await promoteWaiting(services, app);
    return answer("removed", "The preview is being removed.");
  }
  // Only reopening brings back a pull request Nearzero saw close.
  if (existing?.closed_at && event.action !== "opened") {
    return answer("ignored", "The pull request is closed.");
  }
  const bases = source ? previewBases(settings, source.branch) : [];
  if (!settings.enabled || !bases.includes(event.baseBranch)) {
    // What the pull request is now (its commit, its base) is kept all the same, so turning
    // previews on, or a base branch added, starts from it and not from an older one.
    const saved =
      existing && !existing.closed_at ? await recordEvent(services.db, existing, event) : null;
    // A pull request moved to another base, or previews turned off: an open preview goes.
    if (saved && saved.state !== "removed") {
      await closePreview(
        services,
        app,
        saved,
        settings.enabled
          ? `The pull request now targets ${event.baseBranch}, which gets no previews.`
          : PREVIEWS_OFF,
        { keepOpen: true },
      );
      await promoteWaiting(services, app);
      return answer("removed", "The preview is being removed.");
    }
    return answer(
      "ignored",
      settings.enabled
        ? `Pull requests to ${event.baseBranch} get no preview.`
        : "Previews are off.",
    );
  }
  // An edit (title, description, labels) changes nothing on the server, unless it moved the pull
  // request onto a base branch that gets previews.
  const retargeted = existing ? !bases.includes(existing.base_branch) : true;
  const row = await saveEvent(services.db, app, event, existing);
  if (event.action === "edited" && existing && !existing.closed_at && !retargeted) {
    return answer(row.state, "Saved the pull request's new title.");
  }
  // The commit its preview already has (a repeated delivery, or a host that says "updated" for a
  // new title too): nothing to deploy.
  if (
    (event.action === "updated" || event.action === "opened") &&
    existing &&
    !existing.closed_at &&
    !retargeted &&
    existing.service_id &&
    existing.head_commit === event.headCommit &&
    (existing.state === "building" || existing.state === "ready")
  ) {
    return answer(row.state, "The preview already has this commit.");
  }
  const refused = refusal(app, row);
  if (refused) {
    await refuse(services, app, row, refused);
    return answer(refused.state, refused.note);
  }
  if (row.service_id) {
    await deployPreview(services, app, row, row.service_id);
    return answer("building", "The preview is deploying the new commit.");
  }
  if ((await slotsUsed(services.db, app.id)) >= settings.limit) {
    await setState(services, app, row, "waiting", previewLimitNote(settings.limit));
    return answer("waiting", previewLimitNote(settings.limit));
  }
  if (await leftover(services.db, app.id, row.number)) {
    await setState(services, app, row, "waiting", LEFTOVER);
    return answer("waiting", LEFTOVER);
  }
  const failed = await tryStart(services, app, row);
  return failed ? answer("failed", failed) : answer("building", "The preview is deploying.");
}

/** What the event says about the pull request, kept without changing its preview. */
async function recordEvent(db: Db, row: PreviewRow, event: PullRequestEvent): Promise<PreviewRow> {
  return (await db
    .updateTable("pull_request_preview")
    .set(eventValues(event))
    .where("id", "=", row.id)
    .returningAll()
    .executeTakeFirstOrThrow()) as PreviewRow;
}

function eventValues(event: PullRequestEvent) {
  return {
    title: event.title.slice(0, 300),
    head_branch: event.headBranch.slice(0, 255),
    base_branch: event.baseBranch.slice(0, 255),
    head_commit: event.headCommit,
    head_ref: event.headRef,
    author: event.author.slice(0, 100),
    url: event.url,
    repository: event.repository.fullName?.slice(0, 255) ?? null,
    repository_id: event.repository.id?.slice(0, 100) ?? null,
    from_fork: event.fromFork,
    updated_at: new Date(),
    // Only ever the host's own time, so events are compared with events.
    ...(event.updatedAt ? { event_at: event.updatedAt } : {}),
  };
}

/** Saves what the event says about the pull request, reopening a closed one. */
async function saveEvent(
  db: Db,
  app: ServiceRow,
  event: PullRequestEvent,
  existing: PreviewRow | undefined,
): Promise<PreviewRow> {
  const values = eventValues(event);
  if (existing) {
    // Reopened, or pushed to after its preview was taken down; an edit alone keeps its place.
    const reopened =
      existing.closed_at !== null || (existing.state === "removed" && event.action !== "edited");
    return (await db
      .updateTable("pull_request_preview")
      .set({
        ...values,
        ...(reopened ? { closed_at: null, opened_at: new Date() } : {}),
      })
      .where("id", "=", existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as PreviewRow;
  }
  return (await db
    .insertInto("pull_request_preview")
    .values({
      ...values,
      workspace_id: app.workspace_id,
      app_id: app.id,
      number: event.number,
      state: "waiting",
    })
    .onConflict((c) => c.columns(["app_id", "number"]).doUpdateSet(values))
    .returningAll()
    .executeTakeFirstOrThrow()) as PreviewRow;
}

/** Previews holding a slot: open ones with a service. */
async function slotsUsed(db: Db, appId: string): Promise<number> {
  const row = await db
    .selectFrom("pull_request_preview")
    .select(sql<number>`count(*)::int`.as("n"))
    .where("app_id", "=", appId)
    .where("closed_at", "is", null)
    .where("service_id", "is not", null)
    .executeTakeFirstOrThrow();
  return row.n;
}

/**
 * An earlier preview of this pull request whose service is still being removed. Its removal is
 * queued again if it gave up, so the pull request isn't kept waiting for good.
 */
async function leftover(db: Db, appId: string, number: number): Promise<boolean> {
  const row = await db
    .selectFrom("service")
    .select("id")
    .where("preview_of", "=", appId)
    .where("preview_number", "=", number)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("pull_request_preview as p")
            .select("p.id")
            .whereRef("p.service_id", "=", "service.id"),
        ),
      ),
    )
    .executeTakeFirst();
  if (!row) return false;
  await enqueueRemoval(db, { serviceId: row.id, appId, number });
  return true;
}

/**
 * Starts a preview; the reason when it couldn't (its server being deleted, say), saved as its
 * state, so one that can't start never holds up the others or the webhook.
 */
async function tryStart(
  services: ControlServices,
  app: ServiceRow,
  row: PreviewRow,
): Promise<string | null> {
  try {
    await startPreview(services, app, row);
    return null;
  } catch (error) {
    services.log.warn("a preview couldn't start", {
      appId: app.id,
      number: row.number,
      error: (error as Error).message,
    });
    const reason =
      error instanceof AppError
        ? error.message
        : "The preview couldn't start. Redeploy it to try again.";
    await setState(services, app, row, "failed", reason);
    return reason;
  }
}

/** The names a preview never gets: variables and mounted files marked "Not shared". */
function notSharedOf(app: Record<string, unknown>): Set<string> {
  return new Set(readPreviewSettings(app.previews).notShared);
}

/**
 * The app's settings for a preview: the pull request's branch, nothing shared with the app. A
 * mounted file marked "Not shared with previews" (by its path) is left out like a variable.
 */
export function previewSettings(
  app: Record<string, unknown>,
  headBranch: string,
): Record<string, unknown> {
  const withheld = notSharedOf(app);
  const settings: Record<string, unknown> = structuredClone(app);
  delete settings.previews;
  const source = settings.source as Record<string, unknown> | null;
  if (source) settings.source = { ...source, branch: headBranch };
  // No published ports: the app has them, and a port is bound once per server.
  settings.ports = [];
  // Its own empty volumes; never a bind mount on the server or another app's volume (33.1).
  const mounts = Array.isArray(settings.mounts)
    ? (settings.mounts as Record<string, unknown>[])
    : [];
  settings.mounts = mounts
    .filter((mount) => mount.type === "volume" || mount.type === "file")
    .filter((mount) => !(mount.type === "file" && withheld.has(String(mount.containerPath ?? ""))))
    .map((mount) => {
      if (mount.type !== "volume") return mount;
      const { volume: _volume, sharedFrom: _shared, ...own } = mount;
      return own;
    });
  const deploy = (settings.deploy ?? {}) as Record<string, unknown>;
  settings.deploy = { ...deploy, autodeploy: false, keepVersions: 1 };
  settings.pendingVolumeRemovals = [];
  return settings;
}

async function startPreview(
  services: ControlServices,
  app: ServiceRow,
  row: PreviewRow,
): Promise<void> {
  const service = await insertPreviewService(services.db, services, app, {
    number: row.number,
    settings: previewSettings(app.settings ?? {}, row.head_branch),
  });
  await services.db
    .updateTable("pull_request_preview")
    .set({ service_id: service.id, updated_at: new Date() })
    .where("id", "=", row.id)
    .execute();
  const names = await services.db
    .selectFrom("project as p")
    .innerJoin("environment as e", "e.project_id", "p.id")
    .select(["p.name as project_name", "e.name as environment_name"])
    .where("e.id", "=", service.environment_id)
    .executeTakeFirstOrThrow();
  let note: string | null = null;
  try {
    const address = await assignPreviewAddress(
      services,
      { ...service, settings: service.settings ?? {}, ...names },
      previewLabel(row.number, app.name),
    );
    if (!address) note = PREVIEW_NO_ADDRESS;
  } catch (error) {
    note = `No address: ${(error as Error).message}`;
  }
  await deployPreview(services, app, { ...row, service_id: service.id }, service.id, note);
}

async function deployPreview(
  services: ControlServices,
  app: ServiceRow,
  row: PreviewRow,
  serviceId: string,
  given?: string | null,
): Promise<void> {
  // The pull request's branch, with the app's settings and files as they are now: a build
  // command changed since, or a file marked "Not shared with previews", applies here too.
  await refreshPreviewSettings(
    services.db,
    services,
    app.id,
    serviceId,
    previewSettings(app.settings ?? {}, row.head_branch),
  );
  const note = given === undefined ? await addressNote(services.db, serviceId, row.note) : given;
  try {
    await requestDeploy(services.db, {
      serviceId,
      workspaceId: app.workspace_id,
      trigger: "preview",
      requestedBy: null,
      title: `#${row.number} ${row.title}`.slice(0, 300),
      commit: row.head_commit,
    });
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    await setState(services, app, row, "failed", error.message);
    return;
  }
  await setState(services, app, row, "building", note);
}

/** Saves a state and says it on the pull request. */
async function setState(
  services: ControlServices,
  app: ServiceRow,
  row: PreviewRow,
  state: PreviewStateColumn,
  note: string | null,
): Promise<void> {
  const saved = (await services.db
    .updateTable("pull_request_preview")
    .set({ state, note: note?.slice(0, 500) ?? null, updated_at: new Date() })
    .where("id", "=", row.id)
    .returningAll()
    .executeTakeFirstOrThrow()) as PreviewRow;
  await sayOnPullRequest(services, app, saved);
}

/** Why a preview has no address, while it has none; null once it has one. */
async function addressNote(
  db: Db,
  serviceId: string,
  previous: string | null,
): Promise<string | null> {
  if (await previewHost(db, serviceId)) return null;
  return previous?.startsWith("No address") ? previous : PREVIEW_NO_ADDRESS;
}

/** The preview's address, while it has one. */
export async function previewHost(db: Db, serviceId: string | null): Promise<string | null> {
  if (!serviceId) return null;
  const row = await db
    .selectFrom("hostname")
    .select("host")
    .where("service_id", "=", serviceId)
    .orderBy("created_at")
    .executeTakeFirst();
  return row?.host ?? null;
}

/**
 * Keeps the one comment on the pull request (33.1). A host that can't comment, or refuses, costs
 * the comment only: the preview goes on, and the console shows its state.
 */
async function sayOnPullRequest(
  services: ControlServices,
  app: ServiceRow,
  row: PreviewRow,
): Promise<void> {
  const source = providerSourceOf(app.settings);
  if (!source?.providerId) return;
  try {
    const provider = (await services.db
      .selectFrom("git_provider")
      .selectAll()
      .where("id", "=", source.providerId)
      .executeTakeFirst()) as ProviderRow | undefined;
    if (!provider) return;
    const client = clientFor(services, provider);
    if (!client.upsertPullRequestComment) return;
    const settings = readPreviewSettings(app.settings?.previews);
    const body = commentBody({
      state: row.state,
      note: row.note,
      host: await previewHost(services.db, row.service_id),
      commit: row.head_commit,
      appName: app.name,
      limit: settings.limit,
    });
    // The pull request's own repository, which the app may no longer build.
    const id = await client.upsertPullRequestComment(
      row.repository ?? source.repository,
      row.number,
      body,
      row.comment_id,
    );
    if (id !== row.comment_id) {
      await services.db
        .updateTable("pull_request_preview")
        .set({ comment_id: id })
        .where("id", "=", row.id)
        .execute();
    }
  } catch (error) {
    services.log.warn("couldn't update a pull request's preview comment", {
      appId: app.id,
      number: row.number,
      error: (error as Error).message,
    });
  }
}

/**
 * Takes a preview down: the pull request closed (or, with `keepOpen`, it no longer gets one).
 * The row lets go of its service at once, so the slot is free and a reopened pull request gets a
 * service of its own; a job takes the old one off its server and says "Removed" when it is gone.
 */
async function closePreview(
  services: ControlServices,
  app: ServiceRow,
  row: PreviewRow,
  note: string,
  options: { keepOpen?: boolean } = {},
): Promise<void> {
  await services.db
    .updateTable("pull_request_preview")
    .set({
      state: "removed",
      note,
      service_id: null,
      updated_at: new Date(),
      ...(options.keepOpen ? {} : { closed_at: new Date() }),
    })
    .where("id", "=", row.id)
    .execute();
  if (row.service_id) {
    await enqueueRemoval(services.db, {
      serviceId: row.service_id,
      appId: app.id,
      number: row.number,
    });
  } else {
    await sayOnPullRequest(services, app, { ...row, state: "removed", note, service_id: null });
  }
}

/** Queues a preview service's removal, unless one is already queued or running for it. */
async function enqueueRemoval(
  db: Db,
  payload: { serviceId: string; appId: string; number: number },
): Promise<void> {
  const pending = await db
    .selectFrom("job")
    .select("id")
    .where("kind", "=", REMOVE_PREVIEW_JOB)
    .where("state", "in", ["queued", "running"])
    .where(sql<boolean>`payload ->> 'serviceId' = ${payload.serviceId}`)
    .executeTakeFirst();
  if (pending) return;
  // No idempotency key: a removal that used up its attempts can be queued again later.
  await new JobQueue(db, { workerId: "control-api" }).enqueue({
    kind: REMOVE_PREVIEW_JOB,
    payload,
    maxAttempts: 10,
  });
}

/**
 * Starts waiting previews, oldest first, while the app has free slots. Each is checked again
 * first (forks, base branches, previews on), and one whose earlier service is still being
 * removed keeps its place until it is gone.
 */
export async function promoteWaiting(services: ControlServices, app: ServiceRow): Promise<void> {
  if (app.deleting_run_id) return;
  const settings = readPreviewSettings(app.settings?.previews);
  if (!settings.enabled) return;
  const waiting = (await services.db
    .selectFrom("pull_request_preview")
    .selectAll()
    .where("app_id", "=", app.id)
    .where("closed_at", "is", null)
    .where("state", "=", "waiting")
    .orderBy("opened_at")
    .execute()) as PreviewRow[];
  for (const row of waiting) {
    if ((await slotsUsed(services.db, app.id)) >= settings.limit) return;
    const refused = refusal(app, row);
    if (refused) {
      await refuse(services, app, row, refused);
      continue;
    }
    if (await leftover(services.db, app.id, row.number)) continue;
    await tryStart(services, app, row);
  }
}

async function appOf(db: Db, appId: string): Promise<ServiceRow | undefined> {
  return (await db
    .selectFrom("service as s")
    .select(SERVICE_COLUMNS)
    .where("s.id", "=", appId)
    .executeTakeFirst()) as ServiceRow | undefined;
}

/**
 * After a deploy of a preview's service ended (deploys/job.ts, and a queued one cancelled):
 * Ready, Failed or, for a cancelled one, back to how the running version stands, on the pull
 * request too. Only the newest deploy's end counts.
 */
export async function afterPreviewDeploy(
  services: ControlServices,
  deploymentId: string,
): Promise<void> {
  const deployment = await services.db
    .selectFrom("deployment")
    .select(["service_id", "status", "error", "preview_of"])
    .where("id", "=", deploymentId)
    .executeTakeFirst();
  if (!deployment?.service_id || !deployment.preview_of) return;
  const serviceId = deployment.service_id;
  await withFreshApp(services, deployment.preview_of, async (app) => {
    if (!app || app.deleting_run_id) return;
    const row = (await services.db
      .selectFrom("pull_request_preview")
      .selectAll()
      .where("service_id", "=", serviceId)
      .executeTakeFirst()) as PreviewRow | undefined;
    if (!row || row.closed_at || row.state === "removed") return;
    const newer = await services.db
      .selectFrom("deployment")
      .select("id")
      .where("service_id", "=", serviceId)
      .where("status", "in", ["queued", "building"])
      .executeTakeFirst();
    if (newer) return;
    const address = await addressNote(services.db, serviceId, row.note);
    if (deployment.status === "active") {
      await setState(services, app, row, "ready", address);
    } else if (deployment.status === "failed") {
      await setState(services, app, row, "failed", deployment.error?.slice(0, 500) ?? null);
    } else if (deployment.status === "cancelled") {
      const live = await services.db
        .selectFrom("deployment")
        .select("id")
        .where("service_id", "=", serviceId)
        .where("status", "=", "active")
        .executeTakeFirst();
      if (live) await setState(services, app, row, "ready", address);
      else
        await setState(
          services,
          app,
          row,
          "failed",
          "The deploy was cancelled before it finished.",
        );
    }
  });
}

/** Redeploy from the console or the Agent: the pull request's newest commit again. */
export async function redeployPreview(
  services: ControlServices,
  appId: string,
  number: number,
): Promise<void> {
  await withFreshApp(services, appId, async (app) => {
    if (!app || app.deleting_run_id) throw new AppError("not_found", "This app was deleted.");
    const row = await previewRow(services.db, app.id, number);
    if (!row || row.closed_at)
      throw new AppError("not_found", "This pull request has no open preview.");
    const refused = refusal(app, row);
    if (refused) throw new AppError("conflict", refused.note);
    if (row.service_id) {
      await deployPreview(services, app, row, row.service_id);
      return;
    }
    const settings = readPreviewSettings(app.settings?.previews);
    if ((await slotsUsed(services.db, app.id)) >= settings.limit) {
      throw new AppError("conflict", previewLimitNote(settings.limit));
    }
    if (await leftover(services.db, app.id, row.number)) {
      throw new AppError(
        "conflict",
        "The previous preview of this pull request is still being removed. Try again in a minute.",
      );
    }
    await startPreview(services, app, row);
  });
}

/** Remove from the console or the Agent: the preview goes, the pull request stays open. */
export async function removePreview(
  services: ControlServices,
  appId: string,
  number: number,
): Promise<void> {
  await withFreshApp(services, appId, async (app) => {
    if (!app) throw new AppError("not_found", "This app was deleted.");
    const row = await previewRow(services.db, app.id, number);
    if (!row || row.closed_at || !row.service_id) {
      throw new AppError("not_found", "This pull request has no preview running.");
    }
    await closePreview(services, app, row, PREVIEW_REMOVED_BY_PERSON, { keepOpen: true });
    await promoteWaiting(services, app);
  });
}

/**
 * Notes of previews taken down by the preview settings, not by a person or a change of source.
 * Only these come back by themselves: while an app builds another repository (or none), its old
 * pull requests' events don't reach it, so one may have closed meanwhile; those come back with
 * their next push instead.
 */
function removedBySettings(note: string | null): boolean {
  if (note === null) return false;
  return (
    note === PREVIEWS_OFF ||
    note.startsWith("Pull requests to ") ||
    note.startsWith("The pull request now targets ")
  );
}

/** Back in line without a word on the pull request: it starts at once, or says why it waits. */
async function requeue(db: Db, row: PreviewRow): Promise<void> {
  await db
    .updateTable("pull_request_preview")
    .set({ state: "waiting", note: null, updated_at: new Date() })
    .where("id", "=", row.id)
    .execute();
}

/**
 * After an app's preview settings or its source changed (saved settings, a new or disconnected
 * source, a deleted Git account): every open pull request is checked again. Previews that no
 * longer qualify go (all of them when previews are off or the app has no connected repository),
 * a fork's waits again once forks are allowed, one the settings took down waits again once it
 * qualifies (one removed by a person stays removed until a push), waiting ones start if there is
 * room, and a preview service left behind by a removal that gave up is queued for removal again.
 */
export async function reconcilePreviews(services: ControlServices, appId: string): Promise<void> {
  await withFreshApp(services, appId, async (app) => {
    if (!app) return;
    const open = (await services.db
      .selectFrom("pull_request_preview")
      .selectAll()
      .where("app_id", "=", app.id)
      .where("closed_at", "is", null)
      .orderBy("opened_at")
      .execute()) as PreviewRow[];
    const requeued: string[] = [];
    for (const row of open) {
      const refused = refusal(app, row);
      if (row.state === "removed") {
        // Back in line once the settings that took it down allow it again.
        if (!refused && removedBySettings(row.note)) {
          await requeue(services.db, row);
          requeued.push(row.id);
        }
        continue;
      }
      if (refused) {
        if (refused.state === "removed" || row.state !== "not_built" || row.note !== refused.note) {
          await refuse(services, app, row, refused);
        }
      } else if (row.state === "not_built") {
        await requeue(services.db, row);
        requeued.push(row.id);
      }
    }
    // Preview services no open pull request holds: a removal that used up its attempts.
    const held = await services.db
      .selectFrom("service as s")
      .select(["s.id", "s.preview_number"])
      .where("s.preview_of", "=", app.id)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("pull_request_preview as p")
              .select("p.id")
              .whereRef("p.service_id", "=", "s.id"),
          ),
        ),
      )
      .execute();
    for (const orphan of held) {
      await enqueueRemoval(services.db, {
        serviceId: orphan.id,
        appId: app.id,
        number: orphan.preview_number ?? 0,
      });
    }
    await promoteWaiting(services, app);
    // Those back in line that didn't start say why they wait.
    const limit = readPreviewSettings(app.settings?.previews).limit;
    for (const id of requeued) {
      const row = (await services.db
        .selectFrom("pull_request_preview")
        .selectAll()
        .where("id", "=", id)
        .where("state", "=", "waiting")
        .executeTakeFirst()) as PreviewRow | undefined;
      if (!row) continue;
      const blocked = (await slotsUsed(services.db, app.id)) < limit;
      await setState(services, app, row, "waiting", blocked ? LEFTOVER : previewLimitNote(limit));
    }
  });
}

/**
 * Removes every preview of an app before the app itself goes (service-runtime/teardown.ts):
 * their services are torn down here, at once, with their volumes.
 */
export async function teardownPreviewsOf(
  services: ControlServices,
  teardown: ServiceTeardown,
  appId: string,
  signal: AbortSignal,
): Promise<string | null> {
  // Under the app's lock: an event already deciding over its previews finishes first, and any
  // after it sees the app being deleted, so no preview is made behind this removal.
  return withAppLock(appId, async () => {
    const previews = await services.db
      .selectFrom("service")
      .select("id")
      .where("preview_of", "=", appId)
      .execute();
    for (const preview of previews) {
      const failed = await removePreviewService(services, teardown, preview.id, signal);
      if (failed) return failed;
    }
    return null;
  });
}

/** Tears one preview's service down and deletes it; the reason when the server refused. */
async function removePreviewService(
  services: ControlServices,
  teardown: ServiceTeardown,
  serviceId: string,
  signal: AbortSignal,
): Promise<string | null> {
  const service = await services.db
    .selectFrom("service")
    .select([
      "id",
      "workspace_id",
      "project_id",
      "environment_id",
      "kind",
      "name",
      "app_name",
      "server_id",
      "status",
      "settings",
      "preview_of",
    ])
    .where("id", "=", serviceId)
    .executeTakeFirst();
  if (!service?.preview_of) return null;
  // Its address, read while it is there: the service's hostnames go with it.
  const addresses = await services.db
    .selectFrom("hostname")
    .select(["host", "target"])
    .where("service_id", "=", service.id)
    .where("source", "in", ["platform", "server"])
    .execute();
  const result = await teardown.remove(
    {
      serviceId: service.id,
      workspaceId: service.workspace_id,
      projectId: service.project_id,
      environmentId: service.environment_id,
      kind: service.kind,
      name: service.name,
      appName: service.app_name,
      serverId: service.server_id,
      status: service.status,
      settings: service.settings ?? {},
    },
    { stopFirst: true, removeVolumes: true, signal },
  );
  if (!result.removed) return result.reason;
  await services.db.deleteFrom("service").where("id", "=", service.id).execute();
  await retireAddresses(services, addresses, signal);
  return null;
}

/**
 * Tells each server's runner the addresses Nearzero gave a preview and took away (spec 33.1), so
 * their certificates leave the router's store at its next planned restart (the runner never
 * restarts it for this). Best effort: the preview is already gone, and a runner from 1.4.5 or
 * before, which answers "unsupported", or one that can't be reached, leaves the certificate.
 */
async function retireAddresses(
  services: ControlServices,
  addresses: readonly { host: string; target: string }[],
  signal: AbortSignal,
): Promise<void> {
  const byTarget = new Map<string, string[]>();
  for (const { host, target } of addresses) {
    byTarget.set(target, [...(byTarget.get(target) ?? []), host.toLowerCase()]);
  }
  for (const [target, hostnames] of byTarget) {
    try {
      await services.runners.command(
        target,
        "certificates.retire",
        { hostnames },
        { timeoutMs: 30_000, signal },
      );
    } catch (error) {
      const older = error instanceof RunnerCommandError && error.runnerCode === "unsupported";
      services.log[older ? "info" : "warn"](
        older
          ? "the server's runner is older than retiring certificates; the preview's certificate stays in its router"
          : "couldn't tell the server's runner a preview's address was taken away; its certificate stays in its router",
        { target, hostnames, error: (error as Error).message },
      );
    }
  }
}

/**
 * previews.remove: takes a preview's service off its server and deletes it, then says
 * "Removed" on the pull request when nothing newer took its place, and starts waiting previews.
 */
export function removePreviewJob(services: ControlServices, teardown: ServiceTeardown) {
  return defineJob({
    kind: REMOVE_PREVIEW_JOB,
    payload: z.object({
      serviceId: z.string().uuid(),
      appId: z.string().uuid().optional(),
      number: z.number().int().optional(),
    }),
    maxAttempts: 10,
    lane: "delete",
    retryDelayMs: (attempt) => Math.min(60_000 * 2 ** attempt, 3_600_000),
    async run({ serviceId, appId, number }, { signal }) {
      const failed = await removePreviewService(services, teardown, serviceId, signal);
      if (failed) throw new Error(failed);
      if (!appId) return;
      await withFreshApp(services, appId, async (app) => {
        if (!app || app.deleting_run_id) return;
        const fresh = number ? await previewRow(services.db, app.id, number) : undefined;
        if (fresh && fresh.state === "removed" && fresh.service_id === null) {
          await sayOnPullRequest(services, app, fresh);
        }
        await promoteWaiting(services, app);
      });
    },
  });
}
