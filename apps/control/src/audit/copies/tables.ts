import type { AuditCopyKind } from "@nearzero/shared";
import type { ColumnType, Generated } from "kysely";

/** Types for the table of migration 1013 (copies of the audit log, spec 52). */

type DbTime = ColumnType<Date, Date | undefined, Date>;
type NullableTime = ColumnType<Date | null, Date | null | undefined, Date | null>;
type NullableText = ColumnType<string | null, string | null | undefined, string | null>;
type Flag = ColumnType<boolean, boolean | undefined, boolean>;
/** bigint columns come back as text. */
type BigCount = ColumnType<string, string | number | undefined, string | number>;

export interface AuditCopyTable {
  id: Generated<string>;
  workspace_id: string;
  kind: AuditCopyKind;
  name: string;
  destination_id: NullableText;
  folder: NullableText;
  url: NullableText;
  secret_sealed: NullableText;
  header_sealed: NullableText;
  internal_allowed: Flag;
  endpoint_seen: NullableText;
  install_events: Flag;
  last_event_id: BigCount;
  events_sent: BigCount;
  last_sent_at: NullableTime;
  failures: ColumnType<number, number | undefined, number>;
  last_error: NullableText;
  failing_since: NullableTime;
  next_attempt_at: DbTime;
  sending_until: NullableTime;
  created_by: NullableText;
  created_at: DbTime;
  updated_at: DbTime;
}

declare module "../../db/schema.ts" {
  interface Database {
    audit_copy: AuditCopyTable;
  }
}
