import type { ScreenshotView } from "@nearzero/shared";
import type { Db } from "../db/database.ts";

/**
 * The stored screenshots of services (spec 43; migration 1000): the newest one of each, kept
 * apart so loading a service never loads its image.
 */

/** The screenshots of these services, without their images, by service id. */
export async function screenshotsOf(
  db: Db,
  serviceIds: readonly string[],
): Promise<Map<string, ScreenshotView>> {
  const found = new Map<string, ScreenshotView>();
  if (serviceIds.length === 0) return found;
  const rows = await db
    .selectFrom("service_screenshot")
    .select(["service_id", "taken_at", "width", "height"])
    .where("service_id", "in", [...serviceIds])
    .execute();
  for (const row of rows) {
    found.set(row.service_id, {
      takenAt: row.taken_at.toISOString(),
      width: row.width,
      height: row.height,
    });
  }
  return found;
}

/** One service's screenshot for its view; null before the first one. */
export async function screenshotOf(db: Db, serviceId: string): Promise<ScreenshotView | null> {
  return (await screenshotsOf(db, [serviceId])).get(serviceId) ?? null;
}

/** The image of a service in the workspace, with what the endpoint answers it with. */
export async function readScreenshotImage(
  db: Db,
  workspaceId: string,
  serviceId: string,
): Promise<{ bytes: Buffer; contentType: string; takenAt: Date } | undefined> {
  const row = await db
    .selectFrom("service_screenshot as shot")
    .innerJoin("service as s", "s.id", "shot.service_id")
    .select(["shot.bytes", "shot.content_type", "shot.taken_at"])
    .where("s.workspace_id", "=", workspaceId)
    .where("shot.service_id", "=", serviceId)
    .executeTakeFirst();
  return row
    ? { bytes: row.bytes, contentType: row.content_type, takenAt: row.taken_at }
    : undefined;
}
