import type { StatusState } from "@nearzero/shared";
import type { ColumnType, Generated } from "kysely";

/** Types for the tables of migration 1003 (the status page, spec 47). */

type DbTime = ColumnType<Date, Date | undefined, Date>;
type NullableTime = ColumnType<Date | null, Date | null | undefined, Date | null>;
type NullableText = ColumnType<string | null, string | null | undefined, string | null>;

export interface StatusPageTable {
  workspace_id: string;
  slug: string;
  title: string;
  published: ColumnType<boolean, boolean | undefined, boolean>;
  hostname: NullableText;
  updated_by: NullableText;
  created_at: DbTime;
  updated_at: DbTime;
}

export interface StatusPageServiceTable {
  service_id: string;
  workspace_id: string;
  label: NullableText;
  position: number;
  added_at: DbTime;
  state: ColumnType<StatusState, StatusState | undefined, StatusState>;
  cause: NullableText;
  down_streak: ColumnType<number, number | undefined, number>;
  first_down_at: NullableTime;
  first_down_cause: NullableText;
  open_downtime_id: NullableText;
  first_checked_at: NullableTime;
  last_checked_at: NullableTime;
  gap_from: NullableTime;
}

export interface StatusDowntimeTable {
  id: Generated<string>;
  service_id: string;
  started_at: Date;
  ended_at: NullableTime;
  cause: string;
}

export interface StatusGapTable {
  id: Generated<string>;
  service_id: string;
  started_at: Date;
  ended_at: NullableTime;
}

declare module "../db/schema.ts" {
  interface Database {
    status_page: StatusPageTable;
    status_page_service: StatusPageServiceTable;
    status_downtime: StatusDowntimeTable;
    status_gap: StatusGapTable;
  }
}
