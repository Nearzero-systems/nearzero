import type { ColumnType } from "kysely";

/**
 * Types for migrations 0501 (spec 13), 0981 (spec 32.20) and 0996 (spec 37.1), added to the
 * control plane's `Database` type.
 */

export interface AnalyticsSettingTable {
  id: ColumnType<boolean, boolean | undefined, never>;
  enabled: ColumnType<boolean, boolean | undefined, boolean>;
  cleanup_cron: ColumnType<string, string | undefined, string>;
  next_cleanup_at: Date | null;
  last_cleanup_at: Date | null;
  last_cleanup_error: string | null;
  changed_by: string | null;
  changed_at: Date | null;
  /** Unused since 0996: each request log's own is in request_log_source. */
  applied_at: Date | null;
  apply_error: string | null;
  /** Migration 0981 (spec 32.20). */
  countries_since: ColumnType<Date, Date | undefined, Date>;
  /** Unused since 0996, as above. */
  country_file_id: string | null;
  country_offset: ColumnType<number | null, number | null | undefined, number | null>;
}

/** Migration 0996 (spec 37.1): each request log Nearzero reads, "host" or a server's id. */
export interface RequestLogSourceTable {
  target: string;
  applied_at: Date | null;
  apply_error: string | null;
  country_file_id: string | null;
  country_offset: ColumnType<number | null, number | null | undefined, number | null>;
  cleanup_error: string | null;
}

/** Migration 0981 (spec 32.20): each recorded request's country, by its log line's hash. */
export interface RequestCountryTable {
  line_key: Buffer;
  at: Date;
  country: string;
  saved_at: ColumnType<Date, Date | undefined, never>;
}

declare module "../db/schema.ts" {
  interface Database {
    analytics_setting: AnalyticsSettingTable;
    request_country: RequestCountryTable;
    request_log_source: RequestLogSourceTable;
  }
}
