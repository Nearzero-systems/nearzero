import type {
  RunnerUpdateState,
  RunnerUpdateTrigger,
  RunnerUpdateWait,
  ServerRemovalResult,
  ServerRestartStep,
} from "@nearzero/shared";
import type { ColumnType, Generated } from "kysely";

/**
 * Types for the tables of migration 0400 (setting servers up over SSH, spec 09 9.3–9.6). They are
 * added to the control plane's `Database` type here, beside the area that owns them.
 */

type DbTime = ColumnType<Date, Date | string | undefined, Date | string>;
type Json<T> = ColumnType<T, string | undefined, string>;

export type SetupRunState = "running" | "succeeded" | "failed";

export interface StoredStep {
  state: "waiting" | "running" | "done" | "skipped" | "failed";
  note: string | null;
}

export interface ServerSetupRunTable {
  id: Generated<string>;
  server_id: string;
  workspace_id: string;
  state: ColumnType<SetupRunState, SetupRunState | undefined, SetupRunState>;
  step: number | null;
  steps: Json<StoredStep[]>;
  failure: ColumnType<unknown, string | null | undefined, string | null>;
  retried_stalled: ColumnType<boolean, boolean | undefined, boolean>;
  ssh_user: string;
  job_id: number | null;
  requested_by: string | null;
  /** Remove Nearzero 0.1.x when setup finds it, then go on (0982, spec 32.10). */
  remove_legacy: ColumnType<boolean, boolean | undefined, boolean>;
  log_seq: ColumnType<number, number | undefined, number>;
  started_at: DbTime;
  last_activity_at: DbTime;
  finished_at: Date | null;
}

export interface ServerSetupLogTable {
  run_id: string;
  seq: number;
  at: DbTime;
  text: string;
}

export interface ServerInspectionTable {
  server_id: string;
  validation: ColumnType<unknown, string | null | undefined, string | null>;
  validation_at: Date | null;
  audit: ColumnType<unknown, string | null | undefined, string | null>;
  audit_at: Date | null;
}

export interface DockerCleanupTable {
  target: string;
  enabled: boolean | null;
  last_local_date: string | null;
  last_at: Date | null;
  /** bigint comes back as a number (see database.ts). */
  last_freed_bytes: number | null;
  last_error: string | null;
  /** Stopped containers "Clean up now" removed (spec 36); null when none were asked for. */
  last_removed_containers: ColumnType<number | null, number | null | undefined, number | null>;
  last_containers_note: ColumnType<string | null, string | null | undefined, string | null>;
}

/** One server's automatic security updates (1002, spec 46); target is a server id or "host". */
export interface SecurityUpdatesTable {
  target: string;
  automatic: ColumnType<boolean | null, boolean | null | undefined, boolean | null>;
  /** What the newest good check found: a SecurityUpdatesCheckView without its time. */
  check_result: ColumnType<unknown, string | null | undefined, string | null>;
  checked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  check_error: ColumnType<string | null, string | null | undefined, string | null>;
  check_error_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  waiting_since: ColumnType<Date | null, Date | null | undefined, Date | null>;
  run_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  run_finished_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  run_installed: ColumnType<number | null, number | null | undefined, number | null>;
  run_error: ColumnType<string | null, string | null | undefined, string | null>;
  run_output: ColumnType<string | null, string | null | undefined, string | null>;
  restart_notified: ColumnType<boolean, boolean | undefined, boolean>;
}

export interface ServerRemovalTable {
  id: Generated<string>;
  workspace_id: string;
  server_id: string;
  server_name: string;
  state: ColumnType<SetupRunState, SetupRunState | undefined, SetupRunState>;
  run_ids: ColumnType<string[], string[] | undefined, string[]>;
  message: string | null;
  job_id: number | null;
  requested_by: string | null;
  created_at: DbTime;
  finished_at: Date | null;
  /** What removing Nearzero from it did (0991, spec 32.28e): a ServerRemovalResult. */
  uninstall: ColumnType<ServerRemovalResult | null, string | null | undefined, string | null>;
}

export type ServerUninstallState = "waiting" | "removing" | "removed" | "failed" | "offline";

/** One server of one uninstall of the Nearzero host (0982, spec 32.10). */
export interface ServerUninstallTable {
  batch_id: string;
  server_id: string;
  server_name: string;
  address: string;
  state: ColumnType<ServerUninstallState, ServerUninstallState | undefined, ServerUninstallState>;
  message: string | null;
  created_at: DbTime;
  finished_at: Date | null;
}

/** One update of one server's runner after an upgrade (0988, spec 32.25). */
export interface RunnerUpdateTable {
  id: Generated<string>;
  server_id: string;
  workspace_id: string;
  from_version: string;
  to_version: string;
  state: ColumnType<RunnerUpdateState, RunnerUpdateState | undefined, RunnerUpdateState>;
  trigger: RunnerUpdateTrigger;
  waiting_for: RunnerUpdateWait | null;
  /** One of setup's failure kinds (key_rejected, sudo_missing, host_key_changed, …), or the update's own. */
  failure_kind: string | null;
  reason: string | null;
  log: ColumnType<string, string | undefined, string>;
  job_id: number | null;
  requested_by: string | null;
  created_at: DbTime;
  started_at: Date | null;
  switched_at: Date | null;
  finished_at: Date | null;
  updated_at: DbTime;
}

/** One restart of a server or the Nearzero host from Nearzero (1012, spec 46.7). */
export interface ServerRestartTable {
  id: Generated<string>;
  /** A server id, or "host". */
  target: string;
  workspace_id: string | null;
  state: ColumnType<SetupRunState, SetupRunState | undefined, SetupRunState>;
  step: ColumnType<ServerRestartStep, ServerRestartStep | undefined, ServerRestartStep>;
  boot_before: string | null;
  /** bigint comes back as a number (see database.ts). */
  runner_before: number | null;
  /** RestartContainer[] (server-restart-state.ts): what ran before, and what is still down. */
  containers: ColumnType<unknown, string | undefined, string>;
  down: ColumnType<unknown, string | undefined, string>;
  /** How often each container was started, by its id. */
  starts: ColumnType<unknown, string | undefined, string>;
  failure_kind: string | null;
  reason: string | null;
  requested_by: string | null;
  job_id: number | null;
  created_at: DbTime;
  sent_at: Date | null;
  back_at: Date | null;
  good_since: Date | null;
  finished_at: Date | null;
  updated_at: DbTime;
}

declare module "../db/schema.ts" {
  interface Database {
    server_setup_run: ServerSetupRunTable;
    server_setup_log: ServerSetupLogTable;
    server_inspection: ServerInspectionTable;
    docker_cleanup: DockerCleanupTable;
    security_updates: SecurityUpdatesTable;
    server_removal: ServerRemovalTable;
    server_uninstall: ServerUninstallTable;
    runner_update: RunnerUpdateTable;
    server_restart: ServerRestartTable;
  }
}
