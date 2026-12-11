import { type KeptVersion, type KeptVersionsView, NEARZERO_LABELS } from "@nearzero/shared";
import { sql } from "kysely";
import type { Db } from "../db/database.ts";
import { readAppSettings } from "../service-runtime/app-settings.ts";
import type { ServerOps } from "../service-runtime/server-ops.ts";
import type { ServiceRow } from "../services/records.ts";

/**
 * Versions kept for rollback (spec 33.2, 33.2a): which of a service's images stay on its server,
 * for pruning after a deploy and for `GET /services/:id/kept-versions`, by one rule.
 *
 * A deploy keeps its own image plus the images of the service's last `keepVersions` deployments
 * that became active (status active, not_running for a stopped service, or previous). An image
 * stays when any kept deployment uses it: a Reload, a health-watch replacement or a rollback
 * runs an older deployment's tag, so several deployments can share one image. A deployment uses
 * what its `image` names (an app's tag; a Compose deployment's built tags, ", "-joined) and the
 * tags made for it (`…:<first 8 characters of its id>`, which is how Compose's built images are
 * named even when its `image` was cut short).
 *
 * Apps' images are found by name (`nearzero/<app name>`), Compose stacks' by the service label
 * (`nearzero/<app name>-<service>`). Databases keep their three newest, as before (their images
 * are pulled, not built, so nothing is kept for a rollback they don't have).
 */

/** The deployments that became active: the current one (running or stopped) and earlier ones. */
export const SUCCESSFUL_STATUSES = ["active", "not_running", "previous"] as const;

/** Earlier versions a database keeps beside its current one, as before 33.2. */
const DATABASE_KEEP = 3;

/** What the runner's `image.list` answers for each image. */
export interface ListedImage {
  id: string;
  tags: string[];
  size?: number;
}

type ImageOps = Pick<ServerOps, "command">;

/** The tags a deployment's `image` names: one for an app, the built ones for Compose. */
export function deploymentImages(image: string | null | undefined): string[] {
  if (!image) return [];
  return image
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag !== "");
}

/** The suffix of the tags made for a deployment. */
function shortOf(deploymentId: string): string {
  return deploymentId.slice(0, 8);
}

function tagSuffix(tag: string): string {
  const slash = tag.lastIndexOf("/");
  const colon = tag.lastIndexOf(":");
  return colon > slash ? tag.slice(colon + 1) : "";
}

/** How many earlier versions the service keeps (the setting for apps and Compose, 33.2a). */
export function keepCount(service: Pick<ServiceRow, "kind" | "settings">): number {
  if (service.kind !== "application" && service.kind !== "compose") return DATABASE_KEEP;
  return readAppSettings(service.settings).deploy.keepVersions;
}

/**
 * The service's last `count` deployments that became active, newest first, leaving out
 * `exceptId` (a deploy that is still running isn't counted among them).
 */
export async function lastSuccessful(
  db: Db,
  serviceId: string,
  count: number,
  exceptId: string | null = null,
) {
  let query = db
    .selectFrom("deployment")
    .select(["id", "image", "commit_hash", "title"])
    .where("service_id", "=", serviceId)
    .where("status", "in", [...SUCCESSFUL_STATUSES]);
  if (exceptId) query = query.where("id", "!=", exceptId);
  return query
    .orderBy(sql`finished_at desc nulls last`)
    .orderBy("created_at", "desc")
    .limit(count)
    .execute();
}

/** The service's own images on its server, with their sizes. */
export async function listServiceImages(
  ops: ImageOps,
  service: Pick<ServiceRow, "id" | "kind" | "app_name">,
): Promise<ListedImage[]> {
  if (service.kind === "compose") {
    const listed = (await ops.command("image.list", {
      labels: [`${NEARZERO_LABELS.service}=${service.id}`],
      reference: [],
    })) as ListedImage[];
    // Only the per-deployment tags are Nearzero's to prune: a built service with its own
    // `image:` name keeps that name, which the next build moves on (spec 07).
    const prefix = `nearzero/${service.app_name}-`;
    return listed
      .map((image) => ({ ...image, tags: image.tags.filter((tag) => tag.startsWith(prefix)) }))
      .filter((image) => image.tags.length > 0);
  }
  return (await ops.command("image.list", {
    labels: [],
    reference: [`nearzero/${service.app_name}`],
  })) as ListedImage[];
}

