import type { WorkspaceAccess } from "../access/grants.ts";
import {
  destinationWords,
  type Redactor,
  redacts,
  UNSEEN_WORDS,
  wordsRedactor,
} from "../access/redact.ts";
import type { Db } from "../db/database.ts";
import { destinationTarget } from "./destinations.ts";
import { type RunRow, type RunView, runView } from "./runs.ts";

type DestinationRow = { name: string; bucket: string; endpoint: string } | undefined;

/**
 * What one person may read of backup and restore runs (32.13, 32.23a). A run's error and log are
 * written once, for every reader: whatever the reader wasn't given is taken out (the server the
 * runner is on, another service, and so on), and a destination they weren't given is named by
 * none of its name, bucket or endpoint, wherever the storage's own messages put them: path-style
 * ("https://s3.example.com/bucket/key") and virtual-hosted ("https://bucket.s3.example.com/key")
 * addresses alike. Their own service's backups keep working; the destination is never named.
 */
export class RunReaders {
  readonly access: WorkspaceAccess;
  readonly #db: Db;
  readonly #destinations = new Map<string, Promise<DestinationRow>>();

  constructor(db: Db, access: WorkspaceAccess) {
    this.#db = db;
    this.access = access;
  }

  /** What `run`'s error and log say to this reader. */
  async redactor(run: Pick<RunRow, "destination_id" | "destination_name">): Promise<Redactor> {
    const text = await this.access.textRedactor();
    if (!run.destination_id || this.access.sees(destinationTarget(run.destination_id))) {
      return text;
    }
    const hidden = wordsRedactor(
      [run.destination_name, ...destinationWords(await this.#destination(run.destination_id))],
      UNSEEN_WORDS.backup_destination,
    );
    if (!redacts(text)) return hidden;
    return (value) => text(hidden(value));
  }

  async view(row: RunRow): Promise<RunView> {
    return runView(row, { access: this.access, redact: await this.redactor(row) });
  }

  views(rows: readonly RunRow[]): Promise<RunView[]> {
    return Promise.all(rows.map((row) => this.view(row)));
  }

  #destination(id: string): Promise<DestinationRow> {
    let row = this.#destinations.get(id);
    if (!row) {
      row = this.#db
        .selectFrom("backup_destination")
        .select(["name", "bucket", "endpoint"])
        .where("id", "=", id)
        .executeTakeFirst();
      this.#destinations.set(id, row);
    }
    return row;
  }
}
