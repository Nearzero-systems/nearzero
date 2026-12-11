import {
  composeOwnImageLine,
  composePinnedLine,
  composeRollbackReuseLine,
  composeUnpinnedLine,
  ROLLBACK_COMPOSE_NO_COMMIT,
  ROLLBACK_NO_COMPOSE_FILES,
  ROLLBACK_TARGET_GONE,
  rollbackComposeNotGitMessage,
  rollbackRebuildLine,
  rollbackVersionName,
} from "@nearzero/shared";
import { parse } from "yaml";
import { DeployFailure, type PipelineContext } from "../deploys/pipeline.ts";
import { rollbackTargetOf } from "../deploys/rollback.ts";
import type { ServiceRow } from "../services/records.ts";
import { type InventoryService, isObject } from "./model.ts";
import { builtImage } from "./render.ts";
import { type ComposeSource, cleanComposePath } from "./source.ts";

/**
 * Compose rollbacks (spec 33.2, 33.2a): a Compose service goes back to an earlier deployment's
 * Compose file and images, with today's variables, hostnames and settings.
 *
 * - Every successful Compose deploy keeps what it ran on its deployment (`compose_files`, 0993):
 *   the Compose file, Nearzero's additions, and the digest of each pulled service's image. A
 *   version deployed before that can't be brought back, and fails before anything changes.
 * - The rollback runs that Compose file. Nearzero's additions are made again for the rollback
 *   (its own deployment label, today's hostnames), pointing each service at the version's images:
 *   - built services at the tags the version ran (its own, `nearzero/<app>-<service>:<its short
 *     id>`, or an earlier version's when it was a rollback itself) while all of them are on the
 *     server, and nothing is built; when one is gone, or a built service names its own image
 *     (each build replaces that one), the stack is built again with the rollback's own tags;
 *   - pulled services at the digests the version recorded; one without a digest runs its tag as
 *     written, and the log says it isn't pinned.
 * - A stack from a repository fetches the version's commit with today's connection, so the files
 *   its Compose file reads (bind mounts, env files, build contexts) go back with it. The Compose
 *   file's path is the version's own.
 */

/** What a successful Compose deploy saves on its deployment (0993). */
export interface ComposeFiles {
  composeFile: string;
  additionsFile: string;
  /** The repository digest of each pulled (not built) inner service's image. */
  images: Record<string, string>;
}