/** Whether a kept deployment uses one of these tags (by its `image`, or a tag made for it). */
function keptBy(tags: string[], kept: { images: Set<string>; shorts: Set<string> }): boolean {
  return tags.some((tag) => kept.images.has(tag) || kept.shorts.has(tagSuffix(tag)));
}

/**
 * The tags to remove: every tag of each listed image that no kept deployment uses. An image with
 * any tag in use keeps all its tags (the same build can carry two deployments' tags).
 */
export function tagsToRemove(
  images: ListedImage[],
  kept: { deploymentId: string; image: string | null }[],
): string[] {
  const used = {
    images: new Set(kept.flatMap((row) => deploymentImages(row.image))),
    shorts: new Set(kept.map((row) => shortOf(row.deploymentId))),
  };
  return images.filter((image) => !keptBy(image.tags, used)).flatMap((image) => image.tags);
}

/**
 * After a deploy: removes the service's images that neither this deploy nor its kept versions
 * use. `current.images` is what this deploy runs (an app's tag; Compose's built tags).
 */
export async function pruneServiceImages(
  db: Db,
  ops: ImageOps,
  service: Pick<ServiceRow, "id" | "kind" | "app_name" | "settings">,
  current: { deploymentId: string; images: string[] },
): Promise<void> {
  const earlier = await lastSuccessful(db, service.id, keepCount(service), current.deploymentId);
  const kept = [
    { deploymentId: current.deploymentId, image: current.images.join(", ") },
    ...earlier.map((row) => ({ deploymentId: row.id, image: row.image })),
  ];
  const listed = await listServiceImages(ops, service);
  for (const tag of tagsToRemove(listed, kept)) {
    // An image a container still uses stays (Docker refuses without force); the next deploy
    // tries again.
    await ops.command("image.remove", { image: tag, force: false }).catch(() => {});
  }
}

/**
 * What `GET /services/:id/kept-versions` answers (33.2a): the versions pruning keeps, newest
 * first (the current one and the last `keep` before it), whether each one's images are still on
 * the server and what they take. Each image counts once in `totalBytes`, however many versions
 * share it. A server that can't be asked answers `unavailable` with why.
 */
export async function keptVersions(
  db: Db,
  ops: ImageOps,
  service: Pick<ServiceRow, "id" | "kind" | "app_name" | "settings">,
): Promise<KeptVersionsView> {
  const keep = keepCount(service);
  const rows = await lastSuccessful(db, service.id, keep + 1);
  if (rows.length === 0) return { keep, versions: [], totalBytes: 0 };
  let listed: ListedImage[];
  try {
    listed = await listServiceImages(ops, service);
  } catch (error) {
    return {
      keep,
      versions: [],
      totalBytes: null,
      unavailable: (error as Error)?.message || "The server didn't answer.",
    };
  }
  const byTag = new Map<string, ListedImage>();
  for (const image of listed) for (const tag of image.tags) byTag.set(tag, image);
  const counted = new Map<string, number>();
  const versions = rows.map((row): KeptVersion => {
    // A Compose deployment from before its `image` was kept names nothing: the tags made for it.
    const recorded = deploymentImages(row.image);
    const names =
      recorded.length > 0
        ? recorded
        : [...byTag.keys()].filter((tag) => tagSuffix(tag) === shortOf(row.id));
    const found = new Map<string, number>();
    for (const name of names) {
      const image = byTag.get(name);
      if (image) found.set(image.id, image.size ?? 0);
    }
    for (const [id, size] of found) counted.set(id, size);
    return {
      deploymentId: row.id,
      commit: row.commit_hash,
      title: row.title,
      image: row.image,
      present: names.length > 0 && names.every((name) => byTag.has(name)),
      bytes: found.size > 0 ? [...found.values()].reduce((sum, size) => sum + size, 0) : null,
    };
  });
  return {
    keep,
    versions,
    totalBytes: [...counted.values()].reduce((sum, size) => sum + size, 0),
  };
}
