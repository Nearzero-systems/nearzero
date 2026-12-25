import { cleanupJob as analyticsCleanupJob } from "../analytics/area.ts";
import { countriesJob } from "../analytics/countries.ts";
import { auditCopiesJob } from "../audit/copies/deliver.ts";
import { runBackupJob } from "../backups/job.ts";
import { backupTickJob } from "../backups/scheduler.ts";
import { removeServicesJob } from "../deletion/job.ts";
import { healthWatchJob } from "../deploys/health-watch.ts";
import { runDeployJob } from "../deploys/job.ts";
import { whenDeployEndsOutsideJob } from "../deploys/queue.ts";
import { pruneDeploymentsJob } from "../deploys/retention.ts";
import { pruneIdentityRecords } from "../identity/maintenance.ts";
import { finalizeJob, moveJob } from "../migration/move-job.ts";
import { afterPreviewDeploy, removePreviewJob } from "../previews/lifecycle.ts";
import { pruneServerMetrics } from "../runners/metrics.ts";
import { captureScreenshotJob } from "../screenshots/capture.ts";
import { cleanupRunJob, cleanupTickJob } from "../server-setup/cleanup.ts";
import { runSetupJob } from "../server-setup/job.ts";
import { removeServerJob, uninstallRunnerJob } from "../server-setup/removal.ts";
import { runnerUpdateJob, runnerUpdateSweepJob } from "../server-setup/runner-update.ts";
import {
  securityCheckJob,
  securityRunJob,
  securityTickJob,
} from "../server-setup/security-updates.ts";
import { serverRestartJob } from "../server-setup/server-restart.ts";
import { staleSweepJob } from "../server-setup/stale-sweep.ts";
import { uninstallServersJob } from "../server-setup/uninstall-servers.ts";
import { runnerTeardown } from "../service-runtime/teardown.ts";
import type { ControlServices } from "../services.ts";
import { statusChecksJob } from "../status-page/checks.ts";
import { runTaskJob } from "../tasks/runs.ts";
import { taskTickJob } from "../tasks/scheduler.ts";
import type { AnyJobDefinition } from "./definition.ts";
import { pruneFinishedJobs } from "./prune-finished-jobs.ts";

/**
 * Every job kind this version of the control plane can run. Deploys and deletes reach servers
 * through their runners, so the catalog is made from the process's services. Deleting services
 * tears them down from their servers through the runner (service-runtime/teardown.ts).
 */
export function createJobCatalog(services: ControlServices): AnyJobDefinition[] {
  // A preview's state follows a deploy that ends outside its job too (33.1).
  whenDeployEndsOutsideJob((deploymentId) => afterPreviewDeploy(services, deploymentId));
  return [
    pruneFinishedJobs,
    pruneIdentityRecords,
    removeServicesJob(runnerTeardown(services)),
    removePreviewJob(services, runnerTeardown(services)),
    pruneServerMetrics,
    runDeployJob(services),
    pruneDeploymentsJob,
    // Apps whose health check fails after their deploy get a fresh container (31b G2-06).
    healthWatchJob(services),
    // The status page's checks, every minute (spec 47.4).
    statusChecksJob(services),
    // Copies of the audit log, about every five minutes (spec 52.3).
    auditCopiesJob(services),
    // Backups: the one scheduler (backups.tick) and every run (spec 17.2, 24 P5).
    backupTickJob(services),
    runBackupJob(services),
    // Servers over SSH: setup and its stalled runs ending, the daily Docker cleanup, deleting
    // servers (spec 9.3–9.6, 32.28d, 32.28e).
    runSetupJob(services),
    staleSweepJob,
    cleanupTickJob,
    cleanupRunJob(services),
    securityTickJob,
    securityCheckJob(services),
    securityRunJob(services),
    serverRestartJob(services),
    removeServerJob(services, runnerTeardown(services)),
    uninstallRunnerJob(services),
    // Servers' runners update themselves after an upgrade, and failed updates daily (spec 32.25).
    runnerUpdateJob(services),
    runnerUpdateSweepJob(services),
    // Uninstalling the Nearzero host removes Nearzero from its servers too (spec 32.10).
    uninstallServersJob(services),
    // Tasks: the one scheduler and every run; the request log's cleanup (spec 12, 13.1).
    taskTickJob(services),
    runTaskJob(services),
    analyticsCleanupJob(services),
    countriesJob(services),
    // Moving a 0.1.x install to 1.0: services onto the runner, then the old workloads (spec 29).
    moveJob(services),
    finalizeJob(services),
    // Screenshots of deployed sites, a few seconds after an app's deploy goes live (spec 43).
    captureScreenshotJob(services),
  ];
}