/** A deployment's `compose_files`; null when it has none (deployed before 1.2) or can't be read. */
export function readComposeFiles(value: unknown): ComposeFiles | null {
  const parsed = typeof value === "string" ? safeJson(value) : value;
  if (!isObject(parsed) || typeof parsed.composeFile !== "string") return null;
  const images: Record<string, string> = {};
  if (isObject(parsed.images)) {
    for (const [name, digest] of Object.entries(parsed.images)) {
      if (typeof digest === "string" && digest.includes("@sha256:")) images[name] = digest;
    }
  }
  return {
    composeFile: parsed.composeFile,
    additionsFile: typeof parsed.additionsFile === "string" ? parsed.additionsFile : "",
    images,
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The image Nearzero's additions gave each built inner service (`nearzero/<app>-<service>:…`).
 * A version that was itself a rollback ran an earlier version's tags, so they are read from what
 * it ran rather than made from its id.
 */
export function additionsImages(additionsFile: string): Record<string, string> {
  let parsed: unknown;
  try {
    // Nearzero's own tags (!reset, !override) mean nothing to a plain read.
    parsed = parse(additionsFile.replaceAll("!reset", "").replaceAll("!override", ""));
  } catch {
    return {};
  }
  const services = isObject(parsed) && isObject(parsed.services) ? parsed.services : {};
  const images: Record<string, string> = {};
  for (const [name, entry] of Object.entries(services)) {
    const image = isObject(entry) ? entry.image : undefined;
    if (typeof image === "string" && image.startsWith("nearzero/")) images[name] = image;
  }
  return images;
}

/**
 * The digests a deploy records (0993): the pulled services' ones the runner read from the running
 * containers; where it read none (a runner from before 1.2), the digest a rollback pinned the
 * service to, which is what ran.
 */
export function recordedDigests(
  inventory: readonly InventoryService[],
  reported: Readonly<Record<string, string>> | undefined,
  pinned: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const images: Record<string, string> = {};
  for (const item of inventory) {
    if (item.build) continue;
    const digest = reported?.[item.name] ?? pinned[item.name];
    if (typeof digest === "string" && digest.includes("@sha256:")) images[item.name] = digest;
  }
  return images;
}

export interface ComposeRollback {
  targetId: string;
  /** The version in words: "4f2a91c", or "the version of 2026-12-09 14:05 UTC". */
  version: string;
  files: ComposeFiles;
  /**
   * Where the stack's files come from: the version's pasted file, or today's repository
   * connection with the version's Compose file path (fetched at its commit).
   */
  source: ComposeSource;
}

/**
 * The version a rollback goes back to, before anything is fetched or changed (33.2a). One that
 * can't be brought back fails here: the running stack keeps serving.
 */
export async function composeRollbackTarget(
  ctx: PipelineContext,
  today: ComposeSource | null,
): Promise<ComposeRollback> {
  const target = await rollbackTargetOf(ctx.services.db, ctx.deployment);
  if (!target) throw new DeployFailure(ROLLBACK_TARGET_GONE);
  const version = rollbackVersionName({
    commit: target.commit_hash,
    imageDigest: target.image_digest,
    at: target.finished_at ?? target.created_at,
  });
  const files = readComposeFiles(target.compose_files);
  if (!files) throw new DeployFailure(ROLLBACK_NO_COMPOSE_FILES);
  const recorded = (target.source ?? {}) as { type?: unknown; path?: unknown };
  // It goes by the version's own record, not by today's source type.
  if (recorded.type !== "git") {
    return {
      targetId: target.id,
      version,
      files,
      source: { type: "raw", composeFile: files.composeFile },
    };
  }
  if (!today || today.type === "raw")
    throw new DeployFailure(rollbackComposeNotGitMessage(version));
  // Without its commit, the fetch would take the branch's newest: not the version asked for.
  if (!ctx.deployment.requested_commit) throw new DeployFailure(ROLLBACK_COMPOSE_NO_COMMIT);
  return {
    targetId: target.id,
    version,
    files,
    source:
      typeof recorded.path === "string" && recorded.path.trim() !== ""
        ? { ...today, composePath: cleanComposePath(recorded.path) }
        : today,
  };
}

export interface ComposeRollbackImages {
  /**
   * The image each inner service runs instead of what Nearzero's additions or the file name:
   * the version's built tags when they are reused, and the pulled services' digests.
   */
  images: Record<string, string>;
  /** Whether the stack is built again (a built image of the version is gone). */
  build: boolean;
}

/**
 * Which images the rollback runs (33.2a), asked of the server before anything changes: the
 * version's built tags when every one is still there (`image.list` by reference, as an app's
 * rollback asks), and the digests it recorded for its pulled services. Says so in the log.
 * The built tags are the ones the version ran (its additions), else the ones made for it.
 */
export async function composeRollbackImages(
  ctx: PipelineContext,
  service: Pick<ServiceRow, "app_name">,
  rollback: ComposeRollback,
  inventory: readonly InventoryService[],
): Promise<ComposeRollbackImages> {
  const { log, ops } = ctx;
  const { version } = rollback;
  const images: Record<string, string> = {};
  let build = false;
  const tagged = inventory.filter((item) => item.build && item.image === null);
  const ownNamed = inventory.filter((item) => item.build && item.image !== null);
  if (tagged.length > 0 || ownNamed.length > 0) {
    const ran = additionsImages(rollback.files.additionsFile);
    const tags = new Map(
      tagged.map((item) => [
        item.name,
        ran[item.name] ?? builtImage(service.app_name, item.name, rollback.targetId),
      ]),
    );
    const listed =
      tags.size === 0
        ? []
        : ((await ops.command("image.list", {
            labels: [],
            reference: [...tags.values()],
          })) as { tags?: string[] }[]);
    const present = new Set(listed.flatMap((item) => item.tags ?? []));
    if ([...tags.values()].some((tag) => !present.has(tag))) {
      log.line(rollbackRebuildLine(version));
      build = true;
    } else if (ownNamed.length > 0) {
      log.line(
        composeOwnImageLine(
          ownNamed.map((item) => item.name),
          version,
        ),
      );
      build = true;
    } else {
      log.line(composeRollbackReuseLine(version));
      for (const [name, tag] of tags) images[name] = tag;
    }
  }
  const pulled = inventory.filter((item) => !item.build);
  const pinned = pulled.filter((item) => rollback.files.images[item.name] !== undefined);
  for (const item of pinned) images[item.name] = rollback.files.images[item.name] as string;
  if (pinned.length > 0) {
    log.line(
      composePinnedLine(
        pinned.map((item) => item.name),
        version,
      ),
    );
  }
  for (const item of pulled) {
    if (rollback.files.images[item.name] === undefined) {
      log.line(composeUnpinnedLine(item.name, item.image ?? item.name));
    }
  }
  return { images, build };
}
