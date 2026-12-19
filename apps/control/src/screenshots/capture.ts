import {
  imageInfo,
  SCREENSHOT_MAX_BYTES,
  SCREENSHOT_MAX_SIZE,
  SCREENSHOT_TIMEOUT_MS,
  screenshotAnswerSchema,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../log.ts";
import { HOST_TARGET, RunnerCommandError } from "../runners/hub.ts";
import { readAppSettings } from "../service-runtime/app-settings.ts";
import type { ControlServices } from "../services.ts";

/**
 * Screenshots of deployed sites (spec 43). A few seconds after a deploy of an app (a preview
 * included) goes live, a job asks the app's runner for a screenshot (`site.screenshot`) and
 * keeps it as the service's newest, in place of the one before.
 *
 * A screenshot is a nicety: nothing about it ever fails or slows a deploy, or alerts anyone. A
 * runner that can't take one (an older runner, an image not published yet, an app that doesn't
 * answer, a page that runs too long) leaves the previous screenshot as it was, with a line in
 * the log. Databases and Compose stacks get none. A newer deploy makes a capture that hasn't
 * started pointless, so it is dropped; one already running keeps its image only while its
 * deployment is still the live one.
 */

export const CAPTURE_SCREENSHOT_JOB = "screenshots.capture";

/** How long after a deploy goes live the screenshot is taken (tests set it to 0). */
export const screenshotTiming = { delayMs: 5_000 };

/**
 * How long the control plane waits for the runner: pulling the browser image the first time
 * (five minutes at most on the runner), a shot waiting for another, then the shot itself.
 */
const CAPTURE_COMMAND_TIMEOUT_MS = 6 * 60_000 + 2 * SCREENSHOT_TIMEOUT_MS;

const capturePayload = z.object({
  serviceId: z.string().uuid(),
  deploymentId: z.string().uuid(),
});

/**
 * Queues a capture for a deployment that just went live, in place of any capture of its service
 * still waiting. Only apps; never fails (a screenshot never holds a deploy up).
 */
export async function queueScreenshot(db: Db, deploymentId: string, log?: Logger): Promise<void> {
  try {
    const row = await db
      .selectFrom("deployment as d")
      .innerJoin("service as s", "s.id", "d.service_id")
      .select(["d.service_id", "d.status", "s.kind"])
      .where("d.id", "=", deploymentId)
      .executeTakeFirst();
    if (!row?.service_id || row.status !== "active" || row.kind !== "application") return;
    await db
      .deleteFrom("job")
      .where("kind", "=", CAPTURE_SCREENSHOT_JOB)
      .where("state", "=", "queued")
      .where(sql<string>`payload->>'serviceId'`, "=", row.service_id)
      .execute();
    await new JobQueue(db, { workerId: "control-api" }).enqueue({
      kind: CAPTURE_SCREENSHOT_JOB,
      payload: capturePayload.parse({ serviceId: row.service_id, deploymentId }),
      maxAttempts: 1,
      delayMs: screenshotTiming.delayMs,
      idempotencyKey: `screenshot:${deploymentId}`,
    });
  } catch (error) {
    log?.warn("screenshot not queued", { deploymentId, error: (error as Error).message });
  }
}

/** How a capture ended: "stored", or why it kept the screenshot there was. */
export type CaptureOutcome =
  | "stored"
  | "not_live"
  | "not_an_app"
  | "no_container"
  | "runner_failed"
  | "unsupported"
  | "bad_answer"
  | "replaced";

/** Takes and stores the screenshot of one live deployment. */
export async function captureScreenshot(
  services: Pick<ControlServices, "db" | "runners">,
  payload: z.output<typeof capturePayload>,
  log: Logger,
  signal?: AbortSignal,
): Promise<CaptureOutcome> {
  const { db } = services;
  const fields = { serviceId: payload.serviceId, deploymentId: payload.deploymentId };
  const row = await db
    .selectFrom("deployment as d")
    .innerJoin("service as s", "s.id", "d.service_id")
    .select([
      "d.status",
      "d.container_name",
      "d.server_id",
      "s.kind",
      "s.settings",
      "s.deleting_run_id",
    ])
    .where("d.id", "=", payload.deploymentId)
    .where("d.service_id", "=", payload.serviceId)
    .executeTakeFirst();
  if (row?.status !== "active" || row.deleting_run_id !== null) return "not_live";
  if (row.kind !== "application") return "not_an_app";
  if (!row.container_name) return "no_container";

  let answer: unknown;
  try {
    answer = await services.runners.command(
      row.server_id ?? HOST_TARGET,
      "site.screenshot",
      {
        serviceId: payload.serviceId,
        container: row.container_name,
        port: readAppSettings(row.settings ?? {}).servicePort,
      },
      { timeoutMs: CAPTURE_COMMAND_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    );
  } catch (error) {
    const unsupported = error instanceof RunnerCommandError && error.runnerCode === "unsupported";
    log.info("screenshot not taken", { ...fields, reason: (error as Error).message });
    return unsupported ? "unsupported" : "runner_failed";
  }

  // The runner's word is checked, never trusted: the type and size come from the bytes.
  const parsed = screenshotAnswerSchema.safeParse(answer);
  const bytes = parsed.success ? Buffer.from(parsed.data.data, "base64") : null;
  const info = bytes ? imageInfo(bytes) : null;
  if (
    !bytes ||
    !info ||
    bytes.byteLength > SCREENSHOT_MAX_BYTES ||
    info.width > SCREENSHOT_MAX_SIZE.width ||
    info.height > SCREENSHOT_MAX_SIZE.height
  ) {
    log.info("screenshot not taken", { ...fields, reason: "the runner's answer isn't an image" });
    return "bad_answer";
  }

  // Kept only while the deployment is still the live one: the row is locked against a deploy
  // finishing meanwhile, which would make it the previous version. The service row is locked
  // first, as finishDeployment locks it (deploys/queue.ts) before it changes deployments: the
  // other order deadlocks with a deploy finishing at the same moment.
  const stored = await db.transaction().execute(async (trx) => {
    const service = await trx
      .selectFrom("service")
      .select("id")
      .where("id", "=", payload.serviceId)
      .forKeyShare()
      .executeTakeFirst();
    if (!service) return false;
    const live = await trx
      .selectFrom("deployment")
      .select("status")
      .where("id", "=", payload.deploymentId)
      .forShare()
      .executeTakeFirst();
    if (live?.status !== "active") return false;
    const values = {
      deployment_id: payload.deploymentId,
      content_type: info.contentType,
      bytes,
      width: info.width,
      height: info.height,
      taken_at: new Date(),
    };
    await trx
      .insertInto("service_screenshot")
      .values({ service_id: payload.serviceId, ...values })
      .onConflict((conflict) => conflict.column("service_id").doUpdateSet(values))
      .execute();
    return true;
  });
  if (!stored) {
    log.info("screenshot not kept", { ...fields, reason: "a newer deploy went live meanwhile" });
    return "replaced";
  }
  log.debug("screenshot stored", { ...fields, bytes: bytes.byteLength });
  return "stored";
}

/**
 * The capture job. One attempt: a capture that failed isn't worth repeating (the next deploy
 * takes a new one), and a failure never shows as a failed job.
 */
export function captureScreenshotJob(services: ControlServices) {
  return defineJob({
    kind: CAPTURE_SCREENSHOT_JOB,
    payload: capturePayload,
    maxAttempts: 1,
    lane: "screenshot",
    async run(payload, { log, signal }) {
      try {
        await captureScreenshot(services, payload, log, signal);
      } catch (error) {
        log.info("screenshot not taken", { ...payload, reason: (error as Error).message });
      }
    },
  });
}
