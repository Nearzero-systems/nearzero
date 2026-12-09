import { JobQueue } from "../../src/jobs/queue.ts";
import { JobWorker } from "../../src/jobs/worker.ts";
import { silentLogger } from "../../src/log.ts";
import { removeServerJob } from "../../src/server-setup/removal.ts";
import { runnerTeardown } from "../../src/service-runtime/teardown.ts";
import type { Browser, Harness, Reply } from "./harness.ts";

/**
 * Runs the server removals waiting (spec 9.6, 32.28e): every server delete is one, carried out
 * by a job, which this runs here as the control plane's worker would.
 */
export async function runRemovals(harness: Harness): Promise<number> {
  const worker = new JobWorker({
    db: harness.test.db,
    queue: new JobQueue(harness.test.db, { workerId: "removal-worker" }),
    definitions: [removeServerJob(harness.services, runnerTeardown(harness.services))],
    log: silentLogger,
  });
  let ran = 0;
  while (await worker.runOnce()) ran++;
  return ran;
}

/**
 * Deletes a server and waits for its removal to end. Answers the delete's own reply, with the
 * removal as it ended (GET /servers/:id/removal) when it started one.
 */
export async function deleteServerNow(
  harness: Harness,
  browser: Browser,
  id: string,
  query = "",
): Promise<Reply & { removal?: Record<string, unknown> | null }> {
  const started = await browser.delete(`/servers/${id}${query}`);
  if (started.status !== 202) return started;
  await runRemovals(harness);
  const followed = await browser.get(`/servers/${id}/removal`);
  return { ...started, removal: followed.body.removal ?? null };
}
